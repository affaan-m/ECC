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
 * Tool names and inputs are translated to the Claude shape ECC scripts expect,
 * and hook `hookSpecificOutput.updatedInput` rewrites are carried back to omp
 * as a tool_call `input` replacement (omp revalidates it against the tool
 * schema). Commands run as `node -e <bootstrap> ...`, exactly as Claude Code
 * would run them, with CLAUDE_PLUGIN_ROOT pointing at the ECC checkout.
 *
 * The ECC checkout is resolved from ECC_ROOT, then the install receipt
 * (~/.omp/agent/ecc-install.json) written by the omp-home install target.
 *
 * Module layout (omp discovers every .ts/.js file under hooks/pre/ as a hook
 * factory, so each sibling exports a no-op default factory to stay invisible
 * to the hook lane):
 *
 *   mcp-bridge.ts   trusted-source MCP bridge config (per-session temp file)
 *   mcp-detect.ts   MCP call/outcome detection in eval code and tool results
 *   hook-runner.ts  hooks.json loading + EPIPE-safe hook subprocess execution
 *   translate.ts    omp events <-> Claude hook-contract shapes
 *   session.ts      immutable session state + private transcript management
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	cleanupMcpBridge,
	ensureMcpBridge,
	invalidateMcpBridge,
	removeLegacyBridgeFile,
	resetMcpBridge,
	type McpBridgeState,
} from "./mcp-bridge.ts";
import {
	detectBashMcpCalls,
	detectBashMcpOutcomes,
	detectEvalMcpCalls,
	detectEvalMcpOutcomes,
	type McpCall,
	type McpOutcome,
	type ToolResultEvent,
} from "./mcp-detect.ts";
import {
	STOP_BLOCKING_HOOKS,
	STOP_SIDE_EFFECT_BUDGET_S,
	fireAndForget,
	loadHookEntries,
	runHook,
	runStopSideEffect,
	type HookEntry,
} from "./hook-runner.ts";
import {
	CLAUDE_TOOL_NAMES,
	claudeInputToOmpInput,
	claudeToolInput,
	claudeToolResponse,
	claudeTranscriptContent,
	claudeUsage,
	evaluatePostToolResult,
	evaluatePreToolResult,
	evaluateSessionStartContexts,
	evaluateStopResult,
	evaluateUserPromptBlock,
	matchesTool,
	parseHookJson,
	skillReadId,
	toolResultText,
} from "./translate.ts";
import {
	appendTranscript,
	buildToolResultTranscriptEntry,
	createSessionState,
	ensureTranscriptFile,
	establishSessionIdentity,
	refreshSessionIdentity,
	safeSessionId,
	transcriptPathFor,
	type SessionState,
} from "./session.ts";

type SkillRuntime = {
	record?: (payload: unknown) => void;
	enabled: boolean;
};

// Stable container for the adapter's per-session machinery. `session` and
// `bridge` are the only mutable fields, and they are only ever REBOUND to
// freshly built replacement objects (never mutated in place), per the
// repository immutability rule. `skillRuntimePromise` memoizes the lazy
// skill-tracking module load; `byEvent` is built once at startup and never
// changes afterwards.
type HookRuntime = {
	root: string;
	log: (level: string, message: string) => void;
	byEvent: Map<string, HookEntry[]>;
	session: SessionState;
	bridge: McpBridgeState;
	skillRuntimePromise: Promise<SkillRuntime> | null;
};

const HISTORY_ENTRY_TYPES = {
	message: true,
	custom_message: true,
	compaction: true,
	branch_summary: true,
};

function errorMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error);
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

function createLogger(pi) {
	return (level: string, message: string) => {
		try {
			const logger = pi.logger;
			if (logger && typeof logger[level] === "function") logger[level](`[ecc-hooks] ${message}`);
			else if (level === "error") console.error(`[ecc-hooks] ${message}`);
		} catch {}
	};
}

function groupEntriesByEvent(entries: HookEntry[]) {
	const byEvent = new Map<string, HookEntry[]>();
	for (const entry of entries) {
		if (!byEvent.has(entry.event)) byEvent.set(entry.event, []);
		byEvent.get(entry.event)?.push(entry);
	}
	return byEvent;
}

function ensureBridge(rt: HookRuntime, cwd: string): McpBridgeState {
	rt.bridge = ensureMcpBridge(cwd, rt.bridge);
	return rt.bridge;
}

