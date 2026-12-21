/-
  Shared ECC 2.0 capability domains and deny-by-default grant sets.

  Hard-hold domains (`billing`, `secrets`, `money`, `destructive`) stay denied
  unless a grant explicitly names them. Ordinary domains follow the same
  deny-by-default rule: absence from the grant set is denial.
-/

namespace ECC2

/-- Capability domains recognized by the ECC 2.0 policy surface. -/
inductive Domain where
  | billing
  | secrets
  | money
  | destructive
  | read
  | write
  | network
  | filesystem
  deriving DecidableEq, Repr, BEq, Ord

/-- Hard-hold domains require an explicit grant; they are never implied. -/
def Domain.isHardHold : Domain → Bool
  | .billing => true
  | .secrets => true
  | .money => true
  | .destructive => true
  | .read => false
  | .write => false
  | .network => false
  | .filesystem => false

/--
A capability set is a total Boolean predicate over domains.
`false` means deny. The empty set therefore denies every domain.
-/
structure CapabilitySet where
  holds : Domain → Bool

instance : Membership Domain CapabilitySet where
  mem s d := s.holds d = true

/-- Deny-by-default origin: no domain is granted. -/
def CapabilitySet.empty : CapabilitySet :=
  ⟨fun _ => false⟩

/-- Query whether `d` is granted. Equivalent to membership. -/
def CapabilitySet.allows (s : CapabilitySet) (d : Domain) : Bool :=
  s.holds d

/--
Grant a single domain. Existing grants are preserved, so the operation is
monotonic with respect to set inclusion.
-/
def CapabilitySet.grant (s : CapabilitySet) (d : Domain) : CapabilitySet :=
  ⟨fun x => s.holds x || decide (x = d)⟩

/-- Grant every domain in `ds`, left to right. -/
def CapabilitySet.grantMany (s : CapabilitySet) : List Domain → CapabilitySet
  | [] => s
  | d :: rest => (s.grant d).grantMany rest

/-- Lattice order: `s ≤ t` when every capability held by `s` is held by `t`. -/
def CapabilitySet.le (s t : CapabilitySet) : Prop :=
  ∀ d, s.holds d = true → t.holds d = true

instance : LE CapabilitySet := ⟨CapabilitySet.le⟩

theorem CapabilitySet.allows_eq_holds (s : CapabilitySet) (d : Domain) :
    s.allows d = s.holds d :=
  rfl

theorem CapabilitySet.mem_iff_allows (s : CapabilitySet) (d : Domain) :
    d ∈ s ↔ s.allows d = true :=
  Iff.rfl

end ECC2
