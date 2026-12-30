# Lean, Full, and task selection delivery

ECC-029 advances M1: a canonical `lean@1` / `full@1` context contract. This development branch adds managed generations, experimental task selection, an opt-in isolated Codex session, and a preregistered outcome-evaluation pilot. Public release defaults remain governed by the M1 release gate.

## Development sequence and acceptance

| Stage | Deliverable | Acceptance |
| --- | --- | --- |
| Registry and compiler | One source-backed registry, Lean/Full plans, exact exclusions | Deterministic digests, resource closure, invalid-input fixtures |
| Native carriers | Complete skill trees and allowlisted native manifests | Fresh Claude/Codex inventory, exclusion and relocated resource readback |
| Managed state | Explicit private store, immutable generations, receipts, rollback and recovery | Full to Lean to Full, injected interruption, source drift, ownership and concurrency checks |
| Task selection | Manual, suggest and Auto over a stable base | Explicit IDs, bounded agent proposals, exclusions, manual-only rules, source-bound decisions, output budget |
| Interactive session | Receipt-bound bootstrap in an isolated native Codex home | Exact source and executable identity, bounded stdin resolution, refresh after binary or source drift |
| Disposable acceptance | Packed install in tiered clean environments | All ten layout/profile combinations, native Codex discovery, functional store and resolver |
| Release promotion | Certified activation adapters and outcome evidence | Provider invocation, measured whole-context budget, paired task quality, upgrade/uninstall matrix, reviewed PRs |

The first five stages are the local development target. Release promotion requires its own evidence and must retain explicit unsupported or unobserved states.

## User interface

```text
ecc profile preview lean --target codex --json
ecc profile set lean --state-root /absolute/dedicated/profile-store --selection auto --dry-run --json
ecc profile set lean --state-root /absolute/dedicated/profile-store --selection auto --json
ecc profile status --state-root /absolute/dedicated/profile-store --json
ecc profile mode suggest --state-root /absolute/dedicated/profile-store --json
ecc profile rollback --state-root /absolute/dedicated/profile-store --expected-revision 2 --json
ecc profile recover --state-root /absolute/dedicated/profile-store --json
ecc profile resolve lean --task-input task.json|- --json
ecc profile resolve lean --task-input task.json|- --load --json
ecc profile resolve --state-root /absolute/dedicated/profile-store --task-input task.json --load --json
ecc profile run --state-root /absolute/dedicated/profile-store --task-input task.json --dry-run --json
ecc profile prepare-native --state-root /absolute/dedicated/profile-store --native-root /absolute/dedicated/native-store --json
ecc profile native-status --state-root /absolute/dedicated/profile-store --native-root /absolute/dedicated/native-store --json
ecc profile run --state-root /absolute/dedicated/profile-store --native-root /absolute/dedicated/native-store --task-input task.json --dry-run --json
ecc profile start --state-root /absolute/dedicated/profile-store --native-root /absolute/dedicated/native-store
ecc profile listing --state-root /absolute/dedicated/profile-store --project . --dry-run --json
ecc profile listing --state-root /absolute/dedicated/profile-store --project . --json
ecc profile listing --state-root /absolute/dedicated/profile-store --project . --remove --json
```

`set` materializes a verified generation and records the configured choice. `generationRoot` identifies the provider-shaped payload. A configured generation does not claim a running provider loaded it. Provider-owned skills can remain visible alongside ECC skills.

`resolve --state-root` uses the saved base, mode and exclusions. It rejects overrides and stale source generations. `mode` preserves the configured profile and explicit selections while recording the new mode transactionally.

A task input contains caller-assigned `sessionId`, `taskId`, positive integer `revision`, and `phase`. Optional fields are `query`, `explicitIds`, `proposedIds`, and `noWorkflow`. Increment revision for material task changes. A changed query, including rewording, also invalidates selection reuse. Task prose is consumed locally and omitted from returned receipts.

```json
{
  "sessionId": "session-1",
  "taskId": "feature-1",
  "revision": 1,
  "phase": "implement",
  "explicitIds": ["skill:python-patterns"]
}
```

