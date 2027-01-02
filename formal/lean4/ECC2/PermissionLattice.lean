/-
  Permission Lattice & Capability Safety.

  Invariants:
  * deny-by-default, including every hard-hold domain
  * `grant` is monotonic: previously held capabilities remain held
  * hard-hold domains stay denied until they are explicitly granted
-/

import ECC2.Basic

namespace ECC2

theorem empty_denies_all (d : Domain) :
    CapabilitySet.empty.allows d = false :=
  rfl

theorem empty_denies_hard_hold (d : Domain) (_h : d.isHardHold = true) :
    CapabilitySet.empty.allows d = false :=
  empty_denies_all d

/-- Deny-by-default: a missing grant is a denial, including hard-hold domains. -/
theorem deny_by_default
    (s : CapabilitySet) (d : Domain)
    (hMissing : s.holds d = false) :
    s.allows d = false :=
  hMissing

theorem deny_by_default_hard_hold
    (s : CapabilitySet) (d : Domain)
    (_hHard : d.isHardHold = true)
    (hMissing : s.holds d = false) :
    s.allows d = false :=
  hMissing

theorem le_refl (s : CapabilitySet) : s ≤ s :=
  fun _ hx => hx

theorem le_trans {s t u : CapabilitySet} (hst : s ≤ t) (htu : t ≤ u) : s ≤ u :=
  fun d hd => htu d (hst d hd)

/-- Granting a domain never revokes a previously held capability. -/
theorem grant_preserves
    (s : CapabilitySet) (granted d : Domain)
    (hHeld : s.allows granted = true) :
    (s.grant d).allows granted = true := by
  change (s.holds granted || decide (granted = d)) = true
  simp [CapabilitySet.allows] at hHeld
  simp [hHeld]

/-- `grant` is inflationary: the original set is below the granted set. -/
theorem grant_monotonic (s : CapabilitySet) (d : Domain) :
    s ≤ s.grant d :=
  fun x hx => grant_preserves s x d hx

/-- After `grant s d`, domain `d` is held. -/
theorem grant_adds (s : CapabilitySet) (d : Domain) :
    (s.grant d).allows d = true := by
  simp [CapabilitySet.grant, CapabilitySet.allows]

/-- Granting one domain does not grant a distinct domain that was previously denied. -/
theorem grant_does_not_imply_other
    (s : CapabilitySet) (granted other : Domain)
    (hNe : other ≠ granted)
    (hMissing : s.holds other = false) :
    (s.grant granted).allows other = false := by
  simp [CapabilitySet.grant, CapabilitySet.allows, hMissing, hNe]

/--
Hard-hold domains remain denied after granting a different domain.
This is the capability-safety form of deny-by-default.
-/
theorem grant_preserves_hard_hold_deny
    (s : CapabilitySet) (granted hard : Domain)
    (_hHard : hard.isHardHold = true)
    (hNe : hard ≠ granted)
    (hMissing : s.holds hard = false) :
    (s.grant granted).allows hard = false :=
  grant_does_not_imply_other s granted hard hNe hMissing

theorem grantMany_nil (s : CapabilitySet) :
    s.grantMany [] = s :=
  rfl

theorem grantMany_monotonic (s : CapabilitySet) :
    ∀ ds, s ≤ s.grantMany ds
  | [] => le_refl s
  | d :: rest =>
      le_trans (grant_monotonic s d) (grantMany_monotonic (s.grant d) rest)

theorem grantMany_preserves
    (s : CapabilitySet) (held : Domain) (hHeld : s.allows held = true) :
    ∀ ds, (s.grantMany ds).allows held = true
  | [] => hHeld
  | d :: rest =>
      grantMany_preserves (s.grant d) held (grant_preserves s held d hHeld) rest

/-- A hard-hold domain is allowed only when the grant set explicitly holds it. -/
theorem hard_hold_requires_explicit_grant
    (s : CapabilitySet) (d : Domain)
    (_hHard : d.isHardHold = true)
    (hAllowed : s.allows d = true) :
    s.holds d = true :=
  hAllowed

end ECC2
