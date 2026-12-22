#!/usr/bin/env node
/**
 * Validate workflow security guardrails for privileged GitHub Actions events.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT_PATH = path.join(__dirname, '..', '..', 'scripts', 'ci', 'validate-workflow-security.js');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function runValidator(files) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-workflow-security-'));
  try {
    for (const [name, contents] of Object.entries(files)) {
      fs.writeFileSync(path.join(tempDir, name), contents);
    }

    return spawnSync('node', [SCRIPT_PATH], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ECC_WORKFLOWS_DIR: tempDir,
      },
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function run() {
  console.log('\n=== Testing workflow security validation ===\n');

  let passed = 0;
  let failed = 0;

  if (test('allows safe workflow_run workflow that only checks out the base repository', () => {
    const result = runValidator({
      'safe.yml': `name: Safe\non:\n  workflow_run:\n    workflows: ["CI"]\n    types: [completed]\njobs:\n  repair:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: echo safe\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects workflow_run checkout using github.event.workflow_run.head_branch', () => {
    const result = runValidator({
      'unsafe-workflow-run.yml': `name: Unsafe\non:\n  workflow_run:\n    workflows: ["CI"]\n    types: [completed]\njobs:\n  repair:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: \${{ github.event.workflow_run.head_branch }}\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail');
    assert.match(result.stderr, /workflow_run must not checkout an untrusted workflow_run head ref\/repository/);
    assert.match(result.stderr, /head_branch/);
  })) passed++; else failed++;

  if (test('rejects workflow_run checkout using github.event.workflow_run.head_repository.full_name', () => {
    const result = runValidator({
      'unsafe-repository.yml': `name: Unsafe\non:\n  workflow_run:\n    workflows: ["CI"]\n    types: [completed]\njobs:\n  repair:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          repository: \${{ github.event.workflow_run.head_repository.full_name }}\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail');
    assert.match(result.stderr, /head_repository\.full_name/);
  })) passed++; else failed++;

  if (test('rejects pull_request_target checkout using github.event.pull_request.head.sha', () => {
    const result = runValidator({
      'unsafe-pr-target.yml': `name: Unsafe\non:\n  pull_request_target:\n    branches: [main]\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail');
    assert.match(result.stderr, /pull_request_target must not checkout an untrusted pull_request head ref\/repository/);
    assert.match(result.stderr, /pull_request\.head\.sha/);
  })) passed++; else failed++;

  // Quoted action names are valid YAML. The checkout-step filter must still
  // inspect their `with.ref` values in privileged workflows.
  if (test('rejects pull_request_target checkout when uses is double-quoted', () => {
    const result = runValidator({
      'unsafe-double-quoted.yml': `name: Unsafe\non:\n  pull_request_target:\n    branches: [main]\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: "actions/checkout@v4"\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on double-quoted uses:');
    assert.match(result.stderr, /pull_request\.head\.sha/);
  })) passed++; else failed++;

  if (test('rejects pull_request_target checkout when uses is single-quoted', () => {
    const result = runValidator({
      'unsafe-single-quoted.yml': `name: Unsafe\non:\n  pull_request_target:\n    branches: [main]\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: 'actions/checkout@v4'\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on single-quoted uses:');
    assert.match(result.stderr, /pull_request\.head\.sha/);
  })) passed++; else failed++;

  // `refs/pull/<N>/{head,merge}` under `pull_request_target` is the canonical
  // privilege-escalation pattern that the standard `github.event.pull_request.head.*`
  // expression check did not cover. Either form pulls attacker-controlled code
  // into a privileged workflow.

  if (test('rejects pull_request_target checkout fetching refs/pull/N/merge', () => {
    const result = runValidator({
      'unsafe-pr-target-merge-ref.yml': `name: Unsafe\non:\n  pull_request_target:\n    types: [opened]\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: refs/pull/\${{ github.event.pull_request.number }}/merge\n          persist-credentials: false\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on refs/pull/N/merge under pull_request_target');
    assert.match(result.stderr, /pull_request_target must not checkout an untrusted pull_request head ref/);
  })) passed++; else failed++;

  if (test('rejects pull_request_target checkout fetching hardcoded refs/pull/N/head', () => {
    const result = runValidator({
      'unsafe-pr-target-head-ref.yml': `name: Unsafe\non:\n  pull_request_target:\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: refs/pull/123/head\n          persist-credentials: false\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on hardcoded refs/pull/N/head');
    assert.match(result.stderr, /pull_request_target must not checkout an untrusted pull_request head ref/);
  })) passed++; else failed++;

  if (test('allows pull_request_target checkout of the base ref (no with.ref)', () => {
    const result = runValidator({
      'safe-pr-target-base.yml': `name: Safe\non:\n  pull_request_target:\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false\n      - run: echo inspecting base\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  // When a checkout step matches both the expression-based rule
  // (`github.event.pull_request.head.sha`) and the refPattern fallback
  // (`refs/pull/...`), only one violation should be emitted — the
  // expression match is the more specific signal and printing both would
  // duplicate an otherwise identical ERROR line.

  if (test('emits a single violation when both expressionPattern and refPattern match the same step', () => {
    const result = runValidator({
      'unsafe-pr-target-both.yml': `name: Unsafe\non:\n  pull_request_target:\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: refs/pull/\${{ github.event.pull_request.head.sha }}/merge\n          persist-credentials: false\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail');
    // Count ERROR: lines for this rule's description. Should be exactly 1.
    const matches = (result.stderr || '').match(/ERROR:.*pull_request_target must not checkout an untrusted pull_request head ref/g) || [];
    assert.strictEqual(matches.length, 1, `Expected exactly 1 violation, got ${matches.length}: ${result.stderr}`);
  })) passed++; else failed++;

  if (test('rejects shared cache use in pull_request_target workflows', () => {
    const result = runValidator({
      'unsafe-pr-target-cache.yml': `name: Unsafe\non:\n  pull_request_target:\n    branches: [main]\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/cache@v5\n        with:\n          path: ~/.npm\n          key: cache\n      - run: echo inspect\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on pull_request_target cache use');
    assert.match(result.stderr, /pull_request_target workflows must not restore or save shared dependency caches/);
  })) passed++; else failed++;

  if (test('rejects dependency cache use in ordinary workflows', () => {
    const result = runValidator({
      'unsafe-cache.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/cache@v5\n        with:\n          path: ~/.npm\n          key: cache\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on actions/cache use');
    assert.match(result.stderr, /dependency caches are disabled during active supply-chain hardening/);
  })) passed++; else failed++;

  if (test('rejects npm ci without ignore-scripts in any workflow', () => {
    const result = runValidator({
      'unsafe-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on npm ci without --ignore-scripts');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows package-manager installs with lifecycle scripts disabled', () => {
    const result = runValidator({
      'safe-install.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci --ignore-scripts\n          pnpm install --ignore-scripts --no-frozen-lockfile\n          yarn install --mode=skip-build\n          bun install --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects pnpm, yarn, and bun installs that run lifecycle scripts', () => {
    const result = runValidator({
      'unsafe-matrix-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          pnpm install --no-frozen-lockfile\n          yarn install\n          bun install\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on script-running installs');
    assert.match(result.stderr, /pnpm install must include --ignore-scripts/);
    assert.match(result.stderr, /yarn install must use --mode=skip-build/);
    assert.match(result.stderr, /bun install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects checkout credential persistence in workflows with write permissions', () => {
    const result = runValidator({
      'unsafe-write-checkout.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on credential-persisting checkout');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  if (test('allows checkout with disabled credential persistence in workflows with write permissions', () => {
    const result = runValidator({
      'safe-write-checkout.yml': `name: Safe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  // `permissions: write-all` is GitHub Actions' shorthand for granting every
  // scope write access. The named-scope pattern only catches `contents: write`,
  // `issues: write`, etc., so workflows that opt into write-all were silently
  // exempted from the persist-credentials gate (the lifecycle-script gate
  // already fires unconditionally for every workflow). The tests below
  // exercise the persist-credentials path specifically — that's the gate the
  // WRITE_ALL_PATTERN OR-clause newly activates.

  if (test('rejects checkout credential persistence in workflows with permissions: write-all', () => {
    const result = runValidator({
      'unsafe-write-all-checkout.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions: write-all\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on write-all + credential-persisting checkout');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  // Quoted YAML forms (`"write-all"` and `'write-all'`) are valid YAML for the
  // same scalar value. Verify the WRITE_ALL_PATTERN regex covers them — without
  // the quote markers it silently slips the same persist-credentials gate.

  if (test('rejects double-quoted permissions: "write-all"', () => {
    const result = runValidator({
      'unsafe-write-all-double.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions: "write-all"\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on quoted write-all + credential-persisting checkout');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  if (test('rejects single-quoted permissions: \'write-all\'', () => {
    const result = runValidator({
      'unsafe-write-all-single.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions: 'write-all'\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on single-quoted write-all + credential-persisting checkout');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  if (test('allows compliant workflow with permissions: write-all (persist-credentials: false)', () => {
    const result = runValidator({
      'safe-write-all.yml': `name: Safe\non:\n  workflow_dispatch:\npermissions: write-all\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects actions/cache in workflows with id-token write', () => {
    const result = runValidator({
      'unsafe-oidc-cache.yml': `name: Unsafe\non:\n  push:\npermissions:\n  contents: read\njobs:\n  release:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      id-token: write\n    steps:\n      - uses: actions/cache@v5\n        with:\n          path: ~/.npm\n          key: cache\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on id-token workflow cache use');
    assert.match(result.stderr, /id-token: write must not restore or save shared dependency caches/);
  })) passed++; else failed++;

  if (test('rejects workflow-scoped id-token write', () => {
    const result = runValidator({
      'unsafe-workflow-oidc.yml': `name: Unsafe\non:\n  push:\npermissions:\n  contents: read\n  id-token: write\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on workflow-level id-token write');
    assert.match(result.stderr, /id-token: write must be scoped to a publish-only job/);
  })) passed++; else failed++;

  if (test('allows job-scoped id-token for publish-only jobs', () => {
    const result = runValidator({
      'safe-publish-oidc.yml': `name: Safe\non:\n  push:\npermissions:\n  contents: read\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write\n      id-token: write\n    steps:\n      - run: npm publish package.tgz --access public --provenance\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects npm audit without registry signature verification', () => {
    const result = runValidator({
      'unsafe-audit.yml': `name: Unsafe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when npm audit signatures is missing');
    assert.match(result.stderr, /npm audit must also verify registry signatures/);
  })) passed++; else failed++;

  if (test('allows npm audit when registry signatures are verified', () => {
    const result = runValidator({
      'safe-audit.yml': `name: Safe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm audit signatures\n          npm audit --audit-level=high\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  // Regression coverage for issue #3889: install aliases and shell command
  // separator boundaries.

  if (test('rejects npm install without --ignore-scripts', () => {
    const result = runValidator({
      'unsafe-npm-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm install\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on npm install without --ignore-scripts');
    assert.match(result.stderr, /npm install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects npm i, pnpm i, and bun i aliases without --ignore-scripts', () => {
    const result = runValidator({
      'unsafe-install-aliases.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm i\n          pnpm i\n          bun i\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on unguarded install aliases');
    assert.match(result.stderr, /npm i must include --ignore-scripts/);
    assert.match(result.stderr, /pnpm i must include --ignore-scripts/);
    assert.match(result.stderr, /bun i must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows install aliases that include --ignore-scripts in the same command', () => {
    const result = runValidator({
      'safe-install-aliases.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm install --ignore-scripts\n          npm i --ignore-scripts\n          pnpm i --ignore-scripts\n          bun i --ignore-scripts\n          npm install --global --ignore-scripts example@1.0.0\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects unguarded installs across shell separators on a shared line', () => {
    const result = runValidator({
      'unsafe-separator-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci && npm ci --ignore-scripts\n          npm ci ; npm ci --ignore-scripts\n          npm ci | npm ci --ignore-scripts\n          npm ci --ignore-scripts && npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on unguarded installs sharing a line with guarded commands');
    const matches = (result.stderr || '').match(/npm ci must include --ignore-scripts/g) || [];
    assert.strictEqual(matches.length, 4, `Expected exactly 4 violations, got ${matches.length}: ${result.stderr}`);
  })) passed++; else failed++;

  // Regression coverage for issue #3889: commented-out mitigations must not
  // satisfy security checks, and line numbers must stay aligned.

  if (test('rejects write-scoped checkout when persist-credentials: false is only commented out', () => {
    const result = runValidator({
      'unsafe-commented-persist.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        # persist-credentials: false\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when persist-credentials: false is commented out');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  if (test('allows persist-credentials: false on its own key line with a trailing comment', () => {
    const result = runValidator({
      'safe-persist-comment.yml': `name: Safe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false # keep token out of git config\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects npm ci when --ignore-scripts only appears in comments and preserves line numbers', () => {
    const result = runValidator({
      'unsafe-commented-install.yml': `name: Don't bypass\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      # npm ci --ignore-scripts\n      - run: npm ci # --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when --ignore-scripts is only in a comment');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /unsafe-commented-install\.yml:9\b/);
  })) passed++; else failed++;

  if (test('ignores fully commented-out install commands', () => {
    const result = runValidator({
      'safe-commented-install.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      # npm ci\n      - run: echo safe\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects npm audit when npm audit signatures is only in a full-line comment', () => {
    const result = runValidator({
      'unsafe-commented-audit.yml': `name: Unsafe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          # npm audit signatures\n          npm audit --audit-level=high\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when signature verification is commented out');
    assert.match(result.stderr, /npm audit must also verify registry signatures/);
  })) passed++; else failed++;

  if (test('rejects npm audit when npm audit signatures is only in a trailing comment', () => {
    const result = runValidator({
      'unsafe-inline-commented-audit.yml': `name: Unsafe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high # npm audit signatures\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when signature verification is only a trailing comment');
    assert.match(result.stderr, /npm audit must also verify registry signatures/);
  })) passed++; else failed++;

  // Regression coverage for issue #3889: checkout step boundaries must be
  // indentation-aware and close on dedented parent keys.

  if (test('rejects untrusted checkout ref when a deeper block-scalar bullet precedes with:', () => {
    const result = runValidator({
      'unsafe-checkout-block-scalar.yml': `name: Unsafe\non:\n  pull_request_target:\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        env:\n          NOTE: |\n            - bullet\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when checkout ref follows a deeper block-scalar bullet');
    assert.match(result.stderr, /pull_request_target must not checkout an untrusted pull_request head ref\/repository/);
    assert.match(result.stderr, /pull_request\.head\.sha/);
  })) passed++; else failed++;

  if (test('allows checkout with a deeper block-scalar bullet and persist-credentials: false', () => {
    const result = runValidator({
      'safe-checkout-block-scalar.yml': `name: Safe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        env:\n          NOTE: |\n            - bullet\n        with:\n          persist-credentials: false\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('does not let a later job header satisfy the previous checkout persist-credentials check', () => {
    const result = runValidator({
      'unsafe-checkout-bleed.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n  observe:\n    runs-on: ubuntu-latest\n    env:\n      persist-credentials: false\n    steps:\n      - run: echo safe\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when persist-credentials: false only appears in a later job');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  console.log(`\nPassed: ${passed}`);
  console.log(`Failed: ${failed}`);

  process.exit(failed > 0 ? 1 : 0);
}

run();
