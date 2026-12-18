"""Shell-command tokenising for the config-health monitor."""

from config_health_constants import (
    ASSIGNMENT_PREFIX_RE,
    DECLARATION_BUILTINS,
    ESCAPABLE_BACKSLASH,
    INTERPRETERS,
    MAX_PAYLOAD_DEPTH,
    OPTION_TAKES_NEXT_WORD,
    PROGRAM_FLAG_LONG,
    SCRIPT_TOKEN,
    SHELL_INTERPRETERS,
    SHELL_SEPARATORS,
    WHOLE_WORD_SCRIPT_RE,
)


def _split_shell_words(command):
    """Split `command` into (word, single_quoted) pairs, POSIX-quote aware.

    A hook command is a shell command line, so a path containing a space has
    to survive as one word. Splitting naively on whitespace turns
    ``python3 "C:\\Program Files\\ecc\\hooks\\guard.py"`` into the token
    ``Files\\ecc\\hooks\\guard.py``, which does not exist — a false alarm
    manufactured by the tokenizer.

    Args:
        command (`str`): A raw hook command.

    Returns:
        `list[tuple[str, bool, bool, int]] | None`: Each shell word, whether
            any part of it was quoted (a quoted word is one argument verbatim,
            spaces included), whether any part of it was single-quoted (a
            single-quoted placeholder is not expanded by the shell, so it
            cannot be resolved from here), and the length of a leading
            unquoted `NAME=` (0 when there is none; only such a word can be a
            shell assignment). `None` when a quote is left open:
            the command is not parseable as written, and what a broken quote
            swallows next is a guess.
    """
    words = []
    chars = []
    quote = None
    started = False
    quoted = False
    single = False
    literal_at = None
    i = 0
    while i < len(command):
        ch = command[i]
        if quote == "'":
            if ch == "'":
                quote = None
            else:
                chars.append(ch)
        elif quote == '"':
            if ch == '\\' and command[i + 1:i + 2] == '\n':
                # Backslash-newline is a line continuation; the shell drops
                # both characters, inside double quotes as well.
                i += 1
            elif ch == '\\' and i + 1 < len(command) \
                    and command[i + 1] in ESCAPABLE_BACKSLASH:
                chars.append(command[i + 1])
                i += 1
            elif ch == '"':
                quote = None
            else:
                chars.append(ch)
        elif ch in '\'"':
            quote = ch
            literal_at = len(chars) if literal_at is None else literal_at
            quoted = True
            single = single or ch == "'"
            started = True
        elif ch == '\\' and command[i + 1:i + 2] == '\n':
            # A line continuation joins the next line onto this command, so
            # it is neither a word break nor a command separator.
            i += 1
        elif ch.isspace():
            if started:
                words.append(_word(chars, quoted, single, literal_at))
            if ch == '\n':
                # An unquoted newline ends a command like `;` does, so the
                # next line can start with an assignment again.
                words.append(('\n', False, False, 0))
            chars = []
            quoted = False
            single = False
            literal_at = None
            started = False
        elif ch == '\\' and i + 1 < len(command) \
                and command[i + 1] in ESCAPABLE_BACKSLASH:
            literal_at = len(chars) if literal_at is None else literal_at
            chars.append(command[i + 1])
            started = True
            i += 1
        elif ch in ';&|':
            # An unquoted separator ends the word even without whitespace:
            # `python3 guard.py;` is a script followed by a separator, not one
            # word containing `;`. Keeping them fused discarded the path and
            # made a missing hook look healthy.
            if started:
                words.append(_word(chars, quoted, single, literal_at))
            words.append((ch, False, False, 0))
            chars = []
            quoted = False
            single = False
            literal_at = None
            started = False
        else:
            chars.append(ch)
            started = True
        i += 1
    if quote is not None:
        return None
    if started:
        words.append(_word(chars, quoted, single, literal_at))
    return words


