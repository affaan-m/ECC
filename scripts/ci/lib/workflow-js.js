/**
 * Static JavaScript scanner for executable action script inputs
 * (actions/github-script). Tracks simple string constants, child_process
 * imports/requires, and extracts command arguments passed to verified
 * child_process exec/spawn calls, including computed member calls.
 */

const JS_ESCAPES = {
  n: '\n',
  t: '\t',
  r: '\r',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '`': '`',
  0: '\0',
};
const JS_EXEC_FUNCTIONS = new Set([
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'spawn',
  'spawnSync',
]);

function extractJavaScriptCommandStrings(script) {
  let commands = [];
  let bindings = {};
  let index = 0;
  while (index < script.length) {
    const ch = script[index];
    if (ch === '/' && script[index + 1] === '/') {
      index = skipJavaScriptLineComment(script, index);
      continue;
    }
    if (ch === '/' && script[index + 1] === '*') {
      index = skipJavaScriptBlockComment(script, index);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      index = readJavaScriptStringLiteral(script, index, ch).nextIndex;
      continue;
    }
    if (ch === '.') {
      index = skipPropertyAccess(script, index);
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const identifier = readJavaScriptIdentifier(script, index);
      const handled = handleJavaScriptIdentifier(script, identifier, bindings, commands);
      if (handled) {
        commands = handled.commands;
        bindings = handled.bindings;
        index = handled.nextIndex;
        continue;
      }
      index = identifier.nextIndex;
      continue;
    }
    index += 1;
  }
  return commands;
}

function skipPropertyAccess(script, index) {
  if (script[index + 1] === '.') return index + 1;
  const cursor = skipJavaScriptTrivia(script, index + 1);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return index + 1;
  return readJavaScriptIdentifier(script, cursor).nextIndex;
}

function handleJavaScriptIdentifier(script, identifier, bindings, commands) {
  if (identifier.value === 'const' || identifier.value === 'let' || identifier.value === 'var') {
    const declaration = readVariableDeclaration(script, identifier.nextIndex, bindings);
    if (declaration) {
      return { commands, bindings: declaration.bindings, nextIndex: declaration.nextIndex };
    }
  }
  if (identifier.value === 'import') {
    const imported = readImportDeclaration(script, identifier.nextIndex, bindings);
    if (imported) {
      return { commands, bindings: imported.bindings, nextIndex: imported.nextIndex };
    }
  }
  const call = readProcessCall(script, identifier, bindings);
  if (call) {
    return { commands: [...commands, call.command], bindings, nextIndex: call.nextIndex };
  }
  const assignment = handleAssignment(script, identifier, bindings);
  if (assignment) {
    return { commands, bindings: assignment.bindings, nextIndex: assignment.nextIndex };
  }
  return null;
}

function readProcessCall(script, identifier, bindings) {
  if (identifier.value === 'require') {
    const reference = readChildProcessReference(script, identifier.start, bindings);
    if (!reference || reference.binding.kind !== 'childProcessFunction') return null;
    const argument = readExecCallArgument(script, reference.nextIndex, bindings);
    return argument ? { command: argument, nextIndex: argument.nextIndex } : null;
  }
  const binding = bindings[identifier.value];
  if (!binding) return null;
  if (binding.kind === 'childProcessFunction') {
    const argument = readExecCallArgument(script, identifier.nextIndex, bindings);
    return argument ? { command: argument, nextIndex: argument.nextIndex } : null;
  }
  if (binding.kind !== 'childProcessModule') return null;
  const member = readStaticMemberAccess(script, identifier.nextIndex);
  if (!member || !JS_EXEC_FUNCTIONS.has(member.name)) return null;
  const argument = readExecCallArgument(script, member.nextIndex, bindings);
  return argument ? { command: argument, nextIndex: argument.nextIndex } : null;
}

