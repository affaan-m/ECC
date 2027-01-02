# ECC-029 verification ledger

September 13 baseline branch: `feat/ecc-029-profile-delivery`, incorporating upstream main `8321021c` and the previous carrier branch. The September 21 continuation is recorded below. This report describes local development and packed evidence, not a public release.

## Reproduced failures and fixes

| Failure | RED evidence | Fix and GREEN evidence |
| --- | --- | --- |
| Windows profile CI identity fixtures | Synthetic inode `2 ** 60` reproduces missing-exception assertions because adding one does not change the Number | Guaranteed distinct test inode; host and large-inode fixtures pass |
| npm resource mismatch | Source inventory contains nested `.gitignore` omitted by npm | Publication-control files excluded from canonical resources; ten packed plans match source |
| Implicit-invocation policy race | Change `agents/openai.yaml` after compile and before policy read | Policy bytes revalidated against registry digests; preview/load reject drift |
| Windows managed-root parsing | Drive/UNC decomposition loses root separator | Platform-aware root preservation; drive/UNC tests pass |
| Interactive setup fixture race | Delayed startup sends blank answers and EOF before prompt | Prompt-driven PTY and final input closure; 30 tests and 36 existing-install combinations pass |
| Overconfident keyword Auto | Realistic JS review, RAG research and npm release queries select unrelated top scores | Names and generic scores only shortlist; loading requires explicit IDs or a separately admitted agent proposal |
| Native state and executable drift | Reviewed receipt resealing, stale revision, symlink/FIFO and binary replacement cases | Immutable transition binding, bounded regular-file reads, prepublication checks and pinned binary checks |
| Packaged native binary layout | Linux npm wrapper differs from assumed vendor path | Resolve and fingerprint the actual pinned platform binary; regression and real Podman pass |

New feature tests were introduced before their implementations. Independent review covered ownership, source races, exclusion/dependency policy, Windows paths, command validation, inherited authority, native provenance and failure propagation.

## Final focused verification

```sh
node --experimental-test-coverage --test \
  --test-coverage-include='scripts/lib/context-profile-*.js' \
  --test-coverage-include='scripts/lib/context-selection.js' \
  tests/lib/context-profile-*.test.js tests/lib/context-selection.test.js \
  tests/scripts/profile-selection.test.js
```

140 tests pass, zero failures. Aggregate coverage for the listed runtime files: 92.73% lines, 81.74% branches, 96.00% functions. This includes the lightly unit-instrumented native discovery subprocess adapter, which also has real-provider conformance below. These percentages are aggregate, not per-file or repository-wide guarantees. Native unit tests account for 25 cases; launcher/proposal/CLI review accounts for 35.

Final `npm test`, `npm run lint` and `git diff --check` all exit zero. The full runner reports 4,726 legacy-format passes and zero failures, and also executes the new native `node:test` files successfully. Its summary parser counts only `Passed:` output, so the separately measured 140-case focused result above is the precise native-runner count, not a claim that the full-suite summary includes every test format.

## Final fresh packed consumer

Command: `node docker/context-profiles/run-podman.js`. Final frozen run exits zero.

Tested npm archive SHA-256:

```text
34346621a1062358f96b1a3ce2f07ac6fe72067cd735771e30d06e1dc202335e
```

Linux arm64, Node 22.23.1, Codex 0.154.0. Normal packed installation completed during image build. The runtime container used the unprivileged node user, networking disabled, all capabilities dropped, no privilege escalation, no host mounts and no copied credentials. Task containers, image and temporary build directory were removed. The exact archive and acceptance log were retained separately; ordinary dependency build caches may remain.

