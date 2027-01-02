'use strict';

function advanceElixirLiteral(content, i, frame) {
  const ch = content[i];
  if (ch === '\\') {
    return { frame, i: i + 2 };
  } else if (frame.interpolate && content.startsWith('#{', i)) {
    return { frame: { depth: 1, parent: frame }, i: i + 2 };
  } else if (content.startsWith(frame.close, i) &&
             (frame.close.length === 1 || /^[ \t]*$/.test(content.slice(content.lastIndexOf('\n', i) + 1, i)))) {
    return { frame: frame.parent, i: i + frame.close.length };
  }
  return { frame, i: i + 1 };
}

function scanElixirDeps(content) {
  // Track strings separately from interpolation expressions. A nested quote
  // inside #{...} cannot close the surrounding literal.
  const pairs = { '(': ')', '[': ']', '{': '}', '<': '>' };
  const literal = /(~[a-zA-Z][a-zA-Z0-9]*)?("""|'''|["'])|(~[a-zA-Z][a-zA-Z0-9]*)([/|([{<])/y;
  const character = /(?<![\p{ID_Continue}?])\?/uy;
  const tuple = /\{(?:\s|#[^\r\n]*[\r\n])*:(?:(\w+)|"(\w+)"|'(\w+)')(?:\s|#[^\r\n]*[\r\n])*,/y;
  const deps = [];
  let frame = null;
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    if (frame && frame.close) {
      ({ frame, i } = advanceElixirLiteral(content, i, frame));
      continue;
    }
    // A trailing question mark in an identifier is not a character literal.
    character.lastIndex = i;
    if (ch === '?' && character.test(content)) {
      i += content[i + 1] === '\\' ? 3 : 2;
      continue;
    }
    if (ch === '#') {
      while (i < content.length && !/[\r\n]/.test(content[i])) i++;
      continue;
    }
    literal.lastIndex = i;
    const match = literal.exec(content);
    if (match) {
      const opener = match[2] || match[4];
      const sigil = match[1] || match[3];
      frame = { parent: frame, close: pairs[opener] || opener, interpolate: !sigil || /^~[a-z]/.test(sigil) };
      i = literal.lastIndex;
      continue;
    }
    if (frame) {
      if (ch === '{' || ch === '}') {
        const depth = frame.depth + (ch === '{' ? 1 : -1);
        frame = depth ? { ...frame, depth } : frame.parent;
      }
    } else if (ch === '{') {
      tuple.lastIndex = i;
      const dep = tuple.exec(content);
      if (dep) deps.push(dep[1] || dep[2] || dep[3]);
    }
    i++;
  }
  return deps;
}

module.exports = { scanElixirDeps };