Auto uses explicit user IDs first, then a completed pinned decision, an unambiguous ranked match anchored by a term in the skill name or curated triggers, one cited skill name, or admitted agent-proposed IDs. Ambiguous free text shortlists up to five candidates for a bounded proposal. Manual uses explicit IDs; suggest emits a proposal without bodies. `--load` returns selected UTF-8 instructions and declared required resources, capped at 32,000 bytes across at most eight skills. `--task-input -` accepts one UTF-8 JSON object on standard input, capped at 65,536 bytes. These byte caps are output and transport bounds, not native tokenizer results.

Save the returned `selection.receipt` as a separate JSON document to use `--previous receipt.json`. `--expected-digest` can bind a load to a prior selection digest. Source, trigger content, routing-policy version, profile, mode, exclusions, session, task revision, phase, and a digest of the query invalidate stale reuse. A pending proposal cannot be reused as a completed decision. Receipts are integrity checks for local operation, not an authorization signature.

An agent can call the resolver at task boundaries and read the returned context. This integration is prompt-advisory. Returning a body never grants tools, invokes shell interpolation, starts a native skill, changes hooks or installs dependencies. Native manual-only flags and authority-bearing metadata are checked before selection. Base profiles remain stable during task routing.

`run` is the explicit task-launch boundary. Ambiguous Auto routing makes one provider proposal call over candidate IDs and descriptions. It accepts zero or one known candidate, then rechecks source bindings, saved state, exclusions and admission policy before loading bodies. Invalid or stale proposals stop before task execution. The proposal has a 30-second timeout and 64 KiB output bound. Codex uses an ephemeral, filesystem-read-only agent session with inherited tools and configuration; the prompt's request to avoid tools is advisory, not enforced tool isolation. Claude disables tools and session persistence for this proposal. Task text is sent to the configured provider, so its normal authentication and data-handling policy apply.

The task call sends the query and selected reference content on standard input to `codex exec -` or `claude --print`, with no added task permissions or hook overrides. Current-provider launches inherit the provider process environment. An isolated native launch passes only the pinned home paths, `PATH`, a fixed locale, a private temporary directory, and required Windows system root; caller credentials, proxy settings, runtime injection and unrelated secrets are excluded. Its timeout is 90 seconds after a proposal or 120 seconds without one, uses an uncatchable termination signal, and captures at most 1 MiB. Dry run reports the pending proposal without a provider call. A zero provider exit code records process completion; task success and native skill invocation remain unverified. Routine interactive turns outside this launcher do not gain automatic routing.

## Prompt suggestions (opt-in hook)

Ordinary interactive turns can receive advisory skill suggestions from a UserPromptSubmit hook. The hook prints up to three skill IDs with one-line descriptions and the `resolve` command to load one. Like implicit admission, a suggestion needs a matched term in the skill name or curated triggers, or an exact name; it never returns a skill body, changes the saved mode or selection, or grants authority. Loading still goes through `resolve`, which re-verifies canonical sources.

`ecc profile routing-index --state-root <store>` writes a metadata index for the current managed generation: the entries the resolver could suggest (not excluded, admissible without explicit selection), their curated triggers and precomputed retrieval vectors in a compact little-endian encoding. Building refuses a store whose generation no longer matches the canonical sources. A small pointer named by the generation binds the index to the state receipt; the entries file is named by the SHA-256 of its bytes. A `set`, `mode` or `rollback` retires the index until it is rebuilt, and the hook then stays silent with a stderr diagnostic; returning to an earlier generation reports its old index as missing, so the SessionStart builder rebuilds it. Reads validate every entry's fields and are bounded at 4 MiB and 2,048 entries. A build fails if skill sources change while it runs, and a non-UTF-8 skill source fails it instead of disappearing. `--dry-run` reports whether the current index exists.

The hook is inert unless `ECC_CONTEXT_STATE_ROOT` names the store, and it is not registered by default. It is also silent in manual mode (checked before the index is read), for slash commands, prompts under 12 characters and malformed input, and suppresses output once its 150 ms budget (`ECC_CONTEXT_SUGGEST_BUDGET_MS`) is spent. The budget is checked between steps and cannot interrupt a stalled read, so the snippet sets Claude Code's own `timeout` as the hard bound. In suggest mode the hook names the `ecc profile mode auto` command instead of `resolve --load`, because suggest mode never returns bodies. An optional async SessionStart hook builds a missing index. To opt in, add to Claude settings, with `<ecc-root>` the ECC installation:

