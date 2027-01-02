/**
 * Tests for scripts/lib/shell-commands.js
 *
 * Run with: node tests/lib/shell-commands.test.js
 */

'use strict';

const assert = require('assert');

const { commandsOf } = require('../../scripts/lib/shell-commands');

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

/** Each command as the list of its word values. */
const values = command => commandsOf(command).map(words => words.map(word => word.value));

console.log('\n=== Testing shell-commands.js ===\n');

test('lists and pipelines are split into their commands', () => {
  assert.deepStrictEqual(values('a 1; b 2 && c || d | e |& f & g\nh'),
    [['a', '1'], ['b', '2'], ['c'], ['d'], ['e'], ['f'], ['g'], ['h']]);
});

test('words are read after quote removal, with raw offsets', () => {
  const command = `git commit -m "fix: a" 'b c' d\\ e $'x\\ty' $"z"`;
  const words = commandsOf(command)[0];
  assert.deepStrictEqual(words.map(word => word.value), ['git', 'commit', '-m', 'fix: a', 'b c', 'd e', 'x\ty', 'z']);
  assert.strictEqual(command.slice(words[3].start, words[3].end), '"fix: a"');
  assert.deepStrictEqual(words.map(word => word.plain), [true, true, true, false, false, false, false, false]);
});

test('reserved words at the start of a command are not commands', () => {
  assert.deepStrictEqual(values('if a; then b; elif c; then d; else e; fi'), [['a'], ['b'], ['c'], ['d'], ['e']]);
  assert.deepStrictEqual(values('while a; do b; done; until c; do d; done'), [['a'], ['b'], ['c'], ['d']]);
  assert.deepStrictEqual(values('! a; { b; }; (c; (d))'), [['a'], ['b'], ['c'], ['d']]);
  assert.deepStrictEqual(values('echo if then { !'), [['echo', 'if', 'then', '{', '!']]);
  assert.deepStrictEqual(values('"if" a'), [['if', 'a']]);
});

test('for headers, arithmetic, case patterns and function names are not commands', () => {
  assert.deepStrictEqual(values('for f in a b; do echo $f; done'), [['echo', '$f']]);
  assert.deepStrictEqual(values('for ((i = 0; i < 2; i++)); do a; done; (( x > 1 )) && b'), [['a'], ['b']]);
  assert.deepStrictEqual(values('case $x in a|b) one;; (c) two;& *) three;;& esac; four'),
    [['one'], ['two'], ['three'], ['four']]);
  assert.deepStrictEqual(values('f() { a; }; function g { b; }'), [['a'], ['b']]);
});

test('comments and continued lines', () => {
  assert.deepStrictEqual(values('a # b | c\nd #e'), [['a'], ['d']]);
  assert.deepStrictEqual(values('a#b "#c" \\#d'), [['a#b', '#c', '#d']]);
  assert.deepStrictEqual(values('a \\\n  b c\\\nd'), [['a', 'b', 'cd']]);
});

test('redirections and their targets are not words', () => {
  assert.deepStrictEqual(values('a >log 2>&1 b <in c &>all 3<>rw d {fd}>x e >|f'), [['a', 'b', 'c', 'd', 'e']]);
  assert.deepStrictEqual(values('a 123&>/dev/null'), [['a', '123']]);
  assert.deepStrictEqual(values('a 123>/dev/null'), [['a']]);
  assert.deepStrictEqual(values('a x2>y'), [['a', 'x2']]);
  assert.deepStrictEqual(values('a <<<"here string" b'), [['a', 'b']]);
});

test('here-document bodies are skipped, quotes and all', () => {
  assert.deepStrictEqual(values("cat <<'EOF'\ngit commit -m \"x\nEOF\nb"), [['cat'], ['b']]);
  assert.deepStrictEqual(values('cat <<-END && c\n\tbody\n\tEND\nd'), [['cat'], ['c'], ['d']]);
  assert.deepStrictEqual(values('cat <<A <<B\na\nA\nb\nB\nc'), [['cat'], ['c']]);
});

test('commands in substitutions come before the command that holds them', () => {
  assert.deepStrictEqual(values('echo "$(a 1)" $(b) `c`'), [['a', '1'], ['b'], ['c'], ['echo', '$(a 1)', '$(b)', '`c`']]);
  assert.deepStrictEqual(values('x > >(tee log -m y) -m z'), [['tee', 'log', '-m', 'y'], ['x', '-m', 'z']]);
  const procsub = commandsOf('diff <(a) b')[1][1];
  assert.strictEqual(procsub.substitution, true);
  assert.strictEqual(procsub.value, null);
  assert.deepStrictEqual(values('echo $((1 + (2))) ${x:-a b}'), [['echo', '$((1 + (2)))', '${x:-a b}']]);
});

