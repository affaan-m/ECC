/**
 * Hook command discovery and subprocess execution for the ECC omp hook
 * adapter. Loads the ECC checkout's hooks/hooks.json and runs hook commands
 * exactly as Claude Code would (`node -e <bootstrap> ...` with the payload on
 * stdin), with EPIPE-safe stream handling so a child that closes stdin early
 * can never crash the adapter.
 */

import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const NODE = process.env.ECC_NODE || "node";
const MAX_CAPTURE = 1024 * 1024;
const DEFAULT_TIMEOUT_S = 30;

// Stop hooks that may block the session. Everything else is a side effect and
// runs detached so a formatter or typechecker cannot stall the stop.
export const STOP_BLOCKING_HOOKS = {
	"stop:hookify-runtime": true,
	"stop:plan-canvas-pending": true,
	"stop:evaluate-session": true,
};

// OMP's session_stop handler has a 30s budget. Side-effect hooks (format,
// cost, notify, session-end) are awaited up to this budget instead of being
// fire-and-forget immediately; anything still running then stays detached.
const configuredStopBudget = Number(process.env.ECC_OMP_STOP_SIDE_EFFECT_BUDGET_S);
export const STOP_SIDE_EFFECT_BUDGET_S =
	Number.isFinite(configuredStopBudget) && configuredStopBudget >= 0
		? Math.min(configuredStopBudget, 25)
		: 20;

export type HookEntry = {
	event: string;
	matcher: string | null;
	command: string;
	timeout: number;
	async: boolean;
	id: string;
};

export type HookRunResult = {
	stdout: string;
	stderr: string;
	code: number | null;
	timedOut: boolean;
	skipped?: boolean;
};

export type HookRunOptions = {
	bridgePath?: string;
	onStreamError?: (message: string) => void;
};

export function loadHookEntries(root: string): HookEntry[] {
	const configPath = path.join(root, "hooks", "hooks.json");
	const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
	const entries: HookEntry[] = [];
	for (const [event, groups] of Object.entries(parsed.hooks || {})) {
		for (const group of Array.isArray(groups) ? groups : []) {
			for (const hook of Array.isArray(group.hooks) ? group.hooks : []) {
				if (hook.type !== "command" || typeof hook.command !== "string") continue;
				entries.push({
					event,
					matcher: typeof group.matcher === "string" ? group.matcher : null,
					command: hook.command,
					timeout: Number(hook.timeout) > 0 ? Number(hook.timeout) : 0,
					async: hook.async === true,
					id: extractHookId(hook.command, event),
				});
			}
		}
	}
	return entries;
}

function extractHookId(command: string, event: string) {
	const known = command.match(
		/\b(pre|post|prompt|user-prompt|stop|session|session-start):[a-z0-9][a-z0-9-]*\b/,
	);
	if (known) return known[0];
	return `${event}:hook`;
}

function parseCommand(command: string) {
	const match = /^node -e "([^"]*)"([\s\S]*)$/.exec(command);
	if (!match) return null;
	const args = match[2].trim().split(/\s+/).filter(Boolean);
	return { bootstrap: match[1], args };
}

export function hookEnvironment(root: string, cwd: string, eventName: string | undefined, bridgePath: string) {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		CLAUDE_PLUGIN_ROOT: root,
		CLAUDE_PROJECT_DIR: cwd,
		ECC_PLUGIN_ROOT: root,
	};
	if (eventName) env.CLAUDE_HOOK_EVENT_NAME = eventName;

	if (bridgePath) {
		const existing = String(process.env.ECC_MCP_CONFIG_PATH || "")
			.split(path.delimiter)
			.map((entry) => entry.trim())
			.filter(Boolean);
		if (!existing.includes(bridgePath)) existing.unshift(bridgePath);
		env.ECC_MCP_CONFIG_PATH = existing.join(path.delimiter);
	}
	return env;
}

// Async EPIPE on a child stream must never crash the adapter: a child that
// exits before reading its payload produces an unhandled 'error' event that
// the synchronous try/catch around stdin.end() cannot intercept (reproduced
// on Bun 1.4.5). Attach error listeners to every piped stream before
// writing. Read-side stream errors are best-effort output loss; the child
// 'close'/'error' events still deliver the run outcome.
function guardChildStreams(child: ChildProcess, onStdinError: (error: Error) => void) {
	child.stdin?.on("error", onStdinError);
	child.stdout?.on("error", () => {});
	child.stderr?.on("error", () => {});
}

