/**
 * MCP call/outcome detection for the ECC omp hook adapter.
 *
 * Detects MCP usage in omp eval code (`server.tool(...)`, bracket form, and
 * `tool["mcp__server__tool"](...)` mounted tokens) and in bash commands, and
 * synthesizes failure outcomes from tool_result events so ECC's MCP health
 * hook can probe the named servers. Namespaces come from the MCP bridge
 * state; quoted member-access keys survive `stripCodeNonCode` so the
 * bracket form is not lost before detection runs.
 */

import type { McpBridgeState } from "./mcp-bridge.ts";
import { toolResultText } from "./translate.ts";

const MCP_FAILURE_RE =
	/MCP failure|MCP error|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|connection (?:failed|lost|reset|closed)|timed? out|transport/i;

function escapeRegExp(value: unknown) {
	return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A quoted string directly after an identifier, `.`/`?.`, or `[` is a member
// access key (`tool["mcp__x"]`, `ns["tool"]`); masking it would hide the call
// from the bracket-form detectors. Other quoted strings stay masked.
const MEMBER_KEY_PREV_RE = /[A-Za-z0-9_$.\[]/;

function isMemberKeyPosition(code: string, quoteIndex: number) {
	for (let i = quoteIndex - 1; i >= 0; i -= 1) {
		const ch = code[i];
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
		return MEMBER_KEY_PREV_RE.test(ch);
	}
	return false;
}

function findClosingQuote(code: string, start: number) {
	const quote = code[start];
	for (let i = start + 1; i < code.length; i += 1) {
		if (code[i] === "\\") {
			i += 1;
			continue;
		}
		if (code[i] === quote) return i;
	}
	return -1;
}

function tripleQuoteEnd(code: string, start: number) {
	const triple = code[start].repeat(3);
	let i = start + 3;
	while (i < code.length && code.slice(i, i + 3) !== triple) {
		if (code[i] === "\\") i += 1;
		i += 1;
	}
	return i + 2;
}

function blockCommentEnd(code: string, start: number) {
	let i = start + 2;
	while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
	return i + 1;
}

function skipToLineEnd(code: string, from: number) {
	let i = from;
	while (i < code.length && code[i] !== "\n") i += 1;
	return i;
}

// Keeps a quoted member-access key (`tool["mcp__x"]`, `ns["tool"]`) so
// bracket-form calls survive detection; ordinary strings stay masked.
function keepMemberKey(code: string, start: number) {
	if (!isMemberKeyPosition(code, start)) return null;
	const closing = findClosingQuote(code, start);
	if (closing <= start) return null;
	return { text: code.slice(start, closing + 1), end: closing };
}

export function stripCodeNonCode(code: string) {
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
		if ((ch === '"' || ch === "'") && next === ch && code[i + 2] === ch) {
			i = tripleQuoteEnd(code, i);
			out += " ";
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			const kept = ch === "`" ? null : keepMemberKey(code, i);
			if (kept) {
				out += kept.text;
				i = kept.end;
				continue;
			}
			quote = ch;
			out += " ";
			continue;
		}
		if ((ch === "/" && next === "/") || ch === "#") {
			i = skipToLineEnd(code, i);
			out += "\n";
			continue;
		}
		if (ch === "/" && next === "*") {
			i = blockCommentEnd(code, i);
			out += " ";
			continue;
		}
		out += ch;
	}
	return out;
}

export type McpCall = { server: string; tool: string };
export type McpOutcome = McpCall & { text: string };

export function dedupeMcpCalls<T extends McpCall>(calls: T[]): T[] {
	const seen = new Set();
	return calls.filter((call) => {
		const key = `${call.server}\u0000${call.tool}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export function detectEvalMcpCalls(code: string, bridge: McpBridgeState) {
	if (!bridge?.path || typeof code !== "string") return [];
	const clean = stripCodeNonCode(code);
	const calls: McpCall[] = [];
	for (const [namespace, server] of bridge.namespaces) {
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
			const call = parseMountedMcpToken(tokenMatch[1], bridge);
			if (call) calls.push(call);
		}
	}
	return dedupeMcpCalls(calls);
}

export function parseMountedMcpToken(token: string, bridge: McpBridgeState): McpCall | null {
	if (!token.startsWith("mcp__")) return null;
	const rest = token.slice(5);
	const namespaces = [...bridge.namespaces.keys()].sort((a, b) => b.length - a.length);
	for (const namespace of namespaces) {
		if (rest === namespace || !rest.startsWith(`${namespace}_`)) continue;
		const tool = rest.slice(namespace.length + 1).replace(/^_+/, "");
		const server = bridge.namespaces.get(namespace);
		if (tool && server) return { server, tool };
	}
	return null;
}

export function detectBashMcpCalls(command: string, bridge: McpBridgeState) {
	if (!bridge?.path || typeof command !== "string") return [];
	const calls: McpCall[] = [];
	const pattern = /\bmcp__([A-Za-z0-9_]+)/g;
	let match;
	while ((match = pattern.exec(command))) {
		const call = parseMountedMcpToken(`mcp__${match[1]}`, bridge);
		if (call) calls.push(call);
	}
	return dedupeMcpCalls(calls);
}

export type ToolResultEvent = {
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

export function parseEvalMcpOp(op: string, bridge: McpBridgeState) {
	if (!bridge?.path) return null;
	const text = String(op || "");
	if (text.startsWith("mcp__")) return parseMountedMcpToken(text, bridge);
	const dot = text.indexOf(".");
	if (dot <= 0) return null;
	const server = bridge.namespaces.get(text.slice(0, dot));
	if (!server) return null;
	return { server, tool: text.slice(dot + 1) };
}

export function detectEvalMcpOutcomes(event: ToolResultEvent, bridge: McpBridgeState) {
	if (!bridge?.path) return [];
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
				const target = parseEvalMcpOp(op, bridge);
				if (target) outcomes.push({ ...target, text: cellText });
			}
		}
	}
	if (outcomes.length === 0 && event.isError === true) {
		const match = /MCP failure:\s*([^\s]+)\s+([^\s]+)/i.exec(text);
		if (match) {
			const rawName = Object.prototype.hasOwnProperty.call(bridge.servers, match[1])
				? match[1]
				: bridge.namespaces.get(match[1]);
			if (rawName) outcomes.push({ server: rawName, tool: match[2], text });
		}
	}
	return dedupeMcpCalls(outcomes);
}

export function detectBashMcpOutcomes(event: ToolResultEvent) {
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

// omp discovers every .ts/.js file under hooks/pre/ as a hook factory and
// logs a load error when a module has no default export, so sibling modules
// export a no-op factory to stay invisible to the hook lane.
export default function mcpDetectModule(): void {}