- All ten Lean/Full target combinations match source plans and independent resource expectations. Lean has three skills. Full has 292 skills and 583 source resource files, plus one generated manifest for Claude, Codex and Pi.
- The packed managed CLI verifies Full to Lean to rollback Full, revision checks, idempotency, exclusions, Auto loading, suggest/manual/dry-run boundaries, receipt reuse and no-workflow reset.
- Packed `prepare-native`, `native-status` and `native-recover` pass. Isolated launch dry-run uses the pinned executable even with no provider on PATH.
- Native Codex discovery matches Lean, Lean plus Angular and Full excluding Python patterns. Resource digests survive marketplace carrier source removal. Six provider-owned system skills are reported separately.
- Actual managed/native product APIs switch 291 ECC skills to three and roll back to 291, preserving the Full exclusion and unrelated prior-home bytes. Every native preparation and rollback uses a fresh app-server and verifies discovery before pointer publication.
- Earlier isolated Claude Code 2.1.247 conformance validates and lists exact Lean/Full-with-exclusion inventory with zero hooks, agents, MCP and LSP components. Its projected token counter is not provider usage.

## Evidence boundaries

No authenticated model calls were made. Auto proposal and task transport, admission failures, executable pinning and state drift are tested with injected executable fixtures. Dry-run and native discovery are tested through actual packed provider executables. Model-driven task success, native skill invocation and token savings remain unobserved; there is no certified routing-quality percentage.

Native readiness attests the isolated generation and discovery in its empty project. Task launch inherits the actual working directory and its repository controls, so complete task-context equivalence is unverified. Codex proposal execution is filesystem-read-only but inherits provider tools; tool avoidance in its prompt is advisory. Claude proposal tools are disabled. Task execution inherits provider policy and requires normal authentication.

The store recovers actual process exits at five durable boundaries. Initial creation interrupted before its ownership marker, corrupted partial writes and numeric filesystem identity precision retain explicit limitations. Live installer migration, other-provider activation, interactive Auto bootstrap, whole-context outcome evaluation and default/release changes remain delivery gates. Native status never claims that an existing session changed context.

## September 21 production-acceptance continuation

Branch: `feat/ecc-029-production-acceptance`, with the working integration snapshot updated to upstream main `43b3a01e`. The writer session stopped at its provider usage limit after integrating the interactive and evaluation slices. A replacement session recovered the exact tmux transcript, process state, task log and worktree before continuing. No test process was still running and no conflicting writer remained active.

Additional RED/GREEN cases cover gaps found during review:

- Complete skill names in questions, quoted data or negated requests previously triggered implicit loading. Names now create candidates only; a user explicit ID or admitted agent proposal is required.
- A pending receipt could previously be reused and skip the provider decision. Receipts now bind routing-policy version and `selected`, `none` or `pending` decision state; only completed decisions can be reused.
- A changed or removed pinned Codex executable could leave native preparation unable to refresh. Explicit preparation may create a newly verified generation while preserving the old receipt and pointer until publication. Ordinary status and start remain fail-closed.
- Isolated native task launch previously inherited every caller environment variable. It now passes only pinned home paths, `PATH`, a fixed locale, a private temporary directory and the required Windows system root. Regression coverage proves unrelated cloud credentials, API keys, proxy settings and `NODE_OPTIONS` are absent.
- The Auto authority check previously missed the shipped `tools` frontmatter field. Scalar and array forms now require manual selection. Malformed task JSON now returns a fixed error without echoing task bytes.
- Provider and sandbox timeouts previously used a catchable termination signal. Launch, proposal, native discovery and sandbox supervision now use `SIGKILL`; a real subprocess that ignores `SIGTERM` verifies the sandbox bound.
- The acceptance driver previously trusted only the sandbox exit code. It now binds the executable and its complete implementation tree, rechecks both identities across preview and execution, and validates backend, tier, real execution, assertion commands, final smoke payload, architecture, layout matrix and evidence boundaries.

