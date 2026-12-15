# Git Hooks

Example hooks for [git-workflow](../SKILL.md). Copy each script to the path in its
second line and make it executable (`chmod +x`). Both need bash.

## Pre-Commit Hook

```bash
#!/bin/bash
# .git/hooks/pre-commit

# Run linting
npm run lint || exit 1

# Run tests
npm test || exit 1

# Check for secrets in added lines only. awk only sets its exit status; the
# hook reports file names, never the matching lines: printing them would echo
# the secret.
# A dedicated scanner (gitleaks, trufflehog) is far more reliable.
# --no-color: with color.diff=always the added lines would not start with "+".
# --no-ext-diff --no-textconv: check the real content, not the output of a
# configured external diff or textconv filter.
# --text: a text file marked -diff or binary in gitattributes would otherwise
# show only "Binary files ... differ" and skip the check (LC_ALL=C: awk reads
# such content as bytes, without locale warnings).
# --literal-pathspecs: treat the file name literally, not as a pathspec
# (":name" or "a[1].txt" would otherwise select other files or none).
# -M: a renamed file is diffed against its old path, so a pure rename adds no
# lines (diffed alone, the new path would look like an added file).
# awk skips each diff header (up to its first @@; a type change has two), so an
# added line that itself starts with "++" is still checked. An assignment whose
# whole value is an environment lookup (process.env.X, os.environ["X"],
# os.environ.get("X"), os.getenv("X"), ENV["X"], ENV.fetch("X"), $VAR, ${VAR})
# is removed before matching, so it is not reported, but only if the lookup
# ends the line (optionally with ";" or ","), or is followed by ";" or ",", a
# space and another key ("a = process.env.A; b = 2", "{ a: process.env.A, b: 1 }").
# Anything else after the lookup keeps the line reported: a literal fallback
# (||, ??, or, a second argument, ${VAR:-x}) or text glued to it (${OLD};x).
# A command-line flag with a space before its value (--password hunter2) is
# checked too. It is exempt only if the whole value is an environment lookup
# (--password "$PASS"); a following flag (--password --user x) is not a value.
pattern='(password|passwd|secret|token|api[_-]?key)[a-z0-9_.-]*[]"'\'']*[[:space:]]*(:=?|=>?)'
q='["'\'']'
envread='"?(process[.]env[.][a-z0-9_]+|(os[.]environ|env)[[]'"$q"'[a-z0-9_]+'"$q"'[]]|(os[.]getenv|os[.]environ[.]get|env[.]fetch)[(]'"$q"'[a-z0-9_]+'"$q"'[)]|[$][{][a-z0-9_]+[}]|[$][a-z_][a-z0-9_]*)"?'
key='^[[:space:]]*'"$q"'?[a-z_][a-z0-9_.-]*'"$q"'?[[:space:]]*(:=?|=)'
flag='--([a-z0-9]+[_-])*(password|passwd|secret|token|api[_-]?key)([_-]([a-z0-9]+[_-])*key)?'"$q"'?[[:space:]]+'
found=0
# Stop if a check cannot run, rather than treat the files as clean
not_run() { echo "Secret check NOT run: $* failed. Commit aborted." >&2; exit 1; }
# The list goes through a file: the exit status of <(git diff ...) would be lost
list=$(mktemp) || not_run mktemp
trap 'rm -f "$list"' EXIT
git diff --cached -M --name-status -z --diff-filter=ACMRT >"$list" || not_run "git diff"
# --name-status -z gives the status, then the path (old and new path for R)
while IFS= read -r -d '' st && IFS= read -r -d '' f; do
    paths=("$f")
    case $st in R*) IFS= read -r -d '' f; paths+=("$f") ;; esac
    git --literal-pathspecs diff --cached -M --text --no-color --no-ext-diff --no-textconv -U0 -- "${paths[@]}" |
        LC_ALL=C awk -v p="$pattern" -v e="$envread" -v k="$key" -v a="$flag" '/^diff --git /{h=0} /^@@/{h=1}
            h && /^\+/ { n = split(tolower($(0)), s, /[;,][[:space:]]+/)
                for (i = 1; i <= n; i++) {
                    if (i == n || s[i + 1] ~ k)
                        sub(p "[[:space:]]*" e "[[:space:]]*[;,]?[[:space:]]*$", "", s[i])
                    gsub(a e "([[:space:]]|[]),;]|$)", " ", s[i])
                    if (s[i] ~ p || s[i] ~ (a "([^-[:space:]][^[:space:]]|[a-z0-9]([[:space:]]|$))")) m = 1
                } }
            END { exit !m }'
    # awk exits 0 on a match, 1 on no match, and above 1 on an error
    rc=("${PIPESTATUS[@]}")
    [ "${rc[0]}" -eq 0 ] || not_run "git diff"
    [ "${rc[1]}" -le 1 ] || not_run awk
    if [ "${rc[1]}" -eq 0 ]; then
        [ "$found" -eq 0 ] && echo "Possible secret detected in:" >&2
        printf '  %s\n' "$f" >&2
        found=1
    fi
done <"$list"
if [ "$found" -ne 0 ]; then
    # False positive: rename the variable, or check the diff and use --no-verify.
    echo "Commit aborted." >&2
    exit 1
fi
```

