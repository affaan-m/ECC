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
      'safe-install.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci --ignore-scripts\n          npm install --ignore-scripts\n          npm i --ignore-scripts\n          pnpm install --ignore-scripts --no-frozen-lockfile\n          pnpm i --ignore-scripts\n          yarn install --mode=skip-build\n          bun install --ignore-scripts\n          bun i --ignore-scripts\n`,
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

  if (test('rejects npm install/i and pnpm i/bun i with lifecycle scripts enabled', () => {
    const result = runValidator({
      'unsafe-install-aliases.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm install\n          npm i\n          pnpm i\n          bun i\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to fail on script-running install aliases');
    assert.strictEqual((result.stderr.match(/: npm install must include --ignore-scripts/g) || []).length, 2, result.stderr);
    assert.match(result.stderr, /pnpm install must include --ignore-scripts/);
    assert.match(result.stderr, /bun install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('flags unguarded npm ci before a guarded npm ci on the same line', () => {
    const result = runValidator({
      'unsafe-chained-install.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci && npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected validator to flag the first unguarded npm ci');
    assert.strictEqual((result.stderr.match(/npm ci must include --ignore-scripts/g) || []).length, 1, result.stderr);
  })) passed++; else failed++;

  if (test('rejects checkout when persist-credentials: false is only commented out', () => {
    const result = runValidator({
      'unsafe-commented-persist.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          # persist-credentials: false\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected commented persist-credentials to be ignored');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
    assert.match(result.stderr, /unsafe-commented-persist\.yml:10 /);
  })) passed++; else failed++;

  if (test('rejects checkout when persist-credentials: false is not on its own YAML key line', () => {
    const result = runValidator({
      'unsafe-inline-persist.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          note: "persist-credentials: false"\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected non-key persist-credentials line to be ignored');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  if (test('rejects npm ci when --ignore-scripts is only in a trailing comment', () => {
    const result = runValidator({
      'unsafe-commented-scripts.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci # --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected trailing comment flag not to satisfy npm ci guard');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /unsafe-commented-scripts\.yml:8 /);
  })) passed++; else failed++;

  if (test('rejects npm audit when signatures verification is only commented out', () => {
    const result = runValidator({
      'unsafe-commented-signatures.yml': `name: Unsafe\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          # npm audit signatures\n          npm audit --audit-level=high\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected commented npm audit signatures not to satisfy audit gate');
    assert.match(result.stderr, /npm audit must also verify registry signatures/);
  })) passed++; else failed++;

  if (test('rejects pull_request_target checkout with deeper block-scalar bullet before with.ref', () => {
    const result = runValidator({
      'unsafe-checkout-block-scalar.yml': `name: Unsafe\non:\n  pull_request_target:\njobs:\n  inspect:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        env:\n          NOTE: |\n            - bullet\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected deeper - bullet not to split checkout step');
    assert.match(result.stderr, /pull_request_target must not checkout an untrusted pull_request head ref\/repository/);
    assert.match(result.stderr, /pull_request\.head\.sha/);
  })) passed++; else failed++;

  if (test('closes checkout step at job boundary so later job keys do not satisfy checks', () => {
    const result = runValidator({
      'unsafe-job-boundary.yml': `name: Unsafe\non:\n  workflow_dispatch:\npermissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n  other:\n    persist-credentials: false\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected checkout block not to absorb later job header lines');
    assert.match(result.stderr, /write permissions must disable checkout credential persistence/);
  })) passed++; else failed++;

  // `echo` is a harmless stub here: `build#tag` / `build\#tag` / "#literal" are
  // literal shell words, so `; npm ci` still executes an unguarded install.
  if (test('keeps checking npm ci after literal, escaped, and quoted hashes', () => {
    const result = runValidator({
      'unsafe-literal-hash.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo build#tag; npm ci\n          echo build\\#tag; npm ci\n          echo "#literal"; npm ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected npm ci after literal hashes to be flagged');
    assert.strictEqual((result.stderr.match(/: npm ci must include --ignore-scripts/g) || []).length, 3, result.stderr);
    assert.match(result.stderr, /unsafe-literal-hash\.yml:9 /);
  })) passed++; else failed++;

  if (test('rejects YAML single-quoted run value whose shell comment hides --ignore-scripts', () => {
    const result = runValidator({
      'unsafe-yaml-single-comment.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: 'npm ci # --ignore-scripts'\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected shell comment inside YAML quote to be ignored');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /unsafe-yaml-single-comment\.yml:8 /);
  })) passed++; else failed++;

  if (test('rejects YAML double-quoted run value whose shell comment hides --ignore-scripts', () => {
    const result = runValidator({
      'unsafe-yaml-double-comment.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "npm ci # --ignore-scripts"\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected shell comment inside YAML double quote to be ignored');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /unsafe-yaml-double-comment\.yml:8 /);
  })) passed++; else failed++;

  if (test('rejects YAML double-quoted run value with escaped quoted hash before npm ci', () => {
    const result = runValidator({
      'unsafe-yaml-escaped-hash.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "echo \\"#literal\\"; npm ci"\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected npm ci after an escaped quoted hash to be flagged');
    assert.match(result.stderr, /npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows guarded YAML-quoted run values', () => {
    const result = runValidator({
      'safe-yaml-quoted.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: 'npm ci --ignore-scripts'\n      - run: "npm install --ignore-scripts"\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  // Quoted/escaped arguments are harmless stand-ins showing semicolons inside
  // quoted words are not shell command separators.
  if (test('allows guarded installs with quoted or escaped command separators', () => {
    const result = runValidator({
      'safe-quoted-separators.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci --cache '/tmp/npm;cache' --ignore-scripts\n          npm ci --cache "/tmp/npm;cache" --ignore-scripts\n          npm ci --cache /tmp/npm\\;cache --ignore-scripts\n          npm ci 'x; npm ci' --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('flags unguarded installs before quoted separators and later guarded commands', () => {
    const result = runValidator({
      'unsafe-quoted-separators.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm ci --cache '/tmp/npm;cache' && npm ci --ignore-scripts\n          npm ci --cache /tmp/npm\\;cache && npm install --ignore-scripts\n          npm ci 'x; npm ci'\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected unguarded installs to be flagged');
    assert.strictEqual((result.stderr.match(/: npm ci must include --ignore-scripts/g) || []).length, 3, result.stderr);
  })) passed++; else failed++;

  if (test('rejects unguarded installs in folded and indented block scalars', () => {
    const result = runValidator({
      'unsafe-block-scalars.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >-\n          npm\n          ci\n      - run: |2\n          npm install\n      - run: >2-\n          npm\n          ci\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected block-scalar installs to be flagged');
    assert.strictEqual((result.stderr.match(/: npm ci must include --ignore-scripts/g) || []).length, 2, result.stderr);
    assert.match(result.stderr, /: npm install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows guarded installs in folded and indented block scalars', () => {
    const result = runValidator({
      'safe-block-scalars.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >- # folded command\n          npm\n          ci --ignore-scripts\n      - run: |2\n          npm ci --ignore-scripts\n      - run: >2-\n          npm install\n          --ignore-scripts\n      - run: |-\n          pnpm i --ignore-scripts\n      - run: >+\n          bun i --ignore-scripts\n      - run: |+\n          npm ci --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects unguarded installs under quoted run keys', () => {
    const result = runValidator({
      'unsafe-quoted-run-key.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - "run": npm ci\n      - 'run': npm install\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected quoted run keys to be inspected');
    assert.match(result.stderr, /: npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /: npm install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows guarded installs under quoted run keys', () => {
    const result = runValidator({
      'safe-quoted-run-key.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - "run": npm ci --ignore-scripts\n      - 'run': npm install --ignore-scripts\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects unguarded installs in flow-style steps', () => {
    const result = runValidator({
      'unsafe-flow-steps.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - {run: 'npm ci'}\n      - {name: install, run: "npm install"}\n      - {"run": 'pnpm i'}\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected flow-style step run values to be inspected');
    assert.match(result.stderr, /: npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /: npm install must include --ignore-scripts/);
    assert.match(result.stderr, /: pnpm install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows guarded installs in flow-style steps', () => {
    const result = runValidator({
      'safe-flow-steps.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - {run: 'npm ci --ignore-scripts'}\n      - {name: install, run: "npm install --ignore-scripts"}\n      - {"run": 'pnpm i --ignore-scripts'}\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects folded run value when --ignore-scripts is inside a shell comment', () => {
    const result = runValidator({
      'unsafe-folded-comment.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >-\n          npm ci # note\n          --ignore-scripts\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected folded comment flag to be rejected');
    assert.match(result.stderr, /: npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows folded run value when guard precedes a shell comment', () => {
    const result = runValidator({
      'safe-folded-comment.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >-\n          npm ci --ignore-scripts # note\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects installs in multiline plain and quoted run scalars', () => {
    const result = runValidator({
      'unsafe-multiline-runs.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm\n          ci\n      - run: "npm\n          ci"\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected multiline run installs to be flagged');
    assert.strictEqual((result.stderr.match(/: npm ci must include --ignore-scripts/g) || []).length, 2, result.stderr);
  })) passed++; else failed++;

  if (test('allows guarded installs in multiline plain and quoted run scalars', () => {
    const result = runValidator({
      'safe-multiline-runs.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm\n          ci --ignore-scripts\n      - run: "npm\n          ci --ignore-scripts"\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects installs in flow-style job steps array', () => {
    const result = runValidator({
      'unsafe-flow-job.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: [{run: 'npm ci'}]\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected flow-style job steps run to be flagged');
    assert.match(result.stderr, /: npm ci must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows guarded installs in flow-style job steps array', () => {
    const result = runValidator({
      'safe-flow-job.yml': `name: Safe\non:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: [{run: 'npm ci --ignore-scripts'}]\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects unguarded nested installs in quoted execution sources', () => {
    const result = runValidator({
      'unsafe-quoted-exec.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash -c 'npm ci'\n      - run: sh -c "npm ci"\n      - run: printf '%s\\n' 'npm ci' | bash\n      - run: eval 'npm ci'\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected quoted execution sources to be inspected');
    assert.strictEqual((result.stderr.match(/: npm ci must include --ignore-scripts/g) || []).length, 4, result.stderr);
  })) passed++; else failed++;

  if (test('allows guarded nested installs in quoted execution sources', () => {
    const result = runValidator({
      'safe-quoted-exec.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash -c 'npm ci --ignore-scripts'\n      - run: sh -c "npm install --ignore-scripts"\n      - run: printf '%s\\n' 'npm ci --ignore-scripts' | bash\n      - run: eval 'npm ci --ignore-scripts'\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('allows plain quoted printed data without shell execution', () => {
    const result = runValidator({
      'safe-printed-data.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo 'npm ci'\n      - run: printf '%s\\n' 'npm ci'\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects unguarded installs behind command wrappers', () => {
    const result = runValidator({
      'unsafe-wrapped-exec.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: env bash -c 'npm ci'\n      - run: env VAR=1 bash -c "npm ci"\n      - run: command bash -c 'npm install'\n      - run: time bash -c 'pnpm i'\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected wrapped execution sources to be inspected');
    assert.strictEqual((result.stderr.match(/: npm ci must include --ignore-scripts/g) || []).length, 2, result.stderr);
    assert.match(result.stderr, /: npm install must include --ignore-scripts/);
    assert.match(result.stderr, /: pnpm install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows guarded installs behind command wrappers', () => {
    const result = runValidator({
      'safe-wrapped-exec.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: env bash -c 'npm ci --ignore-scripts'\n      - run: env VAR=1 bash -c "npm ci --ignore-scripts"\n      - run: command bash -c 'npm install --ignore-scripts'\n      - run: time bash -c 'pnpm i --ignore-scripts'\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('rejects unguarded command substitutions inside double quotes', () => {
    const result = runValidator({
      'unsafe-substitutions.yml': `name: Unsafe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "$(npm ci)"\n      - run: echo "\`npm install\`"\n      - run: echo $(pnpm i)\n      - run: echo "$(echo $(bun i))"\n`,
    });
    assert.notStrictEqual(result.status, 0, 'Expected command substitutions to be inspected');
    assert.match(result.stderr, /: npm ci must include --ignore-scripts/);
    assert.match(result.stderr, /: npm install must include --ignore-scripts/);
    assert.match(result.stderr, /: pnpm install must include --ignore-scripts/);
    assert.match(result.stderr, /: bun install must include --ignore-scripts/);
  })) passed++; else failed++;

  if (test('allows guarded command substitutions inside double quotes', () => {
    const result = runValidator({
      'safe-substitutions.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "$(npm ci --ignore-scripts)"\n      - run: echo "\`npm install --ignore-scripts\`"\n      - run: echo $(pnpm i --ignore-scripts)\n      - run: echo "$(echo $(bun i --ignore-scripts))"\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  if (test('allows single-quoted substitutions and plain double-quoted data', () => {
    const result = runValidator({
      'safe-quoted-data.yml': `name: Safe\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo '$(npm ci)'\n      - run: echo '\`npm ci\`'\n      - run: echo "npm ci"\n      - run: printf '%s\\n' "npm install"\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  })) passed++; else failed++;

  console.log(`\nPassed: ${passed}`);
  console.log(`Failed: ${failed}`);

  process.exit(failed > 0 ? 1 : 0);
}

run();
