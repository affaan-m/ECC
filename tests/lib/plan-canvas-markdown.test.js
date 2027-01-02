/**
 * Tests for scripts/lib/plan-canvas/markdown.js
 *
 * Run with: node tests/lib/plan-canvas-markdown.test.js
 */

const assert = require('assert');

// Import the module
const { renderMarkdown, escapeHtml, slugify } = require('../../scripts/lib/plan-canvas/markdown');

// Test helper
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

// Test suite
function runTests() {
  console.log('\n=== Testing plan-canvas/markdown.js ===\n');

  let passed = 0;
  let failed = 0;

  // escapeHtml tests
  console.log('escapeHtml:');

  if (test('escapes & < > " \'', () => {
    assert.strictEqual(
      escapeHtml('<a href="x" & \'y\'>'),
      '&lt;a href=&quot;x&quot; &amp; &#39;y&#39;&gt;'
    );
  })) passed++; else failed++;

  if (test('leaves safe text unchanged', () => {
    assert.strictEqual(escapeHtml('plain text 123'), 'plain text 123');
  })) passed++; else failed++;

  if (test('handles null/undefined as empty string', () => {
    assert.strictEqual(escapeHtml(null), '');
    assert.strictEqual(escapeHtml(undefined), '');
  })) passed++; else failed++;

  // slugify tests
  console.log('\nslugify:');

  if (test('lowercases and hyphenates spaces', () => {
    assert.strictEqual(slugify('Plan Overview'), 'plan-overview');
  })) passed++; else failed++;

  if (test('strips punctuation', () => {
    assert.strictEqual(slugify('Files to Change: Phase 1!'), 'files-to-change-phase-1');
  })) passed++; else failed++;

  if (test('collapses repeated separators and trims', () => {
    assert.strictEqual(slugify('  A   B--C  '), 'a-b-c');
  })) passed++; else failed++;

  if (test('returns empty string for symbol-only input', () => {
    assert.strictEqual(slugify('***'), '');
  })) passed++; else failed++;

  // Heading tests
  console.log('\nHeadings:');

  for (let level = 1; level <= 6; level++) {
    if (test(`renders h${level} with slug id`, () => {
      const md = `${'#'.repeat(level)} Title ${level}`;
      assert.strictEqual(
        renderMarkdown(md),
        `<h${level} id="title-${level}">Title ${level}</h${level}>`
      );
    })) passed++; else failed++;
  }

  if (test('headings with up to three leading spaces start a new block', () => {
    for (const indent of [' ', '  ', '   ']) {
      assert.strictEqual(
        renderMarkdown('Intro\n' + indent + '## Next'),
        '<p>Intro</p>\n<h2 id="next">Next</h2>'
      );
    }
    assert.ok(renderMarkdown('- Task\n # Done').endsWith('</ul>\n<h1 id="done">Done</h1>'));
    assert.strictEqual(renderMarkdown('#  '), '<h1 id="section"> </h1>');
    assert.ok(!renderMarkdown('    ## Example').includes('<h2'));
  })) passed++; else failed++;

  if (test('an indented heading at the content column stays inside its list item', () => {
    assert.strictEqual(
      renderMarkdown('- Task\n  ## Details\n  Continue\n- Next'),
      '<ul>\n<li>Task\n## Details\nContinue</li>\n<li>Next</li>\n</ul>'
    );
    assert.strictEqual(
      renderMarkdown('- Parent\n  - Child\n ## Top\n- Next'),
      '<ul>\n<li>Parent\n<ul>\n<li>Child</li>\n</ul>\n</li>\n</ul>\n<h2 id="top">Top</h2>\n<ul>\n<li>Next</li>\n</ul>'
    );
  })) passed++; else failed++;

  if (test('an indented heading with a long space run stays linear', () => {
    for (const input of [
      'Intro\n  # x' + ' '.repeat(64000) + '\u2028x',
      'Intro\n  # ' + ' '.repeat(64000) + 'x\u2028x'
    ]) {
      const started = Date.now();
      renderMarkdown(input);
      assert.ok(Date.now() - started < 1000, `Took ${Date.now() - started} ms`);
    }
  })) passed++; else failed++;

  if (test('heading supports inline formatting, slug ignores markers', () => {
    assert.strictEqual(
      renderMarkdown('## Rollout **Plan**'),
      '<h2 id="rollout-plan">Rollout <strong>Plan</strong></h2>'
    );
  })) passed++; else failed++;

  if (test('heading anchors are unique across quotes and respect existing suffixes', () => {
    const md = '# 计划 版本\n> ## 计划 版本\n# 计划 版本-2\n## 计划 版本\n# ***\n# ***';
    const ids = Array.from(renderMarkdown(md).matchAll(/id="([^"]+)"/g), match => match[1]);
    assert.deepStrictEqual(ids, ['计划-版本', '计划-版本-1', '计划-版本-2', '计划-版本-3', 'section', 'section-1']);
    assert.strictEqual(renderMarkdown('# 计划'), '<h1 id="计划">计划</h1>');
  })) passed++; else failed++;

  if (test('longer fences preserve nested examples and tilde fences respect indentation', () => {
    const md = 'Intro\n````md\n```js\n<x>\n```\n`````\n  ~~~js\n    example\n  ```\n  ~~~\nDone';
    assert.strictEqual(renderMarkdown(md),
      '<p>Intro</p>\n<pre><code class="language-md">```js\n&lt;x&gt;\n```</code></pre>\n' +
      '<pre><code class="language-js">  example\n```</code></pre>\n<p>Done</p>');
    assert.strictEqual(renderMarkdown('~~~mermaid\na-->b\n~~~'), '<pre class="mermaid">a--&gt;b</pre>');
    assert.strictEqual(renderMarkdown('  ```x```\n## Next'), '<p><code>x</code></p>\n<h2 id="next">Next</h2>');
    assert.strictEqual(renderMarkdown('  ```js\nvalid\n  ```'), '<pre><code class="language-js">valid</code></pre>');
  })) passed++; else failed++;

  if (test('tables release headings, quotes and adjacent table headers containing pipes', () => {
    const table = 'A | B\n---|---\na | b\n';
    const out = renderMarkdown(table + table + '## Review | Deploy\n' + table + '> A | B');
    assert.strictEqual((out.match(/<table>/g) || []).length, 3);
    assert.ok(out.includes('<h2 id="review-deploy">Review | Deploy</h2>'));
    assert.ok(out.includes('<blockquote>\n<p>A | B</p>'));
    const numeric = renderMarkdown('A | B\n---|---\n1234567890. build | ready');
    assert.strictEqual((numeric.match(/<table>/g) || []).length, 1);
    assert.ok(!numeric.includes('<ol>'));
  })) passed++; else failed++;

  if (test('nested lists preserve literal replacement text and mixed siblings', () => {
    const md = '- parent\n  - $&\n  1. $\x60\n  - [x] done\n- next';
    assert.strictEqual(renderMarkdown(md),
      '<ul>\n<li>parent\n<ul>\n<li>$&amp;</li>\n</ul>\n<ol>\n<li>$`</li>\n</ol>\n' +
      '<ul>\n<li class="task"><input type="checkbox" disabled checked> done</li>\n</ul>\n</li>\n<li>next</li>\n</ul>');
    const many = renderMarkdown('- one\n1. two\n'.repeat(2000));
    assert.strictEqual((many.match(/<li>/g) || []).length, 4000);
  })) passed++; else failed++;

  if (test('code spans can quote backticks and recover after unmatched runs', () => {
    assert.strictEqual(renderMarkdown('Run `` `x` <tag> **raw** `` now'),
      '<p>Run <code>`x` &lt;tag&gt; **raw**</code> now</p>');
    assert.strictEqual(renderMarkdown('A `` unmatched `ok`'), '<p>A `` unmatched <code>ok</code></p>');
    assert.strictEqual(renderMarkdown('See [``a`b``](#step)'), '<p>See <a href="#step"><code>a`b</code></a></p>');
  })) passed++; else failed++;

  if (test('two trailing spaces force a break without changing soft wraps or code spans', () => {
    assert.strictEqual(renderMarkdown('Build  \n**Test**\nDeploy  '),
      '<p>Build<br>\n<strong>Test</strong>\nDeploy</p>');
    assert.strictEqual(renderMarkdown('> A  \r\n> B'), '<blockquote>\n<p>A<br>\nB</p>\n</blockquote>');
    assert.strictEqual(renderMarkdown('Run `a  \nb`'), '<p>Run <code>a   b</code></p>');
    assert.strictEqual(renderMarkdown('Intro  \n## Next'), '<p>Intro</p>\n<h2 id="next">Next</h2>');
    assert.strictEqual(renderMarkdown('[Build  \nstatus](#step)'), '<p><a href="#step">Build<br>\nstatus</a></p>');
  })) passed++; else failed++;

  // Paragraph and inline tests
  console.log('\nParagraphs and Inline:');

  if (test('splits paragraphs on blank lines', () => {
    assert.strictEqual(
      renderMarkdown('first para\n\nsecond para'),
      '<p>first para</p>\n<p>second para</p>'
    );
  })) passed++; else failed++;

  if (test('joins consecutive lines into one paragraph', () => {
    assert.strictEqual(renderMarkdown('line a\nline b'), '<p>line a\nline b</p>');
  })) passed++; else failed++;

  if (test('renders bold, italic, strikethrough, inline code', () => {
    const out = renderMarkdown('has **bold**, *ital*, _emph_, ~~gone~~, and `a < b`.');
    assert.strictEqual(
      out,
      '<p>has <strong>bold</strong>, <em>ital</em>, <em>emph</em>, <del>gone</del>, and <code>a &lt; b</code>.</p>'
    );
  })) passed++; else failed++;

  if (test('does not italicize snake_case identifiers', () => {
    const out = renderMarkdown('use snake_case_name here');
    assert.ok(!out.includes('<em>'), `No <em> expected, got ${out}`);
  })) passed++; else failed++;

  if (test('keeps marks that have spaces around them', () => {
    for (const text of [
      'cost = rows * columns * 8 bytes', 'SELECT * FROM a, then SELECT * FROM b',
      'x ** 2 + y ** 2', 'a ~~ b ~~ c', 'a _ b _ c', '**not closed * here'
    ]) {
      assert.strictEqual(renderMarkdown(text), '<p>' + text + '</p>');
    }
    assert.strictEqual(renderMarkdown('**2 * 3** and *4 * 5*'), '<p><strong>2 * 3</strong> and <em>4 * 5</em></p>');
  })) passed++; else failed++;

  if (test('bold text may contain italics and the other way round', () => {
    assert.strictEqual(
      renderMarkdown('**Phase 1 (*optional*)**, *a **b** c*, **a *b***'),
      '<p><strong>Phase 1 (<em>optional</em>)</strong>, <em>a <strong>b</strong> c</em>, <strong>a <em>b</em></strong></p>'
    );
    assert.strictEqual(renderMarkdown('***both***'), '<p><em><strong>both</strong></em></p>');
    assert.strictEqual(renderMarkdown('**2*3** is 6'), '<p><strong>2*3</strong> is 6</p>');
  })) passed++; else failed++;

  if (test('a mark closes the nearest open one, so elements never overlap', () => {
    assert.strictEqual(renderMarkdown('*a***b***a*'), '<p><em>a</em><strong>b</strong><em>a</em></p>');
    assert.strictEqual(renderMarkdown('~~* c *b~~*'), '<p><del>* c *b</del>*</p>');
    assert.strictEqual(renderMarkdown('*a ~~b* c~~'), '<p><em>a ~~b</em> c~~</p>');
    assert.strictEqual(renderMarkdown('~~*b*~~ *~~b~~*'), '<p><del><em>b</em></del> <em><del>b</del></em></p>');
  })) passed++; else failed++;

  if (test('inline code contents are not parsed further', () => {
    assert.strictEqual(renderMarkdown('`**x**`'), '<p><code>**x**</code></p>');
  })) passed++; else failed++;

  // List tests
  console.log('\nLists:');

  if (test('renders nested unordered list (2 levels)', () => {
    const out = renderMarkdown('- top one\n  - child one\n  - child two\n- top two');
    assert.ok(out.startsWith('<ul>'), 'Should start with <ul>');
    assert.ok(out.includes('<li>top one\n<ul>'), 'Nested list should sit inside first <li>');
    assert.ok(out.includes('<li>child one</li>'), 'Should contain first child');
    assert.ok(out.includes('</ul>\n</li>\n<li>top two</li>'), 'Second top item follows nested list');
  })) passed++; else failed++;

  if (test('renders ordered list', () => {
    assert.strictEqual(
      renderMarkdown('1. first\n2. second'),
      '<ol>\n<li>first</li>\n<li>second</li>\n</ol>'
    );
  })) passed++; else failed++;

  if (test('keeps step numbers when other content splits an ordered list', () => {
    assert.strictEqual(
      renderMarkdown('1. one\n\n2. two\n   ```sh\n   run\n   ```\n3. three\n4. four\n\n## Later\n5. five'),
      '<ol>\n<li>one</li>\n</ol>\n<ol start="2">\n<li>two</li>\n</ol>\n' +
      '<pre><code class="language-sh">run</code></pre>\n' +
      '<ol start="3">\n<li>three</li>\n<li>four</li>\n</ol>\n' +
      '<h2 id="later">Later</h2>\n<ol start="5">\n<li>five</li>\n</ol>'
    );
  })) passed++; else failed++;

  if (test('takes the start number from the first item only', () => {
    assert.strictEqual(renderMarkdown('0. zero\n5. one'), '<ol start="0">\n<li>zero</li>\n<li>one</li>\n</ol>');
    assert.strictEqual(renderMarkdown('007. seven'), '<ol start="7">\n<li>seven</li>\n</ol>');
    assert.strictEqual(renderMarkdown('01. one\n\n- bullet'), '<ol>\n<li>one</li>\n</ol>\n<ul>\n<li>bullet</li>\n</ul>');
    assert.strictEqual(
      renderMarkdown('- phase\n  1. one\n  - note\n  2. two'),
      '<ul>\n<li>phase\n<ol>\n<li>one</li>\n</ol>\n<ul>\n<li>note</li>\n</ul>\n' +
      '<ol start="2">\n<li>two</li>\n</ol>\n</li>\n</ul>'
    );
  })) passed++; else failed++;

  if (test('renders unordered list nested inside ordered list', () => {
    const out = renderMarkdown('1. step one\n   - detail\n2. step two');
    assert.ok(out.startsWith('<ol>'), 'Outer list should be <ol>');
    assert.ok(out.includes('<li>step one\n<ul>\n<li>detail</li>\n</ul>\n</li>'), `Nested <ul> expected, got ${out}`);
  })) passed++; else failed++;

  if (test('keeps wrapped lines inside their list item', () => {
    assert.strictEqual(
      renderMarkdown('1. Add the columns\n   and an index\n2. Backfill\nold rows\n3. Switch reads'),
      '<ol>\n<li>Add the columns\nand an index</li>\n<li>Backfill\nold rows</li>\n<li>Switch reads</li>\n</ol>'
    );
    assert.strictEqual(
      renderMarkdown('- parent\n  goes on\n  - child  \n    **goes** on\n- [ ] open\n  task\n\nAfter'),
      '<ul>\n<li>parent\ngoes on\n<ul>\n<li>child<br>\n<strong>goes</strong> on</li>\n</ul>\n</li>\n' +
      '<li class="task"><input type="checkbox" disabled> open\ntask</li>\n</ul>\n<p>After</p>'
    );
  })) passed++; else failed++;

  if (test('a task without text keeps its checkbox', () => {
    const task = (attributes, text) => '<li class="task"><input type="checkbox" ' + attributes + '> ' + text + '</li>\n';
    assert.strictEqual(
      renderMarkdown('- [ ] \n- [x] \n- [ ] \n  wrapped'),
      '<ul>\n' + task('disabled', '') + task('disabled checked', '') + task('disabled', '\nwrapped') + '</ul>'
    );
  })) passed++; else failed++;

  if (test('a quote, table or rule right after an item still ends the list', () => {
    const list = '<ul>\n<li>item</li>\n</ul>\n';
    assert.strictEqual(renderMarkdown('- item\n> quote'), list + '<blockquote>\n<p>quote</p>\n</blockquote>');
    assert.ok(renderMarkdown('- item\nA | B\n---|---\n1 | 2').startsWith(list + '<table>'));
    assert.strictEqual(renderMarkdown('- item\n---'), list + '<hr>');
  })) passed++; else failed++;

  if (test('renders task list items (checked and unchecked)', () => {
    const out = renderMarkdown('- [ ] draft plan\n- [x] review plan');
    assert.ok(out.includes('<li class="task"><input type="checkbox" disabled> draft plan</li>'), `Unchecked task expected, got ${out}`);
    assert.ok(out.includes('<li class="task"><input type="checkbox" disabled checked> review plan</li>'), `Checked task expected, got ${out}`);
  })) passed++; else failed++;

  if (test('"+" bullets and "1)" numbers start list items', () => {
    assert.strictEqual(renderMarkdown('+ a\n+ b'), '<ul>\n<li>a</li>\n<li>b</li>\n</ul>');
    assert.strictEqual(renderMarkdown('3) a\n4) b'), '<ol start="3">\n<li>a</li>\n<li>b</li>\n</ol>');
    assert.strictEqual(
      renderMarkdown('1. first\n7) seventh\n8) eighth'),
      '<ol>\n<li>first</li>\n</ol>\n<ol start="7">\n<li>seventh</li>\n<li>eighth</li>\n</ol>'
    );
  })) passed++; else failed++;

  if (test('only a list that starts at 1 ends a paragraph', () => {
    assert.strictEqual(renderMarkdown('Intro\n2) more'), '<p>Intro\n2) more</p>');
    assert.strictEqual(renderMarkdown('Released in\n2026. More'), '<p>Released in\n2026. More</p>');
    assert.strictEqual(renderMarkdown('Intro\n1) a'), '<p>Intro</p>\n<ol>\n<li>a</li>\n</ol>');
    assert.strictEqual(renderMarkdown('Intro\n- a'), '<p>Intro</p>\n<ul>\n<li>a</li>\n</ul>');
    assert.match(renderMarkdown('Intro\n2. a | b\n---|---\nc | d'), /^<p>Intro<\/p>\n<table>/);
  })) passed++; else failed++;

  if (test('asterisk bullets work like hyphen bullets', () => {
    assert.strictEqual(renderMarkdown('* a\n* b'), '<ul>\n<li>a</li>\n<li>b</li>\n</ul>');
  })) passed++; else failed++;

  if (test('preserves items that outdent below the first item', () => {
    assert.strictEqual(
      renderMarkdown('  - alpha\n- beta\n- gamma'),
      '<ul>\n<li>alpha</li>\n</ul>\n<ul>\n<li>beta</li>\n<li>gamma</li>\n</ul>'
    );
  })) passed++; else failed++;

  if (test('uses each outdented run marker for its list type', () => {
    assert.strictEqual(
      renderMarkdown('  - prep\n1. phase one\n2. phase two'),
      '<ul>\n<li>prep</li>\n</ul>\n<ol>\n<li>phase one</li>\n<li>phase two</li>\n</ol>'
    );
  })) passed++; else failed++;

  if (test('marker type change at the same indent starts a new list', () => {
    assert.strictEqual(
      renderMarkdown('- prep\n1. phase one\n2. phase two'),
      '<ul>\n<li>prep</li>\n</ul>\n<ol>\n<li>phase one</li>\n<li>phase two</li>\n</ol>'
    );
  })) passed++; else failed++;

  if (test('switching back to bullets after a numbered run starts a third list', () => {
    assert.strictEqual(
      renderMarkdown('1. one\n- bullet\n2. two'),
      '<ol>\n<li>one</li>\n</ol>\n<ul>\n<li>bullet</li>\n</ul>\n<ol start="2">\n<li>two</li>\n</ol>'
    );
  })) passed++; else failed++;

  if (test('renders repeated outdents without empty parent items', () => {
    const out = renderMarkdown('    - deep one\n    - deep two\n  - middle\n- shallow');
    assert.strictEqual(
      out,
      '<ul>\n<li>deep one</li>\n<li>deep two</li>\n</ul>\n' +
      '<ul>\n<li>middle</li>\n</ul>\n<ul>\n<li>shallow</li>\n</ul>'
    );
    assert.ok(!out.includes('<li>\n<ul>'), `No empty parent item expected, got ${out}`);
  })) passed++; else failed++;

  // Table tests
  console.log('\nTables:');

  const planTable = [
    '| File | Action | Why |',
    '|:-----|:------:|----:|',
    '| `scripts/lib/plan-canvas/markdown.js` | Create | GFM renderer |',
    '| `tests/lib/plan-canvas-markdown.test.js` | Create | **Required** coverage |'
  ].join('\n');

  if (test('renders plan-artifact table with thead/tbody', () => {
    const out = renderMarkdown(planTable);
    assert.ok(out.startsWith('<table>'), 'Should start with <table>');
    assert.ok(out.includes('<thead>'), 'Should contain <thead>');
    assert.ok(out.includes('<tbody>'), 'Should contain <tbody>');
  })) passed++; else failed++;

  if (test('applies alignment styles to header and body cells', () => {
    const out = renderMarkdown(planTable);
    assert.ok(out.includes('<th style="text-align:left">File</th>'), 'Left-aligned header');
    assert.ok(out.includes('<th style="text-align:center">Action</th>'), 'Center-aligned header');
    assert.ok(out.includes('<th style="text-align:right">Why</th>'), 'Right-aligned header');
    assert.ok(out.includes('<td style="text-align:center">Create</td>'), 'Center-aligned cell');
  })) passed++; else failed++;

  if (test('renders inline code and bold inside table cells', () => {
    const out = renderMarkdown(planTable);
    assert.ok(out.includes('<code>scripts/lib/plan-canvas/markdown.js</code>'), 'Code span in cell');
    assert.ok(out.includes('<strong>Required</strong> coverage'), 'Bold in cell');
  })) passed++; else failed++;

  if (test('omits style attribute when column has no alignment', () => {
    const out = renderMarkdown('| A | B |\n|---|---|\n| 1 | 2 |');
    assert.ok(out.includes('<th>A</th>'), 'Header without style');
    assert.ok(out.includes('<td>1</td>'), 'Cell without style');
    assert.ok(!out.includes('style='), 'No style attributes at all');
  })) passed++; else failed++;

  if (test('pads short table rows with empty cells that keep their alignment', () => {
    const out = renderMarkdown('| Task | Hours |\n| --- | ---: |\n| Draft |');
    assert.ok(out.includes('<tr><td>Draft</td><td style="text-align:right"></td></tr>'));
  })) passed++; else failed++;

  if (test('ignores table cells beyond the last header column', () => {
    const out = renderMarkdown('| Task | Hours |\n| --- | --- |\n| Review | 2 | extra |');
    assert.ok(out.includes('<tr><td>Review</td><td>2</td></tr>'));
  })) passed++; else failed++;

  if (test('limits padding per table without dropping later rows or showing extra cells', () => {
    const header = '| H '.repeat(257) + '|';
    const delimiter = '| --- '.repeat(257) + '|';
    const rows = Array(256).fill('| x |'); // 256 missing cells per row
    const out = renderMarkdown([header, delimiter, ...rows, '| last |', header + ' extra |'].join('\n'));
    assert.strictEqual(out.split('<td></td>').length - 1, 65536);
    assert.ok(out.includes('<tr><td>last</td></tr>'));
    assert.ok(!out.includes('extra'));
  })) passed++; else failed++;

  // Code fence tests
  console.log('\nFenced Code Blocks:');

  if (test('renders fence with language class and escaped content', () => {
    assert.strictEqual(
      renderMarkdown('```js\nconst x = 1 < 2;\n```'),
      '<pre><code class="language-js">const x = 1 &lt; 2;</code></pre>'
    );
  })) passed++; else failed++;

  if (test('escapes <script> inside code blocks', () => {
    const out = renderMarkdown('```html\n<script>alert(1)</script>\n```');
    assert.ok(!out.includes('<script>'), 'Raw script tag must not survive');
    assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'Escaped script expected');
  })) passed++; else failed++;

  if (test('does not parse inline markdown inside code blocks', () => {
    const out = renderMarkdown('```\n**not bold**\n```');
    assert.ok(out.includes('**not bold**'), 'Literal asterisks expected');
    assert.ok(!out.includes('<strong>'), 'No strong tag expected');
  })) passed++; else failed++;

  if (test('sanitizes language attribute to [a-z0-9-]', () => {
    const out = renderMarkdown('```C++ extra info\ncode\n```');
    assert.ok(out.includes('class="language-c"'), `Sanitized lang expected, got ${out}`);
  })) passed++; else failed++;

  if (test('unclosed fence consumes to end of input', () => {
    const out = renderMarkdown('```\nno closing fence');
    assert.strictEqual(out, '<pre><code>no closing fence</code></pre>');
  })) passed++; else failed++;

  // Blockquote and horizontal rule tests
  console.log('\nBlockquotes and Rules:');

  if (test('renders blockquote with inline formatting', () => {
    assert.strictEqual(
      renderMarkdown('> planning note with **bold**'),
      '<blockquote>\n<p>planning note with <strong>bold</strong></p>\n</blockquote>'
    );
  })) passed++; else failed++;

  if (test('renders nested blockquotes', () => {
    const out = renderMarkdown('> outer\n> > inner');
    const opens = out.split('<blockquote>').length - 1;
    assert.strictEqual(opens, 2, `Expected 2 blockquotes, got ${opens}`);
    assert.ok(out.includes('<p>outer</p>'), 'Outer text expected');
    assert.ok(out.includes('<p>inner</p>'), 'Inner text expected');
  })) passed++; else failed++;

  if (test('renders --- and *** as horizontal rules', () => {
    assert.strictEqual(
      renderMarkdown('above\n\n---\n\nbelow'),
      '<p>above</p>\n<hr>\n<p>below</p>'
    );
    assert.strictEqual(renderMarkdown('***'), '<hr>');
  })) passed++; else failed++;

  // XSS tests
  console.log('\nXSS Hardening:');

  if (test('escapes raw <script> in a paragraph', () => {
    const out = renderMarkdown('<script>alert(1)</script>');
    assert.strictEqual(out, '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  })) passed++; else failed++;

  if (test('asterisks in the label of a blocked link stay apart from those around it', () => {
    assert.strictEqual(renderMarkdown('[*a](javascript:x)*'), '<p>*a*</p>');
    assert.strictEqual(
      renderMarkdown('*[~~a*~~](javascript:x)'),
      '<p>*<del>a*</del></p>'
    );
  })) passed++; else failed++;

  if (test('javascript: link renders as plain label text', () => {
    const out = renderMarkdown('[x](javascript:alert(1))');
    assert.ok(!out.includes('<a'), 'No anchor expected');
    assert.ok(!out.includes('javascript'), 'Payload URL must be dropped');
    assert.ok(out.includes('x'), 'Label text should remain');
  })) passed++; else failed++;

  if (test('mixed-case JaVaScRiPt: link is blocked', () => {
    const out = renderMarkdown('[x](JaVaScRiPt:alert(1))');
    assert.ok(!out.includes('<a'), 'No anchor expected');
    assert.ok(!/javascript/i.test(out), 'Payload URL must be dropped');
  })) passed++; else failed++;

  if (test('whitespace-obfuscated scheme is blocked', () => {
    const out = renderMarkdown('[x](java\tscript:alert(1))');
    assert.ok(!out.includes('<a'), 'No anchor expected');
    assert.ok(!out.includes('script:'), 'Payload URL must be dropped');
  })) passed++; else failed++;

  if (test('a title or angle brackets cannot hide a blocked scheme', () => {
    for (const target of [
      'javascript:alert(1) "t"', '<javascript:alert(1)>', "<java script:alert(1)> 't'", '<data:text/html,x>', '<//evil.example>'
    ]) {
      assert.strictEqual(renderMarkdown(`[x](${target})`), '<p>x</p>', target);
      assert.strictEqual(renderMarkdown(`![x](${target})`), '<p>x</p>', target);
    }
    assert.strictEqual(renderMarkdown('![a [b]](data:x)(c)'), '<p>a [b](c)</p>');
    assert.strictEqual(renderMarkdown('![**x**](data:x)'), '<p><strong>x</strong></p>');
  })) passed++; else failed++;

  if (test('an image or code span cannot be part of an address', () => {
    for (const target of ['![javascript:alert(1)](data:x)', '![a](b.png)', '`a`', 'docs/`a`.md "t"', '<`a b`>']) {
      assert.strictEqual(renderMarkdown(`[x](${target})`), '<p>x</p>', target);
    }
    assert.strictEqual(renderMarkdown('![x](`a`.png)'), '<p>x</p>');
    assert.strictEqual(
      renderMarkdown('[![a](b.png) `c`](d.md)'),
      '<p><a href="d.md"><img src="b.png" alt="a"> <code>c</code></a></p>'
    );
  })) passed++; else failed++;

  if (test('data: and vbscript: links are blocked', () => {
    assert.strictEqual(renderMarkdown('[x](data:text/html;base64,AAAA)'), '<p>x</p>');
    const vb = renderMarkdown('[x](vbscript:msgbox(1))');
    assert.ok(!vb.includes('<a'), 'No anchor expected');
    assert.ok(!vb.includes('vbscript'), 'Payload URL must be dropped');
  })) passed++; else failed++;

  if (test('javascript: image renders as plain alt text', () => {
    const out = renderMarkdown('![x](javascript:alert(1))');
    assert.ok(!out.includes('<img'), 'No img expected');
    assert.ok(!out.includes('javascript'), 'Payload URL must be dropped');
  })) passed++; else failed++;

  if (test('backslash protocol-relative links and images are blocked', () => {
    // Browsers normalize backslashes to slashes, so each of these resolves to
    // https://evil.example/ instead of a path inside the plan canvas origin.
    for (const target of ['\\\\evil.example/x', '/\\evil.example/x', '\\/evil.example/x', '\\evil.example']) {
      const link = renderMarkdown(`[click](${target})`);
      assert.ok(!link.includes('<a'), `No anchor expected for ${JSON.stringify(target)}, got ${link}`);
      assert.ok(link.includes('click'), 'Label text should remain');
      const image = renderMarkdown(`![pixel](${target})`);
      assert.ok(!image.includes('<img'), `No image expected for ${JSON.stringify(target)}, got ${image}`);
      assert.ok(image.includes('pixel'), 'Alt text should remain');
    }
    for (const target of ['a\\b.png', './diagram.png']) {
      assert.ok(renderMarkdown(`![ok](${target})`).includes('<img'), `ordinary relative path should remain allowed: ${target}`);
    }
  })) passed++; else failed++;

  if (test('raw <img onerror> HTML is escaped', () => {
    const out = renderMarkdown('<img src=x onerror=alert(1)>');
    assert.strictEqual(out, '<p>&lt;img src=x onerror=alert(1)&gt;</p>');
  })) passed++; else failed++;

  if (test('event-handler injection via link text is escaped', () => {
    const out = renderMarkdown('["><img src=x onerror=alert(1)>](https://evil.example)');
    assert.ok(!out.includes('<img'), 'No raw img expected');
    assert.ok(out.includes('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;'), `Escaped label expected, got ${out}`);
  })) passed++; else failed++;

  if (test('image alt attribute value is escaped', () => {
    assert.strictEqual(
      renderMarkdown('![a"b](x.png)'),
      '<p><img src="x.png" alt="a&quot;b"></p>'
    );
  })) passed++; else failed++;

  // Link protocol tests
  console.log('\nLink Protocols:');

  if (test('https link gets target=_blank and rel=noopener', () => {
    assert.strictEqual(
      renderMarkdown('[docs](https://example.com)'),
      '<p><a href="https://example.com" target="_blank" rel="noopener">docs</a></p>'
    );
  })) passed++; else failed++;

  if (test('#anchor link has no target/rel', () => {
    assert.strictEqual(
      renderMarkdown('[phase](#phase-1)'),
      '<p><a href="#phase-1">phase</a></p>'
    );
  })) passed++; else failed++;

  if (test('relative link has no target/rel', () => {
    assert.strictEqual(
      renderMarkdown('[utils](./scripts/lib/utils.js)'),
      '<p><a href="./scripts/lib/utils.js">utils</a></p>'
    );
  })) passed++; else failed++;

  if (test('mailto link allowed without target/rel', () => {
    assert.strictEqual(
      renderMarkdown('[mail](mailto:team@example.com)'),
      '<p><a href="mailto:team@example.com">mail</a></p>'
    );
  })) passed++; else failed++;

  if (test('relative image src allowed', () => {
    assert.strictEqual(
      renderMarkdown('![diagram](assets/plan.png)'),
      '<p><img src="assets/plan.png" alt="diagram"></p>'
    );
  })) passed++; else failed++;

  if (test('links to paths with brackets keep the whole path', () => {
    assert.strictEqual(
      renderMarkdown('Edit [app/blog/[slug]/page.tsx](app/(site)/blog/[slug]/page.tsx).'),
      '<p>Edit <a href="app/(site)/blog/[slug]/page.tsx">app/blog/[slug]/page.tsx</a>.</p>'
    );
    assert.strictEqual(
      renderMarkdown('(see [Rust](https://example.com/Rust_(language)))'),
      '<p>(see <a href="https://example.com/Rust_(language)" target="_blank" rel="noopener">Rust</a>)</p>'
    );
    assert.strictEqual(renderMarkdown('![a [b]](img(1).png)'), '<p><img src="img(1).png" alt="a [b]"></p>');
    assert.strictEqual(renderMarkdown('[a](b(c'), '<p>[a](b(c</p>');
  })) passed++; else failed++;

  if (test('angle-bracketed addresses keep unmatched closing parentheses', () => {
    assert.strictEqual(
      renderMarkdown('[spec](<docs/a)1.md>)'),
      '<p><a href="docs/a)1.md">spec</a></p>'
    );
    assert.strictEqual(
      renderMarkdown('![diagram](<assets/plan)1.png>)'),
      '<p><img src="assets/plan)1.png" alt="diagram"></p>'
    );
  })) passed++; else failed++;

  if (test('a link title is not part of the address', () => {
    for (const title of ['"The docs"', "'The docs'", '(The docs)']) {
      assert.strictEqual(renderMarkdown(`[docs](a.md ${title})`), '<p><a href="a.md">docs</a></p>');
      assert.strictEqual(renderMarkdown(`![docs](a.png ${title})`), '<p><img src="a.png" alt="docs"></p>');
    }
    assert.strictEqual(renderMarkdown('[spec](<docs/my spec.md> "Spec")'), '<p><a href="docs/my spec.md">spec</a></p>');
    assert.strictEqual(
      renderMarkdown('[docs](a(1).md "Step 1)") and ![docs](a.png \'2) or (3\')'),
      '<p><a href="a(1).md">docs</a> and <img src="a.png" alt="docs"></p>'
    );
  })) passed++; else failed++;

  if (test('a long gap in a link target does not stall the page', () => {
    const started = Date.now();
    for (const md of ['[a](' + ' '.repeat(80000) + 'x)', '![a](' + '\t'.repeat(80000) + 'x']) renderMarkdown(md);
    assert.ok(Date.now() - started < 1000, `Took ${Date.now() - started} ms`);
    assert.strictEqual(renderMarkdown('[a](   b.md   "T"   )'), '<p><a href="b.md">a</a></p>');
  })) passed++; else failed++;

  if (test('inline formatting works inside link labels', () => {
    const out = renderMarkdown('[`code` and **bold** docs](https://example.com)');
    assert.ok(out.includes('<code>code</code> and <strong>bold</strong> docs</a>'), `Formatted label expected, got ${out}`);
  })) passed++; else failed++;

  // Edge case tests
  console.log('\nEdge Cases:');

  if (test('empty input returns empty string', () => {
    assert.strictEqual(renderMarkdown(''), '');
    assert.strictEqual(renderMarkdown(null), '');
    assert.strictEqual(renderMarkdown(undefined), '');
  })) passed++; else failed++;

  if (test('input without trailing newline works', () => {
    assert.strictEqual(renderMarkdown('final line'), '<p>final line</p>');
  })) passed++; else failed++;

  if (test('CRLF line endings are normalized', () => {
    assert.strictEqual(renderMarkdown('one\r\n\r\ntwo'), '<p>one</p>\n<p>two</p>');
  })) passed++; else failed++;

  if (test('whitespace-only input returns empty string', () => {
    assert.strictEqual(renderMarkdown('  \n\n  '), '');
  })) passed++; else failed++;

  console.log('\nMermaid diagrams:');

  if (test('```mermaid becomes <pre class="mermaid">, not a code block', () => {
    const html = renderMarkdown('```mermaid\nflowchart LR\n  A --> B\n```');
    assert.ok(html.includes('<pre class="mermaid">'), 'expected mermaid container');
    assert.ok(!html.includes('language-mermaid'), 'should not render as a code block');
  })) passed++; else failed++;

  if (test('mermaid arrows are entity-escaped so textContent decodes them', () => {
    // The browser decodes &gt; back to > in textContent, so the renderer
    // still receives valid `-->` while HTML injection is prevented.
    const html = renderMarkdown('```mermaid\nA --> B\n```');
    assert.ok(html.includes('A --&gt; B'));
  })) passed++; else failed++;

  if (test('script tags inside a mermaid block are inert', () => {
    const html = renderMarkdown('```mermaid\n<script>alert(1)</script>\n```');
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;'));
  })) passed++; else failed++;

  if (test('a </pre> in the source cannot break out of the container', () => {
    const html = renderMarkdown('```mermaid\nA</pre><img src=x onerror=1>\n```');
    assert.ok(!html.includes('</pre><img'));
    assert.ok(html.includes('&lt;/pre&gt;&lt;img'));
  })) passed++; else failed++;

  // Summary
  console.log('\n=== Test Results ===');
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  console.log(`Total:  ${passed + failed}\n`);

  process.exit(failed > 0 ? 1 : 0);
}

runTests();