The opt-in interactive slice adds bounded UTF-8 task JSON on stdin, receipt-bound bootstrap instructions, installed-source and executable identity checks, exact Codex 0.154.0/0.155.1 version admission, safe refresh, and `profile start`. A real macOS arm64 Codex 0.155.1 run verified Lean, an explicit include, Full with an exclusion, relocated resource digests, stdin resolution, bootstrap visibility, sign-in-screen startup and removed-binary refresh. No credential was copied and no authenticated task turn was made.

The source-only AI pilot fixes 13 selection probes and eight paired artifact tasks before execution. Registration binds corpus, registry, plans, implementation, Node runtime, pinned parser and validator dependency versions, model and binary. The provider adapter uses disposable homes, explicit opt-in, `CODEX_API_KEY`, bounded JSONL, deadlines and call counts. Independent artifact assertions and sanitized metrics are implemented. Synthetic tests validate the measurement path; they do not establish model quality. The 13/8 pilot remains below the 30/30 gate and therefore reports `insufficient-sample` even if every case passes.

Current combined verification after recovery:

- Focused registry, carrier, store, native, interactive, resolver, admission, evaluation, sandbox and CLI suites pass, including the review regressions above.
- The final focused `node:test` run passes 182/182. Claude migration and setup compatibility suites pass 16/16 and 30/30. The complete repository runner passes 4,940/4,940; lint, diff checks and the production dependency audit all pass with zero vulnerabilities.
- The integration snapshot is current with upstream main `43b3a01e`. The latest-main Claude setup change removed obsolete install flags; migration dry-run and setup expectations now match the shipped command while retaining separate settings preservation.
- Clean commit `cda9c4bf` produced package SHA-256 `2ebc804ffc4f4c89fcf4b5ea0a9f644613618c1508292ef9199928157aa228d1`; both final driver receipts record that exact revision with `sourceDirty: false`.
- Real Tier 1 run `ecc-profile-tier1-89ead327-f193-4959-aff4-67cf8d381df3` passes on rootless Podman with a validated final smoke payload, a complete 10,758-added/4-changed layer diff, no credentials and exact cleanup.
- Real Tier 2 run `ecc-profile-tier2-fd4654a2-18b2-45f4-ba87-b8d0cd8bc488` passes on a disposable native macOS arm64 Lume clone with the same package digest. It validates all ten layouts, isolated Codex discovery, no credential transfer, stopped-guest cleanup and artifact-server cleanup. Lume v1 reports a bounded path scan with 49 added and nine changed files; it explicitly does not claim a complete disk diff.
- The initial Tier 2 attempt exposed `/tmp` as the standard macOS symlink to `/private/tmp`. The acceptance verifier now canonicalizes its newly created private directory while the production managed-store guard continues to reject symlinked roots. A second guest run proved the corrected path.
- The default sandbox checkout's 5,000-path capture limit truncated a real Tier 1 install diff and failed closed. The reviewed ECC-029 sandbox implementation raises the bounded cap to 50,000, passes its 26-case boundary suite, and produced both final reports. The driver receipt binds its 51-file implementation digest `a84e09ab848b8cd05f33792c13734f7aabe16bfe16d50d8f8292eb5261a93c3a`.
- No real AI outcome call ran because `CODEX_API_KEY` was absent. Host ChatGPT authentication was neither copied nor exposed to the disposable evaluator.

## Auto-admission anchor (routing policy v5)

The 77-prompt routing corpus from #2945 (52 direct, 25 paraphrased) found one wrong implicit load. "two services both think they own the same record" admitted `skill:santa-method` on four description-only words (`two`, `both`, `they`, `same`) with BM25 24.3 and a 1.94 margin, clearing every v4 bar.

- RED: the prompt and the corpus check fail against v4 (`skill:santa-method` loaded).
- GREEN: auto admission and the tier-2 fallback also require one matched term in the skill name or curated triggers. Exact directive citations are unchanged.
- Corpus result: zero loads outside the expected set; 19 implicit admissions become 17. The other dropped admission, `skill:cost-tracking`, now defers to the bounded proposal instead of loading.
- The existing nine-query auto/agent corpus, fallback, launch, evaluation and retrieval suites pass unchanged.

