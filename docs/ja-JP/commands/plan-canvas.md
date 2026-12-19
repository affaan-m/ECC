---
description: 計画や HTML 成果物をブラウザの Plan Canvas で開き、注釈と承認によるレビューを行います。フルワークフローとルールをカバーする plan-canvas スキルに対する、薄いスラッシュコマンドのエントリーポイントです。
argument-hint: "[path/to/artifact.plan.md | path/to/artifact.html]"
---

# Plan Canvas Command

ローカルの成果物を Plan Canvas — ECC のブラウザレビュー画面 — で開きます。ユーザーはページを離れることなく、要素に注釈を付け、あなたとチャットし、計画を承認するか変更を要求できます。

このコマンドは `plan-canvas` スキルに対する薄いエントリーポイントです。フルワークフローとルールはそのスキルに従ってください。

## このコマンドの動作

1. 成果物を解決します：指定されたパス、なければ最も最近変更された `.claude/plans/*.plan.md`、なければ何をレビューするか尋ねます。
2. `ecc-plan-canvas open <artifact>` — ユーザーのブラウザを開きます。
3. `ecc-plan-canvas await <artifact>` — フィードバック、判定、またはセッション終了までブロックします。起動したままにします。
4. フィードバックを成果物ファイルに適用し（キャンバスはライブリロードします）、`await <artifact> --reply "..."` で返答し、ユーザーが承認するかセッションを終えるまで繰り返します。

`approve` の判定は `/plan` 形式のゲートにおける計画確認として扱います：ポーリングを止め、セッションを `end` し、実装を開始します。

## 例

```
User: /plan-canvas .claude/plans/notifications.plan.md

Assistant: (runs open + await, browser opens)
...user clicks "Request changes" with two annotations...
Assistant: (edits the plan, replies in-canvas, awaits again)
...user clicks "Approve plan"...
Assistant: Plan approved in the canvas — starting implementation.
```

## 関連

- `plan-canvas` スキル — フルワークフロー、フィードバック JSON の形状、ルール
- `/plan` — このコマンドがレビューする計画成果物を生成します
- ソース：`scripts/plan-canvas.js`、`scripts/lib/plan-canvas/`
