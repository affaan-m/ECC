---
description: エピックの準備状況・依存関係・調整ポリシーを検証します。
---

# /epic-validate

公開やレビュー引き継ぎの前に、1件のエピックIssueを検証します。

```bash
node scripts/github-coordination.js validate <issue-number> --repo <owner/repo>
```

確認内容：

1. 調整ステートが存在し、パース可能であること。
2. 検証ステートがポリシーを満たしていること。
3. 宣言された依存関係がクローズ済みであること。
4. エピックが次のワークフロー段階へ進める状態であること。

互換エイリアス：

- `/quality-gate`
