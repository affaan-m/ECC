#!/usr/bin/env node
'use strict';

const { isHookEnabled } = require('../lib/hook-flags');
const { readStdinRaw } = require('./hook-input');
const {
  buildPostToolUseAdditionalContext,
  buildPreToolUseAdditionalContext,
  combineAdditionalContext,
} = require('./pretooluse-visible-output');

const { run: runBlockNoVerify } = require('./block-no-verify');
const {
  run: runAutoTmuxDev,
  mayRunChildProcess: autoTmuxDevMayRunChildProcess,
} = require('./auto-tmux-dev');
const { run: runTmuxReminder } = require('./pre-bash-tmux-reminder');
const { run: runGitPushReminder } = require('./pre-bash-git-push-reminder');
const {
  run: runCommitQuality,
  mayRunChildProcess: commitQualityMayRunChildProcess,
} = require('./pre-bash-commit-quality');
const { run: runGateGuard } = require('./gateguard-fact-force');
const { run: runBlockDestructiveOps } = require('./block-destructive-ops');
const { run: runCommandLog } = require('./post-bash-command-log');
const { run: runPrCreated } = require('./post-bash-pr-created');
const { run: runBuildComplete } = require('./post-bash-build-complete');

const MAX_STDIN = 1024 * 1024;

const NEVER = () => false;

// mayRunChildProcess(command) says whether a hook can start a child process
// (git, a linter, `which`) for that command. A caller that runs this pipeline
// in-process cannot interrupt such synchronous work, so preBashMayBlock()
// routes those commands to a supervised child. A hook that does not declare
// mayRunChildProcess is treated as possibly blocking.
const PRE_BASH_HOOKS = [
  {
    id: 'pre:bash:block-no-verify',
    profiles: 'minimal,standard,strict',
    run: rawInput => runBlockNoVerify(rawInput),
    mayRunChildProcess: NEVER,
  },
  {
    id: 'pre:bash:block-destructive-ops',
    profiles: 'minimal,standard,strict',
    run: rawInput => runBlockDestructiveOps(rawInput),
    mayRunChildProcess: NEVER,
  },
  {
    id: 'pre:bash:tmux-reminder',
    profiles: 'strict',
    run: rawInput => runTmuxReminder(rawInput),
    mayRunChildProcess: NEVER,
  },
  {
    id: 'pre:bash:git-push-reminder',
    profiles: 'strict',
    run: rawInput => runGitPushReminder(rawInput),
    mayRunChildProcess: NEVER,
  },
  {
    id: 'pre:bash:commit-quality',
    profiles: 'strict',
    run: rawInput => runCommitQuality(rawInput),
    mayRunChildProcess: command => commitQualityMayRunChildProcess(command),
  },
  {
    id: 'pre:bash:gateguard-fact-force',
    profiles: 'standard,strict',
    run: rawInput => runGateGuard(rawInput),
    mayRunChildProcess: NEVER,
  },
  // Safety checks must inspect the original command before a shell wrapper
  // changes the text that their classifiers see.
  {
    id: 'pre:bash:auto-tmux-dev',
    run: rawInput => runAutoTmuxDev(rawInput),
    mayRunChildProcess: command => autoTmuxDevMayRunChildProcess(command),
  },
];

const POST_BASH_HOOKS = [
  {
    id: 'post:bash:command-log-audit',
    run: rawInput => runCommandLog(rawInput, 'audit'),
  },
  {
    id: 'post:bash:command-log-cost',
    run: rawInput => runCommandLog(rawInput, 'cost'),
  },
  {
    id: 'post:bash:pr-created',
    profiles: 'standard,strict',
    run: rawInput => runPrCreated(rawInput),
  },
  {
    id: 'post:bash:build-complete',
    profiles: 'standard,strict',
    run: rawInput => runBuildComplete(rawInput),
  },
];

function normalizeHookResult(previousRaw, output) {
  if (typeof output === 'string' || Buffer.isBuffer(output)) {
    return {
      raw: String(output),
      stderr: '',
      exitCode: 0,
    };
  }

  if (output && typeof output === 'object') {
    const nextRaw = Object.prototype.hasOwnProperty.call(output, 'additionalContext')
      ? previousRaw
      : Object.prototype.hasOwnProperty.call(output, 'stdout')
      ? String(output.stdout ?? '')
      : !Number.isInteger(output.exitCode) || output.exitCode === 0
        ? previousRaw
        : '';

    return {
      raw: nextRaw,
      stderr: typeof output.stderr === 'string' ? output.stderr : '',
      additionalContext: output.additionalContext,
      exitCode: Number.isInteger(output.exitCode) ? output.exitCode : 0,
    };
  }

  return {
    raw: previousRaw,
    stderr: '',
    exitCode: 0,
  };
}

/**
 * True when hook stdout is a PreToolUse `deny` decision. GateGuard and other
 * hooks deny by writing that JSON to stdout at exit code 0, so the dispatcher
 * must recognise it as a decision rather than as pass-through output.
 */
function isPermissionDeny(raw) {
  if (typeof raw !== 'string' || !raw.includes('permissionDecision')) {
    return false;
  }
  try {
    const parsed = JSON.parse(raw);
    return Boolean(
      parsed
      && parsed.hookSpecificOutput
      && parsed.hookSpecificOutput.permissionDecision === 'deny'
    );
  } catch {
    return false;
  }
}

