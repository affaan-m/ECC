---
name: skill-host-compat
description: スキルの PR の前に、ECC スキルを Codex／Cursor 安全なフロントマターと Claude 専用の置換について lint します。
command: true
---

# Skill Host Compatibility

キュレーションされた `skills/` を、Codex 安全なフロントマターと Claude 専用の置換について lint します。

## 実装

ホスト互換バリデーターを実行します：

PRのチェックでは、レビュー対象のECCチェックアウト内で実行します。別にインストールされたプラグインは使いません。

```bash
ECC_ROOT="$(git rev-parse --show-toplevel)" &&
node "$ECC_ROOT/scripts/ci/validate-skill-host-compat.js"
```

失敗させずにインベントリ件数を出します：

```bash
ECC_ROOT="$(git rev-parse --show-toplevel)" &&
node "$ECC_ROOT/scripts/ci/validate-skill-host-compat.js" --inventory
```

## 使い方

```
/skill-host-compat                 # Fail on substitutions and Codex drift
/skill-host-compat --inventory     # JSON counts, exit 0
/skill-host-compat --strict-checklist
```

## やること

1. ECC ルートから `scripts/ci/validate-skill-host-compat.js` を実行します
2. ERROR 行と WARN 行をユーザーに見せます
3. 置換エラーについては、影響を受ける Codex／Cursor 投影で Claude の環境変数を解決します。`$CLAUDE_PROJECT_DIR` を `$(pwd)` か明示的なパスに書き換えます
4. Codex キーのエラーについては、コピー側で `origin`／`version`／`argument-hint` を落とします
