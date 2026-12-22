/**
 * YAML helpers for workflow security validation.
 *
 * Uses js-yaml parser events so folded/literal scalars, quoted values,
 * multiline scalars, flow mappings, and quoted keys follow YAML semantics
 * while keeping source offsets for diagnostics.
 */

const yaml = require('js-yaml');

const { EVENT_ID } = yaml;

function parseWorkflowDocuments(source) {
  try {
    const events = yaml.parseEvents(source, {});
    const rawDocuments = parseDocuments(events, source);
    const anchors = rawDocuments.reduce(
      (map, document) => ({ ...map, ...collectAnchors(document) }),
      {},
    );
    const documents = rawDocuments.map(document => resolveAliases(document, anchors, new Set()));
    return { ok: true, documents, error: null };
  } catch (error) {
    return { ok: false, documents: [], error };
  }
}

function anchorName(event, source) {
  if (!event || event.anchorStart === undefined || event.anchorStart < 0) {
    return null;
  }
  return source.slice(event.anchorStart, event.anchorEnd);
}

function collectAnchors(node) {
  if (!node || node.kind === 'alias') return {};
  const own = node.anchor ? { [node.anchor]: node } : {};
  if (node.kind === 'mapping') {
    return node.entries.reduce((acc, entry) => ({
      ...acc,
      ...collectAnchors(entry.key),
      ...collectAnchors(entry.value),
    }), own);
  }
  if (node.kind === 'sequence') {
    return node.items.reduce(
      (acc, item) => ({ ...acc, ...collectAnchors(item) }),
      own,
    );
  }
  return own;
}

function resolveAliases(node, anchors, seen) {
  if (!node) return node;
  if (node.kind === 'alias') return resolveAliasTarget(node, anchors, seen);
  if (node.kind === 'scalar' || seen.has(node)) return node;
  const nextSeen = new Set(seen);
  nextSeen.add(node);
  if (node.kind === 'mapping') {
    return {
      ...node,
      entries: node.entries.map(entry => ({
        key: resolveAliases(entry.key, anchors, nextSeen),
        value: resolveAliases(entry.value, anchors, nextSeen),
      })),
    };
  }
  if (node.kind === 'sequence') {
    return {
      ...node,
      items: node.items.map(item => resolveAliases(item, anchors, nextSeen)),
    };
  }
  return node;
}

function resolveAliasTarget(node, anchors, seen) {
  const target = anchors[node.anchor];
  if (!target || seen.has(target)) return node;
  return resolveAliases(target, anchors, seen);
}

function parseDocuments(events, source) {
  let documents = [];
  let index = 0;
  while (index < events.length) {
    if (events[index].type === EVENT_ID.DOCUMENT) {
      const parsed = parseDocument(events, index + 1, source);
      if (parsed.node) {
        documents = [...documents, parsed.node];
      }
      index = parsed.next;
      continue;
    }
    index += 1;
  }
  return documents;
}

function parseDocument(events, index, source) {
  const event = events[index];
  if (!event || event.type === EVENT_ID.POP) {
    return { node: null, next: index + 1 };
  }
  return parseNode(events, index, source);
}

function parseNode(events, index, source) {
  const event = events[index];
  if (!event) {
    return { node: null, next: index };
  }
  if (event.type === EVENT_ID.MAPPING) {
    return parseMappingNode(events, index, source);
  }
  if (event.type === EVENT_ID.SEQUENCE) {
    return parseSequenceNode(events, index, source);
  }
  if (event.type === EVENT_ID.SCALAR) {
    return parseScalarNode(event, index, source);
  }
  if (event.type === EVENT_ID.ALIAS) {
    return parseAliasNode(event, source, index);
  }
  return { node: null, next: index + 1 };
}

function parseScalarNode(event, index, source) {
  const anchor = anchorName(event, source);
  const node = {
    kind: 'scalar',
    style: event.style,
    start: event.valueStart,
    end: event.valueEnd,
    value: yaml.getScalarValue(source, event),
    ...(anchor ? { anchor } : {}),
  };
  return { node, next: index + 1 };
}

