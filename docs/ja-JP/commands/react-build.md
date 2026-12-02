---
description: React のビルド失敗（Vite、webpack、Next.js、CRA、Parcel、esbuild、Bun）を段階的に修正します — JSX/TSX のコンパイルエラー、ハイドレーションの不一致、サーバー／クライアントコンポーネント境界の失敗、型の欠落。最小限の外科的修正のために react-build-resolver エージェントを呼び出します。
---

# React Build and Fix

このコマンドは **react-build-resolver** エージェントを呼び出し、最小限の変更で React ビルドエラーを段階的に修正します。

## このコマンドの機能

1. **ビルドシステムの検出**: Vite、webpack、Next.js、CRA、Parcel、esbuild、Bun を識別
2. **ビルドの実行**: プロジェクトのビルドスクリプトを実行
3. **エラーの解析**: レイヤー別にグループ化（TypeScript／バンドラー設定／ランタイム／ハイドレーション）
4. **段階的修正**: 一度に1つのエラー、各変更後にビルドを再実行
5. **サマリーのレポート**: 修正されたものと残っているものを表示

## 使用するタイミング

以下の場合に `/react-build` を使用します：

- `npm run build`（または pnpm/yarn/bun の同等コマンド）が失敗する場合
- TypeScript や React のアップグレード後の JSX/TSX コンパイルエラー
- ランタイムでの Next.js ハイドレーション不一致エラー
- App Router でのサーバー／クライアントコンポーネント境界エラー
- `react`、`react-dom`、`@types/react`、バンドラーのインストールやアップグレード後
- React に関する型の欠落や「module not found」エラー

## スコープ

このコマンドは **React のビルド／バンドラー／ランタイムのハイドレーション** の失敗を担当します。React が関与しない純粋な TypeScript の型エラーには、代わりに `/build-fix`（汎用）を使用します。

## 実行される診断コマンド

```bash
# Project build script (preferred)
npm run build --if-present
pnpm build 2>/dev/null
yarn build 2>/dev/null
bun run build 2>/dev/null

# Standalone typecheck
npm run typecheck --if-present
tsc --noEmit -p tsconfig.json

# Bundler-specific fallback
next build                          # Next.js
vite build                          # Vite
react-scripts build                 # CRA
webpack --mode=production           # webpack
parcel build src/index.html         # Parcel
bun build ./src/index.tsx --outdir=dist
```

## セッション例

````text
User: /react-build

Agent:
# React Build Resolution

## Build System Detected
Vite (vite.config.ts present, @vitejs/plugin-react in deps)

## Initial Diagnostics

```bash
$ npm run build
> tsc -b && vite build

src/components/UserCard.tsx:1:8 - error TS6133: 'React' is declared but its value is never read.
src/components/Modal.tsx:12:15 - error TS7016: Could not find a declaration file for module 'react-portal'.
src/pages/Home.tsx:42:5 - error: 'useState' is not defined
```

Errors found: 3

## Fix 1: Old JSX transform leftover

File: src/components/UserCard.tsx:1
Cause: `tsconfig.json` already uses `"jsx": "react-jsx"`; the explicit `import React` is unused.

```tsx
// Removed
- import React from 'react';
```

```bash
$ npm run build
# 2 errors remaining
```

## Fix 2: Missing types

File: src/components/Modal.tsx
Cause: `@types/react-portal` not installed.

```bash
$ npm i -D @types/react-portal
added 1 package
```

```bash
$ npm run build
# 1 error remaining
```

## Fix 3: Missing hook import

File: src/pages/Home.tsx
Cause: `useState` referenced but not imported.

```tsx
- import { useEffect } from "react";
+ import { useEffect, useState } from "react";
```

```bash
$ npm run build
# Build successful!
```

## Final Verification

```bash
$ npm run build
✓ built in 2.34s

$ npm test
✓ 47 tests passed
```

## Summary

| Metric | Count |
|--------|-------|
| Build errors fixed | 3 |
| Files modified | 2 |
| Dependencies added | 1 (@types/react-portal) |
| Remaining issues | 0 |

Build Status: PASS: SUCCESS
````

## 修正される一般的なエラー

| エラー | 典型的な修正 |
|---|---|
| `'React' is not defined` | tsconfig で `"jsx": "react-jsx"` を設定（React 17+） |
| `@types/react` の欠落 | `npm i -D @types/react @types/react-dom` |
| `Unexpected token '<'` | `@vitejs/plugin-react`／`babel-loader` を追加 |
| `You're importing a component that needs useState`（Next.js） | `"use client"` を追加するか、フックをクライアントコンポーネントの子へ移動 |
| `Module not found: Can't resolve 'fs'`（Next.js） | `fs` のインポートを削除するか、ロジックをサーバーコンポーネント／API ルートへ移動 |
| `Hydration failed because the initial UI does not match` | `Date.now()`／`Math.random()`／`window.*` を `useEffect` へ移動 |
| `Invalid hook call` | React のコピーが複数 — `resolutions`／`overrides` で重複を排除 |
| `Element type is invalid` | デフォルトインポートと名前付きインポートの不一致 |

## 修正戦略

1. **まずコンパイルエラー** — コードがビルドできなければならない
2. **次にハイドレーションエラー** — 本番の正確さに影響する
3. **3番目にバンドラー設定** — プラグイン／ローダーの正しさを回復
4. **一度に1つの修正** — 各変更を検証
5. **最小限の変更** — 説明なしに `// @ts-ignore` を決して使わない
6. **各修正後に再実行** — 新しいエラーを即座に表面化

## 停止条件

以下の場合、エージェントは停止してレポートします：

- 同じエラーが3回の試行後も持続する場合
- 修正が、解決するより多くのエラーを導入する場合
- ビルド解決を超えるアーキテクチャの変更が必要な場合（例：RSC 境界の再設計）
- バンドラーのバージョンが、インストール済みの React メジャーをサポートしなくなった場合

## 関連コマンド

- `/react-test` — ビルドがグリーンになった後にテストを実行
- `/react-review` — ビルド成功後にコード品質をレビュー
- `/build-fix` — 汎用のビルド修正（React 以外）
- `verification-loop` スキル — 完全な検証ループ

## 関連

- Agent: `agents/react-build-resolver.md`
- Skills: `skills/react-patterns/`, `skills/frontend-patterns/`
- Rules: `rules/react/coding-style.md`, `rules/react/patterns.md`
