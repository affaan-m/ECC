'use strict';

const { spawnSync } = require('node:child_process');

// Same pin and profile as verification-loop. In 0.5.20 only the final line
// reports both unit counts. Never use a test's output as the verdict.
const CHECK = [
  '--no-config', 'x', 'aqua:Mattbusel/throng@0.5.20', '--',
  'throng', 'check', '--repo', '.', '--profile', 'test'
];
const SUMMARY = /^(PASS|FAIL) test, (\d+) passed, (\d+) failed \((\d+) unit\(s\): (\d+) cached, (\d+) ran; (?:Hit|Partial|Ran)\) in \d+ ms; sandbox .+$/;

function runCheckpoint(args, env, spawn = spawnSync) {
  if (args.length !== 1 || args[0] !== '--reviewed-local-test') {
    return { status: 1, blocked: 'review local test and cache configuration first' };
  }
  if (env.THRONG_REMOTE_CACHE_URL) {
    return { status: 1, blocked: 'remote cache configured' };
  }
  const result = spawn('mise', CHECK, {
    encoding: 'utf8', env, shell: false, stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 1200000
  });
  if (result.error || result.status === null) {
    return { status: 1, blocked: 'check unavailable' };
  }
  const match = SUMMARY.exec(result.stdout.trimEnd().split(/\r?\n/).pop());
  const blocked = { status: result.status || 1, blocked: 'incomplete test evidence' };
  if (!match) return blocked;
  const counts = match.slice(2).map(Number);
  const [passed, failed, units, cached, executed] = counts;
  if (!counts.every(Number.isSafeInteger) || !units || units !== cached + executed ||
      !(passed + failed) || (result.status === 0 && (match[1] !== 'PASS' || failed))) {
    return blocked;
  }
  return { status: result.status, passed, failed, cached, executed };
}

if (require.main === module) {
  const report = runCheckpoint(process.argv.slice(2), process.env);
  process.stdout.write(JSON.stringify(report) + '\n');
  process.exitCode = report.status;
}

module.exports = { runCheckpoint };
