---
description: Composition API の正確さ、リアクティビティ、コンポーザブルのパターン、テンプレートのセキュリティ、アクセシビリティ、Vue 固有の性能に関する包括的な Vue.js コードレビュー。vue-reviewer エージェントを呼び出します（.vue/.ts の変更では typescript-reviewer も併せて実行）。
---

# Vue Code Review

このコマンドは、Vue 固有のコードレビューのために **vue-reviewer** エージェントを呼び出します。`.vue` ファイルや Vue を含む `.ts`／`.js` ファイルに触れるプルリクエストでは、`vue-reviewer` と `typescript-reviewer` の両方を実行すべきです — それぞれが異なるレーンを担当します。

## このコマンドの機能

1. **Vue の変更を識別**: `git diff` で変更された `.vue` ファイルと Vue 関連の `.ts`／`.js` ファイルを探す
2. **Lint の実行**: `eslint-plugin-vue` とともに `eslint` を実行
3. **型チェック**: `npx --no-install vue-tsc --noEmit` またはプロジェクトの正本の型チェックコマンドを実行
4. **Vue のレーンのみをレビュー**: リアクティビティ、コンポーザブル、テンプレートのセキュリティ、アクセシビリティ、Vue 固有の性能
5. **レポートの生成**: 問題を重大度別に分類（CRITICAL／HIGH／MEDIUM）

## 使用するタイミング

以下の場合に `/vue-review` を使用します：

- PR やコミットが `.vue` ファイルに触れる場合
- Vue コンポーネント、コンポーザブル、Pinia ストアを書いたり変更したりした後
- Vue コードをマージする前
- テンプレートのセキュリティ監査（`v-html`、URL バインディング）
- 新しいコンポーザブルの正確さのレビュー
- Vue Router のガードとナビゲーションの監査
- Nuxt のサーバールートや SSR 固有のコードのレビュー

Vue のインポートがない純粋な `.ts`／`.js` の変更には、`/code-review`（汎用）を使うか、`typescript-reviewer` を直接呼び出します。

## `/code-review` および TypeScript レビューとのスコープの違い

| ツール | スコープ |
|---|---|
| `vue-reviewer`（このコマンド） | リアクティビティ、コンポーザブル、テンプレートのセキュリティ、a11y、Vue の性能、Pinia/Router |
| `typescript-reviewer` | 汎用 TS/JS — `any` の乱用、非同期の正確さ、Node のセキュリティ |
| `security-reviewer` | プロジェクト全体のセキュリティ監査 |
| `/code-review` | 汎用のコミットされていない変更や PR のレビュー |

`.vue`／Vue 関連の PR では、`vue-reviewer` と `typescript-reviewer` の両方を呼び出します。それぞれの指摘は設計上重なりません。

## レビューカテゴリ

### CRITICAL（必須修正）

- サニタイズされていない入力での `v-html`
- 検証されていないユーザー URL での `:href`／`:src`（`javascript:`、`data:`）
- クライアントバンドル内の秘密情報（`VITE_*`、Nuxt の `public` runtimeConfig）
- 入力検証のないサーバーエンドポイント（Nuxt Nitro）
- セッショントークンへの `localStorage`／`sessionStorage`
- Vue < 3.5 でのリアクティブな props の分割代入（リアクティビティが壊れる）
- `reactive()` オブジェクトの置き換え（ウォッチャーが壊れる）
- `.value` ではなく ref オブジェクト自体を追跡するウォッチャーのソース

### HIGH（修正すべき）

- モジュールスコープの副作用を持つコンポーザブル
- コンポーザブルでのクリーンアップの欠落（ウォッチャー、インターバル、リスナー）
- `:key` のない、または `key={index}` の `v-for`
- 同じ要素での `v-if` ＋ `v-for`
- props の変更
- props 検証の欠落
- リダイレクトなしに false を返すルートガード
- トップレベルで分割代入された `useRoute().params`（スナップショット）
- setter のない computed にバインドされた `v-model`
- アクセシビリティ違反（ラベルの欠落、意味を持たない対話要素）
- アクション外でのストアプロパティの直接変更

