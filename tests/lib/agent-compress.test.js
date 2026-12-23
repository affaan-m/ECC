/**
 * Tests for scripts/lib/agent-compress.js
 *
 * Run with: node tests/lib/agent-compress.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { parseFrontmatter, extractSummary, loadAgent, loadAgents, compressToCatalog, compressToSummary, buildAgentCatalog, lazyLoadAgent } = require('../../scripts/lib/agent-compress');

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    return true;
  } catch (err) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function runTests() {
  console.log('\n=== Testing agent-compress ===\n');

  let passed = 0;
  let failed = 0;

  // --- parseFrontmatter ---

  if (
    test('parseFrontmatter extracts YAML frontmatter and body', () => {
      const content = '---\nname: test-agent\ndescription: A test\ntools: ["Read", "Grep"]\nmodel: sonnet\n---\n\nBody text here.';
      const { frontmatter, body } = parseFrontmatter(content);
      assert.strictEqual(frontmatter.name, 'test-agent');
      assert.strictEqual(frontmatter.description, 'A test');
      assert.deepStrictEqual(frontmatter.tools, ['Read', 'Grep']);
      assert.strictEqual(frontmatter.model, 'sonnet');
      assert.ok(body.includes('Body text here.'));
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter normalizes comma-separated scalar tools to an array', () => {
      const content = '---\nname: scalar-tools\ndescription: Scalar tools\ntools: Read, Glob, Grep\nmodel: sonnet\n---\n\nBody.';
      const { frontmatter } = parseFrontmatter(content);
      assert.deepStrictEqual(frontmatter.tools, ['Read', 'Glob', 'Grep']);
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter preserves commas inside scoped tool arguments', () => {
      const content = '---\nname: scoped-tools\ndescription: Scoped tools\ntools: Agent(worker, researcher), Read, Bash\nmodel: sonnet\n---\n\nBody.';
      const { frontmatter } = parseFrontmatter(content);
      assert.deepStrictEqual(
        frontmatter.tools,
        ['Agent(worker, researcher)', 'Read', 'Bash']
      );
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter handles content without frontmatter', () => {
      const content = 'Just a regular markdown file.';
      const { frontmatter, body } = parseFrontmatter(content);
      assert.deepStrictEqual(frontmatter, {});
      assert.strictEqual(body, content);
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter handles colons in values', () => {
      const content = '---\nname: test\ndescription: Use this: it works\n---\n\nBody.';
      const { frontmatter } = parseFrontmatter(content);
      assert.strictEqual(frontmatter.description, 'Use this: it works');
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter strips surrounding quotes', () => {
      const content = '---\nname: "quoted-name"\n---\n\nBody.';
      const { frontmatter } = parseFrontmatter(content);
      assert.strictEqual(frontmatter.name, 'quoted-name');
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter strips single-quoted values', () => {
      const content = "---\nname: 'quoted-name'\ndescription: 'A quoted description'\n---\n\nBody.";
      const { frontmatter } = parseFrontmatter(content);
      assert.strictEqual(frontmatter.name, 'quoted-name');
      assert.strictEqual(frontmatter.description, 'A quoted description');
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter keeps a JSON tools array of apostrophe strings', () => {
      const plainArray = parseFrontmatter('---\ntools: ["Read", "don\'t"]\n---\nB.').frontmatter;
      assert.deepStrictEqual(plainArray.tools, ['Read', "don't"]);

      const quoteOnly = parseFrontmatter('---\ntools: ["\'", "\'"]\n---\nB.').frontmatter;
      assert.deepStrictEqual(quoteOnly.tools, ["'", "'"]);

      const quoteAround = parseFrontmatter('---\ntools: ["\'", "Read", "\'"]\n---\nB.').frontmatter;
      assert.deepStrictEqual(quoteAround.tools, ["'", 'Read', "'"]);
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter keeps a quoted item with a comma inside a single-quoted tools scalar', () => {
      const { frontmatter } = parseFrontmatter("---\ntools: '\"custom,tool\", Read'\n---\nB.");
      assert.deepStrictEqual(frontmatter.tools, ['custom,tool', 'Read']);
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter decodes apostrophes only in a single-quoted tools scalar', () => {
      const plain = parseFrontmatter("---\ntools: Read, mcp__x__y(text: don''t), Edit\n---\nB.").frontmatter;
      assert.deepStrictEqual(plain.tools, ['Read', "mcp__x__y(text: don''t)", 'Edit']);

      const doubleQuoted = parseFrontmatter('---\ntools: Read, mcp__x__y(text: "don\'\'t"), Edit\n---\nB.').frontmatter;
      assert.deepStrictEqual(doubleQuoted.tools, ['Read', 'mcp__x__y(text: "don\'\'t")', 'Edit']);

      const singleQuoted = parseFrontmatter("---\ntools: 'Read, mcp__x__y(text: don''t), Edit'\n---\nB.").frontmatter;
      assert.deepStrictEqual(singleQuoted.tools, ['Read', "mcp__x__y(text: don't)", 'Edit']);
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter keeps every tool after an apostrophe in an argument', () => {
      const { frontmatter } = parseFrontmatter("---\ntools: Read, mcp__x__y(text: 'don''t'), Edit\n---\nB.");
      // A plain scalar keeps the bytes it was written with; only a single-quoted
      // scalar doubles its apostrophes as YAML escaping.
      assert.deepStrictEqual(frontmatter.tools, ['Read', "mcp__x__y(text: 'don''t')", 'Edit']);
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter ignores delimiters quoted inside an argument', () => {
      const tools = list => parseFrontmatter(`---\ntools: ${list}\n---\nB.`).frontmatter.tools;

      assert.deepStrictEqual(tools('Bash(printf "("), Edit'), ['Bash(printf "(")', 'Edit']);
      assert.deepStrictEqual(tools('Bash(printf ")"), Edit'), ['Bash(printf ")")', 'Edit']);
      assert.deepStrictEqual(tools("Bash(printf '['), Edit"), ["Bash(printf '[')", 'Edit']);
      assert.deepStrictEqual(tools('Bash(grep "\\"("), Edit'), ['Bash(grep "\\"(")', 'Edit']);
      assert.deepStrictEqual(tools('Bash(echo "), y("), Edit'), ['Bash(echo "), y(")', 'Edit']);
      assert.deepStrictEqual(tools("Bash(grep 'f(a), b('), Edit"), ["Bash(grep 'f(a), b(')", 'Edit']);
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter treats an unpaired apostrophe in an argument as text', () => {
      const tools = list => parseFrontmatter(`---\ntools: ${list}\n---\nB.`).frontmatter.tools;

      assert.deepStrictEqual(tools("Read, x(don't), Edit"), ['Read', "x(don't)", 'Edit']);
      assert.deepStrictEqual(tools("x(echo 'tis), y(echo 'twas), Edit"), ["x(echo 'tis)", "y(echo 'twas)", 'Edit']);
      assert.deepStrictEqual(tools("x('don't ('), Edit"), ["x('don't (')", 'Edit']);
      assert.deepStrictEqual(tools("x(echo 'tis), y(echo 'hello'), Edit"), ["x(echo 'tis)", "y(echo 'hello')", 'Edit']);
      assert.deepStrictEqual(tools("x(don't), Edit, y(can't)"), ["x(don't)", 'Edit', "y(can't)"]);
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter decodes a doubled single quote', () => {
      const { frontmatter } = parseFrontmatter("---\ndescription: 'Don''t edit files'\n---\nB.");
      assert.strictEqual(frontmatter.description, "Don't edit files");
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter strips a quoted value that ends in a backslash', () => {
      const { frontmatter } = parseFrontmatter("---\ndescription: 'C:\\dir\\'\n---\nB.");
      assert.strictEqual(frontmatter.description, 'C:\\dir\\');
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter keeps the whitespace inside a quoted value', () => {
      const { frontmatter } = parseFrontmatter('---\ndescription: "  Keep this spacing  "\n---\nB.');
      assert.strictEqual(frontmatter.description, '  Keep this spacing  ');
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter keeps the quotes of separately quoted tool items', () => {
      const single = parseFrontmatter("---\ntools: 'Read', 'Grep'\n---\nB.").frontmatter;
      assert.deepStrictEqual(single.tools, ['Read', 'Grep']);
      const double = parseFrontmatter('---\ntools: "Read", "Grep"\n---\nB.').frontmatter;
      assert.deepStrictEqual(double.tools, ['Read', 'Grep']);
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter leaves a value that is not one quoted scalar alone', () => {
      const { frontmatter } = parseFrontmatter('---\ndescription: "a" and "b"\n---\nB.');
      assert.strictEqual(frontmatter.description, '"a" and "b"');
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter reads a file that starts with a UTF-8 BOM', () => {
      const content = '\uFEFF---\nname: bom-agent\ndescription: Saved with a BOM\nmodel: haiku\ntools: Read, Grep\n---\n\nBody.';
      const { frontmatter, body } = parseFrontmatter(content);
      assert.strictEqual(frontmatter.name, 'bom-agent');
      assert.strictEqual(frontmatter.description, 'Saved with a BOM');
      assert.strictEqual(frontmatter.model, 'haiku');
      assert.deepStrictEqual(frontmatter.tools, ['Read', 'Grep']);
      assert.strictEqual(body, '\nBody.');
    })
  )
    passed++;
  else failed++;

  if (
    test('parseFrontmatter handles content ending right after closing ---', () => {
      const content = '---\nname: test\ndescription: No body\n---';
      const { frontmatter, body } = parseFrontmatter(content);
      assert.strictEqual(frontmatter.name, 'test');
      assert.strictEqual(frontmatter.description, 'No body');
      assert.strictEqual(body, '');
    })
  )
    passed++;
  else failed++;

  // --- extractSummary ---

  if (
    test('extractSummary returns the first paragraph of the body', () => {
      const body = '# Heading\n\nThis is the first paragraph. It has two sentences.\n\nSecond paragraph.';
      const summary = extractSummary(body);
      assert.strictEqual(summary, 'This is the first paragraph.');
    })
  )
    passed++;
  else failed++;

  if (
    test('extractSummary returns empty string for empty body', () => {
      assert.strictEqual(extractSummary(''), '');
      assert.strictEqual(extractSummary('# Only Headings\n\n## Another'), '');
    })
  )
    passed++;
  else failed++;

  if (
    test('extractSummary skips code blocks', () => {
      const body = '```\ncode here\n```\n\nActual summary sentence.';
      const summary = extractSummary(body);
      assert.strictEqual(summary, 'Actual summary sentence.');
    })
  )
    passed++;
  else failed++;

  if (
    test('extractSummary respects maxSentences', () => {
      const body = 'First sentence. Second sentence. Third sentence.';
      const one = extractSummary(body, 1);
      const two = extractSummary(body, 2);
      assert.strictEqual(one, 'First sentence.');
      assert.strictEqual(two, 'First sentence. Second sentence.');
    })
  )
    passed++;
  else failed++;

  if (
    test('extractSummary skips plain bullet items', () => {
      const body = '- plain bullet\n- another bullet\n\nActual paragraph here.';
      const summary = extractSummary(body);
      assert.strictEqual(summary, 'Actual paragraph here.');
    })
  )
    passed++;
  else failed++;

  if (
    test('extractSummary skips asterisk bullets and numbered lists', () => {
      const body = '* star bullet\n1. numbered item\n2. second item\n\nReal paragraph.';
      const summary = extractSummary(body);
      assert.strictEqual(summary, 'Real paragraph.');
    })
  )
    passed++;
  else failed++;

  if (
    test('summary keeps dotted identifiers and query strings intact', () => {
      const intro = 'Review .NET 8.0, Vue.js and https://example.org/path?q=1.';
      assert.strictEqual(extractSummary(intro + ' Continue.'), intro);
      assert.strictEqual(extractSummary('Check "done!" Then stop.'), 'Check "done!"');
    })
  )
    passed++;
  else failed++;

  if (
    test('summary bounds translated prose and preserves unfinished final sentences', () => {
      assert.strictEqual(extractSummary('检查代码。返回报告！'), '检查代码。');
      assert.strictEqual(extractSummary('Review. Report findings', 2), 'Review. Report findings');
      assert.strictEqual(extractSummary('Review. Report findings'), 'Review.');
    })
  )
    passed++;
  else failed++;

  if (
    test('summary skips Markdown dividers and alternate list markers in guardrails', () => {
      const intro = '## Guardrails\n+ Follow policy.\n1) Stop.\n\n---\n\n* * *\n___\n# Role\n';
      assert.strictEqual(extractSummary(intro + 'Extract specifications.'), 'Extract specifications.');
      assert.strictEqual(extractSummary('**Review** code.'), '**Review** code.');
    })
  )
    passed++;
  else failed++;

  if (
    test('summary respects fence kind and length and breaks prose at code blocks', () => {
      assert.strictEqual(extractSummary('~~~~md\n~~~\nSample.\n~~~~\nRole.'), 'Role.');
      assert.strictEqual(extractSummary('````md\n```\nSample.\n````\nRole.'), 'Role.');
      assert.strictEqual(extractSummary('First\n~~~js\ncode\n~~~\nAfter.'), 'First');
      assert.strictEqual(extractSummary('~~~sh\nUnclosed.'), '');
    })
  )
    passed++;
  else failed++;

  if (
    test('summary omits hidden HTML comments and respects visible text around them', () => {
      assert.strictEqual(extractSummary('Review without punctuation\n<!-- hidden -->\nDetails.'), 'Review without punctuation');
      const intro = '<!-- Hidden.\nDo not display. --> Review <!-- marker -->code.';
      assert.strictEqual(extractSummary(intro), 'Review code.');
      assert.strictEqual(extractSummary('<!-- No closing marker.\nHidden.'), '');
      assert.strictEqual(extractSummary('~~~\n<!-- sample\n~~~\nRole.'), 'Role.');
    })
  )
    passed++;
  else failed++;

  if (
    test('summary stops reading lines after the first paragraph', () => {
      const body = {
        *matchAll() {
          yield ['First line\n'];
          yield ['second line.\n'];
          yield ['\n'];
          throw new Error('Unexpected read after first paragraph');
        },
      };
      assert.strictEqual(extractSummary(body), 'First line second line.');
      assert.strictEqual(extractSummary('First line\r\nsecond line.\r\n\r\nIgnored.'), 'First line second line.');
    })
  )
    passed++;
  else failed++;

  if (
    test('summary distinguishes escaped markers, code spans, comments and fences', () => {
      for (const role of ['Use `<!--` here.', 'Use ``a ` <!--`` here.', 'Use \\<!-- here.']) {
        assert.strictEqual(extractSummary(role + ' Next.'), role);
      }
      assert.strictEqual(extractSummary('Use ``a\n<!-- ` b`` <!-- hidden -->here.'), 'Use ``a <!-- ` b`` here.');
      assert.strictEqual(extractSummary('```js <!--\nSample.\n```\nRole.'), 'Role.');
      assert.strictEqual(extractSummary('<!-- `\n~~~ --> `<!--` Role.'), '`<!--` Role.');
      assert.strictEqual(extractSummary('\\` <!-- hidden -->Role.'), '\\` Role.');
    })
  )
    passed++;
  else failed++;

  if (
    test('unmatched backticks do not hide comment delimiters or emphasis', () => {
      assert.strictEqual(extractSummary('Review the ` character <!-- internal note -->carefully.'), 'Review the ` character carefully.');
      assert.strictEqual(extractSummary('Use `` or ` <!-- note -->here.\n\nLater `` and `.'), 'Use `` or ` here.');
      assert.strictEqual(extractSummary('Use ` then **continue.** Next.'), 'Use ` then **continue.**');
      assert.strictEqual(extractSummary('Use ` <!-- note -->here.\n```\n`\n```'), 'Use ` here.');
    })
  )
    passed++;
  else failed++;

  if (
    test('only matched emphasis can close a sentence', () => {
      for (const role of ['*Review code.*', '**Review code.**', '_Review code._']) {
        assert.strictEqual(extractSummary(role + ' More.'), role);
      }
      for (const literal of ['README.* files.', 'Review.** More.', '*Review.** More.', '\\*Review.* More.']) {
        assert.strictEqual(extractSummary(literal), literal);
      }
    })
  )
    passed++;
  else failed++;

  if (
    test('summary ends code lookahead at block boundaries and consumes intraword closers', () => {
      for (const block of ['# Heading', '- List', '| Cell', '1. Item', '- - -\nNext']) {
        assert.strictEqual(extractSummary('Use ` here<!-- hidden -->.\n' + block + ' `'), 'Use ` here.');
      }
      assert.strictEqual(extractSummary('Use `a\\` *Review code.* More.'), 'Use `a\\` *Review code.*');
      const literal = 'Use *bold*text with README.* files.';
      assert.strictEqual(extractSummary(literal), literal);
    })
  )
    passed++;
  else failed++;

  if (
    test('summary respects inline triple runs, mixed markers and punctuation flanking', () => {
      assert.strictEqual(extractSummary('Use `<!--\n_*_\nend` safely.'), 'Use `<!-- _*_ end` safely.');
      assert.strictEqual(extractSummary('```code``` explains X.\n\nNext.'), '```code``` explains X.');
      const first = '*Review README.*files carefully.*';
      assert.strictEqual(extractSummary(first + ' More.'), first);
    })
  )
    passed++;
  else failed++;

  if (
    test('summary skips quoted examples and setext headings', () => {
      for (const intro of ['> quote\n\n', 'Title\n---\n', 'Title\n===\n']) {
        assert.strictEqual(extractSummary(intro + 'Role.'), 'Role.');
      }
    })
  )
    passed++;
  else failed++;

  if (
    test('summary respects inline code and CJK emphasis boundaries', () => {
      assert.strictEqual(extractSummary('**完成。** Next.'), '**完成。**');
      assert.strictEqual(extractSummary('完成。**下一句**'), '完成。');
      assert.strictEqual(extractSummary('Use `。` as punctuation. More.'), 'Use `。` as punctuation.');
      assert.strictEqual(extractSummary('Use `a. b` here. More.'), 'Use `a. b` here.');
    })
  )
    passed++;
  else failed++;

  if (
    test('raw setext boundaries end code lookahead even after punctuation', () => {
      for (const rule of ['===', '---', '=', '--']) {
        assert.strictEqual(extractSummary('Title!\n' + rule + '\nRole.'), 'Role.');
        assert.strictEqual(extractSummary('Title `a\n' + rule + '\nRole <!-- hidden -->`b`.'), 'Role `b`.');
      }
      assert.strictEqual(extractSummary('Review code\n=<!-- note -->==\nDetails.'), 'Review code === Details.');
      assert.strictEqual(extractSummary('Use `a\nb` here.'), 'Use `a b` here.');
    })
  )
    passed++;
  else failed++;

  if (
    test('lazy quote continuations end at blanks and interrupting blocks', () => {
      for (const end of ['\n', '# Heading\n', '---\n', '~~~\nexample\n~~~\n']) {
        assert.strictEqual(extractSummary('> quoted\nlazy continuation\n' + end + 'Role.'), 'Role.');
      }
      assert.strictEqual(extractSummary('> quoted\nlazy\n> quoted again\nlazy again'), '');
      assert.strictEqual(extractSummary('First\n> quote\nlazy\n\nRole.'), 'First');
    })
  )
    passed++;
  else failed++;

  // --- loadAgent / loadAgents ---

  // Create a temp directory with test agent files
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-compress-test-'));
  const agentContent = '---\nname: test-agent\ndescription: A test agent\ntools: Read\nmodel: haiku\n---\n\nTest agent body paragraph.\n\n## Details\nMore info.';
  fs.writeFileSync(path.join(tmpDir, 'test-agent.md'), agentContent);
  fs.writeFileSync(path.join(tmpDir, 'not-an-agent.txt'), 'ignored');

  if (
    test('loadAgent reads and parses a single agent file', () => {
      const agent = loadAgent(path.join(tmpDir, 'test-agent.md'));
      assert.strictEqual(agent.name, 'test-agent');
      assert.strictEqual(agent.description, 'A test agent');
      assert.deepStrictEqual(agent.tools, ['Read']);
      assert.strictEqual(agent.model, 'haiku');
      assert.ok(agent.body.includes('Test agent body paragraph'));
      assert.strictEqual(agent.fileName, 'test-agent');
      assert.ok(agent.byteSize > 0);
    })
  )
    passed++;
  else failed++;

  if (
    test('loadAgents reads all .md files from a directory', () => {
      const agents = loadAgents(tmpDir);
      assert.strictEqual(agents.length, 1);
      assert.strictEqual(agents[0].name, 'test-agent');
    })
  )
    passed++;
  else failed++;

  if (
    test('loadAgents returns empty array for non-existent directory', () => {
      const agents = loadAgents(path.join(os.tmpdir(), 'does-not-exist-agent-compress-test'));
      assert.deepStrictEqual(agents, []);
    })
  )
    passed++;
  else failed++;

  // --- compressToCatalog / compressToSummary ---

  const sampleAgent = loadAgent(path.join(tmpDir, 'test-agent.md'));

  if (
    test('compressToCatalog strips body and keeps only metadata', () => {
      const catalog = compressToCatalog(sampleAgent);
      assert.strictEqual(catalog.name, 'test-agent');
      assert.strictEqual(catalog.description, 'A test agent');
      assert.deepStrictEqual(catalog.tools, ['Read']);
      assert.strictEqual(catalog.model, 'haiku');
      assert.strictEqual(catalog.body, undefined);
      assert.strictEqual(catalog.byteSize, undefined);
    })
  )
    passed++;
  else failed++;

  if (
    test('compressToSummary includes first paragraph summary', () => {
      const summary = compressToSummary(sampleAgent);
      assert.strictEqual(summary.name, 'test-agent');
      assert.ok(summary.summary.includes('Test agent body paragraph'));
      assert.strictEqual(summary.body, undefined);
    })
  )
    passed++;
  else failed++;

  // --- buildAgentCatalog ---

  if (
    test('buildAgentCatalog in catalog mode produces minimal output with stats', () => {
      const result = buildAgentCatalog(tmpDir, { mode: 'catalog' });
      assert.strictEqual(result.agents.length, 1);
      assert.strictEqual(result.agents[0].body, undefined);
      assert.strictEqual(result.stats.totalAgents, 1);
      assert.strictEqual(result.stats.mode, 'catalog');
      assert.ok(result.stats.originalBytes > 0);
      assert.ok(result.stats.compressedBytes < result.stats.originalBytes);
      assert.ok(result.stats.compressedTokenEstimate > 0);
    })
  )
    passed++;
  else failed++;

  if (
    test('buildAgentCatalog in summary mode includes summaries', () => {
      const result = buildAgentCatalog(tmpDir, { mode: 'summary' });
      assert.ok(result.agents[0].summary);
      assert.strictEqual(result.agents[0].body, undefined);
    })
  )
    passed++;
  else failed++;

  if (
    test('buildAgentCatalog in full mode preserves body', () => {
      const result = buildAgentCatalog(tmpDir, { mode: 'full' });
      assert.ok(result.agents[0].body);
    })
  )
    passed++;
  else failed++;

  if (
    test('buildAgentCatalog throws on invalid mode', () => {
      assert.throws(() => buildAgentCatalog(tmpDir, { mode: 'invalid' }), /Invalid mode "invalid"/);
    })
  )
    passed++;
  else failed++;

  if (
    test('buildAgentCatalog supports filter function', () => {
      // Add a second agent
      fs.writeFileSync(path.join(tmpDir, 'other-agent.md'), '---\nname: other\ndescription: Other agent\ntools: ["Bash"]\nmodel: opus\n---\n\nOther body.');
      const result = buildAgentCatalog(tmpDir, {
        filter: a => a.model === 'opus'
      });
      assert.strictEqual(result.agents.length, 1);
      assert.strictEqual(result.agents[0].name, 'other');
      // Clean up
      fs.unlinkSync(path.join(tmpDir, 'other-agent.md'));
    })
  )
    passed++;
  else failed++;

  // --- lazyLoadAgent ---

  if (
    test('lazyLoadAgent loads a single agent by name', () => {
      const agent = lazyLoadAgent(tmpDir, 'test-agent');
      assert.ok(agent);
      assert.strictEqual(agent.name, 'test-agent');
      assert.ok(agent.body.includes('Test agent body paragraph'));
    })
  )
    passed++;
  else failed++;

  if (
    test('lazyLoadAgent returns null for non-existent agent', () => {
      const agent = lazyLoadAgent(tmpDir, 'does-not-exist');
      assert.strictEqual(agent, null);
    })
  )
    passed++;
  else failed++;

  if (
    test('lazyLoadAgent rejects path traversal attempts', () => {
      const agent = lazyLoadAgent(tmpDir, '../etc/passwd');
      assert.strictEqual(agent, null);
    })
  )
    passed++;
  else failed++;

  if (
    test('lazyLoadAgent rejects names with invalid characters', () => {
      const agent = lazyLoadAgent(tmpDir, 'foo/bar');
      assert.strictEqual(agent, null);
      const agent2 = lazyLoadAgent(tmpDir, 'foo bar');
      assert.strictEqual(agent2, null);
    })
  )
    passed++;
  else failed++;

  // --- Real agents directory ---

  const realAgentsDir = path.resolve(__dirname, '../../agents');
  if (
    test('catalog keeps a quoted item with a comma inside a single-quoted tools scalar', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-catalog-quoted-'));
      try {
        fs.writeFileSync(
          path.join(dir, 'quoted-agent.md'),
          "---\nname: quoted-agent\ndescription: Quoted item\nmodel: haiku\ntools: '\"custom,tool\", Read'\n---\n\nBody."
        );
        const agent = loadAgent(path.join(dir, 'quoted-agent.md'));
        assert.deepStrictEqual(agent.tools, ['custom,tool', 'Read']);
        assert.deepStrictEqual(compressToCatalog(agent).tools, ['custom,tool', 'Read']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })
  )
    passed++;
  else failed++;

  if (
    test('catalog keeps literal doubled apostrophes in plain and double-quoted tool arguments', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-catalog-literal-'));
      try {
        fs.writeFileSync(
          path.join(dir, 'plain-agent.md'),
          '---\nname: plain-agent\ndescription: Plain tools\nmodel: haiku\ntools: Read, mcp__x__y(text: don\'\'t), Edit\n---\n\nBody.'
        );
        fs.writeFileSync(
          path.join(dir, 'double-agent.md'),
          '---\nname: double-agent\ndescription: Double tools\nmodel: haiku\ntools: Read, mcp__x__y(text: "don\'\'t"), Edit\n---\n\nBody.'
        );
        const plainAgent = loadAgent(path.join(dir, 'plain-agent.md'));
        assert.deepStrictEqual(plainAgent.tools, ['Read', "mcp__x__y(text: don''t)", 'Edit']);
        assert.deepStrictEqual(compressToCatalog(plainAgent).tools, ['Read', "mcp__x__y(text: don''t)", 'Edit']);

        const doubleAgent = loadAgent(path.join(dir, 'double-agent.md'));
        assert.deepStrictEqual(doubleAgent.tools, ['Read', 'mcp__x__y(text: "don\'\'t")', 'Edit']);
        assert.deepStrictEqual(compressToCatalog(doubleAgent).tools, ['Read', 'mcp__x__y(text: "don\'\'t")', 'Edit']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })
  )
    passed++;
  else failed++;

  if (
    test('catalog keeps later tools separate when an argument carries an apostrophe', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-catalog-'));
      try {
        fs.writeFileSync(
          path.join(dir, 'apostrophe-agent.md'),
          "---\nname: apostrophe-agent\ndescription: 'Handles don''t'\nmodel: haiku\ntools: Read, mcp__x__y(text: 'don''t'), Edit\n---\n\nBody paragraph."
        );
        const catalog = buildAgentCatalog(dir, { mode: 'catalog' });
        assert.strictEqual(catalog.agents.length, 1);
        assert.deepStrictEqual(
          catalog.agents[0].tools,
          ['Read', "mcp__x__y(text: 'don''t')", 'Edit']
        );
        assert.strictEqual(catalog.agents[0].description, "Handles don't");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })
  )
    passed++;
  else failed++;

  if (
    test('catalog keeps tools separate when a quoted delimiter adjoins a word', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-catalog-'));
      try {
        const cases = [
          ["Bash(echo foo'('bar), Read", ["Bash(echo foo'('bar)", 'Read']],
          ["Bash(echo foo')'bar), Read", ["Bash(echo foo')'bar)", 'Read']],
          ["Bash(echo foo'a('bar), Read", ["Bash(echo foo'a('bar)", 'Read']],
          ['Bash(echo foo"("bar), Read', ['Bash(echo foo"("bar)', 'Read']],
          ["Bash(echo don't foo'('bar), Read", ["Bash(echo don't foo'('bar)", 'Read']],
          ['"Bash(echo a, b)", Read', ['Bash(echo a, b)', 'Read']]
        ];
        for (const [index, [tools, expected]] of cases.entries()) {
          const file = path.join(dir, `quoted-${index}.md`);
          fs.writeFileSync(file, `\uFEFF---\nname: quoted-${index}\ndescription: Quoted tools\nmodel: haiku\ntools: ${tools}\n---\n\nBody.`);
          const agent = loadAgent(file);
          assert.deepStrictEqual(agent.tools, expected, tools);
          assert.deepStrictEqual(compressToCatalog(agent).tools, expected, tools);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })
  )
    passed++;
  else failed++;

  if (
    test('buildAgentCatalog works with real agents directory', () => {
      if (!fs.existsSync(realAgentsDir)) return; // skip if not present
      const result = buildAgentCatalog(realAgentsDir, { mode: 'catalog' });
      assert.ok(result.agents.length > 0, 'Should find at least one agent');
      assert.ok(
        result.agents.every(agent => Array.isArray(agent.tools) && agent.tools.length > 0),
        'Every catalog agent should retain its tools as a non-empty array'
      );
      assert.ok(result.stats.compressedBytes < result.stats.originalBytes, 'Catalog should be smaller than original');
      // Verify significant compression ratio
      const ratio = result.stats.compressedBytes / result.stats.originalBytes;
      assert.ok(ratio < 0.5, `Compression ratio ${ratio.toFixed(2)} should be < 0.5`);
    })
  )
    passed++;
  else failed++;

  if (
    test('catalog mode token estimate is under 6000 for real agents', () => {
      if (!fs.existsSync(realAgentsDir)) return;
      const result = buildAgentCatalog(realAgentsDir, { mode: 'catalog' });
      // Canary tracks catalog growth: raised 5000 -> 6000 for the 67-agent catalog
      // after adding spec-miner (#2253), agent-evaluator (#2220), vue-reviewer (#2241).
      assert.ok(result.stats.compressedTokenEstimate < 6000, `Token estimate ${result.stats.compressedTokenEstimate} exceeds 6000`);
    })
  )
    passed++;
  else failed++;

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
