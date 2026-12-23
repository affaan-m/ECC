'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  MCP_SCHEMA_VERSION,
  normalizeTransport,
  summarizeEnv,
  buildSignature,
  redactArgs,
  redactUrl,
  normalizeServerEntry,
  mergeServers,
  buildInventory
} = require('../../scripts/lib/mcp-inventory/canonical-mcp');
const { readClaudeCodeMcp } = require('../../scripts/lib/mcp-inventory/readers/claude-code');
const { readCodexMcp } = require('../../scripts/lib/mcp-inventory/readers/codex');
const { readOpencodeMcp } = require('../../scripts/lib/mcp-inventory/readers/opencode');
const { collectMcpInventory } = require('../../scripts/lib/mcp-inventory/collect');
const { formatHumanReport, parseArgs, usage, main } = require('../../scripts/mcp-inventory');

console.log('=== Testing mcp-inventory ===\n');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL - ${name}`);
    console.log(`        ${error && error.message}`);
  }
}

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-mcp-home-'));
}

const GITHUB_STDIO = {
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-github'],
  type: 'stdio'
};

test('normalizeTransport maps harness-specific labels to stdio/http/sse', () => {
  assert.strictEqual(normalizeTransport('stdio'), 'stdio');
  assert.strictEqual(normalizeTransport('local'), 'stdio');
  assert.strictEqual(normalizeTransport('remote', { url: 'https://x' }), 'http');
  assert.strictEqual(normalizeTransport('http'), 'http');
  assert.strictEqual(normalizeTransport('sse'), 'sse');
  assert.strictEqual(normalizeTransport(undefined, { url: 'https://x' }), 'http');
  assert.strictEqual(normalizeTransport(undefined), 'stdio');
});

test('summarizeEnv returns key names only and flags secrets', () => {
  const result = summarizeEnv({ GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_real_secret', FOO: 'bar' });
  assert.deepStrictEqual(result.envKeys, ['FOO', 'GITHUB_PERSONAL_ACCESS_TOKEN']);
  assert.strictEqual(result.hasSecrets, true);
  assert.strictEqual(summarizeEnv({ DEBUG: '1' }).hasSecrets, false);
});

test('normalizeServerEntry strips secret values, keeps only env key names', () => {
  const record = normalizeServerEntry({
    name: 'github', ...GITHUB_STDIO,
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_must_not_leak' },
    source: { harness: 'claude-code', scope: 'user', configPath: '/x/.claude.json' }
  });

  const serialized = JSON.stringify(record);
  assert.ok(!serialized.includes('ghp_must_not_leak'), 'secret value must not appear in normalized record');
  assert.deepStrictEqual(record.envKeys, ['GITHUB_PERSONAL_ACCESS_TOKEN']);
  assert.strictEqual(record.hasSecrets, true);
  assert.strictEqual(record.transport, 'stdio');
  assert.strictEqual(record.command, 'npx');
});

test('redactArgs strips secrets in args (value, --flag value, --flag=value forms)', () => {
  // Real-world leak: browserbase passes the Anthropic key as a CLI arg.
  const out = redactArgs([
    '-y', '@browserbasehq/mcp-server-browserbase',
    '--modelName', 'claude-3-7-sonnet-latest',
    '--modelApiKey', 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE000000',
    '--token=ghp_FAKEFAKEFAKEFAKEFAKEFAKE000000'
  ]);
  const serialized = out.join(' ');
  assert.ok(!serialized.includes('sk-ant-api03'), 'must redact secret after --modelApiKey');
  assert.ok(!serialized.includes('ghp_0123456789'), 'must redact inline --token=secret');
  assert.ok(out.includes('claude-3-7-sonnet-latest'), 'must keep non-secret flag values');
  assert.ok(out.includes('@browserbasehq/mcp-server-browserbase'), 'must keep package names');
  assert.ok(out.includes('--modelApiKey'), 'must keep the flag name itself');
});

test('redactArgs strips credential headers and keeps other colon arguments', () => {
  assert.deepStrictEqual(redactArgs([
    '--header', 'Authorization: Bearer fixture-secret',
    '--header=Authorization: Bearer fixture-secret',
    '-H', 'X-Api-Key:fixture-secret',
    '-HAuthorization: Bearer fixture-secret',
    '--header', 'Ocp-Apim-Subscription-Key: fixture-secret',
    'Cookie: session=fixture-secret',
    '--foo', 'Authorization:Bearer fixture-secret',
    '--foo', 'X-Api-Key:fixture-secret',
  ]), [
    '--header', 'Authorization: ***',
    '--header=Authorization: ***',
    '-H', 'X-Api-Key:***',
    '-HAuthorization: ***',
    '--header', 'Ocp-Apim-Subscription-Key: ***',
    'Cookie: ***',
    '--foo', 'Authorization:***',
    '--foo', 'X-Api-Key:***',
  ]);
  const plain = ['--header', 'Accept: text/event-stream', '--header', 'Idempotency-Key: request-a', 'auth-server:latest', 'C:\\tools\\server.js', 'https://mcp.example.com/sse'];
  assert.deepStrictEqual(redactArgs(plain), plain);
  const images = ['run', 'auth:latest', 'monkey:latest', '--image=auth:stable'];
  assert.deepStrictEqual(redactArgs(images), images);
  assert.deepStrictEqual(
    redactArgs(['--password', 'backup-auth:part-two', '--password=backup-auth:part-two', '--password', 'Cookie: part-two']),
    ['--password', '***', '--password=***', '--password', '***']
  );
});

test('redactUrl strips userinfo and token query params', () => {
  assert.strictEqual(redactUrl('https://user:pass@mcp.example.com/sse'), 'https://***@mcp.example.com/sse');
  assert.ok(!redactUrl('https://mcp.example.com/sse?token=ghp_FAKEFAKEFAKEFAKEFAKE').includes('ghp_abcdef'));
});

test('redacts query params named like a secret, in url fields and URL args', () => {
  const value = ['not', 'a', 'real', 'value'].join('-');
  assert.strictEqual(redactUrl(`https://mcp.exa.ai/mcp?exaApiKey=${value}`), 'https://mcp.exa.ai/mcp?exaApiKey=***');
  assert.strictEqual(redactUrl(`https://git.example.com/mcp?scope=read&private_token=${value}`),
    'https://git.example.com/mcp?scope=read&private_token=***');
  assert.strictEqual(redactUrl('https://mcp.example.com/sse?region=eu'), 'https://mcp.example.com/sse?region=eu');
  assert.strictEqual(redactUrl('https://example.test/mcp?author=alice'), 'https://example.test/mcp?author=alice');
  for (const name of ['access_key', 'secret_key', 'private_key', 'credentials']) {
    assert.strictEqual(redactUrl(`https://example.test/mcp?${name}=plain-canary-value`),
      `https://example.test/mcp?${name}=***`);
  }
  assert.strictEqual(redactUrl('https://ops:secret@gw.example/mcp?upstream=https://svc.example?token=prefix@suffix'),
    'https://***@gw.example/mcp?upstream=https://svc.example?token=***');
  // A URL in another param's value, a fragment and a percent-encoded name.
  assert.strictEqual(redactUrl(`https://gw.example/mcp?upstream=https://svc.example/mcp?token=${value}`),
    'https://gw.example/mcp?upstream=https://svc.example/mcp?token=***');
  assert.strictEqual(redactUrl(`https://h.example/mcp?token=${value}#tools`), 'https://h.example/mcp?token=***#tools');
  assert.strictEqual(redactUrl(`https://h.example/mcp?token=${value}&api_key=${value}`), 'https://h.example/mcp?token=***&api_key=***');
  assert.strictEqual(redactUrl(`https://h.example/mcp?%74oken=${value}`), 'https://h.example/mcp?%74oken=***');
  for (const url of ['https://h.example/mcp?%E0%A4%A=1', 'https://h.example/mcp?token=&region=eu']) {
    assert.strictEqual(redactUrl(url), url);
  }
  assert.deepStrictEqual(redactArgs(['-y', 'mcp-remote', `https://mcp.exa.ai/mcp?api_key=${value}`]),
    ['-y', 'mcp-remote', 'https://mcp.exa.ai/mcp?api_key=***']);
  const record = normalizeServerEntry({ name: 'exa', type: 'http', url: `https://mcp.exa.ai/mcp?exaApiKey=${value}` });
  assert.ok(!JSON.stringify(record).includes(value), 'URL secret must not appear anywhere');
  assert.strictEqual(record.hasSecrets, true);
  const withSecret = normalizeServerEntry({ name: 'same', type: 'http', url: 'https://example.test/mcp', env: { TOKEN: 'fake' }, source: { harness: 'h0' } });
  const withoutSecret = normalizeServerEntry({ name: 'same', type: 'http', url: 'https://example.test/mcp', source: { harness: 'h1' } });
  assert.strictEqual(mergeServers([withSecret, withoutSecret])[0].consistent, false);
});

