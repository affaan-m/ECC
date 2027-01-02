/-
  Deterministic Rule Compilation.

  Canonical rule specs are ordered by descending priority, then identifier,
  domain, and effect. Compilation maps a canonical spec to a `PolicyInvariant`
  IR. Identical canonical specs therefore produce identical IR.
-/

import ECC2.Basic

namespace ECC2

inductive Effect where
  | deny
  | approve
  | allow
  deriving DecidableEq, Repr, BEq, Ord

structure RuleSpec where
  id : String
  domain : Domain
  effect : Effect
  priority : Nat
  deriving DecidableEq, Repr, BEq

/-- Total canonical order: higher priority first, then id, domain, effect. -/
def RuleSpec.canonicalLe (a b : RuleSpec) : Bool :=
  if a.priority ≠ b.priority then
    decide (a.priority > b.priority)
  else if a.id ≠ b.id then
    decide (a.id < b.id)
  else if a.domain ≠ b.domain then
    decide (compare a.domain b.domain = .lt)
  else
    decide (compare a.effect b.effect ≠ .gt)

def insertRule (rule : RuleSpec) : List RuleSpec → List RuleSpec
  | [] => [rule]
  | head :: tail =>
      if rule.canonicalLe head then
        rule :: head :: tail
      else
        head :: insertRule rule tail

def sortRules : List RuleSpec → List RuleSpec
  | [] => []
  | rule :: rest => insertRule rule (sortRules rest)

/-- Drop later rules that reuse an identifier already kept. -/
def dedupByIdAux (seen : List String) : List RuleSpec → List RuleSpec
  | [] => []
  | rule :: rest =>
      if seen.contains rule.id then
        dedupByIdAux seen rest
      else
        rule :: dedupByIdAux (rule.id :: seen) rest

def dedupById (rules : List RuleSpec) : List RuleSpec :=
  dedupByIdAux [] rules

/-- Canonical form of a rule list: sort, then unique by identifier. -/
def canonicalize (rules : List RuleSpec) : List RuleSpec :=
  dedupById (sortRules rules)

/-- Compiled policy IR consumed by ECC 2.0 enforcement. -/
structure PolicyInvariant where
  rules : List RuleSpec
  denyByDefaultHardHold : Bool
  deriving DecidableEq, Repr, BEq

/--
Compile a rule spec to IR. Compilation always canonicalizes first and
always enables hard-hold deny-by-default.
-/
def compile (rules : List RuleSpec) : PolicyInvariant :=
  { rules := canonicalize rules
    denyByDefaultHardHold := true }

theorem compile_eq_canonical (rules : List RuleSpec) :
    compile rules =
      { rules := canonicalize rules, denyByDefaultHardHold := true } :=
  rfl

/-- Compilation is a pure function: identical inputs yield identical IR. -/
theorem compile_deterministic
    (a b : List RuleSpec) (h : a = b) :
    compile a = compile b :=
  congrArg compile h

theorem canonicalize_deterministic
    (a b : List RuleSpec) (h : a = b) :
    canonicalize a = canonicalize b :=
  congrArg canonicalize h

/--
Identical canonical rule specs always compile to identical `PolicyInvariant` IR.
-/
theorem identical_canonical_specs_compile_identically
    (a b : List RuleSpec)
    (h : canonicalize a = canonicalize b) :
    compile a = compile b := by
  simp [compile, h]

theorem compile_enables_hard_hold_deny_by_default (rules : List RuleSpec) :
    (compile rules).denyByDefaultHardHold = true :=
  rfl

/-- Concrete witness: two permutations of the same rules compile identically. -/
def sampleAllowRead : RuleSpec :=
  { id := "allow-read", domain := .read, effect := .allow, priority := 10 }

def sampleDenySecrets : RuleSpec :=
  { id := "deny-secrets", domain := .secrets, effect := .deny, priority := 100 }

def sampleApproveBilling : RuleSpec :=
  { id := "approve-billing", domain := .billing, effect := .approve, priority := 50 }

theorem compile_permutation_example :
    compile [sampleAllowRead, sampleDenySecrets, sampleApproveBilling] =
      compile [sampleApproveBilling, sampleAllowRead, sampleDenySecrets] := by
  decide

theorem compile_duplicate_id_example :
    compile [sampleDenySecrets, sampleDenySecrets] =
      compile [sampleDenySecrets] := by
  decide

end ECC2
