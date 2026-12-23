# ECC-039: PowerShell Coverage for the GateGuard Destructive-Bash Gate

Status: proposed
Owner: security / hooks maintainers
Related: `skills/gateguard/SKILL.md`, `scripts/hooks/gateguard-fact-force.js`,
`docs/security/supply-chain-incident-response.md`

## Problem

GateGuard's destructive-Bash gate (`isDestructiveBash` in
`scripts/hooks/gateguard-fact-force.js`) is the safety net that forces a
fact-force challenge before Claude runs a command like `rm -rf`,
`git reset --hard`, or `drop table`. Its detectors are written for POSIX
shell only:

- `isDestructiveRm` recognizes `rm` and its combined/split `-r`/`-f` flags,
  not PowerShell's `Remove-Item` (or aliases `ri`, `rd`, `del`, `erase`) with
  `-Recurse -Force`.
- `isDestructiveGit` and `commandBasename` already normalize `git.exe` /
  `/usr/bin/git`, so git-based destructive detection (`reset --hard`,
  `push --force`, `clean -f`, …) works identically on Windows — that part is
  not the gap.
- `SHELL_WRAPPERS` (`sh`, `bash`, `zsh`, `dash`, `ksh`) controls which
  wrapper commands get their `-c` payload recursively re-checked
  (`isDestructiveQuoteAware`). It does not include `powershell`, `pwsh`,
  `cmd`, or their `.exe` forms, so a payload passed via
  `powershell -Command "..."` or `cmd /c "..."` is never inspected even
  though the equivalent `bash -c "rm -rf ..."` is.
