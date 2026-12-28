const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const hook = require('../../scripts/hooks/pre-bash-commit-quality');

const { test, inTempRepo, captureConsoleError, writeAndStage, withEnv } = require('./pre-bash-commit-quality-helpers');

let passed = 0;
let failed = 0;
let skipped = 0;

const input = JSON.stringify({ tool_input: { command: 'git commit -m "fix: check staged files"' } });
const probe = inTempRepo(() => spawnSync('git', ['cat-file', '--batch', '-z'], { input: '' }));
assert.ok(probe.status === 0 || probe.status === 129, probe.error || probe.stderr.toString());
const supportsBatch = probe.status === 0;

function evaluateStaged(repoDir, expectedShows = []) {
  const evaluate = () => captureConsoleError(() => hook.evaluate(input));
  if (!supportsBatch && !expectedShows.length) return evaluate();

  const trace = path.join(repoDir, 'git-trace.jsonl');
  const evaluation = withEnv({ GIT_TRACE2_EVENT: trace }, evaluate);
  // Git releases predating Trace2 still exercise the output assertions.
  if (!supportsBatch && !fs.existsSync(trace)) return evaluation;
  const reads = fs.readFileSync(trace, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line))
    .filter(event => event.event === 'cmd_name')
    .map(event => event.name)
    // Older Git may report the rejected cat-file attempt before falling back.
    .filter(name => name === 'show' || (supportsBatch && name === 'cat-file'));
  assert.deepStrictEqual(reads, supportsBatch ? ['cat-file', ...expectedShows] : expectedShows);
  return evaluation;
}

if (supportsBatch) {
  if (test('uses one batch and no per-file reads when Git supports NUL input', () => {
    inTempRepo(repoDir => {
      writeAndStage(repoDir, 'a.js', 'const a = 1;');
      writeAndStage(repoDir, 'b.js', 'const b = 2;');
      assert.strictEqual(evaluateStaged(repoDir).result.exitCode, 0);
    });
  })) passed++; else failed++;
} else {
  console.log('  - batch read trace skipped (Git lacks cat-file --batch -z)');
  skipped++;
}

if (test('keeps staged blob boundaries across empty files, UTF-8 and missing final newlines', () => {
  inTempRepo(repoDir => {
    writeAndStage(repoDir, 'a.js', '');
    writeAndStage(repoDir, 'b café.js', '// 日本語\n// another line');
    writeAndStage(repoDir, 'c.js', '// staged\ndebugger;');
    fs.writeFileSync(path.join(repoDir, 'c.js'), '');
    const { result, stderr } = evaluateStaged(repoDir);
    assert.strictEqual(result.exitCode, 2, stderr);
    assert.ok(stderr.includes('[FILE] c.js\n  ERROR Line 2: debugger'), stderr);
  });
})) passed++; else failed++;

if (test('blocks a staged API key after a UTF-8 blob even when the working copy is clean', () => {
  inTempRepo(repoDir => {
    writeAndStage(repoDir, 'a.js', '// 日本語');
    writeAndStage(repoDir, 'config.js', '// settings\nconst apiKey = "fixture-value-123";');
    fs.writeFileSync(path.join(repoDir, 'config.js'), 'const apiKey = process.env.API_KEY;');
    const { result, stderr } = evaluateStaged(repoDir);
    assert.strictEqual(result.exitCode, 2, stderr);
    assert.ok(stderr.includes('[FILE] config.js\n  ERROR Line 2: Potential API key exposed'), stderr);
  });
})) passed++; else failed++;

if (test('ignores a working-copy API key when the staged blob reads from the environment', () => {
  inTempRepo(repoDir => {
    writeAndStage(repoDir, 'a.js', '// 日本語');
    writeAndStage(repoDir, 'config.js', 'const apiKey = process.env.API_KEY;');
    fs.writeFileSync(path.join(repoDir, 'config.js'), 'const apiKey = "fixture-value-123";');
    const { result, stderr } = evaluateStaged(repoDir);
    assert.strictEqual(result.exitCode, 0, stderr);
    assert.ok(!stderr.includes('Potential API key exposed'), stderr);
  });
})) passed++; else failed++;

if (test('still checks later files when combined Git output exceeds the child buffer', () => {
  inTempRepo(repoDir => {
    const padding = ('// ' + 'x'.repeat(1020) + '\n').repeat(520);
    writeAndStage(repoDir, 'a.js', padding);
    writeAndStage(repoDir, 'b.js', padding + 'debugger;');
    const { result, stderr } = evaluateStaged(repoDir, ['show', 'show']);
    assert.strictEqual(result.exitCode, 2, stderr);
    assert.ok(stderr.includes('[FILE] b.js\n  ERROR Line 521: debugger'), stderr);
  });
})) passed++; else failed++;

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
process.exit(failed > 0 ? 1 : 0);