## Isolated Claude native generations

Session-only Claude discovery adapts the ownership and receipt intent of #2788 to the existing native store; it never writes a marketplace or user settings.

- RED: 22 cases fail before the provider adapter (preview, prepare, version gate, nine discovery corruptions, details mismatch, static integrity, runtime-state tolerance, provider-home roots, Codex-to-Claude staleness, task launch and interactive start).
- GREEN: all 22 pass. Codex native (39), interactive (8), launch (12), auto launch (5), evaluation (31), store (31) and profile CLI suites pass unchanged; Codex receipts keep their shape, and evaluator Claude launches without a plugin directory keep their arguments and environment.
- Credential-free real run on Linux x64 with Claude Code 2.1.292 and the actual registry: Lean prepared ready with three skills and a 398-token always-on projection; Full prepared ready with 293 skills and 35,658 tokens; Full excluding `skill:python-patterns` verified 292 skills without it at 35,561 tokens. Switching profiles reported `stale`, and native rollback restored the Lean generation. `run --dry-run` resolved the pinned binary with `--plugin-dir`; `start --dry-run` proposed the Claude generation.
- Claude Code auto-updated to 2.1.293 during review, and the exact 2.1.292 pin rejected it. RED: tests for later 2.1 patches fail. GREEN admits 2.1.292 and later 2.1 patches while rejecting 2.1.291, 2.2.0, prereleases and malformed output. A real 2.1.293 run prepared Lean ready at the same 398-token projection; preparation took 2.4 s (provider calls 1.2 s), an unchanged re-preparation 0.9 s and status 11 ms.
- No authenticated model call, interactive turn or native skill invocation ran. The projection is the host's estimate for the plugin listing, not whole-context truth.
- Maintainer credential-free macOS arm64 check, October 10: Claude Code 2.1.296 prepared Lean with three skills (~289 listing tokens), Full with the then-current 302 skills (~25,982 listing tokens), reported stale after each managed profile switch, and restored Lean through managed and native rollback. These are observed plugin-listing projections for that snapshot, not whole-context measurements.

## Prompt suggestions

The suggest-only prompt hook from #2945 now reads a generation-bound metadata index instead of its own catalog cache.

- RED: routing-index and hook cases fail before the modules exist. GREEN adds a stored-vector key to the entry shape, a stale-source refusal and the session-start builder; all 16 cases pass, with a retrieval case proving stored vectors rank identically to computed ones.
- The resolver path took 300 to 500 ms per prompt from a source checkout, almost all in rehashing 293 skills and 584 files. Loading Ajv lazily and storing vectors moved the hook's own work to about 95 to 110 ms on a Full Claude index (276 entries, 1.8 MB); wrapper invocations measured 140 to 180 ms against a 71 ms disabled baseline on Linux x64.
- RED: on the full registry the function-word prompt still produced three unanchored suggestions. GREEN applies the routing policy v5 anchor to suggestions; the prompt now yields none and a React keyboard-focus prompt still leads with `skill:frontend-a11y`.
- Stored vectors moved from JSON pairs to little-endian base64 (RED: format test fails; GREEN: exact decode). The Full index shrank from 1.8 MB to 0.97 MB, its parse from 26 ms to 6 ms, and hook work to about 89 to 98 ms; wrapper invocations measured 149 to 190 ms against a 61 ms disabled baseline. The resolver's two registry reads are left intact as its source-consistency check.
- Selection, retrieval, profile CLI and hook-wrapper suites pass unchanged.
- No interactive Claude or Codex session loaded the hook; suggestion quality is bounded by the resolver ranking measured above.

Review follow-up, October 8:

