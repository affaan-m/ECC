# Hook and observer security regression evidence

## Scope and controls

The hook changes keep precautionary denials fail closed while avoiding Git
work in projects without local rules. The observer changes restrict the
analysis child that reads untrusted session observations.

| Risk | Control | Regression suite |
| --- | --- | --- |
| Untrusted tracked rules or a stalled Git process | Existing trust checks retained with a two-second Git bound; no-rule projects skip Git | `tests/hooks/hookify-security.test.js` |
| A regex timeout or exhausted evaluation budget silently allows a blocking rule | Deny with an explicit NOT EVALUATED explanation and preserve the rule message | `tests/hooks/hookify-not-evaluated.test.js` |
| An observation influences tools, settings, MCP or persistent memory | Expose Read and Write only, scope Edit preapproval to instincts, use dontAsk, strict MCP configuration, empty settings sources and restricted mode | `tests/hooks/observer-loop-archive.test.js`, `tests/hooks/observer-memory.test.js` |
| A forbidden symlink ancestor creates directories before rejection | Validate the nearest existing physical ancestor before mkdir and validate the final physical path | `tests/hooks/observer-loop-archive.test.js` |
| A CLI version probe hangs or leaves child processes | Ten-second probe deadline, checked exit status and process-group cleanup, including observer termination | `tests/hooks/observer-loop-archive.test.js` |
| Failed or incomplete analysis discards observations | Require process success plus one exact final completion record before archiving | `tests/hooks/observer-loop-archive.test.js` |

## Focused validation

On macOS with Node.js 24.9.0, the focused Hookify denial suite passes all four
cases. The observer archive and memory suites pass with the restricted launch
arguments. The matching Cursor transform contract passes eight cases, including
malformed metadata and Windows path normalization.

The repository checks below also pass:

```sh
npm run security:ioc-scan
node scripts/ci/validate-hooks.js
node scripts/ci/validate-no-personal-paths.js
node scripts/ci/check-unicode-safety.js
```

The IOC scan inspects 343 files. The hook validator checks 28 matchers.
These are focused regression and repository validation results, not native
provider certification or a replacement for required hosted checks.

## Native permission compatibility and limits

The minimum supported Claude Code version remains 2.1.314. Inspection of the
official versioned distribution confirms that `--restricted` reaches the file
permission checker and removes its auto-memory write exception. Disabling auto
memory alone does not remove that exception. Restricted mode also ignores
user, project and local settings even if a settings-source option names them.
Managed settings still apply. Configuration needed by the child must use
supported environment variables.

The installed Claude Code 2.1.346 accepts the complete observer argument shape
in a help-only launch. No authenticated model call or native tool-denial probe
was performed. The boundary is Claude's tool permission system; it is not an
operating-system sandbox. Shell path validation does not eliminate filesystem
races. Native Antigravity and Cursor acceptance also remain unverified.

The relevant native contracts are documented in the
[Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)
and [permission documentation](https://code.claude.com/docs/en/permissions).
