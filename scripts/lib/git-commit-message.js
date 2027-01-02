'use strict';

/**
 * Find the commit message of a `git commit` command line, reading the simple
 * commands Bash runs (scripts/lib/shell-commands.js) and each git commit's
 * arguments the way Git's option parser reads them, so that only a real -m or
 * --message value is treated as the message.
 *
 * - Commands come from the whole line's structure: lists, pipelines,
 *   conditions, negation, groups, loops, case items, substitutions. Comments,
 *   here-document bodies and redirections are not arguments.
 * - Wrappers that run the command after them are skipped: `command` (but not
 *   `command -v`), `env` with its options and assignments, `exec` (with
 *   `-a name`), `nohup`, `time`. An `env -S` string is split into arguments
 *   the way env splits it (no shell runs it), followed by the words after it.
 * - `--` ends the options: what follows is a pathspec.
 * - An option that takes a value consumes it (`-F -message.txt`), including
 *   the rest of a short-flag cluster (`-Cm`).
 * - -m may end a cluster of value-less short flags (`-am`, `-sm`) and may have
 *   its value attached (`-m"msg"`, `-mmsg`, `-m=msg`); an empty attached value
 *   (`-m""`) leaves -m bare, so the next word is the message.
 */

const { commandsOf } = require('./shell-commands');

// Short flags of git commit that take no value, so another flag may follow
// them in one cluster.
const NO_VALUE_SHORT = new Set('aeinopqsvz');
// Short flags whose value is the rest of the cluster or the next word.
const VALUE_SHORT = new Set('CcFt');
// Long options whose value may be the next word.
const VALUE_LONG = new Set([
  '--author', '--cleanup', '--date', '--file', '--fixup', '--pathspec-from-file',
  '--reedit-message', '--reuse-message', '--squash', '--template', '--trailer',
]);
// git options before the subcommand that take the next word as their value.
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--config-env', '--git-dir', '--namespace', '--work-tree']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Commands that run the command after them, and their options that take the next word.
const WRAPPER_VALUE_OPTIONS = {
  command: new Set(),
  env: new Set(['-C', '-u', '--chdir', '--unset']),
  exec: new Set(['-a']),
  nohup: new Set(),
  time: new Set(),
};
const ENV_SPLIT_STRING = /^(?:-S|--split-string=?)/;
// The backslash escapes of an env -S string that stand for another character.
const ENV_ESCAPES = { f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', _: ' ' };
// The characters that separate env -S arguments: C's isspace, not Unicode spaces.
const ENV_BLANK = /[ \t\n\v\f\r]/;

/** The escape at the backslash at `index` of an env -S string: { text, end }, { separator, end }, or null. */
function envEscape(text, index, quoted) {
  const ch = text[index + 1];
  if (ch === undefined) return null;
  if (ch === '_' && !quoted) return { separator: true, end: index + 2 };
  // \c ends the string.
  if (ch === 'c') return { text: '', end: text.length };
  return { text: ENV_ESCAPES[ch] ?? ch, end: index + 2 };
}

/** The quoted part of an env -S string at `index`: { text, end }, or null when it does not close. */
function envQuoted(text, index) {
  const quote = text[index];
  let value = '';
  let i = index + 1;
  while (i < text.length && text[i] !== quote) {
    // In single quotes only \\ and \' are escapes.
    if (text[i] === '\\' && (quote === '"' || "\\'".includes(text[i + 1] ?? ''))) {
      const escape = envEscape(text, i, true);
      if (escape === null) return null;
      value += escape.text;
      i = escape.end;
    } else {
      value += text[i];
      i++;
    }
  }
  return i < text.length ? { text: value, end: i + 1 } : null;
}

/**
 * The arguments of an env -S string, split the way env splits it: ASCII blanks separate them,
 * quotes group them, a backslash escapes, and # at the start of an argument starts a
 * comment. Null when a quote or an escape does not close, which env rejects.
 */
function splitEnvString(text) {
  const args = [];
  let current = null;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ENV_BLANK.test(ch) || (ch === '#' && current === null)) {
      if (current !== null) args.push(current);
      current = null;
      i = ch === '#' ? text.length : i + 1;
      continue;
    }
    const part = ch === "'" || ch === '"' ? envQuoted(text, i)
      : ch === '\\' ? envEscape(text, i, false) : { text: ch, end: i + 1 };
    if (part === null) return null;
    if (part.separator && current !== null) args.push(current);
    current = part.separator ? null : (current ?? '') + part.text;
    i = part.end;
  }
  return current === null ? args : [...args, current];
}

/**
 * Read one wrapper's options from `index`. Returns { index } of the word after them,
 * { payload, index } for env -S with the index after its value, or null when the wrapper
 * does not run the command (`command -v`).
 */
function wrapperOptions(words, index, wrapper) {
  for (let i = index; i < words.length; i++) {
    const option = words[i].value ?? '';
    if (option === '--') return { index: i + 1 };
    if (!option.startsWith('-') || (option === '-' && wrapper !== 'env')) return { index: i };
    if (wrapper === 'command' && /^-[pvV]*[vV]/.test(option)) return null;
    const split = wrapper === 'env' && ENV_SPLIT_STRING.exec(option);
    if (split) {
      const attached = option.slice(split[0].length);
      if (attached || split[0].endsWith('=')) return { payload: attached, index: i + 1 };
      return words[i + 1] && words[i + 1].value !== null ? { payload: words[i + 1].value, index: i + 2 } : null;
    }
    if (takesNextWord(option, WRAPPER_VALUE_OPTIONS[wrapper])) i++;
  }
  return { index: words.length };
}