function transcriptErrorLogger(rt: HookRuntime) {
	return (file: string, error: unknown) => rt.log("warn", `transcript write failed: ${file}: ${errorMessage(error)}`);
}

function basePayload(rt: HookRuntime, ctx: unknown, hookEventName: string) {
	rt.session = establishSessionIdentity(rt.session, safeSessionId(ctx));
	const cwd = (ctx as { cwd?: string } | null | undefined)?.cwd || process.cwd();
	if (!rt.session.transcriptPath) {
		const id = rt.session.id || `omp-${process.pid}`;
		const transcriptPath = transcriptPathFor(id);
		try {
			ensureTranscriptFile(transcriptPath, {
				type: "session",
				sessionId: id,
				cwd,
				timestamp: new Date().toISOString(),
			});
		} catch (error) {
			rt.log("warn", `transcript unavailable: ${transcriptPath}: ${errorMessage(error)}`);
		}
		rt.session = { ...rt.session, transcriptPath };
	}
	rt.session = { ...rt.session, cwd };
	return {
		session_id: rt.session.id || `omp-${process.pid}`,
		transcript_path: rt.session.transcriptPath || "",
		cwd,
		permission_mode: "default",
		hook_event_name: hookEventName,
	};
}

async function runEventHooks(
	rt: HookRuntime,
	eventName: string,
	payload: unknown,
	options: { toolName?: string; timeoutSeconds?: number } = {},
) {
	const bridgePath = ensureBridge(rt, rt.session.cwd).path;
	const onStreamError = (message: string) => rt.log("warn", message);
	const matching = (rt.byEvent.get(eventName) || []).filter((entry) =>
		options.toolName === undefined ? true : matchesTool(entry, options.toolName),
	);
	const results = await Promise.all(
		matching.map(async (entry) => {
			if (entry.async) {
				fireAndForget(entry, payload, rt.root, rt.session.cwd, { bridgePath, onStreamError });
				return { entry, result: null };
			}
			const result = await runHook(entry, payload, rt.root, rt.session.cwd, options.timeoutSeconds ?? 0, { bridgePath, onStreamError });
			if (result.timedOut) rt.log("warn", `${entry.id} timed out`);
			return { entry, result };
		}),
	);
	return results.filter((item) => item.result);
}

// Only the MCP health hook understands synthetic `mcp__*` payloads. Do not
// replay an eval/bash call through every PreToolUse/PostToolUseFailure hook.
async function runMcpHealthHooks(rt: HookRuntime, eventName: string, payload: Record<string, unknown>, toolName: string) {
	const bridgePath = ensureBridge(rt, rt.session.cwd).path;
	const onStreamError = (message: string) => rt.log("warn", message);
	const hookId = eventName === "PreToolUse" ? "pre:mcp-health-check" : "post:mcp-health-check";
	const matching = (rt.byEvent.get(eventName) || []).filter(
		(entry) => entry.id === hookId && matchesTool(entry, toolName),
	);
	const results = await Promise.all(
		matching.map(async (entry) => {
			if (entry.async) {
				fireAndForget(entry, payload, rt.root, rt.session.cwd, { bridgePath, onStreamError });
				return { entry, result: null };
			}
			const result = await runHook(entry, payload, rt.root, rt.session.cwd, 0, { bridgePath, onStreamError });
			if (result.timedOut) rt.log("warn", `${entry.id} timed out`);
			return { entry, result };
		}),
	);
	return results.filter((item) => item.result);
}

async function probeMcpHealthChecks(rt: HookRuntime, ctx: unknown, toolCallId: unknown, mcpCalls: McpCall[]) {
	// A single eval cell can name several namespaces. Probe each server once;
	// ECC's per-tool message is only informational for a health check.
	const contexts: string[] = [];
	const probedServers = new Set<string>();
	for (const call of mcpCalls) {
		if (!call.server || probedServers.has(call.server)) continue;
		probedServers.add(call.server);
		const mcpToolName = `mcp__${call.server}__${call.tool || "tool"}`;
		const mcpPayload = {
			...basePayload(rt, ctx, "PreToolUse"),
			tool_name: mcpToolName,
			tool_input: {},
			tool_use_id: toolCallId,
		};
		const mcpResults = await runMcpHealthHooks(rt, "PreToolUse", mcpPayload, mcpToolName);
		for (const { result } of mcpResults) {
			if (!result) continue;
			const outcome = evaluatePreToolResult(result);
			if (outcome.block) return { block: true, reason: outcome.reason, contexts };
			if (outcome.context) contexts.push(outcome.context);
		}
	}
	return { contexts };
}