- RED (15 index, hook and selection cases fail): a rollback to an indexed generation threw instead of reporting the index missing; digest-consistent entries with a non-string ID, name, description, owner or trigger, or a non-skill ID, were accepted; an oversized index was read in full; an anchored skill ranked fourth was hidden behind three unanchored matches; a skill edited mid-build was published under the stored generation; manual mode read the index before going silent; suggest mode advertised `resolve --load`, which returns no bodies there; admission denials were matched by message text, so a non-UTF-8 skill silently left the index.
- GREEN: a valid pointer for an earlier receipt is retired (`missing`) and the SessionStart builder rebuilds it; entries are validated against a closed key set before decoding and returned as new objects; pointer and index reads are bounded at 4 KiB, 4 MiB and 2,048 entries; suggestions filter for anchors before trimming to three; a build refuses plan or registry digests that differ from the checked carrier; the hook reads only the state binding before its manual-mode exit; suggest mode prints `ecc profile mode auto` with the current revision; denials carry `ECC_CONTEXT_*` codes and everything else propagates.
- Budget: a worker thread would make the 150 ms budget a hard bound but measured 135 to 150 ms for the same work (about 85 ms in process), so it would suppress most suggestions. The hook keeps in-process checks between steps, the read bounds cap the work at a real registry's size, and the documented snippet sets Claude Code's `timeout` as the outer bound.
- Full Claude index, auto mode, Linux x64 Node 22.22.0: wrapper invocations 108 to 122 ms against 29 to 45 ms with the hook disabled.

Review follow-up, October 9:

- RED (1 case fails): a build interrupted while writing the entries file left partial bytes under its digest name, and every later build refused them, so the index could not be restored. GREEN writes the file through the store's temporary-file-and-rename path and replaces a digest-named file whose bytes do not hash to its name.
- Sources edited after the entries are read: a new case pins that the published index still matches the stored generation and that the next build reports the generation stale. A final source recheck before the pointer would only discard a correct index. The triggers manifest, though, is not bound to the generation: an edit to it after `ecc profile set` reaches the next index unnoticed. Binding it is a store change, left open.
- Schema validation stays manual on the read path. On Windows x64, Node 24, loading Ajv took about 44 ms and compiling an index schema about 20 ms in a fresh process, against 22 ms for loading the whole routing module. That would cost the prompt-time read about 64 ms of its 150 ms budget, so Ajv stays off the prompt path, as `validateSchema` already documents.
- Budget: the October 8 decision stands. On the same Windows machine a prototype worker measured 64 to 77 ms against about 55 ms in process, and stopped a simulated 600 ms read at 152 ms. That gap is smaller than the Linux measurement above, so the trade-off may be worth revisiting with numbers from both platforms.

These boundaries keep the shipped behavior distinct from the M1 release gate. Authenticated outcome observations, a complete Tier 2 disk diff, live-install migration, additional-provider activation, whole-context token truth and release defaults remain unverified until their explicit prerequisites are available.

## October 10 carrier closure parser follow-up

Independent review reproduced literal loads hidden after object-literal division and postfix increment, native `module.require` calls being skipped, and malformed source yielding a successful empty scan. The original hand-written lexer returned no dependencies for all four RED fixtures.

The maintained parser in the existing pinned TypeScript development dependency now reads source without evaluating it. The gate traverses literal `require`, native `module.require`, dynamic `import`, static imports/re-exports, and literal `path.join(__dirname, ...)` calls. Existing regex, template, escape and nested-dynamic cases remain covered. Parse diagnostics fail the projection closed. ESM URL queries and fragments identify the same planned file; encoded separators and malformed escapes fail rather than normalize into a safe path.

Focused validation passes 67 cases under Node 24.9.0 and Node 18.20.8. The actual CLI projects the current 304-skill registry into 10 profile/layout combinations, with 3,016 planned files, 65 JavaScript scripts and 35/35 literal relative specifiers resolved, zero escapes and zero warnings. Script execution remains deferred. Dynamic expressions are reported as warnings; arbitrary loader aliases, shadowed bindings and provider-native runtime behavior remain outside this literal-dependency gate.

