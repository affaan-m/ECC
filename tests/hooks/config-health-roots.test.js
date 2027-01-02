'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const {
  SCRIPT,
  PYTHON,
  makeFixture,
  run,
  writeSettings,
  HOOKS_JSON,
  ONE_HOOK,
} = require('./config-health-helpers');

const PLUGIN_ENV = { CLAUDE_PLUGIN_ROOT: '', CONFIG_HEALTH_PLUGIN_ROOT: '' };

test('a relative hook satisfied by the project itself is not disclosed as other_root', () => {
  const fx = makeFixture();
  fs.mkdirSync(path.join(fx.proj, '.claude', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(fx.proj, '.claude', 'scripts', 'project-local.py'), '', 'utf8');
  for (const rel of ['.claude/scripts/project-local.py', './.claude/scripts/project-local.py']) {
    fs.writeFileSync(path.join(fx.proj, '.claude', 'settings.json'), HOOKS_JSON(rel), 'utf8');
    const r = run('--check', fx, '', PLUGIN_ENV);
    assert.strictEqual(r.status, 0, `expected exit 0, got ${r.status}`);
    assert.ok(r.stdout.includes('[ok] normal'),
      `a healthy project-local hook must report normal, got: ${r.stdout.trim()}`);
    assert.ok(!r.stdout.includes('satisfied by the user home or plugin root'),
      `a project-local hook (${rel}) must not be counted as other_root, got: ${r.stdout.trim()}`);
  }
});

test('a relative hook satisfied by a plugin root nested inside the project is still disclosed', () => {
  const fx = makeFixture();
  const nestedPlugin = path.join(fx.proj, 'plugins', 'ecc');
  fs.mkdirSync(path.join(nestedPlugin, 'scripts', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(nestedPlugin, 'scripts', 'hooks', 'nested-plugin.py'), '', 'utf8');
  writeSettings(fx.home, ONE_HOOK('python3 scripts/hooks/nested-plugin.py'));
  const r = run('--check', fx, '', {
    CLAUDE_PLUGIN_ROOT: nestedPlugin,
    CONFIG_HEALTH_PLUGIN_ROOT: '',
  });
  assert.strictEqual(r.status, 0, `expected exit 0, got ${r.status}`);
  assert.ok(r.stdout.includes('satisfied by the user home or plugin root'),
    `a hook resolved only via a nested plugin root must still be disclosed, got: ${r.stdout.trim()}`);
});

test('deduplication preserves which root supplied a relative hook', () => {
  const fx = makeFixture();
  const nestedPlugin = path.join(fx.proj, 'plugins', 'ecc');
  fs.mkdirSync(path.join(nestedPlugin, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(nestedPlugin, 'scripts', 'x.py'), '', 'utf8');
  for (const commands of [
    ['python3 plugins/ecc/scripts/x.py', 'python3 scripts/x.py'],
    ['python3 scripts/x.py', 'python3 plugins/ecc/scripts/x.py'],
  ]) {
    writeSettings(fx.home, JSON.stringify({
      hooks: { PreToolUse: commands.map(command => ({ command })) },
    }));
    const r = run('--check', fx, '', {
      CLAUDE_PLUGIN_ROOT: nestedPlugin,
      CONFIG_HEALTH_PLUGIN_ROOT: '',
    });
    assert.strictEqual(r.status, 0, `expected exit 0, got ${r.status}`);
    assert.ok(r.stdout.includes('satisfied by the user home or plugin root'),
      `both hook orders must disclose the nested plugin root, got: ${r.stdout.trim()}`);
  }
});

test('a non-project candidate that normalizes to the project path is still disclosed', () => {
  const fx = makeFixture();
  fs.mkdirSync(path.join(fx.root, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(fx.root, 'shared', 'x.py'), '', 'utf8');
  fs.mkdirSync(path.join(fx.home, 'a'), { recursive: true });
  if (process.platform !== 'win32') {
    writeSettings(fx.home, ONE_HOOK('python3 a/../../shared/x.py'));
    const r = run('--check', fx, '', PLUGIN_ENV);
    assert.strictEqual(r.status, 0, `expected exit 0, got ${r.status}`);
    assert.ok(r.stdout.includes('satisfied by the user home or plugin root'),
      `a hook satisfied only through home/a must be disclosed, got: ${r.stdout.trim()}`);
  }

  const source = String.raw`
import importlib.util
import json
import os
import sys
sys.path.insert(0, os.path.dirname(sys.argv[1]))
spec = importlib.util.spec_from_file_location('config_health_other_root', sys.argv[1])
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)
import config_health_paths
project, home = sys.argv[2:4]
proj_prefix = config_health_paths._normalize(project)
home_prefix = config_health_paths._normalize(home)
real_exists = os.path.exists

def posix_like_exists(candidate):
    if candidate.startswith(proj_prefix + os.sep):
        return False
    if candidate.startswith(home_prefix + os.sep):
        return True
    return real_exists(candidate)

config_health_paths.os.path.exists = posix_like_exists
try:
    settings = {'hooks': {'PreToolUse': [{'command': 'python3 a/../../shared/x.py'}]}}
    findings, stats = monitor.audit_hook_wiring(settings, project, home, {})
finally:
    config_health_paths.os.path.exists = real_exists
print(json.dumps({'findings': findings, 'other_root': stats.get('other_root', 0)}))
`;
  const result = spawnSync(PYTHON, ['-c', source, SCRIPT, fx.proj, fx.home], {
    encoding: 'utf8',
    env: { ...process.env, ...PLUGIN_ENV, CLAUDE_CONFIG_DIR: '' },
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout), { findings: [], other_root: 1 });
});
