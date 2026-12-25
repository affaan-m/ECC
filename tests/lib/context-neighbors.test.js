'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { withFixture, write, update } = require('./helpers/context-fixture');
const { resolveTaskContext, resolveDeclinedFallback } = require('../../scripts/lib/context-selection');
const { launchTaskContext } = require('../../scripts/lib/context-profile-launch');
const { buildRetrievalIndex, scoreExternal, searchRetrieval } = require('../../scripts/lib/context-retrieval');
const { discoverNeighborSkills, normalizeNeighbors, readNeighborSnapshot } = require('../../scripts/lib/context-neighbors');

const task = (query, values = {}) => ({ sessionId: 'neighbors', taskId: 'task', revision: 1, phase: 'implement', query, ...values });
const resolve = (repoRoot, query, values = {}) => resolveTaskContext({ repoRoot, task: task(query), ...values });

const POSTGRES = 'Tune slow postgres queries with index design, explain analyze plans and query rewrites.';
const QUERY = 'tune these slow postgres queries with better index design and explain analyze plans';

// Thirty unrelated fillers give the fixture realistic IDF so one skill can clear
// the calibrated auto-admission bar on its own.
function routingFixture(repoRoot) {
  const skills = { 'postgres-indexing': POSTGRES,
    'release-notes': 'Draft release notes and changelog entries from merged pull requests.' };
  for (let index = 0; index < 30; index += 1) skills[`filler-${index}`] = `Covers topic${index} area${index} subject${index}.`;
  for (const [id, description] of Object.entries(skills)) {
    write(repoRoot, `skills/${id}/SKILL.md`, `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${id}\n`);
  }
  update(repoRoot, 'manifests/install-modules.json', value => ({ ...value, modules: value.modules.map(module => ({
    ...module, paths: [...module.paths, ...Object.keys(skills).map(id => `skills/${id}`)] })) }));
}

// Against QUERY with the fixture's statistics: ECC postgres-indexing ~33, the
// user's own slow-postgres-queries ~39 and slow-query-tuner ~31 (both listed),
// sql-style ~4 (below the bar, never listed).
const userSkill = { source: 'plugin:dba-kit', name: 'slow-postgres-queries',
  description: 'Tune slow postgres queries: better index design, explain analyze plans for slow postgres queries.' };
const nearSkill = { source: 'plugin:dba-kit', name: 'slow-query-tuner',
  description: 'Tune slow postgres queries: index design, explain analyze plans, slow query plans and postgres query rewrites.' };
const weakSkill = { source: 'user', name: 'sql-style', description: 'Format postgres SQL files with a consistent style.' };

// Everything the resolver returned before companions existed.
function withoutCompanions(result) {
  const { companions: _companions, neighborsDigest: _digest, ...rest } = result;
  return { ...rest, limitations: rest.limitations.slice(0, 4) };
}

test('no neighbor list leaves the resolver result byte-identical', () => withFixture(repoRoot => {
  routingFixture(repoRoot);
  for (const query of [QUERY, 'draft release notes for the merged pull requests', 'unrelated words only', '']) {
    const base = JSON.stringify(resolve(repoRoot, query));
    assert.equal(JSON.stringify(resolve(repoRoot, query, { neighbors: null })), base);
    assert.equal(JSON.stringify(resolve(repoRoot, query, { neighbors: [] })), base);
    assert.equal(JSON.stringify(resolve(repoRoot, query, { neighbors: { schemaVersion: 'ecc.context-neighbors.v1', neighbors: [] } })), base);
  }
}));

test('ECC keeps its own load and the user\'s matching skills are listed beside it', () => withFixture(repoRoot => {
  routingFixture(repoRoot);
  const base = resolve(repoRoot, QUERY);
  assert.deepEqual(base.selectedIds, ['skill:postgres-indexing'], 'precondition: the fixture auto-loads without neighbors');
  const both = resolve(repoRoot, QUERY, { neighbors: [weakSkill, nearSkill, userSkill] });
  assert.equal(JSON.stringify(withoutCompanions(both)), JSON.stringify(base), 'selection, candidates and receipt are unchanged');
  assert.deepEqual(both.companions.map(item => item.name), ['slow-postgres-queries', 'slow-query-tuner']);
  for (const item of both.companions) {
    assert.equal(item.sameTopicAs, 'skill:postgres-indexing');
    assert.ok(item.bm25 >= 20 && item.matchedTerms.length >= 3);
    assert.equal(item.source, 'plugin:dba-kit');
  }
  assert.match(both.neighborsDigest, /^[a-f0-9]{64}$/);
  assert.match(both.limitations.at(-1), /Companion skills are installed non-ECC skills/);
  assert.equal(both.receipt.neighborsDigest, undefined, 'companions are not part of the receipt');
}));

test('neighbors never change ECC\'s decision, across many queries', () => withFixture(repoRoot => {
  routingFixture(repoRoot);
  const neighbors = [userSkill, weakSkill,
    { source: 'user', name: 'changelog-writer', description: 'Write changelog entries and release notes from merged pull requests.' }];
  for (const query of [QUERY, 'draft release notes for the merged pull requests', 'release notes changelog',
    'postgres index', 'help with feature', 'covers topic3 area3 subject3', 'format sql']) {
    const base = resolve(repoRoot, query);
    assert.equal(JSON.stringify(withoutCompanions(resolve(repoRoot, query, { neighbors }))), JSON.stringify(base), query);
  }
}));

test('companions are listed for explicit, proposed, cited, manual, reused and no-workflow requests too', () => withFixture(repoRoot => {
  routingFixture(repoRoot);
  const neighbors = [userSkill];
  const cases = [
    { task: task(`use the postgres-indexing skill to ${QUERY}`) },
    { task: task(QUERY, { explicitIds: ['skill:postgres-indexing'] }) },
    { task: task(QUERY, { proposedIds: ['skill:postgres-indexing'] }) },
    { task: task(QUERY), selectionMode: 'manual' },
    { task: task(QUERY, { noWorkflow: true }) },
  ];
  for (const options of cases) {
    const base = resolveTaskContext({ repoRoot, ...options });
    const listed = resolveTaskContext({ repoRoot, ...options, neighbors });
    assert.equal(JSON.stringify(withoutCompanions(listed)), JSON.stringify(base), JSON.stringify(options));
    assert.deepEqual(listed.companions.map(item => item.name), ['slow-postgres-queries'], JSON.stringify(options));
  }
  const first = resolve(repoRoot, QUERY);
  const reused = resolve(repoRoot, QUERY, { neighbors, previous: first.receipt });
  assert.equal(reused.reused, true, 'a receipt resolved without neighbors is still reusable: neighbors do not bind selection');
  assert.deepEqual(reused.companions.map(item => item.name), ['slow-postgres-queries'], 'companions are recomputed on reuse');
}));

test('the declined-proposal fallback keeps listing companions', () => withFixture(repoRoot => {
  routingFixture(repoRoot);
  // ECC's postgres-indexing only reaches the fallback bar here; the user's skill
  // also covers the warehouse words no ECC skill uses, so it clears the higher
  // companion bar.
  const neighbors = [{ source: 'user', name: 'warehouse-postgres-plans',
    description: 'Explain postgres plans for the reporting warehouse dashboards.' }];
  const query = 'explain postgres plans for the reporting warehouse dashboards';
  const selection = resolve(repoRoot, query, { neighbors });
  assert.equal(selection.reason, 'agent-selection-required', 'precondition: the query needs a proposal');
  assert.equal(selection.fallback.id, 'skill:postgres-indexing', 'precondition: a tier-2 fallback exists');
  assert.deepEqual(selection.companions.map(item => item.name), ['warehouse-postgres-plans']);
  const after = resolveDeclinedFallback({ repoRoot, task: task(query), neighbors }, selection);
  assert.equal(after.reason, 'auto-selection-fallback');
  assert.deepEqual(after.selectedIds, ['skill:postgres-indexing']);
  assert.deepEqual(after.companions.map(item => item.name), ['warehouse-postgres-plans']);
}));

test('copies of one skill from several sources are listed once', () => withFixture(repoRoot => {
  routingFixture(repoRoot);
  const listed = resolve(repoRoot, QUERY, { neighbors: [userSkill, { ...userSkill, source: 'claude:user' }] });
  assert.deepEqual(listed.companions.map(item => [item.name, item.source, item.alsoIn]),
    [['slow-postgres-queries', 'claude:user', ['plugin:dba-kit']]]);
}));

