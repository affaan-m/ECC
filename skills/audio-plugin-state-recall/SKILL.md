---
name: audio-plugin-state-recall
description: Use when building, changing or reviewing an audio plug-in (VST3, with JUCE, DPF or another kit) to make sure its knobs and its sound come back after a project is saved, closed and reopened.
metadata:
  origin: ECC
---

# Audio Plug-in State Recall

A plug-in that builds, loads and sounds right can still forget its settings. The musician finds out weeks later, when an old project opens with every knob at its default. This skill makes reopening part of "done".

## When to Activate

- Writing a new audio effect, or adding, renaming or removing a parameter
- Changing `getStateInformation` / `setStateInformation`, or the state code of another kit
- A report like "my settings are gone" or "the project sounds different today"
- Before calling any plug-in finished

### When NOT to Use

- Pure DSP work in a program that saves nothing
- Judging whether an effect sounds good. This only checks that it sounds **the same**.

## Core Concepts

- **Reopen in a new process.** Loading the state into the instance that saved it proves little: the value may still sit in memory.
- **Move the knobs first.** A plug-in that saves nothing passes every test done at default values.
- **Compare the sound too.** A knob can show the right number while the DSP still uses the old one.
- **IDs are a promise.** Hosts find a plug-in by its class or plug-in ID and a knob by its parameter ID. Changing either orphans existing projects.

## Code Examples

### JUCE: save and restore

```cpp
void getStateInformation (juce::MemoryBlock& data) override
{
    if (auto xml = state.copyState().createXml())   // state is an AudioProcessorValueTreeState
        copyXmlToBinary (*xml, data);
}

void setStateInformation (const void* data, int size) override
{
    const auto xml = getXmlFromBinary (data, size);
    if (xml != nullptr && xml->hasTagName (state.state.getType()))
        state.replaceState (juce::ValueTree::fromXml (*xml));
}
```

JUCE's plug-in template leaves both functions empty. It compiles, loads and forgets.

### Any kit: does it come back?

Needs Python and `pip install pedalboard numpy`. Pedalboard is an outside package (GPL-3.0), used here only as a test host. Load only plug-ins you built or trust: this runs their code. Effects only, no instruments.

```python
"""Does a VST3 effect come back with the settings and the sound it was saved with?

    python reopen_check.py "build/My Effect.vst3" [meter ...]

Turns every knob except bypass and program away from where it starts. Bypass and program need separate manual checks so a bypassed signal cannot hide broken recall. A control named after the path is also excluded from every reading and must be tested manually.
Saves, renders one second of a fixed test signal, then opens the
saved settings in a NEW process and compares. Name read-only values such as meters after the path to leave them out.
Loads native code: use it on plug-ins you built or trust.
Exit 0 = came back, 1 = something was lost, 2 = the check could not run or left a knob out, which is not a pass.
"""
import json, math, pathlib, subprocess, sys, tempfile

RATE, FRAMES, BLOCK, TIMEOUT = 48000, 48000, 512, 120


def signal():
    import numpy as np
    t = np.arange(FRAMES) / RATE
    left = 0.25 * np.sin(2 * np.pi * 220 * t) + 0.1 * np.sin(2 * np.pi * 3100 * t)
    return np.stack([left, -0.5 * left]).astype("float32")


def knobs(plugin, skip):
    skip = set(skip) | {"bypass", "program"}
    return {k: p.raw_value for k, p in plugin.parameters.items() if k not in skip}


def turn(knob, start, index):
    """Give a knob a new value of its own, so that one restored into another's place shows. True if it took it."""
    low = 0.05 + 0.4 * (index * 0.618034 % 1)
    down = start > 0.75 or (start > 0.25 and index % 2 == 1)
    # A switch or a stepped knob may snap back to its start: then try further away.
    for value in (low, 0.25, 0.0, 1.0) if down else (1 - low, 0.75, 1.0, 0.0):
        before = knob.raw_value
        knob.raw_value = value
        if abs(knob.raw_value - before) > 1e-4 and abs(knob.raw_value - start) > 1e-4:
            return True
    return False


def held(start, now, kept, after):
    """True if a knob left its start and stayed put through the saving and the sound after it. NaN is never held."""
    readings = (now, kept, after)
    return all(map(math.isfinite, (start, *readings))) and all(abs(v - start) >= 1e-4 for v in readings) and max(readings) - min(readings) < 1e-4


def worker(phase, path, folder, *meters):
    import numpy as np
    from pedalboard import load_plugin
    folder, plugin = pathlib.Path(folder), load_plugin(path)
    if not plugin.is_effect:
        sys.exit("this check covers effects, not instruments")
    if phase == "save":
        first = knobs(plugin, meters)
        took = {name for index, (name, start) in enumerate(first.items()) if turn(plugin.parameters[name], start, index)}
        plugin.process(signal(), RATE, buffer_size=BLOCK, reset=True)  # many plug-ins take new values only here
        now = knobs(plugin, meters)
        (folder / "state").write_bytes(plugin.raw_state)
        kept = knobs(plugin, meters)
    else:
        plugin.raw_state = (folder / "state").read_bytes()
    np.save(folder / f"{phase}.npy", plugin.process(signal(), RATE, buffer_size=BLOCK, reset=True))
    # After the sound, both times: some plug-ins restore, and some lose a value, in the first block.
    after = knobs(plugin, meters)
    (folder / f"{phase}.json").write_text(json.dumps(after))
    if phase == "save":
        names = {**first, **now, **kept, **after}  # a knob that shows up later was never turned
        still = [k for k in names if k not in took or not held(first[k], *(seen.get(k, first[k]) for seen in (now, kept, after)))]
        (folder / "still.json").write_text(json.dumps(still))
        (folder / "now.json").write_text(json.dumps(now))


def finite(value):
    return isinstance(value, (int, float)) and math.isfinite(value)


def recall_findings(saved, opened, now, still):
    lost, incomplete = [], list(still)
    for name, value in saved.items():
        current = opened.get(name)
        if name not in opened or not finite(current):
            if name not in incomplete:
                incomplete.append(name)
            continue
        reference = value if name in still else now[name]
        if any(finite(x) and not abs(current - x) < 1e-4 for x in (value, reference)):
            lost.append(f"{name}: saved {value:.4f}, came back as {current:.4f}")
    return lost, incomplete


def main(path, meters):
    try:
        import numpy as np
    except ImportError:
        print("NOT RUN  numpy is missing: pip install numpy pedalboard")
        return 2
    with tempfile.TemporaryDirectory() as folder:
        for phase in ("save", "open"):
            try:
                done = subprocess.run([sys.executable, __file__, "--worker", phase, path, folder, *meters], capture_output=True, text=True, timeout=TIMEOUT)
            except subprocess.TimeoutExpired:
                print(f"NOT RUN  {phase} did not finish within {TIMEOUT} seconds")
                return 2
            if done.returncode:
                print(f"NOT RUN  {phase} stopped with {done.returncode}\n{done.stderr[-800:]}")
                return 2
        still, now, saved, opened = (json.loads(pathlib.Path(folder, f"{p}.json").read_text()) for p in ("still", "now", "save", "open"))
        before, after = (np.load(pathlib.Path(folder, f"{p}.npy")) for p in ("save", "open"))
    if not saved:
        print("NOT RUN  the plug-in shows no knobs")
        return 2
    lost, still = recall_findings(saved, opened, now, still)
    heard = np.isfinite(before).all() and np.abs(before).max() > 1e-6
    if before.shape != after.shape:
        lost.append(f"the sound has another shape: {before.shape}, then {after.shape}")
    elif heard and not np.allclose(before, after, atol=1e-6):
        lost.append(f"the sound differs by up to {np.abs(before - after).max():.6f}")
    if lost:
        print("\n".join(["LOST"] + lost))
        return 1
    still += [k for k in opened if k not in saved and k not in still]
    if still:
        print("NOT COVERED  did not take or keep a new value: " + ", ".join(still))
    if not heard:
        print("NOT RUN  silent or not finite with these settings, so the sound proves nothing")
    if still or not heard:
        return 2
    print(f"CAME BACK  {len(saved)} knob(s), {FRAMES} samples per channel")
    return 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["--worker"]:
        worker(*sys.argv[2:])
    elif len(sys.argv) > 1:
        sys.exit(main(sys.argv[1], sys.argv[2:]))
    else:
        print(__doc__)
        sys.exit(2)
```

