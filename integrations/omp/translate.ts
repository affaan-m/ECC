/**
 * Result translation for the ECC omp hook adapter: omp tool/lifecycle events
 * in, Claude hook-contract shapes out (tool names, tool inputs, hook stdout
 * evaluation, usage and transcript message shapes).
 */

export const CLAUDE_TOOL_NAMES = {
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

export function parseHookJson(stdout: unknown) {
	const text = String(stdout || "").trim();
	if (!text.startsWith("{")) return null;
	try {
		const parsed = JSON.parse(text);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

export function claudeToolInput(toolName: unknown, input: unknown) {
	const value = (input && typeof input === "object" ? input : {}) as Record<string, unknown>; // omp tool event payload; keys read below are type-checked per case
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

function definedEntries(entries: Record<string, unknown>) {
	return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

// Inverse of claudeToolInput for hookSpecificOutput.updatedInput passthrough:
// omp's tool_call handlers may return `input` to replace the arguments the
// tool executes with (omp revalidates it against the tool schema before the
// call is scheduled, displayed, and approved). Claude file_path maps back to
// omp path; bash/grep/glob/todo and unmapped tools share keys in both
// dialects, so they pass through with undefined values dropped.
export function claudeInputToOmpInput(claudeName: unknown, input: unknown) {
	const value = (input && typeof input === "object" ? input : {}) as Record<string, unknown>; // hook updatedInput payload; keys read below are type-checked per case
	switch (String(claudeName || "").toLowerCase()) {
		case "write":
			return definedEntries({ path: value.file_path ?? value.path, content: value.content });
		case "edit":
		case "multiedit":
			return definedEntries({
				path: value.file_path ?? value.path,
				old_string: value.old_string ?? value.oldString,
				new_string: value.new_string ?? value.newString,
				replace_all: value.replace_all ?? value.replaceAll,
			});
		case "read":
			return definedEntries({ path: value.file_path ?? value.path, offset: value.offset, limit: value.limit });
		default:
			return definedEntries({ ...value });
	}
}

export function toolResultText(event: unknown) {
	const content = (event as { content?: unknown } | null | undefined)?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((block) => block && block.type === "text" && typeof block.text === "string")
			.map((block) => block.text)
			.join("\n");
	}
	return "";
}

export function claudeToolResponse(event: unknown) {
	const typedEvent = (event || {}) as { toolName?: unknown; isError?: unknown; details?: unknown };
	const text = toolResultText(event);
	const details = typedEvent.details && typeof typedEvent.details === "object" ? typedEvent.details : {};
	if (String(typedEvent.toolName || "").toLowerCase() === "bash") {
		return {
			stdout: text,
			stderr: "",
			interrupted: false,
			isImage: false,
			...details,
		};
	}
	return { content: text, isError: typedEvent.isError === true, ...details };
}

export function skillReadId(event: unknown) {
	const typedEvent = (event || {}) as { toolName?: unknown; input?: unknown; details?: unknown };
	if (String(typedEvent.toolName || "").toLowerCase() !== "read") return null;
	const input = typedEvent.input && typeof typedEvent.input === "object" ? typedEvent.input as { path?: unknown } : {};
	const raw = input.path;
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
	const details = typedEvent.details && typeof typedEvent.details === "object" ? typedEvent.details as { resolvedPath?: unknown } : {};
	const resolved = typeof details.resolvedPath === "string" ? details.resolvedPath : "";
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

export function matchesTool(entry: { matcher: string | null }, claudeName: string) {
	if (!entry.matcher) return true;
	try {
		return new RegExp(entry.matcher).test(claudeName);
	} catch {
		return entry.matcher === claudeName;
	}
}

function hookSpecific(json: unknown): Record<string, unknown> {
	const specific = (json as { hookSpecificOutput?: unknown } | null | undefined)?.hookSpecificOutput;
	return specific && typeof specific === "object" ? specific as Record<string, unknown> : {};
}

function plainObject(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function evaluatePreToolResult(result: { code: number | null; stdout: unknown; stderr: string }) {
	if (result.code === 2) {
		return { block: true, reason: result.stderr.trim() || "Blocked by ECC hook" };
	}
	const json = parseHookJson(result.stdout) as Record<string, unknown> | null;
	if (!json) return {};
	const specific = hookSpecific(json);
	if (specific.permissionDecision === "deny") {
		return {
			block: true,
			reason: String(specific.permissionDecisionReason || json.reason || result.stderr.trim() || "Denied by ECC hook"),
		};
	}
	if (json.decision === "deny" || json.decision === "block") {
		return { block: true, reason: String(json.reason || result.stderr.trim() || "Blocked by ECC hook") };
	}
	const outcome: { context?: string; updatedInput?: Record<string, unknown> } = {};
	const context = specific.additionalContext || json.additionalContext;
	if (typeof context === "string" && context.trim()) outcome.context = context.trim();
	// ECC's Bash dispatcher rewrites dev-server commands through
	// hookSpecificOutput.updatedInput; the adapter carries it back to omp as a
	// tool_call `input` replacement (see claudeInputToOmpInput).
	const updatedInput = plainObject(specific.updatedInput) || plainObject(json.updatedInput);
	if (updatedInput) outcome.updatedInput = updatedInput;
	return outcome;
}

export function evaluatePostToolResult(result: { code: number | null; stdout: unknown; stderr: string }) {
	const contexts: string[] = [];
	if (result.code === 2 && result.stderr.trim()) contexts.push(result.stderr.trim());
	const json = parseHookJson(result.stdout) as Record<string, unknown> | null;
	if (json) {
		const specific = hookSpecific(json);
		if (json.decision === "block" && typeof json.reason === "string" && json.reason.trim()) {
			contexts.push(json.reason.trim());
		}
		const context = specific.additionalContext || json.additionalContext;
		if (typeof context === "string" && context.trim()) contexts.push(context.trim());
	}
	return contexts;
}

export function evaluateStopResult(result: { code: number | null; stdout: unknown; stderr: string }) {
	if (result.code === 2) {
		return { block: true, reason: result.stderr.trim() || "Blocked by ECC hook" };
	}
	const json = parseHookJson(result.stdout) as Record<string, unknown> | null;
	if (!json) return {};
	if (json.decision === "block") {
		return { block: true, reason: String(json.reason || result.stderr.trim() || "Blocked by ECC hook") };
	}
	const specific = hookSpecific(json);
	if (specific.permissionDecision === "deny") {
		return { block: true, reason: String(specific.permissionDecisionReason || "Denied by ECC hook") };
	}
	const context = specific.additionalContext || json.additionalContext;
	return typeof context === "string" && context.trim() ? { context: context.trim() } : {};
}

// UserPromptSubmit blocking evaluation. Returns null when the hook result is
// not a block, otherwise the reason omp should surface.
export function evaluateUserPromptBlock(result: { code: number | null; stdout: unknown; stderr: string }) {
	const json = parseHookJson(result.stdout) as Record<string, unknown> | null;
	const specific = hookSpecific(json);
	const blocked = result.code === 2
		|| (json && json.decision === "block")
		|| specific.permissionDecision === "deny";
	if (!blocked) return null;
	const reason = String(json?.reason
		|| specific.permissionDecisionReason
		|| result.stderr.trim()
		|| "Blocked by ECC hook");
	return { reason };
}

// SessionStart additionalContext collection (plain stdout counts too when the
// hook produced no JSON at all).
export function evaluateSessionStartContexts(results: Array<{ result: { stdout?: unknown } | null }>) {
	const contexts: string[] = [];
	for (const { result } of results) {
		if (!result) continue;
		const json = parseHookJson(result.stdout) as Record<string, unknown> | null;
		const specific = hookSpecific(json);
		const context = specific.additionalContext || json?.additionalContext;
		if (typeof context === "string" && context.trim()) {
			contexts.push(context.trim());
		} else if (!json && String(result.stdout || "").trim()) {
			contexts.push(String(result.stdout).trim());
		}
	}
	return contexts;
}

export function claudeUsage(usage: unknown) {
	if (!usage || typeof usage !== "object") return undefined;
	const typed = usage as { input?: unknown; output?: unknown; cacheWrite?: unknown; cacheRead?: unknown };
	return {
		input_tokens: Number(typed.input) || 0,
		output_tokens: Number(typed.output) || 0,
		cache_creation_input_tokens: Number(typed.cacheWrite) || 0,
		cache_read_input_tokens: Number(typed.cacheRead) || 0,
	};
}

export function claudeTranscriptContent(message: unknown) {
	const blocks: Array<Record<string, unknown>> = [];
	const content = (message as { content?: unknown } | null | undefined)?.content;
	for (const block of Array.isArray(content) ? content : []) {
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

// omp discovers every .ts/.js file under hooks/pre/ as a hook factory and
// logs a load error when a module has no default export, so sibling modules
// export a no-op factory to stay invisible to the hook lane.
export default function translateModule(): void {}