function readChildProcessModuleRequire(script, index) {
  const cursor = skipJavaScriptTrivia(script, index);
  if (!script.startsWith('require', cursor)) return null;
  if (/[A-Za-z0-9_$]/.test(script[cursor + 7] || '')) return null;
  let next = skipJavaScriptTrivia(script, cursor + 7);
  if (script[next] !== '(') return null;
  next = skipJavaScriptTrivia(script, next + 1);
  const quote = script[next];
  if (quote !== "'" && quote !== '"') return null;
  const literal = readJavaScriptStringLiteral(script, next, quote);
  if (literal.value !== 'child_process' && literal.value !== 'node:child_process') return null;
  next = skipJavaScriptTrivia(script, literal.nextIndex);
  if (script[next] !== ')') return null;
  return { nextIndex: next + 1 };
}

function readChildProcessReference(script, index, bindings) {
  const moduleRequire = readChildProcessModuleRequire(script, index);
  if (moduleRequire) {
    return readReferenceMember(script, { kind: 'childProcessModule' }, moduleRequire.nextIndex);
  }
  const cursor = skipJavaScriptTrivia(script, index);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
  const identifier = readJavaScriptIdentifier(script, cursor);
  const binding = bindings[identifier.value];
  if (!binding || binding.kind === 'string') return null;
  return readReferenceMember(script, binding, identifier.nextIndex);
}

function readReferenceMember(script, binding, index) {
  const member = readStaticMemberAccess(script, index);
  if (member) {
    if (binding.kind === 'childProcessModule' && JS_EXEC_FUNCTIONS.has(member.name)) {
      return {
        binding: { kind: 'childProcessFunction', name: member.name },
        nextIndex: member.nextIndex,
      };
    }
    return null;
  }
  return { binding, nextIndex: index };
}

function readStaticMemberAccess(script, index) {
  let cursor = skipJavaScriptTrivia(script, index);
  if (script[cursor] === '?' && script[cursor + 1] === '.') {
    cursor = skipJavaScriptTrivia(script, cursor + 2);
    if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
    const property = readJavaScriptIdentifier(script, cursor);
    return { name: property.value, nextIndex: property.nextIndex };
  }
  if (script[cursor] === '.' && script[cursor + 1] !== '.') {
    const propertyStart = skipJavaScriptTrivia(script, cursor + 1);
    if (!/[A-Za-z_$]/.test(script[propertyStart] || '')) return null;
    const property = readJavaScriptIdentifier(script, propertyStart);
    return { name: property.value, nextIndex: property.nextIndex };
  }
  if (script[cursor] === '[') {
    cursor = skipJavaScriptTrivia(script, cursor + 1);
    const quote = script[cursor];
    if (quote !== "'" && quote !== '"') return null;
    const literal = readJavaScriptStringLiteral(script, cursor, quote);
    cursor = skipJavaScriptTrivia(script, literal.nextIndex);
    if (script[cursor] !== ']') return null;
    return { name: literal.value, nextIndex: cursor + 1 };
  }
  return null;
}

function handleAssignment(script, identifier, bindings) {
  const afterName = skipJavaScriptTrivia(script, identifier.nextIndex);
  const ch = script[afterName];
  const next = script[afterName + 1];
  if (ch === '=' && next !== '=' && next !== '>') {
    return applyAssignment(script, identifier, bindings, afterName + 1);
  }
  if (ch === '+' && next === '=') {
    return applyCompoundAppend(script, identifier, bindings, afterName + 2);
  }
  if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
    return {
      bindings: withoutBinding(bindings, identifier.value),
      nextIndex: afterName + 2,
    };
  }
  if (isCompoundAssignmentAt(script, afterName)) {
    return {
      bindings: withoutBinding(bindings, identifier.value),
      nextIndex: identifier.nextIndex,
    };
  }
  return null;
}

