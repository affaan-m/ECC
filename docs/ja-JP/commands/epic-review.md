---
description: エピックのレビュー状態（依頼済み／承認済み／変更依頼）を記録します。
---

# /epic-review

エピックIssueのレビュー状態を調整します。

```bash
node scripts/github-coordination.js review <issue-number> --repo <owner/repo> --review approved
```

実行内容：

1. 調整ブロックのレビュー状態を更新します。
2. レビューラベルを GitHub へ同期します。
3. レビュー結果を監査コメントに記録します。
4. ローカルキャッシュを Issue本文と一致させます。

互換エイリアス：

- `/review-pr`
- `/code-review`