```json
{
  "env": { "ECC_CONTEXT_STATE_ROOT": "/absolute/dedicated/profile-store" },
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "timeout": 2,
      "command": "node \"<ecc-root>/scripts/hooks/run-with-flags.js\" user-prompt:context-suggestions scripts/hooks/context-prompt-suggestions.js" }] }],
    "SessionStart": [{ "hooks": [{ "type": "command", "async": true, "timeout": 30,
      "command": "node \"<ecc-root>/scripts/hooks/run-with-flags.js\" session:context-routing-index scripts/hooks/context-routing-index.js" }] }]
  }
}
```

Both hooks honor `ECC_HOOKS_ENABLED`, `ECC_HOOK_PROFILE` and `ECC_DISABLED_HOOKS` through `run-with-flags`.

## Claude listing projection (skills-folder installs)

Claude Code lists the name and description of every installed skill in each session. `ecc profile listing` carries the stored Claude profile into that listing for ECC skills copied into a skills folder: the skills the profile routes or excludes are listed by name only, and stay installed and invocable. It writes `"name-only"` entries under `skillOverrides` in the project's `.claude/settings.local.json`. The profile store remains the only authority; the command compiles the stored selection from current sources and keeps no list of its own.

Applying changes nothing in these cases:

- The store holds no Claude profile, needs recovery, or no longer matches the canonical sources. `--dry-run` still reports a stale store, with `stale: true`.
- No ECC skill copy is found in the user or project skills folder. The message separates the two causes: skills with ECC names whose text differs (edited, or from another ECC version), and none at all. Claude Code ignores `skillOverrides` for plugin skills, so a plugin install cannot be narrowed this way.
- The settings file or `.claude` is a symlink or resolves outside the project.
- The user, project or local settings file does not parse, or holds a `skillOverrides` value that is not an object.
- The stored profile changes or is caught mid-update, or another ECC process holds the settings lock, while it runs.

`--remove` needs only the receipt and the local settings file. It is stopped by a symlink, a held lock, a damaged receipt, or a local settings file it cannot read, but not by the state of the profile, the skill copies or the other settings files.

An override applies to a name, so a key is written only when every same-named skill in those two folders is an ECC copy: folder name, frontmatter name and description all match the registry. The result counts what was left alone as `conflict` (an ECC copy and another skill share the name), `descriptionDiffers` (skills of that name exist, but none is an ECC copy: edited, from another version, in a renamed folder, or unreadable) and `absent`. Skills outside ECC are never written. Skills folders above or below the project folder are not checked.

Claude Code merges `skillOverrides` from the user, project and local settings key by key, and the local file wins. A skill that the user or project `settings.json` already sets is therefore left to that setting and reported under `kept`; otherwise a skill turned off there would be listed again. This is checked when the command runs, and again under the settings lock, together with the installed skill copies. After setting an ECC skill there, apply again, because until then the earlier `name-only` key still wins.

A receipt in the profile store, one per project settings file, records the keys ECC wrote. Applying again adds and removes only the difference. A key that was already in the local file, or whose value the user changed, belongs to the user from then on and is reported under `kept`. `--remove` takes back the keys that still hold ECC's value. If apply created the settings file, removal leaves an empty file rather than unlinking a live pathname that another writer may replace. Remove restores content, not the original formatting: an empty `skillOverrides` that was there before stays. An empty `.claude` folder goes too if apply created it and the settings file is already absent. The receipt is written before the settings and narrowed after them, so an interrupted run is completed by running the command again. Until an interrupted or failed run is repeated, and whenever the file is rewritten by hand, a key named on the receipt is treated as ECC's if its value is `name-only`.

The receipt belongs to one settings path and one profile store. Run `--remove` before moving or renaming a project; afterwards, or with another `--state-root`, the command cannot tell whose the remaining keys are. It then changes nothing, returns `no-receipt` and lists the name-only keys under `kept`, to be deleted by hand.

Measured with Claude Code 2.1.321 on Windows 11, Haiku, one run each, with all 329 ECC skills in a project skills folder and `lean@1`:

