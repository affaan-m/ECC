---
description: マーケティングキャンペーン全体を計画し実行します。プロダクトブリーフを受け取り、ポジショニング、ランディングページのコピー、メールシーケンス、ソーシャル投稿、広告バリエーション、動画スクリプト、コンテンツカレンダーを返します。既存コピーのコンバージョン品質のレビューもできます。これは marketing-agent に委譲するスラッシュコマンドのエントリーポイントです。会話で同じエンドツーエンドのワークフローを行う場合は marketing-campaign スキルを優先してください。
allowed-tools: ["Read", "Grep", "Glob", "WebSearch", "WebFetch", "Write"]
---

# /marketing-campaign

ブリーフからコンテンツ一式まで、マーケティングキャンペーンを計画し実行します。

## 使い方

```
/marketing-campaign                          # Prompt for brief interactively
/marketing-campaign [product brief]          # Full campaign from inline brief
/marketing-campaign copy [type]              # Single deliverable only
/marketing-campaign review [file-or-brief]   # Copy audit for conversion and brand consistency
```

## このコマンドの動作

1. **調査（Research）** — 何かを書く前に、ターゲットオーディエンスをプロファイルし、競合をマッピングします
2. **ポジショニング（Positioning）** — まずキャンペーンの角度とトーンのプロファイルを固定します
3. **コピー制作（Copy production）** — コンテンツ一式を正しい順序で生成します（ランディングページ → メール → ソーシャル → 広告 → 動画スクリプト → カレンダー）
4. **レビュー（Review）** — すべての出力をコンバージョンとブランド一貫性のチェックリストでゲートします

## モード

### フルキャンペーンモード

以下を含むプロダクトブリーフを提供します：
- プロダクト名と説明
- ターゲットオーディエンス（一般論でなく具体的に）
- プロダクトが解決する中核の問題
- 中核のベネフィット／成果
- トーンのガイダンス
- 必要なチャネル
- ローンチの目標やタイムライン

エージェントはすべてのキャンペーン成果物を順番に返し、最後にコピーレビューのサマリーを付けます。

### 単一成果物モード

```
/marketing-campaign copy landing-page
/marketing-campaign copy email-sequence
/marketing-campaign copy social-posts
/marketing-campaign copy ads
/marketing-campaign copy video-scripts
```

まずポジショニングが定義されている必要があります。単一成果物を要求する前に、フルモードを実行するか角度を提供してください。

### コピーレビューモード

```
/marketing-campaign review path/to/copy.md
/marketing-campaign review "paste copy here"
```

以下に対する構造化された監査を返します：
- 5秒の明瞭性テスト（ファーストビューのコピー）
- CTA の品質（具体的で、獲得されたもので、1ピースに1つ）
- ブランドトーンの一貫性
- 主張の具体性と裏付け可能性
- プラットフォームネイティブな適合
- チャネルをまたいだ一貫性

## ブリーフテンプレート

```markdown
Product: [name]
Description: [1-3 sentences on what it does]
Audience: [who, specifically]
Problem: [the specific pain the product solves]
Benefit: [the outcome the user gets]
Tone: [adjectives + what to avoid]
Channels: [landing page, email, LinkedIn, X, ads, video]
Goal: [launch, waitlist, signups, awareness — and timeline]
```

## 出力先

キャンペーン資産を保存する際の慣例は `.claude/campaigns/{campaign-name}/` です：

```
.claude/campaigns/product-launch/
├── positioning.md
├── landing-page.md
├── email-sequence.md
├── social-posts.md
├── ad-copy.md
├── video-scripts.md
└── content-calendar.md
```

ファイルを書く前に保存先を確認します。

## 例

```
/marketing-campaign Build a 7-day launch campaign for an AI career platform for UK university students.
```

```
/marketing-campaign copy landing-page
```

```
/marketing-campaign review .claude/campaigns/the-key/landing-page.md
```

## エージェント委譲

このコマンドは以下を呼び出します：
- `marketing-agent` — キャンペーン計画とコピー制作
- `brand-voice` — 複数の出力にまたがってトーンを固定する必要がある場合のボイス取得
- `content-engine` — プラットフォームネイティブなソーシャルコンテンツ制作
- `crosspost` — マルチプラットフォーム配信
- `market-research` — 深いオーディエンスや競合のインテリジェンス

## 関連コマンド

- `/plan` — キャンペーン前の戦略計画
- `/plan-prd` — キャンペーンのブリーフ前のプロダクト要求ドキュメント
- `/code-review` — ランディングページ実装の背後にあるコードのレビュー

---

*Part of [ECC](https://github.com/affaan-m/ECC)*
