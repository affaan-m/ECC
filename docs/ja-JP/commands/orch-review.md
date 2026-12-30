---
description: 差分（ローカルの変更または GitHub PR）に対して orch-review のネイティブ Workflow を実行し、ブロッキングと助言の指摘を報告します。orch-review ワークフローの窓口。ファンアウトと重複排除を備えた、ネイティブ Workflow による敵対的検証付きの多面元レビューに使います。ステップバイステップのチェックリストには /code-review を、マルチエージェントのパスには /review-pr を使います。
argument-hint: "[pr-number | pr-url | blank for local uncommitted changes]"
---

# /orch-review

`workflows/orch-review.workflow.js` の窓口 — orch-pipeline フェーズ5（レビュー）のネイティブ Workflow 移植版です。このコマンドは差分を計算し、ワークフローに渡し、結果を提示します。ファンアウト（次元ごとに1人のレビュアー、重複排除、敵対的検証）はワークフローが担い、入力と出力はこのコマンドが担います。

**入力**：$ARGUMENTS

---

## モード選択

| 入力 | モード |
|---|---|
| 空 | **ローカルモード** — コミットされていない変更をレビュー |
| 数値（例：`42`）または PR URL | **PR モード** — GitHub PR をレビュー |

---

## フェーズ1 — 収集

統一差分と、ワークフローが必要とするメタデータを構築します。

**ローカルモード：**

レビュー対象の新規ファイルは、ユーザー自身が `git add -- <path>` でステージしてください。`git ls-files --others --exclude-standard` に対象の未追跡ファイルがあれば、差分が空でもレビュー完了とせず、ステージ後に再実行します。追跡済み変更と新規ファイルが混在する場合も同様です。

```bash
git diff --name-only HEAD          # changedFiles
git diff HEAD                      # diff text
```

差分が空の場合は停止します：「レビューするものがありません。」

**PR モード：**

`$ARGUMENTS` は安全な整数、または厳密な `https://github.com/<owner>/<repo>/pull/<N>` 形式のみ受け付けます。余分なテキスト、シェルのメタ文字、非PR URLを拒否します。生の引数をシェルに渡してはいけません。URLからは番号 `<NUMBER>` と検証済みの `<OWNER>/<REPO>` の両方を保持します。整数のみなら現在のリポジトリを `gh repo view --json nameWithOwner --jq .nameWithOwner` で解決します。以下の `<OWNER>/<REPO>` は解決したリポジトリです：

```bash
gh pr diff <NUMBER> --repo <OWNER>/<REPO>                       # diff text
gh pr view <NUMBER> --repo <OWNER>/<REPO> --json files \
  --jq '.files[].path'                    # changedFiles
```

PR が見つからない場合は、エラーで停止します。

次に、変更ファイルの支配的な拡張子から `language` を導出します（例：`.ts`／`.tsx` は `typescript`、`.py` は `python`、`.go` は `go`）。変更が混在している場合やコードでない場合は未設定のままにします — ワークフローは言語固有のレビュアーを単にスキップします。

## フェーズ2 — 呼び出し

Workflow ツールを呼び出します。ワークフローは自身の入力を検証し、差分が欠けているか空の場合はクローズドに失敗するため、常に空でない `diff` を渡します。

```jsonc
Workflow({
  scriptPath: "workflows/orch-review.workflow.js",
  args: {
    diff: "<unified diff text from Phase 1>",   // required
    language: "typescript",                      // optional
    changedFiles: ["src/auth.ts"]                // optional — feeds the security trigger
  }
})
```

ワークフローはレビュアーを並列にファンアウトし、正規化した証拠スニペットで指摘を重複排除し、一意な CRITICAL／HIGH の指摘すべてに敵対的検証者を実行します。返却値は次のとおりです：

```jsonc
{
  "verdict": "APPROVE" | "CHANGES_REQUESTED",
  "incomplete": false,                 // true if a review dimension failed to run
  "failedDimensions": [ /* { dimension, error } */ ],
  "blocking": [ /* confirmed CRITICAL/HIGH + unverifiable findings */ ],
  "advisory": [ /* MEDIUM/LOW + adversarially-refuted findings */ ],
  "stats": { "dimensions": 3, "failed": 0, "raw": 11, "unique": 4, "confirmed": 3, "unverified": 0, "uncertain": 0, "refuted": 1 }
}
```

## フェーズ3 — 報告

結果をユーザーに提示します（これが人間によるレビューゲートです。ワークフローは何もコミットしません）：

- `verdict` と `stats` の行（次元数、生 → 一意への集約）を先頭に置きます。
- すべての `blocking` の指摘を、ファイル、重大度、証拠とともに列挙します — これらはコミット前に解消しなければなりません。「検証できなかった」とタグ付けされた指摘は設計上 `blocking` に残ります。手動確認が必要なものとして明示してください。
- `advisory` の指摘を簡潔に列挙します（MEDIUM／LOW と、検証者に反証された項目）。
- `incomplete` が true の場合は、`failedDimensions` のどの次元が実行されなかったかと、そのため判定がクリーンな承認ではないことを述べます。

## フェイルクローズド契約

レビューを完全に実行できなかった場合、このコマンドはクリーンな APPROVE を提示してはいけません。Workflow ツール自体がエラーになった場合は、その失敗を報告します — 手作業のレビューにフォールバックせず、差分が承認されたかのような印象を与えません。

---

## エッジケース

- **`gh` CLI がない（PR モード）**：停止し、PR モードには `gh` が必要だとユーザーに伝えます。コミット済みPRのレビューは、`gh` を導入・復旧してから再実行します。ローカルモードが扱うのは未コミット変更のみです。
- **大きな差分**：ワークフローはレビュアーの同時実行数を自動で制限するため、大きな差分は遅くなりますが安全です。時間がかかる可能性があるとユーザーに警告します。
- **バイナリや生成ファイル**：呼び出し前に `changedFiles` から除外します — レビュー可能な内容がないままセキュリティトリガーにノイズを加えます。