| | No overrides | 326 skills name-only |
| --- | --- | --- |
| Skill listing | 29,987 characters | 15,742 characters |
| Cache-creation tokens at session start | 20,888 | 16,187 |
| ECC skills listed with a description | 50, chosen by Claude Code | 3, the profile's selection |

These are descriptive single runs, not a benchmark. The trade-off is in the last row: without the projection Claude Code described the first skills in alphabetical order that fit its listing budget, and none of Lean's three selected skills was among those 50. With it, the profile decides, and every other ECC skill is a bare name that the model must recognize or the user must name. Task quality under that trade-off has not been measured.

Uninstalling ECC does not take the keys back. Run `--remove` in each project first, while the profile store still exists.

Claude Code reads the change when a new session starts. `node scripts/dev/check-claude-listing-projection.js --run` checks the effect against an installed, signed-in Claude Code, including that a name-only skill still loads when invoked; it starts three short sessions and is not part of the test suite or the package. With `--user-skill` it briefly places one skill in the real user skills folder. On Windows 11, one run each:

| Skill copies in | Claude Code | Result |
| --- | --- | --- |
| Project skills folder | 2.1.321, 2.1.355, 2.1.357 | pass |
| User skills folder | 2.1.321, 2.1.357 | pass |

Other versions and platforms have not been checked live.

## Isolated native Codex generations

`prepare-native` registers the managed carrier in a fresh ECC-owned home, verifies exact discovery through the allowlisted Codex 0.154.0 or 0.155.1 binary, and only then selects that native generation. It writes a bounded `AGENTS.md` bootstrap bound to the installed CLI source, managed roots, carrier, executable and receipt. It copies no credentials or user configuration and never rewrites the user's provider home. `native-status` checks the recorded generation, executable fingerprint, bootstrap source identity and managed-store binding. A launch pins that verified binary instead of resolving a different executable from PATH. Explicit preparation can refresh a changed executable or installed-source binding while preserving the prior generation and receipts.

`profile start` is an explicit terminal-only boundary. It revalidates the store and native generation, then launches the pinned Codex binary with inherited terminal capabilities and the isolated home. The bootstrap tells the active agent to resolve context at material task boundaries through bounded structured stdin. It remains prompt-advisory, grants no tools or permissions, and persists no task prose or selected skill bodies. Authentication must be completed separately inside the isolated home; the start path does not inherit or copy provider credentials.

## Isolated native Claude generations

A managed store with `--target claude` uses the same `prepare-native`, `native-status`, `native-rollback`, `native-recover`, `run` and `start` commands. Claude Code loads the carrier for each session with `--plugin-dir`; nothing is installed, no marketplace is registered and no settings are written. The generation holds a private `home/.claude` used as `CLAUDE_CONFIG_DIR`, an empty project and a verified copy of the carrier in `plugin/`. Every Claude call sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and `CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL`, so the isolated home gains no other plugins.

