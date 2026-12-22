/**
 * Static JavaScript scanner for executable action script inputs
 * (actions/github-script). Tracks simple string constants, child_process
 * imports/requires, and extracts command arguments passed to verified
 * child_process exec/spawn calls, including computed member calls.
 */

const { findConditionalEnd, findStatementEnd } = require('./workflow-js-flow');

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
const UNKNOWN_BINDING = { kind: 'unknown' };

function extractJavaScriptCommandStrings(script) {
  let state = { index: 0, commands: [], scopes: [{}], conditionalStack: [] };
  while (state.index < script.length) {
    state = advanceJavaScriptState(script, state);
  }
  return state.commands;
}

function advanceJavaScriptState(script, state) {
  const index = state.index;
  const conditionalStack = state.conditionalStack.filter(end => index < end);
  const conditional = conditionalStack.length > 0;
  const ch = script[index];
  if (ch === '/' && script[index + 1] === '/') {
    return { ...state, index: skipJavaScriptLineComment(script, index), conditionalStack };
  }
  if (ch === '/' && script[index + 1] === '*') {
    return { ...state, index: skipJavaScriptBlockComment(script, index), conditionalStack };
  }
  if (ch === "'" || ch === '"' || ch === '`') {
    const nextIndex = readJavaScriptStringLiteral(script, index, ch).nextIndex;
    return { ...state, index: nextIndex, conditionalStack };
  }
  if (ch === '{') {
    return { ...state, index: index + 1, scopes: [...state.scopes, {}], conditionalStack };
  }
  if (ch === '}') {
    const scopes = state.scopes.length > 1 ? state.scopes.slice(0, -1) : state.scopes;
    return { ...state, index: index + 1, scopes, conditionalStack };
  }
  if (ch === '.') {
    return { ...state, index: skipPropertyAccess(script, index), conditionalStack };
  }
  const operatorEnd = readOperatorConditionalEnd(script, index);
  if (operatorEnd !== null) {
    return {
      ...state,
      index: operatorEnd.nextIndex,
      conditionalStack: [...conditionalStack, operatorEnd.end],
    };
  }
  if (/[A-Za-z_$]/.test(ch)) {
    return advanceIdentifierState(script, state, conditionalStack, conditional);
  }
  return { ...state, index: index + 1, conditionalStack };
}

function readOperatorConditionalEnd(script, index) {
  const ch = script[index];
  const next = script[index + 1];
  const prev = script[index - 1];
  if (ch === '?' && next !== '.' && next !== '?' && prev !== '?' && prev !== '=') {
    return { end: findStatementEnd(script, index + 1), nextIndex: index + 1 };
  }
  if ((ch === '&' || ch === '|') && next === ch) {
    return { end: findStatementEnd(script, index + 2), nextIndex: index + 2 };
  }
  if (ch === '?' && next === '?') {
    return { end: findStatementEnd(script, index + 2), nextIndex: index + 2 };
  }
  return null;
}

function advanceIdentifierState(script, state, conditionalStack, conditional) {
  const identifier = readJavaScriptIdentifier(script, state.index);
  const conditionalEnd = findConditionalEnd(script, identifier);
  if (conditionalEnd !== null) {
    return {
      ...state,
      index: identifier.nextIndex,
      conditionalStack: [...conditionalStack, conditionalEnd],
    };
  }
  const handled = handleJavaScriptIdentifier(
    script,
    identifier,
    state.scopes,
    state.commands,
    conditional,
  );
  if (!handled) {
    return { ...state, index: identifier.nextIndex, conditionalStack };
  }
  return {
    index: handled.nextIndex,
    commands: handled.commands,
    scopes: handled.scopes,
    conditionalStack,
  };
}

function skipPropertyAccess(script, index) {
  if (script[index + 1] === '.') return index + 1;
  const cursor = skipJavaScriptTrivia(script, index + 1);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return index + 1;
  return readJavaScriptIdentifier(script, cursor).nextIndex;
}

function handleJavaScriptIdentifier(script, identifier, scopes, commands, conditional) {
  if (identifier.value === 'const' || identifier.value === 'let' || identifier.value === 'var') {
    const declaration = readVariableDeclaration(
      script,
      identifier.nextIndex,
      scopes,
      conditional,
    );
    if (declaration) {
      return { commands, scopes: declaration.scopes, nextIndex: declaration.nextIndex };
    }
  }
  if (identifier.value === 'import') {
    const imported = readImportDeclaration(script, identifier.nextIndex, scopes);
    if (imported) {
      return { commands, scopes: imported.scopes, nextIndex: imported.nextIndex };
    }
  }
  const call = readProcessCall(script, identifier, scopes);
  if (call) {
    return { commands: [...commands, call.command], scopes, nextIndex: call.nextIndex };
  }
  const assignment = handleAssignment(script, identifier, scopes, conditional);
  if (assignment) {
    return { commands, scopes: assignment.scopes, nextIndex: assignment.nextIndex };
  }
  return null;
}

