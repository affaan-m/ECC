const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let passed = 0;
let failed = 0;

const repoRoot = path.resolve(__dirname, '..', '..');
const cliPath = path.join(
  repoRoot,
  'skills',
  'continuous-learning-v2',
  'scripts',
  'instinct-cli.py'
);

function detectPython3() {
  for (const bin of ['python3', 'python']) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (r.status === 0 && /Python 3/.test(r.stdout + r.stderr)) return bin;
  }
  return null;
}

const PYTHON3 = detectPython3();
if (!PYTHON3) {
  console.log('\n=== Testing instinct-cli.py evolve clustering ===\n');
  console.log('  - skipped: Python 3 not found in PATH');
  console.log('\nPassed: 0');
  console.log('Failed: 0');
  process.exit(0);
}

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed += 1;
  }
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-instinct-cli-evolve-'));
}

function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeInstinct(root, id, trigger, confidence = 0.8, domain = 'workflow') {
  const filePath = path.join(root, 'instincts', 'personal', `${id}.yaml`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    [
      '---',
      `id: ${id}`,
      `trigger: ${trigger}`,
      `confidence: ${confidence}`,
      `domain: ${domain}`,
      'scope: global',
      '---',
      '',
      '## Action',
      '',
      `Action for ${id}.`,
      '',
    ].join('\n')
  );
}

// cwd is the temp dir (not a git repo) so project detection falls back to
// global scope and the fixture instincts are the only ones loaded.
function runEvolve(root, args = []) {
  return spawnSync(PYTHON3, [cliPath, 'evolve', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      CLV2_HOMUNCULUS_DIR: root,
      HOME: path.join(root, 'home'),
      USERPROFILE: path.join(root, 'home'),
      CLAUDE_PROJECT_DIR: '',
    },
  });
}

function clusterCount(stdout) {
  const match = stdout.match(/Potential skill clusters found:\s*(\d+)/);
  assert.ok(match, `cluster count missing from output:\n${stdout}`);
  return Number(match[1]);
}

console.log('\n=== Testing instinct-cli.py evolve clustering ===\n');

// evolve refuses to analyze fewer than 3 instincts, so each fixture adds a
// filler whose trigger shares no keywords with the pair under test.
const FILLER = ['filler-unrelated', 'when rotating expired signing certificates'];

test('instincts with overlapping trigger keywords form one cluster', () => {
  const root = createTempDir();
  try {
    writeInstinct(root, 'l10n-merge', 'when adding a language to the localization dictionary');
    writeInstinct(root, 'l10n-verify', 'when verifying the localization dictionary for a language');
    writeInstinct(root, ...FILLER);

    const result = runEvolve(root);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(clusterCount(result.stdout), 1);
  } finally {
    cleanupDir(root);
  }
});

test('unrelated triggers do not cluster together', () => {
  const root = createTempDir();
  try {
    writeInstinct(root, 'docker-build', 'when building container images for deployment');
    writeInstinct(root, 'sql-index', 'when tuning slow database queries');
    writeInstinct(root, ...FILLER);

    const result = runEvolve(root);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(clusterCount(result.stdout), 0);
  } finally {
    cleanupDir(root);
  }
});

test('a single shared keyword is not enough to cluster', () => {
  const root = createTempDir();
  try {
    writeInstinct(root, 'bash-archives', 'when sampling compressed archives with bash pipelines');
    writeInstinct(root, 'bash-signing', 'when inspecting bash exit codes after failures');
    writeInstinct(root, ...FILLER);

    const result = runEvolve(root);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(clusterCount(result.stdout), 0);
  } finally {
    cleanupDir(root);
  }
});

test('triggers in other scripts cluster like English ones', () => {
  const cases = [
    ['базы данных миграции скриптов', 'при написании скриптов миграции базы данных', 'при проверке скриптов миграции базы данных'],
    ['데이터베이스 마이그레이션 스크립트를', '데이터베이스 마이그레이션 스크립트를 작성할 때', '데이터베이스 마이그레이션 스크립트를 검토할 때'],
    // No spaces between words, and readable again in the cluster name.
    ['数据库迁移脚本', '编写数据库迁移脚本时', '审查数据库迁移脚本时'],
    ['组件 单元测试', '为新组件编写单元测试时', '为修改过的组件运行单元测试时'],
    ['データベース 移行スクリプト', 'データベースの移行スクリプトを書くとき', 'データベースの移行スクリプトをレビューするとき'],
    ['ファイル 読み込む', 'ファイルを読み込むとき', '古いファイルを読み込むとき'],
  ];
  for (const [label, first, second] of cases) {
    const root = createTempDir();
    try {
      writeInstinct(root, 'first', first);
      writeInstinct(root, 'second', second);
      writeInstinct(root, ...FILLER);

      const result = runEvolve(root);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(`1. Cluster: "${label}"`), `no cluster "${label}" in:\n${result.stdout}`);
    } finally {
      cleanupDir(root);
    }
  }
});

test('one shared word or a preposition does not cluster triggers in other scripts', () => {
  const root = createTempDir();
  try {
    writeInstinct(root, 'ru-database', 'при работе с базой');
    writeInstinct(root, 'ru-documents', 'при работе с документами');
    writeInstinct(root, 'zh-review', '审查代码时');
    writeInstinct(root, 'zh-commit', '提交代码时');
    writeInstinct(root, 'zh-query-database', '查询数据库时');
    writeInstinct(root, 'zh-backup-database', '当备份数据库的时候');
    writeInstinct(root, 'ja-read', 'ファイルを読み込むとき');
    writeInstinct(root, 'ja-write', 'ファイルを書き込むとき');
    writeInstinct(root, 'ja-test', 'テストするとき');
    writeInstinct(root, 'ja-deploy', 'デプロイするとき');
    writeInstinct(root, 'ja-check-database', 'データベースを確認するとき');
    writeInstinct(root, 'ja-delete-database', 'データベースを削除するとき');

    const result = runEvolve(root);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(clusterCount(result.stdout), 0, result.stdout);
  } finally {
    cleanupDir(root);
  }
});

test('preview command name matches the file --generate writes', () => {
  const root = createTempDir();
  try {
    writeInstinct(root, 'reddit-scrape', 'when extracting data from Reddit pages');
    writeInstinct(root, 'filler-one', 'when rotating expired signing certificates', 0.8, 'testing');
    writeInstinct(root, 'filler-two', 'when pruning stale feature branches', 0.8, 'testing');

    const preview = runEvolve(root);
    assert.strictEqual(preview.status, 0, preview.stderr);

    const match = preview.stdout.match(/^\s+\/(\S+)$/m);
    assert.ok(match, `no command candidate in output:\n${preview.stdout}`);
    const previewName = match[1];

    // The old preview stripped every "a " occurrence, mangling "data from"
    // into "datfrom" and advertising a name --generate never wrote.
    assert.ok(
      !previewName.includes('datfrom'),
      `preview mangled the trigger: ${previewName}`
    );

    const generated = runEvolve(root, ['--generate']);
    assert.strictEqual(generated.status, 0, generated.stderr);

    const commandFile = path.join(root, 'evolved', 'commands', `${previewName}.md`);
    assert.ok(
      fs.existsSync(commandFile),
      `expected ${commandFile}, got: ${fs.readdirSync(path.join(root, 'evolved', 'commands')).join(', ')}`
    );
  } finally {
    cleanupDir(root);
  }
});

console.log(`\nPassed: ${passed}`);
console.log(`Failed: ${failed}`);

process.exit(failed > 0 ? 1 : 0);