function applyCompoundAppend(script, identifier, bindings, rhsIndex) {
  const binding = bindings[identifier.value];
  const valueStart = skipJavaScriptTrivia(script, rhsIndex);
  const expression = parseStringExpression(script, valueStart, bindings);
  if (binding
    && binding.kind === 'string'
    && expression.resolved
    && isStatementExpressionBoundary(script, expression.nextIndex)) {
    return {
      bindings: setBinding(bindings, identifier.value, {
        kind: 'string',
        value: binding.value + expression.value,
      }),
      nextIndex: expression.nextIndex,
    };
  }
  return {
    bindings: withoutBinding(bindings, identifier.value),
    nextIndex: valueStart,
  };
}

function isCompoundAssignmentAt(script, index) {
  return /^(?:\*\*=|>>>=|>>=|<<=|&&=|\|\|=|\?\?=|[+\-*/%&|^]=)/.test(script.slice(index));
}

function applyAssignment(script, identifier, bindings, rhsIndex) {
  const valueStart = skipJavaScriptTrivia(script, rhsIndex);
  const reference = readChildProcessReference(script, valueStart, bindings);
  if (reference && isStatementExpressionBoundary(script, reference.nextIndex)) {
    return {
      bindings: setBinding(bindings, identifier.value, reference.binding),
      nextIndex: reference.nextIndex,
    };
  }
  const expression = parseStringExpression(script, valueStart, bindings);
  if (expression.resolved && isStatementExpressionBoundary(script, expression.nextIndex)) {
    return {
      bindings: setBinding(bindings, identifier.value, {
        kind: 'string',
        value: expression.value,
      }),
      nextIndex: expression.nextIndex,
    };
  }
  return {
    bindings: withoutBinding(bindings, identifier.value),
    nextIndex: valueStart,
  };
}

function readVariableDeclaration(script, index, bindings) {
  const pattern = readBindingPattern(script, index);
  if (!pattern) return null;
  const cursor = skipJavaScriptTrivia(script, pattern.nextIndex);
  if (script[cursor] !== '=' || script[cursor + 1] === '=' || script[cursor + 1] === '>') {
    return handleDeclarationWithoutInitializer(pattern, bindings);
  }
  const initializerStart = skipJavaScriptTrivia(script, cursor + 1);
  if (pattern.type === 'object') {
    return bindDestructuredDeclaration(script, pattern, initializerStart, bindings);
  }
  const bound = tryBindDeclaration(script, pattern, initializerStart, bindings);
  if (bound) {
    return {
      bindings: setBinding(bindings, pattern.name, bound.binding),
      nextIndex: bound.nextIndex,
    };
  }
  return {
    bindings: withoutBinding(bindings, pattern.name),
    nextIndex: initializerStart,
  };
}

function handleDeclarationWithoutInitializer(pattern, bindings) {
  if (pattern.type === 'identifier') {
    return { bindings: withoutBinding(bindings, pattern.name), nextIndex: pattern.nextIndex };
  }
  const cleaned = pattern.entries.reduce(
    (acc, entry) => withoutBinding(acc, entry.local),
    bindings,
  );
  return { bindings: cleaned, nextIndex: pattern.nextIndex };
}

function tryBindDeclaration(script, pattern, start, bindings) {
  const reference = readChildProcessReference(script, start, bindings);
  if (reference && isStatementExpressionBoundary(script, reference.nextIndex)) {
    return { binding: reference.binding, nextIndex: reference.nextIndex };
  }
  if (pattern.type !== 'identifier') return null;
  const expression = parseStringExpression(script, start, bindings);
  if (expression.resolved && isStatementExpressionBoundary(script, expression.nextIndex)) {
    return {
      binding: { kind: 'string', value: expression.value },
      nextIndex: expression.nextIndex,
    };
  }
  return null;
}

function bindDestructuredDeclaration(script, pattern, initializerStart, bindings) {
  const reference = readChildProcessReference(script, initializerStart, bindings);
  const isModule = reference
    && reference.binding.kind === 'childProcessModule'
    && isStatementExpressionBoundary(script, reference.nextIndex);
  if (isModule) {
    const nextBindings = pattern.entries.reduce((acc, entry) => (
      JS_EXEC_FUNCTIONS.has(entry.property)
        ? setBinding(acc, entry.local, { kind: 'childProcessFunction', name: entry.property })
        : acc
    ), bindings);
    return { bindings: nextBindings, nextIndex: reference.nextIndex };
  }
  const cleaned = pattern.entries.reduce(
    (acc, entry) => withoutBinding(acc, entry.local),
    bindings,
  );
  return { bindings: cleaned, nextIndex: initializerStart };
}

