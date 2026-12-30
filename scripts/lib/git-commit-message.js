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
 *   `command -v`), `env` with its options and assignments, `env -S` payloads,
 *   `exec` (with `-a name`), `nohup`, `time`.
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

/**
 * Read one wrapper's options from `index`. Returns { index } of the word after them,
 * { payload } for env -S, or null when the wrapper does not run the command (`command -v`).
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
      if (attached || split[0].endsWith('=')) return { payload: attached };
      return words[i + 1] && words[i + 1].value !== null ? { payload: words[i + 1].value } : null;
    }
    if (WRAPPER_VALUE_OPTIONS[wrapper].has(option)) i++;
  }
  return { index: words.length };
}

/** The index of the command word after assignments and wrappers, { payload } for env -S, or null. */
function commandWord(words) {
  let index = 0;
  for (;;) {
    while (index < words.length && ENV_ASSIGNMENT.test(words[index].value ?? '')) index++;
    const wrapper = words[index] && words[index].value;
    if (!Object.hasOwn(WRAPPER_VALUE_OPTIONS, wrapper ?? '')) return { index };
    const next = wrapperOptions(words, index + 1, wrapper);
    if (next === null || next.payload !== undefined) return next;
    index = next.index;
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
 * Where the value after `prefix` in an option word starts. { text, start } with the raw offset;
 * when one quote opens the word before the prefix (`"-mFix"`), the rest of the word reopened
 * with that quote; otherwise { message }, the decoded value.
 */
function valueOf(text, arg, prefix) {
  const raw = text.slice(arg.start, arg.end);
  if (raw.startsWith(prefix)) return { text, start: arg.start + prefix.length };
  const quote = raw[0];
  if ((quote === '"' || quote === "'") && raw.startsWith(prefix, 1)) {
    return { text: quote + raw.slice(1 + prefix.length), start: 0 };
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

/** The message word after an option: its offset, or null when there is none to read. */
function separateValue(text, arg) {
  if (!arg || arg.substitution) return null;
  return { text, start: arg.start };
}

/** The message of one git commit's arguments, as { text, start } or { message }, or null. */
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
 * { text, start }: the text to read the message from and the offset in it of
 * the first -m/--message value (an opening quote, or the first character of an
 * unquoted or attached value); or { message } when quoting around the option
 * leaves neither. `text` is `command` itself, except for a quoted option
 * (`"-mFix"`) or an `env -S` payload. Null when no git commit gives a message.
 * @param {string} command
 * @returns {{text: string, start: number}|{message: string}|null}
 */
function findCommitMessage(command) {
  for (const words of commandsOf(command)) {
    const resolved = commandWord(words);
    if (resolved === null) continue;
    const found = resolved.payload !== undefined
      ? findCommitMessage(resolved.payload)
      : messageOfCommit(command, words, resolved.index);
    if (found) return found;
  }
  return null;
}

function messageOfCommit(command, words, index) {
  const args = commitArguments(words, index);
  return args ? messageOf(command, args) : null;
}

module.exports = { findCommitMessage };
