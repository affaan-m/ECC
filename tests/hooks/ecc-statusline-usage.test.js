'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

test('actual statusline usage display is opt-in and leaves provider settings alone', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-statusline-usage-'));
  try {
    const payload = { model: { display_name: 'Claude fixture' }, context_window: { remaining_percentage: 80 },
      rate_limits: { five_hour: { used_percentage: 20, resets_at: Math.floor(Date.now() / 1000) + 3600 } } };
    const render = value => {
      const child = spawnSync(process.execPath, [path.resolve(__dirname, '../../scripts/hooks/ecc-statusline.js')], {
        input: JSON.stringify(payload), encoding: 'utf8', timeout: 5000,
        env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home,
          ECC_STATUSLINE_USAGE: value, ECC_BAR_GLYPHS: 'ascii' },
      });
      assert.equal(child.status, 0, child.stderr);
      return child.stdout;
    };
    assert.equal(render('0').split('\n').length, 1);
    assert.ok(render('1').split('\n').length >= 2);
    assert.match(render('1'), /5h/);
    assert.deepEqual(fs.readdirSync(home), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

for (const hasSelectedPlugins of [true, false]) {
  test(`selected Claude profile plugin metadata ${hasSelectedPlugins ? 'is displayed' : 'never borrows the default'}`, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-statusline-profile-'));
    try {
      const selected = path.join(home, 'selected-profile');
      const writePlugins = (directory, id) => {
        fs.mkdirSync(path.join(directory, 'plugins'), { recursive: true });
        fs.writeFileSync(path.join(directory, 'plugins', 'installed_plugins.json'),
          JSON.stringify({ version: 2, plugins: { [id]: [{ version: '7.8.9' }] } }));
        fs.writeFileSync(path.join(directory, 'settings.json'),
          JSON.stringify({ enabledPlugins: { [id]: true } }));
      };
      writePlugins(path.join(home, '.claude'), 'default-profile-marker@fixture');
      if (hasSelectedPlugins) writePlugins(selected, 'selected-profile-marker@fixture');
      const child = spawnSync(process.execPath, [path.resolve(__dirname, '../../scripts/hooks/ecc-statusline.js')], {
        input: JSON.stringify({ model: { display_name: 'Claude fixture' } }),
        encoding: 'utf8', timeout: 5000,
        env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: selected,
          ECC_STATUSLINE_USAGE: '1', ECC_BAR_GLYPHS: 'ascii' },
      });
      assert.equal(child.status, 0, child.stderr);
      assert.doesNotMatch(child.stdout, /default-profile-marker/);
      if (hasSelectedPlugins) assert.match(child.stdout, /selected-profile-marker/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

function taskFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-statusline-tasks-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const todos = path.join(home, 'todos');
  fs.mkdirSync(todos);
  return { home, todos };
}

function display(home, payload, options = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home,
    ECC_STATUSLINE_USAGE: '0', ECC_STATUSLINE_COMPACT: '0', TERM: 'xterm', ...options };
  if (!Object.hasOwn(options, 'NO_COLOR')) delete env.NO_COLOR;
  const child = spawnSync(process.execPath, [path.resolve(__dirname, '../../scripts/hooks/ecc-statusline.js')], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 5000, env, cwd: home,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /Claude/);
  return child.stdout;
}

test('task selection never borrows a longer session with the same prefix', t => {
  const { home, todos } = taskFixture(t);
  fs.writeFileSync(path.join(todos, 'fixture-other-agent-main.json'),
    JSON.stringify([{ status: 'in_progress', activeForm: 'Other task' }]));
  assert.doesNotMatch(display(home, { session_id: 'fixture' }), /Other task/);
  assert.match(display(home, { session_id: 'fixture-other' }), /Other task/);
});

test('newer directories cannot mask tasks and completed sessions stay clear', t => {
  const { home, todos } = taskFixture(t);
  const first = path.join(todos, 'fixture-agent-main.json');
  fs.writeFileSync(first, JSON.stringify([{ status: 'in_progress', activeForm: 'Current task' }]));
  fs.utimesSync(first, 100, 100);
  fs.mkdirSync(path.join(todos, 'fixture-agent-directory.json'));
  assert.match(display(home, { session_id: 'fixture' }), /Current task/);
  fs.writeFileSync(path.join(todos, 'fixture-agent-new.json'), '[]');
  assert.doesNotMatch(display(home, { session_id: 'fixture' }), /Current task/);
});

test('all layouts accept used-only context and prefer explicit zero remaining', t => {
  const { home } = taskFixture(t);
  for (const options of [{}, { ECC_STATUSLINE_USAGE: '1' },
    { ECC_STATUSLINE_USAGE: '1', ECC_STATUSLINE_COMPACT: '1' }]) {
    const render = context => display(home, { context_window: context }, options);
    assert.match(render({ used_percentage: 20 }), /24%/);
    assert.match(render({ remaining_percentage: 0, used_percentage: 20 }), /100%/);
    assert.doesNotMatch(render({ remaining_percentage: 'bad', used_percentage: 120 }), /%/);
  }
});

test('NO_COLOR and dumb terminals remove styling without losing layout', t => {
  const { home } = taskFixture(t);
  const payload = { context_window: { remaining_percentage: 80 } };
  for (const mode of ['0', '1']) {
    const render = options => display(home, payload, { ECC_STATUSLINE_USAGE: mode, ...options });
    const styled = render({});
    assert.ok(styled.includes('\x1b['));
    const plain = require('node:util').stripVTControlCharacters(styled);
    assert.equal(render({ NO_COLOR: '1' }), plain);
    assert.equal(render({ TERM: 'dumb' }), plain);
  }
});

test('malformed cost or cache data cannot hide valid session metrics', t => {
  const { home } = taskFixture(t);
  const payload = {
    cost: { total_cost_usd: '1.20', total_lines_added: 4, total_lines_removed: -1 },
    rate_limits: { five_hour: { used_percentage: 12 } },
    context_window: { current_usage: { cache_read_input_tokens: 10, input_tokens: -1 } },
  };
  const output = display(home, payload, { ECC_STATUSLINE_USAGE: '1' });
  assert.match(output, /12%/);
  assert.match(output, /\+4\/-0/);
  assert.doesNotMatch(output, /cache|\$/);
  fs.writeFileSync(path.join(home, 'ecc-metrics-fixture.json'),
    JSON.stringify({ total_cost_usd: '1.2', first_timestamp: 'invalid', tool_count: 8 }));
  const regular = display(home, { session_id: 'fixture' }, { TMPDIR: home, TMP: home, TEMP: home });
  assert.match(regular, /8t/);
  assert.doesNotMatch(regular, /NaN|\$/);
});

test('model, task, path and plugin labels cannot add lines or terminal styling', t => {
  const { home, todos } = taskFixture(t);
  fs.writeFileSync(path.join(todos, 'fixture-agent-main.json'),
    JSON.stringify([{ status: 'in_progress', activeForm: 'Review\r\n测试' }]));
  fs.mkdirSync(path.join(home, 'plugins'));
  fs.writeFileSync(path.join(home, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'Extra\nPlugin@fixture': [{ version: '1\x1b[2J.2' }] } }));
  const payload = { session_id: 'fixture', model: { display_name: 'Claude\x1b[2J\nModel' },
    workspace: { current_dir: path.join(home, 'my\u2028project') } };
  for (const options of [{}, { ECC_STATUSLINE_USAGE: '1' },
    { ECC_STATUSLINE_USAGE: '1', ECC_STATUSLINE_COMPACT: '1' }]) {
    const output = display(home, payload, options);
    assert.ok(output.includes('\x1b[2m'));
    assert.ok(!output.includes('\x1b[2J'));
    assert.match(output, /Claude Model/);
    assert.match(output, /Review 测试/);
    assert.match(output, /my project/);
    const full = options.ECC_STATUSLINE_USAGE && !options.ECC_STATUSLINE_COMPACT;
    assert.equal(output.split('\n').length, full ? 2 : 1);
    if (full) assert.match(output, /Extra Plugin.*1\.2/);
  }
});
