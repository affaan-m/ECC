'use strict';

const assert = require('assert');
const {
  normalizeGitHubGitOrigin,
} = require('../../scripts/lib/github-origin');

let passed = 0;
let failed = 0;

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

console.log('\nGitHub origin normalization');

if (test('accepts only authenticated or TLS GitHub origins', () => {
  assert.strictEqual(
    normalizeGitHubGitOrigin('https://github.com/affaan-m/ECC.git'),
    'affaan-m/ecc'
  );
  assert.strictEqual(
    normalizeGitHubGitOrigin('ssh://git@github.com/affaan-m/ECC/'),
    'affaan-m/ecc'
  );
  assert.strictEqual(
    normalizeGitHubGitOrigin('git@github.com:affaan-m/ECC.git'),
    'affaan-m/ecc'
  );
})) passed++; else failed++;

if (test('recognizes the same clone URL with an explicit default port', () => {
  for (const url of [
    'https://github.com:443/affaan-m/ECC.git',
    'ssh://git@github.com:22/affaan-m/ECC.git',
  ]) {
    assert.strictEqual(normalizeGitHubGitOrigin(url), 'affaan-m/ecc', url);
  }
})) passed++; else failed++;

if (test('recognizes GitHub SSH over HTTPS only on its dedicated host and port', () => {
  assert.strictEqual(
    normalizeGitHubGitOrigin('ssh://git@ssh.github.com:443/affaan-m/ECC.git'),
    'affaan-m/ecc'
  );
  for (const url of [
    'ssh://git@ssh.github.com/affaan-m/ECC.git',
    'ssh://git@ssh.github.com:22/affaan-m/ECC.git',
    'https://ssh.github.com:443/affaan-m/ECC.git',
  ]) {
    assert.strictEqual(normalizeGitHubGitOrigin(url), null, url);
  }
})) passed++; else failed++;

if (test('normalizes a trailing slash after the Git suffix', () => {
  for (const url of [
    'https://github.com/affaan-m/ECC.git/',
    'https://github.com:443/affaan-m/ECC.git/',
    'ssh://git@github.com:22/affaan-m/ECC.git/',
    'git@github.com:affaan-m/ECC.git/',
  ]) {
    assert.strictEqual(normalizeGitHubGitOrigin(url), 'affaan-m/ecc', url);
  }
})) passed++; else failed++;

if (test('rejects non-default ports and extra path components', () => {
  for (const url of [
    'https://github.com:8443/affaan-m/ECC.git',
    'ssh://git@github.com:443/affaan-m/ECC.git',
    'https://github.com/affaan-m/ECC/subdir/',
    'https://github.com/affaan-m/ECC/.git/',
    'https://github.com:443/affaan-m/ECC/.git/',
    'ssh://git@github.com:22/affaan-m/ECC/.git/',
    'git@github.com:affaan-m/ECC/.git/',
  ]) {
    assert.strictEqual(normalizeGitHubGitOrigin(url), null, url);
  }
})) passed++; else failed++;

if (test('rejects shorthand and insecure or unrelated origins', () => {
  assert.strictEqual(normalizeGitHubGitOrigin('affaan-m/ECC'), null);
  assert.strictEqual(
    normalizeGitHubGitOrigin('http://github.com/affaan-m/ECC.git'),
    null
  );
  assert.strictEqual(
    normalizeGitHubGitOrigin('https://example.com/affaan-m/ECC.git'),
    null
  );
  assert.strictEqual(normalizeGitHubGitOrigin(null), null);
})) passed++; else failed++;

console.log(`\nPassed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
