'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { test } = require('node:test');
const { runWatch } = require('../../scripts/loop-status');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'loop-status.js');
const NOW = '2026-05-01T12:00:00.000Z';

function message(id, text) {
  return {
    timestamp: NOW,
    sessionId: id,
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

function writeTranscript(projectDir, id, text = 'progress') {
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, `${id}.jsonl`), JSON.stringify(message(id, text)) + '\n');
}

function profileFixture() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-status-profile-'));
  const profileDir = path.join(homeDir, 'isolated profile');
  return {
    homeDir,
    profileDir,
    legacyDir: path.join(homeDir, '.claude', 'projects', '-legacy-project'),
    projectDir: path.join(profileDir, 'projects', '-isolated-project'),
  };
}

function run(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 10000,
  });
}

test('discovers transcripts from CLAUDE_CONFIG_DIR without scanning the legacy profile', () => {
  const { homeDir, profileDir, legacyDir, projectDir } = profileFixture();
  try {
    writeTranscript(legacyDir, 'legacy', 'legacy profile');
    writeTranscript(projectDir, 'isolated', 'isolated profile');
    const env = { HOME: homeDir, USERPROFILE: homeDir, CLAUDE_CONFIG_DIR: profileDir };
    const result = run(['--now', NOW, '--json'], env);
    assert.strictEqual(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.strictEqual(payload.source.transcriptRoot, path.join(profileDir, 'projects'));
    assert.deepStrictEqual(payload.sessions.map(session => session.sessionId), ['isolated']);

    const explicit = run(['--home', homeDir, '--now', NOW, '--json'], env);
    assert.deepStrictEqual(JSON.parse(explicit.stdout).sessions.map(session => session.sessionId), ['legacy']);
    const fallback = run(['--now', NOW, '--json'], { ...env, CLAUDE_CONFIG_DIR: '' });
    assert.deepStrictEqual(JSON.parse(fallback.stdout).sessions.map(session => session.sessionId), ['legacy']);
    const missing = run(['--now', NOW, '--json'], { ...env, CLAUDE_CONFIG_DIR: path.join(homeDir, 'missing profile') });
    assert.deepStrictEqual(JSON.parse(missing.stdout).sessions, []);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('watch discovers a new transcript after the first frame through a synchronous handshake', async () => {
  const { homeDir, profileDir, projectDir } = profileFixture();
  const original = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    log: console.log,
  };
  const frames = [];
  try {
    writeTranscript(projectDir, 'first');
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.CLAUDE_CONFIG_DIR = profileDir;
    console.log = line => {
      frames.push(JSON.parse(line));
      if (frames.length === 1) writeTranscript(projectDir, 'second');
    };
    await runWatch({ json: true, now: NOW, watch: true, watchCount: 2, watchIntervalSeconds: 0.001 });
    assert.strictEqual(frames.length, 2);
    assert.deepStrictEqual(frames[0].sessions.map(session => session.sessionId), ['first']);
    assert.deepStrictEqual(frames[1].sessions.map(session => session.sessionId).sort(), ['first', 'second']);
  } finally {
    console.log = original.log;
    for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
