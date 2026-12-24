# Security evidence for PR #4510

Validated locally on December 24, 2026, against PR head
`c91d3b947145e58f1f2f1fe00bb8531bfdeec229` on Windows 11 with Git Bash,
Node.js v24.24.0 and Python 3.14.10 behind the Python install manager 26.5.
These are local results, not the hosted GitHub Security Scan or a maintainer approval.

## Changed surface

- `skills/continuous-learning-v2/hooks/observe.sh`: the counter-lock Python
  program receives the threshold first and the two file paths after it. The
  program itself only changes its `sys.argv` indexes.
- `tests/hooks/observe-signal-counter-race.test.js`: one native Windows test.

No hook registration, permission, workflow, network, dependency or credential
code is changed.

## Boundary

The `python3` alias of the Python install manager opens the first argument
after `-` and reads its `#!` line to choose a runtime. That argument used to
be the lock file, so its content took part in choosing the interpreter:

| First argument | Lock file content | Observed result |
| --- | --- | --- |
| Lock file (before) | `#!/usr/bin/env python3.1` | The alias tried to select Python 3.1 and aborted: `No runtime installed that matches 3.1` |
| Threshold (after) | same | The program ran and the counter went from 5 to 6 |

Now it is `ECC_OBSERVER_SIGNAL_EVERY_N`, which comes from the user's own
environment, or the default `20`.

## Focused security validation

The lock program was extracted from `observe.sh` and started from Git Bash the
same way the hook starts it. The folder holding the lock and counter files had
a name with a space, `;`, `&`, a quote and `$(touch ...)`.

| Threshold | Observed result |
| --- | --- |
| `100` | Counter 5 to 6, no signal |
| `6` | Signal, counter reset to 0 |
| `1; touch pwned2`, `$(touch pwned3)`, `--version`, `-c`, `import os`, empty | Treated as data: no signal, counter unchanged, no file created, no option interpreted |

| Command | Observed result |
| --- | --- |
| `node tests/hooks/observe-signal-counter-race.test.js` | 2 passed, 0 failed |
| `node tests/hooks/clv2-pymanager-launcher.test.js` | 11 passed, 0 failed |
| `node tests/hooks/continuous-learning-observe-runner.test.js` | 6 passed, 0 failed |
| `node scripts/ci/scan-supply-chain-iocs.js --root "$PWD"` | Passed; 38 files inspected |
| `node scripts/ci/check-unicode-safety.js` | Passed |
| `gitleaks dir` 8.30.1 on the PR diff | No leaks found |

Not covered: ShellCheck, the full `npm test`, and Linux or macOS runs.
