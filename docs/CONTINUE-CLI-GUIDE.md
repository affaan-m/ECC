# Continue CLI integration

ECC provides a project-local, skills-first integration for the
[Continue CLI](https://docs.continue.dev/cli/overview) (`cn`). The contract in
this guide is verified against **@continuedev/cli v1.5.47**.

## Install a skill

Run the installer from the project that `cn` will open. Keep the ECC source
checkout separate so managed files are written to the target project:

```bash
ECC_ROOT="/absolute/path/to/ECC"
"$ECC_ROOT/install.sh" --target continue --skills tdd-workflow
```

After a release containing this target is published, verify the registry
version and pin that released version:

```bash
npm view ecc-universal version
npx ecc-universal@<released-version> install --target continue --skills tdd-workflow
```

Install multiple skills with a comma-separated list:

```bash
"$ECC_ROOT/install.sh" --target continue --skills tdd-workflow,security-review
```

ECC writes each selected skill to `.continue/skills/<name>/`. `cn` discovers
this directory from the working directory and loads each `SKILL.md` that has a
non-empty `name` and `description`. The model then lists and loads skills
through its Skills tool. ECC records only its managed files in
`.continue/ecc-install-state.json`; an existing user-owned skill file is
preserved.

## Verify and maintain the install

```bash
node "$ECC_ROOT/scripts/list-installed.js" --target continue
node "$ECC_ROOT/scripts/doctor.js" --target continue
node "$ECC_ROOT/scripts/repair.js" --target continue
node "$ECC_ROOT/scripts/uninstall.js" --target continue
```

Use `--dry-run --json` with install, repair, or uninstall to inspect changes
before writing them. Repair restores missing or drifted ECC-managed skill files.
Uninstall removes unchanged managed files, but preserves modified files and the
install-state so they can be reviewed. Every write and removal is checked
against the `.continue/` root, and the lifecycle refuses symlinked paths and
install-state entries that point outside it.

## Compatibility boundary

This first integration deliberately installs Agent Skills only. It does not
configure Continue models or credentials, and it does not write
`config.yaml`, `permissions.yaml`, `settings.json`, MCP servers, prompts, or
`.continue/rules/`. It also does not translate ECC's Claude-oriented agent
Markdown into `cn --agent` files, so no tool restriction is claimed for
Continue. Those surfaces are planned as separate, independently verified
changes.

`cn` also discovers `.claude/skills/` and `~/.continue/skills/`, but ECC uses
`.continue/skills/` so every managed write and lifecycle action stays inside one
project-local ownership boundary.

Official references:

- [Continue CLI](https://docs.continue.dev/cli/overview)
- [Agent Skills specification](https://agentskills.io/specification)
