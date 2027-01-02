# Phase 0 contribution rules

Run `npm run phase0:check` from the repository root after installing development
dependencies. Run `npm run test:phase0` for the fixture suite. Both validation
workflows check out full history so Git can read the pinned starting tree.

## Skill placement

[Core 25](../../manifests/core-25-skills.json) uses `skill:<directory>` IDs
from the [context registry](context-profiles.md). Every top-level
`skills/<directory>/SKILL.md` belongs to exactly one tier.

- **Core** retains the three required `lean@1` discovery skills and 22 reusable
  engineering steps. Each entry describes what the step contributes.
- **Registry** identifies specialized or composite workflows for on-demand
  delivery. Add new skills here unless a reviewed change trades one core
  primitive for another. Keep each list sorted by ID.
- **Deprecation review** pairs a compatibility name with an active replacement.
  The two initial entries already direct authors to their successors.

These are placement decisions. Phase 0 leaves installation, packaging,
discovery defaults and existing skill files in place.

## What the guard checks

The [freeze manifest](../../manifests/adapter-freeze.json) names 22 harness
directories and three compatibility directories. The harness set includes
`.vscode` for Copilot. Repository automation in `.github` and review records in
`.pr` remain independent.

A path is new if it is absent from the pinned Git tree. The guard considers
committed, staged and non-ignored untracked paths, including rename destinations.
Local OpenCode builds write ignored outputs under `.opencode/agents/` and
`.opencode/dist/`. Force-adding an ignored file still subjects it to the guard.
Editing a file that existed at the boundary does not require an exception.
Changing the baseline to include a contribution is not an approval mechanism.

### JavaScript

Prefer typed source for new scripts. A hand-written `.js` under `scripts/` must
start with `// @ts-check` after an optional shebang and pass strict TypeScript
checking with no suppressions. Use JSDoc for parameter and return types. The
guard checks new entry points without running them.

### Rules and commands

For each new Markdown file under `rules/` or `commands/`, add an exact path
and a typed specification to `typedEntries`. For example, a rule entry can use
the following shape.

```json
{
  "path": "rules/common/size.md",
  "schema": "schemas/rules/size.schema.json",
  "spec": { "maxLines": 400 }
}
```

Supply a synchronous local JSON Schema under `schemas/rules/` or `schemas/commands/`,
matching the document's directory. The schema must describe an object with
at least one required property of an explicit type. For this example, require
`maxLines` as an integer. The guard validates the spec against the schema.
It does not compile policy or infer semantics from Markdown frontmatter.

### Generated output

A new file under a frozen directory or a generated JavaScript file under
`scripts/` needs a reviewed `generatedFiles` entry. Set `path` to its exact
repository-relative path, `generator` to the source file under `scripts/` or
`ecc2/`, and `sha256` to the lowercase SHA-256 of the output bytes. Run
`shasum -a 256 <output>` to obtain the digest. Regeneration requires updating
the digest in the same change. Remove the entry when retiring the output.

Reviewers should reproduce the output from the named generator. CI verifies
the source path and the approved bytes without executing the generator. A
marker comment or a sibling file grants no approval.