def _word(chars, quoted, single, literal_at):
    """Build one split word; see _split_shell_words for the tuple."""
    text = ''.join(chars)
    assignment = ASSIGNMENT_PREFIX_RE.match(text)
    # `"tenant=acme/check.py"` or `\f=x` is a literal argument: the shell
    # only reads NAME= as an assignment when the name and `=` are unquoted.
    if assignment and (literal_at is None or assignment.end() <= literal_at):
        return text, quoted, single, assignment.end()
    return text, quoted, single, 0


def _is_interpreter(word):
    """Whether `word` names a shell interpreter rather than a file."""
    name = word.replace('\\', '/').rsplit('/', 1)[-1].lower()
    return name in INTERPRETERS


def _is_program_flag(word, interpreter):
    """Whether `word` is an option whose next word is a program body.

    Covers the long spellings, the plain short ones, and the bundled short
    forms a shell accepts — `bash -lc "..."` is the same thing as `bash -c
    "..."` and used to be read as two ordinary words.

    The letter is interpreter-specific, and getting it wrong is a false
    warning: `sh -e script.sh` is errexit, not a program body, so treating `-e`
    as one hides the script the shell will run.
    """
    name = interpreter.replace('\\', '/').rsplit('/', 1)[-1].lower()
    shell = name in SHELL_INTERPRETERS
    python = name in ('python', 'python3', 'pythonw', 'py')
    if word in PROGRAM_FLAG_LONG:
        return (shell and word == '--command') or (not shell and not python and word == '--eval')
    if word.startswith('--') or not word.startswith('-') or len(word) < 2:
        return False
    wanted = 'c' if shell or python else 'e'
    return wanted in word[1:]


def _is_separator(word):
    """Whether `word` contains a shell command separator."""
    return any(sep in word for sep in SHELL_SEPARATORS)


# scan_command returns (tokens, unparsed, bodies, too_deep). `tokens` is a
# list of (token, single_quoted); `unparsed` is True when the command could
# not be split as written (an unclosed quote); `bodies` counts interpreter
# program bodies that were skipped because they are source in another
# language; `too_deep` is True when a `sh -c` chain passed
# MAX_PAYLOAD_DEPTH, with the tokens found so far still returned. Every
# reason to decline judgement is counted rather than swallowed, because
# `--check` reports the counts.
#
# Three things need more than a regex over the raw command: a quoted word is
# one argument verbatim (a path with a space stays whole); an interpreter's
# program body is not a script path (a shell's -c payload is scanned again,
# a node/python payload is skipped); and a backslash only escapes what a
# shell would let it escape (treating every backslash as an escape mangles
# C:\Users\me\guard.py).
def scan_command(command, depth=0):
    """Return (tokens, unparsed, bodies, too_deep) for `command`."""
    words = _split_shell_words(command)
    if words is None:
        return [], True, 0, False
    tokens, bodies, too_deep = [], 0, False
    index, interpreter, option_arg = 0, None, False
    # Only the words before the command word can be assignments, as in
    # `f="$CLAUDE_PROJECT_DIR/hooks/check.py"; python "$f"`. After it,
    # `name=guard.py` is an ordinary argument and stays whole.
    at_command, declaration = True, False
    while index < len(words):
        word, quoted, single, assign_end = words[index]
        if not quoted and _is_separator(word):
            interpreter, option_arg, at_command, declaration = None, False, True, False
            index += 1
            continue
        if at_command and assign_end:
            tokens.extend(_word_tokens(word[assign_end:], quoted, single))
            index += 1
            continue
        if at_command and not quoted and word in DECLARATION_BUILTINS:
            # `export f=...` assigns too: keep reading assignments after it.
            declaration = True
            tokens.extend(_word_tokens(word, quoted, single))
            index += 1
            continue
        if declaration and at_command:
            # Declarations accept options and bare names before assignments.
            if not word.startswith('-'):
                tokens.extend(_word_tokens(word, quoted, single))
            index += 1
            continue
        at_command = False
        if _is_interpreter(word):
            interpreter, option_arg = word, False
            index += 1
            continue
        if interpreter and _is_program_flag(word, interpreter):
            (index, added, stop, unparsed,
             deep, reset) = _scan_program_body(
                 interpreter, quoted, words, index, depth, tokens)
            bodies += added
            too_deep = too_deep or deep
            interpreter = None if reset else interpreter
            if stop:
                return tokens, unparsed, bodies, too_deep
            continue
        if interpreter and word.startswith('-') and len(word) > 1:
            option_arg = not quoted and word in OPTION_TAKES_NEXT_WORD
            index += 1
            continue
        if option_arg:
            option_arg = False
            index += 1
            continue
        interpreter = None
        tokens.extend(_word_tokens(word, quoted, single))
        index += 1
    return tokens, False, bodies, too_deep


