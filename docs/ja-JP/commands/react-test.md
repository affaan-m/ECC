---
description: React の TDD ワークフローを強制します。まず React Testing Library のテストを書き（振る舞い重視、アクセシビリティファースト）、その後コンポーネントを実装します。Vitest か Jest を検出し、カバレッジ目標を検証します。
---

# React TDD Command

このコマンドは、実行時に検出される Vitest か Jest とともに、React Testing Library を使った React のテスト駆動開発を強制します。

## このコマンドの機能

1. **コンポーネントのシグネチャを定義**: コンポーネント、props の型、エクスポートをスキャフォールド
2. **まず振る舞いテストを書く**: RTL クエリ（role ファースト）、`userEvent`、ネットワークには MSW — RED
3. **テストを実行**: 正しい理由で失敗することを確認
4. **最小限のコードを実装**: 通すのに十分なだけ — GREEN
5. **リファクタリング**: テストをグリーンに保ちながら改善
6. **カバレッジを確認**: [rules/react/testing.md](../../../rules/react/testing.md) の目標を達成

## 使用するタイミング

以下の場合に `/react-test` を使用します：

- 新しい React コンポーネントやカスタムフックを実装する場合
- テストされていないコンポーネントにテストカバレッジを追加する場合
- バグを修正する場合（再現する失敗テストを先に書く）
- フォーム、ステートマシン、アクセシビリティが重要な UI を構築する場合
- RTL + Vitest/Jest ワークフローへのオンボーディング

## TDD サイクル

```
RED      -> Write failing test for the next behavior
GREEN    -> Implement minimal component code to pass
REFACTOR -> Improve component, tests stay green
REPEAT   -> Next behavior
```

## ランナーの検出

```bash
node -e 'console.log(JSON.stringify(require("./package.json").scripts || {}, null, 2))'
# Inspect runner configuration in this package and its workspace root:
find . -maxdepth 1 -type f \( -name 'vitest.config.*' -o -name 'jest.config.*' \) -print
```

テストスクリプトを参照先のワークスペースや設定ファイルまで追い、VitestかJestかを確認します。Viteの設定や依存パッケージ名だけではランナーを判定しません。両方が設定されている場合は対象テストを実行するスクリプトを選びます。

新しい Vite ベースのプロジェクトでは Vitest を優先し、既存のセットアップでは Jest を尊重します。

## セッション例

````text
User: /react-test I need a SearchInput component with debounced search

Agent:
# TDD Session: SearchInput

## Step 1: Define Signature

```tsx
// src/components/SearchInput.tsx
type Props = {
  onSearch: (query: string) => void;
  placeholder?: string;
  debounceMs?: number;
};

export function SearchInput({ onSearch, placeholder, debounceMs }: Props) {
  throw new Error("not implemented");
}
```

## Step 2: Write Behavior Tests (RED)

```tsx
// src/components/SearchInput.test.tsx
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SearchInput } from "./SearchInput";

describe("SearchInput", () => {
  test("renders with placeholder", () => {
    render(<SearchInput onSearch={() => {}} placeholder="Search users" />);
    expect(screen.getByPlaceholderText("Search users")).toBeInTheDocument();
  });

  test("calls onSearch after typing", async () => {
    vi.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const onSearch = vi.fn();
    render(<SearchInput onSearch={onSearch} debounceMs={300} />);

    await user.type(screen.getByRole("textbox"), "alice");

    expect(onSearch).not.toHaveBeenCalled();        // before debounce
    vi.advanceTimersByTime(300);
    expect(onSearch).toHaveBeenCalledWith("alice"); // after debounce

    vi.useRealTimers();
  });

  test("does not call onSearch when typing pauses then continues", async () => {
    vi.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const onSearch = vi.fn();
    render(<SearchInput onSearch={onSearch} debounceMs={300} />);

    await user.type(screen.getByRole("textbox"), "ali");
    vi.advanceTimersByTime(200);                    // mid-debounce
    await user.type(screen.getByRole("textbox"), "ce");
    vi.advanceTimersByTime(300);

    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onSearch).toHaveBeenCalledWith("alice");

    vi.useRealTimers();
  });

  test("is keyboard reachable and accessible", () => {
    render(<SearchInput onSearch={() => {}} />);
    const input = screen.getByRole("textbox");
    input.focus();
    expect(input).toHaveFocus();
  });
});
```

