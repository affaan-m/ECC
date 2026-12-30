/**
 * Behavioral tests for ecc_dashboard.py helper functions.
 */

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.join(__dirname, '..', '..');
const runtimeHelpersPath = path.join(repoRoot, 'scripts', 'lib', 'ecc_dashboard_runtime.py');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function runPython(source) {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  let lastError = null;

  for (const command of candidates) {
    const result = spawnSync(command, ['-c', source], {
      cwd: repoRoot,
      encoding: 'utf8',
    });

    if (result.error && result.error.code === 'ENOENT') {
      lastError = result.error;
      continue;
    }

    if (result.status !== 0) {
      throw new Error((result.stderr || result.stdout || '').trim() || `${command} exited ${result.status}`);
    }

    return result.stdout.trim();
  }

  throw lastError || new Error('No Python interpreter available');
}

// Exercise the real loaders and refresh callbacks without a display or Tk installation.
function checkCatalog(source) {
  runPython(`
import sys, tempfile, types
from pathlib import Path
from unittest.mock import Mock
sys.modules["tkinter"] = types.SimpleNamespace(
    Tk=object, ttk=Mock(), scrolledtext=Mock(), messagebox=Mock(), END="end"
)
import ecc_dashboard as dashboard
tmp = tempfile.TemporaryDirectory()
root = Path(tmp.name)
def write(name, text):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
${source}
`);
}

