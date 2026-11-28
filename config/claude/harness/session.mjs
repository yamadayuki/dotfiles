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
   - PR 作成後、\`gh pr merge --auto --${ctx.mergeMethod}\` または \`gh pr merge --${ctx.mergeMethod}\` を実行してください（※ worktree 内のため \`--delete-branch\` は付けないこと。ブランチと worktree の片付けはマージ後にハーネスが自動で行います）。
   - ターンを終了しようとすると Stop Hook が自動で CI の完了待機・結果検証を行い、CI が失敗した場合はエラーログを渡してあなたを再稼働させます。PR が MERGED 状態になれば自動的にこのセッションは完了・終了します。
5. **進行不能（Blocked）時のエスカレーション**:
   - 万が一、仕様の重大な矛盾・権限不足・外部要因等で人間の判断なしには実装不可能な場合は、無理に推測で壊れたコードを出さず、以下を実行してターンを終了してください：
     1. \`gh issue comment ${issue.number} --body "..."\` で詰まっている理由・確認事項を具体的にコメントする
     2. \`gh issue edit ${issue.number} --add-label ${opts.blockedLabel}\` で \`${opts.blockedLabel}\` ラベルを付与する
`.trim();
}

export function buildResumePrompt(ctx, issue, branch) {
  return `
中断されていた Issue #${issue.number} (${issue.title}) の作業を再開します。
現在の worktree の状態（\`git status\`, \`git diff\`, \`git log -n 3\`）およびブランチ \`${branch}\` の PR / CI 状態を確認し、残りの実装・テスト・PR作成・CIパス確認・マージ（\`gh pr merge --auto --${ctx.mergeMethod}\`）まで完遂してください。
`.trim();
}

export function buildRateLimitResumePrompt(ctx, issue, branch) {
  return `
使用量上限（Rate Limit）または一時的な API エラーが解除されたため、Issue #${issue.number} (${issue.title}) の作業を自動再開します。
中断箇所の直前から処理を再開し、現在の worktree（\`git status\`, \`git diff\`, \`git log -n 3\`）およびブランチ \`${branch}\` の PR / CI 状態を確認して、残りの実装・テスト・PR作成・CIパス確認・マージ（\`gh pr merge --auto --${ctx.mergeMethod}\`）まで完遂してください。
`.trim();
}

export function buildSettingsJson(opts = {}) {
  const settings = {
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
      StopFailure: [
        {
          hooks: [
            {
              type: "command",
              command: STOP_HOOK_BIN,
              timeout: 60,
            },
          ],
        },
      ],
    },
  };

  if (opts.remoteControl) {
    settings.remoteControlAtStartup = true;
  }

  return settings;
}

export async function runIssueSession(ctx, issue, opts, resumeTask = null) {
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
    retryCount: resumeTask?.retryCount ?? 0,
    blockedLabel: opts.blockedLabel,
    inProgressLabel: opts.inProgressLabel,
    status: "running",
    reason: null,
    commentPosted: false,
    sessionId: resumeTask?.sessionId ?? null,
    prNumber: null,
    prUrl: null,
    claudePid: null,
    rateLimitKind: null,
    rateLimitError: null,
    rateLimitMessage: null,
    resetAt: null,
  };

  await fs.writeJson(stateFile, initialState, { spaces: 2 });
  await fs.writeJson(settingsFile, buildSettingsJson(opts), { spaces: 2 });

  const isResuming = Boolean(resumeTask && (resumeTask.forceResume || !opts.fresh));
  const prompt = isResuming
    ? resumeTask.resumeReason === "rate_limit" || resumeTask.resumeReason === "transient"
      ? buildRateLimitResumePrompt(ctx, issue, branch)
      : buildResumePrompt(ctx, issue, branch)
    : buildPrompt(ctx, issue, branch, opts);

  const claudeArgs = ["--permission-mode", "auto", "--settings", settingsFile];
  if (opts.model) {
    claudeArgs.push("--model", opts.model);
  }
  if (opts.effort) {
    claudeArgs.push("--effort", opts.effort);
  }
  if (opts.remoteControl) {
    const sessionTitle = `${ctx.name} #${issue.number}: ${issue.title}`.slice(0, 80);
    claudeArgs.push("--remote-control", sessionTitle);
  }
  if (isResuming) {
    if (resumeTask.sessionId) {
      claudeArgs.push("--resume", resumeTask.sessionId);
    } else {
      claudeArgs.push("--continue");
    }
  }
  claudeArgs.push(prompt);

  const metaInfo = [
    isResuming ? (resumeTask.sessionId ? `resume: ${resumeTask.sessionId.slice(0, 8)}` : "continue") : null,
    opts.model ? `model: ${opts.model}` : null,
    opts.effort ? `effort: ${opts.effort}` : null,
    opts.remoteControl ? "remote-control: on" : null,
  ]
    .filter(Boolean)
    .join(", ");
  log(
    `${isResuming ? "Resuming" : "Launching"} Claude Code TUI for Issue #${issue.number}: ${chalk.bold(issue.title)}${metaInfo ? ` (${metaInfo})` : ""}`,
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
