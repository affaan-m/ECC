/**
 * Frontmatter scanning tests for scripts/qwen-adapt-agents.js: comments, blank
 * lines, body line endings, and where a YAML quote may open.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'qwen-adapt-agents.js');

function run(args = [], options = {}) {
  try {
    const stdout = execFileSync('node', [SCRIPT, ...args], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: options.cwd,
      timeout: 10000,
    });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      code: error.status || 1,
      stdout: error.stdout || '',
      stderr: error.stderr || '',
    };
  }
}

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    return true;
  } catch (error) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-qwen-adapt-'));
}

function cleanupTempDir(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function writeAgent(dirPath, name, body) {
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, name), body);
}

function readAgent(dirPath, name) {
  return fs.readFileSync(path.join(dirPath, name), 'utf8');
}

function runTests() {
  console.log('\n=== Testing qwen-adapt-agents.js frontmatter scanning ===\n');

  let passed = 0;
  let failed = 0;

  if (test('preserves frontmatter comments and blank lines after tools and stays a no-op when compatible', () => {
    const tempDir = createTempDir();
    const agentsDir = path.join(tempDir, '.qwen', 'agents');
    try {
      const compatible = [
        '---', 'name: security-reviewer', 'tools: read_file, grep_search', '',
        '# Keep red for security warnings', 'color: red', '---', '', 'Body'
      ].join('\n');
      writeAgent(agentsDir, 'security-reviewer.md', compatible);
      const first = run([agentsDir]);
      assert.strictEqual(first.code, 0, first.stderr);
      assert.ok(first.stdout.includes('Updated 0 agent file(s)'), first.stdout);
      assert.strictEqual(readAgent(agentsDir, 'security-reviewer.md'), compatible);

      writeAgent(agentsDir, 'block.md', [
        '---', 'name: block', 'tools:', '  - Read', '  - Grep', '',
        '# Model setting', 'model: sonnet', '---', 'Body'
      ].join('\n'));
      assert.strictEqual(run([agentsDir]).code, 0);
      const updatedBlock = readAgent(agentsDir, 'block.md');
      assert.ok(updatedBlock.includes('tools: read_file, grep_search\n\n# Model setting\nmodel: inherit'), updatedBlock);
    } finally { cleanupTempDir(tempDir); }
  })) passed++; else failed++;

  if (test('adapts multiline flow-sequence tools without swallowing following comments', () => {
    const tempDir = createTempDir();
    const agentsDir = path.join(tempDir, '.qwen', 'agents');
    try {
      writeAgent(agentsDir, 'flow.md', [
        '---', 'name: flow', 'tools: [', '  Read,', '  MultiEdit,', '  Edit,', '  Grep', '  ]',
        '# Keep section comment', 'model: opus', '---', '', 'Body'
      ].join('\n'));
      const result = run([agentsDir]);
      assert.strictEqual(result.code, 0, result.stderr);
      const updated = readAgent(agentsDir, 'flow.md');
      assert.ok(updated.includes('tools: read_file, edit, grep_search\n# Keep section comment\nmodel: inherit'), updated);
      assert.ok(!updated.includes(']'), updated);
      const second = run([agentsDir]);
      assert.strictEqual(second.code, 0, second.stderr);
      assert.ok(second.stdout.includes('Updated 0 agent file(s)'), second.stdout);
    } finally { cleanupTempDir(tempDir); }
  })) passed++; else failed++;

  if (test('handles inline YAML comments on color and model while respecting quoted # literals', () => {
    const tempDir = createTempDir();
    const agentsDir = path.join(tempDir, '.qwen', 'agents');
    try {
      const validCommented = [
        '---', 'name: valid-comment', 'tools: read_file', 'color: red # security palette', '---', 'Body'
      ].join('\n');
      writeAgent(agentsDir, 'valid-comment.md', validCommented);
      const unchanged = run([agentsDir]);
      assert.strictEqual(unchanged.code, 0, unchanged.stderr);
      assert.ok(unchanged.stdout.includes('Updated 0 agent file(s)'), unchanged.stdout);
      assert.strictEqual(readAgent(agentsDir, 'valid-comment.md'), validCommented);

      writeAgent(agentsDir, 'remap-comment.md', [
        '---', 'name: remap-comment', 'tools: Read', 'color: teal # nearest cyan',
        'model : sonnet # claude tier', '---', 'Body'
      ].join('\n'));
      writeAgent(agentsDir, 'quoted-hash.md', [
        '---', 'name: quoted-hash', 'tools: Read', 'color: "teal # literal"', '---', 'Body'
      ].join('\n'));
      assert.strictEqual(run([agentsDir]).code, 0);
      const remapped = readAgent(agentsDir, 'remap-comment.md');
      assert.ok(remapped.includes('color: cyan'), remapped);
      assert.ok(remapped.includes('model: inherit'), remapped);
      assert.ok(!readAgent(agentsDir, 'quoted-hash.md').includes('color:'));
    } finally { cleanupTempDir(tempDir); }
  })) passed++; else failed++;

  if (test('preserves mixed line endings in the body verbatim when adapting frontmatter', () => {
    const tempDir = createTempDir();
    const agentsDir = path.join(tempDir, '.qwen', 'agents');
    const mixedBody = '\nFirst LF line\nPasted CRLF line\r\nFinal LF line\n';
    try {
      writeAgent(
        agentsDir,
        'mixed-endings.md',
        `---\nname: mixed-endings\ntools: Read, Bash\ncolor: teal\n---\n${mixedBody}`
      );
      const result = run([agentsDir]);
      assert.strictEqual(result.code, 0, result.stderr);
      assert.strictEqual(
        readAgent(agentsDir, 'mixed-endings.md'),
        `---\nname: mixed-endings\ntools: read_file, run_shell_command\ncolor: cyan\n---\n${mixedBody}`
      );
    } finally { cleanupTempDir(tempDir); }
  })) passed++; else failed++;

  if (test('keeps neighboring metadata when a plain tool name contains a quote character', () => {
    const tempDir = createTempDir();
    const yaml = require('js-yaml');
    try {
      const cases = ["'", '"'].map(quote => {
        const tool = `custom${quote}tool`;
        const description = quote === "'" ? "Uses the custom'tool helper" : 'Says "hi" once';
        const body = '\nFirst line\nKeeps "quotes" and apostrophes\n';
        const lines = [
          '---', 'name: quoted-tool', `tools: [Read, ${tool}]`, `description: ${description}`,
          'model: sonnet', 'color: teal', 'metadata:', '  owner: operator', '---',
        ];
        return { name: `quoted-${quote === "'" ? 'apostrophe' : 'double'}.md`, tool, description, body, lines };
      });
      for (const item of cases) {
        writeAgent(tempDir, item.name, item.lines.join('\n') + item.body);
      }
      const first = run([tempDir]);
      assert.strictEqual(first.code, 0, first.stderr);
      assert.ok(first.stdout.includes('Updated 2 agent file(s)'), first.stdout);
      for (const item of cases) {
        const expected = item.lines
          .map(line => line
            .replace(`tools: [Read, ${item.tool}]`, `tools: read_file, ${item.tool}`)
            .replace('model: sonnet', 'model: inherit')
            .replace('color: teal', 'color: cyan'))
          .join('\n') + item.body;
        // The apostrophe in `custom'tool` used to read as an opening quote and
        // swallow the description, model and color lines below it.
        assert.strictEqual(readAgent(tempDir, item.name), expected);
        const parsed = yaml.load(expected.match(/^---\n([\s\S]*?)\n---/)[1]);
        assert.strictEqual(parsed.tools, `read_file, ${item.tool}`);
        assert.strictEqual(parsed.description, item.description);
        assert.strictEqual(parsed.model, 'inherit');
        assert.strictEqual(parsed.color, 'cyan');
        assert.deepStrictEqual(parsed.metadata, { owner: 'operator' });
      }
      const second = run([tempDir]);
      assert.strictEqual(second.code, 0, second.stderr);
      assert.ok(second.stdout.includes('Updated 0 agent file(s)'), second.stdout);
      for (const item of cases) {
        const expected = item.lines
          .map(line => line
            .replace(`tools: [Read, ${item.tool}]`, `tools: read_file, ${item.tool}`)
            .replace('model: sonnet', 'model: inherit')
            .replace('color: teal', 'color: cyan'))
          .join('\n') + item.body;
        assert.strictEqual(readAgent(tempDir, item.name), expected);
      }
    } finally { cleanupTempDir(tempDir); }
  })) passed++; else failed++;

  if (test('keeps metadata when a quote inside a plain tool name follows a hyphen or a node property', () => {
    const { adaptFrontmatter } = require(SCRIPT);
    const yaml = require('js-yaml');
    const hyphen = adaptFrontmatter(['---', 'name: hyphen', "tools: [Read, my-'tool]", 'description: Preserve me', 'model: opus', 'color: teal', '---', 'BODY_SENTINEL'].join('\n'));
    const hyphenParsed = yaml.load(hyphen.text.match(/^---\n([\s\S]*?)\n---/)[1]);
    assert.strictEqual(hyphenParsed.tools, "read_file, my-'tool");
    assert.strictEqual(hyphenParsed.description, 'Preserve me');
    assert.strictEqual(hyphenParsed.model, 'inherit');
    assert.strictEqual(hyphenParsed.color, 'cyan');
    assert.ok(hyphen.text.endsWith('BODY_SENTINEL'));
    assert.strictEqual(adaptFrontmatter(hyphen.text).changed, false);

    // `!!str "custom[tool"` is a quoted scalar after a tag; the `[` inside the
    // quotes must not count as another flow-sequence opener.
    const tagged = adaptFrontmatter(['---', 'name: tagged', 'tools: [Read,', '  !!str "custom[tool"', '  ]', 'description: Preserve me', 'model: sonnet', '---', 'BODY_SENTINEL'].join('\n'));
    const taggedParsed = yaml.load(tagged.text.match(/^---\n([\s\S]*?)\n---/)[1]);
    assert.strictEqual(taggedParsed.tools, 'read_file, custom[tool');
    assert.strictEqual(taggedParsed.description, 'Preserve me');
    assert.strictEqual(taggedParsed.model, 'inherit');
    assert.ok(tagged.text.endsWith('BODY_SENTINEL'));
    assert.strictEqual(adaptFrontmatter(tagged.text).changed, false);

    // The tag may sit on its own line: node-property state carries over the
    // line break, so the quoted scalar on the next line still opens.
    const taggedOnOwnLine = adaptFrontmatter(['---', 'name: tagged-next-line', 'tools: [Read,', '  !!str', '  "custom[tool"', '  ]', 'description: Preserve me', 'model: sonnet', '---', 'BODY_SENTINEL'].join('\n'));
    const nextLineParsed = yaml.load(taggedOnOwnLine.text.match(/^---\n([\s\S]*?)\n---/)[1]);
    assert.strictEqual(nextLineParsed.tools, 'read_file, custom[tool');
    assert.strictEqual(nextLineParsed.description, 'Preserve me');
    assert.strictEqual(nextLineParsed.model, 'inherit');
    assert.ok(taggedOnOwnLine.text.endsWith('BODY_SENTINEL'));
    assert.strictEqual(adaptFrontmatter(taggedOnOwnLine.text).changed, false);

    // `!tag` inside an already-started plain scalar is not a node property.
    const plainWithTag = adaptFrontmatter(['---', 'name: plain-tag', "tools: [Read, custom !tag'tool]", 'description: Preserve me', 'model: sonnet', '---', 'BODY_SENTINEL'].join('\n'));
    const plainWithTagParsed = yaml.load(plainWithTag.text.match(/^---\n([\s\S]*?)\n---/)[1]);
    assert.strictEqual(plainWithTagParsed.tools, "read_file, custom !tag'tool");
    assert.strictEqual(plainWithTagParsed.description, 'Preserve me');
    assert.strictEqual(plainWithTagParsed.model, 'inherit');
    assert.ok(plainWithTag.text.endsWith('BODY_SENTINEL'));
    assert.strictEqual(adaptFrontmatter(plainWithTag.text).changed, false);
  })) passed++; else failed++;

  if (test('still converts genuinely quoted multiline flow items', () => {
    const { adaptFrontmatter } = require(SCRIPT);
    const yaml = require('js-yaml');
    const source = [
      '---', 'name: quoted-multiline', 'description: Quoted items spread over lines',
      'tools: [Read,', "  'multi", "  line',", '  "double', '  line",', '  Grep]',
      'model: sonnet', 'color: teal', '---', 'BODY_SENTINEL',
    ].join('\n');
    const result = adaptFrontmatter(source);
    const parsed = yaml.load(result.text.match(/^---\n([\s\S]*?)\n---/)[1]);
    assert.strictEqual(parsed.tools, 'read_file, multi line, double line, grep_search');
    assert.strictEqual(parsed.description, 'Quoted items spread over lines');
    assert.strictEqual(parsed.model, 'inherit');
    assert.strictEqual(parsed.color, 'cyan');
    assert.ok(result.text.endsWith('BODY_SENTINEL'));
    assert.strictEqual(adaptFrontmatter(result.text).changed, false);
  })) passed++; else failed++;

  if (test('keeps metadata when an anchor name or verbatim tag holds punctuation', () => {
    const { adaptFrontmatter } = require(SCRIPT);
    const yaml = require('js-yaml');
    const cases = [
      { tools: "tools: [Read, &a'b Grep]", expected: 'read_file, grep_search' },
      { tools: 'tools: [Read, &anchor "quoted[tool"]', expected: 'read_file, quoted[tool' },
      { tools: 'tools: [Read, !<tag:yaml.org,2002:str> "custom[tool"]', expected: 'read_file, custom[tool' },
    ];
    for (const item of cases) {
      const result = adaptFrontmatter([
        '---', 'name: property-punctuation', item.tools, 'description: Preserve me',
        'model: sonnet', 'color: teal', '---', 'BODY_SENTINEL',
      ].join('\n'));
      const parsed = yaml.load(result.text.match(/^---\n([\s\S]*?)\n---/)[1]);
      assert.strictEqual(parsed.tools, item.expected, item.tools);
      assert.strictEqual(parsed.description, 'Preserve me', item.tools);
      assert.strictEqual(parsed.model, 'inherit', item.tools);
      assert.strictEqual(parsed.color, 'cyan', item.tools);
      assert.ok(result.text.endsWith('BODY_SENTINEL'), item.tools);
      assert.strictEqual(adaptFrontmatter(result.text).changed, false, item.tools);
    }
  })) passed++; else failed++;

  if (test('keeps a compatible tools line byte for byte including its inline comment', () => {
    const { adaptFrontmatter } = require(SCRIPT);
    const tempDir = createTempDir();
    const agentsDir = path.join(tempDir, '.qwen', 'agents');
    try {
      const commented = ['---', 'name: commented-tools', 'tools: read_file # note', 'color: cyan', '---', 'BODY'].join('\n');
      const padded = ['---', 'name: padded-tools', 'tools: read_file  # note', 'color: cyan', '---', 'BODY'].join('\n');
      const spaced = ['---', 'name: spaced-tools', 'tools: read_file   ', 'color: cyan', '---', 'BODY'].join('\n');
      for (const source of [commented, padded, spaced]) {
        const result = adaptFrontmatter(source);
        assert.strictEqual(result.changed, false, source);
        assert.strictEqual(result.text, source);
      }

      writeAgent(agentsDir, 'commented-tools.md', commented);
      const cli = run([agentsDir]);
      assert.strictEqual(cli.code, 0, cli.stderr);
      assert.ok(cli.stdout.includes('Updated 0 agent file(s); 1 already compatible'), cli.stdout);
      assert.strictEqual(readAgent(agentsDir, 'commented-tools.md'), commented);

      // A tools line that does change still carries its comment over.
      const remapped = adaptFrontmatter(['---', 'name: remapped-tools', 'tools: Read # note', '---', 'BODY'].join('\n'));
      assert.strictEqual(remapped.changed, true);
      assert.ok(remapped.text.includes('tools: read_file # note'), remapped.text);
    } finally { cleanupTempDir(tempDir); }
  })) passed++; else failed++;

  if (test('keeps metadata when an anchor name contains a verbatim tag opener', () => {
    const { adaptFrontmatter } = require(SCRIPT);
    const yaml = require('js-yaml');
    const result = adaptFrontmatter([
      '---', 'name: anchor-tag', 'tools: [Read, &a!<b Grep]', 'description: Preserve me',
      'model: sonnet', 'color: teal', '---', 'BODY_SENTINEL',
    ].join('\n'));
    const parsed = yaml.load(result.text.match(/^---\n([\s\S]*?)\n---/)[1]);
    assert.strictEqual(parsed.tools, 'read_file, grep_search');
    assert.strictEqual(parsed.description, 'Preserve me');
    assert.strictEqual(parsed.model, 'inherit');
    assert.strictEqual(parsed.color, 'cyan');
    assert.ok(result.text.endsWith('BODY_SENTINEL'));
    assert.strictEqual(adaptFrontmatter(result.text).changed, false);
  })) passed++; else failed++;

  if (test('keeps the closing-line comment when a multiline tools value is collapsed', () => {
    const { adaptFrontmatter } = require(SCRIPT);
    const yaml = require('js-yaml');
    const flow = adaptFrontmatter([
      '---', 'name: flow-comment', 'tools: [Read,', '  Grep', '  ] # note', 'description: Preserve me',
      'model: sonnet', '---', 'BODY_SENTINEL',
    ].join('\n'));
    const flowParsed = yaml.load(flow.text.match(/^---\n([\s\S]*?)\n---/)[1]);
    assert.strictEqual(flowParsed.tools, 'read_file, grep_search');
    assert.ok(flow.text.includes('tools: read_file, grep_search # note\n'), flow.text);
    assert.strictEqual(flowParsed.description, 'Preserve me');
    assert.strictEqual(flowParsed.model, 'inherit');
    assert.strictEqual(adaptFrontmatter(flow.text).changed, false);

    const sequence = adaptFrontmatter([
      '---', 'name: sequence-comment', 'tools:', '  - Read', '  - Grep # note', 'model: sonnet', '---', 'BODY_SENTINEL',
    ].join('\n'));
    assert.ok(sequence.text.includes('tools: read_file, grep_search # note\n'), sequence.text);
    assert.strictEqual(yaml.load(sequence.text.match(/^---\n([\s\S]*?)\n---/)[1]).tools, 'read_file, grep_search');
    assert.strictEqual(adaptFrontmatter(sequence.text).changed, false);
  })) passed++; else failed++;

  if (test('quotes a serialized tools scalar that would otherwise read as a comment', () => {
    const { adaptFrontmatter } = require(SCRIPT);
    const { normalizeAgentTools } = require('../../scripts/lib/agent-tools');
    const yaml = require('js-yaml');
    const result = adaptFrontmatter([
      '---', 'name: hash-tool', 'tools: [Read, "custom #tool"]', 'description: Preserve me',
      'model: sonnet', '---', 'BODY_SENTINEL',
    ].join('\n'));
    assert.ok(result.text.includes('tools: "read_file, custom #tool"\n'), result.text);
    const parsed = yaml.load(result.text.match(/^---\n([\s\S]*?)\n---/)[1]);
    assert.strictEqual(parsed.tools, 'read_file, custom #tool');
    assert.deepStrictEqual(normalizeAgentTools(parsed.tools), ['read_file', 'custom #tool']);
    assert.strictEqual(parsed.description, 'Preserve me');
    assert.strictEqual(parsed.model, 'inherit');
    assert.ok(result.text.endsWith('BODY_SENTINEL'));
    assert.strictEqual(adaptFrontmatter(result.text).changed, false);
  })) passed++; else failed++;

  if (test('a real managed plan preserves metadata around a quoted plain tool name', () => {
    const { createManifestInstallPlan, previewInstallPlan, applyInstallPlan } = require('../../scripts/lib/install-executor');
    const { adaptFrontmatter } = require(SCRIPT);
    const yaml = require('js-yaml');
    const tempDir = createTempDir();
    try {
      const plan = createManifestInstallPlan({
        sourceRoot: path.join(__dirname, '..', '..'), target: 'qwen',
        homeDir: path.join(tempDir, 'home'), projectRoot: tempDir,
        moduleIds: ['agents-core'], env: { HOME: path.join(tempDir, 'home') },
      });
      const operation = plan.operations.find(item => item.contentTransform === 'qwen-agent-frontmatter');
      assert.ok(operation);
      const source = path.join(tempDir, 'source.md');
      fs.writeFileSync(source, [
        '---', 'name: quoted-tool', "tools: [Read, custom'tool]",
        "description: Uses the custom'tool helper", 'model: sonnet', 'color: teal',
        'metadata:', '  owner: operator', '---', 'MANAGED_BODY',
      ].join('\n'));
      operation.sourcePath = source;
      previewInstallPlan(plan);
      applyInstallPlan(plan);
      const installed = fs.readFileSync(operation.destinationPath, 'utf8');
      const parsed = yaml.load(installed.match(/^---\n([\s\S]*?)\n---/)[1]);
      assert.strictEqual(parsed.tools, "read_file, custom'tool");
      assert.strictEqual(parsed.description, "Uses the custom'tool helper");
      assert.strictEqual(parsed.model, 'inherit');
      assert.strictEqual(parsed.color, 'cyan');
      assert.deepStrictEqual(parsed.metadata, { owner: 'operator' });
      assert.ok(installed.endsWith('MANAGED_BODY'));
      // The installed file is already adapted, so a second conversion is a no-op.
      const second = adaptFrontmatter(installed);
      assert.strictEqual(second.changed, false);
      assert.strictEqual(second.text, installed);
      assert.ok(fs.existsSync(plan.installStatePath));
    } finally { cleanupTempDir(tempDir); }
  })) passed++; else failed++;

  if (test('returns the next scanner state instead of writing into the state it was given', () => {
    const { createYamlScanState, scanYamlLine } = require(SCRIPT);
    const initial = createYamlScanState();
    const initialSnapshot = JSON.stringify(initial);

    const opened = scanYamlLine('tools: [Read,', initial);
    assert.strictEqual(JSON.stringify(initial), initialSnapshot, 'the caller state was written to');
    assert.strictEqual(opened.state.depth, 1);

    const openedSnapshot = JSON.stringify(opened.state);
    const closed = scanYamlLine('  Grep]', opened.state);
    assert.strictEqual(JSON.stringify(opened.state), openedSnapshot, 'the carried state was written to');
    assert.strictEqual(closed.state.depth, 0);
    assert.strictEqual(closed.commentIndex, -1);

    const quoted = scanYamlLine('tools: [Read, "custom[tool', createYamlScanState());
    assert.strictEqual(quoted.state.quote, '"');
    assert.strictEqual(quoted.state.depth, 1);

    const commented = scanYamlLine('tools: read_file # note', createYamlScanState());
    assert.strictEqual(commented.commentIndex, 17);
  })) passed++; else failed++;

  if (test('keeps a value followed by a non-breaking space byte for byte', () => {
    const { adaptFrontmatter } = require(SCRIPT);
    const source = [
      '---', 'name: nbsp', 'tools: read_file', 'model: sonnet\u00a0', '---', 'BODY_SENTINEL',
    ].join('\n');
    const result = adaptFrontmatter(source);
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.text, source);

    // A no-break space also keeps `#` from starting a YAML comment, so the
    // value there is the whole tail and not `sonnet`.
    const hashInValue = [
      '---', 'name: nbsp-hash', 'tools: read_file', 'model: sonnet\u00a0# note', '---', 'BODY_SENTINEL',
    ].join('\n');
    const hashResult = adaptFrontmatter(hashInValue);
    assert.strictEqual(hashResult.changed, false);
    assert.strictEqual(hashResult.text, hashInValue);

    // Separation spaces still end the value and keep an inline comment.
    const commented = adaptFrontmatter([
      '---', 'name: space-comment', 'tools: Read # note', 'model: sonnet # tier',
      'color: teal # palette', '---', 'BODY_SENTINEL',
    ].join('\n'));
    assert.strictEqual(commented.changed, true);
    assert.ok(commented.text.includes('tools: read_file # note\n'), commented.text);
    assert.ok(commented.text.includes('model: inherit\n'), commented.text);
    assert.ok(commented.text.includes('color: cyan\n'), commented.text);
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
