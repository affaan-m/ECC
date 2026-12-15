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

## Module layout

The adapter is split into focused sibling modules, all installed together into
`~/.omp/agent/hooks/pre/` so their relative imports resolve:

| File              | Role                                                              |
|-------------------|-------------------------------------------------------------------|
| `ecc-hooks.ts`    | entry: factory + event handlers (registers all omp listeners)     |
| `mcp-bridge.ts`   | trusted-source MCP bridge config (per-session temp file)          |
| `mcp-detect.ts`   | MCP call/outcome detection in eval code and tool results          |
| `hook-runner.ts`  | `hooks.json` loading + EPIPE-safe hook subprocess execution       |
| `translate.ts`    | omp events <-> Claude hook-contract shapes                        |
| `session.ts`      | immutable session state + private transcript management           |

omp discovers **every** `.ts`/`.js` file under `hooks/pre/` as a hook factory
and logs a load error for modules without a default export, so each sibling
module also exports a no-op default factory to stay invisible to the hook
lane. Only `ecc-hooks.ts` registers handlers.

## MCP bridge and trust

ECC's MCP health hook only understands native `mcp__*` tool names, while omp
exposes MCP tools as eval namespaces or `mcp__*` bash commands. The adapter
bridges the gap by generating a Claude-compatible MCP config and pointing the
health hook at it via `ECC_MCP_CONFIG_PATH`.

- **Only trusted (home/global) MCP config sources are bridged.**
  Workspace-defined servers (`<cwd>/.omp/mcp.json`, `<cwd>/.mcp.json`,
  `<cwd>/.claude/.mcp.json`, opencode configs, ...) are never copied into the
  bridge file. The health hook treats `ECC_MCP_CONFIG_PATH` as explicitly
  trusted and only applies its workspace-trust check to its own workspace
  sources, so laundering workspace definitions through the bridge would let a
  repository start its configured MCP commands without workspace probe
  consent. Workspace servers keep working inside omp itself; they are simply
  not probed by the ECC health hook.
- **The bridge file is per-process and per-project**:
  `os.tmpdir()/ecc-mcp-bridge-<pid>/mcp-servers-<cwdHash>.json` in a 0700
  directory with a 0600 file, removed at session shutdown (best effort). Two
  sessions in different workspaces can no longer overwrite each other's
  definitions, and no shared path persists across sessions.
- **Expanded `${VAR}` credentials are ephemeral**: placeholders are expanded
  into that per-session 0600 temp file only, never into persistent storage,
  and the file is deleted when the session ends. The legacy shared file
  (`~/.omp/agent/ecc-mcp-servers.json`) written by older adapter versions is
  removed when the adapter loads.

## Hook input rewrites (updatedInput)

ECC's Bash dispatcher can rewrite dev-server commands into a detached tmux
session via `hookSpecificOutput.updatedInput`. omp's `tool_call` handlers may
return an `input` replacement (omp revalidates it against the tool schema
before the call is scheduled, displayed, and approved), so the adapter carries
the rewrite back: Claude `file_path` maps to omp `path`; bash and other
shared-shape tools pass through unchanged. The rewrite is applied to the real
tool call, not just reported.

## Transcripts

Prompts, tool arguments, and tool results are journaled to
`~/.omp/agent/ecc-transcripts/<session>.jsonl`. The directory is created 0700
and files 0600 (existing paths are tightened too), and write failures are
logged with the file path instead of being swallowed.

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

## Recovery

If neither `ECC_ROOT` nor the receipt resolves, or `hooks/hooks.json` cannot
be loaded from the resolved checkout, the adapter logs the failure with the
recovery path: set `ECC_ROOT` to a valid ECC checkout, or re-run the omp
installer with `--trust --enable-hooks`. ECC hooks stay inactive; the rest of
the install keeps working.

## Known limitations (v1)

- Rules, MCP config, and locale docs are not installed for omp.
- Agent `model:` frontmatter is dropped (omp subagents inherit the invoking
  model); Claude tool names are projected to omp built-ins by
  `scripts/lib/omp-adapt-agents.js`, and MCP-only tool declarations are dropped.
- Hook commands execute from the ECC checkout, so moving or deleting the
  checkout disables ECC hooks until `ECC_ROOT` or the receipt is updated.
- Workspace-defined MCP servers are not probed by the ECC health hook (see
  "MCP bridge and trust"); only home/global omp MCP configs are bridged.