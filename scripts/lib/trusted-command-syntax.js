// On Windows, cmd.exe only treats double quotes as quote delimiters, does
// not treat backslashes as escaping quotes or single quotes as delimiters,
// and treats `^` outside double quotes as escaping the next character.
function hasInvalidWindowsShellSyntax(cmd) {
  let inWinDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (!inWinDouble && ch === '^' && i + 1 < cmd.length) {
      if (cmd[i + 1] === '^' || cmd[i + 1] === '"') {
        i++;
        continue;
      }
    }
    if (ch === '"') {
      inWinDouble = !inWinDouble;
    } else if (!inWinDouble && /[;&|]/.test(ch)) {
      // Keep the trusted-command separator policy consistent across shells.
      return true;
    }
  }
  return inWinDouble;
}

function hasInvalidQuotedShellSyntax(cmd) {
  let unquoted = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < cmd.length) {
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else {
      unquoted += ch;
    }
  }

  return inSingle || inDouble || /[;|&]/.test(unquoted);
}

function hasInvalidShellSyntax(cmd) {
  // Check expansions and line breaks regardless of quote state.
  if (/[`$\r\n]/.test(cmd)) return true;
  return process.platform === 'win32'
    ? hasInvalidWindowsShellSyntax(cmd)
    : hasInvalidQuotedShellSyntax(cmd);
}

module.exports = { hasInvalidShellSyntax };