async function runMcpOutcomeChecks(
	rt: HookRuntime,
	ctx: unknown,
	event: ToolResultEvent & { toolCallId?: unknown },
	mcpOutcomes: McpOutcome[],
) {
	const contexts: string[] = [];
	const reported = new Set<string>();
	for (const outcome of mcpOutcomes) {
		if (!outcome.server) continue;
		const key = `${outcome.server}\u0000${outcome.tool || ""}`;
		if (reported.has(key)) continue;
		reported.add(key);
		const mcpToolName = `mcp__${outcome.server}__${outcome.tool || "tool"}`;
		const output = outcome.text || toolResultText(event);
		const mcpPayload = {
			...basePayload(rt, ctx, "PostToolUseFailure"),
			tool_name: mcpToolName,
			tool_input: {},
			tool_response: { content: output, isError: true },
			tool_output: { output, stderr: output },
			tool_use_id: event.toolCallId,
		};
		const mcpResults = await runMcpHealthHooks(rt, "PostToolUseFailure", mcpPayload, mcpToolName);
		for (const { result } of mcpResults) {
			if (!result) continue;
			contexts.push(...evaluatePostToolResult(result));
		}
	}
	return contexts;
}

function mcpCallsFromEvent(
	event: { toolName?: unknown; input?: { code?: unknown; command?: unknown } },
	bridge: McpBridgeState,
): McpCall[] {
	const tool = String(event.toolName || "").toLowerCase();
	if (tool === "eval" && typeof event.input?.code === "string") {
		return detectEvalMcpCalls(event.input.code, bridge);
	}
	if (tool === "bash" && typeof event.input?.command === "string") {
		return detectBashMcpCalls(event.input.command, bridge);
	}
	return [];
}

function loadSkillRuntime(rt: HookRuntime): Promise<SkillRuntime> {
	if (rt.skillRuntimePromise) return rt.skillRuntimePromise;
	rt.skillRuntimePromise = (async (): Promise<SkillRuntime> => {
		const trackerUrl = pathToFileURL(path.join(rt.root, "scripts", "hooks", "skill-run-tracker.js")).href;
		const flagsUrl = pathToFileURL(path.join(rt.root, "scripts", "lib", "hook-flags.js")).href;
		const [trackerModule, flagsModule] = await Promise.all([import(trackerUrl), import(flagsUrl)]);
		const tracker = trackerModule as {
			run?: (payload: unknown) => void;
			default?: { run?: (payload: unknown) => void };
		};
		const record = typeof tracker.run === "function" ? tracker.run : tracker.default?.run;
		const flags = flagsModule as {
			isHookEnabled?: (id: string, options: { profiles: string; env: NodeJS.ProcessEnv }) => boolean;
			default?: {
				isHookEnabled?: (id: string, options: { profiles: string; env: NodeJS.ProcessEnv }) => boolean;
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
				env: { ...process.env, CLAUDE_PLUGIN_ROOT: rt.root },
			}) && process.env.ECC_DRY_RUN !== "1";
		return { record, enabled };
	})().catch((error) => {
		rt.log("warn", `skill tracking disabled: ${errorMessage(error)}`);
		return { enabled: false };
	});
	return rt.skillRuntimePromise;
}

async function trackSkillRead(rt: HookRuntime, event: unknown, ctx: unknown) {
	const skill = skillReadId(event);
	if (!skill) return;
	try {
		const runtime = await loadSkillRuntime(rt);
		if (!runtime.enabled || typeof runtime.record !== "function") return;
		const typedEvent = (event || {}) as { isError?: unknown; toolCallId?: unknown };
		runtime.record({
			...basePayload(rt, ctx, typedEvent.isError ? "PostToolUseFailure" : "PostToolUse"),
			tool_name: "Skill",
			tool_input: { skill },
			tool_response: { content: toolResultText(event), isError: typedEvent.isError === true },
			tool_use_id: typedEvent.toolCallId,
		});
	} catch (error) {
		rt.log("debug", `skill tracking failed: ${errorMessage(error)}`);
	}
}