## Routing-quality gate

The 77-prompt routing corpus from #2945 now gates ranking quality as well as wrong loads. Before this, the corpus test asserted only wrong loads, the other real-registry checks pinned individual prompts, and the evaluation pilot needs an opt-in model provider (in CI it runs on a synthetic fixture and reports `insufficient-sample`). Nothing scored top-1 or top-3 across the corpus, so a ranking regression there passed unnoticed.

- RED: 13 cases fail before the evaluator and its npm script exist, the 12 scorer and CLI cases plus the replaced corpus test. GREEN: the 12 cases take milliseconds each against planted rows; a planted ten-prompt ranking regression breaches both direct thresholds, one wrong load fails on its own, and paraphrased ranking never gates while paraphrased wrong loads do. Thresholds compare unrounded ratios, so exactly 0.88 and 0.80 pass and 1,999/2,500 does not; a hit at the fourth rank is not a top-3 hit; a missing or malformed `--baseline` fails before the corpus run.
- Review follow-up. RED (2 of 14 cases fail): a `--baseline` that parsed as JSON but was not a receipt (`{}`, an array, another schema, no `sets`) ran the corpus and exited 0, and a missing corpus set failed on a bare `TypeError`. Scored directly, 52 healthy direct rows with no paraphrased rows also passed, because that set is reported rather than gated. GREEN: the baseline must be an `ecc.routing-quality.v1` receipt with both sets, and each corpus set must be a non-empty array of prompts with a string `query` and a non-empty `expected` list; both checks fail before any prompt is resolved.
- Baseline on Node 24.13.0, Windows x64, registry digest `6f213dc84593...` (314 skills, routing policy v5): direct top-1 44/52 (0.846), top-3 48/52 (0.923), 17 implicit loads all correct; paraphrased top-1 2/25, top-3 3/25, no implicit loads. The first build (Node 22.22.0, 293 skills, before the v5 anchor) measured the same direct counts, 19 implicit loads and paraphrased top-3 4/25.
- Thresholds: direct top-3 at least 0.88 (46/52) and top-1 at least 0.80 (42/52), two prompts of slack each; zero wrong loads in both sets. Twenty-one skills and a trigger manifest update landed between the two builds without moving any direct count, so routine skill additions are not expected to trip the gate.
- One resolver pass replaces the earlier wrong-load test instead of adding a second. Instrumented runs of the old and new corpus tests each make 77 `resolveTaskContext` calls and 77 registry loads; the registry digest is read from the resolver's receipt, not a separate load. The first build, on Node 22.22.0, measured the test file at 19.0 s against 17.6 s (about 230 ms per resolve). Each push runs this file six times (five full test cells and the coverage job), so a separate pass would have added about two CPU-minutes per push. `npm run routing:check` runs the gate locally and stays out of the default `npm test` chain for the same reason. It accepts `--json` and `--baseline <receipt>`; with `--json`, the baseline delta goes to stderr so stdout stays one JSON document.

## Claude listing projection

`ecc profile listing` carries the stored Claude profile into `skillOverrides` for ECC skills copied into a skills folder. Design and measurements are in [context-profile-delivery.md](context-profile-delivery.md).

