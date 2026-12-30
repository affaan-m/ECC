'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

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

for (const file of ['rules/common/performance.md', '.cursor/rules/common-performance.md']) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  assert.ok(text.includes('Opus 4.7 defaults to `xhigh`'), file);
  assert.ok(text.includes('lower saved or session-selected level'), file);
  assert.ok(!text.includes('already starts at `xhigh`'), file);
}

console.log('PASS Spring Boot report freshness, result fields, and effective effort guidance');