function eccSessionStartSource(event: unknown, fallback: string) {
	const typed = (event || {}) as { source?: unknown; reason?: unknown };
	const raw = String(typed.source ?? typed.reason ?? "").trim().toLowerCase();
	if (raw === "startup" || raw === "resume" || raw === "clear" || raw === "compact") return raw;
	if (raw === "start") return "startup";
	if (raw === "switch" || raw === "branch" || raw === "tree") return "resume";
	return fallback;
}

async function runSessionStart(rt: HookRuntime, source: string, ctx: unknown, event?: unknown) {
	rt.bridge = invalidateMcpBridge(rt.bridge);
	const payload = {
		...basePayload(rt, ctx, "SessionStart"),
		source: eccSessionStartSource(event, source),
	};
	const results = await runEventHooks(rt, "SessionStart", payload);
	rt.session = { ...rt.session, pendingContext: evaluateSessionStartContexts(results) };
}

function refreshIdentity(rt: HookRuntime, ctx: unknown, force = false) {
	rt.session = refreshSessionIdentity(rt.session, safeSessionId(ctx), force);
}

function sessionHasHistory(ctx: unknown) {
	try {
		const manager = (ctx as { sessionManager?: { getBranch?: () => unknown } } | null | undefined)?.sessionManager;
		const branch = manager?.getBranch?.();
		if (!Array.isArray(branch)) return false;
		return branch.some((entry) => HISTORY_ENTRY_TYPES[String((entry as { type?: unknown } | null | undefined)?.type || "")] === true);
	} catch {
		return false;
	}
}

function registerAssistantMessage(pi, rt: HookRuntime) {
	pi.on("assistant_message", (event) => {
		const content = event?.message?.content;
		if (!Array.isArray(content)) return;
		const text = content
			.filter((block) => block && block.type === "text" && typeof block.text === "string")
			.map((block) => block.text)
			.join("\n");
		if (text) rt.session = { ...rt.session, lastAssistantText: text };
		const blocks = claudeTranscriptContent(event.message);
		if (blocks.length > 0 && rt.session.transcriptPath) {
			rt.session = { ...rt.session, messageCounter: rt.session.messageCounter + 1 };
			appendTranscript(rt.session.transcriptPath, {
				type: "assistant",
				sessionId: rt.session.id,
				cwd: rt.session.cwd,
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					id: event.message?.responseId || `omp-${Date.now()}-${rt.session.messageCounter}`,
					model: event.message?.model,
					usage: claudeUsage(event.message?.usage),
					content: blocks,
				},
			}, transcriptErrorLogger(rt));
		}
	});
}

function registerToolCall(pi, rt: HookRuntime) {
	pi.on("tool_call", async (event, ctx) => {
		const claudeName = CLAUDE_TOOL_NAMES[String(event.toolName || "").toLowerCase()] || String(event.toolName || "");
		const payload = {
			...basePayload(rt, ctx, "PreToolUse"),
			tool_name: claudeName,
			tool_input: claudeToolInput(event.toolName, event.input),
			tool_use_id: event.toolCallId,
		};
		const mcpCalls = mcpCallsFromEvent(event, ensureBridge(rt, rt.session.cwd));

		const contexts: string[] = [];
		let updatedInput: Record<string, unknown> | undefined;
		const results = await runEventHooks(rt, "PreToolUse", payload, { toolName: claudeName });
		for (const { result } of results) {
			if (!result) continue;
			const outcome = evaluatePreToolResult(result);
			if (outcome.block) return { block: true, reason: outcome.reason };
			if (outcome.context) contexts.push(outcome.context);
			if (outcome.updatedInput && !updatedInput) updatedInput = outcome.updatedInput;
		}

		const probe = await probeMcpHealthChecks(rt, ctx, event.toolCallId, mcpCalls);
		if (probe.block) return { block: true, reason: probe.reason };
		contexts.push(...probe.contexts);

		// ECC hooks can rewrite the tool input (the Bash dispatcher moves dev
		// servers into tmux through hookSpecificOutput.updatedInput). omp
		// accepts an `input` replacement from a tool_call handler and
		// revalidates it against the tool schema before the call is scheduled,
		// displayed, and approved.
		if (updatedInput) {
			const replacement = claudeInputToOmpInput(claudeName, updatedInput);
			return contexts.length > 0
				? { input: replacement, additionalContext: contexts.join("\n\n") }
				: { input: replacement };
		}
		if (contexts.length > 0) return { additionalContext: contexts.join("\n\n") };
	});
}

