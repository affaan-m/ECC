#!/usr/bin/env node
'use strict';

const { preBashMayBlock, runPreBash } = require('./bash-hook-dispatcher');
const { readStdinRaw, resolveMaxStdin } = require('./hook-input');
const { isHookEnabled } = require('../lib/hook-flags');

/**
 * Runs the pre-Bash dispatcher on an already-read payload and returns
 * { stdout, stderr, exitCode } without touching the process. The CLI below
 * and plugin-hook-bootstrap.js (in-process, one Node startup instead of two)
 * share it, so both paths make the same decision for the same input.
 */
function runEntry(raw, { truncated = false, maxStdin } = {}) {
  try {
    if (!isDispatcherEnabled()) {
      return { stdout: '', stderr: '', exitCode: 0 };
    }

    if (truncated) {
      return {
        stdout: '',
        stderr: `[Hook] stdin exceeded ${maxStdin} bytes for pre:bash:dispatcher; blocking because safety checks require the complete request\n`,
        exitCode: 2
      };
    }

    const result = runPreBash(raw);
    return { stdout: result.output, stderr: result.stderr || '', exitCode: result.exitCode };
  } catch (error) {
    return {
      stdout: '',
      stderr: `[Hook] pre-bash dispatcher failed: ${error.message}\n`,
      exitCode: 2
    };
  }
}

function isDispatcherEnabled() {
  return isHookEnabled('pre:bash:dispatcher', {
    profiles: 'minimal,standard,strict'
  });
}

/**
 * True when runEntry() may run synchronous child-process work (git, linters)
 * for this payload. An in-process caller cannot interrupt that work, so it
 * must run this entry in a supervised child process with a timeout instead.
 */
function needsSupervisedChild(raw, { truncated = false } = {}) {
  if (truncated || !isDispatcherEnabled()) {
    return false;
  }
  return preBashMayBlock(raw);
}

function main() {
  const maxStdin = resolveMaxStdin(process.env.ECC_HOOK_INPUT_MAX_BYTES, {
    writeDiagnostic: message => process.stderr.write(message)
  });

  return readStdinRaw(process.stdin, {
    maxStdin,
    truncated: /^(1|true|yes)$/i.test(
      String(process.env.ECC_HOOK_INPUT_TRUNCATED_UPSTREAM || '')
    )
  }).then(({ raw, truncated }) => {
    const result = runEntry(raw, { truncated, maxStdin });
    if (result.stderr) {
      process.stderr.write(result.stderr);
    }
    process.stdout.write(result.stdout);
    process.exitCode = result.exitCode;
  });
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`[Hook] pre-bash dispatcher failed: ${error.message}\n`);
    process.exitCode = 2;
  });
}

module.exports = { needsSupervisedChild, runEntry };