### MEDIUM（検討）

- 新しい Vue 3 コードでの Options API
- 300行を超えるコンポーネント
- `v-if` の方が適切な場面での `v-show`（またはその逆）
- `<KeepAlive>` への `:max` の欠落
- 大きく置き換わるデータへの `shallowRef` の欠落
- 検証済みのフォームライブラリではなく自前の検証
- 必要以上を公開する `defineExpose`
- `v-bind="$attrs"` 使用時に無効化されていない `inheritAttrs`

## 実行される自動チェック

```bash
# Lint (required)
npx eslint . --ext .vue,.ts,.js

# Vue-specific typecheck
if node -e "const p=JSON.parse(require('fs').readFileSync('package.json','utf8'));process.exit(typeof p.scripts?.typecheck === 'string' ? 0 : 1)" >/dev/null 2>&1; then
  npm run typecheck || exit $?
elif [ -f tsconfig.json ]; then
  if [ -x node_modules/.bin/vue-tsc ] || node -e "require.resolve('vue-tsc/package.json')" >/dev/null 2>&1; then
    npx --no-install vue-tsc --noEmit || exit $?
  elif command -v vue-tsc >/dev/null 2>&1; then
    vue-tsc --noEmit || exit $?
  else
    echo 'Vue typechecker unavailable for this TypeScript project.' >&2
    exit 1
  fi
fi

# Targeted security rules
npx eslint . --rule 'vue/no-v-html: warn' \
              --rule 'vue/no-template-target-blank: error'

# Supply-chain
npm audit
```

`eslint-plugin-vue` の欠落は引き続き HIGH の設定問題です。Vueの型チェッカーの欠落はTypeScriptチェックが設定されている場合に HIGH とします。型チェックを設定していないJSのみのプロジェクトは、その指摘なしでスキップできます。プロジェクトのtypecheckスクリプトとローカルのコンパイラを優先し、ローカルにない場合だけPATH上のコンパイラを使います。ローカルの型チェックが失敗しても、別のコンパイラで置き換えてはなりません。

## 使用例

````text
User: /vue-review

Agent:
# Vue Code Review Report

## Files Reviewed
- src/components/UserCard.vue (modified)
- src/composables/useUser.ts (new)
- src/stores/useUserStore.ts (modified)

## Lint Results
PASS: eslint clean
PASS: vue-tsc clean

## Issues Found

[CRITICAL] Unsanitized v-html
File: src/components/UserCard.vue:15
Issue: User-controlled bio rendered as raw HTML via v-html.
Why: XSS via stored script tags in user input.
Fix: Sanitize with DOMPurify or render as text:
```vue
<script setup>
import DOMPurify from "dompurify";
import { computed } from "vue";
const safeBio = computed(() => DOMPurify.sanitize(user.bio));
</script>
<template>
  <div v-html="safeBio" />
</template>
```

[HIGH] Watcher in composable missing cleanup
File: src/composables/useUser.ts:22
Issue: `watch` callback fires fetch without AbortController; stale responses can overwrite newer data.
Fix: Use onCleanup to abort:
```ts
watch(userId, async (newId, _old, onCleanup) => {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  try {
    const data = await fetch(`/api/users/${newId}`, { signal: controller.signal });
    if (!data.ok) throw new Error(`Request failed: ${data.status}`);
    user.value = await data.json();
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return;
    throw error;
  }
});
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

- ビルドが壊れている場合は先にプロジェクトのビルドコマンドを実行
- テストを実行してコンポーネントテストが通ることを確認
- Vue コードをマージする前に `/vue-review` を実行
- 同じ PR の Vue 固有でない関心事には `/code-review` を使用

## 関連

- Agent: `agents/vue-reviewer.md`
- Companion agent: `agents/typescript-reviewer.md` (run alongside for Vue-related TS/JS)
- Skills: `skills/vue-patterns/`
- Rules: `rules/vue/`