Preparation admits Claude Code 2.1.292 and later 2.1 patches; the receipt records the exact version, and a changed binary needs a new preparation. It requires a clean `claude plugin validate --json` report, exactly one session plugin (`ecc-context-carrier@inline`, enabled, at the generation's `plugin/` path) from `claude --plugin-dir … plugin list --json`, and a `claude --plugin-dir … plugin details` inventory whose skills equal the carrier selection with zero agents, hooks, MCP servers and LSP servers. `details` has no JSON form; an unparseable or changed report fails closed, which is why the admitted range is bounded to the 2.1 series. The copied files must match the carrier digests after the provider calls.

The receipt records the host's always-on projection as `nativeObservation` (`surface: plugin-always-on-listing`, `method: claude-plugin-details@<version>`, `approximate: true`). It is Claude Code's own estimate of the listing cost of this one plugin, not whole-context usage. `native-status` checks file integrity of the plugin copy, `CLAUDE.md`, user settings, skills, agents and commands in the isolated home; provider runtime state such as `.claude.json` and plugin bookkeeping is outside those controls, and plugin registration is verified again at each preparation.

Switching the managed profile makes the old native generation stale until `prepare-native` succeeds. To undo a switch, first `rollback` the managed store, then use `native-rollback` with both roots. `native-recover` handles a retained interruption journal without deleting provider data. Existing sessions retain their original context. These commands support isolated Codex and Claude generations, not migration of an existing global installation or native activation for other providers.

Discovery evidence comes from the generation's empty project. Task launch inherits the caller's task working directory, whose repository instructions and native configuration may add context or affect policy. Native readiness attests the isolated home's recorded inventory and integrity, not the complete context or permissions of every possible task directory.

## Outcome-evaluation pilot

`docker/context-profiles/ai-eval.js` is a development-only evaluator; it lives outside the published package. It preregisters a fixed corpus before any provider call, binding the corpus, profile plans, registry, implementation, Node runtime, dependency versions, model and executable digests. It supports isolated Claude skill installs for five arms, including a pinned legacy skill-library comparator, and isolated Codex Lean/Full installs without that legacy arm. A hidden grader enters each workspace only after the agent exits and runs read-only where Node supports its permission model.

Real execution requires an explicit flag and provider authentication. Codex uses a dedicated subscription login home (`--auth-home`) or `CODEX_API_KEY`; Claude uses its configured token or Keychain login. A Codex subscription login is leased into each isolated call home, refreshed tokens are returned to the login home, and the leased copy is always removed. The evaluator never reads or copies the user's own Codex home. Results contain allowlisted metrics and hidden-check verdicts, not prompts, transcripts, paths or credentials. See `context-profile-ai-evaluation.md` for the setup, measurement contract and statistical limits.

## Community integration

Jeffrey Montoya's [#2788](https://github.com/affaan-m/ECC/pull/2788) informed whole-tree staging, ownership receipts and reversible generations. LovePlayCode's [#2844](https://github.com/affaan-m/ECC/pull/2844) informed deterministic grouping and explicit exclusion. Jeffrey's [#2945](https://github.com/affaan-m/ECC/pull/2945) informed bounded ID/description ranking, deterministic ties and the suggest-only prompt hook. Canonical source digests replace independent routing-cache authority. [#2740](https://github.com/affaan-m/ECC/pull/2740) remains aligned with native context meters and truthful measurement labels.

These are attributed adaptations of concepts; contributor commits have not been silently relabeled as our implementation. Source PR disposition remains separate.

## Remaining release gates

The store recovers actual process exits at five durable boundaries: prepared journal, file publication, generation publication, receipt publication and state publication. An interruption before the initial ownership marker is published, or a corrupted partial kernel write, is preserved for inspection. These cases do not receive an automatic recovery claim.

Small authenticated Claude pilots now provide task and token observations, but they are descriptive and the evaluation gate remains `review-required`. Adequately powered task-quality canaries and whole-context measurements need additional evidence. The opt-in interactive bootstrap has local source, discovery and terminal-start evidence, but authenticated task behavior and native skill invocation remain unobserved. Isolated Codex registration, switching, refresh and rollback have local native evidence; changing a live user installation still requires its own ownership and recovery contract. Fresh-install default changes, existing-user migration, other-provider activation, hook plans, ECC Tools compatibility, hosted rollout and package publication remain outside this local preview.

The Claude listing projection changes one project's local settings and no user-level file. Its receipt, reconcile and remove rules are proposed as the ownership and recovery contract for that one file; they do not cover a wider live installation. It relies on Claude Code honoring `skillOverrides` for skills-folder skills, which is host behavior ECC cannot enforce, so the live check must be repeated when that behavior changes. Plugin installs, user-level settings and skills outside ECC are outside its contract.

The optional routing index binds its advisory metadata, including its trigger snapshot, to the current managed receipt. Trigger content is not part of the carrier generation itself, so rebuilding can use newly curated triggers without changing that generation. No skill body or permission is admitted by the index; the resolver re-verifies canonical sources. Suggestions also require an exact name or the fallback's absolute evidence floor, plus the routing policy's name/trigger anchor, so weak ranking matches remain silent.

### Static carrier dependency gate

`npm run carrier-closure:check` parses planned JavaScript files with the pinned TypeScript development parser and checks literal module references against each carrier's planned files. It executes no carrier code. Invalid source syntax fails closed; dynamic module expressions and package imports are reported separately. Literal CommonJS and ESM resolution use their distinct path rules, including ESM file URL queries and fragments. Arbitrary loader aliases and shadowed bindings are outside this static check. A successful receipt is a static closure result, while provider-native loading and execution require their own runtime evidence.