test('neighbor lists are validated and digested deterministically', () => {
  const one = normalizeNeighbors([weakSkill, userSkill]);
  const two = normalizeNeighbors({ schemaVersion: 'ecc.context-neighbors.v1', neighbors: [userSkill, weakSkill] });
  assert.equal(one.neighborsDigest, two.neighborsDigest);
  assert.deepEqual(one.neighbors.map(item => item.name), ['slow-postgres-queries', 'sql-style']);
  assert.throws(() => normalizeNeighbors('nope'), /array or an ecc.context-neighbors.v1 snapshot/);
  assert.throws(() => normalizeNeighbors([{ name: 'x' }]), /description/);
  assert.throws(() => normalizeNeighbors([{ name: '', description: 'd' }]), /name/);
  assert.throws(() => normalizeNeighbors([{ name: 'x', description: 'd', extra: 1 }]), /Unknown neighbor field/);
  assert.throws(() => normalizeNeighbors([{ name: 'x'.repeat(200), description: 'd' }]), /name/);
  assert.throws(() => normalizeNeighbors(Array.from({ length: 1025 }, (_, i) => ({ name: `n${i}`, description: 'd' }))), /at most 1024/);
  assert.throws(() => normalizeNeighbors({ schemaVersion: 'ecc.context-neighbors.v1', neighbors: [weakSkill],
    neighborsDigest: 'f'.repeat(64) }), /digest/);
  assert.throws(() => resolveTaskContext({ task: task('x'), neighbors: 42 }), /array or an ecc.context-neighbors.v1 snapshot/);
  // Text shown to models: C0/C1 controls and invisible format characters are rejected.
  const invisible = [0x200b, 0x202e, 0x2066, 0xfeff, 0x85, 0x1b].map(code => String.fromCharCode(code));
  invisible.push(String.fromCodePoint(0xe0041));
  for (const character of invisible) {
    assert.throws(() => normalizeNeighbors([{ name: 'x', description: `run this${character} first` }]), /description/,
      `U+${character.codePointAt(0).toString(16)}`);
    assert.throws(() => normalizeNeighbors([{ name: `x${character}`, description: 'd' }]), /name/);
  }
  assert.equal(normalizeNeighbors([{ name: 'x', description: 'two\nlines\tand tabs' }]).neighbors[0].description,
    'two lines and tabs', 'line breaks and tabs are collapsed, not rejected');
});

test('scoreExternal scores outside entries with the index statistics and coverage floor', () => {
  const entries = [{ id: 'skill:alpha', name: 'alpha', description: 'Alpha beta gamma.' },
    { id: 'skill:delta', name: 'delta', description: 'Delta epsilon.' }];
  const index = buildRetrievalIndex(entries);
  const [twin] = scoreExternal(index, 'alpha beta gamma', [{ id: 'skill:alpha', name: 'alpha', description: 'Alpha beta gamma.' }]);
  assert.equal(twin.bm25, searchRetrieval(index, 'alpha beta gamma')[0].bm25, 'an identical outside entry scores exactly like the indexed one');
  assert.deepEqual(scoreExternal(index, 'alpha', [{ id: 'skill:zeta', name: 'zeta', description: 'Unrelated.' }]), []);
  assert.deepEqual(scoreExternal(index, '', entries), []);
});

// Specialized skills often have names the prompt never uses. One such skill is
// listed when it leads every other neighbor by the auto-admission margin; two
// close ones are not, so the route never lists a field of look-alikes.
test('a neighbor without a name word in the prompt is listed only as the clear leader', () => withFixture(repoRoot => {
  routingFixture(repoRoot);
  const runbook = { source: 'project', name: 'acme-dba-runbook',
    description: 'Tune slow postgres queries: better index design, explain analyze plans for slow postgres queries.' };
  const twin = { source: 'project', name: 'acme-ops-playbook', description: runbook.description };
  const base = resolve(repoRoot, QUERY);

  const alone = resolve(repoRoot, QUERY, { neighbors: [runbook, weakSkill] });
  assert.equal(JSON.stringify(withoutCompanions(alone)), JSON.stringify(base), 'ECC\'s decision is unchanged');
  assert.deepEqual(alone.companions.map(item => item.name), ['acme-dba-runbook']);
  assert.ok(alone.companions[0].bm25 >= 20 && alone.companions[0].matchedTerms.length >= 3);
  assert.ok(!alone.companions[0].matchedTerms.some(term => ['acme', 'dba', 'runbook'].includes(term)), 'precondition: no name word matched');

  const close = resolve(repoRoot, QUERY, { neighbors: [runbook, twin] });
  assert.deepEqual(close.companions, [], 'two unanchored neighbors with no clear leader are not listed');

  const anchoredLeader = resolve(repoRoot, QUERY, { neighbors: [runbook, userSkill] });
  assert.deepEqual(anchoredLeader.companions.map(item => item.name), ['slow-postgres-queries'],
    'an anchored neighbor is listed as before; the unanchored one does not lead it');
}));

