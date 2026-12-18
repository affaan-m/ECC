---
description: ローカルのエージェントセッションログからトークン使用量の統計カードを描画し、SVGファイルを書き出してパスを報告します。token-card スキルを呼び出します。
argument-hint: "[--out PATH] [--theme auto|light|dark] [--dry-run]"
---

# Token Card

薄い互換シム。ワークフローは **token-card** スキル（`skills/token-card/SKILL.md`）にあり、そちらが正本の窓口です。このコマンドはスラッシュコマンドのハーネスがスキルに到達できるようにするために存在します。

## 使い方

```
/token-card                       # write the configured output (./tokenchit.svg by default)
/token-card --out docs/usage.svg  # write somewhere else
/token-card --theme dark
/token-card --dry-run             # report what would be written, write nothing
```

## このコマンドの動作

このマシンの AI コーディングエージェントの使用状況 — トークン、換算コスト、連続記録、エージェント別の内訳 — を、ローカルの Claude Code、Codex、Gemini CLI、OpenCode のセッションログから SVG カードとして描画し、README から参照できるファイルとして作業ツリーに書き出します。

フルワークフローはスキルに従ってください。初回のレジストリダウンロード前に必要な確認、固定された CLI バージョン、ドライランのルールを含みます。
