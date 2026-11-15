const { chalk, minimist } = globalThis;

export const HELP = `
${chalk.bold("claude-harness")} — GitHub Issue / Project を自律消化する Claude Code ハーネス

${chalk.bold("Usage:")}
  claude-harness [options]

${chalk.bold("Options:")}
  --project [spec]            GitHub Projects (v2) から Status が Ready / Todo の Issue を上から順に消化
                              指定形式:
                                - 番号のみ:     --project 1 (リポジトリ紐付け → リポジトリOwner → 自分の順で自動検索)
                                - Owner/番号:   --project my-org/5 または --project yamadayuki/2
                                - Project URL:  --project https://github.com/orgs/my-org/projects/5
                                - タイトル検索: --project "Sprint Board"
                                - 値なし:       --project (リポジトリにリンクされた Project を自動選択)
  --owner <login>             Project のオーナー名を明示指定する場合（省略時は自動解決）
  --issue <number>            特定の Issue 番号 1 件だけを指定して実行
  -m, --model <model>         Claude Code で使用するモデルを指定（例: opus, sonnet, opusplan 等。省略時は Claude のデフォルト設定に従う）
  --effort <level>            推論の深さ（effort level）を指定（low, medium, high, max）
  --label <names>             着手対象とするラベル名（カンマ区切り、デフォルト: "claude,ready,ai:ready"）
  --in-progress-label <name>  作業中に付与するラベル名（デフォルト: "in-progress"）
  --blocked-label <name>      進行不能時に付与するラベル名（デフォルト: "blocked"）
  --all                       対象ラベルの有無を問わずすべての Open Issue を対象にする
  --watch                     キューが空になっても終了せず、新しい Issue をポーリングし続ける
  --interval <seconds>        --watch 時のポーリング間隔（秒、デフォルト: 60）
  --max-retries <number>      PR 未作成や CI 失敗時の Stop Hook 最大リトライ回数（デフォルト: 5）
  --no-plan                   起動時の Claude による依存関係解析・順序ソートをスキップする
  --dry-run                   実行せず、依存関係順に並べ替えた着手対象 Issue 一覧を表示して終了
  -h, --help                  このヘルプを表示

${chalk.bold("Examples:")}
  ${chalk.gray("# 現在対象となる Issue の一覧を確認する（Dry Run）")}
  claude-harness --dry-run

  ${chalk.gray("# claude / ready ラベルが付いた Issue を古いものから順に自律消化する")}
  claude-harness

  ${chalk.gray("# リポジトリにリンクされた GitHub Project を自動選択して消化する")}
  claude-harness --project

  ${chalk.gray("# Project 番号・Owner/番号・URL を指定して消化する")}
  claude-harness --project 1
  claude-harness --project my-org/5
  claude-harness --project https://github.com/users/yamadayuki/projects/2

  ${chalk.gray("# Issue #42 だけを指定して消化する")}
  claude-harness --issue 42

  ${chalk.gray("# キューを常時監視して、新しい Ready Issue が追加されたら自動で消化する")}
  claude-harness --watch

${chalk.bold("Workflow:")}
  1. 対象 Issue ごとに \`~/.herdr/worktrees/<repo>/issue-<N>\` に最新デフォルトブランチから worktree を作成
  2. \`claude --permission-mode auto\` を対話 TUI で起動し、実装・テスト・PR 作成・マージを指示
  3. Claude が停止しようとすると Stop Hook が発火し、PR 作成・CI パス・マージ完了を確認
     - CI 失敗やコンフリクト時は失敗ログを渡して自動で修正を続行（最大 --max-retries 回）
     - マージ完了で worktree を片付け、次の Issue を新しい TUI セッションで起動
     - 進行不能・リトライ上限到達時は Issue に再開コマンド（claude --resume）をコメントし \`blocked\` にして次へ進む
`.trim();

function getRawArgs() {
  const idx = process.argv.findIndex(
    (a) => a.endsWith("/cli.mjs") || a.endsWith("\\cli.mjs"),
  );
  let args = idx >= 0 ? process.argv.slice(idx + 1) : process.argv.slice(2);
  if (args[0] === "--") {
    args = args.slice(1);
  }
  return args;
}

export function parseOptions() {
  const parsed = minimist(getRawArgs(), {
    boolean: ["all", "watch", "dry-run", "help", "h"],
    string: ["owner", "model", "m", "effort", "label", "in-progress-label", "blocked-label"],
    alias: { h: "help", m: "model" },
  });

  if (parsed.help) {
    console.log(HELP);
    process.exit(0);
  }

  // --project can be boolean true (when passed without value), a number, or a string (owner/num, URL, title)
  const projectSpec =
    parsed.project === true
      ? "auto"
      : parsed.project !== undefined && parsed.project !== false && String(parsed.project).trim() !== ""
        ? String(parsed.project).trim()
        : null;

  return {
    project: projectSpec,
    owner: parsed.owner ? String(parsed.owner).trim() : null,
    issue: parsed.issue ? Number(parsed.issue) : null,
    model: parsed.model ? String(parsed.model).trim() : null,
    effort: parsed.effort ? String(parsed.effort).trim() : null,
    readyLabels: String(parsed.label ?? "claude,ready,ai:ready")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    inProgressLabel: String(parsed["in-progress-label"] ?? "in-progress").trim(),
    blockedLabel: String(parsed["blocked-label"] ?? "blocked").trim(),
    all: Boolean(parsed.all),
    watch: Boolean(parsed.watch),
    interval: Number(parsed.interval ?? 60),
    maxRetries: Number(parsed["max-retries"] ?? 5),
    noPlan: parsed.plan === false || Boolean(parsed["no-plan"]),
    dryRun: Boolean(parsed["dry-run"]),
  };
}
