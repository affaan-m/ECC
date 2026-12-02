---
description: バグ修正のオーケストレーション — 失敗する回帰テストとして再現し、グリーンまで修正し、レビュー、ゲート付きコミット。orch-fix-defect スキルのラッパー。
---

# /orch-fix-defect

**orch-fix-defect** オーケストレーターを手動で起動します：赤いテストでバグを証明し、グリーンまで修正します。

## 使い方

```
/orch-fix-defect <what is broken>
```

使用例：

```
/orch-fix-defect poller crashes on empty NWS response
/orch-fix-defect login returns 500 when email has a plus sign
```

## このコマンドの動作

`orch-fix-defect` スキルを、`$ARGUMENTS` をリクエストとして呼び出します。スキルは（共有の `orch-pipeline` エンジン経由で）以下を行います：

1. サイズを分類します（デフォルトの下限：小、しばしば自明）。根本原因が不明瞭な場合は `code-explorer` でスコープを絞ります。
2. バグを再現する**新しい失敗する回帰テストを書き**、グリーンになるまで修正します。（バグを先に証明することが、これを微調整ではなく修正たらしめる点です。）
3. `code-reviewer`（＋欠陥が機微な経路にある場合は `security-reviewer`）にかけます。
4. conventional な `fix:` コミットとしてコミットします。→ **ゲート2**（コミット前に確認）。

これは、振る舞いが**壊れている／間違っている**場合にのみ使います — 意図的な変更（`/orch-change-feature`）や新しい機能（`/orch-add-feature`）には使いません。

`$ARGUMENTS` が空の場合は、欠陥の内容をユーザーに尋ねます。
