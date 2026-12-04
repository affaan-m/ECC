'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { claimTurnDedupeSlot } = require('../../scripts/lib/antigravity-dedupe');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-turn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const cacheModule = require.resolve('../../scripts/lib/antigravity-dedupe');
const ttl = 120000;

function contender(root, time) {
  const child = spawn(process.execPath, ['-e', `
    const { claimTurnDedupeSlot } = require(process.argv[1]);
    process.stdout.write('ready\\n');
    process.stdin.once('data', () => {
      process.stdout.write(String(claimTurnDedupeSlot('turn', process.argv[2], Number(process.argv[3]))));
    });
  `, cacheModule, root, String(time)], {
    env: { ...process.env, ECC_HOOK_CONFIG: path.join(root, 'absent-setup.json') },
  });
  let output = '';
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', text => { diagnostics += text; });
  const complete = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error(diagnostics || `child exited with ${code}`));
      else resolve(output.trim().split('\n').at(-1));
    });
  });
  const ready = new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8').on('data', text => {
      output += text;
      if (output.startsWith('ready\n')) resolve();
    });
    child.on('error', reject);
    child.on('close', () => reject(new Error(diagnostics || 'child exited before ready')));
  });
  return { ready, complete, release: () => child.stdin.end('go'), stop: () => child.kill() };
}

test('a delayed older delivery cannot claim again across the clock boundary', { timeout: 20000 }, async t => {
  const root = fixture(t);
  const boundary = 8 * ttl;
  const older = contender(root, boundary - 1);
  const newer = contender(root, boundary);
  t.after(() => { older.stop(); newer.stop(); });
  await Promise.all([older.ready, newer.ready]);
  newer.release();
  assert.equal(await newer.complete, 'true');
  older.release();
  assert.equal(await older.complete, 'false');
});

test('only one process renews an expired claim', { timeout: 20000 }, async t => {
  const root = fixture(t);
  assert.equal(claimTurnDedupeSlot('turn', root, ttl + 99), true);
  const workers = Array.from({ length: 6 }, () => contender(root, 2 * ttl + 99));
  t.after(() => workers.forEach(worker => worker.stop()));
  await Promise.all(workers.map(worker => worker.ready));
  workers.forEach(worker => worker.release());
  const outcomes = await Promise.all(workers.map(worker => worker.complete));
  assert.equal(outcomes.filter(outcome => outcome === 'true').length, 1);
  assert.equal(outcomes.filter(outcome => outcome === 'false').length, 5);
});

test('concurrent deliveries on opposite sides of a clock boundary share a claim', { timeout: 20000 }, async t => {
  const root = fixture(t);
  const workers = [contender(root, 8 * ttl - 1), contender(root, 8 * ttl)];
  t.after(() => workers.forEach(worker => worker.stop()));
  await Promise.all(workers.map(worker => worker.ready));
  workers.forEach(worker => worker.release());
  assert.deepEqual((await Promise.all(workers.map(worker => worker.complete))).sort(), ['false', 'true']);
});

test('stale keys are removed during unrelated traffic and cache failure does not suppress a delivery', t => {
  const root = fixture(t);
  for (let i = 0; i < 36; i += 1) assert.equal(claimTurnDedupeSlot(`old-${i}`, root, ttl), true);
  for (let i = 0; i < 12; i += 1) assert.equal(claimTurnDedupeSlot(`new-${i}`, root, 4 * ttl), true);
  const cache = JSON.parse(fs.readFileSync(path.join(root, 'claims.json'), 'utf8'));
  assert.equal(Object.keys(cache).length, 12);
  const file = path.join(root, 'not-a-directory');
  fs.writeFileSync(file, 'fixture');
  assert.equal(claimTurnDedupeSlot('turn', file, ttl), true);
});

test('an interrupted or busy lock fails open within the lock budget without removing it', t => {
  const root = fixture(t);
  const lock = path.join(root, 'claims.json.ecc-state.lock');
  fs.writeFileSync(lock, '{"pid":1}\n');
  const child = spawnSync(process.execPath, ['-e', `
    const { claimTurnDedupeSlot } = require(process.argv[1]);
    const start = Date.now();
    const allowed = claimTurnDedupeSlot('turn', process.argv[2]);
    process.stdout.write(JSON.stringify({ allowed, elapsed: Date.now() - start }));
  `, cacheModule, root], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  const { allowed, elapsed } = JSON.parse(child.stdout);
  assert.equal(allowed, true);
  assert.ok(elapsed < 5000, `lock wait took ${elapsed}ms`);
  assert.match(child.stderr, /dedupe.*lock.*stop.*ECC/i);
  assert.equal(fs.readFileSync(lock, 'utf8'), '{"pid":1}\n');
});

test('capacity does not evict a live claim and traffic can reuse space after expiration', t => {
  const root = fixture(t);
  const file = path.join(root, 'claims.json');
  const tracked = require('node:crypto').createHash('sha256').update('tracked').digest('hex').slice(0, 32);
  const claims = Object.fromEntries(Array.from({ length: 8191 }, (_, n) => [n.toString(16).padStart(32, '0'), ttl]));
  claims[tracked] = ttl;
  fs.writeFileSync(file, JSON.stringify(claims));
  assert.equal(claimTurnDedupeSlot('another', root, ttl + 1), true);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).length, 8192);
  assert.equal(claimTurnDedupeSlot('tracked', root, ttl * 2 - 1), false);
  assert.equal(claimTurnDedupeSlot('tracked', root, ttl * 2), true);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), [tracked]);
});

test('an unreadable claim format leaves advisory work enabled and the cache intact', t => {
  const root = fixture(t);
  const file = path.join(root, 'claims.json');
  for (const invalid of ['{', 'null', '[]']) {
    fs.writeFileSync(file, invalid);
    assert.equal(claimTurnDedupeSlot('turn', root, ttl), true);
    assert.equal(fs.readFileSync(file, 'utf8'), invalid);
  }
});

test('invalid cache entries are pruned without evicting a live claim', t => {
  const root = fixture(t);
  const file = path.join(root, 'claims.json');
  assert.equal(claimTurnDedupeSlot('turn', root, ttl), true);
  const live = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...live, invalid: ttl, ['f'.repeat(32)]: String(ttl) }));
  assert.equal(claimTurnDedupeSlot('turn', root, ttl + 1), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), live);
});

test('default claims live in the user state directory', t => {
  const home = fixture(t);
  const tmp = fixture(t);
  const child = spawnSync(process.execPath, ['-e', `
    const { claimTurnDedupeSlot } = require(process.argv[1]);
    process.stdout.write(JSON.stringify([claimTurnDedupeSlot('turn'), claimTurnDedupeSlot('turn')]));
  `, cacheModule], {
    encoding: 'utf8', timeout: 10000,
    env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
  });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [true, false]);
  assert.ok(fs.existsSync(path.join(home, '.ecc', 'antigravity-hook-dedupe-v3', 'claims.json')));
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('a shared claim directory cannot suppress advisory work', { skip: process.platform === 'win32' }, t => {
  const dir = fixture(t);
  fs.chmodSync(dir, 0o777);
  assert.equal(claimTurnDedupeSlot('turn', dir, ttl), true);
  assert.equal(claimTurnDedupeSlot('turn', dir, ttl + 1), true);
  assert.deepEqual(fs.readdirSync(dir), []);
});
