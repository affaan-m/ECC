/**
 * Session state transitions and transcript management for the ECC omp hook
 * adapter.
 *
 * State updates are immutable: every transition returns a replacement
 * SessionState object; handlers rebind the reference instead of mutating the
 * old one (repository immutability rule, AGENTS.md).
 *
 * Transcripts hold prompts, assistant tool arguments, and tool results, so
 * the transcript directory is created 0700 and files 0600 — including for
 * paths that already exist from older adapter versions (default umask could
 * leave them group/world readable). Write failures are reported through the
 * caller's logger instead of being swallowed silently.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SessionState = {
	id: string;
	transcriptPath: string;
	cwd: string;
	pendingContext: string[];
	lastAssistantText: string;
	stopHookActive: boolean;
	messageCounter: number;
};

export function createSessionState(): SessionState {
	return {
		id: "",
		transcriptPath: "",
		cwd: "",
		pendingContext: [],
		lastAssistantText: "",
		stopHookActive: false,
		messageCounter: 0,
	};
}

export function safeSessionId(ctx: unknown) {
	try {
		const manager = (ctx as { sessionManager?: { getSessionId?: () => unknown } } | null | undefined)?.sessionManager;
		return String(manager?.getSessionId?.() || "");
	} catch {
		return "";
	}
}

// First identity wins (omp may not expose an id yet at startup).
export function establishSessionIdentity(state: SessionState, id: string): SessionState {
	if (!id || state.id) return state;
	return { ...state, id };
}

// Session switch/clear/compact: a changed id resets the transcript and (with
// `force`) all per-session accumulations. Returns the same object when
// nothing changed.
export function refreshSessionIdentity(state: SessionState, id: string, force = false): SessionState {
	if (!id) return state;
	const changed = id !== state.id;
	if (!changed && !force) return state;
	return {
		...state,
		id: changed ? id : state.id,
		transcriptPath: changed ? "" : state.transcriptPath,
		pendingContext: changed || force ? [] : state.pendingContext,
		lastAssistantText: changed || force ? "" : state.lastAssistantText,
		stopHookActive: changed || force ? false : state.stopHookActive,
	};
}

export function transcriptPathFor(sessionId: string) {
	const id = sessionId || `omp-${process.pid}`;
	return path.join(
		os.homedir(),
		".omp",
		"agent",
		"ecc-transcripts",
		`${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`,
	);
}

export function ensureTranscriptFile(file: string, header: Record<string, unknown>) {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(dir, 0o700);
	} catch {}
	if (!fs.existsSync(file)) {
		fs.writeFileSync(file, `${JSON.stringify(header)}\n`, { mode: 0o600 });
	}
	try {
		// Tighten pre-existing paths (older adapter versions created them with
		// default umask permissions).
		fs.chmodSync(file, 0o600);
	} catch {}
}

export function appendTranscript(
	file: string,
	entry: unknown,
	onError?: (file: string, error: unknown) => void,
) {
	try {
		fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
	} catch (error) {
		// Never crash the session over a transcript write, but never swallow it
		// silently either: hooks receive this path as their conversation
		// history and would otherwise silently lose it.
		if (onError) {
			onError(file, error);
		} else {
			console.error(`[ecc-hooks] transcript write failed: ${file}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

export function buildToolResultTranscriptEntry(event: {
	toolCallId?: unknown;
	isError?: unknown;
}, state: Pick<SessionState, "id" | "cwd">, text: string) {
	return {
		type: "user",
		sessionId: state.id,
		cwd: state.cwd,
		timestamp: new Date().toISOString(),
		message: {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: event.toolCallId,
					content: [{ type: "text", text }],
					is_error: event.isError === true,
				},
			],
		},
	};
}

// omp discovers every .ts/.js file under hooks/pre/ as a hook factory and
// logs a load error when a module has no default export, so sibling modules
// export a no-op factory to stay invisible to the hook lane.
export default function sessionModule(): void {}