'use strict';

/**
 * Minimal GitHub-flavored-markdown subset renderer for Plan Canvas.
 * Renders .claude/plans/*.plan.md artifacts to HTML body content.
 *
 * Security model: the entire source line is HTML-escaped before any inline
 * rule runs, so raw HTML in the markdown always displays as text. Link and
 * image URLs are validated against an allowlist of protocols.
 */

// Placeholders live in the Unicode private-use area so escaped output can
// never collide with them. Pre-existing occurrences are stripped from input.
const TOKEN_OPEN = '\uE000';
const TOKEN_CLOSE = '\uE001';
const TOKEN_RE = new RegExp(TOKEN_OPEN + '(\\d+)' + TOKEN_CLOSE, 'g');
const STRIP_RE = new RegExp('[' + TOKEN_OPEN + TOKEN_CLOSE + ']', 'g');

const LIST_ITEM_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

function fenceOpening(line) {
  const match = line.match(FENCE_RE);
  if (match && match[2].startsWith('`') && match[3].includes('`')) return null;
  return match;
}
const HR_RE = /^ {0,3}(-{3,}|\*{3,})\s*$/;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function slugify(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s-]/gu, '')
    .trim()
    .replace(/[\s-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Strip whitespace/control characters so "Ja vaScript:" style tricks cannot
// hide a scheme, then classify against the allowlist.
function classifyUrl(rawUrl) {
  // A placeholder would put the markup of an image or code span into the address.
  if (rawUrl.includes(TOKEN_OPEN)) return 'blocked';
  const compact = String(rawUrl)
    .split('')
    .filter((ch) => ch.charCodeAt(0) > 32)
    .join('')
    .toLowerCase();
  if (compact.startsWith('#')) return 'anchor';
  if (compact.startsWith('//')) return 'blocked';
  const scheme = compact.match(/^[a-z][a-z0-9+.-]*:/);
  if (!scheme) return 'relative';
  if (scheme[0] === 'http:' || scheme[0] === 'https:') return 'http';
  if (scheme[0] === 'mailto:') return 'mailto';
  return 'blocked';
}

function applyEmphasis(s) {
  return s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/(^|[^\w])_([^_]+)_(?!\w)/g, '$1<em>$2</em>');
}

// Record the next delimiter of each width once. An unmatched opener
// stays literal and does not force another scan of the remaining text.
function stashCodeSpans(text, stash) {
  if (!text.includes('`')) return text;
  const runs = Array.from(text.matchAll(/`+/g), match => ({ start: match.index, width: match[0].length }));
  const next = new Map();
  for (let i = runs.length - 1; i >= 0; i--) {
    runs[i].end = next.get(runs[i].width);
    next.set(runs[i].width, i);
  }
  const parts = [];
  let cursor = 0;
  for (let i = 0; i < runs.length; i++) {
    const { start, width, end } = runs[i];
    if (end === undefined) continue;
    let code = text.slice(start + width, runs[end].start).replace(/\n/g, ' ');
    if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
    parts.push(text.slice(cursor, start), stash('<code>' + code + '</code>'));
    cursor = runs[end].start + width;
    i = end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

// Labels and addresses may hold pairs of brackets, as Next.js paths do:
// [app/blog/[slug]](app/(site)/blog/[slug]/page.tsx)
// A title may hold any bracket, so TARGET looks for `address "title"` first.
// `(?=\S)` ends the leading spaces, so a long gap is not split in every way.
const LABEL = '\\[([^[\\]]*(?:\\[[^[\\]]*\\](?!\\()[^[\\]]*)*)\\]';
const ANGLE_ADDRESS = '&lt;(?:(?!&[lg]t;).)*&gt;';
const ADDRESS = '(?:' + ANGLE_ADDRESS + '|[^\\s()]*(?:\\([^\\s()]*\\)[^\\s()]*)*)';
const TITLE = '(?:&quot;(?:(?!&quot;)[^])*&quot;|&#39;(?:(?!&#39;)[^])*&#39;|\\([^()]*\\))';
const TARGET = '\\((\\s*(?=\\S)' + ADDRESS + '\\s+' + TITLE + '\\s*|' + ANGLE_ADDRESS + '\\s*|[^()]*(?:\\([^()]*\\)[^()]*)*)\\)';
const IMAGE_RE = new RegExp('!' + LABEL + TARGET, 'g');
const LINK_RE = new RegExp('(?!\\[\\])' + LABEL + TARGET, 'g');
const TITLE_RE = new RegExp('^' + TITLE + '$');

// The address in an escaped link target: `address`, `address "title"` or
// `<address with spaces>`. The title is not shown.
function linkAddress(target) {
  const text = target.trim();
  const bracketed = text.match(/^&lt;((?:(?!&[lg]t;).)*)&gt;(?=\s|$)/);
  if (bracketed) return bracketed[1];
  const end = text.search(/\s/);
  return end > 0 && TITLE_RE.test(text.slice(end).trimStart()) ? text.slice(0, end) : text;
}

function renderInline(rawText) {
  const tokens = [];
  const stash = (html) => {
    tokens.push(html);
    return TOKEN_OPEN + (tokens.length - 1) + TOKEN_CLOSE;
  };

  let s = escapeHtml(rawText);

  // Code spans first: contents stay escaped and opt out of all other rules.
  s = stashCodeSpans(s, stash);

  s = s.replace(IMAGE_RE, (_m, alt, target) => {
    const src = linkAddress(target);
    const kind = classifyUrl(src);
    if (kind !== 'http' && kind !== 'relative') return stash(applyEmphasis(alt));
    return stash('<img src="' + src + '" alt="' + alt + '">');
  });

  s = s.replace(LINK_RE, (_m, label, target) => {
    const url = linkAddress(target);
    const kind = classifyUrl(url);
    const text = applyEmphasis(label).replace(/ {2}\n/g, '<br>\n');
    if (kind === 'blocked') return text;
    const extra = kind === 'http' ? ' target="_blank" rel="noopener"' : '';
    return stash('<a href="' + url + '"' + extra + '>' + text + '</a>');
  });

  // Code, images and links are stashed so a break cannot alter their markup.
  s = applyEmphasis(s).replace(/ {2}\n/g, '<br>\n');

  // Stashed anchors may hold code-span tokens, so resolve until none remain.
  while (s.includes(TOKEN_OPEN)) {
    s = s.replace(TOKEN_RE, (_m, idx) => tokens[Number(idx)]);
  }
  return s;
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s
    .replace(/\\\|/g, TOKEN_OPEN)
    .split('|')
    .map((cell) => cell.split(TOKEN_OPEN).join('|').trim());
}

function isAlignmentRow(line) {
  if (!line || !line.includes('|')) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function cellAlign(spec) {
  const left = spec.startsWith(':');
  const right = spec.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return '';
}

// Join the lines of a paragraph. Two spaces at the end of a line force a break.
function joinLines(lines) {
  return lines.map((line, index) => {
    const hardBreak = index < lines.length - 1 && line.endsWith('  ');
    return line.trim() + (hardBreak ? '  ' : '');
  }).join('\n');
}

function openListItem(content) {
  const task = content[0].match(/^\[([ xX])\]\s+(.*)$/);
  if (task) {
    const checked = task[1].trim() ? ' checked' : '';
    return '<li class="task"><input type="checkbox" disabled' + checked + '> ' +
      renderInline(joinLines([task[2], ...content.slice(1)]));
  }
  return '<li>' + renderInline(joinLines(content));
}

function listTag(marker) {
  return /^\d/.test(marker) ? 'ol' : 'ul';
}

// Each open list owns one pending <li>. Defer closing it until its
// children have been emitted so nested content never needs re-substitution.
function buildListBlock(items) {
  const stack = [];
  const parts = [];
  const closeList = () => parts.push('</li>\n</' + stack.pop().tag + '>\n');
  for (const { indent, marker, content } of items) {
    const tag = listTag(marker);
    const delimiter = tag === 'ol' ? marker.at(-1) : '';
    while (stack.length && stack.at(-1).indent > indent) closeList();
    if (stack.at(-1)?.indent === indent && stack.at(-1).delimiter !== delimiter) closeList();
    if (stack.at(-1)?.indent === indent) {
      parts.push('</li>\n');
    } else {
      if (stack.length && !parts.at(-1).endsWith('\n')) parts.push('\n');
      // A blank line, code block or heading between steps starts another
      // list, so each <ol> has to say which number it begins at.
      const first = tag === 'ol' ? Number.parseInt(marker, 10) : 1;
      const start = first === 1 ? '' : ' start="' + first + '"';
      parts.push('<' + tag + start + '>\n');
      stack.push({ indent, tag, delimiter });
    }
    parts.push(openListItem(content));
  }
  while (stack.length) closeList();
  return parts.join('').trimEnd();
}

function startsBlock(line, nextLine) {
  return fenceOpening(line) !== null ||
    /^#{1,6}\s/.test(line) ||
    HR_RE.test(line) ||
    /^ {0,3}>/.test(line) ||
    LIST_ITEM_RE.test(line) ||
    startsTable(line, nextLine);
}

function startsTable(line, nextLine) {
  return line.includes('|') && isAlignmentRow(nextLine || '');
}

// A numbered line is only a list right after a paragraph when it starts at 1,
// so a wrapped "in\n2026. More" stays text.
function endsParagraph(line, nextLine) {
  const number = Number.parseInt(line.match(LIST_ITEM_RE)?.[2], 10);
  return number >= 0 && number !== 1 ? startsTable(line, nextLine) : startsBlock(line, nextLine);
}

// Read the run of list items that begins at `start`. A wrapped line has no
// marker of its own and goes on with the item above it.
function readListItems(lines, start) {
  const isItem = (line) => LIST_ITEM_RE.test(line);
  const isWrapped = (line, next) => line.trim() !== '' && !startsBlock(line, next);
  const isNested = (line) => line.search(/\S/) > lines[start].search(/\S/);
  const continues = (line, next) => (isItem(line) ? isNested(line) || !startsTable(line, next) : isWrapped(line, next));
  let end = start + 1;
  while (end < lines.length && continues(lines[end], lines[end + 1])) end += 1;

  const run = lines.slice(start, end);
  const markers = run.flatMap((line, index) => (isItem(line) ? [index] : []));
  const items = markers.map((at, n) => {
    const [, space, marker, text] = run[at].match(LIST_ITEM_RE);
    return { indent: space.length, marker, content: [text, ...run.slice(at + 1, markers[n + 1])] };
  });
  return { items, end };
}

function headingId(text, ids) {
  const base = slugify(text) || 'section';
  let suffix = ids.get(base) || 0;
  let id = base;
  while (ids.has(id)) id = base + '-' + (++suffix);
  ids.set(base, suffix);
  ids.set(id, 0);
  return id;
}

function renderMarkdown(text) {
  return renderBlocks(text, new Map());
}

function renderBlocks(text, ids) {
  if (!text) return '';
  const lines = String(text)
    .replace(STRIP_RE, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fence = fenceOpening(line);
    if (fence) {
      const [, indent, marker, info] = fence;
      const closesFence = candidate => {
        const end = candidate.match(/^ {0,3}(`+|~+)\s*$/);
        return end && end[1].startsWith(marker);
      };
      const lang = info.trim().split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9-]/g, '');
      const body = [];
      i += 1;
      while (i < lines.length && !closesFence(lines[i])) {
        body.push(lines[i].slice(Math.min(indent.length, lines[i].match(/^ */)[0].length)));
        i += 1;
      }
      i += 1; // skip closing fence (or run off EOF)
      if (lang === 'mermaid') {
        // Mermaid reads the element's textContent, and the browser decodes
        // character references there — so escaping keeps `-->`/`<` intact for
        // the renderer while preventing HTML injection or a </pre> breakout.
        out.push('<pre class="mermaid">' + escapeHtml(body.join('\n')) + '</pre>');
        continue;
      }
      const cls = lang ? ' class="language-' + lang + '"' : '';
      out.push('<pre><code' + cls + '>' + escapeHtml(body.join('\n')) + '</code></pre>');
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      out.push('<h' + level + ' id="' + headingId(heading[2], ids) + '">' +
        renderInline(heading[2]) + '</h' + level + '>');
      i += 1;
      continue;
    }

    // Horizontal rule (alignment rows never reach here: tables consume them)
    if (HR_RE.test(line)) {
      out.push('<hr>');
      i += 1;
      continue;
    }

    // Blockquote: strip one `>` level and recurse, which handles nesting
    if (/^ {0,3}>/.test(line)) {
      const inner = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
        inner.push(lines[i].replace(/^ {0,3}> ?/, ''));
        i += 1;
      }
      out.push('<blockquote>\n' + renderBlocks(inner.join('\n'), ids) + '\n</blockquote>');
      continue;
    }

    // Table: header row followed by an alignment row
    if (line.includes('|') && isAlignmentRow(lines[i + 1] || '')) {
      const aligns = splitTableRow(lines[i + 1]).map(cellAlign);
      const row = (tag, cells) => '<tr>' + cells.map((cell, idx) => {
        const style = aligns[idx] ? ' style="text-align:' + aligns[idx] + '"' : '';
        return '<' + tag + style + '>' + renderInline(cell) + '</' + tag + '>';
      }).join('') + '</tr>';
      const head = row('th', splitTableRow(line));
      const body = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && !startsBlock(lines[i], lines[i + 1])) {
        body.push(row('td', splitTableRow(lines[i])));
        i += 1;
      }
      out.push('<table>\n<thead>\n' + head + '\n</thead>\n<tbody>\n' +
        body.join('\n') + '\n</tbody>\n</table>');
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const { items, end } = readListItems(lines, i);
      i = end;
      // An outdent below the first item's indentation ends that list. Render
      // the remaining run as a sibling list so malformed indentation cannot
      // silently drop content or create an empty parent item.
      out.push(buildListBlock(items));
      continue;
    }

    // Paragraph: run of plain lines up to a blank line or block start
    const para = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !endsParagraph(lines[i], lines[i + 1])) {
      para.push(lines[i]);
      i += 1;
    }
    out.push('<p>' + renderInline(joinLines(para)) + '</p>');
  }

  return out.join('\n');
}

module.exports = { renderMarkdown, escapeHtml, slugify };
