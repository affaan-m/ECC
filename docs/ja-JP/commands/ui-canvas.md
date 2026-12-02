---
description: UI コンポーネントのモックアップをブラウザの UI Canvas でプレビューし、ユーザーが直接編集（移動、リサイズ、テキスト、削除、再スタイル）し、ビューポートをまたいでテストし、あなたとチャットし、Save and Finish をクリックします。その後、エクスポートされたデザインを実際に構築します。ui-canvas スキルに対する薄いエントリーポイント。
argument-hint: "[path/to/component.html] [--viewport mobile|desktop|WxH]"
---

# UI Canvas Command

自己完結した HTML モックアップを UI Canvas — ECC のブラウザプレビュー画面 — で開きます。ユーザーはコンポーネントを直接調整し、デスクトップ、モバイル、正確な寸法を切り替え、あなたとチャットし、編集済みデザインをエクスポートして仕上げます。それをあなたが実装します。

このコマンドは `ui-canvas` スキルに対する薄いエントリーポイントです。モックアップのルール、フィードバック JSON、エクスポートの扱いはそのスキルに従ってください。

## このコマンドの動作

1. モックアップを解決します：指定されたパス、なければユーザーが議論しているコンポーネント用に1つ書きます（`.claude/previews/<name>.html`、実在のブランドトークン、現実的なコピー）、なければ何をプレビューするか尋ねます。
2. `ecc-ui-canvas open <file> [--viewport …] [--title …]` でブラウザを開きます。
3. `ecc-ui-canvas await <file>` は、ユーザーがチャットするか、Apply to file をクリックするか、Save and Finish をクリックするか、終了するまでブロックします（バックグラウンドで実行します）。
4. `chat` の場合：`typing --state thinking` を合図し、モックアップファイルを編集し（プレビューはライブリロードし、保留中の編集を保持します）、`await <file> --reply "…"` で返答し、繰り返します。
5. `edits` の場合：`exportPath` からモックアップを書き直し、そのフィードバック ID を `await <file> --ack fb-123 --reply "…"` で確認応答し、待機を続けます。実際に取り込んだバッチだけを確認応答します。無関係な保存ではキューに入った編集が保持されます。
6. `finish` の場合：`exportPath` と `editsPath` を読み、その正確なデザインを実際のコンポーネントに実装し、リポジトリのルールに従ってコミットし、チャットで報告します。

## 例

```
User: /ui-canvas .claude/previews/pricing-card.html --viewport mobile

Assistant: (runs open + await, browser opens on the mobile frame)
...user resizes the image, deletes the secondary button, selects the card and sends "change this to dark gray in the brand colors"...
Assistant: (typing → edits background to var(--gray-800) → replies in-canvas → awaits)
...user clicks Save and Finish...
Assistant: Pricing card approved in the canvas: 5 hand edits plus the gray background. Porting the exported design into PricingCard.tsx now.
```

## 関連

- `ui-canvas` スキル：モックアップのルール、フィードバック JSON の形状、エクスポートの処理
- `/plan-canvas`：ドキュメントレビューの対向コマンド（同じサーバー）
- `frontend-design-direction`、`artifact-design`：モックアップの視覚ガイダンス
- ソース：`scripts/ui-canvas.js`、`scripts/lib/ui-canvas/`
