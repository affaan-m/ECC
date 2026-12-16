'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const source = fs.readFileSync(path.join(__dirname, '../../skills/launch-readiness-audit/SKILL.md'), 'utf8');
const code = source.match(/<<'PYCODE'\n([\s\S]*?)\nPYCODE/)[1];
const python = ['python3', 'python'].find(command => spawnSync(command, ['--version']).status === 0);
assert.ok(python, 'Python is required to exercise the documented parser');
let passed = 0;
let failed = 0;

function parse(body, headers = 'HTTP/1.1 200 OK\r\n\r\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-backlink-'));
  try {
    fs.writeFileSync(path.join(dir, 'headers'), headers);
    fs.writeFileSync(path.join(dir, 'body'), body);
    return spawnSync(python, ['-c', code, 'yourdomain.com', 'https://directory.example/listing',
      path.join(dir, 'headers'), path.join(dir, 'body')], { encoding: 'utf8', timeout: 10000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name}: ${error.message}`);
  }
}

test('recognizes a direct domain and its subdomain with mixed quotes and multiline tags', () => {
  const result = parse('<a\nhref="https://yourdomain.com/">one</a><a href=\'https://www.yourdomain.com/\' rel="nofollow">two</a>');
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.stdout.match(/CANDIDATE ANCHOR:/g) || []).length, 2);
  assert.match(result.stdout, /nofollow/);
});

test('rejects domain mentions in unrelated hosts, queries, user information, and script URLs', () => {
  const result = parse('<a href="https://yourdomain.com.example.net/">one</a>'
    + '<a href="https://directory.example/?to=yourdomain.com">two</a>'
    + '<a href="https://yourdomain.com@directory.example/">three</a>'
    + '<a href="javascript:yourdomain.com">four</a>');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /CANDIDATE ANCHOR/);
});

test('resolves relative anchors using the first HTML base URL', () => {
  const result = parse('<a href="/product">link</a><base href="https://yourdomain.com/">'
    + '<base href="https://unrelated.example/">');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /https:\/\/yourdomain.com\/product/);
});

test('reads robots directives from the final response instead of a redirect', () => {
  const result = parse('<meta name="robots" content="none">',
    'HTTP/1.1 301 Moved\r\nX-Robots-Tag: noindex\r\n\r\nHTTP/2 200\r\nX-Robots-Tag: nofollow\r\n\r\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /FINAL HEADER: X-Robots-Tag: nofollow/);
  assert.match(result.stdout, /META ROBOTS: none/);
  assert.doesNotMatch(result.stdout, /noindex/);
});

test('retains noindex on the final response', () => {
  const result = parse('<a href="https://yourdomain.com/">link</a>',
    'HTTP/1.1 200 OK\r\nX-Robots-Tag: noindex\r\n\r\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /FINAL HEADER: X-Robots-Tag: noindex/);
});

test('reports unknown for a non-200 final response', () => {
  const result = parse('<a href="https://yourdomain.com/">link</a>', 'HTTP/2 503\r\n\r\n');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown/);
  assert.doesNotMatch(result.stdout, /CANDIDATE ANCHOR/);
});

if (process.platform !== 'win32') {
  test('the documented shell workflow stops when fetching fails', () => {
    const shell = source.match(/```bash\n(\(\nLISTING=[\s\S]*?)\n```/)[1];
    const result = spawnSync('bash', ['-c', 'curl() { return 22; }; export -f curl;\n' + shell],
      { encoding: 'utf8', timeout: 10000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /backlink status is unknown/);
    assert.doesNotMatch(result.stdout, /CANDIDATE ANCHOR/);
  });
}

console.log(`Results: Passed: ${passed}, Failed: ${failed}`);
process.exitCode = failed ? 1 : 0;