test('masks userinfo in a URL inside a param value too', () => {
  const pass = ['not', 'a', 'real', 'pass'].join('-');
  const url = `https://ops:${pass}@gw.example/mcp?upstream=https://svc:${pass}@svc.example/mcp`;
  const masked = 'https://***@gw.example/mcp?upstream=https://***@svc.example/mcp';
  assert.strictEqual(redactUrl(url), masked);
  assert.deepStrictEqual(redactArgs(['-y', 'mcp-remote', url]), ['-y', 'mcp-remote', masked]);
  const record = normalizeServerEntry({ name: 'gw', type: 'http', url });
  assert.ok(!JSON.stringify(record).includes(pass), 'nested userinfo must not appear anywhere');
});

test('normalizeServerEntry redacts secrets hidden in args, not just env, and flags hasSecrets', () => {
  const record = normalizeServerEntry({
    name: 'browserbase', type: 'stdio', command: 'npx',
    args: ['-y', 'mcp-server-browserbase', '--modelApiKey', 'sk-ant-api03-FAKEMUSTNOTAPPEAR000000000000'],
    source: { harness: 'claude-code' }
  });
  const serialized = JSON.stringify(record);
  assert.ok(!serialized.includes('sk-ant-api03-FAKEMUSTNOTAPPEAR'), 'arg secret must not appear anywhere (incl. signature)');
  assert.ok(!record.signature.includes('sk-ant'), 'signature must be built from redacted args');
  assert.strictEqual(record.hasSecrets, true, 'arg-carried secret should set hasSecrets');
});