function readProcessCall(script, identifier, scopes) {
  if (identifier.value === 'require'
    || identifier.value === 'await'
    || identifier.value === 'import') {
    const reference = readChildProcessReference(script, identifier.start, scopes);
    if (!reference || reference.binding.kind !== 'childProcessFunction') return null;
    const argument = readExecCallArgument(script, reference.nextIndex, scopes);
    return argument ? { command: argument, nextIndex: argument.nextIndex } : null;
  }
  const binding = lookupBinding(scopes, identifier.value);
  if (!binding) return null;
  if (binding.kind === 'childProcessFunction') {
    const argument = readExecCallArgument(script, identifier.nextIndex, scopes);
    return argument ? { command: argument, nextIndex: argument.nextIndex } : null;
  }
  if (binding.kind !== 'childProcessModule') return null;
  const member = readStaticMemberAccess(script, identifier.nextIndex);
  if (!member || !JS_EXEC_FUNCTIONS.has(member.name)) return null;
  const argument = readExecCallArgument(script, member.nextIndex, scopes);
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

function readChildProcessModuleSource(script, index) {
  const requireReference = readChildProcessModuleRequire(script, index);
  if (requireReference) return requireReference;
  return readChildProcessDynamicImport(script, index);
}

function readChildProcessDynamicImport(script, index) {
  let cursor = skipJavaScriptTrivia(script, index);
  if (script.startsWith('await', cursor) && !/[A-Za-z0-9_$]/.test(script[cursor + 5] || '')) {
    cursor = skipJavaScriptTrivia(script, cursor + 5);
  }
  if (!script.startsWith('import', cursor) || /[A-Za-z0-9_$]/.test(script[cursor + 6] || '')) {
    return null;
  }
  let next = skipJavaScriptTrivia(script, cursor + 6);
  if (script[next] !== '(') return null;
  next = skipJavaScriptTrivia(script, next + 1);
  const quote = script[next];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  const literal = readJavaScriptStringLiteral(script, next, quote);
  if (literal.value !== 'child_process' && literal.value !== 'node:child_process') return null;
  next = skipJavaScriptTrivia(script, literal.nextIndex);
  if (script[next] !== ')') return null;
  return { nextIndex: next + 1 };
}

function readChildProcessReference(script, index, scopes) {
  const moduleSource = readChildProcessModuleSource(script, index);
  if (moduleSource) {
    return readReferenceMember(script, { kind: 'childProcessModule' }, moduleSource.nextIndex);
  }
  const cursor = skipJavaScriptTrivia(script, index);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
  const identifier = readJavaScriptIdentifier(script, cursor);
  const binding = lookupBinding(scopes, identifier.value);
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

function handleAssignment(script, identifier, scopes, conditional) {
  const afterName = skipJavaScriptTrivia(script, identifier.nextIndex);
  const ch = script[afterName];
  const next = script[afterName + 1];
  if (ch === '=' && next !== '=' && next !== '>') {
    return applyAssignment(script, identifier, scopes, conditional, afterName + 1);
  }
  if (ch === '+' && next === '=') {
    return applyCompoundAppend(script, identifier, scopes, conditional, afterName + 2);
  }
  if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
    return {
      scopes: invalidateBinding(scopes, identifier.value),
      nextIndex: afterName + 2,
    };
  }
  if (isCompoundAssignmentAt(script, afterName)) {
    return {
      scopes: invalidateBinding(scopes, identifier.value),
      nextIndex: identifier.nextIndex,
    };
  }
  return null;
}

function applyCompoundAppend(script, identifier, scopes, conditional, rhsIndex) {
  const binding = lookupBinding(scopes, identifier.value);
  const valueStart = skipJavaScriptTrivia(script, rhsIndex);
  if (conditional) {
    return {
      scopes: invalidateBinding(scopes, identifier.value),
      nextIndex: valueStart,
    };
  }
  const expression = parseStringExpression(script, valueStart, scopes);
  if (binding
    && binding.kind === 'string'
    && expression.resolved
    && isStatementExpressionBoundary(script, expression.nextIndex)) {
    return {
      scopes: updateBinding(scopes, identifier.value, {
        kind: 'string',
        value: binding.value + expression.value,
      }),
      nextIndex: expression.nextIndex,
    };
  }
  return {
    scopes: invalidateBinding(scopes, identifier.value),
    nextIndex: valueStart,
  };
}

function isCompoundAssignmentAt(script, index) {
  return /^(?:\*\*=|>>>=|>>=|<<=|&&=|\|\|=|\?\?=|[+\-*/%&|^]=)/.test(script.slice(index));
}

function applyAssignment(script, identifier, scopes, conditional, rhsIndex) {
  const valueStart = skipJavaScriptTrivia(script, rhsIndex);
  if (conditional) {
    return {
      scopes: invalidateBinding(scopes, identifier.value),
      nextIndex: valueStart,
    };
  }
  const reference = readChildProcessReference(script, valueStart, scopes);
  if (reference && isStatementExpressionBoundary(script, reference.nextIndex)) {
    return {
      scopes: updateBinding(scopes, identifier.value, reference.binding),
      nextIndex: reference.nextIndex,
    };
  }
  const expression = parseStringExpression(script, valueStart, scopes);
  if (expression.resolved && isStatementExpressionBoundary(script, expression.nextIndex)) {
    return {
      scopes: updateBinding(scopes, identifier.value, {
        kind: 'string',
        value: expression.value,
      }),
      nextIndex: expression.nextIndex,
    };
  }
  return {
    scopes: invalidateBinding(scopes, identifier.value),
    nextIndex: valueStart,
  };
}

function readVariableDeclaration(script, index, scopes, conditional) {
  const pattern = readBindingPattern(script, index);
  if (!pattern) return null;
  const cursor = skipJavaScriptTrivia(script, pattern.nextIndex);
  if (script[cursor] !== '=' || script[cursor + 1] === '=' || script[cursor + 1] === '>') {
    return handleDeclarationWithoutInitializer(pattern, scopes);
  }
  const initializerStart = skipJavaScriptTrivia(script, cursor + 1);
  if (pattern.type === 'object') {
    return bindDestructuredDeclaration(
      script,
      pattern,
      initializerStart,
      scopes,
      conditional,
    );
  }
  const bound = tryBindDeclaration(script, pattern, initializerStart, scopes);
  if (bound) {
    const binding = conditional ? UNKNOWN_BINDING : bound.binding;
    return {
      scopes: declareBinding(scopes, pattern.name, binding),
      nextIndex: bound.nextIndex,
    };
  }
  return {
    scopes: declareBinding(scopes, pattern.name, UNKNOWN_BINDING),
    nextIndex: initializerStart,
  };
}

function handleDeclarationWithoutInitializer(pattern, scopes) {
  if (pattern.type === 'identifier') {
    return {
      scopes: declareBinding(scopes, pattern.name, UNKNOWN_BINDING),
      nextIndex: pattern.nextIndex,
    };
  }
  const cleaned = pattern.entries.reduce(
    (acc, entry) => declareBinding(acc, entry.local, UNKNOWN_BINDING),
    scopes,
  );
  return { scopes: cleaned, nextIndex: pattern.nextIndex };
}

function tryBindDeclaration(script, pattern, start, scopes) {
  const reference = readChildProcessReference(script, start, scopes);
  if (reference && isStatementExpressionBoundary(script, reference.nextIndex)) {
    return { binding: reference.binding, nextIndex: reference.nextIndex };
  }
  if (pattern.type !== 'identifier') return null;
  const expression = parseStringExpression(script, start, scopes);
  if (expression.resolved && isStatementExpressionBoundary(script, expression.nextIndex)) {
    return {
      binding: { kind: 'string', value: expression.value },
      nextIndex: expression.nextIndex,
    };
  }
  return null;
}

function bindDestructuredDeclaration(script, pattern, initializerStart, scopes, conditional) {
  const reference = readChildProcessReference(script, initializerStart, scopes);
  const isModule = reference
    && reference.binding.kind === 'childProcessModule'
    && isStatementExpressionBoundary(script, reference.nextIndex);
  if (isModule) {
    const nextScopes = pattern.entries.reduce((acc, entry) => {
      const binding = !conditional && JS_EXEC_FUNCTIONS.has(entry.property)
        ? { kind: 'childProcessFunction', name: entry.property }
        : UNKNOWN_BINDING;
      return declareBinding(acc, entry.local, binding);
    }, scopes);
    return { scopes: nextScopes, nextIndex: reference.nextIndex };
  }
  const cleaned = pattern.entries.reduce(
    (acc, entry) => declareBinding(acc, entry.local, UNKNOWN_BINDING),
    scopes,
  );
  return { scopes: cleaned, nextIndex: initializerStart };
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

function readImportDeclaration(script, index, scopes) {
  const cursor = skipJavaScriptTrivia(script, index);
  if (script[cursor] === '{') {
    return readNamedImportDeclaration(script, cursor, scopes);
  }
  if (script[cursor] === '*') {
    return readNamespaceImportDeclaration(script, cursor, scopes);
  }
  if (/[A-Za-z_$]/.test(script[cursor] || '')) {
    const name = readJavaScriptIdentifier(script, cursor);
    const source = readImportSource(script, name.nextIndex);
    if (!source) return null;
    const binding = source.isChildProcess
      ? { kind: 'childProcessModule' }
      : UNKNOWN_BINDING;
    return {
      scopes: declareBinding(scopes, name.value, binding),
      nextIndex: source.nextIndex,
    };
  }
  return null;
}

function readNamespaceImportDeclaration(script, index, scopes) {
  let cursor = skipJavaScriptTrivia(script, index + 1);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
  const asKeyword = readJavaScriptIdentifier(script, cursor);
  if (asKeyword.value !== 'as') return null;
  cursor = skipJavaScriptTrivia(script, asKeyword.nextIndex);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
  const name = readJavaScriptIdentifier(script, cursor);
  const source = readImportSource(script, name.nextIndex);
  if (!source) return null;
  const binding = source.isChildProcess
    ? { kind: 'childProcessModule' }
    : UNKNOWN_BINDING;
  return {
    scopes: declareBinding(scopes, name.value, binding),
    nextIndex: source.nextIndex,
  };
}

function readNamedImportDeclaration(script, index, scopes) {
  const parsed = readNamedImportEntries(script, index + 1);
  if (!parsed) return null;
  const source = readImportSource(script, parsed.nextIndex);
  if (!source) return null;
  const nextScopes = parsed.entries.reduce((acc, entry) => {
    const binding = source.isChildProcess && JS_EXEC_FUNCTIONS.has(entry.property)
      ? { kind: 'childProcessFunction', name: entry.property }
      : UNKNOWN_BINDING;
    return declareBinding(acc, entry.local, binding);
  }, scopes);
  return { scopes: nextScopes, nextIndex: source.nextIndex };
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

function parseStringExpression(script, index, scopes) {
  const first = parseExpressionOperand(script, index, scopes);
  let value = first.value;
  let resolved = first.resolved;
  let cursor = first.nextIndex;
  while (true) {
    const plus = skipJavaScriptTrivia(script, cursor);
    if (script[plus] !== '+') break;
    const operand = parseExpressionOperand(script, plus + 1, scopes);
    value += operand.value;
    resolved = resolved && operand.resolved;
    cursor = operand.nextIndex;
  }
  return { value, resolved, nextIndex: cursor };
}

function parseExpressionOperand(script, index, scopes) {
  const cursor = skipJavaScriptTrivia(script, index);
  const quote = script[cursor];
  if (quote === '"' || quote === "'") {
    const literal = readJavaScriptStringLiteral(script, cursor, quote);
    return { value: literal.value, resolved: true, nextIndex: literal.nextIndex };
  }
  if (quote === '`') {
    return parseTemplateLiteral(script, cursor, scopes);
  }
  if (/[A-Za-z_$]/.test(quote || '')) {
    const identifier = readJavaScriptIdentifier(script, cursor);
    const binding = lookupBinding(scopes, identifier.value);
    const saved = binding && binding.kind === 'string' ? binding.value : undefined;
    return {
      value: typeof saved === 'string' ? saved : '',
      resolved: typeof saved === 'string',
      nextIndex: identifier.nextIndex,
    };
  }
  return { value: '', resolved: false, nextIndex: cursor + 1 };
}

function parseTemplateLiteral(script, index, scopes) {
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
      const inner = parseStringExpression(innerSource, 0, scopes);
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

function readExecCallArgument(script, index, scopes) {
  const cursor = skipJavaScriptTrivia(script, index);
  if (script[cursor] !== '(') return null;
  const argumentStart = skipJavaScriptTrivia(script, cursor + 1);
  if (argumentStart >= script.length || script[argumentStart] === ')') return null;
  const expression = parseStringExpression(script, argumentStart, scopes);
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

function bindingScopeIndex(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (Object.prototype.hasOwnProperty.call(scopes[i], name)) return i;
  }
  return -1;
}

function lookupBinding(scopes, name) {
  const index = bindingScopeIndex(scopes, name);
  return index === -1 ? null : scopes[index][name];
}

function declareBinding(scopes, name, binding) {
  const current = scopes[scopes.length - 1];
  return [...scopes.slice(0, -1), { ...current, [name]: binding }];
}

function updateBinding(scopes, name, binding) {
  const index = bindingScopeIndex(scopes, name);
  if (index === -1) return declareBinding(scopes, name, binding);
  return scopes.map((scope, scopeIndex) => (
    scopeIndex === index ? { ...scope, [name]: binding } : scope
  ));
}

function invalidateBinding(scopes, name) {
  if (bindingScopeIndex(scopes, name) === -1) return scopes;
  return updateBinding(scopes, name, UNKNOWN_BINDING);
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