## Step 3: Run Tests — Verify FAIL

```bash
$ vitest run src/components/SearchInput.test.tsx

× src/components/SearchInput.test.tsx (4 tests) ✘ Error: not implemented
```

✓ Tests fail as expected.

## Step 4: Implement Minimal Code (GREEN)

```tsx
import { useEffect, useState } from "react";

export function SearchInput({ onSearch, placeholder, debounceMs = 300 }: Props) {
  const [query, setQuery] = useState("");

  useEffect(() => {
    const id = setTimeout(() => onSearch(query), debounceMs);
    return () => clearTimeout(id);
  }, [query, onSearch, debounceMs]);

  return (
    <input
      type="text"
      value={query}
      placeholder={placeholder}
      onChange={(e) => setQuery(e.target.value)}
    />
  );
}
```

## Step 5: Run Tests — Verify PASS

```bash
$ vitest run src/components/SearchInput.test.tsx

✓ src/components/SearchInput.test.tsx (4 tests) 47ms
```

## Step 6: Coverage

```bash
$ vitest run --coverage src/components/SearchInput.test.tsx

% Stmts: 100  % Branch: 100  % Funcs: 100  % Lines: 100
```

## TDD Complete!
````

## テストパターン

### 実装ではなく振る舞い

`getByRole`、`getByLabelText`、`getByText` を使います。`container.querySelector` やコンポーネントの状態へのアサーションは避けます。

### テストごとに `userEvent.setup()`

```tsx
const user = userEvent.setup();
await user.click(screen.getByRole("button", { name: /save/i }));
```

### ネットワークには MSW

```tsx
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

server.use(http.post("/api/users", () => HttpResponse.json({ id: "1" }, { status: 201 })));
```

### カスタムフック

```tsx
const { result } = renderHook(() => useCounter(0));
act(() => result.current.increment());
expect(result.current.count).toBe(1);
```

### アクセシビリティ

```tsx
import { axe } from "vitest-axe";
expect(await axe(container)).toHaveNoViolations();
```

## カバレッジ目標

| レイヤー | 目標 |
|---|---|
| Pure utilities | >=90% |
| Custom hooks | >=85% |
| Presentational components | >=80% |
| Container components | >=70% |
| Pages | E2E covered separately |

CI でしきい値を強制するよう `vitest.config.ts`／`jest.config.js` で設定します。

## 避けるべきアンチパターン

- `container.querySelector(...)` — アクセシビリティクエリを迂回する
- レンダリング回数へのアサーション
- `react` 自体のモック（`jest.mock("react", ...)`）
- 子コンポーネントのデフォルトでのモック（子に重い副作用がある場合のみモックする）
- `act()` 警告の無視 — 実際のバグの兆候
- レンダリングされたコンポーネントのスナップショットテスト（脆く、形骸化する） — 代わりに Playwright/Cypress のビジュアル差分を使う

## テストコマンド

```bash
# Vitest
vitest                              # watch
vitest run                          # one-shot
vitest run --coverage               # with coverage
vitest run path/to/file.test.tsx    # single file

# Jest
jest --watch
jest --coverage
jest path/to/file.test.tsx

# CI mode
CI=true vitest run --coverage
```

## 関連コマンド

- `/react-build` — テスト実行前にビルドエラーを修正
- `/react-review` — 実装後にレビュー
- `verification-loop` スキル — 完全な検証ループ

## 関連

- Skills: `skills/react-testing/`, `skills/tdd-workflow/`, `skills/accessibility/`, `skills/e2e-testing/`
- Rules: `rules/react/testing.md`
- Agents: `react-reviewer` (reviews test quality), `tdd-guide` (enforces TDD process)
