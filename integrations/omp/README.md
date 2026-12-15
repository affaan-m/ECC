# integrations/omp — ECC adapter for omp (oh-my-pi)

## What this provides

- **`ecc-hooks.ts`** — an omp extension that emulates the Claude Code hook
  contract, so ECC's canonical `hooks/hooks.json` runs unchanged under omp:

  | Claude event        | omp event              |
  |---------------------|------------------------|
  | PreToolUse          | tool_call              |
  | PostToolUse         | tool_result            |
  | PostToolUseFailure  | tool_result (isError)  |
  | UserPromptSubmit    | input                  |
  | SessionStart        | session_start          |
  | PreCompact          | session_before_compact |
  | Stop                | session_stop           |
  | SessionEnd          | session_shutdown       |

  Tool names and inputs are translated to the Claude shape the ECC scripts
  expect; hook commands run exactly as Claude Code would run them, with
  `CLAUDE_PLUGIN_ROOT` pointing at the ECC checkout.

- **`ecc-install.json`** — receipt template. The `omp-home` install target
  materializes it at `~/.omp/agent/ecc-install.json` with the ECC checkout path
  (`source`), which is how the adapter resolves the checkout when `ECC_ROOT`
  is not set.

## Installation

The adapter is installed by the canonical selective installer:

```bash
./install.sh --target omp --profile minimal --trust --enable-hooks
```

Hooks are consent-gated: the adapter and receipt are only materialized when the
install request carries `--trust` plus `--enable-hooks` (hook consent; same
gate as grok-home). Commands, agents, and skills install without hook consent.

The ECC checkout is resolved from `ECC_ROOT`, then the install receipt
(`~/.omp/agent/ecc-install.json`), in that order. The adapter resolves the
checkout once when it loads: after updating the receipt or `ECC_ROOT`, restart
omp or reload the extension for hooks to pick up the new path. If neither
resolves, the adapter logs the failure and ECC hooks stay inactive; the rest
of the install still works.

## Known limitations (v1)

- Rules, MCP config, and locale docs are not installed for omp.
- Agent `model:` frontmatter is dropped (omp subagents inherit the invoking
  model); Claude tool names are projected to omp built-ins by
  `scripts/lib/omp-adapt-agents.js`, and MCP-only tool declarations are dropped.
- Hook commands execute from the ECC checkout, so moving or deleting the
  checkout disables ECC hooks until `ECC_ROOT` or the receipt is updated.