---
name: verification-loop
description: Verify coding changes with project-pinned build, type, lint, test, security, and diff checks. Use when verifying work after completing a feature or refactor, before creating a PR, or when quality gates must pass.
license: MIT
metadata:
  origin: ECC
---

# Verification Loop Skill

Verify the completed work with the project's local checks.

## When to Activate

Invoke this skill:
- After completing a feature or significant code change
- Before creating a PR
- When you want to ensure quality gates pass
- After refactoring

## Verification Phases

Review the repository's check definitions and use its installed, pinned toolchain. Select commands for the affected project and use the host's native shell. Review changed or unfamiliar scripts before running them. If a required command is missing, report the prerequisite and use the repository's pinned setup only when installation is in scope.

### Phase 1: Build Verification

Run the configured build for the affected package, such as `npm run build` or `pnpm build` when the corresponding script is present. Check its actual exit status before summarizing its output. Stop dependent checks when build fails and report the cause or fix it within the task scope.

### Phase 2: Type Check

Run the repository's configured type-check command, such as `npm run typecheck` when defined. A known, already installed local type checker can be used for the affected modules. Report type errors without downloading a floating tool as a fallback.

### Phase 3: Lint Check

Run the configured lint target, such as `npm run lint` or a pinned, installed `ruff` for Python. Report the exit status, relevant diagnostics, and any warnings. Summarize or truncate logs only after saving the status of the original command.

### Phase 4: Test Suite

Run tests only against local or dedicated test resources. If the test
configuration points at a shared or production database or API, stop and
report instead of running it.

Run the relevant local test suites and use the project's coverage command and threshold when applicable. Apply any coverage minimum required by project instructions, including ECC's 80% minimum where applicable; do not substitute a lower configured threshold or report missing coverage as passing. Record executed, passed, failed, and skipped tests and measured coverage. Identify checks that were blocked, cached, or found no tests.

### Phase 5: Security Scan

Review files in scope for exposed credentials, unsafe logging, and permission changes. Run the project's configured local scanner in redacted or summary mode and interpret its exit codes according to its documented contract and configuration. For example, Gitleaks defaults to exit status 1 for a leak or an error.

When no project scanner is configured, the POSIX-shell example below is a limited local fallback. Review its patterns and file scope for the project. Use the native equivalent on other shells while preserving the redaction, working-tree and index coverage, pathspec safeguards, and error reporting. Ignored files explicitly in scope require the configured scanner or an explicitly reviewed separate scan.

