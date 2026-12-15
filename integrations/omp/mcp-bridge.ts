/**
 * MCP bridge for the ECC omp hook adapter.
 *
 * omp exposes MCP tools as eval namespaces (`server.tool(...)`) or as
 * `mcp__<server>_<tool>` bash commands, never as native `mcp__*` tool names.
 * ECC's MCP health hook only understands the native shape, so the adapter
 * generates a Claude-compatible MCP config and synthesizes the hook payloads
 * from the calls it can see.
 *
 * Trust model (security): ONLY home/global (user) MCP config sources are
 * bridged. Workspace-defined servers (cwd `.omp/mcp.json`, `.mcp.json`,
 * `.claude/.mcp.json`, opencode configs, ...) are never copied into the
 * bridge file: the health hook treats `ECC_MCP_CONFIG_PATH` as explicitly
 * trusted, so laundering workspace definitions through it would bypass the
 * health hook's workspace-trust check and could start a repository-defined
 * command without workspace probe consent.
 *
 * The bridge file is per-process and per-project, in a private temp dir
 * (0700 dir / 0600 file), and is removed at session shutdown (best effort).
 * Expanded `${VAR}` credentials therefore live only in that ephemeral file,
 * never in persistent storage. The legacy shared file written by older
 * adapter versions (`~/.omp/agent/ecc-mcp-servers.json`) is removed on load.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type McpBridgeState = {
	path: string;
	cwd: string;
	servers: Record<string, unknown>;
	namespaces: Map<string, string>;
	// Every bridge file this process has written, for shutdown cleanup.
	files: string[];
};

export function resetMcpBridge(): McpBridgeState {
	return { path: "", cwd: "", servers: {}, namespaces: new Map(), files: [] };
}

// Replace state with a blank bridge but keep the file list so shutdown still
// cleans up files written for previous cwds/sessions.
export function invalidateMcpBridge(state: McpBridgeState): McpBridgeState {
	return { ...state, path: "", cwd: "", servers: {}, namespaces: new Map() };
}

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

export type McpConfigSource = {
	file: string;
	// True only for home/global (user) sources. Workspace sources are listed
	// for completeness but must never reach the bridge file.
	trusted: boolean;
	opencode?: boolean;
};

export function mcpConfigSources(cwd: string): McpConfigSource[] {
	const explicitAgentDir = (process.env.PI_CODING_AGENT_DIR || "").trim();
	const profile = (process.env.OMP_PROFILE || process.env.PI_PROFILE || "").trim();
	const userAgentDir = explicitAgentDir
		|| (profile ? path.join(os.homedir(), ".omp", "profiles", profile, "agent") : path.join(os.homedir(), ".omp", "agent"));

	return [
		{ file: path.join(cwd, ".omp", "mcp.json"), trusted: false },
		{ file: path.join(cwd, ".omp", ".mcp.json"), trusted: false },
		{ file: path.join(userAgentDir, "mcp.json"), trusted: true },
		{ file: path.join(userAgentDir, ".mcp.json"), trusted: true },
		// Workspace configs below stay unbridged: the health hook trusts
		// ECC_MCP_CONFIG_PATH unconditionally, so workspace definitions must
		// not be laundered through it (see the trust model in the header).
		{ file: path.join(cwd, "mcp.json"), trusted: false },
		{ file: path.join(cwd, ".mcp.json"), trusted: false },
		{ file: path.join(cwd, ".claude", ".mcp.json"), trusted: false },
		{ file: path.join(cwd, ".claude", "mcp.json"), trusted: false },
		{ file: path.join(cwd, ".opencode", "opencode.jsonc"), trusted: false, opencode: true },
		{ file: path.join(cwd, ".opencode", "opencode.json"), trusted: false, opencode: true },
		{ file: path.join(cwd, "opencode.jsonc"), trusted: false, opencode: true },
		{ file: path.join(cwd, "opencode.json"), trusted: false, opencode: true },
	];
}

export function buildMcpBridgeServers(cwd: string) {
	const sources = mcpConfigSources(cwd);
	const disabled = new Set();
	const enabled = new Set();
	for (const source of sources) {
		if (!source.trusted) continue;
		const doc = readJsonLoose(source.file);
		if (!doc) continue;
		for (const name of Array.isArray(doc.disabledServers) ? doc.disabledServers : []) disabled.add(String(name));
		for (const name of Array.isArray(doc.enabledServers) ? doc.enabledServers : []) enabled.add(String(name));
	}

	const servers: Record<string, unknown> = {};
	for (const source of sources) {
		// SECURITY: bridge trusted (home/global) sources only. See the trust
		// model in the module header.
		if (!source.trusted) continue;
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

// Per-process, per-project bridge file inside a private temp dir. Two omp
// sessions in different workspaces can no longer overwrite each other's
// definitions, and the file never lives under a persistent home path.
export function bridgeFilePath(cwd: string) {
	const target = path.resolve(cwd || process.cwd());
	const hash = createHash("sha256").update(target).digest("hex").slice(0, 16);
	return path.join(os.tmpdir(), `ecc-mcp-bridge-${process.pid}`, `mcp-servers-${hash}.json`);
}

export function ensureMcpBridge(cwd: string, previous: McpBridgeState): McpBridgeState {
	const targetCwd = path.resolve(cwd || process.cwd());
	if (previous.path && previous.cwd === targetCwd) return previous;

	const servers = buildMcpBridgeServers(targetCwd);
	const serialized = `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
	const filePath = bridgeFilePath(targetCwd);
	try {
		const dir = path.dirname(filePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			fs.chmodSync(dir, 0o700);
		} catch {}
		let current = "";
		try {
			current = fs.readFileSync(filePath, "utf8");
		} catch {}
		if (current !== serialized) {
			fs.writeFileSync(filePath, serialized, { mode: 0o600 });
		}
		try {
			fs.chmodSync(filePath, 0o600);
		} catch {}
	} catch {
		// Keep the previous state; call sites degrade to "no bridge".
		return previous;
	}

	const namespaces = new Map();
	for (const rawName of Object.keys(servers)) {
		const namespace = sanitizeMcpPart(rawName);
		if (!namespaces.has(namespace)) namespaces.set(namespace, rawName);
	}
	const files = previous.files.includes(filePath) ? previous.files : [...previous.files, filePath];
	return { path: filePath, cwd: targetCwd, servers, namespaces, files };
}

// Best-effort removal of every bridge file this process wrote (session
// shutdown). Errors are ignored: cleanup must never break a session.
export function cleanupMcpBridge(state: McpBridgeState | null | undefined) {
	const dirs = new Set<string>();
	for (const file of state?.files || []) {
		try {
			fs.unlinkSync(file);
		} catch {}
		dirs.add(path.dirname(file));
	}
	for (const dir of dirs) {
		try {
			fs.rmdirSync(dir);
		} catch {}
	}
}

// Older adapter versions wrote a persistent shared bridge (with expanded
// credentials) to ~/.omp/agent/ecc-mcp-servers.json. Remove it once per
// process; ENOENT is the normal case and must not be reported.
export function removeLegacyBridgeFile() {
	try {
		fs.unlinkSync(path.join(os.homedir(), ".omp", "agent", "ecc-mcp-servers.json"));
	} catch {}
}

// omp discovers every .ts/.js file under hooks/pre/ as a hook factory and
// logs a load error when a module has no default export, so sibling modules
// export a no-op factory to stay invisible to the hook lane.
export default function mcpBridgeModule(): void {}