Run it after every build:

```bash
python reopen_check.py "build/My Effect.vst3"
```

`CAME BACK` with exit 0 is the pass. `LOST` names the knob, or says how far the sound moved. Exit 2 is not a pass:

- `NOT COVERED` names knobs that did not take a new value, went back to their start, appeared or disappeared on the way, or moved during the saving or the sound after it. Find out why. A plug-in that only rounds the shown value while saving loses nothing, but this check cannot tell: compare that knob by hand. Only if it is a meter or another read-only value, name it after the path to leave it out: `python reopen_check.py "build/My Effect.vst3" output_level`
- `NOT RUN` with a silent plug-in does not mean that settings were lost. A gate or a mute may be right to be silent here. Change the test signal or that knob's test value until you hear something.

Each smooth knob gets its own test value, so that a mix-up between two of them shows. Any two controls that end on the same value, often switches and stepped knobs, can still be mixed up without a word from this check.

A plug-in with random modulation or noise will differ in sound without a fault. Switch that part off for the test, or compare only the knobs and say so.

### See it fail once

Comment out the body of the restore function, build, and run the check. It must say `LOST`. A check that never failed has not been tested.

## Anti-Patterns

- **Testing at defaults.** Nothing was moved, so nothing could be lost.
- **`getState` then `setState` on one instance** as the only test.
- **Reusing or renumbering parameter IDs** to tidy up. Add new ones and keep the old.
- **Restoring values without telling the DSP.** Smoothers and cached coefficients need the restored value too.
- **Failing silently on old state.** When the format changes, read the old one, and keep a saved file from each released version as a test.
- **Calling it done because a validator passed.** Validators check the format's rules. Run them as well.

## Best Practices

- Keep one saved state from every release in the repository and open them all in CI.
- Run [pluginval](https://github.com/Tracktion/pluginval) too: `pluginval --strictness-level 10 --validate "build/My Effect.vst3"`. It covers threads, block sizes and automation.
- In JUCE, return a real name from `getProgramName` if `getNumPrograms` is 1. Steinberg's validator fails an empty one.
- Finish in a real DAW: turn a knob, save, quit the DAW, reopen, look and listen. Say which DAW and version you used, or that you did not.

## Optional, External

Some kits build this in. [Blood ORNG](https://github.com/JalopyMusic/blood-orng) (MIT, for plug-ins written in Blood, made by the authors of this skill) saves, reopens in a second process and compares the knobs on every build. With JUCE, DPF or your own code, the script above does the job.

## Related Skills

- `cpp-testing`
- `cpp-coding-standards`
- `verification-loop`