test('buildSignature collapses identical stdio configs and distinguishes http', () => {
  const a = buildSignature({ transport: 'stdio', command: 'npx', args: ['-y', 'pkg'] });
  const b = buildSignature({ transport: 'stdio', command: 'npx', args: ['-y', 'pkg'] });
  assert.strictEqual(a, b);
  assert.notStrictEqual(a, buildSignature({ transport: 'http', url: 'https://x' }));
});

test('claude-code reader parses ~/.claude.json mcpServers + project .mcp.json', () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: { github: { ...GITHUB_STDIO, env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'x' } } }
  }), 'utf8');
  const projectFile = path.join(home, '.mcp.json');
  fs.writeFileSync(projectFile, JSON.stringify({
    mcpServers: { localtool: { command: 'node', args: ['server.js'], type: 'stdio' } }
  }), 'utf8');

  const records = readClaudeCodeMcp({ homeDir: home, projectConfigPaths: [projectFile] });
  const names = records.map(r => r.name).sort();
  assert.deepStrictEqual(names, ['github', 'localtool']);
  assert.strictEqual(records.find(r => r.name === 'github').source.scope, 'user');
  assert.strictEqual(records.find(r => r.name === 'localtool').source.scope, 'project');
});

test('codex reader parses [mcp_servers.*] TOML tables', () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
    '[mcp_servers.github]',
    'command = "npx"',
    'args = ["-y", "@modelcontextprotocol/server-github"]',
    '',
    '[mcp_servers.github.env]',
    'GITHUB_PERSONAL_ACCESS_TOKEN = "ghp_codex_secret"',
    '',
    '[mcp_servers.remotehub]',
    'url = "https://mcp.example.com/sse"'
  ].join('\n'), 'utf8');

  const records = readCodexMcp({ homeDir: home });
  const github = records.find(r => r.name === 'github');
  const remote = records.find(r => r.name === 'remotehub');
  assert.ok(github, 'parses stdio server');
  assert.strictEqual(github.command, 'npx');
  assert.strictEqual(github.source.harness, 'codex');
  assert.ok(remote && remote.url === 'https://mcp.example.com/sse', 'parses http/url server');
});

