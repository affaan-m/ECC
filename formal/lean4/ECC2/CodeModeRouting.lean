/-
  Code-Mode Tool Routing Safety.

  `execute` looks up a named tool and invokes it only when the runtime's
  granted capability set holds the tool's required domain. A successful
  invocation is therefore impossible for a capability outside that set.
-/

import ECC2.PermissionLattice

namespace ECC2

structure Tool where
  name : String
  required : Domain
  deriving DecidableEq, Repr, BEq

structure CodeModeRuntime where
  granted : CapabilitySet
  catalog : List Tool

inductive ExecuteResult where
  | invoked (tool : Tool)
  | denied
  | unknown
  deriving DecidableEq, Repr

def findTool (catalog : List Tool) (name : String) : Option Tool :=
  catalog.find? (fun tool => tool.name == name)

/--
Route a code-mode tool call. Unknown names fail closed as `unknown`.
Known tools whose required capability is not granted fail closed as `denied`.
-/
def execute (rt : CodeModeRuntime) (name : String) : ExecuteResult :=
  match findTool rt.catalog name with
  | none => .unknown
  | some tool =>
      if rt.granted.allows tool.required then
        .invoked tool
      else
        .denied

theorem execute_unknown_of_missing
    (rt : CodeModeRuntime) (name : String)
    (hMissing : findTool rt.catalog name = none) :
    execute rt name = .unknown := by
  simp [execute, hMissing]

theorem execute_denied_of_ungranted
    (rt : CodeModeRuntime) (name : String) (tool : Tool)
    (hFound : findTool rt.catalog name = some tool)
    (hUngranted : rt.granted.allows tool.required = false) :
    execute rt name = .denied := by
  simp [execute, hFound, hUngranted]

/--
If `execute` reports `invoked tool`, then `tool.required` is in the granted set.
-/
theorem execute_invoked_implies_granted
    (rt : CodeModeRuntime) (name : String) (tool : Tool)
    (hInvoked : execute rt name = .invoked tool) :
    rt.granted.allows tool.required = true := by
  unfold execute at hInvoked
  cases hFind : findTool rt.catalog name with
  | none =>
      simp [hFind] at hInvoked
  | some found =>
      simp [hFind] at hInvoked
      by_cases hAllow : rt.granted.allows found.required = true
      · simp [hAllow] at hInvoked
        cases hInvoked
        exact hAllow
      · have hFalse : rt.granted.allows found.required = false := by
          cases hVal : rt.granted.allows found.required
          · rfl
          · exact (hAllow hVal).elim
        simp [hFalse] at hInvoked

/-- Code-mode `execute` cannot invoke a capability outside the granted set. -/
theorem execute_cannot_invoke_outside_grant
    (rt : CodeModeRuntime) (name : String) (tool : Tool)
    (hOutside : rt.granted.allows tool.required = false) :
    execute rt name ≠ .invoked tool := by
  intro hInvoked
  have hGranted := execute_invoked_implies_granted rt name tool hInvoked
  simp [hOutside] at hGranted

/-- Empty grants cannot invoke any tool, including hard-hold tools. -/
theorem execute_empty_grant_never_invokes
    (catalog : List Tool) (name : String) (tool : Tool) :
    execute { granted := CapabilitySet.empty, catalog := catalog } name ≠
      .invoked tool :=
  execute_cannot_invoke_outside_grant
    { granted := CapabilitySet.empty, catalog := catalog }
    name tool (empty_denies_all tool.required)

/--
A hard-hold tool stays uninvokable until its domain is explicitly granted.
-/
theorem execute_hard_hold_requires_grant
    (rt : CodeModeRuntime) (name : String) (tool : Tool)
    (_hHard : tool.required.isHardHold = true)
    (hMissing : rt.granted.holds tool.required = false) :
    execute rt name ≠ .invoked tool :=
  execute_cannot_invoke_outside_grant rt name tool hMissing

theorem execute_invokes_when_granted
    (rt : CodeModeRuntime) (name : String) (tool : Tool)
    (hFound : findTool rt.catalog name = some tool)
    (hGranted : rt.granted.allows tool.required = true) :
    execute rt name = .invoked tool := by
  simp [execute, hFound, hGranted]

end ECC2
