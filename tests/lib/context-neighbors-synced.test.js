'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { QUERY, nearSkill, routingFixture, skill, userSkill, withFixture, write } = require('./helpers/context-fixture');
const { discoverNeighborSkills } = require('../../scripts/lib/context-neighbors');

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
  const unusable = { 'UTF-16': Buffer.from(`\ufeff${off}`, 'utf16le'), 'a Latin-1 byte': Buffer.from(off.replace(/^\{/, '{"note":"\u00e9",'), 'latin1'),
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

