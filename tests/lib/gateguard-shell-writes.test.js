/**
 * Tests for scripts/lib/gateguard-shell-writes.js
 *
 * Run with: node tests/lib/gateguard-shell-writes.test.js
 */

'use strict';

const assert = require('assert');

const { shellWriteTargets } = require('../../scripts/lib/gateguard-shell-writes');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

console.log('\n=== Testing gateguard-shell-writes.js ===\n');

test('a redirection into a here-document command writes its target, not the body', () => {
  assert.deepStrictEqual(shellWriteTargets("cat > app/Foo.php <<'EOF'\n<?php\nclass Foo {}\nEOF"), ['app/Foo.php']);
  assert.deepStrictEqual(shellWriteTargets('cat <<EOF\necho x > not-a-target\nEOF'), []);
});

test('each write redirection, with or without a file descriptor', () => {
  assert.deepStrictEqual(shellWriteTargets('a > one >> two >| three'), ['one', 'two', 'three']);
  assert.deepStrictEqual(shellWriteTargets('a &> all.log; b &>> more.log'), ['all.log', 'more.log']);
  assert.deepStrictEqual(shellWriteTargets('a 2>err.log 3<>rw.txt {fd}>named.txt'), ['err.log', 'rw.txt', 'named.txt']);
  assert.deepStrictEqual(shellWriteTargets('a >& both.log'), ['both.log']);
});

test('descriptor duplication, reads and devices write no file', () => {
  assert.deepStrictEqual(shellWriteTargets('a >&2 2>&1 3>&- <in.txt 4<&0'), []);
  assert.deepStrictEqual(shellWriteTargets('a > /dev/null 2> /dev/stderr'), []);
  assert.deepStrictEqual(shellWriteTargets('cat <<<"x > y"'), []);
});

test('tee writes its operands after its options', () => {
  assert.deepStrictEqual(shellWriteTargets('printf x | tee -a a.txt b.txt'), ['a.txt', 'b.txt']);
  assert.deepStrictEqual(shellWriteTargets('tee -- -weird.txt < in'), ['-weird.txt']);
  assert.deepStrictEqual(shellWriteTargets('FOO=1 sudo /usr/bin/tee /etc/hosts'), ['/etc/hosts']);
  assert.deepStrictEqual(shellWriteTargets('printf x | tee'), []);
  assert.deepStrictEqual(shellWriteTargets('echo tee a.txt'), []);
});

test('quoting is removed, and quoted operators are text', () => {
  assert.deepStrictEqual(shellWriteTargets('echo x > "my file.txt"'), ['my file.txt']);
  assert.deepStrictEqual(shellWriteTargets("echo 'a > b' > c.txt"), ['c.txt']);
  assert.deepStrictEqual(shellWriteTargets('echo > a.txt # > b.txt'), ['a.txt']);
});

test('a target whose text depends on expansion is skipped', () => {
  for (const command of ['echo x > $OUT', 'echo x > "$OUT/f"', 'echo x > *.txt', 'echo x > ~/x', 'echo > $(date).log', "echo > $'a'"]) {
    assert.deepStrictEqual(shellWriteTargets(command), [], command);
  }
});

test('substitutions and process substitutions are read', () => {
  assert.deepStrictEqual(shellWriteTargets('echo $(date > inner.txt) `ls > bq.txt`'), ['inner.txt', 'bq.txt']);
  assert.deepStrictEqual(shellWriteTargets('diff <(sort a) >(tee out.txt)'), ['out.txt']);
});

test('after cd, relative targets are skipped, absolute ones are kept', () => {
  assert.deepStrictEqual(shellWriteTargets('cd sub && echo x > f.txt'), []);
  assert.deepStrictEqual(shellWriteTargets('echo > a.txt; cd y; echo > b.txt > /abs/g.txt'), ['a.txt', '/abs/g.txt']);
});

test('each target is listed once, in order', () => {
  assert.deepStrictEqual(shellWriteTargets('echo > b.txt; echo > a.txt; echo >> b.txt'), ['b.txt', 'a.txt']);
});

test('no command or no writes gives no targets', () => {
  assert.deepStrictEqual(shellWriteTargets(''), []);
  assert.deepStrictEqual(shellWriteTargets(null), []);
  assert.deepStrictEqual(shellWriteTargets('git status && ls -la'), []);
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