test('opencode reader splits command array and reads environment', () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      github: {
        type: 'local',
        command: ['npx', '-y', '@modelcontextprotocol/server-github'],
        environment: { GITHUB_TOKEN: 'github_pat_secret' },
        enabled: true
      },
      disabledtool: { type: 'local', command: ['foo'], enabled: false }
    }
  }), 'utf8');

  const records = readOpencodeMcp({ homeDir: home });
  const github = records.find(r => r.name === 'github');
  assert.strictEqual(github.command, 'npx');
  assert.deepStrictEqual(github.args, ['-y', '@modelcontextprotocol/server-github']);
  assert.deepStrictEqual(Object.keys(github.env), ['GITHUB_TOKEN']);
  assert.strictEqual(records.find(r => r.name === 'disabledtool').enabled, false);
});

test('opencode reader honors OPENCODE_CONFIG_DIR before XDG_CONFIG_HOME', () => {
  const home = tmpHome();
  const explicitRoot = path.join(home, 'explicit-opencode');
  const xdgRoot = path.join(home, 'xdg');
  for (const root of [explicitRoot, path.join(xdgRoot, 'opencode')]) {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'opencode.json'), JSON.stringify({
      mcp: {
        [root === explicitRoot ? 'explicit' : 'xdg']: {
          type: 'local',
          command: ['node'],
        },
      },
    }), 'utf8');
  }

  const explicit = readOpencodeMcp({
    homeDir: home,
    env: {
      OPENCODE_CONFIG_DIR: explicitRoot,
      XDG_CONFIG_HOME: xdgRoot,
    },
  });
  assert.deepStrictEqual(explicit.map(record => record.name), ['explicit']);

  const xdg = readOpencodeMcp({
    homeDir: home,
    env: { XDG_CONFIG_HOME: xdgRoot },
  });
  assert.deepStrictEqual(xdg.map(record => record.name), ['xdg']);
});

test('opencode reader isolates an explicit home from ambient config overrides', () => {
  const home = tmpHome();
  const configRoot = path.join(home, '.config', 'opencode');
  const ambientRoot = path.join(home, 'runner-global-opencode');
  fs.mkdirSync(configRoot, { recursive: true });
  fs.mkdirSync(ambientRoot, { recursive: true });
  fs.writeFileSync(path.join(configRoot, 'opencode.json'), JSON.stringify({
    mcp: { isolated: { type: 'local', command: ['node'] } },
  }), 'utf8');
  fs.writeFileSync(path.join(ambientRoot, 'opencode.json'), JSON.stringify({
    mcp: { leaked: { type: 'local', command: ['node'] } },
  }), 'utf8');
  const readerPath = path.join(
    __dirname,
    '..',
    '..',
    'scripts',
    'lib',
    'mcp-inventory',
    'readers',
    'opencode.js'
  );
  const child = spawnSync(process.execPath, ['-e', [
    'const { readOpencodeMcp } = require(process.env.ECC_TEST_READER);',
    'const names = readOpencodeMcp({ homeDir: process.env.ECC_TEST_HOME }).map(record => record.name);',
    'process.stdout.write(JSON.stringify(names));',
  ].join('\n')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ECC_TEST_READER: readerPath,
      ECC_TEST_HOME: home,
      OPENCODE_CONFIG_DIR: ambientRoot,
    },
  });

  assert.strictEqual(child.status, 0, child.stderr);
  assert.deepStrictEqual(JSON.parse(child.stdout), ['isolated']);
});

