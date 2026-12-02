---
description: タスクブランチを作らずに、エピックをタスクの子項目へ分解します。
---

# /epic-decompose

1件のエピックIssueについて、タスク分解を調整します。

```bash
node scripts/github-coordination.js decompose <issue-number> --repo <owner/repo>
```

実行内容：

1. エピックIssue本文から、タスクのチェックリストと依存関係への参照を読み取ります。
2. 分解結果を調整ブロックに保存します。
3. タスクブランチはワークフローの対象外のままにします。
4. 簡潔な監査コメントを追加します。

互換エイリアス：

- `/plan`
- `/prp-plan`
