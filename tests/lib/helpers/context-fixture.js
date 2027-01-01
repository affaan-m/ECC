'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const KERNEL = ['configure-ecc', 'context-budget', 'ecc-guide'];

function write(root, relativePath, content) {
  const destination = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, typeof content === 'string' ? content : JSON.stringify(content));
}

function update(root, relativePath, transform) {
  const value = JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
  write(root, relativePath, transform(value));
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-context-contract-'));
  const ids = [...KERNEL, 'feature', 'shared'];
  for (const id of ids) {
    write(root, `skills/${id}/SKILL.md`, `---\nname: ${id}\ndescription: Help with ${id}.\n---\n\n# ${id}\n\nInstructions remain on demand.\n`);
  }
  write(root, 'skills/feature/references/details.md', 'Resource content.\n');
  write(root, 'manifests/install-modules.json', {
    version: 1,
    modules: [{
      id: 'workflow-quality', kind: 'skills',
      paths: ids.map(id => `skills/${id}`), targets: ['claude', 'codex'],
      dependencies: [], defaultInstall: true, cost: 'light', stability: 'stable',
    }],
  });
  write(root, 'manifests/context-packs/skill-registry@1.json', {
    schemaVersion: 1, id: 'skill-registry@1',
    inventory: { source: 'manifests/install-modules.json', skillsRoot: 'skills' },
    overrides: [],
  });
  for (const id of ['lean@1', 'full@1']) {
    write(root, `manifests/context-profiles/${id}.json`, {
      schemaVersion: 1, id, description: `${id} discovery projection.`,
      registryId: 'skill-registry@1',
      selection: {
        eager: id === 'full@1' ? 'all' : KERNEL.map(name => `skill:${name}`),
        required: KERNEL.map(name => `skill:${name}`), remainder: 'routed',
      },
      budget: { tokens: 8000, mode: id === 'full@1' ? 'report-only' : 'blocking' },
    });
  }
  return root;
}

function withFixture(fn) {
  const root = fixture();
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function createDirectoryLink(source, destination, platform = process.platform) {
  fs.symlinkSync(source, destination, platform === 'win32' ? 'junction' : 'dir');
}

function skill(root, relative, name, description) {
  write(root, path.join(relative, 'SKILL.md'), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\nBody\n`);
}

const POSTGRES = 'Tune slow postgres queries with index design, explain analyze plans and query rewrites.';
const QUERY = 'tune these slow postgres queries with better index design and explain analyze plans';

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

const userSkill = { source: 'plugin:dba-kit', name: 'slow-postgres-queries',
  description: 'Tune slow postgres queries: better index design, explain analyze plans for slow postgres queries.' };
const nearSkill = { source: 'plugin:dba-kit', name: 'slow-query-tuner',
  description: 'Tune slow postgres queries: index design, explain analyze plans, slow query plans and postgres query rewrites.' };
const weakSkill = { source: 'user', name: 'sql-style', description: 'Format postgres SQL files with a consistent style.' };

module.exports = { KERNEL, POSTGRES, QUERY, createDirectoryLink, fixture, nearSkill, routingFixture, skill, update, userSkill, weakSkill, withFixture, write };