function readBindingPattern(script, index) {
  const cursor = skipJavaScriptTrivia(script, index);
  if (/[A-Za-z_$]/.test(script[cursor] || '')) {
    const identifier = readJavaScriptIdentifier(script, cursor);
    return { type: 'identifier', name: identifier.value, nextIndex: identifier.nextIndex };
  }
  if (script[cursor] === '{') {
    return readObjectBindingPattern(script, cursor + 1);
  }
  return null;
}

function readObjectBindingPattern(script, index) {
  let entries = [];
  let cursor = index;
  while (cursor < script.length) {
    cursor = skipJavaScriptTrivia(script, cursor);
    if (script[cursor] === '}') return { type: 'object', entries, nextIndex: cursor + 1 };
    if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
    const property = readJavaScriptIdentifier(script, cursor);
    cursor = skipJavaScriptTrivia(script, property.nextIndex);
    let local = property.value;
    if (script[cursor] === ':') {
      cursor = skipJavaScriptTrivia(script, cursor + 1);
      if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
      const alias = readJavaScriptIdentifier(script, cursor);
      local = alias.value;
      cursor = alias.nextIndex;
    }
    entries = [...entries, { property: property.value, local }];
    cursor = skipJavaScriptTrivia(script, cursor);
    if (script[cursor] === ',') {
      cursor += 1;
      continue;
    }
    if (script[cursor] === '}') return { type: 'object', entries, nextIndex: cursor + 1 };
    return null;
  }
  return null;
}

function readImportDeclaration(script, index, bindings) {
  const cursor = skipJavaScriptTrivia(script, index);
  if (script[cursor] === '{') {
    return readNamedImportDeclaration(script, cursor, bindings);
  }
  if (script[cursor] === '*') {
    return readNamespaceImportDeclaration(script, cursor, bindings);
  }
  if (/[A-Za-z_$]/.test(script[cursor] || '')) {
    const name = readJavaScriptIdentifier(script, cursor);
    const source = readImportSource(script, name.nextIndex);
    if (!source) return null;
    return {
      bindings: source.isChildProcess
        ? setBinding(bindings, name.value, { kind: 'childProcessModule' })
        : bindings,
      nextIndex: source.nextIndex,
    };
  }
  return null;
}

function readNamespaceImportDeclaration(script, index, bindings) {
  let cursor = skipJavaScriptTrivia(script, index + 1);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
  const asKeyword = readJavaScriptIdentifier(script, cursor);
  if (asKeyword.value !== 'as') return null;
  cursor = skipJavaScriptTrivia(script, asKeyword.nextIndex);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
  const name = readJavaScriptIdentifier(script, cursor);
  const source = readImportSource(script, name.nextIndex);
  if (!source) return null;
  return {
    bindings: source.isChildProcess
      ? setBinding(bindings, name.value, { kind: 'childProcessModule' })
      : bindings,
    nextIndex: source.nextIndex,
  };
}

function readNamedImportDeclaration(script, index, bindings) {
  const parsed = readNamedImportEntries(script, index + 1);
  if (!parsed) return null;
  const source = readImportSource(script, parsed.nextIndex);
  if (!source) return null;
  const nextBindings = source.isChildProcess
    ? parsed.entries.reduce((acc, entry) => (
      JS_EXEC_FUNCTIONS.has(entry.property)
        ? setBinding(acc, entry.local, { kind: 'childProcessFunction', name: entry.property })
        : acc
    ), bindings)
    : bindings;
  return { bindings: nextBindings, nextIndex: source.nextIndex };
}

