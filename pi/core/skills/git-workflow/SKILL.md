---
name: git-workflow
description: Git workflow patterns including branching strategies, commit conventions, keeping history clean and readable, tidying local commits before merging, merge vs rebase, conflict resolution, and collaborative development best practices for teams of all sizes. Use when choosing a branching strategy, writing commit conventions, cleaning up history before a pull request, deciding merge versus rebase, or resolving conflicts.
metadata:
  origin: ECC
---

# Git Workflow Patterns

Best practices for Git version control, branching strategies, and collaborative development.

## When to Activate

- Setting up Git workflow for a new project
- Deciding on branching strategy (GitFlow, trunk-based, GitHub flow)
- Writing commit messages and PR descriptions
- Resolving merge conflicts
- Managing releases and version tags
- Onboarding new team members to Git practices

## Branching Strategies

### GitHub Flow (Simple, Recommended for Most)

Best for continuous deployment and small-to-medium teams.

```
main (protected, always deployable)
  │
  ├── feature/user-auth      → PR → merge to main
  ├── feature/payment-flow   → PR → merge to main
  └── fix/login-bug          → PR → merge to main
```

**Rules:**
- `main` is always deployable
- Create feature branches from `main`
- Open Pull Request when ready for review
- After approval and CI passes, merge to `main`
- Deploy immediately after merge

### Trunk-Based Development (High-Velocity Teams)

Best for teams with strong CI/CD and feature flags.

```
main (trunk)
  │
  ├── short-lived feature (1-2 days max)
  ├── short-lived feature
  └── short-lived feature
```

**Rules:**
- Everyone commits to `main` or very short-lived branches
- Feature flags hide incomplete work
- CI must pass before merge
- Deploy multiple times per day

### GitFlow (Complex, Release-Cycle Driven)

Best for scheduled releases and enterprise projects.

```
main (production releases)
  │
  └── develop (integration branch)
        │
        ├── feature/user-auth
        ├── feature/payment
        │
        ├── release/1.0.0    → merge to main and develop
        │
        └── hotfix/critical  → merge to main and develop
```

**Rules:**
- `main` contains production-ready code only
- `develop` is the integration branch
- Feature branches from `develop`, merge back to `develop`
- Release branches from `develop`, merge to `main` and `develop`
- Hotfix branches from `main`, merge to both `main` and `develop`

### When to Use Which

| Strategy | Team Size | Release Cadence | Best For |
|----------|-----------|-----------------|----------|
| GitHub Flow | Any | Continuous | SaaS, web apps, startups |
| Trunk-Based | 5+ experienced | Multiple/day | High-velocity teams, feature flags |
| GitFlow | 10+ | Scheduled | Enterprise, regulated industries |

## Commit Messages

### Conventional Commits Format

```
<type>(<scope>): <subject>

[optional body]

[optional footer(s)]
```

### Types

| Type | Use For | Example |
|------|---------|---------|
| `feat` | New feature | `feat(auth): add OAuth2 login` |
| `fix` | Bug fix | `fix(api): handle null response in user endpoint` |
| `docs` | Documentation | `docs(readme): update installation instructions` |
| `style` | Formatting, no code change | `style: fix indentation in login component` |
| `refactor` | Code refactoring | `refactor(db): extract connection pool to module` |
| `test` | Adding/updating tests | `test(auth): add unit tests for token validation` |
| `chore` | Maintenance tasks | `chore(deps): update dependencies` |
| `perf` | Performance improvement | `perf(query): add index to users table` |
| `ci` | CI/CD changes | `ci: add PostgreSQL service to test workflow` |
| `revert` | Revert previous commit | `revert: revert "feat(auth): add OAuth2 login"` |

### Good vs Bad Examples

```
# BAD: Vague, no context
git commit -m "fixed stuff"
git commit -m "updates"
git commit -m "WIP"

# GOOD: Clear, specific, explains why
git commit -m "fix(api): retry requests on 503 Service Unavailable

The external API occasionally returns 503 errors during peak hours.
Added exponential backoff retry logic with max 3 attempts.

Closes #123"
```

### Commit Message Template

Create `.gitmessage` in repo root:

```
# <type>(<scope>): <subject>
# # Types: feat, fix, docs, style, refactor, test, chore, perf, ci, revert
# Scope: api, ui, db, auth, etc.
# Subject: imperative mood, no period, max 50 chars
#
# [optional body] - explain why, not what
# [optional footer] - Breaking changes, closes #issue
```

Enable with: `git config commit.template .gitmessage`

## Merge vs Rebase

### Merge (Preserves History)

```bash
# Creates a merge commit
git checkout main
git merge feature/user-auth

# Result:
# *   merge commit
# |\
# | * feature commits
# |/
# * main commits
```

**Use when:**
- Merging feature branches into `main`
- You want to preserve exact history
- Multiple people worked on the branch
- The branch has been pushed and others may have based work on it

### Rebase (Linear History)

```bash
# Rewrites feature commits onto target branch
git checkout feature/user-auth
git rebase main

# Result:
# * feature commits (rewritten)
# * main commits
```

**Use when:**
- Updating your local feature branch with latest `main`
- You want a linear, clean history
- The branch is local-only (not pushed)
- You're the only one working on the branch

### Rebase Workflow

```bash
# Update feature branch with latest main (before PR)
git checkout feature/user-auth
git fetch origin
git rebase origin/main

# Fix any conflicts
# Tests should still pass

# Force push (only if you're the only contributor)
git push --force-with-lease origin feature/user-auth
```

### When NOT to Rebase

```
# NEVER rebase branches that:
- Have been pushed to a shared repository
- Other people have based work on
- Are protected branches (main, develop)
- Are already merged

# Why: Rebase rewrites history, breaking others' work
```

## Pull Request Workflow

### PR Title Format

```
<type>(<scope>): <description>

Examples:
feat(auth): add SSO support for enterprise users
fix(api): resolve race condition in order processing
docs(api): add OpenAPI specification for v2 endpoints
```

### PR Description Template

```markdown
## What

Brief description of what this PR does.

## Why

Explain the motivation and context.

## How

Key implementation details worth highlighting.

## Testing

- [ ] Unit tests added/updated
- [ ] Integration tests added/updated
- [ ] Manual testing performed

## Screenshots (if applicable)

Before/after screenshots for UI changes.

## Checklist

- [ ] Code follows project style guidelines
- [ ] Self-review completed
- [ ] Comments added for complex logic
- [ ] Documentation updated
- [ ] No new warnings introduced
- [ ] Tests pass locally
- [ ] Related issues linked

Closes #123
```

### Code Review Checklist

**For Reviewers:**

- [ ] Does the code solve the stated problem?
- [ ] Are there any edge cases not handled?
- [ ] Is the code readable and maintainable?
- [ ] Are there sufficient tests?
- [ ] Are there security concerns?
- [ ] Is the commit history clean (squashed if needed)?

**For Authors:**

- [ ] Self-review completed before requesting review
- [ ] CI passes (tests, lint, typecheck)
- [ ] PR size is reasonable (<500 lines ideal)
- [ ] Related to a single feature/fix
- [ ] Description clearly explains the change

## Conflict Resolution

### Identify Conflicts

```bash
# Check for conflicts before merge (needs a clean working tree)
git checkout main
git merge feature/user-auth --no-commit --no-ff

# If conflicts, Git will show:
# CONFLICT (content): Merge conflict in src/auth/login.ts
# Automatic merge failed; fix conflicts and then commit the result.

# If this was only a check, back out (the merge above stays in progress otherwise):
git merge --abort

# Git 2.38+: test the merge without touching the working tree or index
git merge-tree --write-tree main feature/user-auth  # exit status 1 = conflicts
```

### Resolve Conflicts

```bash
# See conflicted files
git status

# View conflict markers in file
# <<<<<<< HEAD
# content from main
# =======
# content from feature branch
# >>>>>>> feature/user-auth

# Option 1: Manual resolution
# Edit file, remove markers, keep correct content

# Option 2: Use merge tool
git mergetool

# Option 3: Accept one side (discards the other side's changes to that file)
git checkout --ours src/auth/login.ts    # Keep main version
git checkout --theirs src/auth/login.ts  # Keep feature version
# During a rebase the sides are swapped: --ours is the branch being rebased
# onto (main), --theirs is your commit being replayed.

# After resolving, stage and continue
git add src/auth/login.ts
git commit                # during a merge
# git rebase --continue   # during a rebase
```

