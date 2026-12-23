---
description: 新規機能をエンドツーエンドで構築するオーケストレーション — 調査、計画、TDD、レビュー、ゲート付きコミット。orch-add-feature スキルを起動するラッパー。
---

# /orch-add-feature

**orch-add-feature** オーケストレーターを手動で起動します：まったく新しい機能のための、ゲート付きの調査 → 計画 → TDD → レビュー → コミットのパイプラインです。

## 使い方

```
/orch-add-feature <what to add>
```

使用例：

```
/orch-add-feature add OAuth2 login to nws-poller
/orch-add-feature support CSV export in the dashboard
```

## このコマンドの動作

`orch-add-feature` スキルを、`$ARGUMENTS` をリクエストとして呼び出します。スキルは（共有の `orch-pipeline` エンジン経由で）以下を行います：

1. サイズを分類し、ティアを1行で述べます。
2. 既存のライブラリ／パターンを調査し、`task_list` を計画します。→ **ゲート1**（計画を承認）。
3. 各タスクを TDD し（新しい失敗テスト → グリーン）、`code-reviewer`（＋セキュリティトリガーに触れる場合は `security-reviewer`）にかけます。
4. conventional な `feat:` コミットとしてコミットします。→ **ゲート2**（コミット前に確認）。

両方のゲートを守ってください — ゲート1の前に実装を書かず、ゲート2の前にコミットしません。

`$ARGUMENTS` が空の場合は、追加したい機能をユーザーに尋ねます。