function readNamedImportEntries(script, index) {
  let entries = [];
  let cursor = skipJavaScriptTrivia(script, index);
  while (cursor < script.length) {
    if (script[cursor] === '}') return { entries, nextIndex: cursor + 1 };
    if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
    const property = readJavaScriptIdentifier(script, cursor);
    cursor = skipJavaScriptTrivia(script, property.nextIndex);
    let local = property;
    if (script.slice(cursor, cursor + 2) === 'as'
      && !/[A-Za-z0-9_$]/.test(script[cursor + 2] || '')) {
      cursor = skipJavaScriptTrivia(script, cursor + 2);
      if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
      local = readJavaScriptIdentifier(script, cursor);
      cursor = local.nextIndex;
    }
    entries = [...entries, { property: property.value, local: local.value }];
    cursor = skipJavaScriptTrivia(script, cursor);
    if (script[cursor] === ',') {
      cursor = skipJavaScriptTrivia(script, cursor + 1);
      continue;
    }
    if (script[cursor] !== '}') return null;
  }
  return null;
}

function readImportSource(script, index) {
  let cursor = skipJavaScriptTrivia(script, index);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
  const fromKeyword = readJavaScriptIdentifier(script, cursor);
  if (fromKeyword.value !== 'from') return null;
  cursor = skipJavaScriptTrivia(script, fromKeyword.nextIndex);
  const quote = script[cursor];
  if (quote !== "'" && quote !== '"') return null;
  const literal = readJavaScriptStringLiteral(script, cursor, quote);
  return {
    isChildProcess: literal.value === 'child_process' || literal.value === 'node:child_process',
    nextIndex: literal.nextIndex,
  };
}

function parseStringExpression(script, index, bindings) {
  const first = parseExpressionOperand(script, index, bindings);
  let value = first.value;
  let resolved = first.resolved;
  let cursor = first.nextIndex;
  while (true) {
    const plus = skipJavaScriptTrivia(script, cursor);
    if (script[plus] !== '+') break;
    const operand = parseExpressionOperand(script, plus + 1, bindings);
    value += operand.value;
    resolved = resolved && operand.resolved;
    cursor = operand.nextIndex;
  }
  return { value, resolved, nextIndex: cursor };
}

function parseExpressionOperand(script, index, bindings) {
  const cursor = skipJavaScriptTrivia(script, index);
  const quote = script[cursor];
  if (quote === '"' || quote === "'") {
    const literal = readJavaScriptStringLiteral(script, cursor, quote);
    return { value: literal.value, resolved: true, nextIndex: literal.nextIndex };
  }
  if (quote === '`') {
    return parseTemplateLiteral(script, cursor, bindings);
  }
  if (/[A-Za-z_$]/.test(quote || '')) {
    const identifier = readJavaScriptIdentifier(script, cursor);
    const binding = bindings[identifier.value];
    const saved = binding && binding.kind === 'string' ? binding.value : undefined;
    return {
      value: typeof saved === 'string' ? saved : '',
      resolved: typeof saved === 'string',
      nextIndex: identifier.nextIndex,
    };
  }
  return { value: '', resolved: false, nextIndex: cursor + 1 };
}

function parseTemplateLiteral(script, index, bindings) {
  let value = '';
  let resolved = true;
  let cursor = index + 1;
  while (cursor < script.length) {
    const ch = script[cursor];
    if (ch === '\\' && cursor + 1 < script.length) {
      const escaped = script[cursor + 1];
      value += JS_ESCAPES[escaped] !== undefined ? JS_ESCAPES[escaped] : escaped;
      cursor += 2;
      continue;
    }
    if (ch === '`') return { value, resolved, nextIndex: cursor + 1 };
    if (ch === '$' && script[cursor + 1] === '{') {
      const end = findTemplateExpressionEnd(script, cursor + 2);
      const innerSource = script.slice(cursor + 2, end);
      const inner = parseStringExpression(innerSource, 0, bindings);
      const complete = skipJavaScriptTrivia(innerSource, inner.nextIndex) >= innerSource.length;
      value += inner.resolved && complete ? inner.value : '';
      resolved = resolved && inner.resolved && complete;
      cursor = end + 1;
      continue;
    }
    value += ch;
    cursor += 1;
  }
  return { value, resolved: false, nextIndex: script.length };
}