function parseAliasNode(event, source, index) {
  const anchor = source.slice(event.anchorStart, event.anchorEnd);
  return {
    node: { kind: 'alias', anchor, start: event.anchorStart, end: event.anchorEnd },
    next: index + 1,
  };
}

function parseMappingNode(events, index, source) {
  const event = events[index];
  let entries = [];
  let cursor = index + 1;
  while (cursor < events.length && events[cursor].type !== EVENT_ID.POP) {
    const key = parseNode(events, cursor, source);
    const value = parseNode(events, key.next, source);
    entries = [...entries, { key: key.node, value: value.node }];
    cursor = value.next;
  }
  const end = entries.length > 0 ? entries[entries.length - 1].value.end : event.start;
  const anchor = anchorName(event, source);
  return {
    node: {
      kind: 'mapping',
      style: event.style,
      start: event.start,
      end,
      entries,
      ...(anchor ? { anchor } : {}),
    },
    next: cursor + 1,
  };
}

function parseSequenceNode(events, index, source) {
  const event = events[index];
  let items = [];
  let cursor = index + 1;
  while (cursor < events.length && events[cursor].type !== EVENT_ID.POP) {
    const item = parseNode(events, cursor, source);
    if (item.node) {
      items = [...items, item.node];
    }
    cursor = item.next;
  }
  const end = items.length > 0 ? items[items.length - 1].end : event.start;
  const anchor = anchorName(event, source);
  return {
    node: {
      kind: 'sequence',
      style: event.style,
      start: event.start,
      end,
      items,
      ...(anchor ? { anchor } : {}),
    },
    next: cursor + 1,
  };
}

function getMappingValue(node, keyName) {
  if (!node || node.kind !== 'mapping') {
    return null;
  }
  const found = node.entries.find(
    entry => entry.key && entry.key.kind === 'scalar' && entry.key.value === keyName,
  );
  return found ? found.value : null;
}

function scalarText(node) {
  if (!node || node.kind !== 'scalar' || typeof node.value !== 'string') {
    return null;
  }
  return node.value;
}

function childNodes(node) {
  if (!node) {
    return [];
  }
  if (node.kind === 'mapping') {
    return node.entries.flatMap(entry => [entry.key, entry.value].filter(Boolean));
  }
  if (node.kind === 'sequence') {
    return node.items.filter(Boolean);
  }
  return [];
}

function flattenNodes(nodes, visited = new Set()) {
  return nodes.filter(Boolean).flatMap(node => {
    if (visited.has(node)) return [];
    const nextVisited = new Set(visited);
    nextVisited.add(node);
    return [node, ...flattenNodes(childNodes(node), nextVisited)];
  });
}

function runEntries(mappingNode) {
  return mappingNode.entries
    .filter(
      entry => entry.key
        && entry.key.kind === 'scalar'
        && entry.key.value === 'run'
        && entry.value
        && entry.value.kind === 'scalar',
    )
    .map(entry => ({ kind: 'run', node: entry.value, text: String(entry.value.value) }));
}

function githubScriptEntries(mappingNode) {
  const uses = scalarText(getMappingValue(mappingNode, 'uses'));
  if (!uses || !/^actions\/github-script(?:@|$)/.test(uses)) {
    return [];
  }
  const withNode = getMappingValue(mappingNode, 'with');
  const scriptNode = withNode && withNode.kind === 'mapping'
    ? getMappingValue(withNode, 'script')
    : null;
  const text = scalarText(scriptNode);
  if (text === null) {
    return [];
  }
  return [{ kind: 'github-script', node: scriptNode, text }];
}

function collectExecutableScripts(documents) {
  const nodes = flattenNodes(documents).filter(node => node.kind === 'mapping');
  const runScripts = nodes.flatMap(runEntries);
  const actionScripts = nodes.flatMap(githubScriptEntries);
  return [...runScripts, ...actionScripts];
}

