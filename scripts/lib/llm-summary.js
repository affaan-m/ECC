#!/usr/bin/env node
/**
 * LLM-powered session summary generator
 *
 * Uses `claude -p` (Claude Code CLI) to generate rich, contextual session
 * summaries from JSONL transcripts. Requires no API key — reuses Claude Code's
 * own authentication.
 *
 * Recursion guard: sets ECC_SKIP_LLM_SUMMARY=1 in subprocess env so any Stop
 * hooks fired by the subprocess do NOT re-enter LLM summarization.
 */

'use strict';

const { spawnSync } = require('child_process');
const { Buffer } = require('buffer');
const fs = require('fs');

const MAX_TRANSCRIPT_CHARS = 7000;
const MAX_TURNS = 25;
const TRANSCRIPT_READ_BYTES = 64 * 1024;
const LLM_TIMEOUT_MS = 90000;
// Leave the Stop hook time to persist its mechanical fallback after a timeout.
const HOOK_FINISH_RESERVE_MS = 1000;
// Harness notice shown after a safety-classifier stop; it is not a user ask (#3867).
const CLASSIFIER_NOTICE = /^Your response above was stopped by a safety classifier\s*[—–-]\s*this is not a tool or API error\.?(?:\s+The rest of it was withheld, and tool calls in it that had not finished did not run\.\s+Do not produce that content again, even reworded\.)?$/i;

function getLLMModel() {
  return process.env.ECC_LLM_SUMMARY_MODEL || 'haiku';
}

function getContextThreshold() {
  const raw = parseInt(process.env.ECC_LLM_SUMMARY_CONTEXT_THRESHOLD || '20', 10);
  return Number.isFinite(raw) && raw > 0 && raw <= 100 ? raw : 20;
}

/**
 * True when a user-turn text is the harness notice left after a
 * safety-classifier stop. Anchored to the whole message so user text that
 * quotes or follows the notice is kept. Whitespace runs (including
 * newlines) are collapsed first so every caller matches the same text.
 */
function isClassifierNotice(text) {
  return CLASSIFIER_NOTICE.test(String(text).replace(/\s+/g, ' ').trim());
}

/** Visit immutable record fragments in their original byte order. */
function* transcriptFragmentBuffers(fragment) {
  for (let current = fragment; current; current = current.next) yield current.bytes;
}

