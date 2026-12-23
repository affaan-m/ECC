'use strict';

/**
 * Find where the commit message of a `git commit` command starts, reading the
 * arguments the way Git's option parser does, so that only a real -m or
 * --message value is treated as the message.
 *
 * - Only the git commit command itself is read, not other commands on the
 *   same line (`echo -am x && git commit ...`).
 * - `--` ends the options: what follows is a pathspec.
 * - An option that takes a value consumes it (`-F -message.txt`), including
 *   the rest of a short-flag cluster (`-Cm`).
 * - -m may end a cluster of value-less short flags (`-am`, `-sm`) and may have
 *   its value attached (`-m"msg"`, `-mmsg`, `-m=msg`).
 */

const { readWord, splitShellSegments } = require('./shell-split');

// Short flags of git commit that take no value, so another flag may follow
// them in one cluster.
const NO_VALUE_SHORT = new Set('aeinopqsvz');
// Short flags whose value is the rest of the cluster or the next word.
const VALUE_SHORT = new Set('CcFt');
// Short flags whose optional value can only be attached (-S<keyid>, -u<mode>).
const ATTACHED_VALUE_SHORT = new Set('Su');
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

/** Each shell word of `segment` with its raw start and end offsets, or null on unclosed quoting. */
function* words(segment) {
  let index = 0;
  while (index < segment.length) {
    if (/\s/.test(segment[index])) {
      index++;
      continue;
    }
    const read = readWord(segment, index);
    if (read === null) return;
    if (read.end === index) {
      // A redirection operator such as > or <: not part of any word.
      index++;
      continue;
    }
    yield { word: read.word, start: index, end: read.end };
    index = read.end;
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

/** The arguments after `git [options] commit`, or null when the segment is not a git commit. */
function commitArguments(segment) {
  const list = [...words(segment)];
  let index = commandWordIndex(list);
  if (!list[index] || !/(?:^|[\\/])git(?:\.exe)?$/.test(list[index].word || '')) return null;
  index++;
  while (index < list.length && (list[index].word || '').startsWith('-')) {
    index += GIT_VALUE_OPTIONS.has(list[index].word) ? 2 : 1;
  }
  return list[index] && list[index].word === 'commit' ? list.slice(index + 1) : null;
}

/**
 * Read one short-flag cluster such as -am or -Cm. Returns { message } with the
 * raw offset of an attached message, { nextIsMessage } when -m takes the next
 * word, { nextIsValue } when another flag does, or {} otherwise.
 */
function readCluster(segment, arg) {
  for (let index = arg.start + 1; index < arg.end; index++) {
    const flag = segment[index];
    if (flag === 'm') return index + 1 < arg.end ? { message: index + 1 } : { nextIsMessage: true };
    if (VALUE_SHORT.has(flag)) return index + 1 < arg.end ? {} : { nextIsValue: true };
    if (!NO_VALUE_SHORT.has(flag) || ATTACHED_VALUE_SHORT.has(flag)) return {};
  }
  return {};
}

/** The raw offset where the message value starts in one git commit's arguments, or null. */
function messageStart(segment, args) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const word = arg.word || '';
    if (word === '--') return null;
    if (segment.startsWith('--message=', arg.start)) return arg.start + '--message='.length;
    if (word === '--message') return args[index + 1] ? args[index + 1].start : null;
    if (VALUE_LONG.has(word)) {
      index++;
      continue;
    }
    // A cluster is read from the raw text, so a quoted word such as "-am" is not one.
    if (/^-[A-Za-z]/.test(segment.slice(arg.start, arg.start + 2))) {
      const cluster = readCluster(segment, arg);
      if (cluster.message !== undefined) return cluster.message;
      if (cluster.nextIsMessage) return args[index + 1] ? args[index + 1].start : null;
      if (cluster.nextIsValue) index++;
    }
  }
  return null;
}

/**
 * The first git commit command in `command` that has a commit message, as
 * { text, start }: the text to read the message from and the offset in it where
 * the first -m/--message value starts (an opening quote, or the first character
 * of an unquoted or attached value). Null when no git commit gives one.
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
    const args = commitArguments(segment);
    if (!args) continue;
    const start = messageStart(segment, args);
    if (start === null) return null;
    const placed = at !== -1 && command.startsWith(segment.slice(0, start), at);
    return placed ? { text: command, start: at + start } : { text: segment, start };
  }
  return null;
}

module.exports = { findCommitMessage };
