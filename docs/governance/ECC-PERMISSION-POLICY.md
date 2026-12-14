# ECC Permission Policy

| Level | Operations | Examples |
|---|---|---|
| P0 | authorized reading | Read, Grep, Glob, WebFetch, read-only MCP queries |
| P1 | local analysis and generation without writes | drafting in the conversation |
| P2 | reversible changes in an approved scope | Write, Edit inside the workspace or a worktree |
| P3 | tests and authorized technical commands | Bash |
| P4 | sensitive external operations — need authorization | pushing, publishing, sending messages, paid API calls |
| P5 | critical operations — explicit validation | production data changes, credential changes, irreversible deletion |

Rules:

- Expertise is not authorization. An agent's tier is the ceiling of its declared tools; the host's real permissions always win, and no ECC layer may try to work around them.
- Agent tiers are derived, not declared twice: `scripts/lib/agent-registry.js` reads `tools` from each agent file. Unknown tools are treated as P3 so a new grant is never under-reported.
- Verifiers should hold no write tools. The registry reports any verifier with Write/Edit (`VERIFIER_CAN_WRITE`); today only `gan-evaluator`, which writes its own report.
- In a mission contract, `permissions.max_level` caps every task (`PERMISSION_EXCEEDED` otherwise) and `approvals_required_from` marks where a human decision is mandatory.
- Skills that declare `allowed-tools`, `tools`, `hooks`, `agent` or `context`, or contain host shell-injection syntax, are never loaded automatically; they need explicit selection.
