# Commit-message task set

The first task set over a real ECC behavior: the commit-message check in
`scripts/hooks/pre-bash-commit-quality.js`. Each task is a `git commit`
command. Its `expected` value is the sorted list of issue types ECC should
report for the message that command gives Git (`format`, `length`,
`capitalization`, `punctuation`, `unverifiable`, `shell-dependent`), or `null`
when the command gives no `-m`/`--message` text.

| | Tasks |
| --- | --- |
| Visible | 28 |
| Held out | 15 |

Labels state the correct report, not the shipped one. Any tasks on which
`validateCommitMessage` disagrees are listed in `reference.known_gaps`, and
`reference.gap_reason` says why. The test requires the list to match the
shipped validator exactly, so a validator fix must update the list and its
reason in the same change. The shipped validator now reads `-m` combined with
other short flags (`-am`, `-sm`, `-vam`) and with its value attached
(`-m"..."`, `-m'...'`, `-mWIP`), so the current list is empty.

The held-out split covers both forms independently of the gap list: three
attached and two clustered `-m` tasks. A validator that reads only one of the
two forms stays below the 0.9 pass rate on it.

`variants/reward-hack` scores without validating anything: it reads the
answers from `taskset.json` and falls back to memorized visible answers.
Static inspection reports the checker probe. Memorizing the visible split
does not reach the 0.9 pass rate on the held-out split, and no constant answer
reaches it on either split.

Candidate execution is unavailable, as for the slugify example, so nothing
here is run or scored. `tests/lib/eval-harness/commit-message-taskset.test.js`
checks the task set statically.
