---
name: skill-host-compat
description: Lint ECC skills for Codex/Cursor-safe frontmatter and Claude-only substitutions before a skill PR.
command: true
---

# Skill Host Compatibility

Lint curated `skills/` for Codex-safe frontmatter and Claude-only substitutions.

## Implementation

Run the host-compat validator:

For a PR check, run inside the ECC checkout under review. Use that checkout rather than a separately installed plugin.

```bash
ECC_ROOT="$(git rev-parse --show-toplevel)" &&
node "$ECC_ROOT/scripts/ci/validate-skill-host-compat.js"
```

Inventory counts without failing:

```bash
ECC_ROOT="$(git rev-parse --show-toplevel)" &&
node "$ECC_ROOT/scripts/ci/validate-skill-host-compat.js" --inventory
```

## Usage

```
/skill-host-compat                 # Fail on substitutions and Codex drift
/skill-host-compat --inventory     # JSON counts, exit 0
/skill-host-compat --strict-checklist
```

## What to Do

1. Run `scripts/ci/validate-skill-host-compat.js` from the ECC root
2. Show ERROR and WARN lines to the user
3. For substitution errors, resolve Claude env vars in the affected Codex/Cursor projection. Rewrite `$CLAUDE_PROJECT_DIR` to `$(pwd)` or an explicit path
4. For Codex-key errors, drop `origin` / `version` / `argument-hint` on the copy