### Conflict Prevention Strategies

```bash
# 1. Keep feature branches small and short-lived
# 2. Rebase frequently onto main
git checkout feature/user-auth
git fetch origin
git rebase origin/main

# 3. Communicate with team about touching shared files
# 4. Use feature flags instead of long-lived branches
# 5. Review and merge PRs promptly
```

## Branch Management

### Naming Conventions

```
# Feature branches
feature/user-authentication
feature/JIRA-123-payment-integration

# Bug fixes
fix/login-redirect-loop
fix/456-null-pointer-exception

# Hotfixes (production issues)
hotfix/critical-security-patch
hotfix/database-connection-leak

# Releases
release/1.2.0
release/2024-01-hotfix

# Experiments/POCs
experiment/new-caching-strategy
poc/graphql-migration
```

### Branch Cleanup

```bash
# List local branches already merged into main, and review the list
# (--no-column: with column.ui=always the names would come out in columns;
# lstrip=2: refname:short gives heads/x when a tag x also exists)
git branch --no-column --merged main --format='%(refname:lstrip=2)' | grep -vxE 'main|master|develop'
# Then delete the branches you checked, by name
git branch -d <branch> [<branch>...]
# (A `grep -v main` filter also skips any branch whose name merely
# contains "main", such as feature/domain-model.)

# Delete remote-tracking references for deleted remote branches
git fetch -p

# Delete local branch
git branch -d feature/user-auth  # Safe delete (only if merged)
# Force delete. It also deletes the branch's reflog, so unmerged commits may
# not be recoverable: note the tip first (git rev-parse feature/user-auth)
# or keep a backup (git branch backup/user-auth feature/user-auth)
git branch -D feature/user-auth

# Delete remote branch
git push origin --delete feature/user-auth
```

### Stash Workflow

```bash
# Save work in progress
git stash push -m "WIP: user authentication"

# List stashes
git stash list

# Apply most recent stash
git stash pop

# Apply specific stash
git stash apply stash@{2}

# Drop stash
git stash drop stash@{0}
```

## Release Management

### Semantic Versioning

```
MAJOR.MINOR.PATCH

MAJOR: Breaking changes
MINOR: New features, backward compatible
PATCH: Bug fixes, backward compatible

Examples:
1.0.0 → 1.0.1 (patch: bug fix)
1.0.1 → 1.1.0 (minor: new feature)
1.1.0 → 2.0.0 (major: breaking change)
```

### Creating Releases

```bash
# Create annotated tag
git tag -a v1.2.0 -m "Release v1.2.0

Features:
- Add user authentication
- Implement password reset

Fixes:
- Resolve login redirect issue

Breaking Changes:
- None"

# Push tag to remote
git push origin v1.2.0

# List tags
git tag -l

# Delete tag
git tag -d v1.2.0
git push origin --delete v1.2.0
```

### Changelog Generation

```bash
# Generate changelog from commits
git log v1.1.0..v1.2.0 --oneline --no-merges

# Or use conventional-changelog (v8+, installed as a dev dependency; the old
# conventional-changelog-cli package is deprecated). --no-install (deprecated
# alias of --no) stops npx from downloading and running a package that is not
# installed. Run it after bumping the version in package.json and before
# creating the release tag: it writes the section for that version and updates
# the input file in place.
npx --no-install conventional-changelog -i CHANGELOG.md
```

## Git Configuration

### Essential Configs

```bash
# User identity
git config --global user.name "Your Name"
git config --global user.email "your@email.com"

# Default branch name
git config --global init.defaultBranch main

# Pull behavior (rebase instead of merge)
git config --global pull.rebase true

# Push behavior (push current branch only)
git config --global push.default current

# Typo correction: suggest the command and ask before running it
# (`1`/`true` runs the guessed command immediately; older Git versions wait
# 0.1 s with `1` and reject `true`).
# `prompt` needs Git 2.34+; older versions reject it, so use `0` (only suggest) there.
git config --global help.autocorrect prompt

# Better diff algorithm
git config --global diff.algorithm histogram

# Color output
git config --global color.ui auto
```

### Useful Aliases

