const { $, chalk, sleep } = globalThis;
import { extractDependencies } from "./github.mjs";
import { log, warn } from "./log.mjs";
import {
  computeWaitMs,
  formatDuration,
  formatResumeClock,
  isStrictLimitBanner,
  parseResetTime,
} from "./rate-limit.mjs";

// Deterministic topological sort given a list of issues and a Map<number, number[]> of dependencies
export function topologicalSortIssues(issues, depMap) {
  const byNumber = new Map(issues.map((i) => [i.number, i]));
  const visited = new Set();
  const visiting = new Set();
  const result = [];

  function visit(num) {
    if (visited.has(num)) return;
    if (visiting.has(num)) return; // cycle guard
    visiting.add(num);

    const deps = depMap.get(num) ?? [];
    for (const dep of deps) {
      if (byNumber.has(dep)) {
        visit(dep);
      }
    }

    visiting.delete(num);
    visited.add(num);
    if (byNumber.has(num)) {
      result.push(byNumber.get(num));
    }
  }

  for (const issue of issues) {
    visit(issue.number);
  }

  return result;
}

function buildPlannerPrompt(repo, issues) {
  const itemsText = issues
    .map((i) => {
      const bodyPreview = String(i.body ?? "")
        .trim()
        .slice(0, 1200);
      return [
        `### Issue #${i.number}: ${i.title}`,
        bodyPreview ? bodyPreview : "(no body)",
      ].join("\n");
    })
    .join("\n\n---\n\n");

  return `
あなたはソフトウェア開発のタスク依存関係アナリストです。
リポジトリ \`${repo}\` の未着手 Issue 一覧（計 ${issues.length} 件）を分析し、**実装の依存関係（どの Issue を先に実装・マージすべきか）** を判定して最適な実行順序に並べ替えてください。

## 判定基準
1. **明示的な依存**: 本文中に \`Depends on #N\`, \`Blocked by #N\`, \`#N の後\` などの記述がある場合は必ず \`#N\` を先にする。
2. **暗黙的な技術的依存**:
   - コア層・データ構造・型定義・SDKプリミティブ・共通ユーティリティの追加や修正を先にする。
   - それらを利用するラッパーコンポーネント・UI実装・画面統合・応用機能を後にする。
   - バグ修正や独立した小規模タスクで他タスクの前提にならないものは適切な位置に配置する。
3. **全件網羅**: 入力された ${issues.length} 件すべての Issue 番号を漏れなく・重複なく含めること。

## 出力フォーマット
解説や Markdown コードブロックは一切含めず、以下の形式の **純粋な JSON オブジェクトのみ** を出力してください：
{"order":[{"number":123,"dependsOn":[],"reason":"理由（日本語で簡潔に40文字以内）"}]}

---

## 対象 Issue 一覧

${itemsText}
`.trim();
}

function extractJsonObject(text) {
  const trimmed = String(text ?? "").trim();
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error("No JSON object found in planner output.");
  }
  return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
}

export async function planIssueOrder(ctx, issues, opts) {
  // Base dependency map from explicit "Depends on #N" in issue bodies
  const depMap = new Map();
  const reasonMap = new Map();
  for (const issue of issues) {
    depMap.set(issue.number, extractDependencies(issue.body));
  }

  if (issues.length <= 1 || opts.noPlan) {
    const sorted = topologicalSortIssues(issues, depMap);
    return { orderedIssues: sorted, depMap, reasonMap };
  }

  log(`Analyzing dependencies and optimal execution order across ${issues.length} issues with Claude...`);

  const prompt = buildPlannerPrompt(ctx.repo, issues);
  const args = ["-p", "--tools", ""];
  if (opts.model) {
    args.push("--model", opts.model);
  }

  let res = await $({ input: prompt })`claude ${args}`.nothrow().quiet();
  if (res.exitCode !== 0 && !opts.dryRun) {
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    if (isStrictLimitBanner(combined) || /rate.?limit|429|overloaded|529/i.test(combined)) {
      const resetAt = parseResetTime(combined)?.resetAt ?? null;
      const { waitMs } = computeWaitMs({
        kind: "rate_limit",
        errorType: "rate_limit",
        resetAt,
        consecutiveHits: 0,
        bufferSec: opts.limitBuffer ?? 60,
      });
      const maxWait = opts.maxLimitWait ?? 360;
      if (!(maxWait > 0 && waitMs > maxWait * 60_000)) {
        const targetMs = Date.now() + waitMs;
        warn(
          `Dependency planner hit rate limit. Waiting ${formatDuration(waitMs)} (until ${formatResumeClock(targetMs)}) before retrying...`,
        );
        while (Date.now() < targetMs) {
          const remaining = targetMs - Date.now();
          if (remaining <= 0) break;
          await sleep(Math.min(30_000, remaining));
        }
        res = await $({ input: prompt })`claude ${args}`.nothrow().quiet();
      }
    }
  }
  if (res.exitCode !== 0) {
    warn(`Dependency planner call failed (${res.stderr.trim() || "exit " + res.exitCode}). Falling back to explicit dependency sort.`);
    return {
      orderedIssues: topologicalSortIssues(issues, depMap),
      depMap,
      reasonMap,
    };
  }

  try {
    const parsed = extractJsonObject(res.stdout);
    const items = Array.isArray(parsed?.order) ? parsed.order : [];
    const byNumber = new Map(issues.map((i) => [i.number, i]));
    const aiOrdered = [];
    const seen = new Set();

    for (const entry of items) {
      const num = Number(entry?.number);
      if (!byNumber.has(num) || seen.has(num)) continue;
      seen.add(num);
      aiOrdered.push(byNumber.get(num));

      const explicitDeps = depMap.get(num) ?? [];
      const inferredDeps = Array.isArray(entry.dependsOn)
        ? entry.dependsOn.map(Number).filter((d) => Number.isFinite(d) && d !== num)
        : [];
      depMap.set(num, [...new Set([...explicitDeps, ...inferredDeps])]);

      if (entry.reason) {
        reasonMap.set(num, String(entry.reason).trim());
      }
    }

    // Append any issues that the LLM might have omitted
    for (const issue of issues) {
      if (!seen.has(issue.number)) {
        aiOrdered.push(issue);
      }
    }

    // Enforce topological order over AI-ordered list + combined dependency graph
    const finalOrdered = topologicalSortIssues(aiOrdered, depMap);
    return { orderedIssues: finalOrdered, depMap, reasonMap };
  } catch (err) {
    warn(`Failed to parse planner output (${err?.message ?? err}). Falling back to explicit dependency sort.`);
    return {
      orderedIssues: topologicalSortIssues(issues, depMap),
      depMap,
      reasonMap,
    };
  }
}

export function printExecutionPlan(orderedIssues, depMap, reasonMap) {
  log(`Planned execution order (${orderedIssues.length} issue(s)):`);
  orderedIssues.forEach((issue, idx) => {
    const step = String(idx + 1).padStart(2, " ");
    const deps = (depMap.get(issue.number) ?? []).filter(Boolean);
    const depText = deps.length > 0 ? chalk.yellow(` [after: ${deps.map((d) => `#${d}`).join(", ")}]`) : "";
    const reason = reasonMap.get(issue.number);
    const reasonText = reason ? chalk.gray(` — ${reason}`) : "";
    console.log(`  ${chalk.cyan(`${step}.`)} ${chalk.bold(`#${issue.number}`)} ${issue.title}${depText}${reasonText}`);
  });
}
