# Security evidence for PR #4128

Validated locally on December 5, 2026, against PR head
`f4aa9cf1ba4928d7517a7c66bc38a0d95bac314f` on Linux with Node.js v24.22.3.
These are local results, not the hosted GitHub Security Scan or a maintainer approval.

## Changed surface and boundary

- The startup-hook test isolates its child process from the developer's real
  installation. It uses an empty temporary home, points the explicit plugin
  roots at a missing fixture path, and clears inherited host configuration
  variables. The runtime hook bootstrap and hook registrations are unchanged.
- The command loaders and shared root resolver select the ECC install containing
  the expected script. Regression tests cover resolution from a separate
  project, supported install layouts, and stale explicit roots that do not
  contain the requested script. The command notes document how to install
  locked dependencies; they do not change dependency versions or run installs.

## Focused security validation

| Command | Observed result |
| --- | --- |
| `node tests/hooks/run-with-flags-no-output.test.js` | 59 passed, 0 failed. The SessionStart missing-root case stayed silent on stdout and reported the unresolved root. Existing disabled-hook and bounded-input checks also passed. |
| `node tests/lib/command-plugin-root.test.js` | 21 passed, 0 failed. |
| `node tests/lib/resolve-ecc-root.test.js` | 36 passed, 0 failed. |
| `node scripts/ci/validate-commands.js` | Validated all 99 command files. |
| `node scripts/ci/scan-supply-chain-iocs.js --root "$PWD"` | Passed; 38 files inspected. This is the repository-only IOC scan used by the existing Security Scan workflow. No home-directory scan was run. |

The hook suite was run with a harmless simulated install under an isolated
`CLAUDE_CONFIG_DIR` and temporary `HOME`/`USERPROFILE`, so the observed result
covers the reviewer-reported pre-existing-install condition without inspecting or
changing a real installation. No new workflow, permission change, or bypass is
proposed. The ECC Tools app's ability to publish its separate GitHub Check still
depends on the repository owner's app configuration.

## Follow-up: command discovery and OpenCode dependencies

- The affected commands use configured host roots, not files in the audited
  project or its working directory as proof of an installation. A checkout or
  project install still runs when the caller explicitly sets the trusted root.
- The OpenCode command prefers its active OpenCode install over older Claude
  caches. Discovery skips cache entries that are missing or inaccessible,
  while unexpected filesystem failures are still reported.
- The copied OpenCode config manifest does not declare `@iarna/toml`. In an
  isolated copied OpenCode layout, the documented command successfully
  returned an audit scorecard when `NODE_PATH` pointed to dependencies
  installed with ECC's own lockfile.

Local Linux results after these changes: command suite 22/22, resolver 36/36,
hook suite 59/59, all 99 command files validated, and IOC scanner passed
(48 files inspected). These are local results, not hosted CI.

## Follow-up: Windows-format paths under WSL

The command locators reuse the existing WSL drive mapping before probing a
configured root. WSL simulation covers both Windows path separators, Claude,
Antigravity, Gemini, and OpenCode roots, and the unchanged native Linux and
Windows behavior. The startup hooks and the default inline resolver are unchanged.
Local results: command suite 23/23, resolver 37/37, hook suite 59/59, all 99
command files validated, and repository-only IOC scan passed.
