'use strict';

/**
 * Replay-safe tool calls: declared determinism and effect class per tool,
 * content-addressed fixtures, and fail-closed replay.
 *
 * Framework 4 of the eval-harness set (replay-safe branch and diff, first
 * slices). Modes:
 *   record  call the live implementation, store the response under the
 *           canonical hash of (tool, args);
 *   replay  never call the live implementation; return the stored response
 *           or fail with tool.fixture_missing. Tools declared SE3 or above
 *           fail with tool.effect_forbidden regardless of fixtures.
 *
 * Money-touching or counterparty-facing tools never get permissive replay.
 */

const fs = require('fs');
const path = require('path');

const { readFileWithSharingRetry, writeFileAtomic } = require('../atomic-write');
const { canonicalJson, hashValue } = require('./canonical');
const envelope = require('./envelope');

class ReplayError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ReplayError';
    this.code = code;
    Object.assign(this, details);
  }
}

function fixtureIdentity(tool, args) {
  // Use the same root JSON snapshot in record and replay. A live toJSON(key)
  // must not see a different holder key inside the fixture identity envelope.
  const snapshot = JSON.parse(canonicalJson(args));
  return { key: hashValue({ tool, args: snapshot }), args_hash: hashValue(snapshot) };
}

class FixtureStore {
  constructor(dir) {
    this.dir = path.resolve(dir);
    fs.mkdirSync(this.dir, { recursive: true });
  }

  key(tool, args) {
    return fixtureIdentity(tool, args).key;
  }

  pathFor(key) {
    return path.join(this.dir, `${key}.json`);
  }

  has(tool, args) {
    return fs.existsSync(this.pathFor(this.key(tool, args)));
  }

  put(tool, args, response) {
    const { key, args_hash } = fixtureIdentity(tool, args);
    // Hash and persist one plain JSON value, without invoking a response's
    // serializer again under the record's different 'response' holder key.
    const snapshot = JSON.parse(canonicalJson(response));
    const record = {
      key,
      tool,
      args_hash,
      response_hash: hashValue(snapshot),
      response: snapshot,
    };
    writeFileAtomic(this.pathFor(key), canonicalJson(record) + '\n');
    return record;
  }

  get(tool, args) {
    const { key, args_hash } = fixtureIdentity(tool, args);
    const filePath = this.pathFor(key);
    if (!fs.existsSync(filePath)) {
      throw new ReplayError('tool.fixture_missing', `no fixture for ${tool} (${key.slice(0, 16)})`, { tool, key });
    }
    let record;
    try {
      record = JSON.parse(readFileWithSharingRetry(filePath, 'utf8'));
    } catch (_error) {
      throw new ReplayError('tool.fixture_corrupt', `fixture ${key.slice(0, 16)} is not valid JSON`, { tool, key });
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)
        || typeof record.tool !== 'string' || !Object.hasOwn(record, 'response')
        || ['key', 'args_hash', 'response_hash'].some(field =>
          typeof record[field] !== 'string' || !envelope.HASH_PATTERN.test(record[field]))) {
      throw new ReplayError('tool.fixture_corrupt', `fixture ${key.slice(0, 16)} has invalid record fields`, { tool, key });
    }
    if (record.key !== key || record.tool !== tool || record.args_hash !== args_hash) {
      throw new ReplayError('tool.fixture_mismatch', `fixture ${key.slice(0, 16)} was recorded for different arguments`, { tool, key });
    }
    if (record.response_hash !== hashValue(record.response)) {
      throw new ReplayError('tool.fixture_mismatch', `fixture ${key.slice(0, 16)} response hash does not match its content`, { tool, key });
    }
    return record;
  }
}

/**
 * tools: { name: { effect_class, determinism: 'deterministic'|'nondeterministic', impl(args) } }
 * options: { mode: 'record'|'replay', store: FixtureStore, maxEffectClass: 'SE2', onCall(entry) }
 * Record calls return a Promise only when the implementation returns a thenable.
 */
function createReplayer(tools, options = {}) {
  const mode = options.mode || 'replay';
  const store = options.store;
  const maxRank = envelope.effectRank(options.maxEffectClass || 'SE2');
  if (!['record', 'replay'].includes(mode)) {
    throw new ReplayError('replay.bad_mode', `mode must be record or replay, got ${mode}`);
  }
  if (!store) {
    throw new ReplayError('replay.no_store', 'a FixtureStore is required');
  }
  const declaredTools = new Map();
  for (const [name, tool] of Object.entries(tools)) {
    const effectClass = tool && typeof tool === 'object' ? tool.effect_class : undefined;
    if (!envelope.EFFECT_CLASSES.includes(effectClass)) {
      throw new ReplayError('replay.bad_declaration', `tool ${name} must declare an effect_class`);
    }
    if (!['deterministic', 'nondeterministic'].includes(tool.determinism)) {
      throw new ReplayError('replay.bad_declaration', `tool ${name} must declare determinism`);
    }
    declaredTools.set(name, {
      tool,
      impl: tool.impl,
      effectClass,
      rank: envelope.effectRank(effectClass),
    });
  }

  const calls = [];
  const emit = (entry) => {
    calls.push(entry);
    if (typeof options.onCall === 'function') {
      options.onCall(entry);
    }
  };

  return {
    mode,
    calls,
    call(name, args = {}) {
      const entry = typeof name === 'string' ? declaredTools.get(name) : undefined;
      if (!entry) {
        throw new ReplayError('tool.unknown', `tool ${typeof name === 'string' ? name : typeof name} is not declared`);
      }
      const { tool, impl, effectClass, rank } = entry;
      if (rank > maxRank) {
        emit({ tool: name, mode, status: 'refused', code: 'tool.effect_forbidden' });
        throw new ReplayError('tool.effect_forbidden', `tool ${name} is ${effectClass}, above the allowed ${options.maxEffectClass || 'SE2'}`, { tool: name });
      }
      if (mode === 'replay') {
        if (rank >= envelope.effectRank('SE3')) {
          emit({ tool: name, mode, status: 'refused', code: 'tool.effect_forbidden' });
          throw new ReplayError('tool.effect_forbidden', `tool ${name} (${effectClass}) can never be replayed`, { tool: name });
        }
        const record = store.get(name, args);
        emit({ tool: name, mode, status: 'replayed', fixture_key: record.key, args_hash: record.args_hash, response_hash: record.response_hash });
        return record.response;
      }
      // Keep fixture identity at invocation time, even if the caller or the
      // implementation changes a nested argument before an async result settles.
      const invocationArgs = JSON.parse(canonicalJson(args));
      const response = Reflect.apply(impl, tool, [args]);
      const recordResponse = (resolved) => {
        const record = store.put(name, invocationArgs, resolved);
        emit({ tool: name, mode, status: 'recorded', fixture_key: record.key, args_hash: record.args_hash, response_hash: record.response_hash });
        return resolved;
      };
      // Persist settled values, never the Promise object or a failed request.
      if (response && typeof response.then === 'function') {
        return Promise.resolve(response).then(recordResponse);
      }
      return recordResponse(response);
    },
  };
}

module.exports = {
  ReplayError,
  FixtureStore,
  createReplayer,
  EFFECT_FENCE_PRELOAD: path.join(__dirname, 'effect-fence.js'),
};
