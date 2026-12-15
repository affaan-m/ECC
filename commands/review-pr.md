---
description: Comprehensive PR review using specialized agents (code-reviewer, comment-analyzer, pr-test-analyzer, silent-failure-hunter, type-design-analyzer, code-simplifier). Use for a multi-agent PR review pass; for the adversarially-verified Workflow pass use /orch-review, and for the standalone step-by-step checklist review use /code-review.
---

Run a comprehensive multi-perspective review of a pull request.

## Usage

`/review-pr [PR-number-or-URL] [--focus=comments|tests|errors|types|code|simplify]`

If no PR is specified, review the current branch's PR. On GitLab, the argument is a merge request IID or URL. If no focus is specified, run the full review stack.

## Steps

1. Identify the PR:
   - If the argument is a URL, its host decides: a GitHub PR URL uses GitHub, a GitLab merge request URL uses GitLab
   - Otherwise (a number or no argument), use GitLab when the `origin` remote points to a GitLab host, and GitHub in every other case
   - GitHub: use `gh pr view` for details and changed files, and `gh pr diff` for the diff
   - GitLab: use `glab mr view` for details and `glab mr diff` for the diff
     - Support GitLab MR URLs only on the same host as `origin`. For a different host, stop before fetching and explain this limitation. Pass the requested IID or URL explicitly and bind both commands to its project with `--repo <project-url>`; do not fall back to another repository's MR with the same IID.
     - Read MR metadata as JSON (`glab mr view <iid> --repo <project-url> --output json`), recording `project_id`, `iid`, `sha`, `diff_refs.head_sha` and `changes_count`. Inspect `glab api --hostname <host> --paginate "projects/<project-id>/merge_requests/<iid>/diffs"` for all file entries, including `collapsed` and `too_large`; count total entries across all pages, not one page, and require that total to equal the numeric, uncapped `changes_count`.
     - If metadata is missing, capped, mismatched, any patch content is omitted, or any diff entry is `collapsed` or `too_large`, stop and report incomplete coverage instead of a complete-review verdict. Require `diff_refs.head_sha` to equal `sha`, then recheck the MR head after fetching; restart if it changed. Keep the user's checkout untouched.
2. Find project guidance:
   - look for `CLAUDE.md`, lint config, TypeScript config, repo conventions
3. Run specialized review agents:
   - give each agent the diff from step 1 as its review input; do not let an agent substitute local `git diff` output
   - `code-reviewer`
   - `comment-analyzer`
   - `pr-test-analyzer`
   - `silent-failure-hunter`
   - `type-design-analyzer`
   - `code-simplifier`
4. Aggregate results:
   - dedupe overlapping findings
   - rank by severity
5. Report findings grouped by severity

## Confidence Rule

Only report issues with confidence >= 80:

- Critical: bugs, security, data loss
- Important: missing tests, quality problems, style violations
- Advisory: suggestions only when explicitly requested
