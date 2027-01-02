# ECC 2.0 Lean 4 formal specification

This Lake project machine-checks three foundational ECC 2.0 invariants. Every
theorem is proved; the sources contain no `sorry`.

## Invariants

1. **Permission lattice and capability safety** (`ECC2/PermissionLattice.lean`)
   - Capability sets deny by default, including hard-hold domains: `billing`,
     `secrets`, `money`, and `destructive`.
   - `grant` is monotonic: a previously held capability stays held.
   - A hard-hold domain remains denied until that domain is explicitly granted.

2. **Deterministic rule compilation** (`ECC2/RuleCompilation.lean`)
   - Rule specs canonicalize by descending priority, then identifier, domain,
     and effect, with later duplicate identifiers dropped.
   - `compile` maps a canonical spec to a `PolicyInvariant` IR and always
     enables hard-hold deny-by-default.
   - Identical canonical specs compile to identical IR.

3. **Code-mode tool routing safety** (`ECC2/CodeModeRouting.lean`)
   - `execute` invokes a named tool only when the runtime grant set holds the
     tool's required domain.
   - Unknown names and ungranted capabilities fail closed.
   - A successful invocation is impossible for a capability outside the grant
     set, including every hard-hold domain that was not explicitly granted.

## Local build

Install [elan](https://github.com/leanprover/elan), then from this directory:

```bash
lake build
```

`lean-toolchain` pins `leanprover/lean4:v4.37.1`. The first `lake build`
downloads that toolchain through elan if it is not already installed.

## CI

Run the same check from the repository root:

```bash
curl https://elan.lean-lang.org/elan-init.sh -sSf | sh -s -- -y --default-toolchain none
export PATH="$HOME/.elan/bin:$PATH"
cd formal/lean4
lake build
```

A failing proof, a leftover `sorry`, or a compile error fails `lake build` and
should fail the CI job.

## Layout

| Path | Role |
| --- | --- |
| `lakefile.lean` | Lake package definition |
| `lean-toolchain` | Pinned Lean version |
| `ECC2.lean` | Library root |
| `ECC2/Basic.lean` | Domains, grant sets, lattice order |
| `ECC2/PermissionLattice.lean` | Capability-safety theorems |
| `ECC2/RuleCompilation.lean` | Canonicalization and compilation theorems |
| `ECC2/CodeModeRouting.lean` | `execute` routing-safety theorems |
