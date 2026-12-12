/**
 * Tests for scripts/github-coordination.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { createStateStore } = require('../../scripts/lib/state-store');
const { extractCoordinationState, renderCoordinationState } = require('../../scripts/lib/github-coordination');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'github-coordination.js');

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function writeGhShim(rootDir, responses) {
  const shimPath = path.join(rootDir, 'gh-shim.js');
  const logPath = path.join(rootDir, 'gh-calls.jsonl');
  fs.writeFileSync(
    shimPath,
    `
const fs = require('fs');
const responses = ${JSON.stringify(responses)};
const args = process.argv.slice(2);
const key = args.join(' ');
const logPath = process.env.ECC_GH_SHIM_LOG;
if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify({ args }, null, 0) + '\\n');
}
if (Object.prototype.hasOwnProperty.call(responses, key)) {
  process.stdout.write(JSON.stringify(responses[key]));
  process.exit(0);
}
if (args[0] === 'issue' && (args[1] === 'edit' || args[1] === 'comment')) {
  process.stdout.write('{}');
  process.exit(0);
}
console.error('Unexpected gh args: ' + key);
process.exit(3);
`
  );
  return { shimPath, logPath };
}

function run(args = [], options = {}) {
  return spawnSync('node', [SCRIPT, ...args], {
    cwd: options.cwd || path.join(__dirname, '..', '..'),
    env: {
      ...process.env,
      ...(options.env || {})
    },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 10000
  });
}

function parseJson(stdout) {
  return JSON.parse(stdout.trim());
}

async function test(name, fn) {
  try {
    await fn();
    process.stdout.write(`  PASS ${name}\n`);
    return true;
  } catch (error) {
    process.stdout.write(`  FAIL ${name}\n`);
    process.stdout.write(`    Error: ${error.message}\n`);
    return false;
  }
}

async function readStore(dbPath) {
  const store = await createStateStore({ dbPath });
  try {
    return store.listWorkItems({ limit: 20 });
  } finally {
    store.close();
  }
}

async function runTests() {
  process.stdout.write('\n=== Testing github-coordination.js ===\n\n');

  let passed = 0;
  let failed = 0;

  if (await test('validate and publish honor an explicit dependency scan limit without changing the default', async () => {
    const rootDir = createTempDir('github-coordination-dependency-limit-');
    try {
      const fields = 'number,title,body,url,state,labels,author,updatedAt,assignees';
      const issue = { number: 12, title: 'Dependency fixture', state: 'OPEN', labels: [],
        body: renderCoordinationState({ dependencies: [999], review: 'approved' }) };
      const initial = Array.from({ length: 200 }, (_, i) => ({ number: i + 1, state: 'CLOSED' }));
      const shim = writeGhShim(rootDir, {
        [`issue view 12 --repo example/project --json ${fields}`]: issue,
        [`issue list --repo example/project --state all --limit 200 --json ${fields}`]: initial,
        [`issue list --repo example/project --state all --limit 100 --json ${fields}`]: initial.slice(0, 100),
        [`issue list --repo example/project --state all --limit 1000 --json ${fields}`]: [...initial, { number: 999, state: 'CLOSED' }],
      });
      const env = { ECC_GH_SHIM: shim.shimPath, ECC_GH_SHIM_LOG: shim.logPath };
      for (const command of ['validate', 'publish']) {
        const args = [command, '12', '--repo', 'example/project', '--db', path.join(rootDir, 'state.db'), '--dry-run', '--json'];
        const limited = run(args, { cwd: rootDir, env });
        if (command === 'validate') {
          assert.strictEqual(limited.status, 0, limited.stderr);
          assert.strictEqual(parseJson(limited.stdout).ok, false);
        } else assert.notStrictEqual(limited.status, 0);
        const expanded = run([...args, '--limit', '1000'], { cwd: rootDir, env });
        assert.strictEqual(expanded.status, 0, expanded.stderr);
        const payload = parseJson(expanded.stdout);
        assert.strictEqual(payload.validation, 'passed');
        if (command === 'validate') assert.strictEqual(payload.ok, true);
        const explicitSmall = run([...args, '--limit', '100'], { cwd: rootDir, env });
        if (command === 'validate') assert.strictEqual(parseJson(explicitSmall.stdout).ok, false);
        else assert.notStrictEqual(explicitSmall.status, 0);
      }
      const calls = fs.readFileSync(shim.logPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line).args);
      for (const limit of ['100', '200', '1000']) {
        assert.ok(calls.some(args => args[1] === 'list' && args[args.indexOf('--limit') + 1] === limit));
      }
      assert.ok(!calls.some(args => ['edit', 'comment'].includes(args[1])), 'dry runs must not write to GitHub');
    } finally { cleanup(rootDir); }
  })) passed++; else failed++;

  if (
    await test('rejects malformed issue numbers during argument parsing', async () => {
      const { parseArgs } = require(SCRIPT);

      for (const argv of [
        ['node', 'github-coordination.js', 'claim', '42oops', '--repo', 'example/project'],
        ['node', 'github-coordination.js', 'claim', '--issue', '42.9', '--repo', 'example/project'],
        ['node', 'github-coordination.js', 'claim', '--issue', '4e2', '--repo', 'example/project'],
        ['node', 'github-coordination.js', 'claim', '--issue', '9007199254740993', '--repo', 'example/project'],
        ['node', 'github-coordination.js', 'claim', '--limit', '42.9', '--repo', 'example/project'],
      ]) {
        assert.throws(() => parseArgs(argv), /Invalid issue number/);
      }

      const valid = parseArgs(['node', 'github-coordination.js', 'claim', '7', '--repo', 'example/project']);
      assert.strictEqual(valid.issueNumber, 7);
      assert.strictEqual(valid.limit, 100);
    })
  )
    passed++;
  else failed++;

  if (
    await test('claims an epic issue, updates GitHub state, and caches a work item', async () => {
      const rootDir = createTempDir('github-coordination-claim-');
      const dbPath = path.join(rootDir, 'state.db');

      try {
        const epicBody = ['# Ship GitHub-native coordination', '', 'We want deterministic epic state.', '', '## Tasks', '- [ ] Claim the epic', '- [ ] Validate the epic'].join('\n');
        const issueView = {
          number: 12,
          title: 'Ship GitHub-native coordination',
          body: epicBody,
          url: 'https://github.com/affaan-m/ECC/issues/12',
          state: 'OPEN',
          labels: [{ name: 'epic' }],
          author: { login: 'maintainer' },
          updatedAt: '2026-06-01T12:00:00Z'
        };
        const shim = writeGhShim(rootDir, {
          'issue view 12 --repo affaan-m/ECC --json number,title,body,url,state,labels,author,updatedAt,assignees': issueView
        });

        const result = run(['claim', '12', '--repo', 'affaan-m/ECC', '--actor', 'codex', '--db', dbPath, '--json'], {
          cwd: rootDir,
          env: {
            ECC_GH_SHIM: shim.shimPath,
            ECC_GH_SHIM_LOG: shim.logPath
          }
        });
        assert.strictEqual(result.status, 0, result.stderr);
        const payload = parseJson(result.stdout);
        assert.strictEqual(payload.status, 'claimed');
        assert.strictEqual(payload.owner, 'codex');
        assert.strictEqual(payload.project.state, 'in-progress');

        const logEntries = fs
          .readFileSync(shim.logPath, 'utf8')
          .trim()
          .split(/\r?\n/)
          .map(line => JSON.parse(line));
        assert.ok(logEntries.some(entry => entry.args[0] === 'issue' && entry.args[1] === 'edit'));
        assert.ok(logEntries.some(entry => entry.args[0] === 'issue' && entry.args[1] === 'comment'));

        const stored = await readStore(dbPath);
        const epicItem = stored.items.find(item => item.source === 'github-epic');
        assert.ok(epicItem, 'expected github epic work item');
        assert.strictEqual(epicItem.status, 'in-progress');
        assert.strictEqual(epicItem.metadata.coordination.status, 'claimed');
        assert.strictEqual(epicItem.metadata.coordination.owner, 'codex');
      } finally {
        cleanup(rootDir);
      }
    })
  )
    passed++;
  else failed++;

  if (
    await test('unblocks an epic when dependencies are closed', async () => {
      const rootDir = createTempDir('github-coordination-unblock-');
      const dbPath = path.join(rootDir, 'state.db');

      try {
        const blockedBody = [
          '# Release readiness',
          '',
          'Dependencies: #2',
          '',
          '<!-- ecc-coordination:start -->',
          '```json',
          JSON.stringify(
            {
              schemaVersion: 'ecc.github.coordination.v1',
              kind: 'epic',
              status: 'blocked',
              owner: 'codex',
              branch: 'feat/release-readiness',
              validation: 'pending',
              review: 'requested',
              project: { state: 'blocked', fields: {} },
              dependencies: [2],
              tasks: [{ title: 'Check release checklist', done: false }],
              labels: ['epic', 'coordination:blocked'],
              lastAction: 'claim',
              lastActionAt: '2026-06-01T13:00:00Z',
              lastSyncAt: '2026-06-01T13:00:00Z',
              notes: null
            },
            null,
            2
          ),
          '```',
          '<!-- ecc-coordination:end -->'
        ].join('\n');
        const openIssue = {
          number: 1,
          title: 'Release readiness',
          body: blockedBody,
          url: 'https://github.com/affaan-m/ECC/issues/1',
          state: 'OPEN',
          labels: [{ name: 'epic' }, { name: 'coordination:blocked' }],
          author: { login: 'codex' },
          updatedAt: '2026-06-01T13:00:00Z'
        };
        const closedDependency = {
          number: 2,
          title: 'Release prerequisite',
          body: '# Release prerequisite',
          url: 'https://github.com/affaan-m/ECC/issues/2',
          state: 'CLOSED',
          labels: [{ name: 'blocked-by-release' }],
          author: { login: 'maintainer' },
          updatedAt: '2026-06-01T10:00:00Z'
        };
        const shim = writeGhShim(rootDir, {
          'issue list --repo affaan-m/ECC --state all --limit 100 --json number,title,body,url,state,labels,author,updatedAt,assignees': [openIssue, closedDependency],
          'issue view 1 --repo affaan-m/ECC --json number,title,body,url,state,labels,author,updatedAt,assignees': openIssue
        });

        const result = run(['unblock', '--repo', 'affaan-m/ECC', '--db', dbPath, '--json'], {
          cwd: rootDir,
          env: {
            ECC_GH_SHIM: shim.shimPath,
            ECC_GH_SHIM_LOG: shim.logPath
          }
        });
        assert.strictEqual(result.status, 0, result.stderr);
        const payload = parseJson(result.stdout);
        assert.strictEqual(payload.count, 1);
        assert.strictEqual(payload.items[0].status, 'ready');

        const logEntries = fs
          .readFileSync(shim.logPath, 'utf8')
          .trim()
          .split(/\r?\n/)
          .map(line => JSON.parse(line));
        assert.ok(logEntries.some(entry => entry.args[0] === 'issue' && entry.args[1] === 'edit'));
        assert.ok(logEntries.some(entry => entry.args[0] === 'issue' && entry.args[1] === 'comment'));

        const stored = await readStore(dbPath);
        const epicItem = stored.items.find(item => item.source === 'github-epic');
        assert.ok(epicItem, 'expected github epic work item');
        assert.strictEqual(epicItem.metadata.coordination.status, 'ready');
      } finally {
        cleanup(rootDir);
      }
    })
  )
    passed++;
  else failed++;

  if (
    await test('sync filters the issue list to the configured epic label', async () => {
      const rootDir = createTempDir('github-coordination-sync-');
      const dbPath = path.join(rootDir, 'state.db');

      try {
        const epicIssue = {
          number: 12,
          title: 'Ship GitHub-native coordination',
          body: '# Ship GitHub-native coordination',
          url: 'https://github.com/affaan-m/ECC/issues/12',
          state: 'OPEN',
          labels: [{ name: 'epic' }],
          author: { login: 'maintainer' },
          updatedAt: '2026-06-01T12:00:00Z'
        };
        const shim = writeGhShim(rootDir, {
          'issue list --repo affaan-m/ECC --state all --limit 100 --label epic --json number,title,body,url,state,labels,author,updatedAt,assignees': [epicIssue],
          'issue list --repo affaan-m/ECC --state all --limit 100 --search in:body "ecc-coordination:start" --json number,title,body,url,state,labels,author,updatedAt,assignees': []
        });

        const result = run(['sync', '--repo', 'affaan-m/ECC', '--db', dbPath, '--dry-run', '--json'], {
          cwd: rootDir,
          env: {
            ECC_GH_SHIM: shim.shimPath,
            ECC_GH_SHIM_LOG: shim.logPath
          }
        });
        assert.strictEqual(result.status, 0, result.stderr);
        const payload = parseJson(result.stdout);
        assert.strictEqual(payload.count, 1);
        assert.strictEqual(payload.items[0].issueNumber, 12);
      } finally {
        cleanup(rootDir);
      }
    })
  )
    passed++;
  else failed++;

  if (
    await test('sync recovers coordinated issues whose epic label drifted', async () => {
      const rootDir = createTempDir('github-coordination-sync-drift-');
      const dbPath = path.join(rootDir, 'state.db');

      try {
        const driftedIssue = {
          number: 13,
          title: 'Recover label drift',
          body: '<!-- ecc-coordination:start -->\n```json\n{}\n```\n<!-- ecc-coordination:end -->',
          url: 'https://github.com/affaan-m/ECC/issues/13',
          state: 'OPEN',
          labels: [{ name: 'coordination:synced' }],
          author: { login: 'maintainer' },
          updatedAt: '2026-06-01T12:00:00Z'
        };
        const shim = writeGhShim(rootDir, {
          'issue list --repo affaan-m/ECC --state all --limit 100 --label epic --json number,title,body,url,state,labels,author,updatedAt,assignees': [],
          'issue list --repo affaan-m/ECC --state all --limit 100 --search in:body "ecc-coordination:start" --json number,title,body,url,state,labels,author,updatedAt,assignees': [driftedIssue]
        });

        const result = run(['sync', '--repo', 'affaan-m/ECC', '--db', dbPath, '--dry-run', '--json'], {
          cwd: rootDir,
          env: {
            ECC_GH_SHIM: shim.shimPath,
            ECC_GH_SHIM_LOG: shim.logPath
          }
        });
        assert.strictEqual(result.status, 0, result.stderr);
        const payload = parseJson(result.stdout);
        assert.strictEqual(payload.count, 1);
        assert.strictEqual(payload.items[0].issueNumber, 13);
        assert.ok(payload.items[0].labels.includes('epic'));
      } finally {
        cleanup(rootDir);
      }
    })
  )
    passed++;
  else failed++;

  if (
    await test('decompose preserves literal task text and state for a subsequent sync', async () => {
      const rootDir = createTempDir('github-coordination-literal-');
      const dbPath = path.join(rootDir, 'state.db');
      try {
        const task = "Preserve $& and $$, plus $` and $' in examples";
        const prefix = `# Literal examples\n\n## Tasks\n- [ ] ${task}\n\n## Notes\nKeep this prose.\n\n`;
        const suffix = '\n\nKeep this footer.\n';
        const state = {
          owner: 'worker', branch: 'fix/literal-examples', review: 'approved',
          notes: 'Preserve $$ in shell examples', tasks: [], dependencies: [],
        };
        const issue = {
          number: 12, title: 'Literal examples', state: 'OPEN',
          author: { login: 'maintainer' }, labels: [{ name: 'epic' }],
          url: 'https://github.com/example/project/issues/12',
          body: prefix + renderCoordinationState(state) + suffix,
          updatedAt: '2026-06-01T12:00:00Z',
        };
        let shim = writeGhShim(rootDir, {
          'issue view 12 --repo example/project --json number,title,body,url,state,labels,author,updatedAt,assignees': issue,
        });
        const env = { ECC_GH_SHIM: shim.shimPath, ECC_GH_SHIM_LOG: shim.logPath };
        const result = run(['decompose', '12', '--repo', 'example/project', '--db', dbPath, '--json'], { cwd: rootDir, env });
        assert.strictEqual(result.status, 0, result.stderr);
        const calls = fs.readFileSync(shim.logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        const edit = calls.find(({ args }) => args[0] === 'issue' && args[1] === 'edit' && args.includes('--body'));
        assert.ok(edit, 'expected an issue body update');
        const body = edit.args[edit.args.indexOf('--body') + 1];
        assert.ok(body.startsWith(prefix));
        assert.ok(body.endsWith(suffix));
        const persisted = extractCoordinationState(body);
        assert.deepStrictEqual(persisted.tasks, [{ title: task, done: false }]);
        assert.strictEqual(persisted.notes, state.notes);
        const cached = (await readStore(dbPath)).items[0].metadata.coordination;
        assert.deepStrictEqual(cached.tasks, persisted.tasks);

        shim = writeGhShim(rootDir, {
          'issue list --repo example/project --state all --limit 100 --label epic --json number,title,body,url,state,labels,author,updatedAt,assignees': [{ ...issue, body }],
          'issue list --repo example/project --state all --limit 100 --search in:body "ecc-coordination:start" --json number,title,body,url,state,labels,author,updatedAt,assignees': [],
        });
        const synced = run(['sync', '--repo', 'example/project', '--db', dbPath, '--dry-run', '--json'], { cwd: rootDir, env });
        assert.strictEqual(synced.status, 0, synced.stderr);
        assert.strictEqual(synced.stderr, '');
        const item = parseJson(synced.stdout).items[0];
        assert.strictEqual(item.owner, state.owner);
        assert.strictEqual(item.branch, state.branch);
        assert.strictEqual(item.review, state.review);
        assert.strictEqual(item.status, 'claimed');
      } finally {
        cleanup(rootDir);
      }
    })
  )
    passed++;
  else failed++;

  if (
    await test('sync ignores marker search hits without a valid coordination block', async () => {
      const rootDir = createTempDir('github-coordination-sync-marker-');
      const dbPath = path.join(rootDir, 'state.db');
      try {
        const config = path.join(rootDir, 'policy.json');
        fs.writeFileSync(config, JSON.stringify({ sectionMarker: 'team-plan' }));
        const block = json => ['<!-- team-plan:start -->', '```json', json, '```', '<!-- team-plan:end -->'].join('\n');
        const hits = [
          'What does team-plan:start mean?',
          '<!-- team-plan:start -->',
          block('{bad json}'),
          block('[]'),
          block('{}')
        ].map((body, i) => ({ number: i + 1, title: 'Issue', body, labels: [], state: 'OPEN' }));
        const shim = writeGhShim(rootDir, {
          'issue list --repo example/project --state all --limit 100 --label epic --json number,title,body,url,state,labels,author,updatedAt,assignees': [],
          'issue list --repo example/project --state all --limit 100 --search in:body "team-plan:start" --json number,title,body,url,state,labels,author,updatedAt,assignees': hits
        });

        const result = run(['sync', '--repo', 'example/project', '--config', config, '--db', dbPath, '--json'], {
          cwd: rootDir,
          env: { ECC_GH_SHIM: shim.shimPath, ECC_GH_SHIM_LOG: shim.logPath }
        });
        assert.strictEqual(result.status, 0, result.stderr);
        assert.deepStrictEqual(parseJson(result.stdout).items.map(item => item.issueNumber), [5]);
        const calls = fs.readFileSync(shim.logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).args);
        const edits = calls.filter(args => args[1] === 'edit');
        assert.ok(edits.length > 0 && edits.every(args => args[2] === '5'));
        assert.strictEqual((await readStore(dbPath)).items.length, 1);
      } finally {
        cleanup(rootDir);
      }
    })
  )
    passed++;
  else failed++;

  process.stdout.write(`\nResults: Passed: ${passed}, Failed: ${failed}\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
