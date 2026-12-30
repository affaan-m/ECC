# Skill Run Tracker Plugin Namespace — Security Evidence

Evidence for the change to `scripts/hooks/skill-run-tracker.js`, compared with
`main` at `841ad292`. Generated on 2026-12-15 with Node.js 26.10.0 on macOS.

## Changed security-sensitive surface

- `scripts/hooks/skill-run-tracker.js`: `buildRecord` drops a leading `ecc:`
  from the skill id that `extractSkillId` has already validated.

No hook is added, removed or re-matched; the files under `hooks/` are
unchanged. No secret, token, credential, billing, webhook, workflow, network
or dependency code is added or modified. The hook still writes one record per
Skill call to the same JSONL sink through `recordSkillExecution`, with the
same four fields.

## Threat model

The skill id is tool input chosen by the model, so a session steered by
prompt-injected content can choose it.

| Risk | Control | Regression evidence |
| --- | --- | --- |
| The qualifier carries free text, shell syntax or an over-long value into the sink | The qualifier is dropped only after `extractSkillId` has applied the charset and length bounds; a value that fails them is not recorded | `dropping the ecc namespace never stores an id the identifier bounds reject` |
| Dropping the qualifier produces an id the bounds would reject when written bare | The stored id is a suffix of the validated id and must start with a letter or digit; otherwise the id is stored as written (`ecc:../x`, `ecc:/x`, `ecc::x`, `ecc:`) | same case; `buildRecord keeps ids that are not in the ecc plugin namespace` |
| Runs of another plugin's skill are counted on an ECC skill's row | Only the exact `ecc:` prefix is dropped; `ecc-tools:`, `eccentric:` and `superpowers:` ids are stored as written | `buildRecord keeps ids that are not in the ecc plugin namespace` |

Every id this branch can store is one `main` stores when that id is passed
without the qualifier, so the set of values that can reach the sink does not
grow. Skill health lists skill directories from disk and uses
recorded ids as map keys (`scripts/lib/skill-evolution/health.js`).

## Scanner output

AgentShield static scan with `ecc-agentshield@1.6.0` (npm integrity
`sha512-lpeHG96DtEn7ofq7Iiyvq29piQOwParaiZOdDB206i4ZeCL4yjwT6xN5BSGI4yhCEAN0eO0f9F9hxHLBuRqf/g==`),
installed with `--ignore-scripts`. No prompt injection testing, sandbox
execution, taint or LLM analysis, and no auto-fix. The scan root is `hooks/`
and `scripts/` of each tree, extracted into an empty directory:

```bash
git archive <rev> hooks scripts | tar -x -C <scan-root>
agentshield scan --path <scan-root> --format json \
  --evidence-pack <temporary-directory>
```

`main` was saved with `--save-baseline` and this branch compared with
`--baseline <file> --gate`.

| | this branch | `main` (`841ad292`) |
| --- | ---: | ---: |
| Exit code | 0 | 0 |
| Files scanned | 32 | 32 |
| Score / grade | 77 / B | 77 / B |
| Critical / high | 0 / 0 | 0 / 0 |
| Medium / low / info | 36 / 2 / 8 | 36 / 2 / 8 |

- Gate: passed. 0 new, 0 resolved, 46 unchanged findings; score 77 → 77.
- No finding is in `scripts/hooks/skill-run-tracker.js` on either tree.
- The evidence-pack SARIF holds the same 46 results for both trees, so it is
  not committed here.

These repository checks also pass on this branch:

```bash
npm run security:ioc-scan                       # 343 files inspected
node scripts/ci/validate-hooks.js               # 28 hook matchers
node scripts/ci/validate-no-personal-paths.js
node scripts/ci/check-unicode-safety.js
```

## Focused regression suites

| Suite | this branch | `main`'s `skill-run-tracker.js` |
| --- | --- | --- |
| `tests/hooks/skill-run-tracker.test.js` | 25 passed, 0 failed | 22 passed, 3 failed |
| `tests/hooks/posttooluse-dispatcher.test.js` | 20 passed, 0 failed | — |

The three failures on `main`'s source are the cases that expect the bare id.

## Limits

- AgentShield reads the hook configs and the hook entry scripts. It does not
  follow `scripts/lib/skill-evolution/`, which this change does not touch.
- Records already stored with the `ecc:` qualifier are not rewritten.
- These are static scan and focused regression results, not a replacement for
  the hosted checks.