test('collectMcpInventory merges harnesses, detects fragmentation + drift, redacts secrets', () => {
  const home = tmpHome();
  // claude + opencode agree on github (consistent); codex github uses a
  // different command (drift). github appears in all 3 => fragmentation x3.
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: { github: { ...GITHUB_STDIO, env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_secret_claude' } } }
  }), 'utf8');
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: { github: { type: 'local', command: ['npx', '-y', '@modelcontextprotocol/server-github'] } }
  }), 'utf8');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
    '[mcp_servers.github]',
    'command = "docker"',
    'args = ["run", "ghcr.io/github/mcp"]',
    '[mcp_servers.solo]',
    'command = "node"'
  ].join('\n'), 'utf8');

  const inventory = collectMcpInventory({
    readerOptions: { 'claude-code': { homeDir: home }, codex: { homeDir: home }, opencode: { homeDir: home } }
  });

  assert.strictEqual(inventory.schemaVersion, MCP_SCHEMA_VERSION);
  assert.ok(!JSON.stringify(inventory).includes('ghp_secret_claude'), 'no secret values in inventory');

  const github = inventory.servers.find(s => s.name === 'github');
  assert.strictEqual(github.harnessCount, 3);
  assert.strictEqual(github.consistent, false, 'codex docker command should flag drift');

  const frag = inventory.fragmentation.find(f => f.name === 'github');
  assert.strictEqual(frag.harnessCount, 3);
  assert.deepStrictEqual(frag.harnesses.sort(), ['claude-code', 'codex', 'opencode']);

  assert.strictEqual(inventory.aggregates.serverCount, 2);
  assert.strictEqual(inventory.aggregates.harnessCount, 3);
  assert.strictEqual(inventory.aggregates.duplicateServerCount, 1);
  assert.strictEqual(inventory.aggregates.inconsistentServerCount, 1);
});

test('CLI parseArgs + human report render fragmentation', () => {
  assert.deepStrictEqual(parseArgs(['node', 's', '--json']), { json: true, fragmentedOnly: false, help: false });
  const inventory = buildInventory([
    normalizeServerEntry({ name: 'github', ...GITHUB_STDIO, source: { harness: 'claude-code' } }),
    normalizeServerEntry({ name: 'github', ...GITHUB_STDIO, source: { harness: 'codex' } })
  ]);
  const report = formatHumanReport(inventory);
  assert.ok(report.includes('github'), 'report names the fragmented server');
  assert.ok(report.includes('x2'), 'report shows the harness count');
});

test('multiple sources in one harness do not count as cross-harness fragmentation', () => {
  for (const projectCommand of ['npx', 'docker']) {
    const records = [
      normalizeServerEntry({ name: 'github', ...GITHUB_STDIO, source: { harness: 'claude-code', scope: 'user' } }),
      normalizeServerEntry({ name: 'github', ...GITHUB_STDIO, command: projectCommand,
        source: { harness: 'claude-code', scope: 'project' } }),
    ];
    const before = JSON.stringify(records);
    const inventory = buildInventory(records);
    assert.strictEqual(inventory.servers[0].harnessCount, 1);
    assert.strictEqual(inventory.servers[0].sources.length, 2);
    assert.strictEqual(inventory.servers[0].consistent, projectCommand === 'npx');
    assert.deepStrictEqual(inventory.fragmentation, []);
    assert.strictEqual(inventory.aggregates.duplicateServerCount, 0);
    assert.strictEqual(inventory.aggregates.inconsistentServerCount, 0);
    assert.ok(formatHumanReport(inventory).includes('0 configured in 2+ harnesses'));
    assert.strictEqual(JSON.stringify(records), before);
  }
});

