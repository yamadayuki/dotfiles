import { spawn } from "node:child_process";
const { chalk, fs, os, path } = globalThis;
import { log } from "./log.mjs";
import { prepareWorktree } from "./repo.mjs";

const STOP_HOOK_BIN = path.join(os.homedir(), ".local", "bin", "claude-harness-stop-hook");

export function buildPrompt(ctx, issue, branch, opts) {
  return `
あなたは自律タスク消化ハーネス内で起動された Claude Code エージェントです。
以下の GitHub Issue #${issue.number} を実装し、ローカル検証・PR作成・CI確認・マージまで完遂してください。

## 対象 Issue
- **Repository**: ${ctx.repo}
- **Issue**: #${issue.number} — ${issue.title}
- **URL**: ${issue.url}
- **作業ブランチ**: \`${branch}\` (ベース: \`origin/${ctx.defaultBranch}\`)
- **優先マージ方式**: \`--${ctx.mergeMethod}\`

### Issue 本文
${issue.body || "(本文なし)"}

---

## 実行手順（必ず最後まで実行すること）
1. **調査と実装**:
   - リポジトリのコードと規約（CLAUDE.md 等があれば従う）を確認し、Issue #${issue.number} の要件を実装してください。
2. **ローカル検証**:
   - リポジトリのテスト・Lint・型チェック・ビルド等を実行し、すべてパスすることを確認してください。
3. **コミット & Push & PR 作成**:
   - 変更をコミットし、\`git push -u origin ${branch}\` で push してください。
   - \`gh pr create\` で Pull Request を作成してください（本文に必ず \`Closes #${issue.number}\` を含めること）。
4. **CI パス確認と自動マージ**:
   - PR 作成後、\`gh pr merge --auto --${ctx.mergeMethod} --delete-branch\` または \`gh pr merge --${ctx.mergeMethod} --delete-branch\` を実行してください。
   - ターンを終了しようとすると Stop Hook が自動で CI の完了待機・結果検証を行い、CI が失敗した場合はエラーログを渡してあなたを再稼働させます。PR が MERGED 状態になれば自動的にこのセッションは完了・終了します。
5. **進行不能（Blocked）時のエスカレーション**:
   - 万が一、仕様の重大な矛盾・権限不足・外部要因等で人間の判断なしには実装不可能な場合は、無理に推測で壊れたコードを出さず、以下を実行してターンを終了してください：
     1. \`gh issue comment ${issue.number} --body "..."\` で詰まっている理由・確認事項を具体的にコメントする
     2. \`gh issue edit ${issue.number} --add-label ${opts.blockedLabel}\` で \`${opts.blockedLabel}\` ラベルを付与する
`.trim();
}

export function buildSettingsJson() {
  return {
    permissions: {
      allow: [
        "Bash(git status*)",
        "Bash(git diff*)",
        "Bash(git log*)",
        "Bash(git add*)",
        "Bash(git commit*)",
        "Bash(git branch*)",
        "Bash(git checkout*)",
        "Bash(git switch*)",
        "Bash(git fetch*)",
        "Bash(git pull*)",
        "Bash(git rebase*)",
        "Bash(git merge*)",
        "Bash(git stash*)",
        "Bash(git push -u origin issue-*)",
        "Bash(git push origin issue-*)",
        "Bash(git push --force-with-lease*)",
        "Bash(git push)",
        "Bash(gh issue view*)",
        "Bash(gh issue list*)",
        "Bash(gh issue comment*)",
        "Bash(gh issue edit*)",
        "Bash(gh issue close*)",
        "Bash(gh pr create*)",
        "Bash(gh pr view*)",
        "Bash(gh pr list*)",
        "Bash(gh pr diff*)",
        "Bash(gh pr checks*)",
        "Bash(gh pr merge*)",
        "Bash(gh pr edit*)",
        "Bash(gh pr ready*)",
        "Bash(gh run list*)",
        "Bash(gh run view*)",
        "Bash(gh run watch*)",
        "Bash(mise *)",
      ],
      deny: [
        "Bash(git push --force origin main*)",
        "Bash(git push --force origin master*)",
        "Bash(git push -f origin main*)",
        "Bash(git push -f origin master*)",
      ],
    },
    hooks: {
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: STOP_HOOK_BIN,
              timeout: 1800,
            },
          ],
        },
      ],
    },
  };
}

export async function runIssueSession(ctx, issue, opts) {
  const { branch, worktreePath } = await prepareWorktree(ctx, issue.number);
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `claude-harness-${ctx.name}-${issue.number}-`),
  );
  const stateFile = path.join(tmpDir, "state.json");
  const settingsFile = path.join(tmpDir, "settings.json");

  const initialState = {
    repo: ctx.repo,
    mainRoot: ctx.mainRoot,
    worktreePath,
    issueNumber: issue.number,
    issueTitle: issue.title,
    issueUrl: issue.url,
    branch,
    defaultBranch: ctx.defaultBranch,
    mergeMethod: ctx.mergeMethod,
    maxRetries: opts.maxRetries,
    retryCount: 0,
    blockedLabel: opts.blockedLabel,
    inProgressLabel: opts.inProgressLabel,
    status: "running",
    reason: null,
    commentPosted: false,
    sessionId: null,
    prNumber: null,
    prUrl: null,
    claudePid: null,
  };

  await fs.writeJson(stateFile, initialState, { spaces: 2 });
  await fs.writeJson(settingsFile, buildSettingsJson(), { spaces: 2 });

  const prompt = buildPrompt(ctx, issue, branch, opts);
  const claudeArgs = ["--permission-mode", "auto", "--settings", settingsFile];
  if (opts.model) {
    claudeArgs.push("--model", opts.model);
  }
  if (opts.effort) {
    claudeArgs.push("--effort", opts.effort);
  }
  claudeArgs.push(prompt);

  const modelInfo = [
    opts.model ? `model: ${opts.model}` : null,
    opts.effort ? `effort: ${opts.effort}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  log(
    `Launching Claude Code TUI for Issue #${issue.number}: ${chalk.bold(issue.title)}${modelInfo ? ` (${modelInfo})` : ""}`,
  );

  await new Promise((resolve, reject) => {
    const child = spawn("claude", claudeArgs, {
      cwd: worktreePath,
      stdio: "inherit",
      env: {
        ...process.env,
        CLAUDE_HARNESS_ACTIVE: "1",
        CLAUDE_HARNESS_STATE_FILE: stateFile,
      },
    });

    child.on("spawn", () => {
      try {
        const cur = fs.readJsonSync(stateFile);
        cur.claudePid = child.pid;
        fs.writeJsonSync(stateFile, cur, { spaces: 2 });
      } catch {}
    });

    child.on("error", (err) => reject(err));
    child.on("close", () => resolve());
  });

  const finalState = await fs.readJson(stateFile).catch(() => initialState);
  await fs.remove(tmpDir).catch(() => {});

  return { finalState, worktreePath };
}