- `stripQuotedStrings` assumes backslash-escaped quotes
  (`'(?:[^'\\]|\\.)*'`). PowerShell's escape character is the backtick
  (`` ` ``), and it supports here-strings (`@"..."@` / `@'...'@`) that this
  regex does not model. This is a robustness gap in the tokenizer, not
  itself a missed-detection class, but it means quote-stripping can behave
  unpredictably on PowerShell-flavored input.
- `DESTRUCTIVE_SQL_DD` and the `rm`/`git` checks all key off Unix command
  names (`rm`, `dd`, `drop table`). PowerShell/cmd destructive primitives
  (`Remove-Item`, `Clear-Content`, `rd /s /q`, `del /f /s /q`,
  `Set-Content` overwrites) have no equivalent entry.

The gate only fires on `tool_name === 'Bash'`, and on a Windows host running
Claude Code (or another harness this hook is installed into), the Bash tool
can be backed by `powershell.exe`, `pwsh`, or `cmd.exe` rather than a POSIX
shell. That means the same class of destructive command GateGuard is
designed to catch has an unprotected path on the one platform where the
project already invests in first-class support:

- `install.ps1` is the documented Windows install entrypoint.
- `.github/workflows/ci.yml` and `.github/workflows/release.yml` both run a
  `windows-latest` matrix leg (`release.yml` lifecycle job, `ci.yml` main and
  matrix jobs), so Windows is a supported, tested target — not an edge case.
- `skills/windows-desktop-e2e/SKILL.md` and the Windows-specific fixes noted
  in `WORKING-CONTEXT.md` (home-dir/`USERPROFILE` handling, path
  normalization) show the project already treats Windows-only regressions as
  real bugs worth dedicated coverage.

Net effect: a Windows user (or a Windows CI runner) can execute
`Remove-Item -Recurse -Force <path>` or `powershell -Command "Remove-Item -Recurse -Force ..."`
through the Bash tool and GateGuard's destructive gate will not challenge it,
even though the functionally identical `rm -rf` on Linux/macOS is caught.

## Non-Goals

- This is not a full PowerShell/cmd.exe parser. GateGuard's existing POSIX
  handling is intentionally a pragmatic tokenizer, not a shell-grammar
  implementation, and the PowerShell addition should match that scope:
  pattern-match the well-known destructive verbs and flag shapes, not
  execute or fully parse the command.
- Not attempting to detect every obfuscation technique (e.g. dynamic string
  concatenation building `Remove-Item` at runtime, `Invoke-Expression`
  wrapping). Match the existing bar for POSIX: catch the common, direct
  forms; document the rest as a known limitation, same as the SKILL.md
  anti-patterns list already does for shell commands.
- Not changing the gate's fail-open posture. If state cannot be persisted or
  a pattern is ambiguous, GateGuard allows rather than blocks (see
  `allowWithStateWarning`) — the PowerShell work must preserve that.
- Not touching the Edit/Write/MultiEdit fact-forcing gates. Those are
  filesystem-path based and already platform-agnostic.

## Proposed Plan

### Phase 1 — Detection primitives

Add PowerShell/cmd destructive-command recognition alongside the existing
`isDestructiveRm` / `isDestructiveGit`:

- `isDestructiveRemoveItem(tokens)`: match `Remove-Item` and its built-in
  aliases (`ri`, `rd`, `del`, `erase`, `rmdir`) combined with `-Recurse` and
  `-Force` (in either order, case-insensitively — PowerShell parameters are
  case-insensitive and can be abbreviated, e.g. `-Rec -Fo`; match on
  case-insensitive prefix rather than exact flag spelling).
- `isDestructiveCmdDelete(tokens)`: match cmd.exe `rd`/`rmdir` with `/s`
  (recursive) and cmd `del`/`erase` with `/f` `/s` `/q` combinations.
- Extend `commandBasename` handling (already strips path + `.exe`) to also
  recognize `powershell`, `pwsh`, and `cmd` as basenames so they can be added
  to a Windows-equivalent of `SHELL_WRAPPERS`.
- Add a `WINDOWS_SHELL_WRAPPERS` set (`powershell`, `pwsh`, `cmd`) and thread
  it through `isDestructiveQuoteAware` so `-Command`/`-EncodedCommand`/`/c`
  payloads are recursively re-checked the same way `sh -c` / `bash -c` are
  today.
- Reuse `DESTRUCTIVE_SQL_DD` as-is (SQL keywords are shell-agnostic); no
  change needed there.

### Phase 2 — Tokenizer robustness

- Add a PowerShell-aware quote/segment splitter used only as an *additional*
  pass (not a replacement): backtick as escape character, `;` and `|` as
  segment separators (already shared with POSIX), and basic here-string
  recognition (`@"` … `"@`, `@'` … `'@`) so content inside a here-string
  isn't mistaken for command tokens.
- Run both the POSIX and PowerShell detectors unconditionally on every Bash
  tool invocation, regardless of host OS. A false positive here only costs
  an extra fact-force prompt (same cost model the gate already accepts for
  its POSIX checks); it does not break functionality. This avoids needing
  reliable OS/shell detection from hook input alone.

### Phase 3 — Tests

- Mirror the existing coverage style in
  `tests/hooks/gateguard-fact-force.test.js` (2,876 lines of fixtures today)
  with a parallel set of PowerShell/cmd fixtures: bare `Remove-Item -Recurse -Force`,
  alias forms, split/combined flags, `-Command`/`-EncodedCommand` wrapping,
  quoted arguments, and known-safe lookalikes that must NOT trigger (e.g.
  `Remove-Item -Force` without `-Recurse` on a single file, matching how a
  bare `rm -f` is treated today if that's already non-destructive by the
  existing POSIX rule — confirm parity before shipping).
- Extend `tests/ci/gateguard-env-documented.test.js` only if new env vars are
  introduced (current plan does not add any — Phase 1/2 are pattern
  additions, not new toggles).

### Phase 4 — CI validation

- Add a `windows-latest` step (or job) that runs the GateGuard hook test
  suite under real `pwsh`/`cmd`, not just Node-simulated string fixtures, so
  the plan is validated against actual Windows quoting/escaping behavior and
  not only the JS approximation of it. This closes the gap between "the
  tokenizer's model of PowerShell" and "what PowerShell actually does,"
  which is exactly the kind of drift that caused the POSIX quote-stripping
  bypass fixed under GHSA-4v57-ph3x-gf55.
- No changes needed to `.github/workflows/release.yml` itself — its existing
  `windows-latest` lifecycle leg (`lifecycle` job, `matrix.os`) already
  proves the packaged artifact installs on Windows; the new hook-test step
  belongs in `ci.yml` alongside the other hook/unit test steps, not in the
  release pipeline.

### Phase 5 — Docs

- Update `skills/gateguard/SKILL.md`'s "Destructive Bash Gate" section to
  list the Windows-equivalent trigger commands next to the existing
  `rm -rf`, `git reset --hard`, `git push --force`, `drop table` examples.
- Record the shipped state (which patterns are covered, which are explicitly
  out of scope) back into this file once Phases 1-4 land, following the
  "Current External Trigger" / dated-entry convention used in
  `docs/security/supply-chain-incident-response.md`.

## Compatibility

- `ECC_GATEGUARD=off`, `GATEGUARD_DISABLED=1`, and
  `GATEGUARD_BASH_EXTRA_DESTRUCTIVE` remain the existing escape hatches;
  nothing in this plan removes or narrows them.
- No behavior change for existing POSIX destructive detection — this is
  strictly additive.
- `GATEGUARD_EXEMPT_GLOBS` (Edit/Write path exemptions) is unaffected; this
  plan is scoped to the Bash destructive gate only.

## Validation Checklist

- [ ] New PowerShell/cmd destructive patterns land with fixture coverage in
      `tests/hooks/gateguard-fact-force.test.js`.
- [ ] `WINDOWS_SHELL_WRAPPERS` payloads (`-Command`, `-EncodedCommand`, `/c`)
      are recursively checked the same way `sh -c` / `bash -c` are today.
- [ ] A `windows-latest` CI step runs the hook suite (or a targeted subset)
      under real `pwsh`/`cmd`, not only Node string fixtures.
- [ ] `skills/gateguard/SKILL.md` documents the new trigger commands.
- [ ] No change to fail-open behavior, existing env-var semantics, or
      non-Windows detection paths (regression-tested via the existing
      fixture suite).

## When To Escalate

Escalate to a maintainer security review before merging if:

- the new patterns produce false negatives against any command form already
  covered by the POSIX side (parity regression);
- the PowerShell tokenizer pass measurably slows the hook on the common
  (non-destructive) path, since this hook runs on every Bash tool call;
- a reviewer identifies an obfuscation form (e.g. alias chaining,
  `Invoke-Expression` construction) that is cheap to add and low-risk to
  include within the existing pattern-matching scope.
# ECC-039 PowerShell GateGuard and Audit Alignment Plan

## Status

- Ticket: ECC-039
- Size: large
- Priority: critical
- Baseline: `origin/main` at `e04ea0b9`
- Source to salvage: PR #2721 at `4a2e59ba`
- Implementation state: implemented in PR #2961 and under hosted verification

The fix spans the security enforcement path, governance evidence, configured
hook routing, post-tool dispatch, and cross-platform regression coverage. It is
large because the stale PR changes eight files, conflicts with current `main`,
and must establish one consistent policy/evidence contract.

## Objective

Make PowerShell a governed arbitrary-command shell with one destructive-command
classification result shared by pre-execution denial and governance evidence.
Every PowerShell command denied as destructive must produce an
`approval_requested` event when governance capture is enabled.

## Verified Current State

Current `main` has no dedicated PowerShell GateGuard route and excludes
PowerShell from governance capture. PR #2721 adds the route and most of the
detector, but its exact head still has these reproduced mismatches:

| Command class | PR #2721 GateGuard | PR #2721 governance |
|---|---|---|
| Direct recursive `Remove-Item` | deny | approval event |
| Destructive command inside `$()` | allow | approval event |
| Force-only `Remove-Item` | deny | no event |
| Wildcard `Remove-Item` | deny | no event |
| `.NET Directory::Delete` | deny | no event |
| `Clear-Content` | allow | approval event |
| `Format-Volume` | allow | approval event |
| Benign `Get-ChildItem` | allow | no event |

The focused PR-head suites pass with 166 GateGuard tests and 35 governance
tests. Those green suites do not cover the mismatches above. A direct
`merge-tree` check against current `main` reports conflicts in
`scripts/hooks/gateguard-fact-force.js` and `tests/hooks/hooks.test.js`.

Applying the stale PR files wholesale would also discard current-main heredoc
filtering, narrow recovery guidance, valid `.*` hook matchers, post-dispatcher
skill tracking, and newer hook tests.

## Prior Art Review

The implementation was informed by existing and merged alternatives before any
production code was changed:

- PR #2721 supplied the original PowerShell route and detection inventory, but
  its conflicted head had GateGuard/governance drift and removed backticks
  before parsing, which changes PowerShell escape meaning.
- PRs #1912 and #2495 established the useful bounded executable-body traversal
  and parser-focused test patterns. Their Bash parser was not reused because
  Bash backslashes and backticks have different semantics from PowerShell.
- PR #2902 showed the safe forward-port pattern used here: retain current-main
  heredoc filtering, narrow recovery hints, and valid `.*` matchers while
  applying only the feature-specific changes.
- PR #2897 reinforced that quoted delimiters must not terminate executable
  ranges and that executable expressions inside double quotes still run.
- PR #2865 and related open work cover separate Bash and hook hardening. Those
  changes remain outside ECC-039 and were not absorbed into this patch.

## Design Decision

Add a pure shared module at
`scripts/lib/powershell-destructive-command.js`. It returns stable,
non-sensitive rule IDs for all matches. GateGuard denies when the result is
non-empty, and governance uses the same result to emit approval evidence.

The module owns PowerShell-specific parsing and policy:

- `Remove-Item`, `Remove-ItemProperty`, and built-in aliases
- `-Recurse` and valid unambiguous abbreviations
- `-Force` without recursion
- wildcard targets and opaque splatted parameters
- pipeline-wide recursion evidence
- `.NET` `Directory::Delete` and `File::Delete`
- `cmd /c` recursive deletion
- nested `powershell` and `pwsh -Command`
- `Start-Process` and static nested-shell argument forms
- UTF-16LE `-EncodedCommand`
- `Clear-Content`, `Clear-Disk`, and `Format-Volume`
- static aliases, functions, script blocks, class construction, and common
  execution primitives
- fail-closed `powershell.dynamic-execution` evidence when an execution
  primitive cannot be resolved safely
- bounded recursion that fails closed after executable nesting exceeds budget

The parser extracts balanced PowerShell `$()` bodies recursively. It treats
subexpressions outside quotes and inside double quotes as executable, ignores
single-quoted literals, respects backtick-escaped dollar signs, and handles
nested parentheses without deleting escape characters before parsing.

GateGuard retains its current Bash classifier. The PowerShell path combines the
existing shell-agnostic destructive classifications with the new shared
PowerShell findings. Governance preserves its current Bash approval behavior
and consumes the shared PowerShell findings for the PowerShell tool.

## Task List

1. Add red classifier and consumer tests.
   - Create `tests/lib/powershell-destructive-command.test.js`.
   - Add identical destructive and benign command tables to the GateGuard and
     governance consumer tests.
   - Prove the direct configured PowerShell route denies a recursive delete,
     while `$()` and evidence-parity cases fail before implementation.

2. Implement the shared PowerShell classifier.
   - Port only the valuable detection behavior from PR #2721.
   - Return stable rule IDs instead of raw command text or a bare boolean.
   - Add quote-aware, nesting-aware `$()` extraction and recursive scanning.
   - Preserve bounded work and conservative failure on opaque executable input.

3. Integrate GateGuard from current `main`.
   - Normalize the `PowerShell` tool name.
   - Add the PowerShell classifier to the existing shell branch.
   - Preserve first-denial and retry state semantics.
   - Emit the PowerShell hook ID in routine denial recovery guidance.
   - Preserve current heredoc stripping, denial dampening, and narrow recovery
     hints.

4. Integrate governance evidence.
   - Add PowerShell to the security-relevant tool set.
   - Emit one `approval_requested` event from the shared findings.
   - Store stable rule IDs and the existing command fingerprint only.
   - Preserve secret redaction and avoid raw command text in events.

5. Wire the configured entry points.
   - Add one dedicated PowerShell PreToolUse GateGuard route to
     `hooks/hooks.json`.
   - Add PowerShell to the pre-governance matcher.
   - Add PowerShell to post-governance dispatch only, keeping Bash-only post
     hooks restricted to Bash.
   - Preserve current `.*` matcher syntax and all current-main routes.

6. Exercise the real hook commands.
   - Run the exact command read from `hooks/hooks.json` for denial and
     governance capture with isolated state and unique sessions.
   - Clear ambient GateGuard opt-out variables in fixtures.
   - Verify the post-tool dispatcher selects governance for PowerShell.

7. Complete review and verification.
   - Run focused unit and hook suites, then the full repository suite and
     coverage.
   - Run a security review for parser bypasses, quote false positives, command
     leakage, recursion-budget behavior, and Bash regressions.
   - Resolve every critical or high finding before commit review.

## Acceptance Matrix

| Command class | GateGuard | Governance evidence |
|---|---|---|
| Recursive `Remove-Item` and aliases | deny first attempt | approval event |
| Force-only `Remove-Item` | deny | approval event |
| Wildcard or splatted delete | deny | approval event |
| `.NET Directory::Delete` or `File::Delete` | deny | approval event |
| `Clear-Content`, `Clear-Disk`, `Format-Volume` | deny | approval event |
| Nested `pwsh -Command` or encoded command | deny | approval event |
| Destructive command in unquoted `$()` | deny | approval event |
| Destructive command in double-quoted `$()` | deny | approval event |
| Recursively nested executable `$()` | deny | approval event |
| Same text in a single-quoted literal | no destructive denial | no event |
| Backtick-escaped literal `$()` | no destructive denial | no event |
| Plain `Remove-Item file.txt` | allow under current policy | no event |
| `Get-ChildItem` or `Get-Date` | allow | no event |
| Existing Bash destructive and heredoc cases | unchanged | unchanged |
| Configured PreToolUse route | command denies | event when enabled |
| Configured PostToolUse route | not applicable | reaches governance |

## Verification

Run in this order:

```sh
node tests/lib/powershell-destructive-command.test.js
node tests/hooks/gateguard-fact-force.test.js
node tests/hooks/governance-capture.test.js
node tests/hooks/hooks.test.js
node tests/hooks/posttooluse-dispatcher.test.js
npm test
npm run coverage
git diff --check
```

Hosted acceptance requires the repository security scan, lint, coverage, and
the supported Node and package-manager CI matrix at the exact proposed head.

## Implementation and Verification Results

The implementation is committed in PR #2961. It adds the shared classifier,
dedicated PowerShell hook routes, exact
GateGuard/governance rule parity, redacted evidence, case-insensitive tool
matching, post-tool governance dispatch, and the review-driven hardening needed
for static variables embedded in nested double-quoted command payloads.

- Focused classifier and hook suites: 531 passed, 0 failed.
- Full repository suite: 4,217 passed, 0 failed.
- Coverage gate: passed at 89.23% statements, 81.28% branches, 94.56%
  functions, and 89.23% lines.
- Supply-chain IOC scan: passed for all 224 inspected files.
- ESLint, Markdown lint, hook validation, personal-path validation, and
  `git diff --check`: passed.
- Independent final security replay: no critical or high findings across 109
  destructive cases, 19 benign controls, 9 elevation cases, and 13
  GateGuard/governance parity cases.
- The 40,000-container, approximately 840 KB stress input completed well below
  the configured five-second hook timeout and preserved the destructive tail
  finding.

PowerShell itself is not installed in the local PATH, so the repository's
native `install.ps1` delegation checks were skipped by their existing runtime
guard. Classifier, configured-hook, governance, and dispatcher behavior were
still exercised through the Node hook boundary.

## Risks and Controls

- PowerShell quoting and backtick semantics can cause bypasses or false
  positives. Use explicit executable and literal pairs for each parser case.
- Short parameter prefixes can become ambiguous. Test only valid prefixes for
  the intended cmdlets and keep rule IDs visible in unit failures.
- Encoded and deeply nested commands can consume unbounded work. Enforce a
  shared recursion budget and fail closed only after executable nesting is
  observed.
- Dynamic execution can hide a command from static inspection. Resolve common
  static forms and return `powershell.dynamic-execution` for unresolved
  execution primitives or shell-launch splats.
- Governance records can leak command content. Reuse the existing fingerprint
  and summary path and assert that emitted events contain no raw command.
- A stale-PR merge can regress current hardening. Port PowerShell hunks manually
  onto `origin/main` and keep current-main regression tests green.

## Roadmap and Scope

This is post-2.2 hardening of the ECC 2 trustworthy substrate. It makes the
policy/evidence seam truthful at configured hook boundaries and prepares for
future evidence contracts while keeping ECC authoritative over policy,
enforcement, canonical evidence, and workflow outcomes.

Out of scope are a general PowerShell parser, exact interpretation of arbitrary
runtime-generated payloads or reflection, broader Bash classifier refactoring,
public API changes, issue #2921 glob semantics, issue #2886 heredoc redesign,
ExecutionCapsule, sandbox tiers, Feature Fleet, Itô, and Nasiko. Unresolved
execution primitives fail closed instead of being interpreted. Current-main
behavior for #2886 remains covered and unchanged.

Known non-bypass residuals are conservative classification of unresolved safe
dynamic execution and `Start-Process` splats, plus whole-class scanning when a
class is activated. Whole-class scanning can flag an uncalled destructive
method when a safe sibling member is invoked. Separating constructor and method
resolution is a precision improvement, not a release-blocking enforcement gap.
