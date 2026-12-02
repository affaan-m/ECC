---
description: 動作している既存機能を新しい望ましい振る舞いに変更するオーケストレーション — テストを新しい仕様に更新し、実装を変更し、レビュー、ゲート付きコミット。orch-change-feature スキルのラッパー。
---

# /orch-change-feature

**orch-change-feature** オーケストレーターを手動で起動します：すでに動作している振る舞いを、テストファーストで新しい望ましい仕様に変更します。

## 使い方

```
/orch-change-feature <the new desired behavior>
```

使用例：

```
/orch-change-feature make nws-poller alert at 2 warnings instead of 3
/orch-change-feature instead of sorting by date, sort by priority
```

## このコマンドの動作

`orch-change-feature` スキルを、`$ARGUMENTS` をリクエストとして呼び出します。スキルは（共有の `orch-pipeline` エンジン経由で）以下を行います：

1. サイズを分類し（デフォルトの下限：小）、ティアを述べます。
2. 新しい振る舞いに調査が必要な場合のみ軽い計画を行います。→ **ゲート1**（変更後テストの計画を承認）。
3. **既存のテストを更新して**新しい振る舞いを表現し、グリーンになるまで実装を変更します。（テストを先に変えることが、これを修正ではなく微調整たらしめる点です。）
4. `code-reviewer`（＋セキュリティトリガーでは `security-reviewer`）にかけ、コミットします。→ **ゲート2**。

これは、機能が**動作している**が振る舞いを変えるべき場合にのみ使います — バグ（`/orch-fix-defect`）やまったく新しい機能（`/orch-add-feature`）には使いません。

`$ARGUMENTS` が空の場合は、どの振る舞いを変えるべきかユーザーに尋ねます。
