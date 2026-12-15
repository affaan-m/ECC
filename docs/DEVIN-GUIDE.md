# ECC on Devin

Status: experimental native plugin.

ECC's Devin plugin is a generated bundle in `plugins/devin/`. It is isolated from the repository root on purpose: see [Why a separate bundle](#why-a-separate-bundle).

## Install

From the Devin CLI (personal scope by default; add `--local` to limit it to the current machine):

```bash
devin plugins install affaan-m/ECC#plugins/devin
```

From the Devin web app: **Customize > Plugins > Add plugin > From repository**, then enter `affaan-m/ECC#plugins/devin`.

Do not install `affaan-m/ECC` without the `#plugins/devin` suffix. Devin would load the repository root, including the Claude Code hooks.

To try a fork or an unmerged branch, clone it, check out the branch, and install the bundle directory: `devin plugins install --local ./ECC/plugins/devin`. A bare `owner/repo` source always installs the default branch.

## What Devin loads

Verified with Devin CLI 3000.14 (`devin plugins info`):

| Component | Source in `plugins/devin/` | Notes |
|---|---|---|
| Manifest | `.devin-plugin/plugin.json` | Plugin name `ecc`; version taken from `package.json` |
| Skills | `skills/<name>/SKILL.md` | The curated cross-harness set listed in `.agents/skills/` (49 skills), copied from canonical `skills/` |
| Subagents | `agents/<name>.md` | All 72 ECC agents, exposed as `ecc:<name>`. Devin loads plugin subagents only in local agents (CLI and Desktop), not cloud sessions |
| Always-on rule | `AGENTS.md` | Copy of the root `AGENTS.md` |
| MCP servers | `.mcp.json` | The pinned `chrome-devtools` server; requires `npx` and network access on first use |
| Hooks | none | |
| Rules | none besides `AGENTS.md` | |

## Subagent tool allowlists

In Devin, a subagent's `allowed-tools` (alias `tools`) is a real restriction: unlisted tools are unavailable to it. The generator rewrites each agent's Claude `tools:` list to Devin tool ids:

| Claude Code | Devin |
|---|---|
| `Read` | `read` |
| `Grep` | `grep` |
| `Glob` | `glob` |
| `Bash` | `exec` |
| `Edit`, `MultiEdit` | `edit` |
| `Write` | `write` |
| `mcp__server__tool` | unchanged |
| `WebSearch`, `WebFetch` | dropped (no Devin allowlist id) |

Claude model aliases (`sonnet`, `opus`, `haiku`) are removed, so subagents use Devin's default subagent model.

Checked in a local Devin CLI session by asking each subagent to list its tools and to create a file and run `echo`:

| Subagent | Declared tools | Tools in Devin |
|---|---|---|
| `architect` | Read, Grep, Glob | `read`, `grep`, `find_file_by_name`. File creation and the shell command failed: no such tool |
| `code-reviewer` | Read, Grep, Glob, Bash | `read`, `grep`, `find_file_by_name`, `exec` |
| `build-error-resolver` | Read, Write, Edit, Bash, Grep, Glob | `read`, `write`, `edit`, `exec`, `grep`, `find_file_by_name` |

Without the conversion, Devin accepts `Read`, `Grep`, `Glob`, `Edit` and `Write` but silently drops `Bash`, so a reviewer would lose its shell.

## Why a separate bundle

Devin treats the installed directory as the plugin root and loads the surfaces it finds there. The manifest has no field to turn them off. Installing the repository root would load:

- every Claude Code hook in `hooks/hooks.json` (26 entries running `node` on session start, prompts, and before and after tool calls);
- `rules/README.md` as a manual rule. Devin reads only top-level `rules/*.md`, so the language packs in `rules/<lang>/` would not load, and their Claude `paths:` frontmatter does not map to Devin's `trigger:` activation.

Devin also rejects manifest paths outside the plugin directory (`unsafe path component`), so the bundle holds generated copies instead of pointing at the root `skills/`.

## Maintaining the bundle

`plugins/devin/` is generated. Do not edit it by hand.

```bash
node scripts/build-devin-plugin.js          # regenerate
node scripts/build-devin-plugin.js --check  # fail if out of date
```

`tests/scripts/build-devin-plugin.test.js` runs the check, so CI fails when an agent, a curated skill, `AGENTS.md`, or `.mcp.json` changes without a rebuild. `scripts/release.sh` rebuilds the bundle after the version bump.

## Not included

- **Hooks:** ECC hooks target Claude Code and other harness formats.
- **Legacy command shims:** Devin plugins have no commands surface. The `orch-*` and other workflow skills cover the same flows.
- **Rules packs:** copy the packs you want into a project's `.devin/rules/` and replace `paths:` with Devin `trigger:` frontmatter.
- **Skills outside the curated set:** the other canonical skills are not bundled, to keep context small.

## Known limitations

- Skills that reference Claude-only surfaces (`Agent(...)`, `~/.claude/...`, slash commands, hook profiles) still describe a usable method, but the agent has to map those steps to Devin's tools.
- `WebSearch` and `WebFetch` are dropped from agent allowlists, so `marketing-agent` and `seo-specialist` run without web access in Devin.
- If another installed plugin is also named `ecc`, Devin labels each one by its source (for example `devin:code-reviewer`) instead of `ecc:`.
