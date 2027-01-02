#!/usr/bin/env node
/**
 * Auto-Tmux Dev Hook - Start dev servers in tmux/cmd automatically
 *
 * macOS/Linux: Runs dev server in a named tmux session (non-blocking).
 *              Falls back to original command if tmux is not installed.
 * Windows: Opens dev server in a new cmd window (non-blocking).
 *
 * Runs before Bash tool use. If command is a dev server (npm run dev, pnpm dev, yarn dev, bun run dev),
 * transforms it to run in a detached session.
 *
 * Benefits:
 * - Dev server runs detached (doesn't block Claude Code)
 * - Session persists (can run `tmux capture-pane -t <session> -p` to see logs on Unix)
 * - Session name is the project directory plus "-ecc-dev" (allows multiple projects simultaneously)
 *
 * Session management (Unix):
 * - Checks tmux availability before transforming
 * - Kills the session a previous run started (clean restart)
 * - Creates new detached session
 * - Reports session name and how to view logs
 *
 * Session management (Windows):
 * - Opens new cmd window with descriptive title
 * - Allows multiple dev servers to run simultaneously
 */

const path = require('path');
const { spawnSync } = require('child_process');
const { isDevServerCommand } = require('../lib/dev-command');

const MAX_STDIN = 1024 * 1024; // 1MB limit
let data = '';

/**
 * True when run() would start a child process (`which tmux`) for this command.
 * Exported so an in-process caller can route it to a supervised child.
 */
function mayRunChildProcess(command, platform = process.platform) {
  return platform !== 'win32' && isDevServerCommand(command);
}

// Text in which `&` does not end a background job: escapes, quoted strings,
// comments, expansions and substitutions with nothing quoted or nested inside
// (`$((a & b))`, `${x//&/y}`, `$(a & b)`), `&&`, `|&` and redirections
// (`2>&1`, `&>`, `<&`).
const NOT_A_JOB_RE = /\\[\s\S]|\$'(?:\\[\s\S]|[^\\'])*'|'[^']*'|"(?:\\[\s\S]|[^\\"])*"|\$\(\([^()'"`\\]*\)\)|\$\([^()'"`\\]*\)|\$\{[^{}'"`\\]*\}|`[^`'"\\]*`|(?<![^\s;&|()])#[^\n]*|&&|&>|[|<>]&/g;
// What is left of an expansion or substitution that could not be read whole.
const UNREAD_EXPANSION_RE = /\$[({]|`/;

/**
 * The command to run in the pane, or null when it must be left as written.
 * A pane ends when its shell exits, so a trailing `&` is dropped: tmux already
 * detaches the job. Any other use of `&` is left as written: when a
 * foreground part follows the job, the pane would hide its output. A command
 * whose expansions cannot be read is wrapped unchanged, as before.
 */
function paneCommand(cmd) {
  const masked = cmd.replace(NOT_A_JOB_RE, text => '_'.repeat(text.length)).replace(/[ \t\r\n]+$/, '');
  if (!masked.includes('&') || UNREAD_EXPANSION_RE.test(masked)) return cmd;
  // Only shell blanks: any other space character belongs to the last argument.
  const job = masked.slice(0, -1).replace(/[ \t]+$/, '');
  if (!masked.endsWith('&') || /[&;\n]/.test(job)) return null;
  return cmd.slice(0, job.length);
}

function run(rawInput) {
  try {
    const input = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
    const cmd = input.tool_input?.command || '';

    // Detect dev server commands through the shared classifier
    // (scripts/lib/dev-command.js) rather than a private regex. This hook and
    // pre-bash-dev-server-block.js must agree exactly — one refuses the command
    // outside tmux, the other is what puts it in tmux — and two copies of a
    // regex asking each other to stay identical is how they drift.
    if (isDevServerCommand(cmd)) {
      // Get session name from current directory basename, sanitize for shell safety
      // e.g., /home/user/Portfolio → "Portfolio", /home/user/my-app-v2 → "my-app-v2"
      const rawName = path.basename(process.cwd());
      // Replace non-alphanumeric characters (except - and _) with underscore to prevent shell injection
      const sessionName = rawName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'dev';

      if (process.platform === 'win32') {
        // Windows: open in a new cmd window (non-blocking)
        // The line is parsed by Git Bash and then cmd.exe, and no single quoting
        // protects it from both, so quoted text ($(...), backticks, &, %VAR%)
        // would become code. Rewrite only commands neither shell interprets.
        // The command must start with the package manager itself: a VAR=value
        // prefix or a wrapper the classifier skips (command, exec, env, sudo,
        // nohup) is Bash or Unix syntax that cmd.exe would run as a program.
        if (!/^[\w@.,:=+/ -]+$/.test(cmd) || !/^\s*(npm|pnpm|yarn|bun|npx)\s/.test(cmd)) return JSON.stringify(input);
        // Git Bash strips the title quotes, and its `start` wrapper re-quotes only
        // arguments that contain whitespace, so the title keeps a space: without
        // quotes cmd's start would run the title as the program. `//k` because
        // MSYS2 converts a native program's `/k` argument to a Windows path; it
        // turns `//k` into `/k`, as the wrapper's own `cmd //c` relies on.
        return JSON.stringify({
          ...input,
          tool_input: {
            ...input.tool_input,
            command: `start "DevServer ${sessionName}" cmd //k "${cmd}"`,
          },
        });
      } else {
        // Unix (macOS/Linux): Check tmux is available before transforming
        const tmuxCheck = spawnSync('which', ['tmux'], { encoding: 'utf8' });
        const paneCmd = paneCommand(cmd);
        if (tmuxCheck.status === 0 && paneCmd !== null) {
          // Escape single quotes for shell safety: 'text' -> 'text'\''text'
          const escapedCmd = paneCmd.replace(/'/g, "'\\''");

          // Build the transformed command:
          // 1. Kill the session a previous run started (silent if doesn't exist).
          //    "-ecc-dev" keeps it apart from the user's own session, which may be
          //    named after the project; "=" makes tmux match the name exactly
          //    instead of killing a session it prefixes
          // 2. Create new detached session with the dev command
          // 3. Echo confirmation message with instructions for viewing logs
          const transformedCmd = `SESSION="${sessionName}-ecc-dev"; tmux kill-session -t "=$SESSION" 2>/dev/null || true; tmux new-session -d -s "$SESSION" '${escapedCmd}' && echo "[Hook] Dev server started in tmux session '$SESSION'. View logs: tmux capture-pane -t $SESSION -p -S -100"`;
          return JSON.stringify({
            ...input,
            tool_input: {
              ...input.tool_input,
              command: transformedCmd,
            },
          });
        }
        // else: tmux not found or not a single job, pass through original command unchanged
      }
    }

    return JSON.stringify(input);
  } catch {
    // Invalid input — pass through original data unchanged
    return typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
  }
}

if (require.main === module) {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    if (data.length < MAX_STDIN) {
      const remaining = MAX_STDIN - data.length;
      data += chunk.substring(0, remaining);
    }
  });

  process.stdin.on('end', () => {
    process.stdout.write(run(data));
    process.exit(0);
  });
}

module.exports = { run, mayRunChildProcess };
