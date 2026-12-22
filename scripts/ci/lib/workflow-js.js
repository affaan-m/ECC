/**
 * Static JavaScript scanner for executable action script inputs
 * (actions/github-script). Tracks simple string constants and extracts
 * command arguments passed to child_process-style exec/spawn calls,
 * including static computed member calls such as `['execSync'](...)`.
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
  let constants = {};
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
    if (ch === '[') {
      const command = readComputedExecCall(script, index, constants);
      if (command) {
        commands = [...commands, command];
        index = command.nextIndex;
        continue;
      }
      index += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const identifier = readJavaScriptIdentifier(script, index);
      const handled = handleJavaScriptIdentifier(script, identifier, constants, commands);
      if (handled) {
        commands = handled.commands;
        constants = handled.constants;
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

function handleJavaScriptIdentifier(script, identifier, constants, commands) {
  if (identifier.value === 'const' || identifier.value === 'let' || identifier.value === 'var') {
    const declaration = readVariableDeclaration(script, identifier.nextIndex, constants);
    if (declaration) {
      return { commands, constants: declaration.constants, nextIndex: declaration.nextIndex };
    }
  }
  if (JS_EXEC_FUNCTIONS.has(identifier.value)) {
    const argument = readExecCallArgument(script, identifier.nextIndex, constants);
    if (argument) {
      return { commands: [...commands, argument], constants, nextIndex: argument.nextIndex };
    }
  }
  return null;
}

function readVariableDeclaration(script, index, constants) {
  let cursor = skipJavaScriptTrivia(script, index);
  if (!/[A-Za-z_$]/.test(script[cursor] || '')) return null;
  const name = readJavaScriptIdentifier(script, cursor);
  cursor = skipJavaScriptTrivia(script, name.nextIndex);
  if (script[cursor] !== '=' || script[cursor + 1] === '=') return null;
  const expression = parseStringExpression(script, cursor + 1, constants);
  if (!expression.resolved) {
    return { constants, nextIndex: expression.nextIndex };
  }
  return {
    constants: { ...constants, [name.value]: expression.value },
    nextIndex: expression.nextIndex,
  };
}

function parseStringExpression(script, index, constants) {
  const first = parseExpressionOperand(script, index, constants);
  let value = first.value;
  let resolved = first.resolved;
  let cursor = first.nextIndex;
  while (true) {
    const plus = skipJavaScriptTrivia(script, cursor);
    if (script[plus] !== '+') break;
    const operand = parseExpressionOperand(script, plus + 1, constants);
    value += operand.value;
    resolved = resolved && operand.resolved;
    cursor = operand.nextIndex;
  }
  return { value, resolved, nextIndex: cursor };
}

function parseExpressionOperand(script, index, constants) {
  const cursor = skipJavaScriptTrivia(script, index);
  const quote = script[cursor];
  if (quote === '"' || quote === "'") {
    const literal = readJavaScriptStringLiteral(script, cursor, quote);
    return { value: literal.value, resolved: true, nextIndex: literal.nextIndex };
  }
  if (quote === '`') {
    return parseTemplateLiteral(script, cursor, constants);
  }
  if (/[A-Za-z_$]/.test(quote || '')) {
    const identifier = readJavaScriptIdentifier(script, cursor);
    const saved = constants[identifier.value];
    return {
      value: typeof saved === 'string' ? saved : '',
      resolved: typeof saved === 'string',
      nextIndex: identifier.nextIndex,
    };
  }
  return { value: '', resolved: false, nextIndex: cursor + 1 };
}

function parseTemplateLiteral(script, index, constants) {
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
      const inner = parseStringExpression(script.slice(cursor + 2, end), 0, constants);
      value += inner.resolved ? inner.value : '';
      resolved = resolved && inner.resolved;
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

function readComputedExecCall(script, index, constants) {
  let cursor = skipJavaScriptTrivia(script, index + 1);
  const quote = script[cursor];
  if (quote !== "'" && quote !== '"') return null;
  const literal = readJavaScriptStringLiteral(script, cursor, quote);
  if (!JS_EXEC_FUNCTIONS.has(literal.value)) return null;
  cursor = skipJavaScriptTrivia(script, literal.nextIndex);
  if (script[cursor] !== ']') return null;
  return readExecCallArgument(script, cursor + 1, constants);
}

function readExecCallArgument(script, index, constants) {
  const cursor = skipJavaScriptTrivia(script, index);
  if (script[cursor] !== '(') return null;
  const argumentStart = skipJavaScriptTrivia(script, cursor + 1);
  if (argumentStart >= script.length || script[argumentStart] === ')') return null;
  const expression = parseStringExpression(script, argumentStart, constants);
  if (expression.resolved) {
    return { text: expression.value, start: argumentStart, nextIndex: expression.nextIndex };
  }
  return { unresolved: true, start: argumentStart, nextIndex: expression.nextIndex };
}

function readJavaScriptIdentifier(script, index) {
  let end = index + 1;
  while (end < script.length && /[A-Za-z0-9_$]/.test(script[end])) {
    end += 1;
  }
  return { value: script.slice(index, end), nextIndex: end };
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
