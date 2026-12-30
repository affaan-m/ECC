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

    python reopen_check.py "build/My Effect.vst3"

Turns every knob away from where it starts, renders one second of a fixed test signal, saves, then opens the
saved settings in a NEW process and compares. Loads native code: use it on plug-ins you built or trust.
Exit 0 = came back, 1 = something was lost, 2 = the check could not run, which is not a pass.
"""
import json, pathlib, subprocess, sys, tempfile

RATE, FRAMES, BLOCK, TIMEOUT = 48000, 48000, 512, 120


def signal():
    import numpy as np
    t = np.arange(FRAMES) / RATE
    left = 0.25 * np.sin(2 * np.pi * 220 * t) + 0.1 * np.sin(2 * np.pi * 3100 * t)
    return np.stack([left, -0.5 * left]).astype("float32")


def knobs(plugin):
    skip = {"bypass", "program"}
    return {k: p.raw_value for k, p in plugin.parameters.items() if k not in skip}


def worker(phase, path, folder):
    import numpy as np
    from pedalboard import load_plugin
    folder, plugin = pathlib.Path(folder), load_plugin(path)
    if not plugin.is_effect:
        sys.exit("this check covers effects, not instruments")
    if phase == "save":
        (folder / "start.json").write_text(json.dumps(knobs(plugin)))
        for name, start in knobs(plugin).items():
            plugin.parameters[name].raw_value = 0.375 if start > 0.5 else 0.625
    else:
        plugin.raw_state = (folder / "state").read_bytes()
    sound = plugin.process(signal(), RATE, buffer_size=BLOCK, reset=True)
    if phase == "save":
        (folder / "state").write_bytes(plugin.raw_state)
    np.save(folder / f"{phase}.npy", sound)
    (folder / f"{phase}.json").write_text(json.dumps(knobs(plugin)))


def main(path):
    try:
        import numpy as np
    except ImportError:
        print("NOT RUN  numpy is missing: pip install numpy pedalboard")
        return 2
    with tempfile.TemporaryDirectory() as folder:
        for phase in ("save", "open"):
            try:
                done = subprocess.run([sys.executable, __file__, phase, path, folder], capture_output=True, text=True, timeout=TIMEOUT)
            except subprocess.TimeoutExpired:
                print(f"NOT RUN  {phase} did not finish within {TIMEOUT} seconds")
                return 2
            if done.returncode:
                print(f"NOT RUN  {phase} stopped with {done.returncode}\n{done.stderr[-800:]}")
                return 2
        start, saved, opened = (json.loads(pathlib.Path(folder, f"{p}.json").read_text()) for p in ("start", "save", "open"))
        before, after = (np.load(pathlib.Path(folder, f"{p}.npy")) for p in ("save", "open"))
    if not saved:
        print("NOT RUN  the plug-in shows no knobs")
        return 2
    still = [k for k, v in saved.items() if abs(v - start[k]) < 1e-4]
    if len(still) == len(saved):
        print("NOT RUN  no knob took its new value, so coming back proves nothing")
        return 2
    if still:
        print("NOT COVERED  did not take a new value: " + ", ".join(still))
    lost = [f"{k}: saved {v:.4f}, came back as {opened.get(k, float('nan')):.4f}" for k, v in saved.items() if not abs(opened.get(k, 9) - v) < 1e-4]
    if not np.isfinite(before).all() or not np.abs(before).max() > 1e-6:
        lost.append("the plug-in was silent or not finite, so its sound proves nothing")
    elif not np.allclose(before, after, atol=1e-6):
        lost.append(f"the sound differs by up to {np.abs(before - after).max():.6f}")
    print("\n".join(["LOST"] + lost) if lost else f"CAME BACK  {len(saved)} knob(s), {FRAMES} samples per channel")
    return int(bool(lost))


if __name__ == "__main__":
    if len(sys.argv) == 4:
        worker(*sys.argv[1:])
    elif len(sys.argv) == 2:
        sys.exit(main(sys.argv[1]))
    else:
        print(__doc__)
        sys.exit(2)
```

Run it after every build:

```bash
python reopen_check.py "build/My Effect.vst3"
```

`CAME BACK` with exit 0 is the pass. `LOST` names the knob, or says how far the sound moved. `NOT RUN` with exit 2 is not a pass. `NOT COVERED` names knobs that did not take a new value: find out why, a meter may, a knob may not.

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