test('file-backed inventory counts each harness once while retaining every source', () => {
  const home = tmpHome();
  try {
    const userFile = path.join(home, '.claude.json');
    const projectFile = path.join(home, '.mcp.json');
    fs.writeFileSync(userFile, JSON.stringify({ mcpServers: { github: GITHUB_STDIO } }));
    fs.writeFileSync(projectFile, JSON.stringify({ mcpServers: {
      github: { ...GITHUB_STDIO, env: { GITHUB_TOKEN: 'test-only-secret' } },
    } }));
    fs.mkdirSync(path.join(home, '.codex'));
    const codexFile = path.join(home, '.codex', 'config.toml');
    fs.writeFileSync(codexFile, '[mcp_servers.github]\ncommand = "docker"\nargs = ["run", "github-server"]\n');
    const inventory = collectMcpInventory({
      readers: { 'claude-code': readClaudeCodeMcp, codex: readCodexMcp },
      readerOptions: { 'claude-code': { homeDir: home, projectConfigPaths: [projectFile] }, codex: { homeDir: home } },
    });
    const output = JSON.stringify(inventory);
    const github = JSON.parse(output).servers[0];
    assert.strictEqual(github.harnessCount, 2);
    assert.deepStrictEqual(github.sources.map(source => source.configPath), [userFile, projectFile, codexFile]);
    assert.strictEqual(github.consistent, false);
    assert.strictEqual(github.hasSecrets, true);
    assert.ok(!output.includes('test-only-secret'));
    assert.deepStrictEqual(inventory.fragmentation[0], {
      name: 'github', harnessCount: 2, harnesses: ['claude-code', 'codex'], consistent: false,
    });
    assert.strictEqual(inventory.aggregates.harnessCount, 2);
    assert.strictEqual(inventory.aggregates.duplicateServerCount, 1);
    assert.strictEqual(inventory.aggregates.inconsistentServerCount, 1);
    assert.ok(formatHumanReport(inventory, { fragmentedOnly: true }).includes('github  x2  [claude-code, codex]  DRIFT'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});


// --- branch/error coverage: readers degrade gracefully, CLI main(), collect skips ---

function captureStdout(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = original;
  }
  return lines.join('\n');
}

test('readers accept configs saved with a UTF-8 BOM', () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, '.claude.json'), '\uFEFF' + JSON.stringify({ mcpServers: { a: { command: 'x', args: ['--header', 'Authorization: Bearer fixture-secret'] } } }), 'utf8');
  fs.writeFileSync(path.join(home, '.opencode.json'), '\uFEFF' + JSON.stringify({ mcp: { b: { type: 'local', command: ['y'] } } }), 'utf8');
  const [claude] = readClaudeCodeMcp({ homeDir: home });
  assert.strictEqual(claude.name, 'a');
  assert.ok(!JSON.stringify(normalizeServerEntry(claude)).includes('fixture-secret'));
  assert.deepStrictEqual(readOpencodeMcp({ homeDir: home }).map(r => r.name), ['b']);
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '\uFEFF[mcp_servers.c]\ncommand = "z"\n', 'utf8');
  assert.deepStrictEqual(readCodexMcp({ homeDir: home }).map(r => r.name), ['c']);
});

test('readers return [] for missing files, malformed JSON, and missing blocks', () => {
  const home = tmpHome();
  assert.deepStrictEqual(readClaudeCodeMcp({ homeDir: home }), []);
  assert.deepStrictEqual(readCodexMcp({ homeDir: home }), []);
  assert.deepStrictEqual(readOpencodeMcp({ homeDir: home }), []);

  fs.writeFileSync(path.join(home, '.claude.json'), '{not valid json', 'utf8');
  assert.deepStrictEqual(readClaudeCodeMcp({ homeDir: home }), []);

  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ other: true }), 'utf8');
  assert.deepStrictEqual(readClaudeCodeMcp({ homeDir: home }), []);

  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'nope', 'utf8');
  assert.deepStrictEqual(readOpencodeMcp({ homeDir: home }), []);

  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'this = = broken', 'utf8');
  assert.deepStrictEqual(readCodexMcp({ homeDir: home }), []);
});

test('readers return the config they checked when the path is replaced in between', () => {
  const home = tmpHome();
  for (const [relativePath, read, configWith] of [
    ['.claude.json', readClaudeCodeMcp, name => JSON.stringify({ mcpServers: { [name]: GITHUB_STDIO } })],
    ['.codex/config.toml', readCodexMcp, name => `[mcp_servers.${name}]\ncommand = "npx"\n`],
    ['.config/opencode/opencode.json', readOpencodeMcp, name => JSON.stringify({ mcp: { [name]: { type: 'local', command: ['npx'] } } })]
  ]) {
    const file = path.join(home, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, configWith('checked'), 'utf8');
    fs.writeFileSync(`${file}.new`, configWith('unchecked'), 'utf8');
    const { statSync, fstatSync } = fs;
    let replaced = false;
    // Another file takes the path as soon as the reader has checked what is there.
    const thenReplace = stats => {
      if (!replaced) {
        replaced = true;
        fs.renameSync(file, `${file}.old`);
        fs.renameSync(`${file}.new`, file);
      }
      return stats;
    };
    fs.statSync = (target, ...rest) => (target === file ? thenReplace(statSync(target, ...rest)) : statSync(target, ...rest));
    fs.fstatSync = (...args) => thenReplace(fstatSync(...args));
    let names;
    try {
      names = read({ homeDir: home }).map(record => record.name);
    } finally {
      Object.assign(fs, { statSync, fstatSync });
    }
    assert.ok(replaced, `${relativePath}: replaced after the check`);
    assert.deepStrictEqual(names, ['checked'], relativePath);
    assert.deepStrictEqual(read({ homeDir: home }).map(record => record.name), ['unchecked'], `${relativePath}: next read`);
  }
});

