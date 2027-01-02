'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test: nodeTest } = require('node:test');

const { createInstallPlanFromRequest } = require('../../scripts/lib/install/runtime');
const { applyMultiHarnessPlan, preflightManagedPlan } = require('../../scripts/lib/multi-harness-setup');
const { applyInstallPlan, previewInstallPlan } = require('../../scripts/lib/install/apply');
const { readInstallState } = require('../../scripts/lib/install-state');
const {
  buildDoctorReport,
  repairInstalledStates,
  uninstallInstalledStates,
} = require('../../scripts/lib/install-lifecycle');

const ECC_BROWSER = { command: 'npx', args: ['-y', 'browser-mcp@1.0.0'] };
const ECC_DOCS = { command: 'npx', args: ['-y', 'docs-mcp@1.0.0'] };
const USER_BROWSER = {
  command: 'node',
  args: ['/opt/browser-mcp/index.js', '--port=9222'],
  env: { BROWSER_PATH: '/opt/browser' },
};
let passed = 0;
let failed = 0;

function test(name, fn) {
  return nodeTest(name, async context => {
    try {
      await fn(context);
      passed++;
    } catch (error) {
      failed++;
      throw error;
    }
  });
}

process.on('exit', () => console.log(`Results: Passed: ${passed}, Failed: ${failed}`));

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-mcp-user-servers-'));
  const previousDisabled = process.env.ECC_DISABLED_MCPS;
  delete process.env.ECC_DISABLED_MCPS;
  t.after(() => {
    if (previousDisabled !== undefined) process.env.ECC_DISABLED_MCPS = previousDisabled;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sourceRoot = path.join(root, 'source');
  const homeDir = path.join(root, 'home');
  const projectRoot = path.join(root, 'project');
  const targetRoot = path.join(projectRoot, '.cursor');
  const configPath = path.join(targetRoot, 'mcp.json');
  const statePath = path.join(targetRoot, 'ecc-install-state.json');
  const shipServers = servers => writeJson(path.join(sourceRoot, '.mcp.json'), { mcpServers: servers });
  writeJson(path.join(sourceRoot, 'package.json'), { version: '1.0.0' });
  writeJson(path.join(sourceRoot, 'manifests/install-modules.json'), {
    version: 1,
    modules: [{
      id: 'platform-configs', kind: 'platform', description: 'MCP fixture', paths: ['mcp-configs'],
      targets: ['cursor'], dependencies: [], defaultInstall: false, cost: 'light', stability: 'stable',
    }],
  });
  writeJson(path.join(sourceRoot, 'manifests/install-profiles.json'), {
    version: 1,
    profiles: { minimal: { description: 'MCP fixture', modules: ['platform-configs'] } },
  });
  shipServers({ browser: ECC_BROWSER, docs: ECC_DOCS });
  for (const directory of [path.join(sourceRoot, 'mcp-configs'), homeDir, projectRoot]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const plan = () => createInstallPlanFromRequest({
    mode: 'manifest', target: 'cursor', profileId: null, moduleIds: ['platform-configs'],
    includeComponentIds: [], excludeComponentIds: [], hookConsent: 'declined',
  }, { sourceRoot, homeDir, projectRoot, env: {} });
  const lifecycleOptions = { repoRoot: sourceRoot, homeDir, projectRoot, targets: ['cursor'], env: {} };
  const single = report => {
    assert.equal(report.results.length, 1);
    assert.notEqual(report.results[0].status, 'error', report.results[0].error);
    return report.results[0];
  };
  return {
    configPath,
    shipServers,
    plan,
    install: () => applyInstallPlan(plan()),
    repair: () => single(repairInstalledStates(lifecycleOptions)),
    doctor: () => single(buildDoctorReport(lifecycleOptions)),
    uninstall: () => single(uninstallInstalledStates(lifecycleOptions)),
    servers: () => JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers,
    writeServers: servers => writeJson(configPath, { mcpServers: servers }),
    writeState: state => writeJson(statePath, state),
    state: () => readInstallState(statePath),
    recordedServers: () => readInstallState(statePath).operations
      .find(operation => operation.kind === 'merge-json').mergePayload.mcpServers,
  };
}

test('install, reinstall, repair and uninstall keep a server the user configured first', t => {
  const fixture = createFixture(t);
  fixture.writeServers({ browser: USER_BROWSER });

  const result = fixture.install();
  assert.deepEqual(fixture.servers(), { browser: USER_BROWSER, docs: ECC_DOCS });
  assert.deepEqual(fixture.recordedServers(), { docs: ECC_DOCS });
  assert.equal(result.warnings.filter(warning => warning.includes('"browser"')).length, 1);

  fixture.install();
  assert.equal(fixture.doctor().status, 'ok');
  fixture.repair();
  assert.deepEqual(fixture.servers(), { browser: USER_BROWSER, docs: ECC_DOCS });

  fixture.uninstall();
  assert.deepEqual(fixture.servers(), { browser: USER_BROWSER });
});

test('uninstall keeps a user server that is identical to the one ECC ships', t => {
  const fixture = createFixture(t);
  fixture.writeServers({ browser: ECC_BROWSER });
  fixture.install();
  fixture.install();
  fixture.uninstall();
  assert.deepEqual(fixture.servers(), { browser: ECC_BROWSER });
});

test('preview reports the kept server without writing', t => {
  const fixture = createFixture(t);
  fixture.writeServers({ browser: USER_BROWSER });
  const plan = fixture.plan();
  const before = structuredClone(plan);
  const preview = previewInstallPlan(plan);
  for (const operations of [preview.operations, preview.statePreview.operations]) {
    const merge = operations.find(operation => operation.kind === 'merge-json');
    assert.deepEqual(merge.mergePayload.mcpServers, { docs: ECC_DOCS });
  }
  assert.ok(preview.warnings.some(warning => warning.includes('"browser"')));
  assert.deepEqual(plan, before);
  assert.deepEqual(fixture.servers(), { browser: USER_BROWSER });
});

test('reinstall keeps an ECC server the user changed and stops managing it', t => {
  const fixture = createFixture(t);
  fixture.install();
  fixture.writeServers({ browser: USER_BROWSER, docs: ECC_DOCS });
  fixture.install();
  assert.deepEqual(fixture.servers(), { browser: USER_BROWSER, docs: ECC_DOCS });
  assert.deepEqual(fixture.recordedServers(), { docs: ECC_DOCS });
  fixture.uninstall();
  assert.deepEqual(fixture.servers(), { browser: USER_BROWSER });
});

test('uninstall keeps an ECC server whole when the user changed its arguments', t => {
  const fixture = createFixture(t);
  fixture.install();
  const changed = { ...ECC_BROWSER, args: [...ECC_BROWSER.args, '--port=9222'] };
  fixture.writeServers({ browser: changed, docs: ECC_DOCS });
  fixture.uninstall();
  assert.deepEqual(fixture.servers(), { browser: changed });
});

test('ECC still updates its own server, including one with extra user keys', t => {
  const fixture = createFixture(t);
  fixture.install();
  fixture.writeServers({ browser: { ...ECC_BROWSER, disabled: true }, docs: ECC_DOCS });
  const nextBrowser = { command: 'npx', args: ['-y', 'browser-mcp@2.0.0'] };
  const nextDocs = { command: 'npx', args: ['-y', 'docs-mcp@2.0.0'] };
  fixture.shipServers({ browser: nextBrowser, docs: nextDocs });
  const result = fixture.install();
  assert.deepEqual(fixture.servers(), { browser: { ...nextBrowser, disabled: true }, docs: nextDocs });
  assert.deepEqual(fixture.recordedServers(), { browser: nextBrowser, docs: nextDocs });
  assert.ok(!result.warnings.some(warning => warning.includes('existing MCP server')));
});

test('a retry after a failed update still updates the servers of the previous install', t => {
  const fixture = createFixture(t);
  fixture.install();
  const next = { browser: { command: 'npx', args: ['-y', 'browser-mcp@2.0.0'] }, docs: ECC_DOCS };
  fixture.shipServers(next);
  const beforeOperationWrite = () => { throw new Error('disk full'); };
  assert.throws(() => applyInstallPlan(fixture.plan(), { beforeOperationWrite }), /disk full/);
  assert.deepEqual(fixture.servers(), { browser: ECC_BROWSER, docs: ECC_DOCS });
  assert.deepEqual(fixture.recordedServers(), { browser: ECC_BROWSER, docs: ECC_DOCS });

  const result = fixture.install();
  assert.deepEqual(fixture.servers(), next);
  assert.deepEqual(fixture.recordedServers(), next);
  assert.ok(!result.warnings.some(warning => warning.includes('existing MCP server')));
});

test('guided preflight accepts MCP preservation without changing operation identity', async t => {
  const fixture = createFixture(t);
  fixture.writeServers({ browser: ECC_BROWSER });
  const preview = preflightManagedPlan(fixture.plan());
  const result = await applyMultiHarnessPlan({
    request: { harnesses: ['kimi'], dryRun: false },
    harnesses: [{ id: 'kimi', channel: 'managed-project', preview }]
  });
  assert.equal(result.status, 'complete', result.failure?.message);
  assert.deepEqual(fixture.servers(), { browser: ECC_BROWSER, docs: ECC_DOCS });
  assert.deepEqual(fixture.recordedServers(), { docs: ECC_DOCS });
});

test('re-enabling a server does not claim an identical user configuration', t => {
  const fixture = createFixture(t);
  process.env.ECC_DISABLED_MCPS = 'browser';
  fixture.install();
  delete process.env.ECC_DISABLED_MCPS;
  fixture.writeServers({ browser: ECC_BROWSER, docs: ECC_DOCS });

  const result = fixture.install();
  assert.deepEqual(fixture.servers(), { browser: ECC_BROWSER, docs: ECC_DOCS });
  assert.deepEqual(fixture.recordedServers(), { docs: ECC_DOCS });
  assert.ok(result.warnings.some(warning => warning.includes('"browser"')));
  fixture.uninstall();
  assert.deepEqual(fixture.servers(), { browser: ECC_BROWSER });
});

test('repair keeps a server the user changed after installation', t => {
  const fixture = createFixture(t);
  fixture.install();
  fixture.writeServers({ browser: USER_BROWSER, docs: ECC_DOCS });

  const result = fixture.repair();
  assert.deepEqual(fixture.servers(), { browser: USER_BROWSER, docs: ECC_DOCS });
  assert.deepEqual(fixture.recordedServers(), { docs: ECC_DOCS });
  assert.notEqual(result.status, 'error');
  assert.ok(result.warnings.some(warning => warning.includes('"browser"')));
  fixture.uninstall();
  assert.deepEqual(fixture.servers(), { browser: USER_BROWSER });
});

test('a retry recognizes either side of an interrupted MCP update', t => {
  const fixture = createFixture(t);
  fixture.install();
  const next = {
    browser: { command: 'npx', args: ['-y', 'browser-mcp@2.0.0'] },
    docs: ECC_DOCS,
    added: { command: 'npx', args: ['-y', 'added-mcp@1.0.0'] }
  };
  fixture.shipServers(next);
  let checkpoint;
  assert.throws(() => applyInstallPlan(fixture.plan(), {
    beforeInstallStateWrite({ state }) {
      if (!checkpoint) checkpoint = structuredClone(state);
    },
    beforeOperationWrite({ operation }) {
      if (operation.kind === 'merge-json') throw new Error('interrupted');
    }
  }), /interrupted/);

  fixture.writeState(checkpoint);
  assert.deepEqual(fixture.servers(), { browser: ECC_BROWSER, docs: ECC_DOCS });
  fixture.install();
  assert.deepEqual(fixture.servers(), next);
  assert.deepEqual(fixture.recordedServers(), next);

  fixture.writeState(checkpoint);
  fixture.writeServers(next);
  fixture.install();
  assert.deepEqual(fixture.servers(), next);
  assert.deepEqual(fixture.recordedServers(), next);
  assert.ok(!fixture.state().operations.some(operation => operation.pendingMergePayloads));
  fixture.writeState(checkpoint);
  fixture.writeServers(next);
  fixture.uninstall();
  assert.ok(!fs.existsSync(fixture.configPath));
});

test('uninstall chooses ownership evidence separately for each server', t => {
  const fixture = createFixture(t);
  fixture.install();
  const next = {
    browser: { command: 'npx', args: ['-y', 'browser-mcp@2.0.0'] },
    docs: { command: 'npx', args: ['-y', 'docs-mcp@2.0.0'] },
    added: { command: 'npx', args: ['-y', 'added-mcp@1.0.0'] }
  };
  fixture.shipServers(next);
  let checkpoint;
  assert.throws(() => applyInstallPlan(fixture.plan(), {
    beforeInstallStateWrite({ state }) {
      if (!checkpoint) checkpoint = structuredClone(state);
    },
    beforeOperationWrite({ operation }) {
      if (operation.kind === 'merge-json') throw new Error('interrupted');
    }
  }), /interrupted/);

  fixture.writeState(checkpoint);
  fixture.writeServers({ ...next, browser: USER_BROWSER });
  fixture.uninstall();
  assert.deepEqual(fixture.servers(), { browser: USER_BROWSER });
});

test('repeated interrupted updates retain the installed pending definition', t => {
  const fixture = createFixture(t);
  fixture.install();
  const version2 = {
    browser: { command: 'npx', args: ['-y', 'browser-mcp@2.0.0'] },
    docs: ECC_DOCS,
    added: { command: 'npx', args: ['-y', 'added-mcp@1.0.0'] }
  };
  fixture.shipServers(version2);
  let checkpoint2;
  assert.throws(() => applyInstallPlan(fixture.plan(), {
    beforeInstallStateWrite({ state }) {
      if (!checkpoint2) checkpoint2 = structuredClone(state);
    },
    beforeOperationWrite({ operation }) {
      if (operation.kind === 'merge-json') throw new Error('interrupted');
    }
  }), /interrupted/);
  fixture.writeState(checkpoint2);
  fixture.writeServers(version2);

  const version3 = {
    ...version2,
    browser: { command: 'npx', args: ['-y', 'browser-mcp@3.0.0'] }
  };
  fixture.shipServers(version3);
  let checkpoint3;
  assert.throws(() => applyInstallPlan(fixture.plan(), {
    beforeInstallStateWrite({ state }) {
      if (!checkpoint3) checkpoint3 = structuredClone(state);
    },
    beforeOperationWrite({ operation }) {
      if (operation.kind === 'merge-json') throw new Error('interrupted again');
    }
  }), /interrupted again/);
  fixture.writeState(checkpoint3);
  assert.deepEqual(fixture.servers(), version2);

  fixture.install();
  assert.deepEqual(fixture.servers(), version3);
  assert.deepEqual(fixture.recordedServers(), version3);
  fixture.uninstall();
  assert.ok(!fs.existsSync(fixture.configPath));
});

test('install restores an ECC server the user removed and uninstall deletes the file it created', t => {
  const fixture = createFixture(t);
  fixture.install();
  fixture.writeServers({ docs: ECC_DOCS });
  fixture.install();
  assert.deepEqual(fixture.servers(), { browser: ECC_BROWSER, docs: ECC_DOCS });
  fixture.uninstall();
  assert.ok(!fs.existsSync(fixture.configPath));
});
