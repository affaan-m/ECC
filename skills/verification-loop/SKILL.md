---
name: verification-loop
description: Run a six-phase verification of a Claude Code session's work — build, type check, lint, tests with coverage, security grep, and diff review — then produce a PASS/FAIL verification report. Use when verifying work after completing a feature or refactor, before creating a PR, or when quality gates must pass.
license: MIT
metadata:
  origin: ECC
---

# Verification Loop Skill

A comprehensive verification system for Claude Code sessions.

## When to Use

Invoke this skill:
- After completing a feature or significant code change
- Before creating a PR
- When you want to ensure quality gates pass
- After refactoring

## Verification Phases

### Phase 1: Build Verification
```bash
set -o pipefail  # report the build's exit status, not tail's
# Check if project builds
npm run build 2>&1 | tail -20
# OR
pnpm build 2>&1 | tail -20
```

If build fails, STOP and fix before continuing.

### Phase 2: Type Check
```bash
set -o pipefail
# TypeScript projects
npx --no-install tsc --noEmit 2>&1 | sed -n '1,30p'

# Python projects
pyright . 2>&1 | sed -n '1,30p'
```

Report all type errors. Fix critical ones before continuing.

### Phase 3: Lint Check

Use `sed` to limit displayed output while consuming the whole stream. This keeps a
successful linter from failing on SIGPIPE when `pipefail` is enabled.
```bash
set -o pipefail
# JavaScript/TypeScript
npm run lint 2>&1 | sed -n '1,30p'

# Python
ruff check . 2>&1 | sed -n '1,30p'
```

### Phase 4: Test Suite

Run tests only against local or dedicated test resources. If the test
configuration points at a shared or production database or API, stop and
report instead of running it.
```bash
set -o pipefail
# Run tests with coverage
npm run test -- --coverage 2>&1 | tail -50

# Check coverage threshold
# Target: 80% minimum
```

Report:
- Total tests: X
- Passed: X
- Failed: X
- Coverage: X%

### Phase 5: Security Scan

Print file names and line numbers only, never the matching text: a match may be
a real secret, and printing it copies it into the session transcript and logs.
With `--untracked --exclude-standard`, `git grep` searches tracked files and new
files not yet staged, but skips ignored ones such as `node_modules/` and build
output. The scan covers only the file types listed below and a few key shapes:
zero matches do not prove there are no secrets. A dedicated scanner (gitleaks,
trufflehog) is far more reliable.
```bash
# git grep needs a git work tree: outside one, stop rather than report 0 matches
[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] ||
  { echo "secret scan NOT run: not a git work tree" >&2; exit 1; }
cd "$(git rev-parse --show-toplevel)" || exit 1  # scan the whole repository
# These settings change how git reads the '*.ts' pathspecs below (literally, or
# top-level files only), which would leave files unscanned
unset GIT_LITERAL_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_GLOB_PATHSPECS

# Check for secrets (file:line only, first 20, then the total count)
# git grep exits 1 when nothing matches, which is a success here, also under
# set -e and pipefail; above 1 is an error and stays a failure
scan() {
  git grep --no-color -iE "$@" \
    '(sk-[A-Za-z0-9_-]{20,}|api[_-]?key[A-Za-z0-9_.-]*[]"'\'']*[[:space:]]*[:=]|(^|:)_auth(token)?[[:space:]]*=|BEGIN [A-Z ]*PRIVATE KEY)' \
    -- '*.ts' '*.tsx' '*.js' '*.jsx' '*.py' '*.json' '*.yml' '*.yaml' \
       '*.pem' '*.key' '*.env*' '*.npmrc' || [ $? -eq 1 ]
}
# No -I: a text file marked -diff or binary in gitattributes counts as binary,
# and -I would skip it; a binary match is listed as "Binary file X matches".
# -z ends the file name and the line number with NUL, so names with ":" stay whole
# (no positional awk fields here: a skill invoked with arguments may replace them)
# LC_ALL=C: in a UTF-8 locale gawk's "." stops at a non-UTF-8 byte, which would
# leave the rest of the matched line (part of the secret) in the output
list() { tr '\000' '\001' | LC_ALL=C awk '{ sub(/\001/, ":"); sub(/\001.*/, ""); print }' | sed -n '1,20p'; }
# -c prints file:count; the count is the last field even if the name has ":"
count() { awk -F: '{ n += $NF } END { print n + 0 }'; }
# Report an error as NOT run, not as 0 matches
total() {
  if c=$(scan "$@" -c); then echo "$(printf '%s\n' "$c" | count) match(es) in $where"
  else echo "secret scan NOT run in $where: git grep failed" >&2; fi
}
# "|| :" lets a failed listing continue to total, which reports the error
scan --untracked --exclude-standard -nz | list || :
where="the working tree"; total --untracked --exclude-standard
# The index is what the next commit contains, even if the file was changed since
scan --cached -nz | list || :
where="the index"; total --cached

# Check for console.log (-F: a fixed string whatever grep.patternType says);
# no match (exit 1) is a success, also under pipefail; above 1 is an error
{ git grep --no-color --untracked --exclude-standard -nzF 'console.log' \
    -- '*.ts' '*.tsx' '*.js' '*.jsx' ||
    [ $? -eq 1 ] || echo "console.log check NOT run: git grep failed" >&2; } | list
```

### Phase 6: Diff Review
```bash
# Show what changed
git diff --stat           # unstaged changes
git diff --staged --stat  # staged changes
git diff HEAD~1 --name-only
```

Review each changed file for:
- Unintended changes
- Missing error handling
- Potential edge cases

## Target Acceptance

When the requested outcome requires deployment or target-environment verification,
report target acceptance separately from local checks. Record the environment and
installed version when known, the evidence, and the next permitted check or precise
access dependency. Passing local checks, review, merge, or release does not establish
target acceptance. Report VERIFIED or FAILED for an executed target check, with its evidence.
Do not access production or make external changes without authorization. For
local-only tasks, mark target acceptance as not applicable.

For example: local checks PASS; staging verification NOT PERFORMED (no access);
next step: an authorized maintainer runs the staging smoke test.

## Output Format

After running all phases, produce a verification report:

```
VERIFICATION REPORT
==================

Build:     [PASS/FAIL]
Types:     [PASS/FAIL] (X errors)
Lint:      [PASS/FAIL] (X warnings)
Tests:     [PASS/FAIL] (X/Y passed, Z% coverage)
Security:  [PASS/FAIL] (X issues)
Diff:      [X files changed]

Overall:   [READY/NOT READY] for PR
Target:    [VERIFIED/FAILED/NOT PERFORMED/NOT APPLICABLE] (environment/version, evidence)
Next permitted step: [check or access dependency; none if complete/not applicable]

Issues to Fix:
1. ...
2. ...
```

## Continuous Mode

For long sessions, run verification every 15 minutes or after major changes:

```markdown
Set a mental checkpoint:
- After completing each function
- After finishing a component
- Before moving to next task

Run: /verify
```

## Integration with Hooks

This skill complements PostToolUse hooks but provides deeper verification.
Hooks catch issues immediately; this skill provides comprehensive review.
