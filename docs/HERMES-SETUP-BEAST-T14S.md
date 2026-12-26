# Hermes x ECC Setup: Beast + T14s (two-machine ops edition)

Adopted from the public guide at `docs/HERMES-SETUP.md` in the ECC repo and re-cut for a two-machine setup (one primary host, one travelling laptop). Every claim below was verified live on the machines on 26 December 2026.

## 1. The setup in one picture

Beast is the master. The T14s is the travelling replica.

```text
        BEAST (master, desk)                T14s (replica, laptop)
  32 cores · 59 GB RAM                    12 cores · 30 GB RAM
  hosts the AI service on :4000           runs Hermes Agent v1.0.0
  SOUL, skills, agents authored here      pulls definitions on a schedule
        │                                        │
        └──── one-way rsync (beast-sync.sh) ─────┘
             Beast -> T14s, never the other way

  Telegram / CLI / TUI on either machine
        ↓
      Hermes
        ↓
  ECC skills + hooks + MCPs + shared Memory Vault
        ↓
  every model call from both machines goes to Beast's AI service
  http://beast:4000/v1   (resolves over Tailscale)
```

## 2. Machine map

| Machine | Role | What runs there | What never lives there |
|---|---|---|---|
| Beast | Master, AI service host | AI service on port 4000 (free local models: gpt-oss-20b, qwen3-14b, mimo-v2.6-9b), Docker, Tailscale, the authored SOUL/config/skills/agents | Nothing off-limits; this is where edits happen |
| T14s | Replica | Hermes Agent v1.0.0, ECC 2.2.3 (minimal profile), the synced copy of the agent layer | Heavy model weights (17 GB of GGUF stays on Beast), browser profile, session database |

## 3. How the machines talk

- **`beast-sync.sh`** (`~/.hermes/bin/beast-sync.sh`) pulls the agent-definition layer from Beast on a schedule (the log at `~/.hermes/logs/beast-sync.log` shows its cadence): SOUL/config, agents, skills, plugins, skins, hooks, scripts, standards, memories, mnemosyne, cron definitions, credentials.
- **Never synced** (two live writers would corrupt them): `state.db` and sessions, browser-profile, the local model weights, installs, tools, backups.
- **The sync is one-way.** Nothing is ever pushed from the T14s to Beast. Edits to skills, agents and the SOUL happen on Beast and arrive on the T14s by pull.
- **`beast` resolves through Tailscale** (MagicDNS name or Tailscale IP), so `http://beast:4000/v1` works on the home network and away from it.

## 4. What is already true on the T14s (verified 26 Dec 2026)

| Item | Status |
|---|---|
| Hermes Agent v1.0.0 | ✅ installed at `~/.hermes`, binary at `~/.local/bin/hermes` |
| ECC 2.2.3 | ✅ cloned at `~/ECC`, minimal profile installed into `~/.hermes` (state file `ecc-install-state.json`) |
| `ecc` CLI | ✅ wired 26 Dec: symlinks in `~/.local/bin` to `~/ECC/scripts/ecc.js` and `~/ECC/scripts/memory-mcp.mjs` |
| AI service link | ✅ `http://beast:4000/v1` answers; the config's auxiliary models all route there |
| SSH to Beast | ✅ passwordless `ssh beast` |
| Sync | ✅ `beast-sync.sh` pulling, logs at `~/.hermes/logs/beast-sync.log` |
| Google auth | ✅ `google_token.json` present (carried by the sync) |
| Memory Vault | ⛔ not yet initialised on the T14s (`ecc memory init` has not run here) |
| `ecc migrate` | ⛔ not present in ECC 2.2.3 on either machine; the public guide's migrate commands are upstream-doc only until ECC ships them |

## 5. Bring-up order for this setup (replaces the public order)

The public doc assumes one fresh machine. This setup is not fresh: Hermes and ECC are already installed, and Beast owns the definitions. The public guide's `ecc migrate` steps are skipped: ECC 2.2.3 ships no `migrate` subcommand, so there is nothing to run on either machine until upstream ships it. What remains on the T14s:

1. **Update ECC before using it.** `cd ~/ECC && git pull`, then re-run the install with the same minimal profile, and confirm with `node tests/run-all.js` from the repo root. Expected result: zero failures.
2. **Initialise the Memory Vault.** Run `ecc memory init --scope project --scope team` from the shared repository working directory. Each machine launches its own `ecc-memory-mcp` process with its own distinct harness identity (`ECC_MEMORY_HARNESS=t14s` here, `beast` on Beast); the two machines must never share one server process, and both must launch from the same repository working directory.
3. **Auth is mostly carried** by the sync (Google token, platform tokens). Anything new is still per machine: browser automation credentials, any CRM keys.
4. **Keep the cron surface small.** The T14s already carries watchdog jobs. A laptop sleeps and travels: only run crons here that make sense on a travelling machine; the heavy schedules stay on Beast.

## 6. Rules that bind this setup

- No agent on the T14s restarts the AI service on Beast while the operator's window is live. The stop-ledger guard (the stop-ledger guard script) holds any stop for 45 seconds.
- The sync is one-way Beast → T14s. Never push from the T14s.
- `state.db` and sessions are per machine. Two live writers to one database corrupt it.
- Heavy jobs (model serving, rendering, big batches) run on Beast. The T14s asks Beast for answers; it does not run them locally.
- Model calls from the T14s cost nothing: they resolve to Beast's free local models.

## 7. Update procedure (both machines)

| What | Where | How |
|---|---|---|
| ECC | Both | `cd ~/ECC && git pull`, then re-install with the same profile |
| Hermes | Both | The Hermes updater |
| Agent definitions | Beast only | Edit on Beast; the T14s receives them by sync |
| AI service models | Beast only | Beast's own procedure |

## 8. Related docs

- Public guide: `docs/HERMES-SETUP.md` in the ECC repo
- Sync script: `~/.hermes/bin/beast-sync.sh`
- Hermes/OpenClaw migration guide and cross-harness architecture: both in the ECC repo `docs/`

## 9. Verification log

26 Dec 2026 (local time): SSH to Beast confirmed; the AI service `/v1/models` answered with the local models; `beast` resolves via Tailscale; the sync script is present and one-way; the `ecc` CLI is wired and `ecc memory --help` answers; the ECC repo is clean apart from `yarn.lock`.