---
name: 3d-scene-edit
description: Deterministic patch-editing contract for single-file Three.js scenes that stay incrementally editable across sessions. Use when generating a 3D city, terrain, waterfront, digital twin, or single-product visual as one self-contained HTML file, when an existing working scene needs parameter changes, entity updates, or rule-level surgery, or when the user wants a drag-and-drop editor layered on top of a generated scene. Do not use for multi-file build pipelines, game engine projects, or scenes that require external asset downloads at runtime.
metadata:
  origin: ECC
---

# 3D Scene Edit — Deterministic Patch Editing for Single-File Three.js Scenes

A generated Three.js scene is only useful if it survives the next request. Rewriting the whole HTML on every iteration destroys manual tuning, drifts camera/lighting presets, and breaks working code that already passed validation. This skill embeds a small edit contract into the scene itself, so every later change — from an agent or a human — is a validated patch against a stable structure, applied offline, with a rollback path.

## Purpose

- Give every generated scene three addressable layers: tunable parameters, named entities, and marked generation rules.
- Make every modification deterministic: validate first, write once, keep a backup.
- Let agents edit scenes offline (no browser needed) and let humans tune the same scene visually, on the same data.
- Keep the deliverable a single portable HTML file with no build step.

## When to Use

- Generating a new scene that will be iterated on (city, terrain, waterfront, showroom, digital twin, product shot).
- An existing scene works but needs parameter changes (density, colors, sizes, fog, bloom).
- The user points at something specific ("make that tower red", "fog denser") instead of asking for a regeneration.
- Structural change is needed in one generation rule while the rest of the scene must stay untouched.
- The user asks to tune the scene themselves in a browser.

Do not use when the scene is a one-off throwaway, when the project already has a component build pipeline, or when the user explicitly wants a full regeneration.

## Workflow

1. **Start from a template, never from zero.** The template ships with three embedded regions: a `patches` block (`window.__3D_EDITS__ = []`), the `kit` runtime, and a `CONFIG` object holding every tunable default.

2. **Register the contract while building:**
   - `CONFIG` — every tunable default in one object.
   - `MANIFEST` — an array of parameter descriptors: `path`, `label`, `kind` (number/color/bool), `min`, `max`, `step`, `effect` (`hot` applies immediately, `rebuild` regenerates geometry), `aliases` (colloquial words for fuzzy matching).
   - `SCENE.reg(id, target, { label, group })` — register every addressable object with an id that stays stable across rebuilds.
   - Anchor comments (`/*@rule-name@*/`) above each generation rule that might need surgery later.

3. **Route every change through three levels, cheapest first:**
   - Level 1 — **parameter patch**: the path exists in `MANIFEST`. Validate against `min`/`max`, then apply.
   - Level 2 — **entity patch**: the id is registered. Change transforms or materials (`visible`, position, scale, color) without touching generation code.
   - Level 3 — **anchor surgery**: the rule itself changed. Grep the anchor, edit only that rule, then force a full rebuild and re-run validation.

4. **Validate before every write, with one shared gate.** A pure validation pass walks the batch in order: unknown parameters and out-of-range values are rejected, `add` ids must be unique and safe, `remove` is only allowed for objects a previous `add` created. The same gate runs for CLI batch files and for the browser editor's save endpoint — one rule, two entry points.

5. **Parse scene data statically, never evaluate it.** Extract `MANIFEST`/`CONFIG`/patches as pure JSON or restricted literals. Any function value is stripped (data fields kept), any variable reference is rejected with a migration hint. A data block that cannot be parsed stops the operation — it never falls back to executing scene code.

6. **Back up on every write.** Each accepted write leaves a `.bak` with the previous content. `undo` takes a positive integer count, rejects zero and non-numbers (a naive negative splice erases the whole history), and clamps to the available history with an explicit note.

7. **Close the loop visually.** Serve the scene locally, open the human editor (same origin, no CORS surface), apply patches from the UI, and re-run the structural check until every item passes. The scene logs an anchor line on first render (`[3d-edit] OK buildings=… drawCalls=…`) so agents can verify rendering without screenshots.

## Output

- One self-contained HTML file: the scene plus the embedded contract, `.bak` beside it.
- A structural check that passes all items (regions present, anchors unique, `MANIFEST` non-empty with unique paths, entity ids unique, patches valid).
- Patches stored as data, replayable by the runtime on load, listed by `list`, reversible by `undo n`, resettable by `clear`.
- An optional GLB export and an on-screen measurement mode for engineering deliverables.