/**
 * Whether a wrapper option takes the next word as its value: a value option itself (`-a`,
 * `--unset`), or a short-flag cluster that ends with one (`-ca`, `-iu`). One earlier in the
 * cluster takes the rest of it instead (`-aname`).
 */
function takesNextWord(option, valueOptions) {
  if (valueOptions.has(option)) return true;
  if (!/^-[^-]/.test(option)) return false;
  for (let index = 1; index < option.length; index++) {
    if (valueOptions.has(`-${option[index]}`)) return index === option.length - 1;
  }
  return false;
}

/**
 * The command a simple command runs, after assignments and wrappers: { words, index } of its
 * command word, or null. An env -S string becomes its arguments, without offsets, followed by
 * the words after it, and env reads options from them again.
 */
function resolveCommand(words) {
  let list = words;
  let index = 0;
  for (;;) {
    while (index < list.length && ENV_ASSIGNMENT.test(list[index].value ?? '')) index++;
    const wrapper = list[index] && list[index].value;
    if (!Object.hasOwn(WRAPPER_VALUE_OPTIONS, wrapper ?? '')) return { words: list, index };
    const next = wrapperOptions(list, index + 1, wrapper);
    if (next === null) return null;
    if (next.payload !== undefined) {
      const split = splitEnvString(next.payload);
      if (split === null) return null;
      const payload = split.map(value => ({ start: null, end: null, value, plain: true }));
      list = [{ start: null, end: null, value: 'env', plain: true }, ...payload, ...list.slice(next.index)];
      index = 0;
    } else {
      index = next.index;
    }
  }
}

/** The arguments after `git [options] commit` in one simple command, or null. */
function commitArguments(words, index) {
  if (!words[index] || !/(?:^|[\\/])git(?:\.exe)?$/.test(words[index].value ?? '')) return null;
  let i = index + 1;
  while (i < words.length && (words[i].value ?? '').startsWith('-')) {
    i += GIT_VALUE_OPTIONS.has(words[i].value) ? 2 : 1;
  }
  return words[i] && words[i].value === 'commit' ? words.slice(i + 1) : null;
}

/**
 * Where the value after `prefix` in an option word starts. { text, start, end } with raw offsets;
 * when one quote opens the word before the prefix (`"-mFix"`), the rest of the word reopened
 * with that quote; otherwise, or for a word with no offsets, { message }, the decoded value.
 */
function valueOf(text, arg, prefix) {
  if (arg.start === null) return { message: arg.value.slice(prefix.length) };
  const raw = text.slice(arg.start, arg.end);
  if (raw.startsWith(prefix)) return { text, start: arg.start + prefix.length, end: arg.end };
  const quote = raw[0];
  if ((quote === '"' || quote === "'") && raw.startsWith(prefix, 1)) {
    const reopened = quote + raw.slice(1 + prefix.length);
    return { text: reopened, start: 0, end: reopened.length };
  }
  return { message: arg.value.slice(prefix.length) };
}

/**
 * Read one short-flag cluster such as -am or -Cm, after quote removal. Returns
 * { value } for an attached message, { nextIsMessage } when -m takes the next
 * word, { nextIsValue } when another flag does, or {} otherwise.
 */
function readCluster(text, arg) {
  const word = arg.value;
  for (let index = 1; index < word.length; index++) {
    const flag = word[index];
    if (flag === 'm') {
      return index + 1 < word.length
        ? { value: valueOf(text, arg, word.slice(0, index + 1)) }
        : { nextIsMessage: true };
    }
    if (VALUE_SHORT.has(flag)) return index + 1 < word.length ? {} : { nextIsValue: true };
    if (!NO_VALUE_SHORT.has(flag)) return {};
  }
  return {};
}

/** The message word after an option: its offsets, or null when there is none to read. */
function separateValue(text, arg) {
  if (!arg || arg.substitution) return null;
  if (arg.start === null) return arg.value === null ? null : { message: arg.value };
  return { text, start: arg.start, end: arg.end };
}

/** The message of one git commit's arguments, as { text, start, end } or { message }, or null. */
function messageOf(text, args) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const word = arg.value ?? '';
    if (word === '--') return null;
    if (word.startsWith('--message=')) return valueOf(text, arg, '--message=');
    if (word === '--message') return separateValue(text, args[index + 1]);
    if (VALUE_LONG.has(word)) {
      index++;
      continue;
    }
    if (/^-[A-Za-z]/.test(word)) {
      const cluster = readCluster(text, arg);
      if (cluster.value) return cluster.value;
      if (cluster.nextIsMessage) return separateValue(text, args[index + 1]);
      if (cluster.nextIsValue) index++;
    }
  }
  return null;
}

/**
 * The message of the first git commit in `command` that has one. Either
 * { text, start, end }: the text to read the message from, the offset in it of
 * the first -m/--message value (an opening quote, or the first character of an
 * unquoted or attached value) and the end of that shell word; or { message }
 * when quoting around the option, or where the word comes from (an `env -S`
 * string, a backquoted command with escapes), leaves no offsets to read. `text` is `command` itself, except for a quoted option
 * (`"-mFix"`). Null when no git commit gives a message.
 * @param {string} command
 * @returns {{text: string, start: number, end: number}|{message: string}|null}
 */
function findCommitMessage(command) {
  for (const words of commandsOf(command)) {
    const resolved = resolveCommand(words);
    const args = resolved && commitArguments(resolved.words, resolved.index);
    const found = args ? messageOf(command, args) : null;
    if (found) return found;
  }
  return null;
}

module.exports = { findCommitMessage };
