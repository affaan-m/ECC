'use strict';

/**
 * The agent-facing result envelope, ecc.result.v1, and fixed exit codes.
 *
 * Draft of the shared contract proposed for every `ecc` command. Agents read
 * `ok`, `error.code`, `error.retryable` and `next` instead of parsing prose.
 */

const SCHEMA = 'ecc.result.v1';

const EXIT = Object.freeze({
  OK: 0,
  CHECK_FAILED: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  HELD: 4,
  CONFLICT: 5,
});

class BusError extends Error {
  constructor(code, message, { exit = EXIT.CHECK_FAILED, retryable = false, data = null, next = [] } = {}) {
    super(message);
    this.code = code;
    this.exit = exit;
    this.retryable = retryable;
    this.data = data;
    this.next = next;
  }
}

function okResult(command, data, { warnings = [], next = [], exit = EXIT.OK } = {}) {
  return { schema: SCHEMA, ok: exit === EXIT.OK, command, data, warnings, error: null, next, exit };
}

function errorResult(command, error, warnings = []) {
  const isBus = error instanceof BusError;
  return {
    schema: SCHEMA,
    ok: false,
    command,
    data: isBus ? error.data : null,
    warnings,
    error: {
      code: isBus ? error.code : (error.code || 'internal_error'),
      message: error.message,
      retryable: isBus ? error.retryable : false,
    },
    next: isBus ? error.next : [],
    exit: isBus ? error.exit : EXIT.CHECK_FAILED,
  };
}

/** The envelope as printed: `exit` is conveyed by the process, not the JSON. */
function toJson(result) {
  const { exit: _exit, ...rest } = result;
  return JSON.stringify(rest, null, 2);
}

module.exports = { SCHEMA, EXIT, BusError, okResult, errorResult, toJson };
