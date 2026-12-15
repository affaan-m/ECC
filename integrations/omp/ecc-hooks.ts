/**
 * ECC hook adapter for OMP.
 *
 * ECC ships Claude Code hooks: hooks/hooks.json maps Claude events to shell
 * commands that read a JSON payload on stdin and signal decisions through exit
 * codes and JSON on stdout. OMP has no Claude hook runtime, so this extension
 * emulates the contract:
 *
 *   PreToolUse          -> tool_call
 *   PostToolUse         -> tool_result
 *   PostToolUseFailure  -> tool_result (isError)
 *   UserPromptSubmit    -> input
 *   SessionStart        -> session_start
 *   PreCompact          -> session_before_compact
 *   Stop                -> session_stop
 *   SessionEnd          -> session_shutdown
 *
 * Tool names and inputs are translated to the Claude shape ECC scripts expect.
 * Commands run as `node -e <bootstrap> ...`, exactly as Claude Code would run
 * them, with CLAUDE_PLUGIN_ROOT pointing at the ECC checkout.
 *
 * The ECC checkout is resolved from ECC_ROOT, then the install receipt
 * (~/.omp/agent/ecc-install.json) written by the omp-home install target.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const NODE = process.env.ECC_NODE || "node";
const MAX_CAPTURE = 1024 * 1024;
const DEFAULT_TIMEOUT_S = 30;

// Stop hooks that may block the session. Everything else is a side effect and
// runs detached so a formatter or typechecker cannot stall the stop.
const STOP_BLOCKING_HOOKS = {
	"stop:hookify-runtime": true,
	"stop:plan-canvas-pending": true,
	"stop:evaluate-session": true,
};

// OMP's session_stop handler has a 30s budget. Side-effect hooks (format,
// cost, notify, session-end) are awaited up to this budget instead of being
// fire-and-forget immediately; anything still running then stays detached.
const configuredStopBudget = Number(process.env.ECC_OMP_STOP_SIDE_EFFECT_BUDGET_S);
const STOP_SIDE_EFFECT_BUDGET_S =
	Number.isFinite(configuredStopBudget) && configuredStopBudget >= 0
		? Math.min(configuredStopBudget, 25)
		: 20;

const CLAUDE_TOOL_NAMES = {
	bash: "Bash",
	powershell: "PowerShell",
	write: "Write",
	edit: "Edit",
	multi_edit: "MultiEdit",
	multiedit: "MultiEdit",
	read: "Read",
	grep: "Grep",
	glob: "Glob",
	todo: "TodoWrite",
	task: "Task",
	web_search: "WebSearch",
	ast_edit: "Edit",
	ast_grep: "Grep",
};

// OMP exposes MCP tools as eval namespaces (`server.tool(...)`) or as
// `mcp__<server>_<tool>` bash commands, never as native `mcp__*` tool names.
// ECC's MCP health hook only understands the native shape, so the adapter
// generates a Claude-compatible MCP config and synthesizes the hook payloads
// from the calls it can see.
const MCP_BRIDGE_CONFIG = path.join(os.homedir(), ".omp", "agent", "ecc-mcp-servers.json");
const MCP_FAILURE_RE =
	/MCP failure|MCP error|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|connection (?:failed|lost|reset|closed)|timed? out|transport/i;
const MCP_BRIDGE: {
	path: string;
	cwd: string;
	servers: Record<string, unknown>;
	namespaces: Map<string, string>;
} = {
	path: "",
	cwd: "",
	servers: {},
	namespaces: new Map(),
};

function sanitizeMcpPart(value: unknown) {
	const part = String(value || "")
		.toLowerCase()
		.replace(/[^a-z0-9_]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");
	return part || "server";
}

function readJsonLoose(filePath: string) {
	try {
		const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
		try {
			return JSON.parse(text);
		} catch {}
		let cleaned = "";
		let quote: string | null = null;
		for (let i = 0; i < text.length; i += 1) {
			const ch = text[i];
			const next = text[i + 1];
			if (quote) {
				cleaned += ch;
				if (ch === "\\") {
					cleaned += next ?? "";
					i += 1;
				} else if (ch === quote) {
					quote = null;
				}
				continue;
			}
			if (ch === '"' || ch === "'") {
				quote = ch;
				cleaned += ch;
				continue;
			}
			if (ch === "/" && next === "/") {
				while (i < text.length && text[i] !== "\n") i += 1;
				cleaned += "\n";
				continue;
			}
			if (ch === "/" && next === "*") {
				i += 2;
				while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
				i += 1;
				continue;
			}
			cleaned += ch;
		}
		return JSON.parse(cleaned.replace(/,\s*([}\]])/g, "$1"));
	} catch {
		return null;
	}
}

type RawMcpServer = {
	enabled?: unknown;
	url?: unknown;
	type?: unknown;
	headers?: unknown;
	command?: unknown;
	args?: unknown;
	env?: unknown;
	environment?: unknown;
	cwd?: unknown;
};

function expandOmpPlaceholders(value: unknown): unknown {
	if (typeof value === "string") {
		return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (match, name: string, fallback?: string) => {
			const envValue = process.env[name];
			if (envValue !== undefined) return envValue;
			return fallback !== undefined ? fallback : match;
		});
	}
	if (Array.isArray(value)) return value.map(expandOmpPlaceholders);
	if (value && typeof value === "object") {
		const expanded: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) expanded[key] = expandOmpPlaceholders(entry);
		return expanded;
	}
	return value;
}

function normalizeMcpServer(def: unknown) {
	if (!def || typeof def !== "object" || Array.isArray(def)) return null;
	const server = expandOmpPlaceholders(def) as RawMcpServer; // parsed JSON; each consumed field is type-checked below
	if (server.enabled === false || /^(false|0)$/i.test(String(server.enabled ?? ""))) return null;

	const url = typeof server.url === "string" ? server.url.trim() : "";
	if (url) {
		const config: Record<string, unknown> = { type: server.type === "sse" ? "sse" : "http", url };
		if (server.headers && typeof server.headers === "object" && !Array.isArray(server.headers)) {
			config.headers = server.headers;
		}
		return config;
	}

	let command;
	let args;
	if (Array.isArray(server.command)) {
		command = server.command[0];
		args = server.command.slice(1);
	} else {
		command = server.command;
		args = Array.isArray(server.args) ? server.args : [];
	}
	if (typeof command !== "string" || !command.trim()) return null;

	const config: Record<string, unknown> = { command: command.trim(), args: args.map(String) };
	const env = server.env || server.environment;
	if (env && typeof env === "object" && !Array.isArray(env)) config.env = env;
	if (typeof server.cwd === "string" && server.cwd.trim()) config.cwd = server.cwd.trim();
	return config;
}

type McpConfigSource = {
	file: string;
	user?: boolean;
	opencode?: boolean;
};

function mcpConfigSources(cwd: string) {
	const explicitAgentDir = (process.env.PI_CODING_AGENT_DIR || "").trim();
	const profile = (process.env.OMP_PROFILE || process.env.PI_PROFILE || "").trim();
	const userAgentDir = explicitAgentDir
		|| (profile ? path.join(os.homedir(), ".omp", "profiles", profile, "agent") : path.join(os.homedir(), ".omp", "agent"));

	const sources: McpConfigSource[] = [
		{ file: path.join(cwd, ".omp", "mcp.json") },
		{ file: path.join(cwd, ".omp", ".mcp.json") },
		{ file: path.join(userAgentDir, "mcp.json"), user: true },
		{ file: path.join(userAgentDir, ".mcp.json"), user: true },
		{ file: path.join(cwd, "mcp.json") },
		{ file: path.join(cwd, ".mcp.json") },
		{ file: path.join(cwd, ".claude", ".mcp.json") },
		{ file: path.join(cwd, ".claude", "mcp.json") },
		{ file: path.join(cwd, ".opencode", "opencode.jsonc"), opencode: true },
		{ file: path.join(cwd, ".opencode", "opencode.json"), opencode: true },
		{ file: path.join(cwd, "opencode.jsonc"), opencode: true },
		{ file: path.join(cwd, "opencode.json"), opencode: true },
	];
	return sources;
}

function buildMcpBridgeServers(cwd: string) {
	const sources = mcpConfigSources(cwd);
	const disabled = new Set();
	const enabled = new Set();
	for (const source of sources) {
		if (!source.user) continue;
		const doc = readJsonLoose(source.file);
		if (!doc) continue;
		for (const name of Array.isArray(doc.disabledServers) ? doc.disabledServers : []) disabled.add(String(name));
		for (const name of Array.isArray(doc.enabledServers) ? doc.enabledServers : []) enabled.add(String(name));
	}

	const servers: Record<string, unknown> = {};
	for (const source of sources) {
		const doc = readJsonLoose(source.file);
		if (!doc) continue;
		const map = source.opencode ? doc.mcp : doc.mcpServers || doc.mcp_servers;
		if (!map || typeof map !== "object" || Array.isArray(map)) continue;
		for (const [rawName, def] of Object.entries(map)) {
			if (!rawName || servers[rawName]) continue;
			if (disabled.has(rawName)) continue;
			if (def && typeof def === "object" && "enabled" in def && def.enabled === false && !enabled.has(rawName)) continue;
			const normalized = normalizeMcpServer(def);
			if (normalized) servers[rawName] = normalized;
		}
	}
	return servers;
}

function ensureMcpBridgeConfig(cwd: string) {
	const targetCwd = cwd || process.cwd();
	if (MCP_BRIDGE.path && MCP_BRIDGE.cwd === targetCwd) return MCP_BRIDGE.path;

	const servers = buildMcpBridgeServers(targetCwd);
	const serialized = `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
	try {
		fs.mkdirSync(path.dirname(MCP_BRIDGE_CONFIG), { recursive: true });
		let current = "";
		try {
			current = fs.readFileSync(MCP_BRIDGE_CONFIG, "utf8");
		} catch {}
		if (current !== serialized) {
			fs.writeFileSync(MCP_BRIDGE_CONFIG, serialized, { mode: 0o600 });
		}
	} catch {
		return "";
	}

	const namespaces = new Map();
	for (const rawName of Object.keys(servers)) {
		const namespace = sanitizeMcpPart(rawName);
		if (!namespaces.has(namespace)) namespaces.set(namespace, rawName);
	}
	MCP_BRIDGE.path = MCP_BRIDGE_CONFIG;
	MCP_BRIDGE.cwd = targetCwd;
	MCP_BRIDGE.servers = servers;
	MCP_BRIDGE.namespaces = namespaces;
	return MCP_BRIDGE_CONFIG;
}

function escapeRegExp(value: unknown) {
	return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripCodeNonCode(code: string) {
	let out = "";
	let quote: string | null = null;
	for (let i = 0; i < code.length; i += 1) {
		const ch = code[i];
		const next = code[i + 1];
		if (quote) {
			if (ch === "\\") {
				out += "  ";
				i += 1;
			} else {
				if (ch === quote) quote = null;
				out += " ";
			}
			continue;
		}
		if ((ch === '"' || ch === "'") && code[i + 1] === ch && code[i + 2] === ch) {
			const triple = ch.repeat(3);
			i += 3;
			while (i < code.length && code.slice(i, i + 3) !== triple) {
				if (code[i] === "\\") i += 1;
				i += 1;
			}
			i += 2;
			out += " ";
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			out += " ";
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < code.length && code[i] !== "\n") i += 1;
			out += "\n";
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
			i += 1;
			out += " ";
			continue;
		}
		if (ch === "#") {
			while (i < code.length && code[i] !== "\n") i += 1;
			out += "\n";
			continue;
		}
		out += ch;
	}
	return out;
}

type McpCall = { server: string; tool: string };
type McpOutcome = McpCall & { text: string };

function dedupeMcpCalls<T extends McpCall>(calls: T[]): T[] {
	const seen = new Set();
	return calls.filter((call) => {
		const key = `${call.server}\u0000${call.tool}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

function detectEvalMcpCalls(code: string, cwd: string) {
	if (!ensureMcpBridgeConfig(cwd) || typeof code !== "string") return [];
	const clean = stripCodeNonCode(code);
	const calls: McpCall[] = [];
	for (const [namespace, server] of MCP_BRIDGE.namespaces) {
		const pattern = new RegExp(
			`(^|[^A-Za-z0-9_$])${escapeRegExp(namespace)}\\s*(?:\\?\\.|\\.)\\s*(?:([A-Za-z_$][A-Za-z0-9_$]*)|\\[\\s*["']([^"']+)["']\\s*\\])\\s*(?:\\?\\.)?\\(`,
			"g",
		);
		let match;
		while ((match = pattern.exec(clean))) {
			const tool = match[2] || match[3];
			if (tool) calls.push({ server, tool });
			if (calls.length >= 50) break;
		}
	}
	for (const tokenPattern of [
		/\btool\s*\.\s*(mcp__[A-Za-z0-9_]+)\s*\(/g,
		/\btool\s*\[\s*["'](mcp__[A-Za-z0-9_]+)["']\s*\]\s*\(/g,
	]) {
		let tokenMatch;
		while ((tokenMatch = tokenPattern.exec(clean))) {
			const call = parseMountedMcpToken(tokenMatch[1]);
			if (call) calls.push(call);
		}
	}
	return dedupeMcpCalls(calls);
}

function parseMountedMcpToken(token: string): McpCall | null {
	if (!token.startsWith("mcp__")) return null;
	const rest = token.slice(5);
	const namespaces = [...MCP_BRIDGE.namespaces.keys()].sort((a, b) => b.length - a.length);
	for (const namespace of namespaces) {
		if (rest === namespace || !rest.startsWith(`${namespace}_`)) continue;
		const tool = rest.slice(namespace.length + 1).replace(/^_+/, "");
		const server = MCP_BRIDGE.namespaces.get(namespace);
		if (tool && server) return { server, tool };
	}
	return null;
}

function detectBashMcpCalls(command: string, cwd: string) {
	if (!ensureMcpBridgeConfig(cwd) || typeof command !== "string") return [];
	const calls: McpCall[] = [];
	const pattern = /\bmcp__([A-Za-z0-9_]+)/g;
	let match;
	while ((match = pattern.exec(command))) {
		const call = parseMountedMcpToken(`mcp__${match[1]}`);
		if (call) calls.push(call);
	}
	return dedupeMcpCalls(calls);
}

type ToolResultEvent = {
	isError?: boolean;
	content?: unknown;
	details?: {
		cells?: Array<{
			status?: string;
			exitCode?: unknown;
			output?: string;
			error?: string;
			statusEvents?: Array<{ op?: string }>;
		}>;
		toolCommands?: Array<{
			exitCode?: unknown;
			mode?: string;
			inner?: { serverName?: unknown; mcpToolName?: unknown };
		}>;
	};
};

function parseEvalMcpOp(op: string, cwd: string) {
	if (!ensureMcpBridgeConfig(cwd)) return null;
	const text = String(op || "");
	if (text.startsWith("mcp__")) return parseMountedMcpToken(text);
	const dot = text.indexOf(".");
	if (dot <= 0) return null;
	const server = MCP_BRIDGE.namespaces.get(text.slice(0, dot));
	if (!server) return null;
	return { server, tool: text.slice(dot + 1) };
}

function detectEvalMcpOutcomes(event: ToolResultEvent, cwd: string) {
	if (!ensureMcpBridgeConfig(cwd)) return [];
	const text = toolResultText(event);
	const outcomes: McpOutcome[] = [];
	const cells = event?.details?.cells;
	if (Array.isArray(cells)) {
		for (const cell of cells) {
			const ops = Array.isArray(cell?.statusEvents)
				? cell.statusEvents
					.map((statusEvent: { op?: string }) => statusEvent?.op)
					.filter((op): op is string => typeof op === "string" && op.length > 0)
				: [];
			if (ops.length === 0) continue;
			const cellText = [cell.output, cell.error, text].filter((value) => typeof value === "string" && value).join("\n");
			const exitCode = Number(cell.exitCode);
			const failed = String(cell.status || "").toLowerCase() !== "complete"
				|| (Number.isFinite(exitCode) && exitCode !== 0)
				|| (event.isError === true && !cell.status);
			if (!failed || !MCP_FAILURE_RE.test(cellText)) continue;
			for (const op of ops) {
				const target = parseEvalMcpOp(op, cwd);
				if (target) outcomes.push({ ...target, text: cellText });
			}
		}
	}
	if (outcomes.length === 0 && event.isError === true) {
		const match = /MCP failure:\s*([^\s]+)\s+([^\s]+)/i.exec(text);
		if (match) {
			const rawName = Object.prototype.hasOwnProperty.call(MCP_BRIDGE.servers, match[1])
				? match[1]
				: MCP_BRIDGE.namespaces.get(match[1]);
			if (rawName) outcomes.push({ server: rawName, tool: match[2], text });
		}
	}
	return dedupeMcpCalls(outcomes);
}

function detectBashMcpOutcomes(event: ToolResultEvent) {
	const commands = event?.details?.toolCommands;
	if (!Array.isArray(commands)) return [];
	const text = toolResultText(event);
	const outcomes: McpOutcome[] = [];
	for (const command of commands) {
		const inner = command?.inner;
		if (!inner || typeof inner !== "object") continue;
		const server = String(inner.serverName || "").trim();
		if (!server) continue;
		const tool = String(inner.mcpToolName || "").trim();
		const exitCode = Number(command.exitCode);
		const failed = event.isError === true
			|| command.mode === "reject"
			|| (Number.isFinite(exitCode) && exitCode !== 0);
		if (failed) outcomes.push({ server, tool, text });
	}
	return dedupeMcpCalls(outcomes);
}

function findEccRoot() {
	const configured = (process.env.ECC_ROOT || "").trim();
	if (configured) return configured;

	const candidates: string[] = [];
	try {
		// Bun adds import.meta.dir; the ES2022 lib type does not declare it.
		candidates.push(path.resolve((import.meta as ImportMeta & { dir: string }).dir, "..", "..", "ecc-install.json"));
	} catch {}
	candidates.push(path.join(os.homedir(), ".omp", "agent", "ecc-install.json"));

	for (const manifestPath of candidates) {
		try {
			const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
			if (manifest && typeof manifest.source === "string" && manifest.source.trim()) {
				return manifest.source.trim();
			}
		} catch {}
	}
	return null;
}

type HookEntry = {
	event: string;
	matcher: string | null;
	command: string;
	timeout: number;
	async: boolean;
	id: string;
};

function loadHookEntries(root: string): HookEntry[] {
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

function hookEnvironment(root: string, cwd: string, eventName?: string) {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		CLAUDE_PLUGIN_ROOT: root,
		CLAUDE_PROJECT_DIR: cwd,
		ECC_PLUGIN_ROOT: root,
	};
	if (eventName) env.CLAUDE_HOOK_EVENT_NAME = eventName;

	const bridge = ensureMcpBridgeConfig(cwd);
	if (bridge) {
		const existing = String(process.env.ECC_MCP_CONFIG_PATH || "")
			.split(path.delimiter)
			.map((entry) => entry.trim())
			.filter(Boolean);
		if (!existing.includes(bridge)) existing.unshift(bridge);
		env.ECC_MCP_CONFIG_PATH = existing.join(path.delimiter);
	}
	return env;
}

type HookRunResult = {
	stdout: string;
	stderr: string;
	code: number | null;
	timedOut: boolean;
	skipped?: boolean;
};

function runHook(
	hook: HookEntry,
	payload: unknown,
	root: string,
	cwd: string,
	timeoutSeconds: number,
): Promise<HookRunResult> {
	const parsed = parseCommand(hook.command);
	if (!parsed) {
		return Promise.resolve({ stdout: "", stderr: "", code: 0, timedOut: false, skipped: true });
	}
	const seconds = timeoutSeconds > 0 ? timeoutSeconds : hook.timeout || DEFAULT_TIMEOUT_S;
	const timeoutMs = Math.max(1000, seconds * 1000);

	return new Promise<HookRunResult>((resolve) => {
		let child;
		try {
			child = spawn(NODE, ["-e", parsed.bootstrap, ...parsed.args], {
				cwd,
				env: hookEnvironment(root, cwd, hook.event),
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (error) {
			resolve({ stdout: "", stderr: error instanceof Error ? error.message : String(error), code: null, timedOut: false });
			return;
		}

		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (result) => {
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
		child.on("error", (error) => {
			finish({ stdout, stderr: `${stderr}${error.message}`, code: null, timedOut: false });
		});
		child.on("close", (code) => {
			finish({ stdout, stderr, code, timedOut: false });
		});
		try {
			child.stdin.end(JSON.stringify(payload));
		} catch {}
	});
}

function fireAndForget(hook: HookEntry, payload: unknown, root: string, cwd: string) {
	const parsed = parseCommand(hook.command);
	if (!parsed) return;
	try {
		const child = spawn(NODE, ["-e", parsed.bootstrap, ...parsed.args], {
			cwd,
			env: hookEnvironment(root, cwd, hook.event),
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
		child.on("error", () => clearTimeout(timer));
		child.unref();
		try {
			child.stdin.end(JSON.stringify(payload));
		} catch {}
	} catch {}
}

// Side-effect Stop hooks are spawned detached so they can outlive OMP, but we
// wait up to `waitSeconds` for fast ones to finish. Unlike `runHook`, a timeout
// unrefs the child instead of killing it: the hook finishes in the background.
function runStopSideEffect(
	hook: HookEntry,
	payload: unknown,
	root: string,
	cwd: string,
	waitSeconds: number,
): Promise<{ code: number | null; timedOut: boolean; error?: string }> {
	const parsed = parseCommand(hook.command);
	if (!parsed) return Promise.resolve({ code: 0, timedOut: false });
	const waitMs = waitSeconds > 0 ? waitSeconds * 1000 : 0;

	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(NODE, ["-e", parsed.bootstrap, ...parsed.args], {
				cwd,
				env: hookEnvironment(root, cwd, hook.event),
				windowsHide: true,
				detached: true,
				stdio: ["pipe", "ignore", "ignore"],
			});
		} catch (error) {
			resolve({ code: null, timedOut: false, error: error instanceof Error ? error.message : String(error) });
			return;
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
		child.on("error", (error) => finish({ code: null, timedOut: false, error: error.message }));
		child.on("close", (code) => finish({ code, timedOut: false }));
		try {
			child.stdin.on("error", () => {});
			child.stdin.end(JSON.stringify(payload));
		} catch {}
	});
}

function parseHookJson(stdout: unknown) {
	const text = String(stdout || "").trim();
	if (!text.startsWith("{")) return null;
	try {
		const parsed = JSON.parse(text);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

function claudeToolInput(toolName, input) {
	const value = input && typeof input === "object" ? input : {};
	switch (String(toolName || "").toLowerCase()) {
		case "write":
			return { file_path: value.path ?? value.file_path, content: value.content };
		case "edit":
		case "multi_edit":
			return {
				file_path: value.path ?? value.file_path,
				old_string: value.old_string ?? value.oldString,
				new_string: value.new_string ?? value.newString,
				replace_all: value.replace_all ?? value.replaceAll,
			};
		case "read":
			return {
				file_path: value.path ?? value.file_path,
				offset: value.offset,
				limit: value.limit,
			};
		case "bash":
			return { command: value.command, timeout: value.timeout, description: value.description };
		case "grep":
			return { pattern: value.pattern, path: value.path, glob: value.glob };
		case "glob":
			return { pattern: value.pattern, path: value.path };
		case "todo":
			return { todos: value.todos ?? value.items };
		default:
			return value;
	}
}

function toolResultText(event) {
	const content = event?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((block) => block && block.type === "text" && typeof block.text === "string")
			.map((block) => block.text)
			.join("\n");
	}
	return "";
}

function claudeToolResponse(event) {
	const text = toolResultText(event);
	const details = event?.details && typeof event.details === "object" ? event.details : {};
	if (String(event?.toolName || "").toLowerCase() === "bash") {
		return {
			stdout: text,
			stderr: "",
			interrupted: false,
			isImage: false,
			...(details && typeof details === "object" ? details : {}),
		};
	}
	return { content: text, isError: event?.isError === true, ...details };
}

function skillReadId(event) {
	if (String(event?.toolName || "").toLowerCase() !== "read") return null;
	const raw = event?.input?.path;
	if (typeof raw !== "string") return null;
	const match = /^skill:\/\/(.+)$/i.exec(raw.trim());
	if (!match) return null;
	const withoutSelector = match[1].replace(/:(?:raw|\d+(?:-\d+)?)$/i, "");
	const withoutQuery = withoutSelector.split(/[?#]/)[0];
	if (!withoutQuery || withoutQuery.endsWith("/")) return null;
	const segments = withoutQuery.split("/").filter(Boolean);
	if (segments.length === 0) return null;

	// A bare skill URL resolves to SKILL.md for read; a subpath read is not an
	// invocation. `resolvedPath` distinguishes a namespaced bare skill
	// (`skill://namespace/name`) from a file inside a bare skill.
	const resolved = typeof event?.details?.resolvedPath === "string" ? event.details.resolvedPath : "";
	const resolvedIsSkillFile = /(?:^|[\\/])SKILL\.md$/i.test(resolved);
	if (segments.length === 1) {
		return resolved && !resolvedIsSkillFile ? null : segments[0];
	}
	if (segments[segments.length - 1].toLowerCase() === "skill.md") {
		return segments.slice(0, -1).join("/");
	}
	if (segments.length === 2 && resolvedIsSkillFile) {
		return segments.join("/");
	}
	return null;
}

function matchesTool(entry, claudeName) {
	if (!entry.matcher) return true;
	try {
		return new RegExp(entry.matcher).test(claudeName);
	} catch {
		return entry.matcher === claudeName;
	}
}

function evaluatePreToolResult(result) {
	if (result.code === 2) {
		return { block: true, reason: result.stderr.trim() || "Blocked by ECC hook" };
	}
	const json = parseHookJson(result.stdout);
	if (!json) return {};
	const specific = json.hookSpecificOutput && typeof json.hookSpecificOutput === "object"
		? json.hookSpecificOutput
		: {};
	if (specific.permissionDecision === "deny") {
		return {
			block: true,
			reason: specific.permissionDecisionReason || json.reason || result.stderr.trim() || "Denied by ECC hook",
		};
	}
	if (json.decision === "deny" || json.decision === "block") {
		return { block: true, reason: json.reason || result.stderr.trim() || "Blocked by ECC hook" };
	}
	const context = specific.additionalContext || json.additionalContext;
	return typeof context === "string" && context.trim() ? { context: context.trim() } : {};
}

function evaluatePostToolResult(result) {
	const contexts: string[] = [];
	if (result.code === 2 && result.stderr.trim()) contexts.push(result.stderr.trim());
	const json = parseHookJson(result.stdout);
	if (json) {
		const specific = json.hookSpecificOutput && typeof json.hookSpecificOutput === "object"
			? json.hookSpecificOutput
			: {};
		if (json.decision === "block" && typeof json.reason === "string" && json.reason.trim()) {
			contexts.push(json.reason.trim());
		}
		const context = specific.additionalContext || json.additionalContext;
		if (typeof context === "string" && context.trim()) contexts.push(context.trim());
	}
	return contexts;
}

function evaluateStopResult(result) {
	if (result.code === 2) {
		return { block: true, reason: result.stderr.trim() || "Blocked by ECC hook" };
	}
	const json = parseHookJson(result.stdout);
	if (!json) return {};
	if (json.decision === "block") {
		return { block: true, reason: json.reason || result.stderr.trim() || "Blocked by ECC hook" };
	}
	const specific = json.hookSpecificOutput && typeof json.hookSpecificOutput === "object"
		? json.hookSpecificOutput
		: {};
	if (specific.permissionDecision === "deny") {
		return { block: true, reason: specific.permissionDecisionReason || "Denied by ECC hook" };
	}
	const context = specific.additionalContext || json.additionalContext;
	return typeof context === "string" && context.trim() ? { context: context.trim() } : {};
}

function claudeUsage(usage) {
	if (!usage || typeof usage !== "object") return undefined;
	return {
		input_tokens: Number(usage.input) || 0,
		output_tokens: Number(usage.output) || 0,
		cache_creation_input_tokens: Number(usage.cacheWrite) || 0,
		cache_read_input_tokens: Number(usage.cacheRead) || 0,
	};
}

function claudeTranscriptContent(message) {
	const blocks: Array<Record<string, unknown>> = [];
	for (const block of Array.isArray(message?.content) ? message.content : []) {
		if (block?.type === "text" && typeof block.text === "string") {
			blocks.push({ type: "text", text: block.text });
		} else if (block?.type === "toolCall") {
			blocks.push({
				type: "tool_use",
				id: block.id,
				name: CLAUDE_TOOL_NAMES[String(block.name || "").toLowerCase()] || block.name,
				input: block.arguments,
			});
		}
	}
	return blocks;
}

function appendTranscript(file, entry) {
	try {
		fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
	} catch {}
}

export default function eccHookAdapter(pi) {
	const root = findEccRoot();
	const log = (level, message) => {
		try {
			const logger = pi.logger;
			if (logger && typeof logger[level] === "function") logger[level](`[ecc-hooks] ${message}`);
			else if (level === "error") console.error(`[ecc-hooks] ${message}`);
		} catch {}
	};

	if (!root) {
		log("warn", "ECC checkout not found; hooks are disabled. Set ECC_ROOT or re-run install-omp.js.");
		return;
	}

	let entries: HookEntry[];
	try {
		entries = loadHookEntries(root);
	} catch (error) {
		log("error", `cannot load hooks/hooks.json: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}

	const byEvent = new Map<string, HookEntry[]>();
	for (const entry of entries) {
		if (!byEvent.has(entry.event)) byEvent.set(entry.event, []);
		byEvent.get(entry.event)?.push(entry);
	}

	type SkillRuntime = {
		record?: (payload: unknown) => void;
		enabled: boolean;
	};
	let skillRuntimePromise: Promise<SkillRuntime> | null = null;
	const loadSkillRuntime = () => {
		if (!skillRuntimePromise) {
			skillRuntimePromise = (async (): Promise<SkillRuntime> => {
				const trackerUrl = pathToFileURL(path.join(root, "scripts", "hooks", "skill-run-tracker.js")).href;
				const flagsUrl = pathToFileURL(path.join(root, "scripts", "lib", "hook-flags.js")).href;
				const [trackerModule, flagsModule] = await Promise.all([import(trackerUrl), import(flagsUrl)]);
				const tracker = trackerModule as {
					run?: (payload: unknown) => void;
					default?: { run?: (payload: unknown) => void };
				};
				const record = typeof tracker.run === "function" ? tracker.run : tracker.default?.run;
				const flags = flagsModule as {
					isHookEnabled?: (
						id: string,
						options: { profiles: string; env: NodeJS.ProcessEnv },
					) => boolean;
					default?: {
						isHookEnabled?: (
							id: string,
							options: { profiles: string; env: NodeJS.ProcessEnv },
						) => boolean;
					};
				};
				const isHookEnabled =
					typeof flags.isHookEnabled === "function" ? flags.isHookEnabled : flags.default?.isHookEnabled;
				if (typeof record !== "function" || typeof isHookEnabled !== "function") {
					throw new Error("skill-run-tracker.js or hook-flags.js is incomplete");
				}
				const enabled =
					isHookEnabled("post:skill:track", {
						profiles: "standard,strict",
						env: { ...process.env, CLAUDE_PLUGIN_ROOT: root },
					}) && process.env.ECC_DRY_RUN !== "1";
				return { record, enabled };
			})().catch((error) => {
				log("warn", `skill tracking disabled: ${error instanceof Error ? error.message : String(error)}`);
				return { enabled: false };
			});
		}
		return skillRuntimePromise;
	};

	const sessionState = {
		id: "",
		transcriptPath: "",
		cwd: "",
		pendingContext: [] as string[],
		lastAssistantText: "",
		stopHookActive: false,
		messageCounter: 0,
	};

	const basePayload = (ctx, hookEventName) => {
		try {
			if (!sessionState.id) sessionState.id = String(ctx.sessionManager?.getSessionId?.() || "");
		} catch {}
		if (!sessionState.transcriptPath) {
			const id = sessionState.id || `omp-${process.pid}`;
			sessionState.transcriptPath = path.join(
				os.homedir(),
				".omp",
				"agent",
				"ecc-transcripts",
				`${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`,
			);
			try {
				fs.mkdirSync(path.dirname(sessionState.transcriptPath), { recursive: true });
				if (!fs.existsSync(sessionState.transcriptPath)) {
					fs.writeFileSync(
						sessionState.transcriptPath,
						`${JSON.stringify({
							type: "session",
							sessionId: id,
							cwd: ctx.cwd || process.cwd(),
							timestamp: new Date().toISOString(),
						})}\n`,
					);
				}
			} catch {}
		}
		sessionState.cwd = ctx.cwd || process.cwd();
		return {
			session_id: sessionState.id || `omp-${process.pid}`,
			transcript_path: sessionState.transcriptPath || "",
			cwd: sessionState.cwd,
			permission_mode: "default",
			hook_event_name: hookEventName,
		};
	};

	const runEventHooks = async (
		eventName: string,
		payload: unknown,
		ctx: unknown,
		options: { toolName?: string; timeoutSeconds?: number } = {},
	) => {
		const matching = (byEvent.get(eventName) || []).filter((entry) =>
			options.toolName === undefined ? true : matchesTool(entry, options.toolName),
		);
		const results = await Promise.all(
			matching.map(async (entry) => {
				if (entry.async) {
					fireAndForget(entry, payload, root, sessionState.cwd);
					return { entry, result: null };
				}
				const result = await runHook(entry, payload, root, sessionState.cwd, options.timeoutSeconds ?? 0);
				if (result.timedOut) log("warn", `${entry.id} timed out`);
				return { entry, result };
			}),
		);
		return results.filter((item) => item.result);
	};

	// Only the MCP health hook understands synthetic `mcp__*` payloads. Do not
	// replay an eval/bash call through every PreToolUse/PostToolUseFailure hook.
	const runMcpHealthHooks = async (eventName: string, payload: Record<string, unknown>, toolName: string) => {
		const hookId = eventName === "PreToolUse" ? "pre:mcp-health-check" : "post:mcp-health-check";
		const matching = (byEvent.get(eventName) || []).filter(
			(entry) => entry.id === hookId && matchesTool(entry, toolName),
		);
		const results = await Promise.all(
			matching.map(async (entry) => {
				if (entry.async) {
					fireAndForget(entry, payload, root, sessionState.cwd);
					return { entry, result: null };
				}
				const result = await runHook(entry, payload, root, sessionState.cwd, 0);
				if (result.timedOut) log("warn", `${entry.id} timed out`);
				return { entry, result };
			}),
		);
		return results.filter((item) => item.result);
	};

	const refreshSessionIdentity = (ctx, options: { force?: boolean } = {}) => {
		let id = "";
		try {
			id = String(ctx.sessionManager?.getSessionId?.() || "");
		} catch {}
		if (!id) return;
		const changed = id !== sessionState.id;
		if (changed) {
			sessionState.id = id;
			sessionState.transcriptPath = "";
		}
		if (changed || options.force) {
			sessionState.pendingContext = [];
			sessionState.lastAssistantText = "";
			sessionState.stopHookActive = false;
		}
	};

	const sessionHasHistory = (ctx) => {
		try {
			const branch = ctx.sessionManager?.getBranch?.();
			if (!Array.isArray(branch)) return false;
			const historyTypes = new Set(["message", "custom_message", "compaction", "branch_summary"]);
			return branch.some((entry) => historyTypes.has(String(entry?.type || "")));
		} catch {
			return false;
		}
	};

	const eccSessionStartSource = (event, fallback: string) => {
		const raw = String(event?.source ?? event?.reason ?? "").trim().toLowerCase();
		if (raw === "startup" || raw === "resume" || raw === "clear" || raw === "compact") return raw;
		if (raw === "start") return "startup";
		if (raw === "switch" || raw === "branch" || raw === "tree") return "resume";
		return fallback;
	};

	const runSessionStart = async (source: string, ctx, event = undefined) => {
		MCP_BRIDGE.path = "";
		MCP_BRIDGE.cwd = "";
		MCP_BRIDGE.servers = {};
		MCP_BRIDGE.namespaces = new Map();
		const payload = {
			...basePayload(ctx, "SessionStart"),
			source: eccSessionStartSource(event, source),
		};
		const results = await runEventHooks("SessionStart", payload, ctx);
		for (const { result } of results) {
			if (!result) continue;
			const json = parseHookJson(result.stdout);
			const specific = json?.hookSpecificOutput && typeof json.hookSpecificOutput === "object"
				? json.hookSpecificOutput
				: {};
			const context = specific.additionalContext || json?.additionalContext;
			if (typeof context === "string" && context.trim()) {
				sessionState.pendingContext.push(context.trim());
			} else if (!json && result.stdout.trim()) {
				sessionState.pendingContext.push(result.stdout.trim());
			}
		}
	};

	const trackSkillRead = async (event, ctx) => {
		const skill = skillReadId(event);
		if (!skill) return;
		try {
			const runtime = await loadSkillRuntime();
			if (!runtime.enabled || typeof runtime.record !== "function") return;
			runtime.record({
				...basePayload(ctx, event.isError ? "PostToolUseFailure" : "PostToolUse"),
				tool_name: "Skill",
				tool_input: { skill },
				tool_response: { content: toolResultText(event), isError: event.isError === true },
				tool_use_id: event.toolCallId,
			});
		} catch (error) {
			log("debug", `skill tracking failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	pi.on("assistant_message", (event) => {
		const content = event?.message?.content;
		if (!Array.isArray(content)) return;
		const text = content
			.filter((block) => block && block.type === "text" && typeof block.text === "string")
			.map((block) => block.text)
			.join("\n");
		if (text) sessionState.lastAssistantText = text;
		const blocks = claudeTranscriptContent(event.message);
		if (blocks.length > 0 && sessionState.transcriptPath) {
			sessionState.messageCounter += 1;
			appendTranscript(sessionState.transcriptPath, {
				type: "assistant",
				sessionId: sessionState.id,
				cwd: sessionState.cwd,
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					id: event.message?.responseId || `omp-${Date.now()}-${sessionState.messageCounter}`,
					model: event.message?.model,
					usage: claudeUsage(event.message?.usage),
					content: blocks,
				},
			});
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		const tool = String(event.toolName || "").toLowerCase();
		const claudeName = CLAUDE_TOOL_NAMES[tool] || String(event.toolName || "");
		const payload = {
			...basePayload(ctx, "PreToolUse"),
			tool_name: claudeName,
			tool_input: claudeToolInput(event.toolName, event.input),
			tool_use_id: event.toolCallId,
		};
		const mcpCalls: McpCall[] = [];
		if (tool === "eval" && typeof event.input?.code === "string") {
			mcpCalls.push(...detectEvalMcpCalls(event.input.code, sessionState.cwd));
		} else if (tool === "bash" && typeof event.input?.command === "string") {
			mcpCalls.push(...detectBashMcpCalls(event.input.command, sessionState.cwd));
		}

		const results = await runEventHooks("PreToolUse", payload, ctx, { toolName: claudeName });
		const contexts: string[] = [];
		for (const { result } of results) {
			if (!result) continue;
			const outcome = evaluatePreToolResult(result);
			if (outcome.block) return { block: true, reason: outcome.reason };
			if (outcome.context) contexts.push(outcome.context);
		}

		// A single eval cell can name several namespaces. Probe each server once;
		// ECC's per-tool message is only informational for a health check.
		const probedServers = new Set<string>();
		for (const call of mcpCalls) {
			if (!call.server || probedServers.has(call.server)) continue;
			probedServers.add(call.server);
			const mcpToolName = `mcp__${call.server}__${call.tool || "tool"}`;
			const mcpPayload = {
				...basePayload(ctx, "PreToolUse"),
				tool_name: mcpToolName,
				tool_input: {},
				tool_use_id: event.toolCallId,
			};
			const mcpResults = await runMcpHealthHooks("PreToolUse", mcpPayload, mcpToolName);
			for (const { result } of mcpResults) {
				if (!result) continue;
				const outcome = evaluatePreToolResult(result);
				if (outcome.block) return { block: true, reason: outcome.reason };
				if (outcome.context) contexts.push(outcome.context);
			}
		}

		if (contexts.length > 0) return { additionalContext: contexts.join("\n\n") };
	});

	pi.on("tool_result", async (event, ctx) => {
		const claudeName = CLAUDE_TOOL_NAMES[String(event.toolName || "").toLowerCase()] || String(event.toolName || "");
		const eventName = event.isError ? "PostToolUseFailure" : "PostToolUse";
		const payload = {
			...basePayload(ctx, eventName),
			tool_name: claudeName,
			tool_input: claudeToolInput(event.toolName, event.input),
			tool_response: claudeToolResponse(event),
			tool_use_id: event.toolCallId,
		};
		if (sessionState.transcriptPath) {
			appendTranscript(sessionState.transcriptPath, {
				type: "user",
				sessionId: sessionState.id,
				cwd: sessionState.cwd,
				timestamp: new Date().toISOString(),
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: event.toolCallId,
							content: [{ type: "text", text: toolResultText(event) }],
							is_error: event.isError === true,
						},
					],
				},
			});
		}
		await trackSkillRead(event, ctx);
		const results = await runEventHooks(eventName, payload, ctx, { toolName: claudeName });
		const contexts: string[] = [];
		for (const { result } of results) contexts.push(...evaluatePostToolResult(result));

		const mcpOutcomes = [
			...detectEvalMcpOutcomes(event, sessionState.cwd),
			...detectBashMcpOutcomes(event),
		];
		const reported = new Set<string>();
		for (const outcome of mcpOutcomes) {
			if (!outcome.server) continue;
			const key = `${outcome.server}\u0000${outcome.tool || ""}`;
			if (reported.has(key)) continue;
			reported.add(key);
			const mcpToolName = `mcp__${outcome.server}__${outcome.tool || "tool"}`;
			const output = outcome.text || toolResultText(event);
			const mcpPayload = {
				...basePayload(ctx, "PostToolUseFailure"),
				tool_name: mcpToolName,
				tool_input: {},
				tool_response: { content: output, isError: true },
				tool_output: { output, stderr: output },
				tool_use_id: event.toolCallId,
			};
			const mcpResults = await runMcpHealthHooks("PostToolUseFailure", mcpPayload, mcpToolName);
			for (const { result } of mcpResults) {
				if (!result) continue;
				contexts.push(...evaluatePostToolResult(result));
			}
		}

		if (contexts.length > 0) return { additionalContext: contexts.join("\n\n") };
	});

	pi.on("input", async (event, ctx) => {
		const payload = {
			...basePayload(ctx, "UserPromptSubmit"),
			prompt: event.text,
			user_prompt: event.text,
		};
		if (sessionState.transcriptPath && typeof event.text === "string") {
			appendTranscript(sessionState.transcriptPath, {
				type: "user",
				sessionId: sessionState.id,
				cwd: sessionState.cwd,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: [{ type: "text", text: event.text }] },
			});
		}
		const results = await runEventHooks("UserPromptSubmit", payload, ctx);
		for (const { result } of results) {
			if (!result) continue;
			const json = parseHookJson(result.stdout);
			const blocked = result.code === 2
				|| (json && json.decision === "block")
				|| (json?.hookSpecificOutput && json.hookSpecificOutput.permissionDecision === "deny");
			if (blocked) {
				const reason = json?.reason
					|| json?.hookSpecificOutput?.permissionDecisionReason
					|| result.stderr.trim()
					|| "Blocked by ECC hook";
				try {
					ctx.ui?.notify?.(reason, "warning");
				} catch {}
				return { handled: true };
			}
			const specific = json?.hookSpecificOutput && typeof json.hookSpecificOutput === "object"
				? json.hookSpecificOutput
				: {};
			const context = specific.additionalContext || json?.additionalContext;
			if (typeof context === "string" && context.trim()) sessionState.pendingContext.push(context.trim());
		}
	});

	pi.on("before_agent_start", () => {
		if (sessionState.pendingContext.length === 0) return;
		const content = sessionState.pendingContext.join("\n\n");
		sessionState.pendingContext = [];
		return {
			message: {
				customType: "ecc-session-context",
				content,
				display: false,
			},
		};
	});

	pi.on("session_start", async (event, ctx) => {
		await runSessionStart(sessionHasHistory(ctx) ? "resume" : "startup", ctx, event);
	});

	pi.on("session_switch", async (_event, ctx) => {
		refreshSessionIdentity(ctx);
		await runSessionStart("resume", ctx);
	});

	pi.on("session_clear", async (_event, ctx) => {
		refreshSessionIdentity(ctx, { force: true });
		await runSessionStart("clear", ctx);
	});

	pi.on("session_compact", async (_event, ctx) => {
		refreshSessionIdentity(ctx, { force: true });
		await runSessionStart("compact", ctx);
	});

	pi.on("session_branch", async (_event, ctx) => {
		refreshSessionIdentity(ctx);
		await runSessionStart("resume", ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		refreshSessionIdentity(ctx);
		await runSessionStart("resume", ctx);
	});

	pi.on("session_before_compact", async (_event, ctx) => {
		const payload = {
			...basePayload(ctx, "PreCompact"),
			trigger: "auto",
			custom_instructions: "",
		};
		await runEventHooks("PreCompact", payload, ctx, { timeoutSeconds: 25 });
	});

	pi.on("session_stop", async (_event, ctx) => {
		const payload = {
			...basePayload(ctx, "Stop"),
			stop_hook_active: sessionState.stopHookActive,
			last_assistant_message: sessionState.lastAssistantText,
		};
		sessionState.stopHookActive = false;

		const matching = (byEvent.get("Stop") || []).slice();
		const blocking = matching.filter((entry) => STOP_BLOCKING_HOOKS[entry.id] && !entry.async);
		const sideEffects = matching.filter((entry) => !STOP_BLOCKING_HOOKS[entry.id]);

		const sideEffectRuns = Promise.all(
			sideEffects.map((entry) =>
				runStopSideEffect(entry, payload, root, sessionState.cwd, STOP_SIDE_EFFECT_BUDGET_S),
			),
		);
		const decisionRuns = Promise.all(
			blocking.map(async (entry) => ({
				entry,
				result: await runHook(entry, payload, root, sessionState.cwd, 20),
			})),
		);
		const [results, sideResults] = await Promise.all([decisionRuns, sideEffectRuns]);
		for (const item of sideResults) {
			if (item.timedOut) {
				log("debug", `Stop side effect still running in background after ${STOP_SIDE_EFFECT_BUDGET_S}s`);
			} else if (item.error) {
				log("debug", `Stop side effect failed to start: ${item.error}`);
			}
		}
		const contexts: string[] = [];
		for (const { result } of results) {
			if (!result) continue;
			const outcome = evaluateStopResult(result);
			if (outcome.block) {
				sessionState.stopHookActive = true;
				return { decision: "block", reason: outcome.reason };
			}
			if (outcome.context) contexts.push(outcome.context);
		}
		if (contexts.length > 0) return { continue: true, additionalContext: contexts.join("\n\n") };
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const payload = {
			...basePayload(ctx, "SessionEnd"),
			reason: "other",
		};
		for (const entry of byEvent.get("SessionEnd") || []) {
			fireAndForget(entry, payload, root, sessionState.cwd);
		}
	});
}