test('commands inside backquotes, ${...} and $((...)) are listed, with offsets when the text is unchanged', () => {
  const command = 'echo `a -m "x"` ${u:-$(b)} "${v:-"$(c)"}" $((1 + $(d)))';
  assert.deepStrictEqual(values(command),
    [['a', '-m', 'x'], ['b'], ['c'], ['d'], ['echo', '`a -m "x"`', '${u:-$(b)}', '${v:-"$(c)"}', '$((1 + $(d)))']]);
  const [backquoted] = commandsOf(command);
  assert.strictEqual(command.slice(backquoted[2].start, backquoted[2].end), '"x"');
  // An escape inside the backquotes changes the text, so its words have no offsets.
  const [escaped] = commandsOf('echo `a \\$x`');
  assert.deepStrictEqual(escaped.map(word => [word.value, word.start]), [['a', null], ['$x', null]]);
  assert.deepStrictEqual(values('(( $(a) > 1 )) && b'), [['a'], ['b']]);
});

test('an unquoted here-document runs its substitutions, a quoted one does not', () => {
  assert.deepStrictEqual(values('cat <<EOF\nx $(a 1) `b` ${u:-$(c)}\nEOF\nd'), [['a', '1'], ['b'], ['c'], ['cat'], ['d']]);
  for (const delimiter of ["'EOF'", '"EOF"', '\\EOF']) {
    assert.deepStrictEqual(values(`cat <<${delimiter}\nx $(a 1) \`b\`\nEOF\nd`), [['cat'], ['d']], delimiter);
  }
});

test('a here-document opened in a substitution does not read the body of one opened before it', () => {
  assert.deepStrictEqual(values(': <<OUT "$(cat <<IN\nbody\nIN\n)"\nignored\nOUT\nb'), [['cat'], [':', '$(cat <<IN\nbody\nIN\n)'], ['b']]);
});

test('a here-document delimiter is not expanded, so its substitutions do not run', () => {
  assert.deepStrictEqual(values('cat <<`a -m x`\nbody\n`a -m x`\nb'), [['cat'], ['b']]);
  assert.deepStrictEqual(values('cat <<$(a)\n$(b)\n$(a)\nc'), [['b'], ['cat'], ['c']]);
});

test('an unquoted here-document joins continued lines before looking for its delimiter', () => {
  assert.deepStrictEqual(values('cat <<EOF\nE\\\nOF\nb\nEOF'), [['cat'], ['b'], ['EOF']]);
  assert.deepStrictEqual(values("cat <<'EOF'\nE\\\nOF\nb\nEOF"), [['cat']]);
  assert.deepStrictEqual(values('cat <<A <<B\n$(a)\nA\n$(b)\nB\nc'), [['a'], ['b'], ['cat'], ['c']]);
});

test('commands in a function definition come after the commands that run', () => {
  assert.deepStrictEqual(values('f() { a; }; b'), [['b'], ['a']]);
  assert.deepStrictEqual(values('function g() { a; }\nb; h() (c); d'), [['b'], ['d'], ['a'], ['c']]);
  assert.deepStrictEqual(values('f()\n{\n  { a; }; $(b)\n}\nc'), [['c'], ['a'], ['b'], ['$(b)']]);
  assert.deepStrictEqual(values('{ a; }; f() { b; }; c'), [['a'], ['c'], ['b']]);
});

test('a here-document in a command substitution keeps a literal quote in its body', () => {
  const command = "git commit -m \"$(cat <<'EOF'\nfix: handle \"quote\nEOF\n)\" && git push";
  const commands = commandsOf(command);
  assert.deepStrictEqual(commands.map(words => words[0].value), ['cat', 'git', 'git']);
  assert.strictEqual(commands[1][3].end, command.indexOf(' && git push'));
});

test('a quote or substitution that does not close runs to the end with no value', () => {
  const [words] = commandsOf('a -m "unclosed');
  assert.strictEqual(words[2].value, null);
  assert.strictEqual(words[2].unterminated, true);
  assert.strictEqual(commandsOf('a $(b').at(-1)[1].value, null);
});

test('deeply nested expansions do not overflow the stack', () => {
  const words = commandsOf(`echo ${'$('.repeat(20000)} -m x`).at(-1);
  assert.deepStrictEqual(words.map(word => word.value), ['echo', null]);
  assert.strictEqual(words[1].unterminated, true);
  const nested = `echo ${'$(a '.repeat(99)}${')'.repeat(99)}`;
  assert.strictEqual(commandsOf(nested).length, 100);
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
