---
name: skill-retro
description: >-
  Runs a periodic retrospective on how the user's own skills (by default
  pre-flight-intent and review-guard) were actually used, from local Claude Code
  and Antigravity conversation history, and turns the evidence into a few small
  edits the user chooses. Asks for the user's own hypothesis before showing any
  data, reports invocation counts, likely missed triggers and the user's
  reactions after each use, proposes removals before additions, and keeps the
  report on this machine. Use when the user says "skill-retro", "スキルの振り返り",
  "skill を見直したい", or about a month after the last retro.
---

# Skill Retro

自作の skill を、日々の実際の使われ方を材料にして改善する振り返り。
振り返りを回すとエージェントは「足す」提案に偏り、skill は重くなって使われなくなる。だからこのスキルは、**証拠がない提案をしない**、**削る提案を先に出す**、**決めるのは人間** の3つを守る。

## 守ること

- 材料はローカルの会話履歴と、手元に残した過去の振り返り記録だけ。推測で使われ方を作らない
- 履歴には仕事のプロジェクト名やコード、発言が含まれる。dotfiles は公開リポジトリなので、**振り返りの記録・集計結果・発言の引用はリポジトリに入れない**。コミットするのは SKILL.md の変更だけで、コミットメッセージにもプロジェクト名や引用を書かない
- インストール済みのコピー（`~/.agents/skills/` など）は編集しない。編集するのは dotfiles 内の元ファイル

## 手順

### 1. 前回の記録を確認する

`~/.local/state/skill-retro/` に過去の振り返り（`YYYY-MM-DD.md`）があれば最新のものを読み、前回の仮説・採用した変更・見送った提案・次回に確かめることを把握する。
ディレクトリがなければ初回として扱う。

### 2. データを見せる前に、ユーザーの見立てを聞く

集計を出すと、その数字以外の可能性を考えにくくなる。先に次を1〜2行で書いてもらう。

- 前回から使ってみて、どの skill のどこが一番効いた／邪魔だったと思うか
- 前回の記録に「次回確かめること」があれば、その見立て

### 3. 使われ方を集める

この SKILL.md と同じディレクトリにある `scripts/collect.mjs` を実行する（Node.js 22.5 以降。依存なし、読み取りのみ）。

```bash
node <このスキルのディレクトリ>/scripts/collect.mjs --since <前回の振り返り日、なければ30日前> [--skills pre-flight-intent,review-guard]
```

出力は JSON で、ターミナルに大きく出さず必要な部分だけ読む。

- `summary`: skill ごとの呼び出し回数とセッション数。`byToolAndTrigger` は `claude-code/model`（エージェントが自動で呼んだ）、`claude-code/user`（ユーザーが `/` で呼んだ）、`antigravity/model` など
- `missedReviewGuardCandidates`: skill のインストール後に `gh pr create` を実行したのに `review-guard` を呼ばなかったセッション。推定であり、コマンド文字列に `gh pr create` を含むだけのものも拾うので、ユーザーに確認する
- `sessions[].messages`: skill が呼ばれた後のユーザーの発言（各400字まで）。省略の指示・修正・不満・好評はここから読み取る
- `antigravity.unreadable`: 読めなかった Antigravity の会話。1件以上あれば Antigravity の更新で形式が変わった可能性があるので、件数とエラーをそのまま報告する（スクリプトの修正が必要）

これは実行した PC の履歴だけ。ほかの PC で使った分は含まれないことをユーザーに伝える。

### 4. 材料が足りるか判定する

skill ごとに、呼び出しが **3回未満** なら中身についての改善案は出さず「材料不足」とする。
その場合でも次は報告してよい。

- 呼ばれた回数そのもの（0回なら、まず description＝呼ばれる条件の問題か、単に機会がなかったのかをユーザーに聞く）
- 呼ばれるべきだった候補（`missedReviewGuardCandidates`）

### 5. 事実を示し、見立てと比べる

次の順で短く示す。

1. skill × ツール × 呼ばれ方の回数の表
2. 呼ばれるべきだった候補（推定であることを明記）
3. 呼ばれた後のユーザーの反応の要約。手順ごとに「省略された／修正された／役に立った」をまとめ、根拠としてセッションの日付と短い引用を添える
4. 手順2の見立て・前回の仮説との比較：当たった点／外れた点

### 6. 変更案を出す（最大5つ）

各案に、根拠（どのセッションのどの反応か）と、変更する SKILL.md の箇所を付ける。根拠のない案は出さない。並べる順番は次のとおり。

1. **削る**：繰り返し省略された・不要と言われた手順や記述
2. **呼ばれる条件を直す**：description の調整（呼ばれ損ね、または不要な場面で呼ばれた）
3. **変える**：手順の中身・順番・出力形式の調整
4. **足す**：繰り返し同じ指示を手で補っていたものだけ

どれを採用するかはユーザーが選ぶ。全部見送ってもよい。

### 7. 採用した変更を反映する

- 元ファイルの場所は `~/.agents/.skill-lock.json` の `source` と `skillPath` で確認する（`yamadayuki/dotfiles` なら、手元のクローン `${DOTFILES_PATH:-~/dotfiles}` の `config/skills/<name>/SKILL.md`）。クローンの `origin` がその `source` を指していることも確認する
- 編集後の diff をユーザーに見せる。コミット・push はユーザーの了承を得てから行う
- push 後、各 PC で `mise run up`（または `pnpx skills update -g`）を実行すると反映される

### 8. 振り返りを手元に記録する

`~/.local/state/skill-retro/YYYY-MM-DD.md` に保存する（リポジトリには入れない）。

```markdown
# Skill retro YYYY-MM-DD（対象: <since> 〜 / host: <host>）
- 見立て（実施前）: <ユーザーの言葉のまま>
- 呼び出し回数: <skill ごとの回数>
- 見立てとの比較: <当たった点／外れた点>
- 採用した変更: <skill と変更内容。コミットがあればハッシュ>
- 見送った提案と理由:
- 次回確かめること: <次の見立て>
```

最後に、次回の目安（およそ1か月後）をユーザーに伝える。
