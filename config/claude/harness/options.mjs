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
  --rc, --remote-control      Claude Code の Remote Control を有効化して起動（スマホや claude.ai/code から監視・操作可能）
  --stop                      別ターミナルから実行中のハーネスに「現在の Issue がマージ完了したら停止」を予約する
  --replan                    保存済みの実行順序キャッシュを破棄して、依存関係解析（Planner）を再実行する
  --fresh                     中断した Issue の再開時に、前回の会話履歴を引き継がず新規セッションで開始する
  --label <names>             着手対象とするラベル名（カンマ区切り、デフォルト: "claude,ready,ai:ready"）
  --in-progress-label <name>  作業中に付与するラベル名（デフォルト: "in-progress"）
  --blocked-label <name>      進行不能時に付与するラベル名（デフォルト: "blocked"）
  --all                       対象ラベルの有無を問わずすべての Open Issue を対象にする
  --watch                     キューが空になっても終了せず、新しい Issue をポーリングし続ける
  --interval <seconds>        --watch 時のポーリング間隔（秒、デフォルト: 60）
  --max-retries <number>      PR 未作成や CI 失敗時の Stop Hook 最大リトライ回数（デフォルト: 5）
  --max-limit-wait <minutes>  Rate/Usage Limit 解除までの最大自動待機時間（分、デフォルト: 360 = 6時間、0 で無制限待機。超過時はチェックポイント保存して一時停止）
  --limit-buffer <seconds>    Limit リセット時刻に加算する安全マージン秒数（デフォルト: 60）
  --no-plan                   起動時の Claude による依存関係解析・順序ソートをスキップする
  --no-caffeinate             実行中の macOS スリープ抑止（caffeinate -is）を無効化する
  --dry-run                   実行せず、依存関係順に並べ替えた着手対象 Issue 一覧を表示して終了
  -h, --help                  このヘルプを表示

${chalk.bold("Examples:")}
  ${chalk.gray("# 現在対象となる Issue の一覧を確認する（Dry Run）")}
  claude-harness --dry-run

  ${chalk.gray("# リポジトリにリンクされた GitHub Project を自動選択して消化する")}
  claude-harness --project

  ${chalk.gray("# Remote Control を有効にしてスマホやブラウザから進捗を監視・操作できるようにする")}
  claude-harness --project --rc

  ${chalk.gray("# 実行中のハーネスを「現在の Issue がマージされたタイミング」で安全に停止させる（別ターミナルから実行）")}
  claude-harness --stop

  ${chalk.gray("# 即座に中断したいときは Claude TUI 内で /exit → 再開するときは同じコマンドを再実行")}
  claude-harness --project

${chalk.bold("Workflow:")}
  1. 対象 Issue ごとに \`~/.herdr/worktrees/<repo>/issue-<N>\` に最新デフォルトブランチから worktree を作成
  2. \`claude --permission-mode auto\` を対話 TUI で起動し、実装・テスト・PR 作成・マージを指示
  3. Claude が停止しようとすると Stop Hook が発火し、PR 作成・CI パス・マージ完了を確認
     - CI 失敗やコンフリクト時は失敗ログを渡して自動で修正を続行（最大 --max-retries 回）
     - マージ完了で worktree を片付け、次の Issue を新しい TUI セッションで起動
     - Usage/Rate Limit 到達時はリセット時刻まで自動待機し、同じセッションを \`--resume\` / \`--continue\` で自動復旧
     - 途中で /exit して中断した場合はチェックポイントを保存し、次回起動時に \`--resume\` / \`--continue\` で続きから再開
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
    boolean: [
      "all",
      "watch",
      "dry-run",
      "remote-control",
      "rc",
      "stop",
      "replan",
      "fresh",
      "help",
      "h",
    ],
    string: ["owner", "model", "m", "effort", "label", "in-progress-label", "blocked-label"],
    alias: { h: "help", m: "model", rc: "remote-control" },
  });

  if (parsed.help) {
    console.log(HELP);
    process.exit(0);
  }

  const projectSpec =
    parsed.project === true
      ? "auto"
      : parsed.project !== undefined &&
          parsed.project !== false &&
          String(parsed.project).trim() !== ""
        ? String(parsed.project).trim()
        : null;

  const rawMaxLimitWait =
    parsed["max-limit-wait"] !== undefined ? Number(parsed["max-limit-wait"]) : 360;
  const maxLimitWait = Number.isFinite(rawMaxLimitWait) && rawMaxLimitWait >= 0 ? rawMaxLimitWait : 360;

  const rawLimitBuffer =
    parsed["limit-buffer"] !== undefined ? Number(parsed["limit-buffer"]) : 60;
  const limitBuffer = Number.isFinite(rawLimitBuffer) && rawLimitBuffer >= 0 ? rawLimitBuffer : 60;

  return {
    project: projectSpec,
    owner: parsed.owner ? String(parsed.owner).trim() : null,
    issue: parsed.issue ? Number(parsed.issue) : null,
    model: parsed.model ? String(parsed.model).trim() : null,
    effort: parsed.effort ? String(parsed.effort).trim() : null,
    remoteControl: Boolean(parsed["remote-control"]),
    stop: Boolean(parsed.stop),
    replan: Boolean(parsed.replan),
    fresh: Boolean(parsed.fresh),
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
    maxLimitWait,
    limitBuffer,
    noPlan: parsed.plan === false || Boolean(parsed["no-plan"]),
    caffeinate: parsed.caffeinate !== false && !parsed["no-caffeinate"],
    dryRun: Boolean(parsed["dry-run"]),
  };
}