function findCheckoutSteps(documents) {
  return flattenNodes(documents)
    .filter(node => node.kind === 'mapping')
    .map(node => ({ node, uses: scalarText(getMappingValue(node, 'uses')) }))
    .filter(step => step.uses && /^actions\/checkout@/.test(step.uses));
}

function checkoutDisablesPersistCredentials(stepNode) {
  const withNode = getMappingValue(stepNode, 'with');
  if (!withNode || withNode.kind !== 'mapping') {
    return false;
  }
  const persistNode = getMappingValue(withNode, 'persist-credentials');
  const value = scalarText(persistNode);
  return value !== null && value.trim().toLowerCase() === 'false';
}

function getCheckoutRefNode(stepNode) {
  const withNode = getMappingValue(stepNode, 'with');
  if (!withNode || withNode.kind !== 'mapping') {
    return null;
  }
  return getMappingValue(withNode, 'ref');
}

function collectChildScalars(node) {
  if (!node) {
    return [];
  }
  if (node.kind === 'scalar') {
    return [node];
  }
  if (node.kind === 'mapping') {
    return node.entries.flatMap(entry => collectChildScalars(entry.value));
  }
  if (node.kind === 'sequence') {
    return node.items.flatMap(collectChildScalars);
  }
  return [];
}

function stripYamlCommentLine(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    const prev = i === 0 ? '\n' : line[i - 1];
    if ((ch === '"' || ch === "'") && /[\s:=,;[{(|&>]/.test(prev)) {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(prev))) {
      return line.slice(0, i) + ' '.repeat(line.length - i);
    }
  }
  return line;
}

function stripYamlComments(source) {
  return source.split(/\r?\n/).map(stripYamlCommentLine).join('\n');
}

function lineNumberAt(source, offset) {
  return source.slice(0, offset).split(/\r?\n/).length;
}

function countOccurrences(text, needle) {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function findNthOccurrence(text, needle, occurrence) {
  let count = 0;
  let from = 0;
  let index = -1;
  while ((index = text.indexOf(needle, from)) !== -1) {
    count += 1;
    if (count === occurrence) {
      return index;
    }
    from = index + needle.length;
  }
  return text.indexOf(needle);
}

function firstTokenAt(text, index) {
  const match = text.slice(index).match(/^\s*(\S+)/);
  return match ? match[1] : null;
}

function lineForDecodedOffset(source, scalarNode, rootText, rootIndex, snippetOverride) {
  const snippet = snippetOverride || firstTokenAt(rootText, rootIndex);
  if (!snippet) {
    return lineNumberAt(source, scalarNode.start);
  }
  const occurrence = countOccurrences(rootText.slice(0, rootIndex), snippet) + 1;
  const rawSlice = source.slice(scalarNode.start, scalarNode.end);
  const relative = findNthOccurrence(rawSlice, snippet, occurrence);
  if (relative === -1) {
    return lineNumberAt(source, scalarNode.start);
  }
  return lineNumberAt(source, scalarNode.start + relative);
}

function extractCheckoutSteps(source) {
  const parsed = parseWorkflowDocuments(source);
  if (!parsed.ok) {
    return [];
  }
  return findCheckoutSteps(parsed.documents).map(step => ({
    startLine: lineNumberAt(source, step.node.start),
    text: source.slice(step.node.start, step.node.end),
  }));
}

module.exports = {
  checkoutDisablesPersistCredentials,
  collectChildScalars,
  collectExecutableScripts,
  countOccurrences,
  extractCheckoutSteps,
  findCheckoutSteps,
  firstTokenAt,
  flattenNodes,
  getCheckoutRefNode,
  getMappingValue,
  lineForDecodedOffset,
  lineNumberAt,
  parseWorkflowDocuments,
  scalarText,
  stripYamlComments,
  stripYamlCommentLine,
};