function registerToolResult(pi, rt: HookRuntime) {
	pi.on("tool_result", async (event, ctx) => {
		const claudeName = CLAUDE_TOOL_NAMES[String(event.toolName || "").toLowerCase()] || String(event.toolName || "");
		const eventName = event.isError ? "PostToolUseFailure" : "PostToolUse";
		const payload = {
			...basePayload(rt, ctx, eventName),
			tool_name: claudeName,
			tool_input: claudeToolInput(event.toolName, event.input),
			tool_response: claudeToolResponse(event),
			tool_use_id: event.toolCallId,
		};
		if (rt.session.transcriptPath) {
			appendTranscript(
				rt.session.transcriptPath,
				buildToolResultTranscriptEntry(event, rt.session, toolResultText(event)),
				transcriptErrorLogger(rt),
			);
		}
		await trackSkillRead(rt, event, ctx);
		const results = await runEventHooks(rt, eventName, payload, { toolName: claudeName });
		const contexts: string[] = [];
		for (const { result } of results) contexts.push(...evaluatePostToolResult(result));

		const mcpOutcomes = [
			...detectEvalMcpOutcomes(event, ensureBridge(rt, rt.session.cwd)),
			...detectBashMcpOutcomes(event),
		];
		contexts.push(...await runMcpOutcomeChecks(rt, ctx, event, mcpOutcomes));

		if (contexts.length > 0) return { additionalContext: contexts.join("\n\n") };
	});
}

function registerUserPrompt(pi, rt: HookRuntime) {
	pi.on("input", async (event, ctx) => {
		const payload = {
			...basePayload(rt, ctx, "UserPromptSubmit"),
			prompt: event.text,
			user_prompt: event.text,
		};
		if (rt.session.transcriptPath && typeof event.text === "string") {
			appendTranscript(rt.session.transcriptPath, {
				type: "user",
				sessionId: rt.session.id,
				cwd: rt.session.cwd,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: [{ type: "text", text: event.text }] },
			}, transcriptErrorLogger(rt));
		}
		const results = await runEventHooks(rt, "UserPromptSubmit", payload);
		for (const { result } of results) {
			if (!result) continue;
			const blocked = evaluateUserPromptBlock(result);
			if (blocked) {
				try {
					ctx?.ui?.notify?.(blocked.reason, "warning");
				} catch {}
				return { handled: true };
			}
			const json = parseHookJson(result.stdout);
			const specific = json?.hookSpecificOutput && typeof json.hookSpecificOutput === "object"
				? json.hookSpecificOutput
				: {};
			const context = specific.additionalContext || json?.additionalContext;
			if (typeof context === "string" && context.trim()) {
				rt.session = { ...rt.session, pendingContext: [...rt.session.pendingContext, context.trim()] };
			}
		}
	});
}

function registerBeforeAgentStart(pi, rt: HookRuntime) {
	pi.on("before_agent_start", () => {
		if (rt.session.pendingContext.length === 0) return;
		const content = rt.session.pendingContext.join("\n\n");
		rt.session = { ...rt.session, pendingContext: [] };
		return {
			message: {
				customType: "ecc-session-context",
				content,
				display: false,
			},
		};
	});
}

function registerSessionLifecycle(pi, rt: HookRuntime) {
	pi.on("session_start", async (event, ctx) => {
		await runSessionStart(rt, sessionHasHistory(ctx) ? "resume" : "startup", ctx, event);
	});
	pi.on("session_switch", async (_event, ctx) => {
		refreshIdentity(rt, ctx);
		await runSessionStart(rt, "resume", ctx);
	});
	pi.on("session_clear", async (_event, ctx) => {
		refreshIdentity(rt, ctx, true);
		await runSessionStart(rt, "clear", ctx);
	});
	pi.on("session_compact", async (_event, ctx) => {
		refreshIdentity(rt, ctx, true);
		await runSessionStart(rt, "compact", ctx);
	});
	pi.on("session_branch", async (_event, ctx) => {
		refreshIdentity(rt, ctx);
		await runSessionStart(rt, "resume", ctx);
	});
	pi.on("session_tree", async (_event, ctx) => {
		refreshIdentity(rt, ctx);
		await runSessionStart(rt, "resume", ctx);
	});
	pi.on("session_before_compact", async (_event, ctx) => {
		const payload = {
			...basePayload(rt, ctx, "PreCompact"),
			trigger: "auto",
			custom_instructions: "",
		};
		await runEventHooks(rt, "PreCompact", payload, { timeoutSeconds: 25 });
	});
}

