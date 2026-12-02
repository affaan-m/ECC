---
description: エピックIssueをクレームし、調整ステートに記録して、ローカルの担当状態を同期します。
---

# /epic-claim

1つの作業単位の正本として、エピックIssueをクレームします。

調整スクリプトを使います：

```bash
node scripts/github-coordination.js claim <issue-number> --repo <owner/repo> --actor <login>
```

実行内容：

1. Issue本文と調整ブロックを読み込みます。
2. GitHub の Issue ステートでエピックをクレーム済みにします。
3. ラベルとローカルの SQLite キャッシュを更新します。
4. クレームの監査コメントを追加します。

互換エイリアス：

- `/orch-add-feature`
- `/orch-change-feature`
- `/prp-implement`