function runTests() {
  console.log('\n=== Testing ecc_dashboard.py ===\n');

  let passed = 0;
  let failed = 0;

  if (test('skill search sees the manifest description rather than the YAML fence', () => {
    checkCatalog(String.raw`
write("skills/demo/SKILL.md", '\ufeff---\nname: demo\ndescription: "Find: #42"\n---\n# Other')
write("skills/plain/SKILL.md", "# Plain heading\nBody")
rows = {row["name"]: row["description"] for row in dashboard.load_skills(root)}
assert rows == {"demo": "Find: #42", "plain": "Plain heading"}, rows
`);
  })) passed++; else failed++;

  if (test('commands prefer usage metadata over command titles', () => {
    checkCatalog(String.raw`
write("commands/demo.md", "---\ndescription: 'Build a user''s plan'\n---\n# Demo")
write("commands/other.md", "\n# Other title\n")
rows = {row["name"]: row["description"] for row in dashboard.load_commands(root)}
assert rows == {"demo": "Build a user's plan", "other": "Other title"}, rows
`);
  })) passed++; else failed++;

  if (test('nested metadata and malformed body bytes do not corrupt agent listings', () => {
    checkCatalog(String.raw`
write("agents/demo.md", "---\nname: main\ndescription: Correct\nmetadata:\n  name: alias\n  description: Nested\n---\n")
(root / "agents/bad.md").write_bytes(b"---\nname: other\ndescription: Valid\n---\n\xff")
rows = {row["name"]: row["purpose"] for row in dashboard.load_agents(root)}
assert rows == {"main": "Correct", "other": "Valid"}, rows
`);
  })) passed++; else failed++;

  if (test('multiline manifests and prose-only skills have searchable summaries', () => {
    checkCatalog(String.raw`
write("skills/plain/SKILL.md", "\nPlain intro\n# Heading")
write("skills/block/SKILL.md", "---\ndescription: >-\n  First\n  second\nname: block\n---\n# Body")
write("commands/demo.md", "---\ndescription: |\n  one\n  two\n---")
rows = {row["name"]: row["description"] for row in dashboard.load_skills(root)}
assert rows == {"block": "First second", "plain": "Plain intro"}, rows
assert dashboard.load_commands(root)[0]["description"] == "one\ntwo"
`);
  })) passed++; else failed++;

  if (test('display blocks accept YAML indicators and preserve paragraphs and extra indentation', () => {
    checkCatalog(String.raw`
from scripts.lib.ecc_dashboard_runtime import catalog_metadata
cases = [
    ("description: >- # summary\n  Alpha\n  Beta", "Alpha Beta"),
    ("description: >2-\n    Alpha\n    Beta", "  Alpha\n  Beta"),
    ("description: |-\n  first\n    indented\n  last", "first\n  indented\nlast"),
    ("description: >-\n  Alpha\n\n  Beta", "Alpha\nBeta"),
    ("description: >-\n  Alpha\n    indented\n\n  Beta", "Alpha\n  indented\n\nBeta"),
    ('description: ">"', ">"),
    ("description: Plain text # comment", "Plain text"),
    ('description: "Find #42" # comment', "Find #42"),
]
for index, (header, expected) in enumerate(cases):
    name = "commands/case%d.md" % index
    write(name, "---\n" + header + "\n---\n# Fallback")
    actual = catalog_metadata(root / name).get("description")
    assert actual == expected, (header, actual, expected)
`);
  })) passed++; else failed++;

  if (test('empty catalogs and non-file entries do not invent installed components', () => {
    checkCatalog(String.raw`
write("skills/cache/notes.md", "notes")
for folder in ("commands", "agents", "rules/common"):
    (root / folder / "ghost.md").mkdir(parents=True)
for load in (dashboard.load_skills, dashboard.load_agents, dashboard.load_commands, dashboard.load_rules):
    assert load(root) == [], load(root)
    assert load(root / "missing")
`);
  })) passed++; else failed++;

  if (test('refresh reconciles choices and counts against the newly selected project', () => {
    checkCatalog(String.raw`
write("agents/a.md", "# Alpha")
write("skills/python-demo/SKILL.md", "# Python")
write("rules/common/test.md", "")
write("rules/go/test.md", "")
view = dashboard.ECCDashboard.__new__(dashboard.ECCDashboard)
for field in ("path_entry notebook agent_details skill_details agent_count_label skill_count_label "
              "status_label skill_category rules_language agent_search skill_search populate_commands "
              "populate_skills populate_agents populate_rules").split():
    setattr(view, field, Mock())
view.path_entry.get.return_value = str(root)
view.agent_search.get.return_value = "missing"
view.skill_search.get.return_value = "python"
view.rules_language.get.return_value = "Go"
view.skill_category.get.side_effect = ["Old", "All"]
view.refresh_data()
view.skill_category.configure.assert_called_once_with(values=["All", "Python"])
view.skill_category.set.assert_called_once_with("All")
view.rules_language.set.assert_not_called()
assert [r["language"] for r in view.populate_rules.call_args[0][0]] == ["Go"]
view.agent_count_label.config.assert_called_with(text="0")
view.skill_count_label.config.assert_called_with(text="1")
for details in (view.agent_details, view.skill_details):
    details.delete.assert_called_once_with("1.0", "end")
`);
  })) passed++; else failed++;

  if (test('build_terminal_launch keeps Linux path separate from shell command text', () => {
    const output = runPython(`
import importlib.util, json
spec = importlib.util.spec_from_file_location("ecc_dashboard_runtime", r"""${runtimeHelpersPath}""")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
argv, kwargs = module.build_terminal_launch('/tmp/proj; rm -rf ~', os_name='posix', system_name='Linux')
print(json.dumps({'argv': argv, 'kwargs': kwargs}))
`);
    const parsed = JSON.parse(output);
    assert.deepStrictEqual(
      parsed.argv,
      ['x-terminal-emulator', '-e', 'bash', '-lc', 'cd -- "$1"; exec bash', 'bash', '/tmp/proj; rm -rf ~']
    );
    assert.deepStrictEqual(parsed.kwargs, {});
  })) passed++; else failed++;

  if (test('build_terminal_launch uses cwd + CREATE_NEW_CONSOLE style launch on Windows', () => {
    const output = runPython(`
import importlib.util, json
spec = importlib.util.spec_from_file_location("ecc_dashboard_runtime", r"""${runtimeHelpersPath}""")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
argv, kwargs = module.build_terminal_launch(r'C:\\\\Users\\\\user\\\\proj & del C:\\\\*', os_name='nt', system_name='Windows')
print(json.dumps({'argv': argv, 'kwargs': kwargs}))
`);
    const parsed = JSON.parse(output);
    assert.deepStrictEqual(parsed.argv, ['cmd.exe']);
    assert.ok(parsed.kwargs.cwd.includes('proj & del'), 'path should remain a literal cwd value');
    assert.ok(parsed.kwargs.cwd.includes('C:'), 'windows drive prefix should be preserved');
    assert.ok(Object.prototype.hasOwnProperty.call(parsed.kwargs, 'creationflags'));
  })) passed++; else failed++;

  if (test('launch_terminal rejects missing or non-directory paths', () => {
    const output = runPython(`
import importlib.util, json
spec = importlib.util.spec_from_file_location("ecc_dashboard_runtime", r"""${runtimeHelpersPath}""")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
try:
    module.launch_terminal('/definitely/not/a/real/ecc/path')
except ValueError as exc:
    print(json.dumps({'error': str(exc)}))
`);
    const parsed = JSON.parse(output);
    assert.ok(parsed.error.includes('Path is not a valid directory'));
  })) passed++; else failed++;

  if (test('maximize_window falls back to Linux zoom attribute when zoomed state is unsupported', () => {
    const output = runPython(`
import importlib.util, json
spec = importlib.util.spec_from_file_location("ecc_dashboard_runtime", r"""${runtimeHelpersPath}""")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class FakeWindow:
    def __init__(self):
        self.calls = []

    def state(self, value):
        self.calls.append(['state', value])
        raise RuntimeError('bad argument "zoomed"')

    def attributes(self, name, value):
        self.calls.append(['attributes', name, value])

original = module.platform.system
module.platform.system = lambda: 'Linux'
try:
    window = FakeWindow()
    module.maximize_window(window)
finally:
    module.platform.system = original

print(json.dumps(window.calls))
`);
    const parsed = JSON.parse(output);
    assert.deepStrictEqual(parsed, [
      ['state', 'zoomed'],
      ['attributes', '-zoomed', true],
    ]);
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
