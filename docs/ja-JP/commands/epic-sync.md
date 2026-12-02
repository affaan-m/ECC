---
description: エピックIssueの本文・ラベル・ローカルの調整スナップショットを GitHub から同期します。
---

# /epic-sync

エピックIssueの決定的な同期を実行します。

```bash
node scripts/github-coordination.js sync --repo <owner/repo>
```

実行内容：

1. Issue本文をエピックの正本ステートとして読み取ります。
2. 調整ブロックとラベルを突き合わせます。
3. エピックIssueごとに新しいローカルスナップショットを書き出します。
4. SQLite キャッシュを GitHub と一致させます。

互換エイリアス：

- `/projects`
- `/work-items sync-github`
