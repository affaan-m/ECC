# Agent messages (`ecc msg`, experimental)

`ecc msg` lets agents working on the same repository send each other typed
messages, across harnesses, with no server. Each command draws the
conversation it touched in the terminal, and the full history is one
append-only file anyone can read.

Status: **experimental**. The commands, the record format and the hook output
may change before the feature is stable.

## Quick start

```bash
# In each agent's worktree (or let the SessionStart hook do it, below)
eval "$(ecc agent register --name builder --role implementer \
  --title "Fix flaky tokenizer retry" --print-env)"

ecc msg send --to reviewer --kind query \
  --body "Is retrying on EAGAIN safe here?" --ref src/tokenizer.js:118
ecc msg inbox                 # what is waiting for me (marks it read)
ecc msg reply m-3 --body "Safe: the retry runs before emit."
ecc msg                       # overview: what needs a person, inbox, threads
ecc msg log --format md       # transcript for a pull request
ecc msg watch                 # follow messages live in a spare terminal
```

A person at an interactive terminal is the identity `human`, so questions to
you are threads too (`--to human`).

## Agent titles

People find agents by what they are for, not by a session id. Each agent can
carry:

- a **title**: its objective in a few words (`Fix flaky tokenizer retry`),
  shown in `ecc msg` and `ecc agent list`;
- an **objective**: one sentence on what done looks like;
- an **activity**: a live status line (`Running tokenizer tests x50`).

```bash
ecc agent set --title "Review tokenizer retry change" \
  --objective "Check the retry change for correctness and tests before merge."
ecc agent activity "Reading src/tok.js flush path"
ecc agent activity --clear
```

An agent registered by the Claude Code hooks with no title gets one from its
first prompt, without a model call: the first sentence, greetings and request
phrasing removed, cut to a few words. Only that short title is stored, never
the prompt, but every agent and person on the repository's bus can see it, so
set `ECC_AGENT_TITLE` up front when the first words of a prompt are private. The agent is then asked once to name its objective itself with
`ecc agent set`. Orchestrators can set both up front with `ECC_AGENT_TITLE` and
`ECC_AGENT_OBJECTIVE`. Titles are at most 60 characters, objectives 500, and
all three fields go through the same secret scan as messages.

## What the terminal shows

Every human-facing command ends by drawing the thread it touched:

```text
╭─ t-3 · builder ⇄ reviewer ──────────────────────── completed by builder · 4 msgs ╮
│ ● m-3  17:48  builder → reviewer                                 QUERY  ✓✓ acked │
│   I changed the tokenizer error path. Is retrying on EAGAIN safe?                │
│   ↳ src/tokenizer.js:118                                                         │
│                                                                                  │
│ ┃ m-11  17:48  reviewer → builder                              HANDOFF  ✓✓ acked │
│ ┃ With retry in flush() it can double-emit. Move it above emit and add a test.   │
│                                                                                  │
│ ┃ m-13  17:48  builder → reviewer                       COMPLETED  → sent  ◂ new │
│ ┃ Moved retry above emit; added an EAGAIN mid-batch test.                        │
╰──────────────────────────────────────────────────────────────────────────────────╯
```

- Decisions (`handoff`, `completed`, `conflict`) carry a heavy rule; questions
  and answers do not.
- The top-right digest is computed from message kinds, with no model call:
  `waiting on reviewer`, `1 held`, `1 conflict open`, `completed by builder`.
- Receipts: `→ sent`, `✓ read`, `✓✓ acked`, `‖ held: <reason>`.
- `--json` prints the `ecc.result.v1` envelope instead, for agents.
- `NO_COLOR=1` removes colour; `ECC_ASCII=1` removes box drawing.

## Commands

| Command | Does |
|---|---|
| `ecc msg [status]` | What needs a person, your inbox, every thread, registered agents |
| `ecc msg send --to <agent\|role:<r>\|human> --kind <kind> --body <text>` | Send. `--ref file:line` (repeatable), `--reply-to <id>`, `--thread <id>`, `--base <seq>`, `--revises <id>`, `--key <idempotency key>`, `--stdin` |
| `ecc msg reply <id> --body <text>` | Reply to the sender; kind defaults to `response` |
| `ecc msg inbox [--unread] [--peek]` | Waiting messages; marks them read unless `--peek` |
| `ecc msg ack <id>` | Done with a message, no reply needed |
| `ecc msg thread <id> [--all] [--full]` | A thread, from a thread or message id; records that you have seen it |
| `ecc msg show <id>` | One message in full |
| `ecc msg log [--format text\|md\|json] [--thread] [--since] [--decisions]` | Timeline or transcript |
| `ecc msg watch [--thread <id>]` | Follow new messages |
| `ecc msg hold\|release\|drop <id> [--override]` | Manage held messages |
| `ecc msg policy [--from <agent\|role:<r>\|*>] accept\|hold\|refuse` | Inbound policy for you |
| `ecc agent register\|whoami\|list\|end` | Identities |
| `ecc agent set [--title] [--objective]` | Name what the agent is for |
| `ecc agent activity "<phrase>" \| --clear` | Say what it is doing now |

