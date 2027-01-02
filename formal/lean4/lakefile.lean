import Lake
open Lake DSL

package «ecc2-lean4» where
  version := v!"0.1.0"
  leanOptions := #[
    ⟨`autoImplicit, false⟩
  ]

@[default_target]
lean_lib ECC2 where
  roots := #[`ECC2]