```bash
# Add to ~/.gitconfig
[alias]
    co = checkout
    br = branch
    ci = commit
    st = status
    unstage = reset HEAD --
    last = log -1 HEAD
    visual = log --oneline --graph --all
    amend = commit --amend --no-edit
    wip = commit -m "WIP"
    undo = reset --soft HEAD~1
    contributors = shortlog -sn
```

### Gitignore Patterns

```gitignore
# Dependencies
node_modules/
vendor/

# Build outputs
dist/
build/
*.o
*.exe

# Environment files
.env
.env.local
.env.*.local

# IDE
.idea/
.vscode/
*.swp
*.swo

# OS files
.DS_Store
Thumbs.db

# Logs
*.log
logs/

# Test coverage
coverage/

# Cache
.cache/
*.tsbuildinfo
```

## Common Workflows

### Starting a New Feature

```bash
# 1. Update main branch
git checkout main
git pull origin main

# 2. Create feature branch
git checkout -b feature/user-auth

# 3. Make changes and commit
git add .
git commit -m "feat(auth): implement OAuth2 login"

# 4. Push to remote
git push -u origin feature/user-auth

# 5. Create Pull Request on GitHub/GitLab
```

### Updating a PR with New Changes

```bash
# 1. Make additional changes
git add .
git commit -m "feat(auth): add error handling"

# 2. Push updates
git push origin feature/user-auth
```

### Syncing Fork with Upstream

```bash
# 1. Add upstream remote (once)
git remote add upstream https://github.com/original/repo.git

# 2. Fetch upstream
git fetch upstream

# 3. Merge upstream/main into your main
git checkout main
git merge upstream/main

# 4. Push to your fork
git push origin main
```

### Undoing Mistakes

```bash
# Undo last commit (keep changes)
git reset --soft HEAD~1

# Undo last commit (discard changes) - DESTRUCTIVE: also discards all
# uncommitted changes in the working tree; check `git status` first
git reset --hard HEAD~1

# Undo last commit pushed to remote
git revert HEAD
git push origin main

# Undo specific file changes
git checkout HEAD -- path/to/file

# Fix last commit message
git commit --amend -m "New message"

# Add forgotten file to last commit
git add forgotten-file
git commit --amend --no-edit
```

## Git Hooks

### Pre-Commit Hook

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
pattern='(password|passwd|secret|token|api[_-]?key)[a-z0-9_.-]*[]"'\'']*[[:space:]]*(:=?|=>?)'
q='["'\'']'
envread='"?(process[.]env[.][a-z0-9_]+|(os[.]environ|env)[[]'"$q"'[a-z0-9_]+'"$q"'[]]|(os[.]getenv|os[.]environ[.]get|env[.]fetch)[(]'"$q"'[a-z0-9_]+'"$q"'[)]|[$][{][a-z0-9_]+[}]|[$][a-z_][a-z0-9_]*)"?'
key='^[[:space:]]*'"$q"'?[a-z_][a-z0-9_.-]*'"$q"'?[[:space:]]*(:=?|=)'
found=0
# Stop if git cannot list the staged files, rather than check nothing
git diff --cached --name-only >/dev/null ||
    { echo "Secret check NOT run: git diff failed." >&2; exit 1; }
# --name-status -z gives the status, then the path (old and new path for R)
while IFS= read -r -d '' st && IFS= read -r -d '' f; do
    paths=("$f")
    case $st in R*) IFS= read -r -d '' f; paths+=("$f") ;; esac
    if git --literal-pathspecs diff --cached -M --text --no-color --no-ext-diff --no-textconv -U0 -- "${paths[@]}" |
        LC_ALL=C awk -v p="$pattern" -v e="$envread" -v k="$key" '/^diff --git /{h=0} /^@@/{h=1}
            h && /^\+/ { n = split(tolower($(0)), s, /[;,][[:space:]]+/)
                for (i = 1; i <= n; i++) {
                    if (i == n || s[i + 1] ~ k)
                        sub(p "[[:space:]]*" e "[[:space:]]*[;,]?[[:space:]]*$", "", s[i])
                    if (s[i] ~ p) m = 1
                } }
            END { exit !m }'; then
        [ "$found" -eq 0 ] && echo "Possible secret detected in:" >&2
        printf '  %s\n' "$f" >&2
        found=1
    fi