export function runHook(
	hook: HookEntry,
	payload: unknown,
	root: string,
	cwd: string,
	timeoutSeconds: number,
	options: HookRunOptions = {},
): Promise<HookRunResult> {
	const parsed = parseCommand(hook.command);
	if (!parsed) {
		return Promise.resolve({ stdout: "", stderr: "", code: 0, timedOut: false, skipped: true });
	}
	const seconds = timeoutSeconds > 0 ? timeoutSeconds : hook.timeout || DEFAULT_TIMEOUT_S;
	const timeoutMs = Math.max(1000, seconds * 1000);
	const { promise, resolve } = Promise.withResolvers<HookRunResult>();

	let child: ChildProcess;
	try {
		child = spawn(NODE, ["-e", parsed.bootstrap, ...parsed.args], {
			cwd,
			env: hookEnvironment(root, cwd, hook.event, options.bridgePath || ""),
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (error) {
		resolve({ stdout: "", stderr: error instanceof Error ? error.message : String(error), code: null, timedOut: false });
		return promise;
	}

	let stdout = "";
	let stderr = "";
	let settled = false;
	const finish = (result: HookRunResult) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		resolve(result);
	};
	const timer = setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {}
		finish({ stdout, stderr, code: null, timedOut: true });
	}, timeoutMs);

	child.stdout.on("data", (chunk) => {
		if (stdout.length < MAX_CAPTURE) stdout += String(chunk).slice(0, MAX_CAPTURE - stdout.length);
	});
	child.stderr.on("data", (chunk) => {
		if (stderr.length < MAX_CAPTURE) stderr += String(chunk).slice(0, MAX_CAPTURE - stderr.length);
	});
	guardChildStreams(child, (error) => {
		const message = `stdin delivery failed: ${error.message}`;
		options.onStreamError?.(message);
		finish({ stdout, stderr: stderr ? `${stderr}\n${message}` : message, code: null, timedOut: false });
	});
	child.on("error", (error) => {
		finish({ stdout, stderr: `${stderr}${error.message}`, code: null, timedOut: false });
	});
	child.on("close", (code) => {
		finish({ stdout, stderr, code, timedOut: false });
	});
	try {
		child.stdin.end(JSON.stringify(payload));
	} catch {}
	return promise;
}

export function fireAndForget(hook: HookEntry, payload: unknown, root: string, cwd: string, options: HookRunOptions = {}) {
	const parsed = parseCommand(hook.command);
	if (!parsed) return;
	try {
		const child = spawn(NODE, ["-e", parsed.bootstrap, ...parsed.args], {
			cwd,
			env: hookEnvironment(root, cwd, hook.event, options.bridgePath || ""),
			windowsHide: true,
			detached: true,
			stdio: ["pipe", "ignore", "ignore"],
		});
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {}
		}, (hook.timeout || 120) * 1000);
		timer.unref?.();
		guardChildStreams(child, (error) => options.onStreamError?.(`stdin delivery failed: ${error.message}`));
		child.on("error", (error) => {
			clearTimeout(timer);
			options.onStreamError?.(`hook failed to start: ${error.message}`);
		});
		child.unref();
		try {
			child.stdin.end(JSON.stringify(payload));
		} catch {}
	} catch (error) {
		// Last-resort guard for pathological spawn options; delivery failures
		// are reported through onStreamError above, never by crashing omp.
		options.onStreamError?.(`hook failed to start: ${error instanceof Error ? error.message : String(error)}`);
	}
}

// Side-effect Stop hooks are spawned detached so they can outlive OMP, but we
// wait up to `waitSeconds` for fast ones to finish. Unlike `runHook`, a timeout
// unrefs the child instead of killing it: the hook finishes in the background.
export function runStopSideEffect(
	hook: HookEntry,
	payload: unknown,
	root: string,
	cwd: string,
	waitSeconds: number,
	options: HookRunOptions = {},
): Promise<{ code: number | null; timedOut: boolean; error?: string }> {
	const parsed = parseCommand(hook.command);
	if (!parsed) return Promise.resolve({ code: 0, timedOut: false });
	const waitMs = waitSeconds > 0 ? waitSeconds * 1000 : 0;
	const { promise, resolve } = Promise.withResolvers<{ code: number | null; timedOut: boolean; error?: string }>();

	let child: ChildProcess;
	try {
		child = spawn(NODE, ["-e", parsed.bootstrap, ...parsed.args], {
			cwd,
			env: hookEnvironment(root, cwd, hook.event, options.bridgePath || ""),
			windowsHide: true,
			detached: true,
			stdio: ["pipe", "ignore", "ignore"],
		});
	} catch (error) {
		resolve({ code: null, timedOut: false, error: error instanceof Error ? error.message : String(error) });
		return promise;
	}

	let settled = false;
	const finish = (result: { code: number | null; timedOut: boolean; error?: string }) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		try {
			child.unref();
		} catch {}
		resolve(result);
	};
	const timer = setTimeout(() => finish({ code: null, timedOut: true }), waitMs);
	guardChildStreams(child, (error) => {
		const message = `stdin delivery failed: ${error.message}`;
		options.onStreamError?.(message);
		finish({ code: null, timedOut: false, error: message });
	});
	child.on("error", (error) => finish({ code: null, timedOut: false, error: error.message }));
	child.on("close", (code) => finish({ code, timedOut: false }));
	try {
		child.stdin.end(JSON.stringify(payload));
	} catch {}
	return promise;
}

// omp discovers every .ts/.js file under hooks/pre/ as a hook factory and
// logs a load error when a module has no default export, so sibling modules
// export a no-op factory to stay invisible to the hook lane.
export default function hookRunnerModule(): void {}