/** Read complete JSONL records backwards; breaking the iterator closes the file. */
function* transcriptLinesBackwards(transcriptPath) {
  const descriptor = fs.openSync(transcriptPath, 'r');
  try {
    let position = fs.fstatSync(descriptor).size;
    let pending = null;
    while (position > 0) {
      const length = Math.min(TRANSCRIPT_READ_BYTES, position);
      position -= length;
      const buffer = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const count = fs.readSync(descriptor, buffer, filled, length - filled, position + filled);
        if (count === 0) throw new Error('Transcript ended during read');
        filled += count;
      }
      let end = length;
      while (end > 0) {
        const newline = buffer.lastIndexOf(0x0a, end - 1);
        if (newline < 0) break;
        const segment = buffer.subarray(newline + 1, end);
        if (pending) {
          const fragments = { bytes: segment, next: pending };
          yield Buffer.concat(Array.from(transcriptFragmentBuffers(fragments))).toString('utf8');
          pending = null;
        } else if (segment.length > 0) {
          yield segment.toString('utf8');
        }
        end = newline;
      }
      if (end > 0) pending = { bytes: buffer.subarray(0, end), next: pending };
    }
    if (pending) yield Buffer.concat(Array.from(transcriptFragmentBuffers(pending))).toString('utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Whether a transcript entry is Claude Code's copy of a message it sent to the
 * API. The conversation has entries of its own, so a reader that also took
 * these copies would see its messages and tool calls twice.
 */
function isApiRequestCopy(entry) {
  return entry?.type === 'api-request-blob';
}

function isUserEntry(entry) {
  return !isApiRequestCopy(entry) && (entry.type === 'user' || entry.message?.role === 'user');
}

/** What the user typed for a slash command, or an empty string. */
function slashCommandText(text) {
  if (!/^<command-(name|message)>/i.test(text)) return '';
  const name = (text.match(/<command-name>([^<]*)<\/command-name>/)?.[1] || '').trim();
  const argsTag = '<command-args>';
  const argsStart = text.indexOf(argsTag);
  const args = argsStart === -1 ? '' : text.slice(argsStart + argsTag.length, Math.max(text.lastIndexOf('</command-args>'), 0));
  return name && `${name} ${args.trim()}`.trim();
}

/**
 * Extract the last MAX_TURNS user+assistant turns from a JSONL transcript.
 * Read only the suffix needed for those turns. Complete records spanning
 * chunks remain intact, so unusually large/non-conversation tails can still
 * require a full scan; no fixed byte cutoff silently discards usable history.
 * Returns null when the transcript is missing or has no parseable turns.
 */
function extractConversationText(transcriptPath) {
  let turns = [];
  let deferredTurns = [];
  const expandedBodies = new Map();
  const expandedBodyTurnKeys = new Map();
  const resolvedExpandedBodyKeys = new Set();
  try {
    // Older records cannot change a summary once its most recent turns are full.
    for (const line of transcriptLinesBackwards(transcriptPath)) {
      let entryTurns = [];
      try {
        const entry = JSON.parse(line);
        const isUser = isUserEntry(entry);
        const isAssistant = entry.type === 'assistant';

        if (isUser) {
          const rawContent = entry.message?.content ?? entry.content;
          const text =
            typeof rawContent === 'string'
              ? rawContent
              : Array.isArray(rawContent)
                ? rawContent
                    .filter(c => c?.type === 'text')
                    .map(c => c.text)
                    .join(' ')
                : '';
          const cleaned = text.replace(/\n+/g, ' ').trim();
          const typed = slashCommandText(cleaned);
          if (typed) {
            entryTurns = [...entryTurns, { role: 'User', text: typed.slice(0, 400) }];
            if (entry.uuid && entry.promptId) {
              const key = `${entry.promptId.length}:${entry.promptId}${entry.uuid}`;
              resolvedExpandedBodyKeys.add(key);
              const pending = expandedBodies.get(key) || [];
              const bodySet = new Set(pending);
              const isResolvedBody = turn => resolvedExpandedBodyKeys.has(expandedBodyTurnKeys.get(turn));
              turns = turns.filter(turn => !bodySet.has(turn) && !isResolvedBody(turn));
              deferredTurns = deferredTurns.filter(turn => !isResolvedBody(turn));
              expandedBodies.delete(key);
              for (const pendingKey of expandedBodies.keys()) {
                if (pendingKey.endsWith(entry.uuid)) expandedBodies.delete(pendingKey);
              }
            }
          } else if (cleaned && !isClassifierNotice(cleaned)
            && entry.isCompactSummary !== true && !entry.sourceToolUseID) {
            const turn = { role: 'User', text: cleaned.slice(0, 400) };
            entryTurns = [...entryTurns, turn];
            if (entry.isMeta === true && entry.parentUuid && entry.promptId) {
              const key = `${entry.promptId.length}:${entry.promptId}${entry.parentUuid}`;
              expandedBodies.set(key, [...(expandedBodies.get(key) || []), turn]);
              expandedBodyTurnKeys.set(turn, key);
            }
          }
        }

        if (isAssistant && Array.isArray(entry.message?.content)) {
          const textParts = entry.message.content
            .filter(b => b?.type === 'text')
            .map(b => b.text)
            .join(' ')
            .replace(/\n+/g, ' ')
            .trim();
          if (textParts) {
            entryTurns = [...entryTurns, { role: 'Claude', text: textParts.slice(0, 600) }];
          }
        }
      } catch {
        // Skip unparseable lines
      }
      turns = [...entryTurns, ...turns];
      if (turns.length > MAX_TURNS) {
        const overflow = turns.slice(0, -MAX_TURNS);
        if (expandedBodies.size > 0) deferredTurns = [...overflow, ...deferredTurns].slice(-MAX_TURNS);
        turns = turns.slice(-MAX_TURNS);
      }
      for (const [key, pending] of expandedBodies) {
        if (pending.every(turn => !turns.includes(turn))) expandedBodies.delete(key);
      }
      if (expandedBodies.size === 0 && deferredTurns.length > 0) {
        const restored = deferredTurns.filter(turn => !resolvedExpandedBodyKeys.has(expandedBodyTurnKeys.get(turn)));
        deferredTurns = [];
        const retainedEntryTurns = entryTurns.filter(turn => turns.includes(turn)).length;
        turns = [...turns.slice(0, retainedEntryTurns), ...restored, ...turns.slice(retainedEntryTurns)].slice(-MAX_TURNS);
      }
      if (turns.length >= MAX_TURNS && expandedBodies.size === 0) break;
    }
  } catch {
    return null;
  }

  if (turns.length === 0) return null;

  const recent = turns.slice(-MAX_TURNS);
  const formatted = recent.map(t => `**${t.role}:** ${t.text}`).join('\n\n');
  return formatted.length > MAX_TRANSCRIPT_CHARS ? '...(前略)\n\n' + formatted.slice(-MAX_TRANSCRIPT_CHARS) : formatted;
}

/**
 * Read the remaining context budget percentage for summary scheduling.
 * Use the earlier of confirmed capacity and a native compaction budget.
 * With inferred capacity, only an explicit native budget can supply a safe
 * scheduling boundary; otherwise return null rather than certify a guess.
 */
function getContextRemainingPct(transcriptPath) {
  try {
    const { readLatestContextTokens, resolveContextWindow } = require('./transcript-context');
    const usage = readLatestContextTokens(transcriptPath);
    if (!usage) return null;
    const resolution = resolveContextWindow(usage.tokens, usage.model);
    const nativeBudget = Number(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '');
    const hasNativeBudget = Number.isSafeInteger(nativeBudget) && nativeBudget > 0;
    const budget = resolution.inferred
      ? (hasNativeBudget ? nativeBudget : 0)
      : (hasNativeBudget ? Math.min(resolution.windowTokens, nativeBudget) : resolution.windowTokens);
    if (!Number.isSafeInteger(budget) || budget <= 0) return null;
    return Math.round((1 - usage.tokens / budget) * 100);
  } catch {
    return null;
  }
}

/**
 * Generate a session summary using `claude -p`.
 * Returns the summary string, or null on failure or when recursion guard is active.
 */
function generateSessionSummary(transcriptPath, { onSkip = () => {} } = {}) {
  if (process.env.ECC_SKIP_LLM_SUMMARY) {
    onSkip('ECC_SKIP_LLM_SUMMARY');
    return null;
  }

  const conversation = extractConversationText(transcriptPath);
  if (!conversation) return null;

  let timeout = LLM_TIMEOUT_MS;
  if (process.env.ECC_HOOK_DEADLINE_MS !== undefined) {
    const deadline = Number(process.env.ECC_HOOK_DEADLINE_MS);
    if (!Number.isSafeInteger(deadline) || deadline <= 0) {
      onSkip('invalid lifecycle deadline');
      return null;
    }
    timeout = Math.min(timeout, deadline - Date.now() - HOOK_FINISH_RESERVE_MS);
    if (timeout <= 0) {
      onSkip('insufficient lifecycle time budget');
      return null;
    }
  }

  const prompt = [
    'Below is a conversation log from a Claude Code coding session.',
    'Create a summary to help the next session quickly understand the context.',
    '',
    '## Prioritize including',
    '- Design decisions and technology choices made this session',
    '- Bugs and problems solved',
    '- Files changed or created, with a brief description of changes',
    '- Unfinished tasks and work to continue in the next session',
    '- Important context the next session needs to know',
    '',
    '## Conversation log',
    conversation,
    '',
    '## Output format (Markdown only, no preamble)',
    '',
    '## Session Summary',
    '',
    '### Tasks',
    '(main tasks worked on this session)',
    '',
    '### Decisions Made',
    '(design decisions and technology choices)',
    '',
    '### Files Modified',
    '(files changed or created)',
    '',
    '### Unresolved Issues',
    '(unfinished tasks and work to continue)',
    '',
    '### Next Session Context',
    '(important context for the next session)'
  ].join('\n');

  try {
    const result = spawnSync('claude', ['--model', getLLMModel(), '-p'], {
      input: prompt,
      encoding: 'utf8',
      env: {
        ...process.env,
        CLAUDECODE: '',
        ECC_SKIP_LLM_SUMMARY: '1',
        ECC_LLM_SUMMARY_SUBPROCESS: '1'
      },
      timeout,
      shell: process.platform === 'win32'
    });

    if (result.error || result.status !== 0) {
      return null;
    }

    const output = (result.stdout || '').trim();
    return output || null;
  } catch {
    return null;
  }
}

module.exports = { generateSessionSummary, extractConversationText, isApiRequestCopy, isClassifierNotice, slashCommandText, getContextRemainingPct, getContextThreshold, getLLMModel };