done < <(git diff --cached -M --name-status -z --diff-filter=ACMRT)
if [ "$found" -ne 0 ]; then
    # False positive: rename the variable, or check the diff and use --no-verify.
    echo "Commit aborted." >&2
    exit 1
fi
```

### Pre-Push Hook

```bash
#!/bin/bash
# .git/hooks/pre-push

# Run full test suite
npm run test:all || exit 1

# Check for console.log statements added on this branch (removed lines and
# uncommitted changes do not count). awk skips each file's header, up to its
# first @@, so a file named e.g. console.log.ts does not match by its name.
# If origin has no branch at all (first push to an empty remote) everything in
# HEAD is checked, against the empty tree; if it has branches but no main, the
# push is blocked until the hook names the base branch. A failed diff (e.g. no
# merge base in a shallow clone) blocks the push instead of passing it unchecked.
# --text: a file marked -diff or binary in gitattributes is checked too; NUL
# bytes are dropped (bash cannot hold them in a variable) and awk and grep run
# with LC_ALL=C, so a line with non-UTF-8 bytes is still matched.
range=(origin/main...HEAD)
if ! git rev-parse --verify -q refs/remotes/origin/main >/dev/null; then
    # grep without -q: with pipefail, -q exiting early would make the writer
    # fail with SIGPIPE and turn a match into a failed pipeline
    if git for-each-ref --format='%(refname)' refs/remotes/origin |
        grep -vx refs/remotes/origin/HEAD >/dev/null; then
        echo "origin has no main branch: replace origin/main in this hook with" >&2
        echo "the base branch (e.g. origin/master), then push again." >&2
        exit 1
    fi
    # No remote-tracking branches: use the empty tree only if origin has none
    heads=$(git ls-remote --heads origin) ||
        { echo "Cannot reach origin to check its branches." >&2; exit 1; }
    if [ -n "$heads" ]; then
        echo "origin has branches that are not fetched: git fetch origin, then" >&2
        echo "push again." >&2
        exit 1
    fi
    range=("$(git hash-object -t tree /dev/null)" HEAD)
fi
if ! changes=$(set -o pipefail
        git diff --text --no-color --no-ext-diff --no-textconv "${range[@]}" -U0 |
        tr -d '\000'); then
    echo "Cannot diff against origin/main: fetch it and the missing history" >&2
    echo "(e.g. git fetch --unshallow origin), then push again." >&2
    exit 1
fi
if printf '%s\n' "$changes" |
    LC_ALL=C awk '/^diff --git /{h=0} /^@@/{h=1} h' |
    LC_ALL=C grep -E '^\+.*console\.log' >/dev/null; then
    echo "Remove console.log statements before pushing." >&2
    exit 1
fi
```

## Anti-Patterns

```
# BAD: Committing directly to main
git checkout main
git commit -m "fix bug"

# GOOD: Use feature branches and PRs

# BAD: Committing secrets
git add .env  # Contains API keys

# GOOD: Add to .gitignore, use environment variables

# BAD: Giant PRs (1000+ lines)
# GOOD: Break into smaller, focused PRs

# BAD: "Update" commit messages
git commit -m "update"
git commit -m "fix"

# GOOD: Descriptive messages
git commit -m "fix(auth): resolve redirect loop after login"

# BAD: Rewriting public history
git push --force origin main

# GOOD: Use revert for public branches
git revert HEAD

# BAD: Long-lived feature branches (weeks/months)
# GOOD: Keep branches short (days), rebase frequently

# BAD: Committing generated files
git add dist/
git add node_modules/

# GOOD: Add to .gitignore
```

## Quick Reference

| Task | Command |
|------|---------|
| Create branch | `git checkout -b feature/name` |
| Switch branch | `git checkout branch-name` |
| Delete branch | `git branch -d branch-name` |
| Merge branch | `git merge branch-name` |
| Rebase branch | `git rebase main` |
| View history | `git log --oneline --graph` |
| View changes | `git diff` |
| Stage changes | `git add .` or `git add -p` |
| Commit | `git commit -m "message"` |
| Push | `git push origin branch-name` |
| Pull | `git pull origin branch-name` |
| Stash | `git stash push -m "message"` |
| Undo last commit | `git reset --soft HEAD~1` |
| Revert commit | `git revert HEAD` |
