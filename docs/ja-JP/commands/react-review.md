---
description: フックの正確さ、レンダリング性能、サーバー／クライアントコンポーネント境界、アクセシビリティ、React 固有のセキュリティに関する包括的な React/JSX コードレビュー。react-reviewer エージェントを呼び出します（TSX/JSX の変更では typescript-reviewer も併せて実行）。
---

# React Code Review

このコマンドは、React 固有のコードレビューのために **react-reviewer** エージェントを呼び出します。`.tsx`／`.jsx` ファイルに触れるプルリクエストでは、`react-reviewer` と `typescript-reviewer` の両方を実行すべきです — それぞれが異なるレーンを担当します。

## このコマンドの機能

1. **React の変更を識別**: `git diff` で変更された `.tsx`／`.jsx` ファイル（と React を含む `.ts`／`.js` ファイル）を探す
2. **Lint の実行**: `eslint-plugin-react-hooks` と `eslint-plugin-jsx-a11y` とともに `eslint` を実行
3. **型チェック**: `npx --no-install tsc --noEmit` またはプロジェクトの正本の型チェックコマンドを実行
4. **React のレーンのみをレビュー**: フックのルール、RSC 境界、アクセシビリティ、レンダリング性能、React 固有のセキュリティ
5. **レポートの生成**: 問題を重大度別に分類（CRITICAL／HIGH／MEDIUM）

## 使用するタイミング

以下の場合に `/react-review` を使用します：

- PR やコミットが `.tsx`／`.jsx` ファイルに触れる場合
- React コンポーネント、カスタムフック、ページを書いたり変更したりした後
- React コードをマージする前
- UI コンポーネントのアクセシビリティ監査
- 新しいフックのフックルールと依存関係の正確さのレビュー
- Next.js App Router のサーバー／クライアントコンポーネント境界の監査

React のインポートがない純粋な `.ts`／`.js` の変更には、`/code-review`（汎用）を使うか、`typescript-reviewer` を直接呼び出します。

## `/code-review` および TypeScript レビューとのスコープの違い

| ツール | スコープ |
|---|---|
| `react-reviewer`（このコマンド） | フックのルール、JSX、RSC、a11y、React 固有のセキュリティ、レンダリング性能 |
| `typescript-reviewer` | 汎用 TS/JS — `any` の乱用、非同期の正確さ、Node のセキュリティ |
| `security-reviewer` | プロジェクト全体のセキュリティ監査 |
| `/code-review` | 汎用のコミットされていない変更や PR のレビュー |

TSX/JSX の PR では、`react-reviewer` と `typescript-reviewer` の両方を呼び出します。それぞれの指摘は設計上重なりません。

## レビューカテゴリ

### CRITICAL（必須修正）

- サニタイズされていない入力での `dangerouslySetInnerHTML`
- 検証されていないユーザー URL での `href`／`src`（`javascript:`、`data:`）
- 入力検証のない Server Action
- クライアントバンドル内の秘密情報（`NEXT_PUBLIC_*`、`VITE_*`、`REACT_APP_*`）
- セッショントークンへの `localStorage`／`sessionStorage`
- 条件付きのフック呼び出し（フックのルール違反）
- 状態の直接変更
- コンポーネントやカスタムフックの外でのフック呼び出し

### HIGH（修正すべき）

- `useEffect`／`useMemo`／`useCallback` の依存関係の欠落（正当化なしに `exhaustive-deps` を無効化）
- 派生状態のための Effect
- クリーンアップの欠けた Effect
- ハンドラー／インターバルでの古いクロージャ
- クライアントコンポーネントでのサーバー専用インポート
- props 経由でクライアントコンポーネントへ漏れる機微データ
- 認証・認可チェックのない Server Action
- アクセシビリティ違反（ラベルの欠落、意味を持たない対話要素、ARIA の誤用）
- 動的リストでの `key={index}`
- 状態の重複、useEffect の連鎖

### MEDIUM（検討）

- 測定された効果のない過剰なメモ化
- メモ化された子への props としてのインラインの新しいオブジェクト／関数
- ルートルートのみの Suspense（段階的な表示なし）
- 仮想化のない長いリスト
- `useContext` 経由の高頻度の値
- 自前の自作検証（自明でないフォームで）
- 3レベルを超える props のバケツリレー
- 200行を超えるコンポーネント
- 新しいコードでのクラスコンポーネント

## 実行される自動チェック

```bash
# Lint (required for any meaningful review)
npx eslint . --ext .tsx,.jsx,.ts,.js

# Typecheck (skip cleanly for JS-only projects)
npm run typecheck --if-present
[ -f tsconfig.json ] && npx --no-install tsc --noEmit -p tsconfig.json

# Targeted a11y rules
npx eslint . --rule 'jsx-a11y/alt-text: error' \
              --rule 'jsx-a11y/anchor-is-valid: error' \
              --rule 'jsx-a11y/click-events-have-key-events: error'

# Supply-chain
npm audit
```

`eslint-plugin-react-hooks` や `eslint-plugin-jsx-a11y` が設定されていない場合、レビューはそのギャップを HIGH の設定問題として指摘し、続行します。

## 使用例

````text
User: /react-review

Agent:
# React Code Review Report

## Files Reviewed
- src/components/UserCard.tsx (modified)
- src/hooks/useUser.ts (new)

## Lint Results
PASS: eslint clean
PASS: typecheck clean

## Issues Found

[CRITICAL] Unsanitized dangerouslySetInnerHTML
File: src/components/UserCard.tsx:42
Issue: User-controlled bio rendered as raw HTML.
Why: XSS via stored script tags in user input.
Fix: Sanitize with DOMPurify or render as text:
```tsx
import DOMPurify from "isomorphic-dompurify";
<div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(user.bio) }} />
```

[HIGH] Effect cleanup missing
File: src/hooks/useUser.ts:18
Issue: `fetch` call without AbortController; setState on unmounted component possible.
Fix: Add AbortController and cleanup:
```ts
useEffect(() => {
  const ac = new AbortController();
  fetch(`/api/users/${id}`, { signal: ac.signal })
    .then(r => {
      if (!r.ok) throw new Error(`Request failed: ${r.status}`);
      return r.json();
    })
    .then(setUser)
    .catch(error => {
      if (error.name !== "AbortError") console.error("Failed to load user", error);
    });
  return () => ac.abort();
}, [id]);
```

## Summary
- CRITICAL: 1
- HIGH: 1
- MEDIUM: 0

Recommendation: FAIL: Block merge until CRITICAL issue is fixed
````

## 承認基準

| ステータス | 条件 |
|---|---|
| PASS: Approve | CRITICAL や HIGH の問題がない |
| WARNING: Warning | MEDIUM の問題のみ（注意してマージ） |
| FAIL: Block | CRITICAL または HIGH の問題が見つかった |

## 他のコマンドとの統合

- ビルドが壊れている場合は先に `/react-build` を実行
- `/react-test` を実行してコンポーネントテストが通ることを確認
- マージ前に `/react-review` を実行
- 同じ PR の React 固有でない関心事には `/code-review` を使用

## 関連

- Agent: `agents/react-reviewer.md`
- Companion agent: `agents/typescript-reviewer.md` (run alongside for TSX/JSX PRs)
- Skills: `skills/react-patterns/`, `skills/react-testing/`, `skills/accessibility/`
- Rules: `rules/react/`
