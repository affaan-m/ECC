"""The concat list and ffmpeg's stderr are UTF-8, whatever the locale."""

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

if any(
    importlib.util.find_spec(name) is None for name in ("numpy", "cv2", "scenedetect")
):
    raise unittest.SkipTest("Install taste-application requirements for concat tests")

ROOT = Path(__file__).resolve().parents[1]
SCRIPT_DIRS = [
    ROOT / "skills/taste-application/scripts",
    ROOT / "skills/taste-distillation/scripts",
]

# Runs in a child interpreter so the locale settings below apply from startup.
CHILD = r"""
import codecs
import json
import locale
import pathlib
import sys

# Preserve the startup filesystem encoding while changing the text default.
locale.setlocale(locale.LC_CTYPE, "C")
assert codecs.lookup(locale.getpreferredencoding(False)).name != "utf-8"

sys.path.insert(0, sys.argv[1])
from taste import assemble

captured = {}


def fake_run(cmd):
    captured["listing"] = pathlib.Path(cmd[cmd.index("-i") + 1]).read_bytes().decode("utf-8")


assemble._run = fake_run
directory = pathlib.Path(sys.argv[2])
clips = [directory / name for name in sys.argv[3:]]
assemble.concat(clips, directory / "out" / "final.mp4")
print(json.dumps(captured["listing"]))
"""

# Calls _run on a stand-in for ffmpeg that reports a UTF-8 path and fails.
FAILING_CHILD = r"""
import codecs
import locale
import sys

# Preserve the startup filesystem encoding while changing the text default.
locale.setlocale(locale.LC_CTYPE, "C")
assert codecs.lookup(locale.getpreferredencoding(False)).name != "utf-8"

sys.path.insert(0, sys.argv[1])
from taste import assemble

failing = "import sys; sys.stderr.buffer.write(b'missing \\xc3\\x81.mp4'); sys.exit(1)"
try:
    assemble._run([sys.executable, "-c", failing])
except RuntimeError as error:
    print(ascii(str(error)))
"""


class ConcatListEncodingTests(unittest.TestCase):
    def test_ffmpeg_error_with_utf8_path_raises_runtime_error(self):
        env = {k: v for k, v in os.environ.items() if k != "PYTHONIOENCODING"}
        env.update(PYTHONUTF8="0", PYTHONCOERCECLOCALE="0", LC_ALL="C.UTF-8")
        for scripts in SCRIPT_DIRS:
            with self.subTest(scripts=scripts.parent.name):
                result = subprocess.run(
                    [sys.executable, "-c", FAILING_CHILD, str(scripts)],
                    capture_output=True,
                    env=env,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(rb"missing \xc1.mp4", result.stdout)

    def test_concat_list_is_utf8_for_non_ascii_paths(self):
        names = [
            "caf\N{LATIN SMALL LETTER E WITH ACUTE}.mp4",
            "a\N{LATIN SMALL LETTER A WITH MACRON}.mp4",
        ]
        env = {k: v for k, v in os.environ.items() if k != "PYTHONIOENCODING"}
        env.update(PYTHONUTF8="0", PYTHONCOERCECLOCALE="0", LC_ALL="C.UTF-8")
        for scripts in SCRIPT_DIRS:
            with self.subTest(scripts=scripts.parent.name):
                with tempfile.TemporaryDirectory() as folder:
                    for name in names:
                        (Path(folder) / name).write_bytes(b"")
                    result = subprocess.run(
                        [sys.executable, "-c", CHILD, str(scripts), folder, *names],
                        capture_output=True,
                        env=env,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    listing = json.loads(result.stdout.decode("ascii"))
                    for name in names:
                        self.assertIn(f"/{name}'", listing)


if __name__ == "__main__":
    unittest.main()
