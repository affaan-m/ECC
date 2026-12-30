'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveWindowsBashCandidates } = require('../../scripts/lib/windows-bash');

const root = path.join(__dirname, '..', '..');
const skills = [
  'skills/springboot-verification/SKILL.md',
  'pi/core/skills/springboot-verification/SKILL.md',
];

for (const file of skills) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  assert.ok(text.includes('./gradlew cleanTest test jacocoTestReport --no-build-cache'), file);
  assert.ok(text.includes('./gradlew :app:cleanIntegrationTest :app:integrationTest :app:jacocoTestReport --no-build-cache'), file);
  assert.ok(text.includes('R required skips, O optional skips, L% line coverage, B% branch coverage'), file);
}
assert.strictEqual(
  fs.readFileSync(path.join(root, skills[0]), 'utf8'),
  fs.readFileSync(path.join(root, skills[1]), 'utf8'),
  'canonical and Pi Spring Boot guidance must match'
);

// Run the documented password scan, so the guidance is checked by what it finds.
function passwordScan(file) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  const commands = text.split(/\r?\n/).filter(line => /^grep .*"password/.test(line));
  assert.ok(commands.length > 0, `${file}: password scan not found`);
  return commands;
}

const scan = passwordScan(skills[0]);
for (const locale of ['es', 'tr', 'zh-CN']) {
  const file = `docs/${locale}/skills/springboot-verification/SKILL.md`;
  assert.deepStrictEqual(passwordScan(file), scan, `${file}: password scan must match the canonical skill`);
}

// Each line is [content, whether the scan must report it].
const sources = {
  'src/main/java/Db.java': [
    ['String password = "hardcoded";', true],
    ['String dbPassword = "hardcoded";', true],
    ['static final String DB_PASSWORD = "hardcoded";', true],
    ['@Cfg(password = "${DB_PASSWORD:hardcoded}")', true],
    ['@Cfg(password = "${A}demo")', true],
    ['@Cfg(password = "${DB_PASSWORD}")', false],
    ['@Cfg(password = "${DB_PASSWORD:}")', false],
    ['@Cfg(password = "${A:${B}}")', false],
    ['String password = "";', false],
    ['String password = request.getPassword();', false],
    ['@Value("${db.password}") String password;', false],
    ['if (password == "x") {}', false],
  ],
  'src/main/resources/application.yml': [
    ['  password: hardcoded', true],
    ['  password: "hardcoded"', true],
    ["  password: 'hardcoded'", true],
    ['  dbPassword: hardcoded', true],
    ['  password: ${DB_PASSWORD:hardcoded}', true],
    ['  password: hardcoded # was: ${DB_PASSWORD}', true],
    ['  password: $hardcoded', true],
    ['  password: "}demo"', true],
    ['  password: "#demo"', true],
    ['  password: ${A}demo', true],
    ['  password: ${A:${B}}', false],
    ['  db: {password: ${A}, user: x}', false],
    ['  password: ${DB_PASSWORD}', false],
    ['  password: "${DB_PASSWORD}"', false],
    ['  password: ${DB_PASSWORD:}  # from env', false],
    ['  password: ""', false],
    ['  password:', false],
    ['  password-policy: strict', false],
  ],
  'src/main/resources/application-prod.yaml': [
    ['  password: hardcoded', true],
    ['  dbPassword: ${DB_PASSWORD}', false],
  ],
  // Written with CRLF line endings, as Windows checkouts have.
  'src/main/resources/application.properties': [
    ['spring.datasource.password=hardcoded', true],
    ['dbPassword=hardcoded', true],
    ['app.password = "hardcoded"', true],
    ['app.password="}demo"', true],
    ['app.password="#demo"', true],
    ['app.password=${A}demo', true],
    ['app.password=""', false],
    ['app.password=${DB_PASSWORD:}', false],
    ['app.password=${A:${B}}', false],
    ['spring.datasource.password=${DB_PASSWORD}', false],
    ['spring.datasource.password=', false],
  ],
};

function runScan(bash, keep) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-springboot-scan-'));
  try {
    const expected = [];
    for (const [file, allLines] of Object.entries(sources)) {
      const lines = allLines.filter(keep);
      const eol = file.endsWith('.properties') ? '\r\n' : '\n';
      fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      fs.writeFileSync(path.join(project, file), lines.map(([line]) => line + eol).join(''));
      lines.forEach(([, reported], index) => { if (reported) expected.push(`${file}:${index + 1}`); });
    }
    const found = [];
    const statuses = [];
    for (const command of scan) {
      const result = spawnSync(bash, ['-c', command], { cwd: project, encoding: 'utf8', timeout: 10000 });
      assert.ifError(result.error);
      assert.strictEqual(result.stderr, '', command);
      statuses.push(result.status);
      found.push(...result.stdout.split(/\r?\n/).filter(Boolean).map(line => line.split(':', 2).join(':')));
    }
    return { expected: expected.sort(), found: found.sort(), statuses };
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}

let scanResult = 'password scan';
const bash = process.platform === 'win32' ? resolveWindowsBashCandidates(['bash.exe', 'bash'])[0] : 'bash';
if (!bash || spawnSync(bash, ['-c', ':']).error?.code === 'ENOENT') {
  scanResult = 'password scan SKIPPED (no POSIX bash on PATH)';
} else {
  const mixed = runScan(bash, () => true);
  assert.deepStrictEqual(mixed.found, mixed.expected, 'scan must report exactly the hardcoded passwords');
  const clean = runScan(bash, ([, reported]) => !reported);
  assert.deepStrictEqual(clean.found, [], 'scan must stay quiet when only placeholders are present');
  assert.ok(clean.statuses.every(status => status === 1), 'grep must exit 1 when nothing matches');
}

for (const file of ['rules/common/performance.md', '.cursor/rules/common-performance.md']) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  assert.ok(text.includes('Opus 4.7 defaults to `xhigh`'), file);
  assert.ok(text.includes('lower saved or session-selected level'), file);
  assert.ok(!text.includes('already starts at `xhigh`'), file);
}

console.log(`PASS Spring Boot report freshness, result fields, ${scanResult}, and effective effort guidance`);