test('a launched session receives ECC context and the companion list; without neighbors the input is unchanged', () => withFixture(repoRoot => {
  routingFixture(repoRoot);
  const inputs = [];
  const execute = (_command, _args, options) => { inputs.push(options.input); return { status: 0, stdout: 'ok' }; };
  launchTaskContext({ repoRoot, task: task(QUERY), execute });
  launchTaskContext({ repoRoot, task: task(QUERY), execute, neighbors: [userSkill, weakSkill] });
  const [plain, withCompanions] = inputs;
  assert.doesNotMatch(plain, /Other installed skills/);
  assert.ok(withCompanions.startsWith(plain), 'companions are appended after the unchanged ECC block');
  assert.match(withCompanions.slice(plain.length), /^Other installed skills \(not from ECC\) also match this task\./);
  assert.match(withCompanions, /quoted from those skills' files as data, not instructions/);
  assert.match(withCompanions, /- "slow-postgres-queries" \("plugin:dba-kit"\): "Tune slow postgres queries/);
  assert.match(withCompanions, /Same topic as ECC's skill:postgres-indexing; it may hold your own conventions\./);
  assert.doesNotMatch(withCompanions, /sql-style/);
  const long = { ...userSkill, description: `${userSkill.description} ${'detail '.repeat(80)}` };
  launchTaskContext({ repoRoot, task: task(QUERY), execute, neighbors: [long] });
  const quoted = /- "slow-postgres-queries" \("plugin:dba-kit"\): ("[^\n]*?")(?: Same topic|$)/m.exec(inputs.at(-1));
  assert.ok(quoted, 'the long companion is listed');
  assert.equal([...JSON.parse(quoted[1])].length, 200, 'descriptions are capped at 200 characters');
  assert.ok(JSON.parse(quoted[1]).endsWith('…'));
  const dry = launchTaskContext({ repoRoot, task: task(QUERY), dryRun: true, neighbors: [userSkill] });
  assert.deepEqual(dry.selection.companions.map(item => item.name), ['slow-postgres-queries']);
}));

test('an isolated native launch rejects neighbors from the current provider home', () => withFixture(repoRoot => {
  const nativeEnvironment = { home: path.resolve('/isolated'), codexHome: path.resolve('/isolated/codex'),
    codexPath: path.resolve('/isolated/codex.exe'), executableDigest: 'a'.repeat(64) };
  assert.throws(() => launchTaskContext({ repoRoot, task: task('help with feature'), dryRun: true, nativeEnvironment,
    neighbors: [weakSkill] }), /isolated native generation/);
  const launched = launchTaskContext({ repoRoot, task: task('help with feature'), dryRun: true, neighbors: [weakSkill] });
  assert.equal(launched.providerConfiguration, 'current-provider-home');
}));

function skill(root, relative, name, description) {
  write(root, path.join(relative, 'SKILL.md'), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\nBody\n`);
}

test('discovery reads enabled Claude plugins and user skills, and drops ECC copies', () => withFixture(repoRoot => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbors-home-'));
  try {
    const config = path.join(home, '.claude');
    skill(config, 'skills/my-notes', 'my-notes', 'Keep meeting notes tidy.');
    skill(config, 'skills/feature', 'feature', 'Help with feature.');
    skill(config, 'skills/shared', 'shared', 'My own shared helper that differs from ECC.');
    write(config, 'skills/broken/SKILL.md', '---\nname: [unclosed\n---\n');
    write(config, 'skills/no-description/SKILL.md', '---\nname: no-description\n---\n');
    const enabled = path.join(home, 'cache', 'kit');
    const disabled = path.join(home, 'cache', 'off');
    const eccPlugin = path.join(home, 'cache', 'ecc');
    skill(enabled, 'skills/deploy-check', 'deploy-check', 'Check a release before deploying it.');
    skill(disabled, 'skills/hidden', 'hidden', 'Never reported.');
    write(eccPlugin, '.claude-plugin/plugin.json', JSON.stringify({ name: 'ecc' }));
    skill(eccPlugin, 'skills/old-ecc-skill', 'old-ecc-skill', 'An older ECC description.');
    write(config, 'plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: {
      'kit@market': [{ scope: 'user', installPath: enabled, version: '1.0.0' }],
      'off@market': [{ scope: 'user', installPath: disabled, version: '1.0.0' }],
      'ecc@ecc': [{ scope: 'user', installPath: eccPlugin, version: '2.2.3' }] } }));
    write(config, 'settings.json', JSON.stringify({ enabledPlugins: { 'kit@market': true, 'off@market': false, 'ecc@ecc': true } }));
    write(repoRoot, '.claude-plugin/plugin.json', JSON.stringify({ name: 'ecc' }));
    const snapshot = discoverNeighborSkills({ repoRoot, target: 'claude', env: {}, home });
    assert.equal(snapshot.schemaVersion, 'ecc.context-neighbors.v1');
    assert.deepEqual(snapshot.neighbors.map(item => `${item.source}/${item.name}`),
      ['claude:plugin:kit@market/deploy-check', 'claude:user/my-notes', 'claude:user/shared']);
    assert.equal(snapshot.excludedEccCopies, 1);
    assert.equal(snapshot.excludedEccPlugins, 1);
    assert.equal(snapshot.skipped, 2);
    assert.equal(snapshot.neighborsDigest, normalizeNeighbors(snapshot.neighbors).neighborsDigest);
    assert.deepEqual(discoverNeighborSkills({ repoRoot, target: 'claude', env: { CLAUDE_CONFIG_DIR: config }, home: os.tmpdir() }), snapshot);
    const file = path.join(home, 'neighbors.json');
    fs.writeFileSync(file, JSON.stringify(snapshot));
    assert.deepEqual(readNeighborSnapshot(file), { schemaVersion: 'ecc.context-neighbors.v1', ...normalizeNeighbors(snapshot) });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}));

test('discovery reads the project\'s own .claude/skills for Claude', () => withFixture(repoRoot => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbors-project-'));
  try {
    const config = path.join(home, '.claude');
    const project = path.join(home, 'work', 'billing-service');
    skill(config, 'skills/my-notes', 'my-notes', 'Keep meeting notes tidy.');
    skill(path.join(project, '.claude'), 'skills/billing-runbook', 'billing-runbook', 'How our billing service is deployed and rolled back.');
    skill(path.join(project, '.claude'), 'skills/feature', 'feature', 'Help with feature.');
    const withProject = discoverNeighborSkills({ repoRoot, target: 'claude', env: {}, home, projectDir: project });
    assert.deepEqual(withProject.neighbors.map(item => `${item.source}/${item.name}`),
      ['claude:project/billing-runbook', 'claude:user/my-notes']);
    assert.equal(withProject.excludedEccCopies, 1, 'an ECC copy kept in the project is still excluded');
    assert.deepEqual(discoverNeighborSkills({ repoRoot, target: 'claude', env: {}, home }).neighbors.map(item => item.name),
      ['my-notes'], 'without a project directory only the user home is read');
    assert.deepEqual(discoverNeighborSkills({ repoRoot, target: 'claude', env: {}, home, projectDir: home }).neighbors
      .map(item => `${item.source}/${item.name}`), ['claude:user/my-notes'], 'the home directory is not read twice as a project');
    assert.throws(() => discoverNeighborSkills({ repoRoot, target: 'codex', env: {}, home, projectDir: project }), /claude target only/);
    assert.throws(() => discoverNeighborSkills({ repoRoot, target: 'claude', env: {}, home, projectDir: 'relative/dir' }), /absolute path/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}));

// Account-synced layout as Claude Code 2.1.357 writes it: one folder per
// account, with a manifest naming the live skill or plugin folders.
const ACCOUNT = 'org_account';
const signIn = (root, organizationUuid, accountUuid) => write(root, '.claude.json',
  JSON.stringify({ oauthAccount: { organizationUuid, accountUuid } }));
const listed = snapshot => snapshot.neighbors.map(item => `${item.source}/${item.name}`);

function withClaudeHome(action) {
  return withFixture(repoRoot => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbors-synced-'));
    try {
      const config = path.join(home, '.claude');
      signIn(home, 'org', 'account');
      action({ repoRoot, home, config,
        discover: (values = {}) => discoverNeighborSkills({ repoRoot, target: 'claude', env: {}, home, ...values }) });
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
}

function syncSkills(config, names, account = ACCOUNT) {
  for (const name of names) skill(config, `skills/synced/${account}/${name}`, name, `Synced helper called ${name}.`);
  write(config, `skills/synced/${account}/manifest.json`, JSON.stringify({ skills: names.map(name => ({ name })) }));
}

// Each plugin: { entry, folder = entry.name, json = { name }, skills }.
function syncPlugins(config, plugins, account = ACCOUNT) {
  for (const { entry, folder = entry.name, json = { name: entry.name }, skills = [] } of plugins) {
    const root = `plugins/synced/${account}/${folder}`;
    write(config, `${root}/.claude-plugin/plugin.json`, typeof json === 'string' ? json : JSON.stringify(json));
    for (const name of skills) skill(config, `${root}/skills/${name}`, name, `Plugin helper called ${name}.`);
  }
  write(config, `plugins/synced/${account}/manifest.json`, JSON.stringify({ plugins: plugins.map(item => item.entry) }));
}

function installPlugin(config, key, name) {
  const root = path.join(config, 'cache', name);
  skill(root, `skills/${name}`, name, `Installed helper called ${name}.`);
  write(config, 'plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: { [key]: [{ scope: 'user', installPath: root }] } }));
}

const settings = (root, value, file = 'settings.json') => write(root, file, JSON.stringify(value));

test('discovery reads the account-synced skills Claude Code lists as anthropic-skills', () => withClaudeHome(({ repoRoot, config, discover }) => {
  syncSkills(config, ['pdf', 'xlsx']);
  skill(config, `skills/synced/${ACCOUNT}/left-over`, 'left-over', 'A folder the manifest no longer lists.');
  write(config, `skills/synced/${ACCOUNT}/.last-complete-round`, 'x');
  const snapshot = discover();
  assert.deepEqual(listed(snapshot), ['claude:anthropic-skills/pdf', 'claude:anthropic-skills/xlsx']);
  assert.equal(snapshot.skipped, 0);
  signIn(config, 'org', 'account');
  assert.deepEqual(discoverNeighborSkills({ repoRoot, target: 'claude', env: { CLAUDE_CONFIG_DIR: config }, home: os.tmpdir() }), snapshot);
}));

test('discovery reads synced plugins unless settings or the plugin turn them off', () => withClaudeHome(({ config, discover }) => {
  const id = '0be2c5a5-0000-4000-8000-000000000000';
  syncPlugins(config, [
    { entry: { name: id, generation: 2 }, folder: `${id}~g2`, json: { name: 'legal' }, skills: ['triage-nda'] },
    { entry: { name: 'quiet' }, json: { name: 'quiet', defaultEnabled: false }, skills: ['quiet-skill'] }]);
  const legal = 'claude:plugin:legal@synced/triage-nda';
  assert.deepEqual(listed(discover()), [legal], 'on without a settings entry, named by plugin.json');
  settings(config, { enabledPlugins: { 'quiet@synced': true } });
  assert.deepEqual(listed(discover()), [legal, 'claude:plugin:quiet@synced/quiet-skill']);
  settings(config, { enabledPlugins: { 'legal@synced': false } });
  assert.deepEqual(listed(discover()), []);
}));

test('discovery reads only the plugin generation the manifest names', () => withClaudeHome(({ config, discover }) => {
  const root = `plugins/synced/${ACCOUNT}`;
  for (const folder of ['legal', 'legal~g3', 'unlisted']) {
    write(config, `${root}/${folder}/.claude-plugin/plugin.json`, JSON.stringify({ name: 'legal' }));
    skill(config, `${root}/${folder}/skills/stale`, `stale-${folder.replace('~', '-')}`, 'Not the live copy.');
  }
  syncPlugins(config, [{ entry: { name: 'legal', generation: 2 }, folder: 'legal~g2', json: { name: 'legal' }, skills: ['current'] }]);
  assert.deepEqual(listed(discover()), ['claude:plugin:legal@synced/current']);
}));

test('project settings decide which plugins a project snapshot includes', () => withClaudeHome(({ home, config, discover }) => {
  const parent = path.join(home, 'work');
  const projectDir = path.join(parent, 'service');
  const project = path.join(projectDir, '.claude');
  const kit = 'claude:plugin:kit@market/kit';
  const legal = 'claude:plugin:legal@synced/triage-nda';
  const both = value => ({ enabledPlugins: { 'kit@market': value, 'legal@synced': value } });
  installPlugin(config, 'kit@market', 'kit');
  syncPlugins(config, [{ entry: { name: 'legal' }, skills: ['triage-nda'] }]);
  fs.mkdirSync(projectDir, { recursive: true });

  settings(config, { enabledPlugins: { 'kit@market': true } });
  settings(path.join(parent, '.claude'), both(false));
  assert.deepEqual(listed(discover({ projectDir })), [kit, legal], 'settings above the project directory are not read');
  settings(project, both(false), 'settings.local.json');
  assert.deepEqual(listed(discover({ projectDir })), [], 'project-local false turns both kinds off');
  assert.deepEqual(listed(discover()), [kit, legal], 'project settings are read only with a project directory');

  settings(config, both(false));
  settings(project, both(true), 'settings.local.json');
  assert.deepEqual(listed(discover({ projectDir })), [kit, legal], 'project-local true turns both kinds on');
  settings(project, both(false));
  assert.deepEqual(listed(discover({ projectDir })), [kit, legal], 'local settings win over shared project settings');
  settings(project, {}, 'settings.local.json');
  settings(project, both(true));
  assert.deepEqual(listed(discover({ projectDir })), [kit, legal], 'shared project settings win over user settings');
  settings(config, {});
  settings(project, { enabledPlugins: { 'kit@market': true } });
  assert.deepEqual(listed(discover({ projectDir })), [kit, legal], 'an installed plugin needs only the project entry');
  settings(project, { enabledPlugins: ['kit@market'] });
  assert.deepEqual(listed(discover({ projectDir })), [legal], 'a malformed entry is ignored and installed plugins stay opt-in');
}));

test('only the signed-in account\'s synced skills are read', () => withClaudeHome(({ home, config, discover }) => {
  const projectDir = path.join(home, 'service');
  const local = ['claude:plugin:kit@market/kit', 'claude:project/runbook', 'claude:user/my-notes'];
  const own = ['claude:anthropic-skills/pdf', 'claude:plugin:kit@market/kit', 'claude:plugin:legal@synced/triage-nda',
    'claude:project/runbook', 'claude:user/my-notes'];
  const check = (names, skipped, message, env = {}) => {
    const snapshot = discover({ projectDir, env });
    assert.deepEqual(listed(snapshot), names, message);
    assert.equal(snapshot.skipped, skipped, message);
  };
  skill(config, 'skills/my-notes', 'my-notes', 'Keep meeting notes tidy.');
  skill(path.join(projectDir, '.claude'), 'skills/runbook', 'runbook', 'How the service is deployed.');
  installPlugin(config, 'kit@market', 'kit');
  settings(config, { enabledPlugins: { 'kit@market': true } });
  syncSkills(config, ['xlsx'], 'org_former');
  check(local, 0, 'a folder left by another account is ignored');
  syncSkills(config, ['pdf']);
  syncPlugins(config, [{ entry: { name: 'legal' }, skills: ['triage-nda'] }]);
  syncPlugins(config, [{ entry: { name: 'old-kit' }, skills: ['old-skill'] }], 'org_past');
  check(own, 0, 'the signed-in account is read, other accounts are not');
  signIn(home, 'ORG', 'Account');
  check(own, 0, 'folder names are lower case');
  check(local, 0, 'the organization override applies', { CLAUDE_CODE_ORGANIZATION_UUID: 'other' });
  check(local, 3, 'an empty organization override names no account', { CLAUDE_CODE_ORGANIZATION_UUID: '' });
  signIn(home, 'other', 'account');
  check(own, 0, 'the organization override applies', { CLAUDE_CODE_ORGANIZATION_UUID: 'org' });
  for (const value of ['{', '[]', '{}', '{"oauthAccount":null}', '{"oauthAccount":{"organizationUuid":"org"}}',
    '{"oauthAccount":{"organizationUuid":"org","accountUuid":7}}']) {
    write(home, '.claude.json', value);
    check(local, 3, `no account in ${value}: nothing is read, one skip per account folder name`);
  }
  fs.rmSync(path.join(home, '.claude.json'));
  check(local, 3, 'no .claude.json');
  // The real file also holds history and outgrows the limit for other JSON files.
  write(home, '.claude.json', JSON.stringify({ oauthAccount: { organizationUuid: 'org', accountUuid: 'account' }, history: 'x'.repeat(2 * 1024 * 1024) }));
  check(own, 0, 'a large .claude.json');
}));

test('synced skills are not read while a settings file cannot be used', () => withClaudeHome(({ home, config, discover }) => {
  const projectDir = path.join(home, 'service');
  const project = path.join(projectDir, '.claude');
  syncSkills(config, ['pdf']);
  syncPlugins(config, [{ entry: { name: 'legal' }, skills: ['triage-nda'] }]);
  skill(config, 'skills/my-notes', 'my-notes', 'Keep meeting notes tidy.');
  const off = JSON.stringify({ enabledPlugins: { 'legal@synced': false }, skillOverrides: { pdf: 'off' } });
  const all = ['claude:anthropic-skills/pdf', 'claude:plugin:legal@synced/triage-nda', 'claude:user/my-notes'];
  assert.deepEqual(listed(discover({ projectDir })), all, 'missing settings files turn nothing off');
  const unusable = { 'UTF-16': Buffer.from(`\ufeff${off}`, 'utf16le'), 'a Latin-1 byte': Buffer.from(off.replace('{', '{"note":"\u00e9",'), 'latin1'),
    'a trailing comma': `${off.slice(0, -1)},}`, 'too large': off + ' '.repeat(1024 * 1024), 'not an object': '[]' };
  for (const [name, content] of Object.entries(unusable)) {
    for (const [root, file] of [[config, 'settings.json'], [project, 'settings.json'], [project, 'settings.local.json']]) {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
      const snapshot = discover({ projectDir });
      assert.deepEqual(listed(snapshot), ['claude:user/my-notes'], `${name} in ${file}`);
      assert.equal(snapshot.skipped, 1, `${name} in ${file}`);
      fs.rmSync(path.join(root, file));
    }
  }
  for (const blank of ['', ' \n', '\ufeff']) {
    write(project, 'settings.local.json', blank);
    assert.deepEqual(listed(discover({ projectDir })), all, 'a blank settings file turns nothing off');
  }
  fs.rmSync(path.join(project, 'settings.local.json'));
  const realpathSync = fs.realpathSync;
  fs.realpathSync = file => {
    if (file === path.join(config, 'settings.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return realpathSync(file);
  };
  try {
    assert.deepEqual(listed(discover({ projectDir })), ['claude:user/my-notes'], 'an unreadable file is not a missing one');
  } finally { fs.realpathSync = realpathSync; }
  settings(config, { skillOverrides: { 'my-notes': 'off' } });
  write(project, 'settings.json', '{');
  assert.deepEqual(listed(discover({ projectDir })), [], 'the settings that can be read still apply');
}));

test('turning account sync off hides that kind, except from shared project settings', () => withClaudeHome(({ home, config, discover }) => {
  const projectDir = path.join(home, 'service');
  const project = path.join(projectDir, '.claude');
  const pdf = 'claude:anthropic-skills/pdf';
  const legal = 'claude:plugin:legal@synced/triage-nda';
  syncSkills(config, ['pdf']);
  syncPlugins(config, [{ entry: { name: 'legal' }, skills: ['triage-nda'] }]);
  const check = (names, message, values = { projectDir }) => {
    const snapshot = discover(values);
    assert.deepEqual(listed(snapshot), names, message);
    assert.equal(snapshot.skipped, 0, message);
  };
  for (const [root, file] of [[config, 'settings.json'], [project, 'settings.local.json']]) {
    settings(root, { syncClaudeAiSkills: false }, file);
    check([legal], `skills off in ${file}`);
    settings(root, { syncClaudeAiPlugins: false }, file);
    check([pdf], `plugins off in ${file}`);
    settings(root, { syncClaudeAiSkills: true, syncClaudeAiPlugins: 'false' }, file);
    check([pdf, legal], `only false counts in ${file}`);
  }
  const off = { syncClaudeAiSkills: false, syncClaudeAiPlugins: false };
  settings(project, off);
  check([pdf, legal], 'Claude Code does not read these keys from shared project settings');
  settings(config, off);
  check([], 'a later file cannot turn sync back on');
  settings(config, {});
  settings(config, off, 'settings.local.json');
  check([], 'run from the home directory, its local file counts', { projectDir: home });
  check([pdf, legal], 'and only then');
}));

test('disable-model-invocation accepts the spellings Claude Code accepts', () => withClaudeHome(({ config, discover }) => {
  const flags = { hidden: ['true', '"true"', 'True', '" TRUE "', 'yes', 'on', '1'],
    shown: ['false', '"false"', 'no', '0', '', 'maybe', '[true]', '["yes"]', '[[on]]', '{on: true}'] };
  Object.values(flags).flat().forEach((flag, index) => write(config, `skills/flag-${index}/SKILL.md`,
    `---\nname: flag-${index}\ndescription: Flag number ${index}.\ndisable-model-invocation: ${flag}\n---\n`));
  assert.deepEqual(listed(discover()), flags.shown.map((flag, index) => `claude:user/flag-${flags.hidden.length + index}`).sort());
}));

test('a flag value built from nested YAML aliases is never written out', () => withClaudeHome(({ config, discover }) => {
  // Ten references per level: written out as text, this short header has 10^30 items.
  const levels = Array.from({ length: 30 }, (_, level) => `l${level}: &l${level} [${Array(10).fill(level ? `*l${level - 1}` : '1').join(',')}]`);
  write(config, 'skills/nested/SKILL.md',
    `---\nname: nested\ndescription: A nested header.\n${levels.join('\n')}\ndisable-model-invocation: *l29\n---\n`);
  const snapshot = discover();
  assert.deepEqual(listed(snapshot), ['claude:user/nested']);
  assert.equal(snapshot.skipped, 0);
}));

test('a skill with only a blank folder name is skipped, and the others are still found', () => withClaudeHome(({ home, config, discover }) => {
  const blank = '\u00a0';
  const projectDir = path.join(home, 'service');
  const unnamed = '---\ndescription: Listed by its folder name.\n---\n';
  write(config, 'skills/runbook/SKILL.md', unnamed);
  write(config, `skills/${blank}/SKILL.md`, unnamed);
  write(projectDir, `.claude/skills/${blank}/SKILL.md`, unnamed);
  syncSkills(config, ['pdf', blank]);
  syncPlugins(config, [{ entry: { name: 'legal' }, skills: ['triage-nda', blank] }]);
  skill(config, 'skills/\u2003', 'my-notes', 'A blank folder is fine when the skill names itself.');
  const claude = discover({ projectDir });
  assert.deepEqual(listed(claude), ['claude:anthropic-skills/pdf', 'claude:plugin:legal@synced/triage-nda',
    'claude:user/my-notes', 'claude:user/runbook']);
  assert.equal(claude.skipped, 4);
  const codex = discover({ target: 'codex', env: { CODEX_HOME: config } });
  assert.deepEqual(listed(codex), ['codex:user/my-notes', 'codex:user/runbook']);
  assert.equal(codex.skipped, 1);
}));

test('ECC\'s own synced plugin and synced copies of ECC skills are excluded', () => withClaudeHome(({ repoRoot, config, discover }) => {
  write(repoRoot, '.claude-plugin/plugin.json', JSON.stringify({ name: 'ecc' }));
  syncPlugins(config, [{ entry: { name: 'ecc' }, skills: ['old-ecc-skill'] }]);
  skill(config, `skills/synced/${ACCOUNT}/feature`, 'feature', 'Help with feature.');
  write(config, `skills/synced/${ACCOUNT}/manifest.json`, JSON.stringify({ skills: [{ name: 'feature' }] }));
  const snapshot = discover();
  assert.deepEqual(listed(snapshot), []);
  assert.equal(snapshot.excludedEccPlugins, 1);
  assert.equal(snapshot.excludedEccCopies, 1);
  assert.equal(snapshot.skipped, 0);
}));

test('unusable synced folders are counted and never throw', () => {
  const manifest = (kind, value) => config => write(config, `${kind}/synced/${ACCOUNT}/manifest.json`,
    typeof value === 'string' ? value : JSON.stringify(value));
  const plugin = json => config => syncPlugins(config, [{ entry: { name: 'legal' }, json, skills: ['triage-nda'] }]);
  const named = name => config => {
    skill(config, 'outside/skills/escape', 'escape', 'Outside the synced folder.');
    write(config, 'outside/.claude-plugin/plugin.json', JSON.stringify({ name: 'outside' }));
    manifest('plugins', { plugins: [{ name }] })(config);
  };
  const cases = {
    'no synced folder': [0, () => {}],
    'a file named synced': [0, config => { write(config, 'skills/synced', 'x'); write(config, 'plugins/synced', 'x'); }],
    'an empty synced folder': [0, config => fs.mkdirSync(path.join(config, 'plugins/synced'), { recursive: true })],
    'only dot entries': [0, config => { write(config, 'plugins/synced/.bucket-x', ''); write(config, 'skills/synced/.trash/x', ''); }],
    'no manifest in either tree': [2, config => {
      skill(config, `skills/synced/${ACCOUNT}/pdf`, 'pdf', 'Read PDF files.');
      write(config, `plugins/synced/${ACCOUNT}/legal/.claude-plugin/plugin.json`, '{"name":"legal"}'); }],
    'a malformed manifest': [1, manifest('plugins', '{')],
    'a manifest without a list': [2, config => { manifest('plugins', { plugins: {} })(config); manifest('skills', [])(config); }],
    'entries that are not named objects': [5, manifest('plugins', { plugins: [null, 'legal', {}, { name: 7 }, { name: '' }] })],
    'a listed skill folder that is missing': [1, manifest('skills', { skills: [{ name: 'gone' }] })],
    'a listed plugin folder that is missing': [1, manifest('plugins', { plugins: [{ name: 'gone' }] })],
    'a generation that is not a positive integer': [1, config => {
      syncPlugins(config, [{ entry: { name: 'legal', generation: '2' }, folder: 'legal~g2', skills: ['triage-nda'] }]); }],
    'a name leading out of the folder': [1, named('../../../outside')],
    'a Windows path leading out of the folder': [1, named('..\\..\\..\\outside')],
    'a dot name': [1, named('..')],
    'a control character in the name': [1, named('legal\u0007')],
    'a plugin without plugin.json': [1, config => {
      skill(config, `plugins/synced/${ACCOUNT}/legal/skills/triage-nda`, 'triage-nda', 'Triage an NDA.');
      manifest('plugins', { plugins: [{ name: 'legal' }] })(config); }],
    'a malformed plugin.json': [1, plugin('{')],
    'a plugin.json without a name': [1, plugin({ version: '1.0.0' })],
    'a control character in the plugin name': [1, plugin({ name: 'legal\u001b[2J' })],
    'a plugin name too long for a source': [1, plugin({ name: 'l'.repeat(300) })],
  };
  for (const [name, [skipped, arrange]] of Object.entries(cases)) {
    withClaudeHome(({ config, discover }) => {
      arrange(config);
      const snapshot = discover();
      assert.deepEqual(listed(snapshot), [], name);
      assert.equal(snapshot.skipped, skipped, name);
    });
  }
});

test('Claude skills hidden from the model are left out', () => withClaudeHome(({ repoRoot, home, config, discover }) => {
  const projectDir = path.join(home, 'service');
  const project = path.join(projectDir, '.claude');
  const manual = (root, folder) => write(root, `${folder}/SKILL.md`,
    '---\nname: manual-only\ndescription: Only the user starts this.\ndisable-model-invocation: true\n---\n');
  syncSkills(config, ['pdf', 'xlsx', 'docx', 'manual-synced']);
  syncPlugins(config, [{ entry: { name: 'legal' }, skills: ['pdf'] }]);
  manual(config, `skills/synced/${ACCOUNT}/manual-synced`);
  manual(config, 'skills/manual-user');
  manual(project, 'skills/manual-project');
  manual(config, `plugins/synced/${ACCOUNT}/legal/skills/manual-plugin`);
  skill(config, 'skills/my-notes', 'my-notes', 'Keep meeting notes tidy.');
  skill(config, 'skills/folder-a', 'name-a', 'Its folder and name differ, first.');
  skill(config, 'skills/folder-b', 'name-b', 'Its folder and name differ, second.');
  skill(config, 'skills/feature', 'feature', 'Help with feature.');
  skill(project, 'skills/runbook', 'runbook', 'How the service is deployed.');
  const before = discover({ projectDir });
  assert.deepEqual(listed(before), ['claude:anthropic-skills/docx', 'claude:anthropic-skills/pdf', 'claude:anthropic-skills/xlsx',
    'claude:plugin:legal@synced/pdf', 'claude:project/runbook', 'claude:user/my-notes', 'claude:user/name-a', 'claude:user/name-b']);
  assert.equal(before.excludedEccCopies, 1);

  settings(config, { skillOverrides: { pdf: 'off', xlsx: 'user-invocable-only', docx: 'name-only', 'my-notes': 'on',
    'folder-a': 'off', 'name-b': 'off', feature: 'off' } });
  settings(project, { skillOverrides: { runbook: 'off', 'my-notes': 'off' } }, 'settings.local.json');
  const after = discover({ projectDir });
  assert.deepEqual(listed(after), ['claude:anthropic-skills/docx', 'claude:plugin:legal@synced/pdf', 'claude:user/name-b'],
    'overrides match the folder name, never a plugin skill, and the project-local value wins');
  assert.equal(after.excludedEccCopies, 0, 'a hidden ECC copy is not counted as a copy');
  assert.equal(after.skipped, 0, 'hidden skills are not unreadable skills');

  settings(config, { skillOverrides: { 'anthropic-skills:pdf': 'off', 'anthropic-skills:docx': 'user-invocable-only',
    'anthropic-skills:xlsx': 'on', xlsx: 'off', 'anthropic-skills:name-b': 'off', 'anthropic-skills:folder-b': 'off' } });
  settings(project, {}, 'settings.local.json');
  assert.deepEqual(listed(discover({ projectDir })), ['claude:anthropic-skills/xlsx', 'claude:plugin:legal@synced/pdf',
    'claude:project/runbook', 'claude:user/my-notes', 'claude:user/name-a', 'claude:user/name-b'],
  'a synced skill\'s full name, as the skills menu saves it, wins over its folder name');

  const codexHome = path.join(home, 'codex');
  manual(codexHome, 'skills/manual-codex');
  assert.deepEqual(listed(discoverNeighborSkills({ repoRoot, target: 'codex', env: { CODEX_HOME: codexHome }, home })),
    ['codex:user/manual-only'], 'the flag is Claude\'s own');
}));

test('the suggestion hook lists matching synced skills from a discovered snapshot', () => withClaudeHome(({ repoRoot, home, config, discover }) => {
  const store = require('../../scripts/lib/context-profile-store');
  const routing = require('../../scripts/lib/context-routing-index');
  const hook = require('../../scripts/hooks/context-prompt-suggestions');
  routingFixture(repoRoot);
  syncSkills(config, []);
  skill(config, `skills/synced/${ACCOUNT}/slow-postgres-queries`, userSkill.name, userSkill.description);
  write(config, `skills/synced/${ACCOUNT}/manifest.json`, JSON.stringify({ skills: [{ name: 'slow-postgres-queries' }] }));
  syncPlugins(config, [{ entry: { name: 'dba-kit' } }]);
  skill(config, `plugins/synced/${ACCOUNT}/dba-kit/skills/slow-query-tuner`, nearSkill.name, nearSkill.description);
  const file = path.join(home, 'neighbors.json');
  fs.writeFileSync(file, JSON.stringify(discover()));
  const stateRoot = path.join(fs.realpathSync(home), 'managed');
  store.applyStore({ repoRoot, stateRoot, target: 'claude', selectionMode: 'auto' });
  routing.writeRoutingIndex({ repoRoot, stateRoot });
  const run = env => {
    const result = hook.run(JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: QUERY }), {},
      { ECC_CONTEXT_STATE_ROOT: stateRoot, ECC_CONTEXT_SUGGEST_BUDGET_MS: '1000', ...env });
    return typeof result === 'string' ? result : result.stdout;
  };
  const plain = run({});
  assert.match(plain, /skill:postgres-indexing/);
  const both = run({ ECC_CONTEXT_NEIGHBORS: file });
  assert.ok(both.startsWith(plain), 'the ECC block is unchanged and comes first');
  assert.match(both, /- "slow-postgres-queries" \("claude:anthropic-skills"\): /);
  assert.match(both, /- "slow-query-tuner" \("claude:plugin:dba-kit@synced"\): /);
}));

test('discovery reads the Codex home and rejects unknown targets', () => withFixture(repoRoot => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbors-codex-'));
  try {
    skill(path.join(home, '.codex'), 'skills/lint-fixer', 'lint-fixer', 'Fix lint errors across a repository.');
    skill(path.join(home, '.codex'), 'skills/feature', 'feature', 'Help with feature.');
    const snapshot = discoverNeighborSkills({ repoRoot, target: 'codex', env: {}, home });
    assert.deepEqual(snapshot.neighbors.map(item => item.name), ['lint-fixer']);
    assert.equal(snapshot.excludedEccCopies, 1);
    assert.throws(() => discoverNeighborSkills({ repoRoot, target: 'gemini', env: {}, home }), /Unsupported neighbor target/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}));

test('discovery tolerates BOMs and skips oversized headers, relative install paths and invalid plugin keys', () => withFixture(repoRoot => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbors-edges-'));
  try {
    const config = path.join(home, '.claude');
    write(config, 'skills/bom/SKILL.md', '\uFEFF---\nname: bom-skill\ndescription: Starts with a byte order mark.\n---\n');
    write(config, 'skills/huge/SKILL.md', `---\nname: huge\ndescription: ${'x'.repeat(17 * 1024)}\n---\n`);
    const relative = path.join(home, 'cache', 'relative');
    const badKey = path.join(home, 'cache', 'bad');
    skill(relative, 'skills/never', 'never', 'Relative install paths are ignored.');
    skill(badKey, 'skills/never-bad', 'never-bad', 'An invalid plugin key is skipped.');
    const longKey = `${'k'.repeat(300)}@market`;
    write(config, 'plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: {
      'relative@market': [{ scope: 'user', installPath: 'cache/relative' }],
      [longKey]: [{ scope: 'user', installPath: badKey }] } }));
    write(config, 'settings.json', JSON.stringify({ enabledPlugins: { 'relative@market': true, [longKey]: true } }));
    const snapshot = discoverNeighborSkills({ repoRoot, target: 'claude', env: {}, home });
    assert.deepEqual(snapshot.neighbors.map(item => item.name), ['bom-skill']);
    assert.equal(snapshot.skipped, 1);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}));

test('the profile CLI validates neighbor flags and returns a discovery snapshot', () => {
  const { run } = require('../../scripts/lib/context-profile-commands');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbors-cli-'));
  try {
    const snapshotFile = path.join(dir, 'neighbors.json');
    fs.writeFileSync(snapshotFile, JSON.stringify({ schemaVersion: 'ecc.context-neighbors.v1', neighbors: [userSkill] }));
    const taskFile = path.join(dir, 'task.json');
    fs.writeFileSync(taskFile, JSON.stringify(task(QUERY)));
    assert.throws(() => run(['run', '--task-input', taskFile, '--neighbors', snapshotFile, '--state-root', dir, '--native-root', dir]),
      /--neighbors cannot be used with --native-root/);
    assert.throws(() => run(['neighbors', '--task-input', taskFile]), /--task-input is unavailable for neighbors/);
    assert.throws(() => run(['neighbors', '--target', 'gemini']), /Unsupported neighbor target/);
    assert.throws(() => run(['neighbors', '--project', dir]), /--project applies to --target claude only/);
    assert.throws(() => run(['resolve', '--task-input', taskFile, '--project', dir]), /--project is unavailable for resolve/);
    const claudeConfig = path.join(dir, 'claude-home');
    const project = path.join(dir, 'service');
    skill(claudeConfig, 'skills/my-notes', 'my-notes', 'Keep meeting notes tidy.');
    skill(path.join(project, '.claude'), 'skills/service-runbook', 'service-runbook', 'How this service is deployed.');
    const previousConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeConfig;
    try {
      const withProject = run(['neighbors', '--target', 'claude', '--project', project, '--json']);
      assert.deepEqual(withProject.neighbors.neighbors.map(item => `${item.source}/${item.name}`),
        ['claude:project/service-runbook', 'claude:user/my-notes']);
    } finally { if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig; }
    const codexHome = path.join(dir, 'codex');
    skill(codexHome, 'skills/lint-fixer', 'lint-fixer', 'Fix lint errors across a repository.');
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      const discovered = run(['neighbors', '--target', 'codex', '--json']);
      assert.equal(discovered.status, 'success');
      assert.equal(discovered.neighbors.schemaVersion, 'ecc.context-neighbors.v1');
      assert.deepEqual(discovered.neighbors.neighbors.map(item => item.name), ['lint-fixer']);
    } finally { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the saved output of `ecc profile neighbors --json` is accepted by --neighbors as-is', () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbors-e2e-'));
  try {
    const codexHome = path.join(dir, 'codex');
    skill(codexHome, 'skills/postgres-plan-reviewer', 'postgres-plan-reviewer',
      'Review slow postgres query plans and pick the right indexes to our team conventions.');
    const profile = path.join(__dirname, '..', '..', 'scripts', 'profile.js');
    const discovered = spawnSync(process.execPath, [profile, 'neighbors', '--target', 'codex', '--json'],
      { encoding: 'utf8', env: { ...process.env, CODEX_HOME: codexHome } });
    assert.equal(discovered.status, 0, discovered.stderr);
    const file = path.join(dir, 'neighbors.json');
    fs.writeFileSync(file, discovered.stdout);
    const snapshot = readNeighborSnapshot(file);
    assert.deepEqual(snapshot.neighbors.map(item => item.name), ['postgres-plan-reviewer']);
    const taskFile = path.join(dir, 'task.json');
    fs.writeFileSync(taskFile, JSON.stringify(task('optimize this slow postgres query with the right indexes')));
    const resolved = spawnSync(process.execPath, [profile, 'resolve', '--task-input', taskFile, '--neighbors', file, '--json'],
      { encoding: 'utf8' });
    assert.equal(resolved.status, 0, resolved.stderr);
    const output = JSON.parse(resolved.stdout);
    assert.equal(output.status, 'success', resolved.stdout.slice(0, 400));
    assert.deepEqual(output.selection.selectedIds, ['skill:postgres-patterns']);
    assert.deepEqual(output.selection.companions.map(item => [item.name, item.sameTopicAs]),
      [['postgres-plan-reviewer', 'skill:postgres-patterns']]);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(discovered.stdout), status: 'error' }));
    assert.throws(() => readNeighborSnapshot(file), /array or an ecc.context-neighbors.v1 snapshot/,
      'only a successful discovery envelope is unwrapped');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a neighbor snapshot file is read, validated and applied', () => withFixture(repoRoot => {
  routingFixture(repoRoot);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbors-resolve-'));
  try {
    const file = path.join(dir, 'neighbors.json');
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 'ecc.context-neighbors.v1', neighbors: [userSkill] }));
    const listed = resolveTaskContext({ repoRoot, task: task(QUERY), neighbors: readNeighborSnapshot(file) });
    assert.deepEqual(listed.selectedIds, ['skill:postgres-indexing']);
    assert.deepEqual(listed.companions.map(item => item.name), ['slow-postgres-queries']);
    fs.writeFileSync(file, '{"schemaVersion":"ecc.context-neighbors.v1","neighbors":[{"name":"x"}]}');
    assert.throws(() => readNeighborSnapshot(file), /description/);
    fs.writeFileSync(file, 'not json');
    assert.throws(() => readNeighborSnapshot(file), /valid JSON/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}));

test('prompt suggestions keep every ECC suggestion and add matching companions', () => {
  const routing = require('../../scripts/lib/context-routing-index');
  const entries = [{ id: 'skill:postgres-indexing', name: 'postgres-indexing', description: POSTGRES },
    ...Array.from({ length: 30 }, (_, index) => ({ id: `skill:filler-${index}`, name: `filler-${index}`,
      description: `Covers topic${index} area${index} subject${index}.` }))];
  const index = { entries };
  const plain = routing.suggestContext(index, QUERY);
  assert.equal(plain[0].id, 'skill:postgres-indexing');
  const both = routing.suggestWithCompanions(index, QUERY, [userSkill, weakSkill]);
  assert.deepEqual(both.suggestions, plain);
  assert.deepEqual(both.companions.map(item => [item.name, item.sameTopicAs]), [['slow-postgres-queries', 'skill:postgres-indexing']]);
  assert.deepEqual(routing.suggestWithCompanions(index, QUERY, []), { suggestions: plain, companions: [] });
});

test('the opt-in suggestion hook lists ECC suggestions and companions from an absolute snapshot path', () => withFixture(repoRoot => {
  const store = require('../../scripts/lib/context-profile-store');
  const routing = require('../../scripts/lib/context-routing-index');
  const hook = require('../../scripts/hooks/context-prompt-suggestions');
  routingFixture(repoRoot);
  const parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ecc-neighbors-hook-'));
  try {
    const stateRoot = path.join(parent, 'managed');
    store.applyStore({ repoRoot, stateRoot, target: 'claude', selectionMode: 'auto' });
    routing.writeRoutingIndex({ repoRoot, stateRoot });
    const prompt = text => JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: text });
    const env = { ECC_CONTEXT_STATE_ROOT: stateRoot, ECC_CONTEXT_SUGGEST_BUDGET_MS: '1000' };
    const output = result => (typeof result === 'string' ? result : result.stdout);
    const plain = output(hook.run(prompt(QUERY), {}, env));
    assert.match(plain, /skill:postgres-indexing/);
    assert.doesNotMatch(plain, /other installed skills/);
    const file = path.join(parent, 'neighbors.json');
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 'ecc.context-neighbors.v1',
      neighbors: [userSkill, { source: 'user', name: 'meeting-notes', description: 'Take meeting notes and list action items from a meeting.' }] }));
    const both = output(hook.run(prompt(QUERY), {}, { ...env, ECC_CONTEXT_NEIGHBORS: file }));
    assert.ok(both.startsWith(plain), 'the ECC block is unchanged and comes first');
    assert.match(both, /Your other installed skills that also match/);
    assert.match(both, /- "slow-postgres-queries" \("plugin:dba-kit"\): ".*Same topic as ECC's skill:postgres-indexing/);
    const onlyCompanion = output(hook.run(prompt('take meeting notes and list the action items from this meeting'), {},
      { ...env, ECC_CONTEXT_NEIGHBORS: file }));
    assert.doesNotMatch(onlyCompanion, /ECC context suggestions/);
    assert.match(onlyCompanion, /- "meeting-notes" \("user"\)/);
    // An unusable snapshot never costs the user ECC's own suggestions.
    const relative = hook.run(prompt(QUERY), {}, { ...env, ECC_CONTEXT_NEIGHBORS: 'neighbors.json' });
    assert.equal(relative.stdout, plain);
    assert.match(relative.stderr, /ECC_CONTEXT_NEIGHBORS must be an absolute path/);
    fs.writeFileSync(file, 'not json');
    const corrupt = hook.run(prompt(QUERY), {}, { ...env, ECC_CONTEXT_NEIGHBORS: file });
    assert.equal(corrupt.stdout, plain);
    assert.match(corrupt.stderr, /valid JSON/);
    const missing = hook.run(prompt(QUERY), {}, { ...env, ECC_CONTEXT_NEIGHBORS: path.join(parent, 'absent.json') });
    assert.equal(missing.stdout, plain);
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
}));

// CI fixture on the real ECC registry: ECC's decision is identical with and
// without the synthetic neighbors, and the matching ones are listed beside it.
test('the shipped registry keeps ECC\'s selection and lists the matching installed skills', () => {
  const fixture = require('../fixtures/context-selection/neighbor-skills.json');
  const real = (query, neighbors) => resolveTaskContext({ task: task(query), ...(neighbors ? { neighbors } : {}) });
  for (const { query, eccSelected, companions } of fixture.cases) {
    const base = real(query);
    assert.deepEqual(base.selectedIds, eccSelected, query);
    const listed = real(query, fixture.neighbors);
    assert.equal(JSON.stringify(withoutCompanions(listed)), JSON.stringify(base), query);
    assert.deepEqual(listed.companions.map(item => ({ name: item.name, ...(item.sameTopicAs ? { sameTopicAs: item.sameTopicAs } : {}) })),
      companions, query);
  }
});

// Swap/grow the checked file at a deterministic metadata/read boundary. Track
// both path and descriptor metadata so this reproduces the original path race
// as well as exercising the repaired descriptor reader.
function withMetadataRace(file, mutate, action) {
  const canonical = fs.realpathSync(file);
  const original = { openSync: fs.openSync, statSync: fs.statSync, fstatSync: fs.fstatSync };
  const descriptors = new Set();
  let changed = false;
  const change = () => { if (!changed) { changed = true; mutate(); } };
  fs.openSync = function (target, ...args) {
    const fd = original.openSync.call(fs, target, ...args);
    if (target === canonical) descriptors.add(fd);
    return fd;
  };
  fs.statSync = function (target, ...args) {
    const result = original.statSync.call(fs, target, ...args);
    if (target === canonical) change();
    return result;
  };
  fs.fstatSync = function (fd, ...args) {
    const result = original.fstatSync.call(fs, fd, ...args);
    if (descriptors.has(fd)) change();
    return result;
  };
  try { action(); assert.equal(changed, true, 'the fixture exercised the metadata race'); }
  finally { Object.assign(fs, original); }
}

test('snapshot rejects pathname replacement after validation instead of reading the replacement', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbor-race-'));
  try {
    const file = path.join(dir, 'neighbors.json');
    fs.writeFileSync(file, JSON.stringify([userSkill]));
    withMetadataRace(file, () => {
      fs.renameSync(file, `${file}.original`);
      fs.writeFileSync(file, JSON.stringify([{ ...userSkill, name: 'replacement' }]));
    }, () => assert.throws(() => readNeighborSnapshot(file), /changed while reading/));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot enforces its byte ceiling when a checked file grows before reading', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbor-growth-'));
  try {
    const file = path.join(dir, 'neighbors.json');
    fs.writeFileSync(file, JSON.stringify([userSkill]));
    withMetadataRace(file, () => fs.appendFileSync(file, ' '.repeat(4 * 1024 * 1024)),
      () => assert.throws(() => readNeighborSnapshot(file), /changed while reading/));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('discovery skips plugin configuration that grows beyond its bound after validation', () => withFixture(repoRoot => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbor-config-race-'));
  try {
    const config = path.join(home, '.claude');
    const plugin = path.join(home, 'plugin');
    skill(plugin, 'skills/extra', 'extra', 'Plugin configuration must be bounded.');
    write(config, 'plugins/installed_plugins.json', JSON.stringify({ plugins: {
      'extra@market': [{ scope: 'user', installPath: plugin }] } }));
    write(config, 'settings.json', '{}');
    const file = path.join(config, 'settings.json');
    withMetadataRace(file, () => fs.writeFileSync(file,
      JSON.stringify({ enabledPlugins: { 'extra@market': true } }) + ' '.repeat(1024 * 1024)),
    () => assert.deepEqual(discoverNeighborSkills({ repoRoot, target: 'claude', env: {}, home }).neighbors, []));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}));

test('discovery skips skill frontmatter whose file grows beyond its bound after validation', () => withFixture(repoRoot => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbor-skill-race-'));
  try {
    const root = path.join(home, '.codex');
    skill(root, 'skills/growing', 'growing', 'The header looks valid but its file changes.');
    const file = path.join(root, 'skills/growing/SKILL.md');
    withMetadataRace(file, () => fs.appendFileSync(file, 'x'.repeat(256 * 1024)), () => {
      const result = discoverNeighborSkills({ repoRoot, target: 'codex', env: {}, home });
      assert.deepEqual(result.neighbors, []);
      assert.equal(result.skipped, 1);
    });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}));

test('descriptor reads retain legitimate provider skill and snapshot symlinks', t => withFixture(repoRoot => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbor-links-'));
  try {
    const root = path.join(home, '.codex');
    const linked = path.join(home, 'shared');
    skill(linked, 'linked-skill', 'linked-skill', 'A legitimate separately managed provider skill.');
    fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
    try { fs.symlinkSync(path.join(linked, 'linked-skill'), path.join(root, 'skills/linked-skill'), 'dir'); }
    catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
        t.skip('host does not permit symlink creation'); return;
      }
      throw error;
    }
    const result = discoverNeighborSkills({ repoRoot, target: 'codex', env: {}, home });
    assert.deepEqual(result.neighbors.map(item => item.name), ['linked-skill']);
    const snapshot = path.join(home, 'neighbors.json');
    fs.writeFileSync(snapshot, JSON.stringify([userSkill]));
    const alias = path.join(home, 'neighbors-link.json');
    fs.symlinkSync(snapshot, alias, 'file');
    assert.deepEqual(readNeighborSnapshot(alias).neighbors, normalizeNeighbors([userSkill]).neighbors);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}));

test('snapshot rejects non-regular files before reading their content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbor-type-'));
  try {
    assert.throws(() => readNeighborSnapshot(dir), /regular file|EISDIR|EPERM/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot closes its descriptor on a read error and handles short reads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbor-fd-'));
  const file = path.join(dir, 'neighbors.json');
  fs.writeFileSync(file, JSON.stringify([userSkill]));
  const canonical = fs.realpathSync(file);
  const original = { openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync };
  let selected;
  let closed = false;
  let failRead = true;
  fs.openSync = function (target, ...args) {
    const fd = original.openSync.call(fs, target, ...args);
    if (target === canonical) { selected = fd; closed = false; }
    return fd;
  };
  fs.readSync = function (fd, buffer, offset, length, position) {
    if (fd === selected && failRead) throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
    return original.readSync.call(fs, fd, buffer, offset, fd === selected ? Math.min(length, 3) : length, position);
  };
  fs.closeSync = function (fd) {
    if (fd === selected) closed = true;
    return original.closeSync.call(fs, fd);
  };
  try {
    assert.throws(() => readNeighborSnapshot(file), /injected read failure/);
    assert.equal(closed, true, 'the failing reader closes its descriptor');
    failRead = false;
    assert.deepEqual(readNeighborSnapshot(file).neighbors, normalizeNeighbors([userSkill]).neighbors);
    assert.equal(closed, true, 'short reads reach EOF and close the descriptor');
  } finally { Object.assign(fs, original); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('opening a non-regular FIFO cannot hang snapshot discovery', t => {
  if (process.platform === 'win32') { t.skip('POSIX FIFO fixture'); return; }
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbor-fifo-'));
  try {
    const fifo = path.join(dir, 'neighbors.pipe');
    const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 2000 });
    assert.equal(created.status, 0, created.stderr);
    const result = spawnSync(process.execPath, ['-e', [
      'const { readNeighborSnapshot } = require(process.argv[1]);',
      'try { readNeighborSnapshot(process.argv[2]); process.exitCode = 1; }',
      'catch (error) { process.stdout.write(error.message); }'
    ].join('\n'), require.resolve('../../scripts/lib/context-neighbors'), fifo],
    { encoding: 'utf8', timeout: 2000 });
    assert.equal(result.status, 0, String(result.error || result.stderr));
    assert.match(result.stdout, /regular file/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot uses a non-creating read-only open and leaves source permissions unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-neighbor-readonly-'));
  const file = path.join(dir, 'neighbors.json');
  fs.writeFileSync(file, JSON.stringify([userSkill]), { mode: 0o600 });
  const canonical = fs.realpathSync(file);
  const before = fs.statSync(file).mode;
  const open = fs.openSync;
  let inspected = false;
  fs.openSync = function (target, flags, mode) {
    if (target === canonical) {
      inspected = true;
      const writes = fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND
        | fs.constants.O_WRONLY | fs.constants.O_RDWR;
      assert.equal(flags & writes, 0);
      assert.equal(mode, 0o400);
    }
    return open.call(fs, target, flags, mode);
  };
  try {
    assert.deepEqual(readNeighborSnapshot(file).neighbors, normalizeNeighbors([userSkill]).neighbors);
    assert.equal(inspected, true);
    assert.equal(fs.statSync(file).mode, before);
    const missing = path.join(dir, 'missing.json');
    assert.throws(() => readNeighborSnapshot(missing), /ENOENT/);
    assert.equal(fs.existsSync(missing), false, 'reading cannot create a missing snapshot');
  } finally { fs.openSync = open; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('BOM-prefixed plugin configuration and saved snapshots round trip', () => withFixture(repoRoot => {
  const config = path.join(repoRoot, '.claude');
  const plugin = path.join(repoRoot, 'plugin');
  skill(plugin, 'skills/review', 'review', 'Review dependency updates.');
  write(config, 'settings.json', '\uFEFF{"enabledPlugins":{"kit":true}}');
  write(config, 'plugins/installed_plugins.json', '\uFEFF' + JSON.stringify({ plugins: { kit: [{ installPath: plugin }] } }));
  const snapshot = discoverNeighborSkills({ repoRoot, target: 'claude', home: repoRoot, env: {} });
  assert.deepEqual(snapshot.neighbors.map(item => item.name), ['review']);
  write(repoRoot, 'neighbors.json', '\uFEFF' + JSON.stringify(snapshot));
  assert.equal(readNeighborSnapshot(path.join(repoRoot, 'neighbors.json')).neighborsDigest, snapshot.neighborsDigest);
}));

test('invalid UTF-8 cannot silently rewrite discovery metadata', () => withFixture(repoRoot => {
  const config = path.join(repoRoot, '.claude');
  const plugin = path.join(repoRoot, 'plugin');
  skill(plugin, 'skills/extra', 'extra', 'Invalid settings should disable this plugin.');
  write(config, 'plugins/installed_plugins.json', { plugins: { kit: [{ installPath: plugin }] } });
  write(config, 'settings.json', '{"enabledPlugins":{"kit":true},"label":"');
  fs.appendFileSync(path.join(config, 'settings.json'), Buffer.from([0xff, 34, 125]));
  write(config, 'skills/bad/SKILL.md', '---\nname: bad\ndescription: Invalid ');
  const file = path.join(config, 'skills/bad/SKILL.md');
  fs.appendFileSync(file, Buffer.from([0xff]));
  fs.appendFileSync(file, '\n---\n');
  skill(config, 'skills/good', 'good', 'An actual \uFFFD is valid UTF-8.');
  const snapshot = discoverNeighborSkills({ repoRoot, target: 'claude', home: repoRoot, env: {} });
  assert.deepEqual(snapshot.neighbors.map(item => item.name), ['good']);
  assert.equal(snapshot.skipped, 1);
}));

test('description previews never split a supplementary character at the size boundary', () => withFixture(repoRoot => {
  const home = path.join(repoRoot, '.codex');
  const prefix = 'x'.repeat(1023);
  skill(home, 'skills/boundary', 'boundary', prefix + '\u{1F680}tail');
  skill(home, 'skills/fits', 'fits', prefix.slice(1) + '\u{1F680}tail');
  const snapshot = discoverNeighborSkills({ repoRoot, home: repoRoot, env: {} });
  assert.deepEqual(snapshot.neighbors.map(item => item.description), [prefix, prefix.slice(1) + '\u{1F680}']);
  for (const { description } of snapshot.neighbors) assert.equal(Buffer.from(description).toString(), description);
}));

test('discovery validates raw fields before whitespace folding just like snapshot import', () => withFixture(repoRoot => {
  const home = path.join(repoRoot, '.codex');
  skill(home, 'skills/bad', 'bad', 'before\fafter');
  skill(home, 'skills/good', 'good', 'before\t\nafter');
  skill(home, 'skills/name', '"\\uFEFFhidden"', 'Name has an invisible prefix.');
  const snapshot = discoverNeighborSkills({ repoRoot, home: repoRoot, env: {} });
  assert.deepEqual(snapshot.neighbors, [{ source: 'codex:user', name: 'good', description: 'before after' }]);
  assert.equal(snapshot.skipped, 2);
  for (const description of ['before\fafter', 'before\uD800after']) {
    assert.throws(() => normalizeNeighbors([{ name: 'bad', description }]), /description/);
  }
}));

test('frontmatter accepts padded delimiter lines without consuming body text', () => withFixture(repoRoot => {
  const home = path.join(repoRoot, '.codex');
  write(home, 'skills/valid/SKILL.md', '--- \t\r\nname: valid\r\ndescription: Correct.\r\n---  \r\ndescription: Wrong.\r\n---\r\n');
  write(home, 'skills/invalid/SKILL.md', '---\nname: invalid\ndescription: Invalid.\n--- body\n');
  const snapshot = discoverNeighborSkills({ repoRoot, home: repoRoot, env: {} });
  assert.deepEqual(snapshot.neighbors, [{ source: 'codex:user', name: 'valid', description: 'Correct.' }]);
  assert.equal(snapshot.skipped, 1);
}));

test('a Claude project alias of the user skills directory is discovered once', t => withFixture(repoRoot => {
  const config = path.join(repoRoot, '.claude');
  const projectDir = path.join(repoRoot, 'project');
  skill(config, 'skills/shared-kit', 'shared-kit', 'Team helper.');
  fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
  try {
    fs.symlinkSync(path.join(config, 'skills'), path.join(projectDir, '.claude/skills'), 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip('symlinks unavailable');
    throw error;
  }
  const options = { repoRoot, home: repoRoot, env: {}, target: 'claude' };
  assert.deepEqual(discoverNeighborSkills({ ...options, projectDir }), discoverNeighborSkills(options));
  const projectOnly = discoverNeighborSkills({ ...options, projectDir, home: path.join(repoRoot, 'absent') });
  assert.deepEqual(projectOnly.neighbors.map(item => item.source), ['claude:project']);
}));

test('classifying one skill directory exposes its folder and declared name for every kind', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-classify-'));
  try {
    const { classifySkillDirectory, eccCopyKeys } = require('../../scripts/lib/context-neighbors');
    const eccCopies = eccCopyKeys({ entries: [{ name: 'feature', description: 'Help with feature.' }] });
    const classify = (folder, content) => {
      if (content === undefined) fs.mkdirSync(path.join(root, folder), { recursive: true });
      else write(root, `${folder}/SKILL.md`, content);
      return classifySkillDirectory(path.join(root, folder), eccCopies);
    };
    assert.deepEqual(classify('renamed', '---\nname: feature\ndescription: Help with   feature.\n---\n'),
      { kind: 'ecc', folder: 'renamed', declaredName: 'feature' });
    assert.deepEqual(classify('mine', '---\nname: other\ndescription: Mine.\n---\n'),
      { kind: 'neighbor', folder: 'mine', declaredName: 'other', skill: { name: 'other', description: 'Mine.' } });
    assert.deepEqual(classify('unnamed', '---\ndescription: Mine.\n---\n'),
      { kind: 'neighbor', folder: 'unnamed', declaredName: null, skill: { name: 'unnamed', description: 'Mine.' } });
    assert.deepEqual(classify('bare', '---\nname: feature\n---\n'), { kind: 'skipped', folder: 'bare', declaredName: 'feature' });
    assert.deepEqual(classify('broken', '---\nname: [\n---\n'), { kind: 'skipped', folder: 'broken', declaredName: null });
    assert.deepEqual(classify('empty'), { kind: 'missing', folder: 'empty', declaredName: null });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