function findTemplateExpressionEnd(script, startIndex) {
  let depth = 1;
  let cursor = startIndex;
  while (cursor < script.length) {
    const ch = script[cursor];
    if (ch === "'" || ch === '"' || ch === '`') {
      cursor = readJavaScriptStringLiteral(script, cursor, ch).nextIndex;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return cursor;
    }
    cursor += 1;
  }
  return script.length;
}

function readExecCallArgument(script, index, bindings) {
  const cursor = skipJavaScriptTrivia(script, index);
  if (script[cursor] !== '(') return null;
  const argumentStart = skipJavaScriptTrivia(script, cursor + 1);
  if (argumentStart >= script.length || script[argumentStart] === ')') return null;
  const expression = parseStringExpression(script, argumentStart, bindings);
  if (expression.resolved && isCallArgumentBoundary(script, expression.nextIndex)) {
    return { text: expression.value, start: argumentStart, nextIndex: expression.nextIndex };
  }
  return { unresolved: true, start: argumentStart, nextIndex: expression.nextIndex };
}

function isCallArgumentBoundary(script, index) {
  const next = skipJavaScriptTrivia(script, index);
  return script[next] === ',' || script[next] === ')';
}

function isStatementExpressionBoundary(script, index) {
  const next = skipJavaScriptTrivia(script, index);
  const ch = script[next];
  if (ch === undefined || ch === ';' || ch === ',' || ch === ')' || ch === '}' || ch === ']') {
    return true;
  }
  const gap = script.slice(index, next);
  if (gap.includes('\n') && !/[.([?+\-*/%&|^<>=]/.test(ch)) return true;
  return false;
}

function setBinding(bindings, name, binding) {
  return { ...bindings, [name]: binding };
}

function withoutBinding(bindings, name) {
  return Object.fromEntries(
    Object.entries(bindings).filter(([key]) => key !== name),
  );
}

function readJavaScriptIdentifier(script, index) {
  let end = index + 1;
  while (end < script.length && /[A-Za-z0-9_$]/.test(script[end])) {
    end += 1;
  }
  return { value: script.slice(index, end), start: index, nextIndex: end };
}

function skipJavaScriptTrivia(script, index) {
  let cursor = index;
  while (cursor < script.length) {
    const ch = script[cursor];
    if (/\s/.test(ch)) {
      cursor += 1;
      continue;
    }
    if (ch === '/' && script[cursor + 1] === '/') {
      cursor = skipJavaScriptLineComment(script, cursor);
      continue;
    }
    if (ch === '/' && script[cursor + 1] === '*') {
      cursor = skipJavaScriptBlockComment(script, cursor);
      continue;
    }
    break;
  }
  return cursor;
}

function skipJavaScriptLineComment(script, index) {
  const lineEnd = script.indexOf('\n', index);
  return lineEnd === -1 ? script.length : lineEnd + 1;
}

function skipJavaScriptBlockComment(script, index) {
  const end = script.indexOf('*/', index + 2);
  return end === -1 ? script.length : end + 2;
}

function readJavaScriptStringLiteral(script, index, quote) {
  let value = '';
  let cursor = index + 1;
  while (cursor < script.length) {
    const ch = script[cursor];
    if (ch === '\\' && cursor + 1 < script.length) {
      const escaped = script[cursor + 1];
      value += JS_ESCAPES[escaped] !== undefined ? JS_ESCAPES[escaped] : escaped;
      cursor += 2;
      continue;
    }
    if (ch === quote) {
      return { value, start: index + 1, nextIndex: cursor + 1 };
    }
    value += ch;
    cursor += 1;
  }
  return { value, start: index + 1, nextIndex: script.length };
}

module.exports = {
  extractJavaScriptCommandStrings,
};
