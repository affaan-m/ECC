---
description: 検証済みのエピック更新を、Issueとローカルキャッシュへ公開します。
---

# /epic-publish

検証済みの調整更新を GitHub へ公開します。

```bash
node scripts/github-coordination.js publish <issue-number> --repo <owner/repo>
```

実行内容：

1. 公開前にエピックを再検証します。
2. Issue本文の調整ブロックを更新します。
3. 簡潔な公開コメントを追加します。
4. 最終のローカルスナップショットを記録します。

互換エイリアス：

- `/pr`
- `/prp-pr`