- RED: the three CLI cases in `tests/scripts/profile-listing.test.js` fail before the command exists. They stay unedited. GREEN: the planner, then apply and remove with receipts, then the CLI, each against failing cases first.
- The live check first proved only that the listing changed, not that a name-only skill still loads. RED: a stubbed run whose Skill call never succeeds passed. GREEN reads the Skill tool's own result from the transcript.
- Review follow-up. RED (9 of 42 projection cases fail): a skill turned off in the user or project `settings.json` was listed again by the key written to the local file; skills from another ECC version were refused as a plugin install; `--remove` after a project move answered `unchanged` while its keys remained; a `.claude` that apply created stayed behind; a `.claude` linked inside the project passed the dry run and failed on apply; a profile changed mid-apply was applied anyway; two concurrency cases could not run because the module had no checkpoint before taking the lock. GREEN: all 42 pass.
- The first of those was confirmed in Claude Code 2.1.321 before the fix: with `off` in `settings.json` and `name-only` in `settings.local.json`, the skill was listed.
- Before the follow-up, removing the settings lock left every case green. The cases were then checked by breaking the module on purpose. A second review found more changes that no case noticed.
- Second review follow-up. RED (1 of 43 cases fails): a key ECC gave up because another settings file sets it was reported as both removed and kept. The other added assertions pass at once; they pin behavior that was right but unproven. GREEN: all 43 pass, and 17 deliberate breaks each fail a case: the lock removed (alone, or with the settings writer taking its own), a stale receipt in apply or remove, a stale outcome on retry, no profile recheck, `.claude` never removed, always removed, not removed after a run that recreated it, or its origin forgotten on a second apply, either settings file ignored, the double report, linked skill folders ignored, a renamed folder ignored in the version message, the recovery refusal dropped on apply, and every project's receipt deleted on remove.
- Linux caught what Windows did not: a case expected the not-an-ECC-store refusal but created a world-readable folder, so the store's permission check answered first. The case now creates a private folder.
- Pull request review follow-up. RED (4 of 47 projection cases and 3 of 18 live-check script cases fail): a profile update caught halfway was applied from the old profile; a profile set after the intent receipt was written was applied anyway; a skill turned off elsewhere, or edited, while the apply waited or retried still got its key; an empty `skillOverrides` the user already had was dropped on remove; a relative `--claude` path was looked up inside the temporary project; cleanup of the user-folder skill deleted `SKILL.md` from a folder someone had added a file to; a timed-out child that ignored SIGTERM could block the script. GREEN: all pass. The receipt gains `createdOverrides`; no released version wrote the earlier shape.
- A review of that follow-up found one more. RED (1 case fails): an apply refused at the last profile check left its intent receipt behind, so a settings file the user created afterwards counted as ECC's and `--remove` could delete it. GREEN: the refusal puts the previous receipt back. Two cases and one assertion pin behavior that was right but unproven, and nine deliberate breaks of this round's changes each fail a case.
- The next review found that the relative `--claude` fix went too far. RED (1 of 19 script cases fails): a path that goes through a symlink and then `..` was shortened, and could name another file. GREEN: absolute paths are kept as written, and relative ones are joined to the starting folder without shortening. Windows drops `..` before it follows links, so the part that uses a real link runs on Linux and macOS only.
- The round after that found that keeping paths as written broke Windows paths that are relative to a drive. RED (1 of 20 script cases fails, on Windows): `C:bin\claude.exe` was appended to the starting folder whole, and `\bin\claude.exe` was left to follow the drive of the temporary project. GREEN: Windows paths are resolved against the starting folder, which is safe there for the reason above; other systems still keep or join them as written. The symlink case now runs on Linux and macOS only, and the new case on Windows only.
- A key named by an interrupted run's receipt remains ECC's while its value is `name-only`. The latest follow-up removes the emptied-settings deletion path: an ECC-created file is retained as `{}`, while a file the user deleted stays absent. Same-byte replacement skills are retained by directory and file identity, and a relative `CLAUDE_CONFIG_DIR` is resolved once for every child. RED: 2 script cases and 6 projection cases failed before these changes. GREEN: 21 script cases with 1 Windows-only skip and 49 projection cases with 1 case-variant skip pass.
- Live: both folder modes pass on Claude Code 2.1.357 with the final code. Earlier rounds passed in both modes on 2.1.321 and in project mode on 2.1.355. Task quality with a mostly name-only listing is not measured.
