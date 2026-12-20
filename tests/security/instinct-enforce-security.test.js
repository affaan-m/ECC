'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Exercise both output channels of the hook runner with a private command argument.
const root = path.resolve(__dirname, '../..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-instinct-security-'));
try {
  const store = path.join(home, 'instincts', 'personal');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'no-rm.yaml'), [
    '---',
    'id: no-rm',
    'trigger: when running destructive shell commands',
    'confidence: 0.91',
    'domain: code-style',
    '---',
    'NEVER rm outside temp',
  ].join('\n'));

  const marker = 'PRIVATE_ARGUMENT_DO_NOT_ECHO';
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: `rm -rf /var/app/${marker}` } });
  for (const [mode, expected] of [['default', 2], ['warn', 0]]) {
    const result = spawnSync(process.execPath, [
      'scripts/hooks/run-with-flags.js', 'pre:edit-write:instinct-enforce',
      'scripts/hooks/instinct-enforce.js', 'standard,strict',
    ], {
      cwd: root, input, encoding: 'utf8', timeout: 15000,
      env: {
        ...process.env, CLV2_HOMUNCULUS_DIR: home, ECC_HOOK_PROFILE: 'standard',
        ECC_INSTINCT_ENFORCE: '1', ECC_INSTINCT_ENFORCE_MODE: mode,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, mode);
    assert.ok((expected === 2 ? result.stderr : result.stdout).includes('no-rm'), mode);
    assert.ok(!result.stdout.includes(marker), `${mode} leaked command data to stdout`);
    assert.ok(!result.stderr.includes(marker), `${mode} leaked command data to stderr`);
  }
  console.log('Instinct enforcement kept command arguments private in block and warn modes');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
