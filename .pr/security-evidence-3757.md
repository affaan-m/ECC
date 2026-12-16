# Security Evidence — PR #3757

Change under review: a project-local, skills-only `continue` install target for the Continue CLI (`cn`),
routed through ECC's canonical install lifecycle (plan, apply, doctor, repair, uninstall, receipt).

## Changed security-sensitive surface
- New adapter `scripts/lib/install-targets/continue-project.js`, built on a shared factory
  `scripts/lib/install-targets/skill-only-project.js` that Mistral Vibe now uses too.
- The target only copies selected Agent Skill directories into `<project>/.continue/skills/<name>/`
  and records them in `<project>/.continue/ecc-install-state.json`.
- Profiles, legacy language installs and non-skill modules are rejected for this target; installs
  need explicit `--skills <id,...>`.
- `scripts/lib/install/apply.js`: the bridge receipt is now checked with the same
  `assertSafeInstallOperation` guard as every file operation before it is written (see below).

## Removed from the earlier revision of this PR
The first revision shipped a standalone installer, a hook adapter (`scripts/hooks/continue-hook-adapter.js`),
shell launchers, and writes to `config.yaml`, `permissions.yaml`, `settings.json` and MCP config.
All of that is gone. This revision runs no shell, registers no hooks, starts no MCP server and
changes no Continue configuration or permissions. Agent conversion is not part of this slice, so no
tool restriction is claimed or loosened.

## Threat model (bounded)
- **Unsafe skill source paths.** `parseSkillSourcePath` rejects absolute and Windows absolute paths,
  anything outside `skills/<name>`, empty, `.` and `..` segments, and NUL bytes, before any write
  is planned.
- **Tampered receipt.** An install-state file whose operations point outside `.continue` is refused
  by uninstall and repair with status `error`; nothing is removed and the outside file stays.
- **Symlinked skill directory.** A `.continue/skills/<name>` symlink pointing outside the project is
  not written through, and the path is not claimed in the receipt.
- **Symlinked `.continue` root.** Apply refuses with `symlinked path` and writes nothing outside,
  also when an existing user-owned skill there makes the installer skip every copy.
- **User-owned files.** An existing user skill file is never overwritten or claimed; a file created
  after preflight is not overwritten; a modified managed skill is preserved on uninstall.

## Fix found while writing these tests
A fresh install through a symlinked target root threw as expected, but only after it had already
written `ecc-install-state.json` through the symlink into the outside directory, because the bridge
receipt was persisted before the per-operation checks ran. `applyInstallPlanLocked` now runs
`assertSafeInstallOperation` on the receipt path first, whether or not a bridge receipt is needed,
so it also holds when ownership guards skip every copy. This applies to every install target.

## Focused security regression output
`node tests/lib/continue-install-target.test.js`:

```
  ✓ registers a project adapter rooted at .continue
  ✓ maps only canonical skill sources into the native Continue skills directory
  ✓ rejects unsafe Continue skill source paths before planning writes
  ✓ resolves a single-skill install without claiming unsupported profiles
  ✓ guides legacy language requests to the supported Continue skill surface
  ✓ installs, diagnoses, repairs, and uninstalls a Continue skill
  ✓ never overwrites or claims a user-owned Continue skill file
  ✓ rejects a Continue skill file created after preflight without overwriting it
  ✓ preserves a modified managed Continue skill during uninstall
  ✓ refuses a tampered install receipt that points outside .continue
  ✓ does not write through a symlinked skill directory
  ✓ refuses to install through a symlinked .continue root
  ✓ refuses the receipt under a symlinked .continue root when every copy is skipped
Passed: 13
```

Also passing: `tests/lib/mistral-vibe-install-target.test.js` (9/0, after the shared-factory
refactor), `tests/lib/install-targets.test.js` (62/0), and the per-adapter ownership guard in
`tests/scripts/ownership-guard.test.js`, which now covers `continue`.

## Compatibility check
Verified against `@continuedev/cli` 1.5.47: its skill loader reads `<cwd>/.continue/skills/<dir>/SKILL.md`
and requires non-empty `name` and `description` frontmatter, which ECC skills already have.
