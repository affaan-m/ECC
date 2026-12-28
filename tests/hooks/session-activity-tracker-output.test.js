/**
 * Tests for what session-activity-tracker.js keeps of a tool's output.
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
const { buildActivityRow, summarizeOutput } = require(script);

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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'session-activity-tracker-test-'));
}

function withTempHome(homeDir) {
  return {
    HOME: homeDir,
    USERPROFILE: homeDir,
  };
}

// session-activity-tracker.js appends to ~/.claude/metrics/tool-usage.jsonl, so
// runs get an empty home instead of the developer's real one unless a test
// passes withTempHome().
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-activity-home-'));
const ISOLATED_HOME_ENV = { HOME: ISOLATED_HOME, USERPROFILE: ISOLATED_HOME };
process.on('exit', () => fs.rmSync(ISOLATED_HOME, { recursive: true, force: true }));

function runScript(input, envOverrides = {}, options = {}) {
  const inputStr = typeof input === 'string' ? input : JSON.stringify(input);
  const result = spawnSync('node', [script], {
    encoding: 'utf8',
    input: inputStr,
    timeout: 10000,
    env: {
      ...process.env, ...ISOLATED_HOME_ENV,
      ECC_SESSION_ID: '', CLAUDE_SESSION_ID: '',
      ...envOverrides,
    },
    cwd: options.cwd,
  });
  return { code: result.status || 0, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function readMetricRows(homeDir) {
  const metricsFile = path.join(homeDir, '.claude', 'metrics', 'tool-usage.jsonl');
  return fs.readFileSync(metricsFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function runTests() {
  console.log('\n=== Testing session-activity-tracker.js output summaries ===\n');

  let passed = 0;
  let failed = 0;

  (test('summarizes tool output with credentials redacted', () => {
    assert.strictEqual(summarizeOutput({ stdout: 'out', stderr: '' }), '');
    assert.strictEqual(summarizeOutput(`token ghp_${'A'.repeat(20)}`), 'token <REDACTED>');
    // Claude Code sends the result as tool_response, for Bash { stdout, stderr, ... }:
    // only its sizes and flags are kept.
    const bashRow = buildActivityRow(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'sess-1',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { stdout: '12 passing\n', stderr: 'warn: slow\n', interrupted: false, isImage: false },
      },
      {}
    );
    assert.strictEqual(bashRow.output_summary, 'stdout: 11 chars, stderr: 11 chars');
    // Output such as `cat .env` lands here too, so the secrets governance-capture
    // detects are redacted as well.
    assert.strictEqual(summarizeOutput('api_key = "example-secret-value"\n'), 'api_key = <REDACTED>');
    assert.strictEqual(summarizeOutput('OPENAI_API_KEY=sk-abc123def456\nDEBUG=1'), 'OPENAI_API_KEY=<REDACTED> DEBUG=1');
    assert.strictEqual(summarizeOutput('AWS_SECRET_ACCESS_KEY=example-secret-value'), 'AWS_SECRET_ACCESS_KEY=<REDACTED>');
    assert.strictEqual(summarizeOutput('DOCKER_AUTH_CONFIG={"auths":{"registry":{}}}'), 'DOCKER_AUTH_CONFIG=<REDACTED>');
    assert.strictEqual(summarizeOutput('DOCKER_AUTH_CONFIG={"auths": {"registry": {"auth": "dXNlcjpwYXNz"}}}'), 'DOCKER_AUTH_CONFIG=<REDACTED>');
    assert.strictEqual(summarizeOutput('{"auths":{"registry":{"auth":"dXNlcjpwYXNz"}}}'), '{"auths":{"registry":{"auth":<REDACTED>}}}');
    assert.strictEqual(summarizeOutput('auth_method=oidc author=Jane'), 'auth_method=oidc author=Jane');
    assert.strictEqual(summarizeOutput('{"token": "abc.def", "user": "bob"}'), '{"token": <REDACTED>, "user": "bob"}');
    const jwt = ['eyJ' + 'a'.repeat(12), 'eyJ' + 'b'.repeat(12), 'c'.repeat(12)].join('.');
    assert.strictEqual(summarizeOutput(`Bearer ${jwt} done`), 'Bearer <REDACTED> done');
    assert.strictEqual(summarizeOutput('-----BEGIN RSA PRIVATE KEY-----\nMIIE...'), '<REDACTED>');
    assert.strictEqual(summarizeOutput(`ghu_${'C'.repeat(36)}`), '<REDACTED>');
    assert.strictEqual(summarizeOutput('Unexpected tokens: 0, max_tokens=4096, tokenizer=bpe, author=Jane'), 'Unexpected tokens: 0, max_tokens=4096, tokenizer=bpe, author=Jane');
    // A bare value after a quoted JSON key ends at the next field, and a quoted one
    // may hold escaped quotes.
    assert.strictEqual(summarizeOutput('{"token":null,"status":"failed","exit_code":1}'), '{"token":<REDACTED>,"status":"failed","exit_code":1}');
    assert.strictEqual(summarizeOutput('{"api_key":"part1\\" part2"}'), '{"api_key":<REDACTED>}');
    // Any other bare value runs to the next space: a comma can be part of it.
    assert.strictEqual(summarizeOutput('CLIENT_SECRET=alpha,beta DEBUG=1'), 'CLIENT_SECRET=<REDACTED> DEBUG=1');
    assert.strictEqual(summarizeOutput('client_secret: alpha,beta'), 'client_secret: <REDACTED>');
    // The whole name is checked, however long.
    const longName = `API_KEY_${'A'.repeat(65)}`;
    assert.strictEqual(summarizeOutput(`${longName}=example-secret-value`), `${longName}=<REDACTED>`);
    assert.strictEqual(summarizeOutput(`${'A'.repeat(100)}_SECRET=example-secret-value`), `${'A'.repeat(100)}_SECRET=<REDACTED>`);
    // Separator-heavy output stays linear: unbounded name parts took seconds here.
    for (const output of ['a.'.repeat(64000), 'secret'.repeat(21000), 'x.secret:'.repeat(14000), '"a":'.repeat(32000)]) {
      const started = Date.now();
      summarizeOutput(output);
      assert.ok(Date.now() - started < 2000, `Redacting ${output.length} characters should stay within its time budget`);
    }
  }) ? passed++ : failed++);

  (test('preserves token counts while masking credentials and keeping command words', () => {
    for (const name of ['MAX_PASSWORD', 'MAX_ACCESS_KEY', 'MAX_SECRET_TOKENS', 'MAX_ACCESS_TOKENS']) {
      assert.strictEqual(summarizeOutput(name + '=123456'), name.replace(/password/i, 'password') + '=<REDACTED>');
    }
    assert.strictEqual(summarizeOutput('MAX_TOKENS=4096 MAX_THINKING_TOKENS=2048 100 tokens used'), 'MAX_TOKENS=4096 MAX_THINKING_TOKENS=2048 100 tokens used');
    assert.strictEqual(summarizeOutput('prompt_tokens=10 completion_tokens=20 total_tokens=30 --tokens 4096'), 'prompt_tokens=10 completion_tokens=20 total_tokens=30 --tokens 4096');
    assert.strictEqual(summarizeOutput('TOKEN=abc"def ghi"jkl next=1'), 'TOKEN=<REDACTED> next=1');
    assert.strictEqual(summarizeOutput("PASSWORD=abc'def123 next=1"), 'password=<REDACTED> next=1');
    assert.strictEqual(summarizeOutput('TOKEN="opaque-canary next=1'), 'TOKEN=<REDACTED> next=1');
    assert.strictEqual(summarizeOutput('ACCESS_TOKENS=bearer npm test'), 'ACCESS_TOKENS=<REDACTED> npm test');
    assert.strictEqual(summarizeOutput('token: Bearer opaque-canary-value'), 'token: Bearer <REDACTED>');
    assert.strictEqual(summarizeOutput('authorization=Bearer opaque-canary-value'), 'Authorization:<REDACTED>');
    assert.strictEqual(summarizeOutput('AUTH=Basic opaque-canary-value'), 'AUTH=Basic <REDACTED>');
    assert.strictEqual(summarizeOutput('authorization=opaque-canary-value npm test'), 'Authorization:<REDACTED> npm test');
    assert.strictEqual(summarizeOutput('secret_tokens abc123'), 'secret_tokens <REDACTED>');
    assert.strictEqual(summarizeOutput('--tokens-secret abc123'), '--tokens-secret <REDACTED>');
  }) ? passed++ : failed++);

  (test('validates JWT headers without masking ordinary dotted names', () => {
    assert.strictEqual(summarizeOutput('Read eyJfooBar12.config.json'), 'Read eyJfooBar12.config.json');
    const payload = Buffer.from('{ "sub": "fixture" }').toString('base64url');
    for (const header of ['{"alg":"HS256"}', '{ "alg": "HS256" }', '{\n"alg":"HS256"}']) {
      const jwt = [Buffer.from(header).toString('base64url'), payload, 'synthetic-signature'].join('.');
      assert.strictEqual(summarizeOutput('auth ' + jwt + ' done'), 'auth <REDACTED> done');
    }
  }) ? passed++ : failed++);

  (test('redacts a JSON value after a credential name over any kind of line break', () => {
    for (const eol of ['\n', '\r\n', '\r', '\u2028', '\u2029']) {
      const output = ['client_secret: {', '  "web": "alpha-beta"', '}'].join(eol);
      assert.strictEqual(summarizeOutput(output), 'client_secret: <REDACTED>', JSON.stringify(eol));
    }
  }) ? passed++ : failed++);

  (test('redacts a whole private key, whatever its line breaks or the name before it', () => {
    // The armor lines are put together at run time, so no key block is written out here.
    const KEY = ['PRIV', 'ATE KEY'].join('');
    const armor = (edge, label) => `-----${edge} ${label}-----`;
    const body = ['KEYBODYLINEONEAAAAAAAAAAAAAAAAAA', 'KEYBODYLINETWOBBBBBBBBBBBBBBBBBB'];
    const pem = (eol, label = `RSA ${KEY}`) => [armor('BEGIN', label), ...body, armor('END', label)].join(eol);
    const eols = ['\n', '\r\n', '\r', '\u2028', '\u2029'];
    for (const eol of eols) {
      assert.strictEqual(summarizeOutput(pem(eol)), '<REDACTED>', JSON.stringify(eol));
      // A key cut short, as `head -n 3 id_rsa` prints it, has no END line.
      const head = [armor('BEGIN', `RSA ${KEY}`), ...body].join(eol);
      assert.strictEqual(summarizeOutput(head), '<REDACTED>', JSON.stringify(eol));
      assert.strictEqual(summarizeOutput(`private_key: ${head}`), 'private_key: <REDACTED>', JSON.stringify(eol));
      // Text between two keys is kept.
      assert.strictEqual(summarizeOutput([pem(eol), 'between', pem(eol)].join(eol)), '<REDACTED> between <REDACTED>', JSON.stringify(eol));
    }
    for (const label of [KEY, `EC ${KEY}`, `DSA ${KEY}`, `OPENSSH ${KEY}`, `ENCRYPTED ${KEY}`, `ED25519 ${KEY}`]) {
      assert.strictEqual(summarizeOutput(pem('\r\n', label)), '<REDACTED>', label);
    }
    const pgp = [armor('BEGIN', `PGP ${KEY} BLOCK`), '', ...body, '=KEYC', armor('END', `PGP ${KEY} BLOCK`)];
    assert.strictEqual(summarizeOutput(pgp.join('\n')), '<REDACTED>');
    assert.strictEqual(summarizeOutput(pgp.join('\r\n')), '<REDACTED>');
    // A credential name before the key used to take only "-----BEGIN" as its value.
    assert.strictEqual(summarizeOutput(`private_key: ${pem('\n')}`), 'private_key: <REDACTED>');
    assert.strictEqual(summarizeOutput(`SSH_PRIVATE_KEY=${pem('\r\n')}`), 'SSH_PRIVATE_KEY=<REDACTED>');
    // An END line with another label does not end the key; the matching one does.
    for (const [label, other] of [[`RSA ${KEY}`, `EC ${KEY}`], [KEY, `RSA ${KEY}`]]) {
      const mixed = [armor('BEGIN', label), body[0], armor('END', other), body[1], armor('END', label), 'after'];
      assert.strictEqual(summarizeOutput(mixed.join('\n')), '<REDACTED> after', `${label} / ${other}`);
    }
    // What follows the END line is kept, and so are the other fields of a key file.
    assert.strictEqual(summarizeOutput(`wrote key.pem\n${pem('\n')}\ndone`), 'wrote key.pem <REDACTED> done');
    const serviceAccount = JSON.stringify({
      type: 'service_account',
      private_key: `${pem('\n')}\n`,
      client_email: 'svc@example.iam.gserviceaccount.com',
    });
    assert.strictEqual(
      summarizeOutput(serviceAccount),
      '{"type":"service_account","private_key":<REDACTED>,"client_email":"svc@example.iam.gserviceaccount.com"}'
    );
    // In JSON the line breaks are escapes, and the key is found under any name.
    assert.strictEqual(summarizeOutput(JSON.stringify({ data: pem('\n') })), '{"data":"<REDACTED>"}');
    // A key the agent writes, edits in or passes to a command reaches the saved
    // tool input the same way.
    const inputs = [
      { tool_name: 'Write', tool_input: { file_path: 'deploy/id_rsa', content: pem('\r\n') } },
      { tool_name: 'Edit', tool_input: { file_path: 'deploy/id_rsa', old_string: 'placeholder', new_string: pem('\r\n') } },
      { tool_name: 'Bash', tool_input: { command: `cat > deploy/id_rsa <<'EOF'\r\n${pem('\r\n')}\r\nEOF` } },
    ];
    for (const input of inputs) {
      const row = buildActivityRow({ hook_event_name: 'PostToolUse', session_id: 'sess-1', ...input, tool_response: {} }, {});
      const saved = JSON.stringify(row);
      assert.ok(!body.some(line => saved.includes(line)), `${input.tool_name}: ${saved}`);
    }
    // Text that only looks like armor stays linear.
    for (const output of [
      `${armor('BEGIN', `RSA ${KEY}`)}\n`.repeat(30000),
      `${armor('END', `RSA ${KEY}`)}\n`.repeat(30000),
      '-----BEGIN '.repeat(90000),
      `-----BEGIN ${'A '.repeat(200000)}`,
    ]) {
      const started = Date.now();
      summarizeOutput(output);
      assert.ok(Date.now() - started < 2000, `Redacting ${output.length} characters should stay within its time budget`);
    }
  }) ? passed++ : failed++);

  (test('redacts AUTH assignments and arbitrary authorization schemes', () => {
    assert.strictEqual(summarizeOutput('AUTH=dXNlcjpwYXNz ./client'), 'AUTH=<REDACTED> ./client');
    assert.strictEqual(summarizeOutput('curl -H "Authorization: Negotiate opaque-canary-value" https://x.test'),
      'curl -H "Authorization:<REDACTED> https://x.test');
    assert.strictEqual(summarizeOutput('authorization=DPoP opaque-canary-value'), 'Authorization:<REDACTED>');
    assert.strictEqual(summarizeOutput('authorization DPoP opaque-canary-value'), 'Authorization:<REDACTED>');
    assert.strictEqual(summarizeOutput('authorization Bearer opaque-canary-value'), 'Authorization:<REDACTED>');
    assert.strictEqual(summarizeOutput('authorization scheme documentation'), 'authorization scheme documentation');
    const dpopRow = buildActivityRow(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'sess-dpop',
        tool_name: 'CustomTool',
        tool_input: {},
        tool_output: 'authorization=DPoP opaque-canary-value',
      },
      {}
    );
    assert.ok(!dpopRow.output_summary.includes('opaque-canary-value'), dpopRow.output_summary);
    assert.ok(dpopRow.output_summary.includes('Authorization:<REDACTED>'), dpopRow.output_summary);
    assert.strictEqual(summarizeOutput('echo AKIAIOSFODNN7EXAMPLE ASIAIOSFODNN7EXAMPLE'), 'echo <REDACTED> <REDACTED>');

    // Short credentials, schemes containing `+`, and quoted values beginning with a short word
    // must not leave any credential fragment in summarizeOutput, buildActivityRow, or disk rows.
    const authCases = [
      { input: 'authorization=DPoP zq9', leaked: ['zq9'] },
      { input: 'authorization=DPoP qwx', leaked: ['qwx'] },
      { input: 'authorization=Custom+Scheme shortval', leaked: ['shortval'] },
      { input: 'authorization=Custom "zx canary-q1"', leaked: ['zx', 'canary-q1'] },
      { input: "authorization=DPoP 'yv canary-q2'", leaked: ['yv', 'canary-q2'] },
      { input: 'authorization=Custom+Scheme "wj canary-q3"', leaked: ['wj', 'canary-q3'] },
      { input: 'authorization=CustomScheme /slash-canary-q4', leaked: ['slash-canary-q4'] },
    ];
    const tmpHome = makeTempDir();
    const env = { ...withTempHome(tmpHome), CLAUDE_HOOK_EVENT_NAME: 'PostToolUse', ECC_SESSION_ID: 'sess-auth-shapes' };
    try {
      for (const { input, leaked } of authCases) {
        const line = `${input} prompt_tokens=12 completion_tokens=8 total_tokens=20`;
        const summary = summarizeOutput(line);
        const row = buildActivityRow(
          {
            hook_event_name: 'PostToolUse',
            session_id: 'sess-auth-shapes',
            tool_name: 'CustomTool',
            tool_input: {},
            tool_output: line,
          },
          {}
        );
        assert.strictEqual(runScript({ tool_name: 'CustomTool', tool_input: {}, tool_output: line }, env).code, 0);
        for (const fragment of leaked) {
          assert.ok(!summary.includes(fragment), `summarizeOutput leaked ${fragment}: ${summary}`);
          assert.ok(!row.output_summary.includes(fragment), `buildActivityRow leaked ${fragment}: ${row.output_summary}`);
        }
        assert.ok(summary.includes('prompt_tokens=12 completion_tokens=8 total_tokens=20'), summary);
        assert.ok(row.output_summary.includes('prompt_tokens=12 completion_tokens=8 total_tokens=20'), row.output_summary);
      }
      const saved = fs.readFileSync(path.join(tmpHome, '.claude', 'metrics', 'tool-usage.jsonl'), 'utf8');
      for (const { leaked } of authCases) {
        for (const fragment of leaked) {
          assert.ok(!saved.includes(fragment), `activity file leaked ${fragment}: ${saved}`);
        }
      }
      assert.ok(saved.includes('prompt_tokens=12 completion_tokens=8 total_tokens=20'), saved);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  (test('saves no part of a structured tool result in activity history', () => {
    const tmpHome = makeTempDir();
    const marker = 'S3CR3T-MARK';
    const env = { ...withTempHome(tmpHome), CLAUDE_HOOK_EVENT_NAME: 'PostToolUse', ECC_SESSION_ID: 'sess-privacy' };
    const bashOutput = [
      `{"token": "${marker}-direct"}`,
      JSON.stringify(JSON.stringify({ token: `${marker}-escaped` })),
      `Authorization: Bearer ${marker}-header`,
      `"Authorization": "Bearer ${marker}-quoted"`,
      `API_TOKEN=${marker}\\ escaped-space`,
    ].join('\n');
    const payloads = [
      { tool_name: 'Bash', tool_input: { command: 'cat .env' }, tool_response: { stdout: bashOutput, stderr: '', interrupted: false, isImage: false } },
      {
        tool_name: 'mcp__example__fetch',
        tool_input: {},
        tool_response: {
          content: [{ type: 'text', text: JSON.stringify({ api_key: `${marker}-nested` }) }],
          headers: { Authorization: `Bearer ${marker}-field` },
          raw: JSON.stringify(JSON.stringify(`password=${marker}-double`)),
        },
      },
      { tool_name: 'Read', tool_input: { file_path: 'README.md' }, tool_output: { output: 'adapted result text' } },
    ];
    for (const payload of payloads) {
      assert.strictEqual(runScript(payload, env).code, 0);
    }

    const saved = fs.readFileSync(path.join(tmpHome, '.claude', 'metrics', 'tool-usage.jsonl'), 'utf8');
    assert.ok(!saved.includes(marker), `activity history kept a credential fragment: ${saved}`);
    const rows = readMetricRows(tmpHome);
    assert.deepStrictEqual(rows.map(row => row.output_summary), [
      `stdout: ${bashOutput.length} chars, stderr: 0 chars`,
      '',
      'adapted result text',
    ]);

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
