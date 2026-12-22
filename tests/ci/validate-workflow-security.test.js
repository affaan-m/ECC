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

function checkCase(name, files, expectFailure, pattern) {
  return test(name, () => {
    const result = runValidator(files);
    if (expectFailure) {
      assert.notStrictEqual(result.status, 0, 'Expected validator to fail');
      if (pattern) assert.match(result.stderr, pattern);
      return;
    }
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  });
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

  // Regression coverage for review findings: shell escape/quote/comment
  // handling, YAML quoted run commands, token-aware flags, and checkout
  // mapping parsing.

  if (test('rejects active install after an escaped space keeps # literal in a run block', () => {
    const result = runValidator({
      'unsafe-escaped-space-hash.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo \\ #; npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when escaped space keeps # literal before npm ci');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects quoted YAML run command whose --ignore-scripts is a shell comment', () => {
    const result = runValidator({
      'unsafe-quoted-yaml-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "npm ci # --ignore-scripts"\n      - run: 'npm install # --ignore-scripts'\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on quoted YAML commands with commented flags');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /npm install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects quoted YAML run command whose npm audit signatures is a shell comment', () => {
    const result = runValidator({
      'unsafe-quoted-yaml-audit.yml': `name: Unsafe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "npm audit --audit-level=high # npm audit signatures"\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on quoted YAML audit with commented signatures');
    assert.match(result.stderr, /npm audit must also verify registry signatures/);
  })) passed++; else failed++;

  if (test('allows quoted YAML run commands with real mitigations', () => {
    const result = runValidator({
      'safe-quoted-yaml.yml': `name: Safe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "npm ci --ignore-scripts"\n      - run: 'npm audit signatures'\n      - run: "npm audit --audit-level=high"\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects write-scoped checkout when persist-credentials: false appears inside env block scalar', () => {
    const result = runValidator({
      'unsafe-checkout-env-scalar-persist.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        env:\n          NOTE: |\n            - bullet\n            persist-credentials: false\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when persist-credentials: false is only env scalar text');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  if (test('rejects write-scoped checkout when with: mapping only appears inside scalar text', () => {
    const result = runValidator({
      'unsafe-checkout-scalar-with.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        env:\n          NOTE: |\n            - bullet\n            with:\n              persist-credentials: false\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when with: mapping is only scalar text');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  if (test('allows checkout with real with.persist-credentials: false after scalar-like text', () => {
    const result = runValidator({
      'safe-checkout-with-persist.yml': `name: Safe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        env:\n          NOTE: |\n            - bullet\n            persist-credentials: true\n        with:\n          ref: main\n          persist-credentials: false\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('allows guarded installs with quoted separators in arguments', () => {
    const result = runValidator({
      'safe-quoted-separator-install.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci --prefix="a&b" --ignore-scripts\n          npm ci --prefix 'packages/a&b' --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects unguarded install after multiline double-quoted shell string', () => {
    const result = runValidator({
      'unsafe-multiline-quote-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo "first\n           # literal"; npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when a multiline shell quote hides a comment-looking line');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects unguarded install after partial-word double quote in run block', () => {
    const result = runValidator({
      'unsafe-partial-word-quote-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo prefix" # literal"; npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when a shell quote opens mid-word');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects unguarded install after ANSI-C quoted comment text in run block', () => {
    const result = runValidator({
      'unsafe-ansi-c-quote-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo $' # literal'; npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when ANSI-C quoting hides comment-looking text');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects install flags with =false across package managers', () => {
    const result = runValidator({
      'unsafe-flag-assignment-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci --ignore-scripts=false\n          npm install --ignore-scripts=false\n          npm i --ignore-scripts=false\n          pnpm install --ignore-scripts=false\n          pnpm i --ignore-scripts=false\n          yarn install --mode=skip-build=false\n          bun install --ignore-scripts=false\n          bun i --ignore-scripts=false\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when flags use =false');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /npm install must include --ignore-scripts/);
    assert.match(result.stderr, /npm i must include --ignore-scripts/);
    assert.match(result.stderr, /pnpm install must include --ignore-scripts/);
    assert.match(result.stderr, /pnpm i must include --ignore-scripts/);
    assert.match(result.stderr, /yarn install must use --mode=skip-build/);
    assert.match(result.stderr, /bun install must include --ignore-scripts/);
    assert.match(result.stderr, /bun i must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects install commands when the flag only appears inside quoted arguments', () => {
    const result = runValidator({
      'unsafe-quoted-flag-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci "x --ignore-scripts"\n          npm install 'x --ignore-scripts'\n          npm i "x --ignore-scripts"\n          pnpm install "x --ignore-scripts"\n          pnpm i "x --ignore-scripts"\n          yarn install "x --mode=skip-build"\n          bun install "x --ignore-scripts"\n          bun i "x --ignore-scripts"\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when the flag is only quoted argument text');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /npm install must include --ignore-scripts/);
    assert.match(result.stderr, /npm i must include --ignore-scripts/);
    assert.match(result.stderr, /pnpm install must include --ignore-scripts/);
    assert.match(result.stderr, /pnpm i must include --ignore-scripts/);
    assert.match(result.stderr, /yarn install must use --mode=skip-build/);
    assert.match(result.stderr, /bun install must include --ignore-scripts/);
    assert.match(result.stderr, /bun i must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows npm ci when --ignore-scripts is passed as a real token or via command substitution', () => {
    const result = runValidator({
      'safe-flag-token.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci --ignore-scripts\n          npm ci "--ignore-scripts"\n          npm ci $(echo --ignore-scripts)\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  // Regression coverage for review round 3: YAML scalar semantics, flow
  // mappings/quoted keys, shell nested execution, heredocs, executable action
  // script inputs, and diagnostic line mapping.

  if (test('rejects unguarded install in a multiline plain run scalar continuation', () => {
    const result = runValidator({
      'unsafe-plain-continuation.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo start &&\n          npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on continued plain run scalar');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects unguarded install in a multiline quoted run scalar', () => {
    const result = runValidator({
      'unsafe-quoted-continuation.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "echo safe;\n          npm ci"\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on continued quoted run scalar');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('rejects install after folded scalar comment when next line is more indented', () => {
    const result = runValidator({
      'unsafe-folded-comment.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >\n          # explanation\n            npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail when folded scalar keeps newline before more-indented npm ci');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('keeps folded more-indented commands separate from prior flag', () => {
    const result = runValidator({
      'unsafe-folded-commands.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >\n          npm ci --ignore-scripts\n            npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on separate more-indented folded command');
    const matches = (result.stderr || '').match(/npm ci must include --ignore-scripts/g) || [];
    assert.strictEqual(matches.length, 1, `Expected exactly 1 violation, got ${matches.length}: ${result.stderr}`);
  })) passed++; else failed++;

  if (test('allows equally indented folded comment line that folds into one comment', () => {
    const result = runValidator({
      'safe-folded-comment.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >\n          # explanation\n          npm ci\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects run commands in flow mappings and quoted keys', () => {
    const result = runValidator({
      'unsafe-yaml-mapping-forms.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - {run: npm ci}\n      - "run": npm install\n      - "run": |\n          pnpm install\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on flow mapping / quoted run keys');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /npm install must include --ignore-scripts/);
    assert.match(result.stderr, /pnpm install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('strips permissions comment after a plain scalar containing a literal quote', () => {
    const result = runValidator({
      'unsafe-plain-quote.yml': `name: Say "hello\npermissions: write-all # release\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to detect write-all even after an unbalanced plain quote');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  if (test('rejects flow with values that impersonate persist-credentials: false', () => {
    const variants = [
      "{path: 'x, persist-credentials: false, y'}",
      '{path: "x,persist-credentials: false,", persist-credentials: true}',
      '{path: "x, \\"persist-credentials\\": false", persist-credentials: true}',
      "{path: 'it''s, persist-credentials: false', persist-credentials: true}",
      '{nested: {path: "x, persist-credentials: false"}, persist-credentials: true}',
    ];
    for (const withValue of variants) {
      const result = runValidator({
        'unsafe-flow-with-impersonation.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with: ${withValue}\n      - run: npm ci --ignore-scripts\n`,
      });
      assert.notStrictEqual(result.status, 0, `Expected validator to fail for with: ${withValue}`);
      assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
    }
  })) passed++; else failed++;

  if (test('allows flow with real persist-credentials: false alongside lookalike values', () => {
    const result = runValidator({
      'safe-flow-with-persist.yml': `name: Safe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with: {path: "x, persist-credentials: true, y", persist-credentials: false}\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects unguarded installs inside shell substitutions, backticks, and bash -c', () => {
    const result = runValidator({
      'unsafe-nested-install.yml': 'name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo $(npm ci)\n          echo "$(npm ci)"\n          echo `npm ci`\n          echo "`npm ci`"\n          bash -c "npm ci"\n          sh -c "npm ci"\n',
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on nested shell commands');
    const matches = (result.stderr || '').match(/npm ci must include --ignore-scripts/g) || [];
    assert.strictEqual(matches.length, 6, `Expected 6 nested violations, got ${matches.length}: ${result.stderr}`);
  })) passed++; else failed++;

  if (test('allows quoted command text and guarded nested shell commands', () => {
    const result = runValidator({
      'safe-nested-install.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo "npm ci"\n          echo '$(npm ci)'\n          echo "$(npm ci --ignore-scripts)"\n          echo \`npm ci --ignore-scripts\`\n          bash -c "npm ci --ignore-scripts"\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects install after a heredoc body containing an unbalanced quote', () => {
    const result = runValidator({
      'unsafe-heredoc-quote.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          cat <<'EOF'\n          "\n          EOF\n          npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on npm ci after heredoc body');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('ignores install text inside heredoc bodies', () => {
    const result = runValidator({
      'safe-heredoc-body.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          cat <<'EOF'\n          npm ci\n          EOF\n          echo safe\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects unguarded install in actions/github-script script input', () => {
    const result = runValidator({
      'unsafe-github-script-install.yml': `name: Unsafe\non:\n  push:\njobs:\n  update:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/github-script@v9\n        with:\n          script: |\n            require('child_process').execSync('npm ci')\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on github-script execSync npm ci');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows guarded install in actions/github-script script input', () => {
    const result = runValidator({
      'safe-github-script-install.yml': `name: Safe\non:\n  push:\njobs:\n  update:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/github-script@v9\n        with:\n          script: |\n            require('child_process').execSync('npm ci --ignore-scripts')\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('maps folded run install diagnostics to the physical line', () => {
    const result = runValidator({
      'unsafe-folded-line.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >\n          echo safe;\n          npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on folded install');
    assert.match(result.stderr, /unsafe-folded-line\.yml:10\b/);
  })) passed++; else failed++;

  if (test('maps escaped quoted newline diagnostics to the physical line', () => {
    const result = runValidator({
      'unsafe-escaped-newline-line.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "echo safe\\nnpm ci"\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on quoted escaped-newline install');
    assert.match(result.stderr, /unsafe-escaped-newline-line\.yml:8\b/);
  })) passed++; else failed++;

  if (test('maps folded npm audit diagnostics to the physical line', () => {
    const result = runValidator({
      'unsafe-folded-audit-line.yml': `name: Unsafe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >\n          echo safe;\n          npm audit --audit-level=high\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on folded npm audit');
    assert.match(result.stderr, /unsafe-folded-audit-line\.yml:10\b/);
    assert.match(result.stderr, /npm audit must also verify registry signatures/);
  })) passed++; else failed++;

  if (checkCase(
    'rejects unguarded install in heredoc body passed to a shell',
    { 'unsafe-heredoc-shell.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          bash <<'EOF'\n          npm ci\n          EOF\n` },
    true,
    /npm ci must include --ignore-scripts/,
  )) passed++; else failed++;
  if (checkCase(
    'rejects install substitution in an unquoted heredoc body',
    { 'unsafe-heredoc-expansion.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          cat <<EOF\n          $(npm ci)\n          EOF\n` },
    true,
    /npm ci must include --ignore-scripts/,
  )) passed++; else failed++;
  if (checkCase(
    'ignores command substitution text in a quoted heredoc body',
    { 'safe-heredoc-expansion.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          cat <<'EOF'\n          $(npm ci)\n          EOF\n` },
    false,
  )) passed++; else failed++;
  if (checkCase(
    'rejects install after a here-string operator',
    { 'unsafe-here-string.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          cat <<<"hello"\n          npm ci\n` },
    true,
    /npm ci must include --ignore-scripts/,
  )) passed++; else failed++;
  if (checkCase(
    'rejects outer install when substitution output is discarded',
    { 'unsafe-substitution-redirect.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci $(true; echo --ignore-scripts >/dev/null)\n` },
    true,
    /npm ci must include --ignore-scripts/,
  )) passed++; else failed++;
  if (checkCase(
    'rejects outer install when nested source only mentions the flag',
    { 'unsafe-substitution-source.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci $(\n            : --ignore-scripts\n          )\n` },
    true,
    /npm ci must include --ignore-scripts/,
  )) passed++; else failed++;
  if (checkCase(
    'ignores non-executable message strings in github-script inputs',
    { 'safe-github-script-messages.yml': `name: Safe\non:\n  push:\njobs:\n  update:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/github-script@v9\n        with:\n          script: |\n            console.log('npm ci')\n            console.log('npm audit signatures')\n` },
    false,
  )) passed++; else failed++;
  if (checkCase(
    'does not let github-script messages satisfy npm audit signatures',
    { 'unsafe-github-script-message-audit.yml': `name: Unsafe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n      - uses: actions/github-script@v9\n        with:\n          script: |\n            console.log('npm audit signatures')\n` },
    true,
    /npm audit must also verify registry signatures/,
  )) passed++; else failed++;
  if (checkCase(
    'rejects unguarded install from an aliased run value',
    { 'unsafe-aliased-install.yml': `name: Unsafe\non:\n  push:\nenv:\n  CMD: &cmd npm install\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: *cmd\n` },
    true,
    /npm install must include --ignore-scripts/,
  )) passed++; else failed++;
  if (checkCase(
    'allows guarded install from an aliased run value',
    { 'safe-aliased-install.yml': `name: Safe\non:\n  push:\nenv:\n  CMD: &cmd npm install --ignore-scripts\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: *cmd\n` },
    false,
  )) passed++; else failed++;
  if (checkCase(
    'rejects untrusted checkout from an aliased uses value',
    { 'unsafe-aliased-checkout.yml': `name: Unsafe\non:\n  pull_request_target:\nenv:\n  CHECKOUT: &chk actions/checkout@v4\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: *chk\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n` },
    true,
    /pull_request_target must not checkout an untrusted pull_request head ref/,
  )) passed++; else failed++;
  if (checkCase(
    'accepts persist-credentials: false through an aliased with mapping',
    { 'safe-aliased-with.yml': `name: Safe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with: &persist\n          persist-credentials: false\n      - uses: actions/checkout@v4\n        with: *persist\n      - run: npm ci --ignore-scripts\n` },
    false,
  )) passed++; else failed++;
  if (checkCase(
    'handles cyclic YAML aliases without recursion errors',
    { 'safe-cyclic-alias.yml': `name: Safe\non:\n  push:\ncustom: &a [*a]\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo safe\n` },
    false,
  )) passed++; else failed++;
  if (checkCase(
    'rejects untrusted checkout ref padded with whitespace',
    { 'unsafe-padded-ref.yml': `name: Unsafe\non:\n  pull_request_target:\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: " refs/pull/123/head "\n          persist-credentials: false\n` },
    true,
    /pull_request_target must not checkout an untrusted pull_request head ref/,
  )) passed++; else failed++;
  if (checkCase(
    'allows padded base checkout ref under pull_request_target',
    { 'safe-padded-base-ref.yml': `name: Safe\non:\n  pull_request_target:\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: " main "\n          persist-credentials: false\n` },
    false,
  )) passed++; else failed++;
  if (checkCase(
    'reports YAML parse failures as violations',
    { 'unsafe-invalid-yaml.yml': `name: Broken\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: [\n` },
    true,
    /workflow YAML must parse cleanly/,
  )) passed++; else failed++;
  if (checkCase(
    'allows valid GitHub Actions expressions through YAML parsing',
    { 'safe-expressions.yml': `name: Safe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    if: \${{ !cancelled() }}\n    steps:\n      - run: echo \${{ github.ref }}\n` },
    false,
  )) passed++; else failed++;

  const round5Result = require('./validate-workflow-security-round5').runRound5({ test, runValidator });
  passed += round5Result.passed; failed += round5Result.failed;
  console.log(`\nPassed: ${passed}`);
  console.log(`Failed: ${failed}`);

  process.exit(failed > 0 ? 1 : 0);
}

run();
