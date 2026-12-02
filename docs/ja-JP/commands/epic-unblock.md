---
description: ブロックされたエピックIssueを走査し、依存関係が完了したものを再オープンします。
---

# /epic-unblock

宣言された依存関係が完了した、ブロック中のエピックを走査します。

```bash
node scripts/github-coordination.js unblock --repo <owner/repo>
```

実行内容：

1. リポジトリ内のエピックIssueを走査します。
2. ブロック中のエピックごとに依存リストを確認します。
3. 完全にブロック解除されたエピックを ready へ移します。
4. ラベル・コメント・ローカルスナップショットを更新します。

互換エイリアス：

- `/loop-status`