Print file names and line numbers only, never the matching text: a match may be
a real secret, and printing it copies it into the session transcript and logs.
With `--untracked --exclude-standard`, `git grep` searches tracked files and new
files not yet staged, but skips ignored ones such as `node_modules/` and build
output. The scan covers only the file types listed below and a few key shapes:
zero matches do not prove there are no secrets. A dedicated scanner (gitleaks,
trufflehog) is far more reliable.
```bash
(
# git grep needs a git work tree: outside one, stop rather than report 0 matches
[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] ||
  { echo "secret scan NOT run: not a git work tree" >&2; exit 1; }
cd "$(git rev-parse --show-toplevel)" || exit 1  # scan the whole repository
# These settings change how git reads the '*.ts' pathspecs below (literally, or
# top-level files only), which would leave files unscanned
unset GIT_LITERAL_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_GLOB_PATHSPECS

# Keep diagnostics private, and check them before declaring a scan successful.
scan_tmp=$(mktemp -d "${TMPDIR:-/tmp}/verification-scan.XXXXXX") ||
  { echo "secret scan NOT run: cannot create private diagnostic directory" >&2; exit 1; }
trap 'rm -rf -- "$scan_tmp"' EXIT

# Check for secrets (file:line only, first 20, then the total count)
# Bytewise matching also covers text with invalid UTF-8 bytes.
# git grep exits 1 when nothing matches, which is a success here, also under
# set -e and pipefail; above 1 is an error and stays a failure
scan() {
  scan_rc=0
  LC_ALL=C git grep --no-color --no-recurse-submodules -iE "$@" \
    '(sk-[A-Za-z0-9_-]{20,}|api[_-]?key[A-Za-z0-9_.-]*[]"'\'']*[[:space:]]*[:=]|(^|:)_auth(token)?[[:space:]]*=|BEGIN [A-Z ]*PRIVATE KEY)' \
    -- '*.ts' '*.tsx' '*.js' '*.jsx' '*.py' '*.json' '*.yml' '*.yaml' \
       '*.pem' '*.key' '*.env*' '*.npmrc' 2>"$scan_tmp/stderr" || scan_rc=$?
  if [ -s "$scan_tmp/stderr" ] || [ "$scan_rc" -gt 1 ]; then
    echo "secret scan NOT run: git grep reported an error; inspect Git diagnostics locally with a redacted rerun" >&2
    return 2
  fi
  # Normalize match/no-match only after checking both status and diagnostics.
  return 0
}
# Select regular tracked files that still exist. Exclude gitlinks and deleted
# paths, then normalize each child's no-match status before xargs aggregates it.
scan_tracked() {
  scan_rc=0
  SCAN_TMP=$scan_tmp
  SCAN_OUTPUT_MODE=${1-}
  export SCAN_TMP SCAN_OUTPUT_MODE
  LC_ALL=C git ls-files --stage -z 2>"$scan_tmp/ls-files-stderr" |
    LC_ALL=C python3 -c 'import os, sys
for record in sys.stdin.buffer.read().split(b"\0"):
    if not record:
        continue
    try:
        mode, path = record.split(b"\t", 1)
    except ValueError:
        raise SystemExit(2)
    if mode.startswith(b"100") and os.path.isfile(path):
        sys.stdout.buffer.write(path + b"\0")' 2>>"$scan_tmp/ls-files-stderr" |
    LC_ALL=C xargs -0 -n 50 sh -c '
      [ "$#" -gt 0 ] || exit 0
      child_rc=0
      LC_ALL=C GIT_LITERAL_PATHSPECS=1 git grep --no-index --no-color -iE "$SCAN_OUTPUT_MODE" \
        "(sk-[A-Za-z0-9_-]{20,}|api[_-]?key[A-Za-z0-9_.-]*[]\"'\'']*[[:space:]]*[:=]|(^|:)_auth(token)?[[:space:]]*=|BEGIN [A-Z ]*PRIVATE KEY)" \
        -- "$@" 2>>"$SCAN_TMP/tracked-stderr" || child_rc=$?
      [ "$child_rc" -le 1 ] || exit "$child_rc"
      exit 0
    ' sh || scan_rc=$?
  if [ -s "$scan_tmp/ls-files-stderr" ] || [ -s "$scan_tmp/tracked-stderr" ] || [ "$scan_rc" -ne 0 ]; then
    echo "secret scan NOT run: explicit tracked-file scan reported an error; inspect Git diagnostics locally with a redacted rerun" >&2
    return 2
  fi
  return 0
}
tracked_total() {
  if c=$(scan_tracked "$@" -c); then echo "$(printf '%s\n' "$c" | count) match(es) in $where"
  else echo "secret scan NOT run in $where: explicit tracked-file scan failed" >&2; fi
}
# No -I: a text file marked -diff or binary in gitattributes counts as binary,
# and -I would skip it; a binary match is listed as "Binary file X matches".
# Text records use NUL after the file name and line number; binary records stay whole
# Match text stays unprinted. Filename control characters are escaped so one
# file cannot forge extra output lines, including when a skill supplies arguments.
# LC_ALL=C keeps decoding and matching bytewise and deterministic
list() {
  LC_ALL=C python3 -c 'import re, sys
data = sys.stdin.buffer.read()
records = []
position = 0
for match in re.finditer(rb"(?:(Binary file [^\0\n]*)|([^\0]*)\0([^\0]*)\0[^\n]*)(?:\n|$)", data):
    if match.start() != position:
        raise SystemExit(2)
    location = match[1] if match[1] is not None else match[3]
    decoded = location.decode("utf-8", "backslashreplace")
    if match[1] is not None:
        records.append(decoded)
    else:
        name = match[2].decode("utf-8", "backslashreplace").encode("unicode_escape").decode("ascii")
        records.append(f"{name}:{decoded}")
    position = match.end()
if position != len(data):
    raise SystemExit(2)
print("\n".join(records[:20]))'
}
# -c prints file:count; the count is the last field even if the name has ":"
count() { awk -F: '{ n += $NF } END { print n + 0 }'; }
# Report an error as NOT run, not as 0 matches
total() {
  if c=$(scan "$@" -c); then echo "$(printf '%s\n' "$c" | count) match(es) in $where"
  else echo "secret scan NOT run in $where: git grep failed" >&2; fi
}
# Scan tracked files separately: ignore rules can hide their unstaged changes
# from --untracked --exclude-standard. Explicit paths also cover skip-worktree
# and assume-unchanged files. These working-tree sets overlap; do not sum them.
list_result() {
  result_rc=$1
  result_file=$2
  result_where=$3
  if [ "$result_rc" -gt 1 ]; then
    echo "secret scan listing NOT run in $result_where: scan failed" >&2
  elif ! list <"$result_file"; then
    echo "secret scan listing NOT run in $result_where: formatter failed" >&2
  fi
}
list_rc=0
scan_tracked -nz >"$scan_tmp/tracked-list" || list_rc=$?
list_result "$list_rc" "$scan_tmp/tracked-list" "tracked working-tree files"
where="tracked working-tree files"; tracked_total
list_rc=0
scan --untracked --exclude-standard -nz >"$scan_tmp/worktree-list" || list_rc=$?
list_result "$list_rc" "$scan_tmp/worktree-list" "the working tree"
where="the working tree"; total --untracked --exclude-standard
# The index is what the next commit contains, even if the file was changed since
list_rc=0
scan --cached -nz >"$scan_tmp/index-list" || list_rc=$?
list_result "$list_rc" "$scan_tmp/index-list" "the index"
where="the index"; total --cached

# Check for console.log (-F: a fixed string whatever grep.patternType says);
# no match (exit 1) is a success, also under pipefail; above 1 is an error
console_rc=0
LC_ALL=C git grep --no-color --no-recurse-submodules --untracked --exclude-standard -nzF 'console.log' \
  -- '*.ts' '*.tsx' '*.js' '*.jsx' >"$scan_tmp/console-list" 2>"$scan_tmp/console-stderr" || console_rc=$?
if [ -s "$scan_tmp/console-stderr" ] || [ "$console_rc" -gt 1 ]; then
  echo "console.log check NOT run: git grep reported an error; inspect Git diagnostics locally with a redacted rerun" >&2
else
  list_result "$console_rc" "$scan_tmp/console-list" "console.log check"
fi
)
```

