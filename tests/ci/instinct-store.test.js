#!/usr/bin/env node
'use strict';

/**
 * Tests for scripts/lib/instinct-store.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const storePath = path.join(__dirname, '..', '..', 'scripts', 'lib', 'instinct-store.js');
const sessionStartPath = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'session-start.js');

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

function loadStore() {
  delete require.cache[require.resolve(storePath)];
  return require(storePath);
}

function withEnv(env, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = Object.prototype.hasOwnProperty.call(process.env, key)
      ? process.env[key]
      : undefined;
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function writeInstinct(filePath, instinct) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const confidence = Object.prototype.hasOwnProperty.call(instinct, 'confidence')
    ? `confidence: ${instinct.confidence}\n`
    : '';
  const trigger = instinct.trigger ? `trigger: ${instinct.trigger}\n` : '';
  const domain = instinct.domain ? `domain: ${instinct.domain}\n` : '';
  fs.writeFileSync(
    filePath,
    `---\nid: ${instinct.id}\n${trigger}${confidence}${domain}---\n${instinct.content || ''}\n`
  );
}

function runTests() {
  console.log('\n=== Testing instinct-store ===\n');

  let passed = 0;
  let failed = 0;

  if (test('session-start requires instinct-store and does not keep a local parseInstinctFile', () => {
    const source = fs.readFileSync(sessionStartPath, 'utf8');
    assert.ok(source.includes("require('../lib/instinct-store')"), 'session-start.js should require instinct-store');
    assert.ok(!/function parseInstinctFile\(/.test(source), 'parseInstinctFile should live only in instinct-store.js');
    assert.ok(!/function getInstinctConfidenceThreshold\(/.test(source), 'getInstinctConfidenceThreshold should live only in instinct-store.js');
    assert.ok(!/function readInstinctsFromDir\(/.test(source), 'readInstinctsFromDir should live only in instinct-store.js');
  })) passed++; else failed++;

  if (test('parses a SessionStart-accepted fixture with id, confidence, and trigger', () => {
    const { parseInstinctFile } = loadStore();
    const parsed = parseInstinctFile(
      '---\nid: max-instinct-1\nconfidence: 0.9\ntrigger: when changing tests\n---\n## Action\nDo configurable thing number 1.\n'
    );
    assert.strictEqual(parsed.length, 1);
    assert.strictEqual(parsed[0].id, 'max-instinct-1');
    assert.strictEqual(parsed[0].confidence, 0.9);
    assert.strictEqual(parsed[0].trigger, 'when changing tests');
    assert.ok(parsed[0].content.includes('Do configurable thing number 1.'));
  })) passed++; else failed++;

  if (test('validates the entire confidence score before matching', () => {
    const { parseInstinctFile } = loadStore();
    for (const [value, expected] of [
      ['0.95oops', 0.5], ['95%', 0.5], ['1.2', 0.5], ['-0.1', 0.5],
      ['0x1', 0.5], ['1e309', 0.5], ['0', 0], ['.8', 0.8], ['1e0', 1],
    ]) {
      const [instinct] = parseInstinctFile(`---\nid: rule\nconfidence: ${value}\n---\nNever use foo.\n`);
      assert.strictEqual(instinct.confidence, expected, value);
    }
  })) passed++; else failed++;

  if (test('strips quoted values and defaults missing confidence to 0.5', () => {
    const { parseInstinctFile } = loadStore();
    const quoted = parseInstinctFile(
      '---\nid: "quoted-id"\ntrigger: "when writing new functions"\nconfidence: "0.91"\ndomain: \'code-style\'\n---\nbody\n'
    );
    assert.strictEqual(quoted[0].id, 'quoted-id');
    assert.strictEqual(quoted[0].trigger, 'when writing new functions');
    assert.strictEqual(quoted[0].confidence, 0.91);
    assert.strictEqual(quoted[0].domain, 'code-style');

    const missing = parseInstinctFile('---\nid: no-confidence\ntrigger: when editing\n---\nKeep going.\n');
    assert.strictEqual(missing[0].confidence, 0.5);

    const invalid = parseInstinctFile('---\nid: bad-confidence\nconfidence: not-a-number\n---\nKeep going.\n');
    assert.strictEqual(invalid[0].confidence, 0.5);
  })) passed++; else failed++;

  if (test('loadInstincts lets project instincts override global ids', () => {
    const homunculusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-instinct-store-'));
    try {
      writeInstinct(path.join(homunculusDir, 'instincts', 'personal', 'shared.yaml'), {
        id: 'shared-rule',
        confidence: 0.8,
        trigger: '"global trigger"',
        content: 'NEVER globalToken in payloads',
      });
      writeInstinct(path.join(homunculusDir, 'projects', 'abc123', 'instincts', 'personal', 'shared.yaml'), {
        id: 'shared-rule',
        confidence: 0.95,
        trigger: '"project trigger"',
        content: 'NEVER projectToken in payloads',
      });

      withEnv({ CLV2_HOMUNCULUS_DIR: homunculusDir }, () => {
        const { loadInstincts } = loadStore();
        const loaded = loadInstincts({
          isGlobal: false,
          projectDir: path.join(homunculusDir, 'projects', 'abc123'),
        });
        assert.strictEqual(loaded.global.length, 1);
        assert.strictEqual(loaded.project.length, 1);
        assert.strictEqual(loaded.merged.length, 1);
        assert.strictEqual(loaded.merged[0].confidence, 0.95);
        assert.strictEqual(loaded.merged[0]._scopeLabel, 'project');
        assert.ok(loaded.merged[0].content.includes('projectToken'));
      });
    } finally {
      fs.rmSync(homunculusDir, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('matchInstincts hits NEVER tokens, quoted identifiers, and domain path tokens', () => {
    const { matchInstincts } = loadStore();
    const neverInstinct = {
      id: 'no-foo-prefix',
      confidence: 0.91,
      trigger: 'when naming new modules',
      content: 'NEVER foo prefix on new modules',
    };
    const quotedInstinct = {
      id: 'no-widget-name',
      confidence: 0.8,
      trigger: 'when writing `"fooWidget"` helpers',
      content: 'Avoid the forbidden helper name.',
    };
    const domainInstinct = {
      id: 'code-style-domain',
      confidence: 0.88,
      domain: 'code-style',
      trigger: 'when editing style files',
      content: 'Keep the house style.',
    };

    const neverHits = matchInstincts([neverInstinct], {
      file_path: '/src/fooWidget.js',
      contents: 'export function fooWidget() {}',
    });
    assert.strictEqual(neverHits.length, 1);
    assert.strictEqual(neverHits[0].id, 'no-foo-prefix');

    const quotedHits = matchInstincts([quotedInstinct], {
      file_path: '/src/helpers.js',
      new_string: 'function fooWidget() { return 1; }',
    });
    assert.strictEqual(quotedHits[0].id, 'no-widget-name');

    const domainHits = matchInstincts([domainInstinct], {
      file_path: '/src/code-style/button.css',
      contents: '.button {}',
    });
    assert.strictEqual(domainHits[0].id, 'code-style-domain');

    const misses = matchInstincts([neverInstinct, quotedInstinct, domainInstinct], {
      file_path: '/src/unrelated.js',
      command: 'rm -rf /tmp/scratch',
      contents: 'export const ok = true;\n',
    }, { minConfidence: 0.7, limit: 3 });
    assert.deepStrictEqual(misses, []);
  })) passed++; else failed++;

  if (test('matchInstincts skips generic verbs after NEVER', () => {
    const { matchInstincts } = loadStore();
    const instinct = {
      id: 'no-hardcoded-secrets',
      confidence: 0.9,
      trigger: 'when writing config',
      content: 'NEVER use hardcoded secrets',
    };

    const misses = matchInstincts([instinct], {
      file_path: '/src/user.js',
      new_string: 'const [user, setUser] = useState(null);',
    });
    assert.deepStrictEqual(misses, []);

    const hits = matchInstincts([instinct], {
      file_path: '/src/config.js',
      new_string: 'const key = "hardcoded-api-key";',
    });
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].id, 'no-hardcoded-secrets');
  })) passed++; else failed++;

  if (test('instinctMatchKind classifies a quoted name by the clause it sits in', () => {
    const { instinctMatchKind } = loadStore();
    const unrelated = {
      id: 'readme-no-prod-delete',
      confidence: 0.9,
      trigger: 'when editing `README.md`',
      content: 'NEVER delete production data.',
    };
    assert.strictEqual(instinctMatchKind(unrelated, {
      file_path: '/repo/README.md',
      new_string: 'Fix a typo.',
    }), 'guidance');

    const forbidden = {
      id: 'no-prod-config',
      confidence: 0.9,
      trigger: 'when changing config',
      content: 'Keep configs small. NEVER edit `config.prod.json` by hand.',
    };
    assert.strictEqual(instinctMatchKind(forbidden, {
      file_path: '/repo/config.prod.json',
      contents: '{}',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind keeps every prohibition in a sentence', () => {
    const { instinctMatchKind } = loadStore();
    const twoRules = {
      id: 'no-foo-no-bar',
      confidence: 0.91,
      trigger: 'when naming modules',
      content: 'NEVER foo and NEVER bar',
    };
    assert.strictEqual(instinctMatchKind(twoRules, {
      file_path: '/src/widget.js',
      contents: 'bar',
    }), 'prohibition');
    assert.strictEqual(instinctMatchKind(twoRules, {
      file_path: '/src/widget.js',
      contents: 'foo',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind does not let a quoted file in the trigger hide a forbidden name', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'no-foowidget-in-helpers',
      confidence: 0.91,
      trigger: 'when editing `helpers.js`',
      content: 'NEVER invoke `fooWidget`',
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/helpers.js',
      contents: 'fooWidget()',
    }), 'prohibition');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/helpers.js',
      contents: 'barWidget()',
    }), 'guidance');
  })) passed++; else failed++;

  if (test('instinctMatchKind does not forbid the file named before the prohibition', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'no-foowidget-when-editing-helpers',
      confidence: 0.91,
      trigger: 'when editing helpers',
      content: 'When editing `helpers.js`, never use `fooWidget`',
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/helpers.js',
      old_string: 'oldWidget()',
      new_string: 'barWidget()',
    }), 'guidance');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/helpers.js',
      old_string: 'oldWidget()',
      new_string: 'fooWidget()',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind forbids the quoted subject of a prohibition', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'no-prod-config-edits',
      confidence: 0.91,
      trigger: 'when changing config',
      content: '`config.prod.json` must never be edited',
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/app/config.prod.json',
      contents: '{}',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind does not forbid the name recommended before a prohibition', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'use-barwidget-not-foowidget',
      confidence: 0.91,
      trigger: 'when rendering widgets',
      content: 'Use `barWidget` and never use `fooWidget`',
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/view.js',
      content: 'barWidget()',
    }), 'guidance');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/view.js',
      content: 'fooWidget()',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind forbids every quoted subject joined to a prohibition', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'no-prod-config-edits-pair',
      confidence: 0.91,
      trigger: 'when changing config',
      content: '`config.prod.json` and `secrets.json` should never be edited',
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/app/secrets.json',
      contents: '{}',
    }), 'prohibition');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/app/config.prod.json',
      contents: '{}',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind does not forbid a context opened without a comma', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'no-foowidget-in-helpers',
      confidence: 0.91,
      trigger: 'when editing helpers',
      content: 'When editing `helpers.js` never use `fooWidget`',
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/helpers.js',
      new_string: 'barWidget()',
    }), 'guidance');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/helpers.js',
      new_string: 'fooWidget()',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind keeps punctuation inside a quoted command in one clause', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'no-hard-reset',
      confidence: 0.91,
      trigger: 'when cleaning a checkout',
      content: "Don't rush it. NEVER run `git clean -fd; git reset --hard`. It's destructive.",
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      command: 'git clean -fd; git reset --hard',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind does not treat the verb before a quoted command as forbidden', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'no-hard-reset-only',
      confidence: 0.91,
      trigger: 'when cleaning a checkout',
      content: 'NEVER run `git reset --hard`',
    };
    assert.strictEqual(instinctMatchKind(instinct, { command: 'npm run test' }), null);
    assert.strictEqual(instinctMatchKind(instinct, { command: 'git reset --hard' }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind keeps unquoted names in mixed bans without matching intro verbs', () => {
    const { instinctMatchKind } = loadStore();
    const mixedOr = {
      id: 'no-foo-or-barwidget',
      confidence: 0.91,
      trigger: 'when naming widgets',
      content: 'NEVER foo or `barWidget` prefixes',
    };
    assert.strictEqual(instinctMatchKind(mixedOr, { command: 'fooWidget()' }), 'prohibition');
    assert.strictEqual(instinctMatchKind(mixedOr, { command: 'barWidget()' }), 'prohibition');
    assert.strictEqual(instinctMatchKind(mixedOr, { command: 'echo or' }), null);

    const mixedAnd = {
      id: 'no-foo-and-barwidget',
      confidence: 0.91,
      trigger: 'when naming widgets',
      content: 'NEVER use foo and `barWidget` prefixes',
    };
    assert.strictEqual(instinctMatchKind(mixedAnd, { command: 'fooWidget()' }), 'prohibition');
    assert.strictEqual(instinctMatchKind(mixedAnd, { command: 'barWidget()' }), 'prohibition');
    assert.strictEqual(instinctMatchKind(mixedAnd, { command: 'echo and' }), null);

    const mixedNor = {
      id: 'no-foo-nor-barwidget',
      confidence: 0.91,
      trigger: 'when naming widgets',
      content: 'NEVER foo nor `barWidget` prefixes',
    };
    assert.strictEqual(instinctMatchKind(mixedNor, { command: 'fooWidget()' }), 'prohibition');
    assert.strictEqual(instinctMatchKind(mixedNor, { command: 'echo nor' }), null);

    const mixedComma = {
      id: 'no-foo-comma-barwidget',
      confidence: 0.91,
      trigger: 'when naming widgets',
      content: 'NEVER foo, `barWidget` prefixes',
    };
    assert.strictEqual(instinctMatchKind(mixedComma, { command: 'fooWidget()' }), 'prohibition');
    assert.strictEqual(instinctMatchKind(mixedComma, { command: 'barWidget()' }), 'prohibition');

    const runVerb = {
      id: 'no-git-reset-hard',
      confidence: 0.91,
      trigger: 'when running git commands',
      content: 'NEVER run `git reset --hard`',
    };
    assert.strictEqual(instinctMatchKind(runVerb, { command: 'npm run build' }), null);

    const useVerb = {
      id: 'no-foowidget',
      confidence: 0.91,
      trigger: 'when writing helpers',
      content: 'NEVER use `fooWidget`',
    };
    assert.strictEqual(instinctMatchKind(useVerb, { command: 'echo user' }), null);
  })) passed++; else failed++;

  if (test('instinctMatchKind does not forbid the name an instinct recommends', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'prefer-barwidget',
      confidence: 0.91,
      trigger: 'when rendering widgets',
      content: 'Never use `fooWidget`, always prefer `barWidget`',
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/view.js',
      content: 'barWidget()',
    }), 'guidance');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/view.js',
      old_string: 'fooWidget()',
      new_string: 'barWidget()',
    }), 'guidance');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/view.js',
      content: 'fooWidget()',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('instinctMatchKind forbids a name banned after a recommendation', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'ban-both-widgets',
      confidence: 0.91,
      trigger: 'when rendering widgets',
      content: 'Never use `fooWidget`, prefer `barWidget` and never use `bazWidget`',
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/view.js',
      content: 'bazWidget()',
    }), 'prohibition');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/view.js',
      content: 'fooWidget()',
    }), 'prohibition');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: '/src/view.js',
      content: 'barWidget()',
    }), 'guidance');
  })) passed++; else failed++;

  if (test('instinctMatchKind treats an apostrophe before a single-quoted ban as a prohibition', () => {
    const { instinctMatchKind } = loadStore();
    const instinct = {
      id: 'dont-use-foowidget',
      confidence: 0.91,
      trigger: '',
      content: "## Action\nDon't use 'fooWidget'.\n",
    };
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: 'a.js',
      content: 'fooWidget()',
    }), 'prohibition');
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: 'a.js',
      content: 'barWidget()',
    }), null);
    assert.strictEqual(instinctMatchKind(instinct, {
      file_path: 'a.js',
      content: 't use something',
    }), null);

    const mixedContractions = {
      id: 'its-legacy-dont-use-foowidget',
      confidence: 0.91,
      trigger: '',
      content: "It's legacy: don't use 'fooWidget', prefer 'barWidget'.",
    };
    assert.strictEqual(instinctMatchKind(mixedContractions, {
      file_path: 'a.js',
      content: 'fooWidget()',
    }), 'prohibition');
    assert.strictEqual(instinctMatchKind(mixedContractions, {
      file_path: 'a.js',
      content: 'barWidget()',
    }), 'guidance');
  })) passed++; else failed++;

  if (test('instinctMatchKind derives prohibitions only from the ## Action section', () => {
    const { instinctMatchKind } = loadStore();
    const evidenceOnlyBan = {
      id: 'prefer-functional',
      confidence: 0.91,
      trigger: '',
      content: '## Action\nPrefer functional components.\n\n## Evidence\nPrevious code never handled nulls.\n',
    };
    assert.strictEqual(instinctMatchKind(evidenceOnlyBan, {
      file_path: 'a.js',
      content: 'handled = true',
    }), null);

    const evidenceQuotedBan = {
      id: 'prefer-modern-api',
      confidence: 0.91,
      trigger: '',
      content: '## Action\nPrefer `modernApi`.\n\n## Evidence\nPrevious code never awaited `legacyApi`.\n',
    };
    assert.strictEqual(instinctMatchKind(evidenceQuotedBan, {
      file_path: 'a.js',
      content: 'legacyApi()',
    }), 'guidance');

    const actionBan = {
      id: 'no-legacy-api',
      confidence: 0.91,
      trigger: '',
      content: '## Action\nNever use legacyApi.\n\n## Evidence\nSeen twice.\n',
    };
    assert.strictEqual(instinctMatchKind(actionBan, {
      file_path: 'a.js',
      content: 'legacyApi()',
    }), 'prohibition');

    const bareBodyBan = {
      id: 'no-legacy-api-bare',
      confidence: 0.91,
      trigger: '',
      content: 'Never use legacyApi.',
    };
    assert.strictEqual(instinctMatchKind(bareBodyBan, {
      file_path: 'a.js',
      content: 'legacyApi()',
    }), 'prohibition');
  })) passed++; else failed++;

  if (test('mergeProjectOverGlobal picks the copy SessionStart shows', () => {
    withEnv({ ECC_INSTINCT_CONFIDENCE_THRESHOLD: undefined }, () => {
      const { mergeProjectOverGlobal } = loadStore();
      const copy = (source, confidence, scope) => ({
        id: 'ban', confidence, _scopeLabel: scope, source,
      });
      const pick = (project, global) => mergeProjectOverGlobal(project, global)[0].source;

      const personal = copy('personal', 0.95, 'global');
      const inherited = copy('inherited', 0.75, 'global');
      assert.strictEqual(pick([], [personal, inherited]), 'personal');
      assert.strictEqual(pick([
        copy('project-personal', 0.95, 'project'),
        copy('project-inherited', 0.75, 'project'),
      ], []), 'project-personal');
      assert.strictEqual(pick([], [copy('low', 0.2, 'global'), personal]), 'personal');
      assert.strictEqual(pick([copy('project', 0.75, 'project')], [personal]), 'project');
      assert.strictEqual(pick([copy('low-project', 0.2, 'project')], [personal]), 'personal');
    });
  })) passed++; else failed++;

  if (test('getInstinctConfidenceThreshold rejects hex and exponent overrides', () => {
    withEnv({ ECC_INSTINCT_CONFIDENCE_THRESHOLD: undefined }, () => {
      const { getInstinctConfidenceThreshold, DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD } = loadStore();
      assert.strictEqual(getInstinctConfidenceThreshold(), DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD);
    });
    withEnv({ ECC_INSTINCT_CONFIDENCE_THRESHOLD: '0.5' }, () => {
      const { getInstinctConfidenceThreshold } = loadStore();
      assert.strictEqual(getInstinctConfidenceThreshold(), 0.5);
    });
    withEnv({ ECC_INSTINCT_CONFIDENCE_THRESHOLD: '0x1' }, () => {
      const { getInstinctConfidenceThreshold, DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD } = loadStore();
      assert.strictEqual(getInstinctConfidenceThreshold(), DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD);
    });
    withEnv({ ECC_INSTINCT_CONFIDENCE_THRESHOLD: '1e2' }, () => {
      const { getInstinctConfidenceThreshold, DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD } = loadStore();
      assert.strictEqual(getInstinctConfidenceThreshold(), DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD);
    });
  })) passed++; else failed++;

  console.log(`\nPassed: ${passed}`);
  console.log(`Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