function runHooks(rawInput, hooks, buildAdditionalContext = buildPreToolUseAdditionalContext) {
  let currentRaw = rawInput;
  // Track whether a sub-hook deliberately produced stdout (a string or
  // {stdout}) versus currentRaw still being the untouched input event.
  // Echoing the unmodified input event back to stdout fails Claude Code's
  // hook-output JSON schema validation ("(root): Invalid input"), so in the
  // pass-through case we must emit nothing instead.
  let rawModified = false;
  let stderr = '';
  let additionalContext = '';

  for (const hook of hooks) {
    if (!isHookEnabled(hook.id, { profiles: hook.profiles })) {
      continue;
    }

    try {
      const result = normalizeHookResult(currentRaw, hook.run(currentRaw));
      if (result.raw !== currentRaw) {
        rawModified = true;
      }
      currentRaw = result.raw;
      if (result.stderr) {
        stderr += result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`;
      }
      if (result.additionalContext) {
        additionalContext = combineAdditionalContext(additionalContext, result.additionalContext);
      }
      // A deny is a decision, not a note: stop here so neither a later hook
      // nor an earlier hook's advisory additionalContext can replace it.
      if (result.exitCode === 0 && rawModified && isPermissionDeny(currentRaw)) {
        return {
          output: currentRaw,
          stderr,
          additionalContext,
          exitCode: 0,
        };
      }
      if (result.exitCode !== 0) {
        return {
          output: rawModified ? currentRaw : '',
          stderr,
          additionalContext,
          exitCode: result.exitCode,
        };
      }
    } catch (error) {
      stderr += `[Hook] ${hook.id} failed: ${error.message}\n`;
    }
  }

  return {
    output: additionalContext
      ? buildAdditionalContext(additionalContext)
      : rawModified
        ? currentRaw
        : '',
    raw: currentRaw,
    stderr,
    additionalContext,
    exitCode: 0,
  };
}

function parseToolInput(raw) {
  try {
    const event = JSON.parse(raw);
    return event && typeof event.tool_input === 'object' ? event.tool_input : null;
  } catch {
    return null;
  }
}

// Claude Code reads a PreToolUse command rewrite only from
// hookSpecificOutput.updatedInput; echoing the modified input event is
// rejected by the hook-output schema. Compare tool_input rather than raw text,
// because re-serializing the event (e.g. dropping a trailing newline) is not a
// rewrite.
function toPreToolUseOutput(rawInput, result) {
  if (result.exitCode !== 0) return { ...result, output: '' };
  if (!result.output || isPermissionDeny(result.output)) return result;
  const original = parseToolInput(rawInput);
  const rewritten = parseToolInput(result.raw);
  if (!rewritten) return result;
  if (JSON.stringify(original) === JSON.stringify(rewritten)) {
    return result.additionalContext ? result : { ...result, output: '' };
  }
  const hookSpecificOutput = {
    hookEventName: 'PreToolUse',
    updatedInput: rewritten,
    ...(result.additionalContext ? { additionalContext: result.additionalContext } : {}),
  };
  return { ...result, output: JSON.stringify({ hookSpecificOutput }) };
}

/**
 * True when an enabled pre-Bash hook may start a child process for this
 * payload. Conservative: an unparseable payload, a non-string command or a
 * hook without mayRunChildProcess counts as possibly blocking. Every hook
 * that runs before auto-tmux-dev sees the original command, and auto-tmux-dev
 * itself checks the original, so the predicates see what the hooks will see.
 */
function preBashMayBlock(rawInput) {
  let command;
  try {
    const input = JSON.parse(rawInput);
    command = (input && input.tool_input && input.tool_input.command) || '';
  } catch {
    return true;
  }
  if (typeof command !== 'string') {
    return true;
  }
  return PRE_BASH_HOOKS.some(hook =>
    isHookEnabled(hook.id, { profiles: hook.profiles })
    && (typeof hook.mayRunChildProcess !== 'function' || hook.mayRunChildProcess(command)));
}

function runPreBash(rawInput) {
  return toPreToolUseOutput(rawInput, runHooks(rawInput, PRE_BASH_HOOKS));
}

function runPostBash(rawInput) {
  return runHooks(rawInput, POST_BASH_HOOKS, buildPostToolUseAdditionalContext);
}

async function main() {
  const mode = process.argv[2];
  // The shared reader also settles on close and on an idle deadline, so a
  // parent that never closes stdin cannot hang the dispatcher (#3665).
  const { raw, truncated } = await readStdinRaw(process.stdin, { maxStdin: MAX_STDIN });
  if (truncated) {
    // Safety hooks cannot inspect a partial request, so pre-Bash fails closed.
    // Post-Bash has nothing left to block and must not echo a partial payload.
    const blocking = mode !== 'post';
    process.stderr.write(
      `[Hook] incomplete stdin for bash-hook-dispatcher ${blocking ? 'pre' : 'post'}; ` +
        (blocking ? 'blocking because safety checks require the complete request\n' : 'skipping post-Bash hooks\n')
    );
    process.exit(blocking ? 2 : 0);
  }

  const result = mode === 'post'
    ? runPostBash(raw)
    : runPreBash(raw);

  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.stdout.write(result.output);
  process.exit(result.exitCode);
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`[Hook] bash-hook-dispatcher failed: ${error.message}\n`);
    process.exit(0);
  });
}

module.exports = {
  PRE_BASH_HOOKS,
  POST_BASH_HOOKS,
  preBashMayBlock,
  runPreBash,
  runPostBash,
};