The parent repository tracks submodules by commit ID. For each initialized submodule in scope, including nested submodules, repeat both checks from the submodule root with explicit paths relative to it. If an in-scope submodule is unavailable, report its scan as blocked.

Checking recorded submodule commits without fetching requires Git 2.45 or newer. Check support with `git --no-lazy-fetch --version` before the recorded-commit checks. If Git rejects the option, report the recorded-commit scan as blocked. The working-tree and index checks can still run.

Before each recorded-commit check, unset `GIT_LITERAL_PATHSPECS`, `GIT_NOGLOB_PATHSPECS`, and `GIT_GLOB_PATHSPECS` in the same shell that runs the check.

For each in-scope submodule recorded in the parent index, read its stage-0 gitlink (mode `160000`) with `git ls-files --stage -- <submodule-path>`. Scan that recorded commit from the submodule root with `LC_ALL=C git --no-lazy-fetch grep --no-color --no-recurse-submodules -iE --files-with-matches -e <pattern> <recorded-commit> -- <in-scope-paths>`, even when it matches the submodule's checked-out commit. Use the same reviewed patterns and paths relative to the submodule.

Also scan each in-scope submodule's checked-out commit (`HEAD`) with that same recorded-commit command, even if its index or working tree has removed a match. The parent can record that checked-out commit before those removals are committed. Check both the parent-recorded and checked-out trees for nested gitlinks.

For an in-scope nested submodule in the recorded tree, read its gitlink from the containing recorded commit using `git --no-lazy-fetch ls-tree <containing-commit> -- <submodule-path>` and scan its recorded commit in the nested repository. Report the affected scan as blocked if the gitlink is ambiguous or a required local repository or object is unavailable.

For each `git grep` check, save its exit status and inspect stderr locally before classifying the result. If stderr reports a read error or another scan failure, report the affected scan as blocked or failed regardless of the exit status. Otherwise, exit status 0 indicates matches, 1 indicates no matches, and a status greater than 1 indicates a check error.

Filename-only submodule checks report affected-file counts, not individual match counts. Report findings by rule, count, and applicable file location. Keep raw matches and private logs out of the report, tool output, PRs, and external services. Use synthetic examples to explain findings.

### Phase 6: Diff Review

Check the diff against the intended base, including staged or unstaged changes in scope. Review unintended changes, missing error handling, and edge cases.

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

After running all phases, produce a verification report. A blocked or failed required check means NOT READY. Never report an unexecuted required check as PASS:

```
VERIFICATION REPORT
==================

Build:     [PASS/FAIL/BLOCKED/NOT APPLICABLE]
Types:     [PASS/FAIL/BLOCKED/NOT APPLICABLE] (X errors)
Lint:      [PASS/FAIL/BLOCKED/NOT APPLICABLE] (X warnings)
Tests:     [PASS/FAIL/BLOCKED/NOT APPLICABLE] (X/Y passed, Z% coverage)
Security:  [PASS/FAIL/BLOCKED/NOT APPLICABLE] (X issues)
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

Use the verification-loop skill, or /verify where the host provides that command.
```

### Repeated local checks

When a developer requests cached verification between edits, first check whether the project already provides it. For a trusted checkout with a reviewed test command and local test resources, offer this optional Throng check if mise is available. Before execution, inspect Throng's `test` profile, including any `throng.toml` override, and its resources. If it does not match the approved test command and local resource scope, skip Throng and use the project's normal check. Get approval for the first download and for running that reviewed command. Before running, confirm Throng's environment, project configuration, and user configuration do not enable a remote cache; remote cache uploads can include test output. Run from the repository root:

```sh
mise --no-config x aqua:Mattbusel/throng@0.5.20 -- throng check --repo . --profile test
```

Record the exit status and the counts of cached and executed units. A cached failure blocks readiness until a fresh successful run of the affected suite supersedes it. A cache hit provides no fresh evidence about external services or changes outside the cache inputs. If the detected units differ from the intended suite, no tests ran, or setup failed, report the gap and use the project's normal check. Keep the full Phase 4 tests and coverage gate before handoff.

## Integration with Hooks

This skill complements PostToolUse hooks but provides deeper verification.
Hooks catch issues immediately; this skill provides comprehensive review.
