/**
 * Tests for the git diff previews session-activity-tracker.js records for files
 * Git tracks: they must not show what the tool-input preview redacts.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(
  __dirname,
  '..',
  '..',
  'scripts',
  'hooks',
  'session-activity-tracker.js'
);

// Values are filled in at run time so secret scanners don't flag this file.
const BEFORE = 'old-value-111';
const AFTER = 'new-value-222';

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'session-activity-tracker-git-'));
}

// Git in the fixture and in the hook runs with an empty HOME, without the
// system config and without an outer repository's GIT_* variables. The hook
// writes its rows under that HOME too, whatever data directory the outer
// environment names.
function isolatedEnv(homeDir) {
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_')) delete env[name];
  }
  delete env.XDG_CONFIG_HOME;
  const dataHome = path.join(homeDir, '.claude');
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', ECC_AGENT_DATA_HOME: dataHome, CLAUDE_CONFIG_DIR: dataHome };
}

function runGit(env, repoDir, args) {
  const result = spawnSync('git', args, { cwd: repoDir, env, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
}

function initRepo(env, repoDir) {
  runGit(env, repoDir, ['init']);
  runGit(env, repoDir, ['config', 'user.email', 'ecc@example.com']);
  runGit(env, repoDir, ['config', 'user.name', 'ECC Tests']);
}

// Commits `committed` as relPath in a new repository at repoDir, then changes
// the file on disk to `current`, as the tool call left it.
function trackFile(env, repoDir, relPath, committed, current) {
  initRepo(env, repoDir);
  const filePath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, committed, 'utf8');
  runGit(env, repoDir, ['add', relPath]);
  runGit(env, repoDir, ['commit', '-m', 'init']);
  fs.writeFileSync(filePath, current, 'utf8');
}

// Runs the hook for one tool call in repoDir and returns the row it wrote.
function runHook(env, repoDir, toolName, toolInput) {
  const result = spawnSync('node', [script], {
    cwd: repoDir,
    encoding: 'utf8',
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, tool_output: { output: 'ok' } }),
    timeout: 10000,
    env: { ...env, CLAUDE_HOOK_EVENT_NAME: 'PostToolUse', ECC_SESSION_ID: 'ecc-session-git-preview' },
  });
  assert.strictEqual(result.status, 0, result.error ? String(result.error) : result.stderr);
  const metricsFile = path.join(env.ECC_AGENT_DATA_HOME, 'metrics', 'tool-usage.jsonl');
  return JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
}

// Runs the hook for one tool call on a tracked file and returns the row it wrote.
function recordToolCall({ relPath, committed, current, toolName, toolInput }) {
  const homeDir = makeTempDir();
  const repoDir = makeTempDir();
  const env = isolatedEnv(homeDir);
  try {
    trackFile(env, repoDir, relPath, committed, current);
    return runHook(env, repoDir, toolName, toolInput);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

// A synthetic key, not a real one, with five body lines. Changing the third,
// line 4 of the file, gives a hunk of lines 3 to 5, without the BEGIN or END
// line. The markers are split so secret scanners don't flag this file.
function fiveLineKey(third, label = `${'PRIVATE'} KEY`) {
  return [
    `-----BEGIN ${label}-----`,
    'KEYBODYLINE1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    'KEYBODYLINE2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    `KEYBODYLINE3${third}`,
    'KEYBODYLINE4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    'KEYBODYLINE5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    `-----END ${label}-----`,
    '',
  ].join('\n');
}

const PGP_KEY = `PGP ${'PRIVATE'} KEY BLOCK`;

function assertLeavesOut(row, ...values) {
  const serialized = JSON.stringify(row);
  for (const value of values) {
    assert.ok(!serialized.includes(value), `${value} must not be recorded:\n${serialized}`);
  }
}

function runTests() {
  console.log('\n=== Testing session-activity-tracker.js git diff previews ===\n');

  const results = [
    test('keeps the git preview of a tracked file with nothing to redact', () => {
      const row = recordToolCall({
        relPath: 'src/app.ts',
        committed: 'const retries = 3;\n',
        current: 'const retries = 4;\n',
        toolName: 'Edit',
        toolInput: { file_path: 'src/app.ts', old_string: 'const retries = 3;', new_string: 'const retries = 4;' },
      });
      assert.strictEqual(row.file_events[0].patch_preview, '@@ -1 +1 @@\n-const retries = 3;\n+const retries = 4;');
    }),

    test('keeps the redacted tool-input preview when the changed line holds a credential', () => {
      const setting = value => `POSTGRES_PASSWORD=${value}`;
      const compose = value => `services:\n  db:\n    environment:\n      ${setting(value)}\n`;
      const row = recordToolCall({
        relPath: 'docker-compose.yml',
        committed: compose(BEFORE),
        current: compose(AFTER),
        toolName: 'Edit',
        toolInput: { file_path: 'docker-compose.yml', old_string: setting(BEFORE), new_string: setting(AFTER) },
      });
      assertLeavesOut(row, BEFORE, AFTER);
      // The existing password rule lowercases the name.
      assert.strictEqual(row.file_events[0].patch_preview, '@@\n- POSTGRES_password=<REDACTED>\n+ POSTGRES_password=<REDACTED>');
    }),

    test('leaves out a value whose credential name is on an unchanged line above it', () => {
      const config = value => `{\n  "api_key":\n    "${value}",\n  "region": "eu"\n}\n`;
      const row = recordToolCall({
        relPath: 'config.json',
        committed: config(BEFORE),
        current: config(AFTER),
        toolName: 'Edit',
        toolInput: {
          file_path: 'config.json',
          old_string: `"api_key":\n    "${BEFORE}"`,
          new_string: `"api_key":\n    "${AFTER}"`,
        },
      });
      assertLeavesOut(row, BEFORE, AFTER);
      assert.strictEqual(row.file_events[0].patch_preview, '@@\n- "api_key":     <REDACTED>\n+ "api_key":     <REDACTED>');
    }),

    test('leaves out a credential Git copies into the hunk header from a nearby line', () => {
      const settings = retries => [
        'APP_NAME=demo',
        `DB_PASSWORD=${BEFORE}`,
        '  # keep these in step with staging',
        '  # and with the deploy notes',
        '  # last reviewed in March',
        '  LOG_LEVEL=info',
        `  RETRIES=${retries}`,
        '',
      ].join('\n');
      const row = recordToolCall({
        relPath: 'config/app.env',
        committed: settings(3),
        current: settings(4),
        toolName: 'Edit',
        toolInput: { file_path: 'config/app.env', old_string: 'RETRIES=3', new_string: 'RETRIES=4' },
      });
      assertLeavesOut(row, BEFORE);
      assert.strictEqual(row.file_events[0].patch_preview, '@@\n- RETRIES=3\n+ RETRIES=4');
    }),

    test('leaves out a private key when a Write replaces a tracked key file', () => {
      // Synthetic key material, not a real key. The markers are split so secret
      // scanners don't flag this file.
      const pem = body => `-----BEGIN ${'PRIVATE'} KEY-----\n${body}\n-----END ${'PRIVATE'} KEY-----\n`;
      const content = pem('NEWKEYMATERIALBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
      const row = recordToolCall({
        relPath: 'deploy/service.pem',
        committed: pem('OLDKEYMATERIALAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
        current: content,
        toolName: 'Write',
        toolInput: { file_path: 'deploy/service.pem', content },
      });
      assertLeavesOut(row, 'OLDKEYMATERIAL', 'NEWKEYMATERIAL');
      assert.strictEqual(row.file_events[0].action, 'modify');
      assert.strictEqual(row.file_events[0].patch_preview, '<REDACTED>');
    }),

    test('leaves out a private key when a Write changes a line the diff shows without BEGIN', () => {
      const content = fiveLineKey('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
      const row = recordToolCall({
        relPath: 'deploy/service.pem',
        committed: fiveLineKey('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
        current: content,
        toolName: 'Write',
        toolInput: { file_path: 'deploy/service.pem', content },
      });
      assertLeavesOut(row, 'KEYBODY');
      assert.strictEqual(row.file_events[0].patch_preview, '<REDACTED>');
    }),

    test('omits body-only Edit input and previews for a tracked private key file', () => {
      const row = recordToolCall({
        relPath: 'deploy/service.pem',
        committed: fiveLineKey('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
        current: fiveLineKey('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'),
        toolName: 'Edit',
        toolInput: {
          file_path: 'deploy/service.pem',
          old_string: 'KEYBODYLINE3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          new_string: 'KEYBODYLINE3BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        },
      });
      assertLeavesOut(row, 'KEYBODY');
      assert.strictEqual(row.file_events[0].patch_preview, '<REDACTED>');
      assert.strictEqual(row.file_events[0].content_redacted, undefined);
      assert.deepStrictEqual(JSON.parse(row.input_params_json), {
        redacted: 'private key file',
        file_paths: ['deploy/service.pem'],
      });
    }),

    test('omits body-only Edit input and previews for a tracked PGP private key file', () => {
      const row = recordToolCall({
        relPath: 'deploy/signing.asc',
        committed: fiveLineKey('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', PGP_KEY),
        current: fiveLineKey('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', PGP_KEY),
        toolName: 'Edit',
        toolInput: {
          file_path: 'deploy/signing.asc',
          old_string: 'KEYBODYLINE3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          new_string: 'KEYBODYLINE3BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        },
      });
      assertLeavesOut(row, 'KEYBODY');
      assert.strictEqual(row.file_events[0].patch_preview, '<REDACTED>');
      assert.strictEqual(JSON.parse(row.input_params_json).redacted, 'private key file');
    }),

    test('preserves Read actions while redacting a tracked private key file', () => {
      const row = recordToolCall({
        relPath: 'deploy/service.pem',
        committed: fiveLineKey('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
        current: fiveLineKey('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'),
        toolName: 'Read',
        toolInput: { file_path: 'deploy/service.pem' },
      });
      assert.strictEqual(row.file_events[0].action, 'read');
      assert.strictEqual(row.file_events[0].patch_preview, '<REDACTED>');
    }),

    test('redacts an Edit that removes the private-key BEGIN marker', () => {
      const row = recordToolCall({
        relPath: 'deploy/service.pem',
        committed: fiveLineKey('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
        current: fiveLineKey('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB').replace('-----BEGIN PRIVATE KEY-----\n', ''),
        toolName: 'Edit',
        toolInput: {
          file_path: 'deploy/service.pem',
          old_string: '-----BEGIN PRIVATE KEY-----\n',
          new_string: '',
        },
      });
      assertLeavesOut(row, 'KEYBODY');
      assert.strictEqual(row.file_events[0].patch_preview, '<REDACTED>');
      assert.strictEqual(JSON.parse(row.input_params_json).redacted, 'private key file');
    }),

    test('redacts an Edit that removes the BEGIN line of a PGP private key', () => {
      const begin = `-----BEGIN ${PGP_KEY}-----\n`;
      const key = fiveLineKey('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', PGP_KEY);
      const row = recordToolCall({
        relPath: 'deploy/signing.asc',
        committed: key,
        current: key.replace(begin, ''),
        toolName: 'Edit',
        toolInput: { file_path: 'deploy/signing.asc', old_string: begin, new_string: '' },
      });
      assertLeavesOut(row, 'KEYBODY');
      assert.strictEqual(row.file_events[0].patch_preview, '<REDACTED>');
      assert.strictEqual(JSON.parse(row.input_params_json).redacted, 'private key file');
    }),

    test('keeps the git preview of a tracked file with Windows line endings', () => {
      // redactSecrets reads \r\n as a space, so the check on the diff has to as well.
      const row = recordToolCall({
        relPath: 'src/app.ts',
        committed: 'const retries = 3;\r\n',
        current: 'const retries = 4;\r\n',
        toolName: 'Edit',
        toolInput: { file_path: 'src/app.ts', old_string: 'const retries = 3;', new_string: 'const retries = 4;' },
      });
      assert.strictEqual(row.file_events[0].patch_preview, '@@ -1 +1 @@\n-const retries = 3;\n+const retries = 4;');
    }),

    test('leaves out a quoted credential value that continues on the next line', () => {
      const service = value => `service:\n  api_key: "${value}-a\n    ${value}-b"\n  region: eu\n`;
      const row = recordToolCall({
        relPath: 'service.yml',
        committed: service(BEFORE),
        current: service(AFTER),
        toolName: 'Edit',
        toolInput: {
          file_path: 'service.yml',
          old_string: `api_key: "${BEFORE}-a\n    ${BEFORE}-b"`,
          new_string: `api_key: "${AFTER}-a\n    ${AFTER}-b"`,
        },
      });
      assertLeavesOut(row, BEFORE, AFTER);
      assert.strictEqual(row.file_events[0].patch_preview, '@@\n- api_key: <REDACTED>\n+ api_key: <REDACTED>');
    }),

    test('keeps the tool-input preview for a tracked file too large to scan for a key', () => {
      const lines = Array.from({ length: 50000 }, (_, index) => `const line${index} = ${index};`);
      const source = retries => `${lines.join('\n')}\nconst retries = ${retries};\n`;
      assert.ok(Buffer.byteLength(source(4)) > 1024 * 1024, 'the fixture must be larger than 1 MiB');
      const row = recordToolCall({
        relPath: 'src/generated.js',
        committed: source(3),
        current: source(4),
        toolName: 'Edit',
        toolInput: { file_path: 'src/generated.js', old_string: 'const retries = 3;', new_string: 'const retries = 4;' },
      });
      assert.strictEqual(row.file_events[0].patch_preview, '<REDACTED>');
      assert.strictEqual(JSON.parse(row.input_params_json).redacted, 'content scan limit');
    }),

    test('does not wait on a tracked symlink that now points at a named pipe', () => {
      if (process.platform === 'win32') {
        return; // Named pipes need a POSIX file system.
      }
      const homeDir = makeTempDir();
      const repoDir = makeTempDir();
      const env = isolatedEnv(homeDir);
      try {
        initRepo(env, repoDir);
        fs.writeFileSync(path.join(repoDir, 'settings.yml'), 'retries: 3\n', 'utf8');
        fs.symlinkSync('settings.yml', path.join(repoDir, 'current.yml'));
        runGit(env, repoDir, ['add', '.']);
        runGit(env, repoDir, ['commit', '-m', 'init']);
        // Git diffs a symlink as the path it holds. A plain read of this one
        // would wait for a writer to open the pipe.
        assert.strictEqual(spawnSync('mkfifo', [path.join(repoDir, 'settings.pipe')]).status, 0);
        fs.unlinkSync(path.join(repoDir, 'current.yml'));
        fs.symlinkSync('settings.pipe', path.join(repoDir, 'current.yml'));
        const row = runHook(env, repoDir, 'Edit', {
          file_path: 'current.yml',
          old_string: 'retries: 3',
          new_string: 'retries: 4',
        });
        assert.strictEqual(row.file_events[0].patch_preview, '@@ -1 +1 @@\n-settings.yml\n+settings.pipe');
      } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    }),

    test('reads a file name with pattern characters as that one file', () => {
      // As a pattern, `[ab].pem` also matches a.pem, which has an uncommitted
      // change inside a key.
      const homeDir = makeTempDir();
      const repoDir = makeTempDir();
      const env = isolatedEnv(homeDir);
      try {
        trackFile(env, repoDir, 'a.pem', fiveLineKey('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), fiveLineKey('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'));
        fs.writeFileSync(path.join(repoDir, '[ab].pem'), 'retries: 4\n', 'utf8');
        const row = runHook(env, repoDir, 'Write', { file_path: '[ab].pem', content: 'retries: 4\n' });
        assertLeavesOut(row, 'KEYBODY');
        assert.strictEqual(row.file_events[0].action, 'create');
        assert.strictEqual(row.file_events[0].patch_preview, '+ retries: 4');
      } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    }),
  ];

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
