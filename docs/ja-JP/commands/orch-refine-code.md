---
description: 振る舞いを保持するリファクタリングのオーケストレーション — テストのグリーンを確認し、振る舞いを変えずに再構成し、グリーンを維持し、レビュー、ゲート付きコミット。orch-refine-code スキルのラッパー。
---

# /orch-refine-code

**orch-refine-code** オーケストレーターを手動で起動します：既存のテストスイートをセーフティネットとして、振る舞いを同一に保ちながら構造を改善します。

## 使い方

```
/orch-refine-code <what to restructure>
```

使用例：

```
/orch-refine-code extract the NWS HTTP client out of poller.py
/orch-refine-code remove dead code and duplication in the dashboard module
```

## このコマンドの動作

`orch-refine-code` スキルを、`$ARGUMENTS` をリクエストとして呼び出します。スキルは（共有の `orch-pipeline` エンジン経由で）以下を行います：

1. サイズを分類します（デフォルトの下限：標準 — 再構成は複数ファイルに触れます）。
2. コードに触れる**前に**、関連テストが存在し**グリーンである**ことを確認します。カバレッジが薄い場合は先に特性テストを追加します。再構成を計画します。→ **ゲート1**。
3. 小さなステップで再構成し、その都度テストを再実行します（新しい振る舞いテストはなし — 既存スイートが振る舞いの不変を証明します）。デッドコード／重複の掃除は `refactor-cleaner` に委譲します。
4. `code-reviewer` にかけ、`refactor:` としてコミットします（差分は振る舞い中立でなければなりません）。→ **ゲート2**。

これは、振る舞いが変わっては**ならない**場合にのみ使います。振る舞いが少しでも変わるべき場合は、`/orch-change-feature` か `/orch-fix-defect` を使います。

`$ARGUMENTS` が空の場合は、何をリファインするかユーザーに尋ねます。