def _scan_program_body(interpreter, quoted, words, index, depth, tokens):
    """Handle an interpreter program flag at `index`.

    Returns (next_index, bodies_added, stop, unparsed, too_deep,
    reset_interpreter). `stop` means the whole scan must end now, with
    `unparsed`/`too_deep` describing why.
    """
    total = len(words)
    if quoted:
        # The body is glued to the flag, as in `node -e"..."`. Nothing after
        # this word belongs to the program, and nothing inside it was judged,
        # so it counts like any other skipped body.
        return index + 1, 1, False, False, False, False
    payload_at = index + 1
    if payload_at >= total:
        return total, 0, False, False, False, False
    payload, payload_quoted = words[payload_at][:2]
    if _is_shell_interpreter(interpreter):
        if depth >= MAX_PAYLOAD_DEPTH:
            # Too deep to follow. Counted, and the tokens collected so far
            # are kept — a missing script on the outer command is still one.
            return total, 0, True, False, True, False
        if payload_quoted:
            sub = scan_command(payload, depth + 1)
            if sub[1]:
                return total, 0, True, True, False, False
            tokens.extend(sub[0])
            return payload_at + 1, sub[2], False, False, sub[3], False
        cursor = payload_at
        chunk = []
        while cursor < total and not _is_separator(words[cursor][0]):
            chunk.append(words[cursor][0])
            cursor += 1
        sub = scan_command(' '.join(chunk), depth + 1)
        if sub[1]:
            return total, 0, True, True, False, False
        tokens.extend(sub[0])
        return cursor, sub[2], False, False, sub[3], False
    # Source in another language: skip the body. Quoted, that is one word;
    # unquoted, the shell hands node every word up to the next separator as
    # the program, so all of them go. Counted, because nothing inside was
    # judged and `--check` should say so.
    if payload_quoted:
        return payload_at + 1, 1, False, False, False, True
    while payload_at < total and not _is_separator(words[payload_at][0]):
        payload_at += 1
    return payload_at, 1, False, False, False, True


def _word_tokens(word, quoted, single):
    """Turn one shell word into script-path tokens."""
    candidate = word
    if (quoted or ' ' in word) and not word.startswith('-'):
        # `"python3 scripts/hooks/guard.js"` is one shell word, but it is an
        # interpreter and its argument, not one long path.
        head, _, tail = word.partition(' ')
        if tail and _is_interpreter(head):
            candidate = tail
    if not candidate.startswith('-') and (quoted or ' ' in candidate) \
            and WHOLE_WORD_SCRIPT_RE.match(candidate):
        return [(candidate, single)]
    return [(m.group(1), single) for m in SCRIPT_TOKEN.finditer(candidate)]


def _is_shell_interpreter(word):
    """Whether `word` names an interpreter whose -c payload is a command."""
    name = word.replace('\\', '/').rsplit('/', 1)[-1].lower()
    return name in SHELL_INTERPRETERS
