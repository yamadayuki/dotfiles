#!/usr/bin/env zx

import { spawn } from "node:child_process";
const { $, fs, sleep } = globalThis;
import { evaluateRollup, evaluateWorkflowRuns, fetchFailedCiLog } from "./ci.mjs";
import { classifyHookLimit, readTranscriptTailError } from "./rate-limit.mjs";

$.verbose = false;

function blockTuiTurn(reason) {
  process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
  process.exit(0);
}

async function finishAndExitTui(stateFile, state, updates) {
  const nextState = { ...state, ...updates };
  await fs.writeJson(stateFile, nextState, { spaces: 2 });

  const targetPid = nextState.claudePid || process.ppid;
  if (targetPid && targetPid > 1) {
    const killer = spawn(
      "sh",
      [
        "-c",
        `sleep 0.25; kill -TERM ${targetPid} 2>/dev/null || true; sleep 1.5; kill -KILL ${targetPid} 2>/dev/null || true`,
      ],
      { detached: true, stdio: "ignore" },
    );
    killer.unref();
  }
  process.exit(0);
}

async function readStdinJson() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

async function main() {
  if (process.env.CLAUDE_HARNESS_ACTIVE !== "1" || !process.env.CLAUDE_HARNESS_STATE_FILE) {
    process.exit(0);
  }

  const stateFile = process.env.CLAUDE_HARNESS_STATE_FILE;
  if (!(await fs.pathExists(stateFile))) {
    process.exit(0);
  }

  const hookInput = await readStdinJson();
  const state = await fs.readJson(stateFile);
  if (hookInput.session_id && hookInput.session_id !== state.sessionId) {
    state.sessionId = hookInput.session_id;
    await fs.writeJson(stateFile, state, { spaces: 2 });
  }

  // 0. Check StopFailure / usage limit / rate limit / fatal API error before PR/Blocked checks
  const transcriptInfo = hookInput.transcript_path
    ? readTranscriptTailError(hookInput.transcript_path)
    : null;
  const limitInfo = classifyHookLimit(hookInput, transcriptInfo);
  if (limitInfo.kind === "rate_limit" || limitInfo.kind === "transient") {
    await finishAndExitTui(stateFile, state, {
      status: "rate_limited",
      rateLimitKind: limitInfo.kind,
      rateLimitError: limitInfo.errorType,
      rateLimitMessage: String(limitInfo.message ?? "").slice(0, 500),
      resetAt: limitInfo.resetAt ? limitInfo.resetAt.toISOString() : null,
    });
  }
  if (limitInfo.kind === "fatal") {
    await finishAndExitTui(stateFile, state, {
      status: "fatal_error",
      rateLimitKind: "fatal",
      rateLimitError: limitInfo.errorType,
      rateLimitMessage: String(limitInfo.message ?? "").slice(0, 500),
    });
  }

  // 1. Check Issue labels (Did Claude mark it as blocked?)
  const issueRes = await $`gh issue view ${String(state.issueNumber)} --repo ${state.repo} --json state,labels`
    .nothrow()
    .quiet();
  if (issueRes.exitCode === 0) {
    const issueData = JSON.parse(issueRes.stdout);
    const labelNames = (issueData.labels ?? []).map((l) => l.name.toLowerCase());
    if (
      labelNames.includes(state.blockedLabel.toLowerCase()) ||
      labelNames.includes("ai:blocked")
    ) {
      await finishAndExitTui(stateFile, state, {
        status: "blocked",
        reason: "Issue was marked with blocked label by Claude Code.",
        commentPosted: true,
      });
    }
  }

  // 2. Check if a PR exists for this branch
  const prListRes = await $`gh pr list --repo ${state.repo} --head ${state.branch} --state all --json number,state,isDraft,url,mergeStateStatus,statusCheckRollup`
    .nothrow()
    .quiet();
  const prs = prListRes.exitCode === 0 ? JSON.parse(prListRes.stdout || "[]") : [];
  const pr = prs[0] ?? null;

  if (!pr) {
    if (state.retryCount < state.maxRetries) {
      state.retryCount += 1;
      await fs.writeJson(stateFile, state, { spaces: 2 });
      blockTuiTurn(
        `[Harness Stop Hook (${state.retryCount}/${state.maxRetries})] ` +
          `まだブランチ \`${state.branch}\` の Pull Request が作成されていません。\n` +
          `1. 実装とローカルテストを完了し、変更をコミットして \`git push -u origin ${state.branch}\` してください。\n` +
          `2. \`gh pr create\`（本文に \`Closes #${state.issueNumber}\` を含める）で PR を作成し、マージ（\`gh pr merge --auto --${state.mergeMethod}\`）まで実行してください。\n` +
          `3. もし仕様不明や権限・環境の問題で進行不可能な場合は、\`gh issue comment ${state.issueNumber} --body "..."\` で理由をコメントした上で \`gh issue edit ${state.issueNumber} --add-label ${state.blockedLabel}\` を実行してください。`,
      );
    } else {
      await finishAndExitTui(stateFile, state, {
        status: "blocked",
        reason: `Reached max retries (${state.maxRetries}) without creating a Pull Request.`,
      });
    }
  }

  state.prNumber = pr.number;
  state.prUrl = pr.url;
  await fs.writeJson(stateFile, state, { spaces: 2 });

  if (pr.state === "MERGED") {
    await finishAndExitTui(stateFile, state, { status: "merged" });
  }
  if (pr.state === "CLOSED") {
    await finishAndExitTui(stateFile, state, {
      status: "blocked",
      reason: `PR #${pr.number} was closed without being merged.`,
    });
  }

  // 3. PR is OPEN: Poll CI until completion or failure, then ensure merge
  const pollStart = Date.now();
  const maxPollMs = 25 * 60 * 1000;
  let graceChecked = false;

  while (Date.now() - pollStart < maxPollMs) {
    const prViewRes = await $`gh pr view ${String(pr.number)} --repo ${state.repo} --json state,isDraft,mergeStateStatus,statusCheckRollup`
      .nothrow()
      .quiet();
    if (prViewRes.exitCode !== 0) {
      await sleep(10000);
      continue;
    }
    const prView = JSON.parse(prViewRes.stdout);

    if (prView.state === "MERGED") {
      await finishAndExitTui(stateFile, state, { status: "merged" });
    }
    if (prView.state === "CLOSED") {
      await finishAndExitTui(stateFile, state, {
        status: "blocked",
        reason: `PR #${pr.number} was closed without being merged.`,
      });
    }

    const runsRes = await $`gh run list --repo ${state.repo} --branch ${state.branch} --limit 15 --json databaseId,workflowName,status,conclusion,headSha,event`
      .nothrow()
      .quiet();
    const runs = runsRes.exitCode === 0 ? JSON.parse(runsRes.stdout || "[]") : [];

    const rollupState = evaluateRollup(prView.statusCheckRollup);
    const wfEval = evaluateWorkflowRuns(runs);

    const combinedState =
      rollupState === "failure" || wfEval.state === "failure"
        ? "failure"
        : rollupState === "pending" || wfEval.state === "pending"
          ? "pending"
          : rollupState === "success" || wfEval.state === "success"
            ? "success"
            : "none";

    if (combinedState === "none" && !graceChecked) {
      graceChecked = true;
      await sleep(10000);
      continue;
    }

    if (combinedState === "pending") {
      await sleep(10000);
      continue;
    }

    if (combinedState === "failure") {
      if (state.retryCount < state.maxRetries) {
        state.retryCount += 1;
        await fs.writeJson(stateFile, state, { spaces: 2 });
        const failedLog = await fetchFailedCiLog(state.repo, wfEval.failedRunId, pr.number);
        blockTuiTurn(
          `[Harness Stop Hook: CI Failed (${state.retryCount}/${state.maxRetries})] ` +
            `PR #${pr.number} (${pr.url}) の CI チェックが失敗しました。\n` +
            `以下の失敗ログを確認し、原因を修正してコミット & \`git push\` してください:\n\n` +
            `\`\`\`\n${failedLog}\n\`\`\``,
        );
      } else {
        await $`gh pr ready ${String(pr.number)} --repo ${state.repo} --undo`.nothrow().quiet();
        await finishAndExitTui(stateFile, state, {
          status: "blocked",
          reason: `CI checks on PR #${pr.number} failed after ${state.maxRetries} retry attempts.`,
        });
      }
    }

    // CI passed (or no CI configured): merge PR
    if (prView.isDraft) {
      await $`gh pr ready ${String(pr.number)} --repo ${state.repo}`.nothrow().quiet();
    }

    const mergeRes = await $`gh pr merge ${String(pr.number)} --repo ${state.repo} --${state.mergeMethod}`
      .nothrow()
      .quiet();

    const postMergeRes = await $`gh pr view ${String(pr.number)} --repo ${state.repo} --json state,mergeStateStatus`
      .nothrow()
      .quiet();
    if (postMergeRes.exitCode === 0) {
      const postMerge = JSON.parse(postMergeRes.stdout);
      if (postMerge.state === "MERGED") {
        await finishAndExitTui(stateFile, state, { status: "merged" });
      }
      if (
        postMerge.mergeStateStatus === "CONFLICTING" ||
        postMerge.mergeStateStatus === "DIRTY"
      ) {
        if (state.retryCount < state.maxRetries) {
          state.retryCount += 1;
          await fs.writeJson(stateFile, state, { spaces: 2 });
          blockTuiTurn(
            `[Harness Stop Hook (${state.retryCount}/${state.maxRetries})] ` +
              `PR #${pr.number} にマージコンフリクトが発生しています (mergeStateStatus: ${postMerge.mergeStateStatus})。\n` +
              `\`git fetch origin ${state.defaultBranch}\` を実行して最新ベースを取り込み、コンフリクトを解消・テスト確認の上で再 push してください。`,
          );
        } else {
          await $`gh pr ready ${String(pr.number)} --repo ${state.repo} --undo`.nothrow().quiet();
          await finishAndExitTui(stateFile, state, {
            status: "blocked",
            reason: `PR #${pr.number} has unresolved merge conflicts after ${state.maxRetries} retries.`,
          });
        }
      }
    }

    const mergeErr = (mergeRes.stderr || mergeRes.stdout || "").trim();
    if (state.retryCount < state.maxRetries) {
      state.retryCount += 1;
      await fs.writeJson(stateFile, state, { spaces: 2 });
      blockTuiTurn(
        `[Harness Stop Hook (${state.retryCount}/${state.maxRetries})] ` +
          `PR #${pr.number} がまだマージされていません (${mergeErr || "merge pending"})。\n` +
          `マージ可能な状態か確認し、マージを完了させるか、人間のレビュー必須などのブランチ保護で自動マージ不可能な場合は理由をコメントして \`${state.blockedLabel}\` ラベルを付与してください。`,
      );
    } else {
      await finishAndExitTui(stateFile, state, {
        status: "blocked",
        reason: `PR #${pr.number} could not be merged automatically: ${mergeErr || "unknown reason"}`,
      });
    }
  }

  await finishAndExitTui(stateFile, state, {
    status: "blocked",
    reason: `Timed out waiting for CI checks on PR #${pr.number}.`,
  });
}

main().catch(() => {
  process.exit(0);
});