## Pre-Push Hook

```bash
#!/bin/bash
# .git/hooks/pre-push

# Run full test suite
npm run test:all || exit 1

# Check for console.log statements added on this branch (removed lines and
# uncommitted changes do not count). awk skips each file's header, up to its
# first @@, so a file named e.g. console.log.ts does not match by its name.
# git passes the remote being pushed to as the first argument. For a push to a
# bare URL that argument is the URL, so the hook compares against origin instead.
# If the remote has no branch at all (first push to an empty remote) everything in
# HEAD is checked, against the empty tree; if it has branches but no main, the
# push is blocked until the hook names the base branch. A failed diff (e.g. no
# merge base in a shallow clone) blocks the push instead of passing it unchecked.
# --text: a file marked -diff or binary in gitattributes is checked too; NUL
# bytes are dropped (bash cannot hold them in a variable) and awk and grep run
# with LC_ALL=C, so a line with non-UTF-8 bytes is still matched.
# Only the current branch (HEAD) is checked. To push another branch, check it out
# first, or read the pushed refs from stdin (see "git help githooks").
remote=${1:-origin}
git remote get-url "$remote" >/dev/null 2>&1 || remote=origin
range=("refs/remotes/$remote/main...HEAD")
if ! git rev-parse --verify -q "refs/remotes/$remote/main" >/dev/null; then
    # grep without -q: with pipefail, -q exiting early would make the writer
    # fail with SIGPIPE and turn a match into a failed pipeline
    if git for-each-ref --format='%(refname)' "refs/remotes/$remote" |
        grep -vxF "refs/remotes/$remote/HEAD" >/dev/null; then
        echo "$remote has no main branch: replace main in this hook with" >&2
        echo "the base branch (e.g. master), then push again." >&2
        exit 1
    fi
    # No remote-tracking branches: use the empty tree only if the remote has none
    heads=$(git ls-remote --heads "$remote") ||
        { echo "Cannot reach $remote to check its branches." >&2; exit 1; }
    if [ -n "$heads" ]; then
        echo "$remote has branches that are not fetched: git fetch $remote, then" >&2
        echo "push again." >&2
        exit 1
    fi
    range=("$(git hash-object -t tree /dev/null)" HEAD)
fi
if ! changes=$(set -o pipefail
        git diff --text --no-color --no-ext-diff --no-textconv "${range[@]}" -U0 |
        tr -d '\000'); then
    echo "Cannot diff against $remote/main: fetch it and the missing history" >&2
    echo "(e.g. git fetch --unshallow $remote), then push again." >&2
    exit 1
fi
added=$(printf '%s\n' "$changes" |
    LC_ALL=C awk '/^diff --git /{h=0} /^@@/{h=1} h') ||
    { echo "console.log check NOT run: awk failed. Push aborted." >&2; exit 1; }
printf '%s\n' "$added" | LC_ALL=C grep -E '^\+.*console\.log' >/dev/null
# grep exits 0 on a match, 1 on no match, and above 1 on an error
case ${PIPESTATUS[1]} in
    0) echo "Remove console.log statements before pushing." >&2; exit 1 ;;
    1) ;;
    *) echo "console.log check NOT run: grep failed. Push aborted." >&2; exit 1 ;;
esac
```
