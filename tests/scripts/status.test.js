'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { parseArgs } = require('../../scripts/status');

const ECC = path.resolve(__dirname, '../../scripts/ecc.js');

test('status checks each option value before consuming the next argument', () => {
  for (const flag of ['--db', '--write', '--limit']) {
    for (const args of [[flag], [flag, ''], [flag, '--json'], [flag, '-h'], [flag, '--help', flag, '2']]) {
      assert.throws(() => parseArgs(['node', 'status.js', ...args]), { message: `Missing value for ${flag}` });
    }
  }
});

test('status still accepts explicit paths and a limit alongside output options', () => {
  const parsed = parseArgs(['node', 'status.js', '--db', './--json', '--limit', '2', '--json', '--write', '-report.json']);
  assert.equal(parsed.dbPath, './--json');
  assert.equal(parsed.limit, '2');
  assert.equal(parsed.json, true);
  assert.equal(parsed.writePath, '-report.json');
});

test('ecc status rejects missing values without opening a database or writing a snapshot', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-status-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  for (const args of [['--db', '--json'], ['--write', '-h', '--json'], ['--limit', '--markdown']]) {
    const result = spawnSync(process.execPath, [ECC, 'status', ...args], {
      cwd: home,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        OPENCODE_CONFIG_DIR: path.join(home, '.config/opencode'),
        CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`Missing value for ${args[0]}`));
    assert.deepEqual(fs.readdirSync(home), []);
  }
});