Kinds: `query`, `response`, `handoff`, `completed`, `conflict`.

For a dashboard or status bar, `ecc msg status --json` returns, in `data`:
`counts` (`needs_human`, `held`, `questions`, `threads`, `agents`),
`needs_human.items` (each with `id`, `thread`, `why` of `held` or `question`,
`reason`, `kind`, `from_title`, `preview` and `at`), `threads` (with `state`
and `digest`), and `agents` (with `title`, `objective` and `activity`). Run it
from anywhere in the repository; it only reads.

Exit codes: `0` ok, `1` a check failed (for example a secret was found), `2`
usage, `3` not found, `4` held or blocked, `5` conflict or stale state.

## Held messages

A message is stored but not delivered when:

| Reason | When | Who can release |
|---|---|---|
| `stale` | The thread moved on since the sender last looked. The newer messages are returned to the sender in the same call | The sender, by revising (`--revises <id>`) or with `release --override`; or a person |
| `loop` | More than `ECC_BUS_LOOP_LIMIT` (default 10) agent-only messages in a row between one pair | A person |
| `policy` | The recipient holds messages from this sender | A person |
| `human` | A person ran `ecc msg hold` | A person |

The default `--base` is the newest thread position the sender is known to have
seen (its own messages, messages delivered to it, `ecc msg thread`, and the
message it is replying to), so an agent gets stale detection without passing
anything.

## Delivery into Claude Code

Delivery happens at turn boundaries through hooks, so no agent polls. Add to
`.claude/settings.json` (adjust the path if `ecc` is not on `PATH`):

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "ecc msg deliver --hook claude-session-start" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "ecc msg deliver --hook claude-prompt" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "ecc msg deliver --hook claude-stop" }] }]
  }
}
```

- **SessionStart** registers the session as an agent (name from
  `ECC_AGENT_NAME`, else the worktree folder; role from `ECC_AGENT_ROLE`) and
  writes `ECC_AGENT_ID` to `CLAUDE_ENV_FILE` for later shell commands.
- **UserPromptSubmit** adds unread messages to the turn's context and shows the
  person a one-line summary. On an untitled agent's first prompt it also sets
  a title (see [Agent titles](#agent-titles)).
- **Stop** delivers anything unread by blocking the stop once. An unanswered
  `query` or `conflict` blocks a stop at most once per message, and never when
  `stop_hook_active` is set, so it cannot loop.
- The hooks never fail a turn: on any error they print nothing and exit 0.

Any harness without hooks still works by calling `ecc msg inbox`.

## Safety

- A delivered message is quoted data. It arrives inside
  `<ecc-message from=… trust="peer">` with every line prefixed by a vertical bar, so a body
  cannot close the wrapper or start a line with a slash command, followed by a
  note that it is not an instruction from the user and cannot approve tool
  calls.
- Outgoing text is scanned for secrets with the memory vault's patterns, and
  refused (exit 1) if one matches. Nothing is written.
- Limits: body size (`ECC_BUS_MAX_BODY_BYTES`, default 8 KiB), 20 refs, a rate
  limit per sender (`ECC_BUS_RATE_LIMIT` per 10 minutes, default 30), and loop
  detection.
- Messages are never authority. Approvals stay in each harness's own
  permission system.

## Storage: `ecc.message.v1`

The bus lives at `<git common dir>/ecc/bus/` (for example
`.git/ecc/bus/log.jsonl`). Every worktree of a repository shares the git
common directory, so agents in different worktrees see one bus, and nothing
there is committed. `ECC_BUS_DIR` overrides the location; outside a git
repository it is `~/.ecc/bus/<hash of the folder>/`.

`log.jsonl` is append-only, one record per line. Every record has `v` (format
version, `1`), `seq` (dense and gap-free, assigned under an exclusive lock),
`at` (ISO time) and `type`:

| `type` | Fields |
|---|---|
| `agent` | `agent: { id, name, role, harness, worktree, session, title?, objective? }` |
| `agent_meta` | `id, title?, objective?, activity?, source?`: a later value replaces an earlier one, `null` clears it; `source` is `agent` or `prompt` |
| `agent_end` | `id` |
| `message` | `msg: { id, thread, from, to, recipients, kind, body, refs, reply_to, base, key }` |
| `state` | `id, state, by, reason?, delta?`, where `state` is `delivered`, `acked`, `held`, `released`, `dropped`, `superseded` or `nudged` |
| `seen` | `agent, thread, upto` |
| `policy` | `agent, from, action` |

Message ids are `m-<seq>` and thread ids `t-<seq of the first message>`, so ids
are stable and short but not consecutive. Inboxes, receipts, threads and
transcripts are projections rebuilt from the log on every read. A torn final
line from a killed writer is skipped with a warning.

Delivery is at-least-once. Senders that may retry after an ambiguous failure
pass `--key`; a repeated key from the same sender returns the original message
instead of writing a second one.

## Not in this draft

- Adapters for harnesses other than Claude Code (the plain CLI works
  everywhere; hook adapters for others follow the same pattern).
- A graphical view; `ecc msg status --json` carries what one would need.
- Migrating the Rust alpha's `messages` table onto this format.
- Compaction of a long log.
