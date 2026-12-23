'use strict';

/**
 * Find the commit message of a `git commit` command, reading the arguments
 * the way Bash passes them and Git's option parser reads them, so that only a
 * real -m or --message value is treated as the message.
 *
 * - Only git commit commands are read, not other commands on the line
 *   (`echo -am x && git commit ...`, `printf x | git commit ...`).
 * - Words are read after quote removal (`"-am" x` is -am), and redirections
 *   with their targets are not arguments (`-m 2>/dev/null "msg"`).
 * - `--` ends the options: what follows is a pathspec.
 * - An option that takes a value consumes it (`-F -message.txt`), including
 *   the rest of a short-flag cluster (`-Cm`).
 * - -m may end a cluster of value-less short flags (`-am`, `-sm`) and may have
 *   its value attached (`-m"msg"`, `-mmsg`, `-m=msg`); an empty attached value
 *   (`-m""`) leaves -m bare, so the next word is the message.
 */

const { readWord, splitShellSegments } = require('./shell-split');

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
// Commands that run the command after them: `command git commit`, `env X=1 git commit`.
const WRAPPERS = new Set(['command', 'env', 'exec', 'nohup', 'time']);
// env options that take the next word as their value.
const ENV_VALUE_OPTIONS = new Set(['-C', '-S', '-u', '--chdir', '--split-string', '--unset']);
// A redirection operator, with an optional file-descriptor number before it.
const REDIRECTION = /\d*(?:&>>|&>|>>|>&|<&|<<<|<<-|<<|<>|>\||>|<)/y;
const PIPE = /\|&?/y;

function skipSpace(segment, index) {
  while (index < segment.length && /[ \t\n]/.test(segment[index])) index++;
  return index;
}

/**
 * The shell words of one command segment, as { word, start, end } with raw
 * offsets, and { pipe: true } at each `|`. A redirection and its target are
 * left out. A word whose quote does not close runs to the end, with word null.
 */
function* words(segment) {
  let index = skipSpace(segment, 0);
  while (index < segment.length) {
    PIPE.lastIndex = index;
    REDIRECTION.lastIndex = index;
    if (PIPE.test(segment)) {
      yield { pipe: true };
      index = PIPE.lastIndex;
    } else if (REDIRECTION.test(segment)) {
      // The target is the next word: a file, a file descriptor, or a here-document delimiter.
      const target = readWord(segment, skipSpace(segment, REDIRECTION.lastIndex));
      index = target === null ? segment.length : target.end;
    } else {
      const read = readWord(segment, index);
      if (read === null) {
        yield { word: null, start: index, end: segment.length };
        return;
      }
      if (read.end === index) {
        // A character readWord stops at without reading anything, such as a stray `(`.
        index++;
      } else {
        yield { word: read.word, start: index, end: read.end };
        index = read.end;
      }
    }
    index = skipSpace(segment, index);
  }
}

/** The index of the command word after assignments and wrappers such as `env X=1` or `command`. */
function commandWordIndex(list) {
  let index = 0;
  for (;;) {
    while (index < list.length && ENV_ASSIGNMENT.test(list[index].word || '')) index++;
    const wrapper = list[index] && list[index].word;
    if (!WRAPPERS.has(wrapper)) return index;
    index++;
    while (index < list.length && (list[index].word || '').startsWith('-')) {
      index += wrapper === 'env' && ENV_VALUE_OPTIONS.has(list[index].word) ? 2 : 1;
    }
  }
}

/** The arguments after `git [options] commit` in one simple command, or null. */
function commitArguments(list) {
  let index = commandWordIndex(list);
  if (!list[index] || !/(?:^|[\\/])git(?:\.exe)?$/.test(list[index].word || '')) return null;
  index++;
  while (index < list.length && (list[index].word || '').startsWith('-')) {
    index += GIT_VALUE_OPTIONS.has(list[index].word) ? 2 : 1;
  }
  return list[index] && list[index].word === 'commit' ? list.slice(index + 1) : null;
}

/** The arguments of each git commit in a segment, split at its pipes. */
function* commitsIn(segment) {
  let command = [];
  for (const item of [...words(segment), { pipe: true }]) {
    if (!item.pipe) {
      command.push(item);
      continue;
    }
    const args = commitArguments(command);
    if (args) yield args;
    command = [];
  }
}

/** Where the value after `prefix` starts: its raw offset, or the decoded value when quoting hides it. */
function valueOf(segment, arg, prefix) {
  const raw = segment.slice(arg.start, arg.start + prefix.length);
  return raw === prefix ? { start: arg.start + prefix.length } : { message: arg.word.slice(prefix.length) };
}

/**
 * Read one short-flag cluster such as -am or -Cm, after quote removal. Returns
 * { value } for an attached message, { nextIsMessage } when -m takes the next
 * word, { nextIsValue } when another flag does, or {} otherwise.
 */
function readCluster(segment, arg) {
  const word = arg.word;
  for (let index = 1; index < word.length; index++) {
    const flag = word[index];
    if (flag === 'm') {
      return index + 1 < word.length
        ? { value: valueOf(segment, arg, word.slice(0, index + 1)) }
        : { nextIsMessage: true };
    }
    if (VALUE_SHORT.has(flag)) return index + 1 < word.length ? {} : { nextIsValue: true };
    if (!NO_VALUE_SHORT.has(flag)) return {};
  }
  return {};
}

/** The message of one git commit's arguments, as { start } or { message }, or null. */
function messageOf(segment, args) {
  const next = index => (args[index + 1] ? { start: args[index + 1].start } : null);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const word = arg.word || '';
    if (word === '--') return null;
    if (word.startsWith('--message=')) return valueOf(segment, arg, '--message=');
    if (word === '--message') return next(index);
    if (VALUE_LONG.has(word)) {
      index++;
      continue;
    }
    if (/^-[A-Za-z]/.test(word)) {
      const cluster = readCluster(segment, arg);
      if (cluster.value) return cluster.value;
      if (cluster.nextIsMessage) return next(index);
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
 * itself leaves no raw offset (`"-mFix"`). Null when no git commit gives one.
 *
 * `text` is the whole command whenever the segment can be placed in it, so the
 * message is read from the original characters: a literal quote inside a
 * here-document body can make the splitter end a segment early, but cannot
 * move where the -m value starts.
 */
function findCommitMessage(command) {
  let cursor = 0;
  for (const segment of splitShellSegments(command)) {
    // Segments are trimmed and may drop here-document bodies, but each starts
    // with its own original characters up to the end of its first line.
    const firstLine = segment.split('\n', 1)[0];
    const at = command.indexOf(firstLine, cursor);
    if (at !== -1) cursor = at + firstLine.length;
    for (const args of commitsIn(segment)) {
      const found = messageOf(segment, args);
      if (found === null) continue;
      if (found.message !== undefined) return found;
      const placed = at !== -1 && command.startsWith(segment.slice(0, found.start), at);
      return placed ? { text: command, start: at + found.start } : { text: segment, start: found.start };
    }
  }
  return null;
}

module.exports = { findCommitMessage };