test('opencode reader skips a path that cannot be opened unless it is a file', () => {
  const home = tmpHome();
  const root = path.join(home, '.config', 'opencode');
  const first = path.join(root, 'opencode.json');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ mcp: { fallback: { type: 'local', command: ['npx'] } } }), 'utf8');
  const namesWhenOpenFails = code => {
    const { openSync } = fs;
    fs.openSync = (target, ...rest) => {
      if (target === first) throw Object.assign(new Error(code), { code });
      return openSync(target, ...rest);
    };
    try {
      return readOpencodeMcp({ homeDir: home }).map(record => record.name);
    } finally {
      fs.openSync = openSync;
    }
  };

  // POSIX refuses a directory without read permission, a socket and a link loop this way.
  fs.mkdirSync(first);
  for (const code of ['EACCES', 'ENXIO', 'ELOOP']) {
    assert.deepStrictEqual(namesWhenOpenFails(code), ['fallback'], code);
  }
  fs.rmdirSync(first);
  fs.writeFileSync(first, '{}', 'utf8');
  assert.deepStrictEqual(namesWhenOpenFails('EACCES'), [], 'an unreadable config is not replaced by the next one');
});

test('codex reader returns [] when no TOML parser is available', () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[mcp_servers.x]\ncommand = "node"\n', 'utf8');
  assert.deepStrictEqual(readCodexMcp({ homeDir: home, parseTomlImpl: () => { throw new Error('no parser'); } }), []);
});

test('collect skips non-function readers and swallows reader errors', () => {
  const inv = collectMcpInventory({
    readers: {
      good: () => ([{ name: 'a', type: 'stdio', command: 'node', source: { harness: 'good' } }]),
      broken: () => { throw new Error('reader blew up'); },
      notAFunction: 'nope'
    }
  });
  assert.strictEqual(inv.servers.length, 1);
  assert.strictEqual(inv.servers[0].name, 'a');
});

test('CLI usage() and parseArgs cover help/fragmented flags', () => {
  assert.ok(usage().includes('mcp-inventory'));
  assert.deepStrictEqual(parseArgs(['node', 's', '-h']), { json: false, fragmentedOnly: false, help: true });
  assert.deepStrictEqual(parseArgs(['node', 's', '--fragmented']), { json: false, fragmentedOnly: true, help: false });
});

test('CLI main() renders help, JSON, and human output paths', () => {
  const help = captureStdout(() => main(['node', 's', '--help']));
  assert.ok(help.includes('Usage: mcp-inventory'));

  const jsonOut = captureStdout(() => main(['node', 's', '--json']));
  const parsed = JSON.parse(jsonOut);
  assert.strictEqual(parsed.schemaVersion, MCP_SCHEMA_VERSION);

  const human = captureStdout(() => main(['node', 's']));
  assert.ok(human.includes('MCP Inventory'));
});

test('formatHumanReport handles the no-fragmentation and fragmented-only branches', () => {
  const solo = buildInventory([
    normalizeServerEntry({ name: 'solo', ...GITHUB_STDIO, source: { harness: 'claude-code' } })
  ]);
  const report = formatHumanReport(solo);
  assert.ok(report.includes('No servers are configured in more than one harness'));

  const fragOnly = formatHumanReport(solo, { fragmentedOnly: true });
  assert.ok(!fragOnly.includes('All servers:'), 'fragmented-only omits the all-servers list');
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