function registerStop(pi, rt: HookRuntime) {
	pi.on("session_stop", async (_event, ctx) => {
		const payload = {
			...basePayload(rt, ctx, "Stop"),
			stop_hook_active: rt.session.stopHookActive,
			last_assistant_message: rt.session.lastAssistantText,
		};
		rt.session = { ...rt.session, stopHookActive: false };

		const matching = (rt.byEvent.get("Stop") || []).slice();
		const blocking = matching.filter((entry) => STOP_BLOCKING_HOOKS[entry.id] && !entry.async);
		const sideEffects = matching.filter((entry) => !STOP_BLOCKING_HOOKS[entry.id]);
		const options = {
			bridgePath: ensureBridge(rt, rt.session.cwd).path,
			onStreamError: (message: string) => rt.log("warn", message),
		};

		const [results, sideResults] = await Promise.all([
			Promise.all(blocking.map(async (entry) => ({
				entry,
				result: await runHook(entry, payload, rt.root, rt.session.cwd, 20, options),
			}))),
			Promise.all(sideEffects.map((entry) =>
				runStopSideEffect(entry, payload, rt.root, rt.session.cwd, STOP_SIDE_EFFECT_BUDGET_S, options),
			)),
		]);
		for (const item of sideResults) {
			if (item.timedOut) {
				rt.log("debug", `Stop side effect still running in background after ${STOP_SIDE_EFFECT_BUDGET_S}s`);
			} else if (item.error) {
				rt.log("debug", `Stop side effect failed to start: ${item.error}`);
			}
		}
		const contexts: string[] = [];
		for (const { result } of results) {
			if (!result) continue;
			const outcome = evaluateStopResult(result);
			if (outcome.block) {
				rt.session = { ...rt.session, stopHookActive: true };
				return { decision: "block", reason: outcome.reason };
			}
			if (outcome.context) contexts.push(outcome.context);
		}
		if (contexts.length > 0) return { continue: true, additionalContext: contexts.join("\n\n") };
	});
}

function registerShutdown(pi, rt: HookRuntime) {
	pi.on("session_shutdown", async (_event, ctx) => {
		const payload = {
			...basePayload(rt, ctx, "SessionEnd"),
			reason: "other",
		};
		const options = {
			bridgePath: ensureBridge(rt, rt.session.cwd).path,
			onStreamError: (message: string) => rt.log("warn", message),
		};
		for (const entry of rt.byEvent.get("SessionEnd") || []) {
			fireAndForget(entry, payload, rt.root, rt.session.cwd, options);
		}
		// Per-session bridge files live in a private temp dir; remove them
		// (best effort) so expanded credentials never outlive the session.
		cleanupMcpBridge(rt.bridge);
	});
}

function registerEccHandlers(pi, rt: HookRuntime) {
	registerAssistantMessage(pi, rt);
	registerToolCall(pi, rt);
	registerToolResult(pi, rt);
	registerUserPrompt(pi, rt);
	registerBeforeAgentStart(pi, rt);
	registerSessionLifecycle(pi, rt);
	registerStop(pi, rt);
	registerShutdown(pi, rt);
}

export default function eccHookAdapter(pi) {
	const root = findEccRoot();
	const log = createLogger(pi);
	if (!root) {
		log("warn", "ECC checkout not found; hooks are disabled. Set ECC_ROOT to a valid ECC checkout, or re-run the omp installer: ./install.sh --target omp --profile minimal --trust --enable-hooks");
		return;
	}

	let entries: HookEntry[];
	try {
		entries = loadHookEntries(root);
	} catch (error) {
		log("error", `cannot load hooks/hooks.json: ${errorMessage(error)}. The install receipt may be stale: set ECC_ROOT to a valid ECC checkout or re-run ./install.sh --target omp --profile minimal --trust --enable-hooks.`);
		return;
	}

	removeLegacyBridgeFile();
	const rt: HookRuntime = {
		root,
		log,
		byEvent: groupEntriesByEvent(entries),
		session: createSessionState(),
		bridge: resetMcpBridge(),
		skillRuntimePromise: null,
	};
	registerEccHandlers(pi, rt);
}