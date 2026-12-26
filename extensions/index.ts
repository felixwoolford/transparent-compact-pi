/**
 * transparent-compact — transparent compaction with session-backed recovery.
 *
 * Builds a deterministic checkpoint from retained session history. context_lookup renders the current raw
 * session branch in memory at call time, including earlier compactions,
 * thinking, full tool outputs, and tool-call arguments. Pi normally persists
 * this history under ~/.pi/agent/sessions/; custom session locations and
 * ephemeral sessions work too. Only the active branch is searched.
 *
 * Preferences: transparentCompact in Pi settings.json (read via pi.getSettings()).
 * Optional environment overrides:
 *   MECH_COMPACT_MAX_SUMMARY_CHARS    initial character budget override (takes precedence over percent)
 *   MECH_COMPACT_MAX_SUMMARY_PERCENT  percentage override for the automatic cap (>0, <=100)
 *   MECH_COMPACT_LOOKUP_MODEL         "provider/modelId" for the lookup subagent
 *   MECH_COMPACT_LOOKUP_TURNS         max substantive search turns (default 25).
 *                                    Valid continuation-only turns are exempt;
 *                                    total search-phase calls capped at 3x this,
 *                                    plus one final write-up on exhaustion
 *   MECH_COMPACT_LOOKUP_MAX_CALLS     consecutive lookup limit (default 3;
 *                                    0 = unlimited). Non-recovery tool results,
 *                                    bash executions, or user messages reset it.
 *                                    Expansion calls neither count nor reset it.
 *   MECH_COMPACT_LOOKUP_SESSION_FILE  absolute session JSONL path to search
 *                                    instead of the current branch (study override)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { Type } from "typebox";
import { clampThinkingLevel, contentText, normalizeContext, uuidv7 } from "@earendil-works/pi-ai";
import type { Message as AiMessage, Model, Tool as AiTool } from "@earendil-works/pi-ai";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { buildSessionProjection, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ModelRegistry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { capSpans, isProseLine, labelOpaqueToolRows, limitProseLines, renderToolLine, renderToolStub,
  validatedToolLines, NORMAL_PREVIEW_CHARS, TIGHTENED_ATTR } from "./lib/checkpoint-cap.js";
import { recoveryText, startMainAgentLookup } from "./lib/main-agent-lookup.js";
import { capBudgetChars, capBudgetText, CHARS_PER_TOKEN, estimatedChars, estimatedTextTokens, legacySummarySelected, sessionPreferences, shouldDropTailThinking, SETTINGS_ENTRY } from "./lib/config.js";
import type { CapBudget, CapMode } from "./lib/config.js";
import { pickLargePrompt, registerSettingsMenu } from "./lib/settings-menu.js";
import { displayedCustomText, expandTargets, expansionDigest, formatExpansionResult, pairedToolResults } from "./lib/context-expansion.js";
import type { ExpansionAnchor, ExpansionQuery, ExpansionResult, ExpansionTarget } from "./lib/context-expansion.js";
import { ToolRenderer, TOOL_DISPLAY_EXPLANATION } from "./lib/tool-stubs/renderer.mjs";
import { Locations } from "./lib/tool-stubs/locations.mjs";
import type { ToolLines, ToolStub } from "./lib/checkpoint-cap.js";
import { FILTER_EXPLANATION, PREFLAG_ENTRY, FULL_PROSE_ENTRY, FILTER_REVISION_ENTRY, preflaggedTurns,
  filterSpans, pickFilteredTurns, turnOwners } from "./lib/turn-filter.js";
import type { FilterTurn, TurnSpan, ReadPosition } from "./lib/turn-filter.js";
import type { CheckpointRow } from "./lib/turn-reader.js";
import { readCatalog, readRetentionState, selectedReads, renderRetainedReads, retainedReadOutputs, retainReadSpans, READ_RETENTION_ENTRY } from "./lib/read-retention.js";
import type { ReadOutput, ReadRetention } from "./lib/read-retention.js";
import { pickRetainedReads } from "./lib/read-retention-ui.js";
import { CHECKPOINT_EXPLANATION, RECOVERY_HISTORY_NOTE, FIDELITY_EXPLANATION, fidelityMessages, fidelityReader, fidelitySpans, locateSlots, expandCheckpoint, frameCheckpoint,
  messageTokens, previewMessages, checkContextBudget, isExpandedCheckpoint, checkpointContextMessages, retainedTailMessages, projectTailThinking, estimateContext } from "./lib/turn-context.js";
import type { ContextEstimate, NoticeTokens, TurnFidelities, TurnSelection, TurnSlot, TurnTextModes } from "./lib/turn-context.js";

// ============================================================================
// Configuration
// ============================================================================

const MECH_KIND = "mech-compact";
const MIXED_CONTEXT_WARNING = "**Mixed context: earlier material is model-summarized, not verbatim.** The verbatim guarantee applies only to the labelled verbatim spans and uncompacted tail. The model-summary base may omit or reinterpret details; use `context_lookup` to recover original history.";

// Internal output limits, not user preferences.
const cfg = {
  argSnippetChars: NORMAL_PREVIEW_CHARS,
  listMaxChars: 12_000,
  grepMaxChars: 12_000,
  showEntryMaxChars: 24_000,
  lookupAnswerMaxChars: 12_000,
};

// Cap policy is session/branch state.
interface CapSettings { mode: CapMode; budget: CapBudget }

export function capDescription(state: CapSettings, contextWindow?: number): string {
  const chars = capBudgetChars(state.budget, contextWindow);
  const resolved = chars === undefined ? "model context window unavailable" : state.budget.unit === "chars"
    ? `${chars.toLocaleString()} chars`
    : `${estimatedTextTokens(chars).toLocaleString()} estimated tokens at ${CHARS_PER_TOKEN} chars/token; ${chars.toLocaleString()} chars`;
  return `Verbatim compaction cap: ${state.mode}; budget ${capBudgetText(state.budget)} (${resolved}).`;
}

function resolveCapLimit(mode: CapMode, budget: CapBudget, contextWindow?: number): number | undefined {
  if (mode === "off") return undefined;
  const limit = capBudgetChars(budget, contextWindow);
  if (limit === undefined)
    throw new Error("Cannot resolve the checkpoint cap without the model's context window. Choose a c/t budget or turn the cap off in /compact-settings.");
  return limit;
}

type CapChange = "trimmed" | "tightened";

function capNoticeText(change: CapChange): string {
  return `${change === "trimmed" ? "Checkpoint" : "Tool signatures"} shortened by the size cap. Full history kept.`;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ============================================================================
// Content helpers
// ============================================================================

interface TextOut {
  text: string;
  images: number;
}

function textOf(content: unknown): TextOut {
  if (typeof content === "string") return { text: content, images: 0 };
  if (Array.isArray(content)) {
    let text = "";
    let images = 0;
    for (const block of content) {
      if (block && block.type === "text" && typeof block.text === "string") text += block.text;
      else if (block && block.type === "image") images++;
    }
    if (images > 0) text += `\n[${images} image(s) attached — binary, not inlined in transcript]`;
    return { text, images };
  }
  return { text: "", images: 0 };
}

function truncateHead(text: string, max: number): string {
  if (text.length <= max) return text;
  const dropped = text.length - max;
  return `${text.slice(0, max)}\n…[+${dropped} chars truncated]`;
}

// ============================================================================
// Transcript: full-fidelity branch serialization (untruncated, entry-anchored)
// ============================================================================

const HR = "=".repeat(78);

/**
 * Serialize one message into PHYSICAL lines (no element may contain \n, so
 * array positions map 1:1 to file lines) plus, for assistant messages, the
 * relative position of each section marker line.
 */
function serializeAgentMessage(msg: AgentMessage): { lines: string[]; sections?: { kind: string; rel: number }[] } {
  const m = msg as unknown as Record<string, any>;
  const lines: string[] = [];
  const sections: { kind: string; rel: number }[] = [];
  switch (msg.role) {
    case "user":
    case "toolResult": {
      const { text } = textOf(m.content);
      lines.push(...text.split("\n"));
      break;
    }
    case "assistant": {
      for (const block of m.content ?? []) {
        if (block.type === "thinking") {
          sections.push({ kind: "thinking", rel: lines.length });
          lines.push("[thinking]", ...String(block.thinking ?? "").split("\n"));
        } else if (block.type === "text") {
          sections.push({ kind: "text", rel: lines.length });
          lines.push("[text]", ...String(block.text ?? "").split("\n"));
        } else if (block.type === "toolCall") {
          sections.push({ kind: "toolCall", rel: lines.length });
          lines.push(`[toolCall] ${block.name}`, ...JSON.stringify(block.arguments ?? {}, null, 2).split("\n"));
        }
      }
      break;
    }
    case "bashExecution": {
      lines.push(...`$ ${String(m.command ?? "")}`.split("\n"), "[output]", ...String(m.output ?? "").split("\n"));
      break;
    }
    case "custom": {
      lines.push(...textOf(m.content).text.split("\n"));
      break;
    }
    default:
      lines.push(...JSON.stringify(msg, null, 2).split("\n"));
  }
  return sections.length > 0 ? { lines, sections } : { lines };
}

interface TranscriptIndexSection {
  kind: string;
  /** 1-based line number of the section marker line */
  startLine: number;
}

interface TranscriptIndexEntry {
  id: string;
  type: string;
  role?: string;
  /** 1-based line number of the ENTRY header line */
  startLine: number;
  /** 1-based line number of the last line of the block (inclusive) */
  endLine: number;
  sections?: TranscriptIndexSection[];
  /** Raw, unambiguously matched call/result entries; never parsed from text. */
  relatedIds?: string[];
}

function branchToTranscript(entries: SessionEntry[]): { lines: string[]; index: TranscriptIndexEntry[] } {
  const lines: string[] = [
    "# pi session transcript — full raw branch",
    "# Each block starts with an ENTRY header; entry ids match the session JSONL.",
    "# Thinking blocks and tool outputs are complete (not truncated).",
    "",
  ];
  interface BlockRec {
    id: string;
    type: string;
    role?: string;
    hrIdx: number;
    sections?: { kind: string; rel: number }[];
  }
  const blocks: BlockRec[] = [];
  for (const entry of entries) {
    const t = (entry as { timestamp?: string }).timestamp ?? "";
    const hrIdx = lines.length;
    lines.push(HR);
    let role: string | undefined;
    let sections: { kind: string; rel: number }[] | undefined;
    switch (entry.type) {
      case "session": {
        const e = entry as SessionEntry & { version?: number; id?: string; cwd?: string; parentSession?: string };
        lines.push(`ENTRY <header>  session v${e.version ?? 1}  id=${e.id ?? "?"}`);
        lines.push(`  cwd=${e.cwd ?? "?"}${e.parentSession ? `  parentSession=${e.parentSession}` : ""}`);
        break;
      }
      case "message": {
        const m = entry.message as unknown as Record<string, any>;
        if (m.role === "system") {
          const sectionNames = m.sections ? Object.keys(m.sections).join(", ") : "(content only)";
          lines.push(`ENTRY ${entry.id}  system  ${t}`);
          lines.push(`  (system prompt checkpoint — sections: ${sectionNames}; full text in session JSONL)`);
          role = m.role;
        } else {
          const extra =
            m.role === "toolResult"
              ? ` (${m.toolName ?? "?"}, isError=${m.isError ? "true" : "false"})`
              : m.role === "assistant"
                ? ` (model=${m.provider ?? "?"}/${m.model ?? "?"}, stop=${m.stopReason ?? "?"})`
                : "";
          lines.push(`ENTRY ${entry.id}  ${m.role}${extra}  ${t}`);
          const ser = serializeAgentMessage(entry.message);
          lines.push(...ser.lines);
          role = m.role;
          sections = ser.sections;
        }
        break;
      }
      case "compaction": {
        const e = entry as SessionEntry & { tokensBefore?: number; firstKeptEntryId?: string; summary?: string };
        lines.push(`ENTRY ${entry.id}  compaction  ${t}  tokensBefore=${e.tokensBefore ?? "?"}  firstKeptEntryId=${e.firstKeptEntryId ?? "?"}`);
        lines.push("[summary]");
        lines.push(...String(e.summary ?? "").split("\n"));
        break;
      }
      case "branch_summary": {
        const e = entry as SessionEntry & { fromId?: string; summary?: string };
        lines.push(`ENTRY ${entry.id}  branch_summary  ${t}  fromId=${e.fromId ?? "?"}`);
        lines.push(...String(e.summary ?? "").split("\n"));
        break;
      }
      case "custom_message": {
        const e = entry as SessionEntry & { customType?: string; content?: unknown };
        lines.push(`ENTRY ${entry.id}  custom_message (${e.customType ?? "?"})  ${t}`);
        lines.push(...textOf(e.content).text.split("\n"));
        break;
      }
      case "model_change":
        lines.push(`ENTRY ${entry.id}  model_change  ${t}  -> ${(entry as any).provider}/${(entry as any).modelId}`);
        break;
      case "thinking_level_change":
        lines.push(`ENTRY ${entry.id}  thinking_level_change  ${t}  -> ${(entry as any).thinkingLevel}`);
        break;
      case "usage":
        lines.push(`ENTRY ${entry.id}  usage (${(entry as any).kind ?? "?"})  ${t}  (not in LLM context)`);
        break;
      case "custom":
        lines.push(`ENTRY ${entry.id}  custom (${(entry as any).customType ?? "?"})  ${t}  (not in LLM context)`);
        break;
      case "label":
        lines.push(`ENTRY ${entry.id}  label  ${t}  target=${(entry as any).targetId}  label=${(entry as any).label ?? "(cleared)"}`);
        break;
      case "context_edit":
        lines.push(
          `ENTRY ${entry.id}  context_edit  ${t}  target=${(entry as any).targetId}  replacement=${(entry as any).replacement === null ? "omitted" : "replaced"}`,
        );
        break;
      case "session_info":
        lines.push(`ENTRY ${entry.id}  session_info  ${t}  name=${(entry as any).name ?? ""}`);
        break;
      default:
        lines.push(`ENTRY ${entry.id}  ${(entry as { type: string }).type}  ${t}  (unhandled entry type)`);
    }
    lines.push("");
    blocks.push({ id: entry.id, type: entry.type, role, hrIdx, sections });
  }
  const index: TranscriptIndexEntry[] = blocks.map((b, i) => {
    const e: TranscriptIndexEntry = {
      id: b.id,
      type: b.type,
      startLine: b.hrIdx + 2, // header line (1-based)
      endLine: i + 1 < blocks.length ? blocks[i + 1].hrIdx : lines.length, // last line of block, inclusive
    };
    if (b.role) e.role = b.role;
    if (b.sections && b.sections.length > 0) e.sections = b.sections.map((s) => ({ kind: s.kind, startLine: b.hrIdx + s.rel + 3 }));
    return e;
  });
  const byMessage = new Map<object, string>();
  const byCall = new Map<object, string>();
  const messages: AgentMessage[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    messages.push(entry.message);
    byMessage.set(entry.message, entry.id);
    if (entry.message.role === "assistant")
      for (const block of entry.message.content ?? [])
        if (block.type === "toolCall") byCall.set(block, entry.id);
  }
  const byId = new Map(index.map((entry) => [entry.id, entry]));
  for (const [call, result] of pairedToolResults(messages)) {
    const callId = byCall.get(call), resultId = byMessage.get(result);
    if (!callId || !resultId) continue;
    const callEntry = byId.get(callId)!, resultEntry = byId.get(resultId)!;
    (callEntry.relatedIds ??= []).push(resultId);
    resultEntry.relatedIds = [callId];
  }
  return { lines, index };
}

// ============================================================================
// Mechanical summary (what replaces the model summary in the session)
// ============================================================================

// Conservative lexical categories for selected output observations. These do
// not parse shell syntax or establish whether a command succeeded.
function commandHints(command: string): { tests: boolean; network: boolean; historical: boolean } {
  const core = command.replace(/^\s*cd\s+(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)\s*&&\s*/, "").trimStart();
  const tests = /^(?:(?:uv run |(?:\S*\/)?python[\d.]* -m )?pytest\b|(?:\S*\/)?pytest\b|(?:npm|pnpm|yarn) (?:run )?(?:test|build)\b|node --test\b|(?:\.\/)?gradlew\b|cargo (?:test|build)\b|go (?:test|build)\b|dotnet (?:test|build)\b|mvn (?:test|verify|package)\b)/.test(core);
  const network = /^(?:curl|wget)\b/.test(core);
  const readOnly = /^(?:cat|sed|awk|rg|grep|head|tail|find|ls|man|git)\b/.test(core);
  const historical = !readOnly && (network || /^(?:timeout\s+\S+\s+)?tmux\b/.test(core) ||
    /^(?:\S*\/)?(?:python[\d.]*|node|ruby|perl)\b[^\n]*(?:\s-[ce]\b|\s-\s*<<)/.test(core) ||
    /^(?:uv run )?(?:\S*\/)?(?:python[\d.]*|node)\b/.test(core) ||
    /^(?:time|hyperfine)\b|\b(?:bench(?:mark)?|timeit)\b/.test(core));
  return { tests, network, historical };
}

function observationQuote(text: string): string {
  if (text.length <= cfg.argSnippetChars) {
    const quoted = JSON.stringify(text);
    if (quoted.length <= cfg.argSnippetChars) return quoted;
  }
  // Unlike a generic argument prefix, keep output quotations closed and escaped
  // even when the source contains control characters or ends at a surrogate.
  let end = Math.min(text.length, cfg.argSnippetChars);
  while (JSON.stringify(text.slice(0, end) + "…").length > cfg.argSnippetChars) end--;
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return JSON.stringify(text.slice(0, end) + "…");
}

function bashOutputLabel(command: string, result: Record<string, any>): string {
  const content = result.content;
  // Do not treat an image, structured-only result, or truncation notice as a
  // tiny complete text observation. Summaries below quote selected text only.
  const textOnly = typeof content === "string" || (Array.isArray(content) && content.length > 0 && content.every((b) => b?.type === "text" && typeof b.text === "string"));
  if (!textOnly) return "";
  const raw = textOf(content).text;
  const structuredExit = result.structuredContent?.exit_code;
  const hasStructuredExit = Number.isSafeInteger(structuredExit);
  const suffix = /(?:^|\n)Command exited with code (-?\d+)\s*$/.exec(raw);
  // Successful reads can print a fixture containing the wrapper's exact text.
  // Prefer explicit metadata; trust a legacy nonzero footer only on tool error.
  const exit = suffix && (hasStructuredExit ? Number(suffix[1]) === structuredExit : result.isError === true) ? suffix : undefined;
  const bodyText = exit ? raw.slice(0, exit.index) : raw;
  const body = bodyText.trim();
  const partial = result.details?.truncation?.truncated === true || /\[(?:Output truncated|Showing last |Showing lines )/i.test(body);
  const labels: string[] = [];
  const reportedExit = hasStructuredExit ? structuredExit : exit ? Number(exit[1]) : undefined;
  const exitCode = Number.isSafeInteger(reportedExit) ? reportedExit : undefined;
  if (exitCode !== undefined && exitCode !== 0) labels.push(`exit ${exitCode}`); // Reported shell status, NOT pipeline/test status.
  if (!partial && (bodyText === "" || body === "(no output)")) return [...labels, "no output"].join("; ");
  const hints = commandHints(command);
  const lines = body.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  let observed: string[] = [];
  if (hints.tests) {
    observed = lines.filter((line) =>
      /^=+ .*\b\d+ (?:passed|failed|errors?|skipped|xfailed)\b.*=+$/.test(line.trim()) ||
      /^(?:\d+ (?:passed|failed|errors?|skipped|xfailed|deselected|warnings?)(?:, )?)+ in [\d.]+s$/.test(line.trim()) ||
      /^(?:ℹ|#) (?:pass|fail) \d+$/.test(line.trim()) ||
      /^BUILD (?:SUCCESSFUL|FAILED)\b/.test(line.trim()) ||
      /^(?:PASS|FAIL): \d+\/\d+$/.test(line.trim())).slice(-3);
  }
  if (hints.network) {
    const codes = [...body.matchAll(/(?:^|\n)(?:HTTP\/[\d.]+\s+([1-5]\d\d)\b|http(?:_code)?[=: ]\s*([1-5]\d\d)\b)/gi)].map((m) => m[1] ?? m[2]);
    if (codes.length) labels.push(`output: http ${codes.slice(0, 4).join(",")}${codes.length > 4 ? ",…" : ""}`);
  }
  // Only recognized execution commands get error-text scanning. In particular,
  // never extract test/error labels from file reads, searches, or git views.
  if (!observed.length && (hints.tests || hints.historical)) {
    const errors = lines.filter((line) => line.trim()).slice(-6).filter((line) =>
      /^(?:\s*\w*(?:Error|Exception):|Traceback \(most recent call last\):|error(?:\[\w+\])?:|fatal:)|command not found/.test(line));
    observed = errors.slice(-1);
  }
  if (observed.length) labels.push(`output: ${observed.map((line) => observationQuote(line.trim())).join(" / ")}`);
  else if (!labels.some((label) => label.startsWith("output:")) && hints.historical && !partial &&
    bodyText.length <= 100 && JSON.stringify(bodyText).length <= cfg.argSnippetChars)
    labels.push(`output: ${JSON.stringify(bodyText)}`);
  // A commit hash is useful provenance, but only extract the git-generated
  // bracketed form, not arbitrary lines that merely start with hex digits.
  if (/^(?:git\b|.*&&\s*git\b)/.test(command) && /\bgit commit\b/.test(command)) {
    const hash = /^\[[^\]\n]+ ([0-9a-f]{7,40})\]/m.exec(body)?.[1];
    if (hash) labels.push(`commit ${hash}`);
  }
  return labels.join("; ");
}

interface MessageSource { entryId: string; owner: string | null }
async function summarizeMessages(messages: AgentMessage[], renderer: ToolRenderer, sources?: (MessageSource | null)[], guidance = (text: string) => text): Promise<TurnSpan> {
  const results = pairedToolResults(messages);
  const lines: string[] = [], turnIds: (string | null)[] = [], readPositions: ReadPosition[] = [];
  const tools: ToolLines = { version: 2, lines: [] };
  const expansionAnchors: ExpansionAnchor[] = [];
  for (const [messageIndex, msg] of messages.entries()) {
    const start = lines.length;
    const entryId = sources?.[messageIndex]?.entryId;
    const m = msg as unknown as Record<string, any>;
    switch (msg.role) {
      case "user": {
        const { text, images } = textOf(m.content);
        if (text.trim() || images > 0) {
          if (entryId) expansionAnchors.push({ index: lines.length, source: { kind: "prose", entryId, digest: expansionDigest(m.content) } });
          lines.push(`[User]: ${text}`);
        }
        break;
      }
      case "assistant": {
        let prose = "";
        const calls: ToolStub[] = [];
        const callAnchors: Omit<ExpansionAnchor, "index">[] = [];
        for (const [blockIndex, block] of (m.content ?? []).entries()) {
          if (block.type === "text") prose += (prose ? "\n" : "") + String(block.text ?? "");
          else if (block.type === "toolCall") {
            const name = String(block.name), args = block.arguments ?? {};
            const result = results.get(block);
            const status = typeof result?.isError !== "boolean" ? " [unknown]" : result.isError ? " [tool error]" : "";
            const command = name === "bash" && typeof args.command === "string" ? args.command : undefined;
            const label = result && command !== undefined ? bashOutputLabel(command, result) : "";
            if (entryId && typeof block.id === "string") callAnchors.push({ callIndex: calls.length,
              source: { kind: "tool", entryId, blockIndex, callId: block.id, name, digest: expansionDigest([name, block.id, args]) } });
            calls.push(await renderer.render(name, args, status + (label ? ` → ${label}` : "")));
          }
          // thinking blocks: removed by design (kept in the session)
        }
        if (prose.trim()) {
          if (entryId) expansionAnchors.push({ index: lines.length, source: { kind: "prose", entryId, digest: expansionDigest(prose.trim()) } });
          lines.push(`[Assistant]: ${prose.trim()}`);
        }
        if (calls.length > 0) {
          expansionAnchors.push(...callAnchors.map((anchor) => ({ ...anchor, index: lines.length })));
          tools.lines.push({ index: lines.length, calls, mergeable: !prose.trim() });
          lines.push(renderToolLine(calls));
        }
        break;
      }
      case "toolResult": {
        // Keep a structural insertion point even when retention is OFF. Outputs
        // are fetched from the session only when rendering a selected read.
        const source = sources?.[messageIndex];
        if (m.toolName === "read" && source) readPositions.push({ entryId: source.entryId, index: lines.length });
        break;
      }
      case "bashExecution": {
        const calls = [await renderer.render("bash", { command: String(m.command ?? "") }, " [output removed]")];
        const prefix = "[BashExecution]: ";
        if (entryId) expansionAnchors.push({ index: lines.length, callIndex: 0,
          source: { kind: "bash", entryId, digest: expansionDigest([m.command ?? "", m.output ?? ""]) } });
        tools.lines.push({ index: lines.length, calls, mergeable: false, prefix });
        lines.push(renderToolLine(calls, NORMAL_PREVIEW_CHARS, prefix));
        break;
      }
      case "custom": {
        if (m.customType === REORIENT_MESSAGE) break; // Regenerated, never carried into spans.
        const stub = renderToolStub(await renderer.render("custom", { type: m.customType }));
        const text = displayedCustomText(m);
        if (entryId && text) expansionAnchors.push({ index: lines.length,
          source: { kind: "custom", entryId, digest: expansionDigest([m.customType, text]) } });
        const suffix = text ? `→ ${observationQuote(text)}` : guidance("[content removed — use context_lookup]");
        lines.push(`[Custom message]: ${stub} ${suffix}`);
        break;
      }
      case "branchSummary":
      case "compactionSummary":
        lines.push(`[${msg.role === "branchSummary" ? "Branch summary" : "Compaction summary"}]: ${String(m.summary ?? "")}`);
        break;
      default:
        break;
    }
    for (let i = start; i < lines.length; i++) turnIds.push(sources?.[messageIndex]?.owner ?? null);
  }
  return { lines, ...(sources ? { turnIds } : {}), ...(readPositions.length ? { readPositions } : {}), ...(tools.lines.length ? { tools } : {}),
    ...(expansionAnchors.length ? { expansionAnchors } : {}) };
}

const SECTION_HEADER = "### Compacted conversation (oldest first)";
const SPAN_CLOSE = "</compacted-span>";
const SPAN_TRIMMED_NOTE = "(trimmed for size — use context_lookup)";
const SPAN_TRIMMED_ATTR = ' trimmed="true"';
const BASE_CLOSE = "</compacted-base>";

function spanOpen(n: number, compactedAt: string, reason: string, covers?: string): string {
  // covers = [first summarised message, last summarised message]; the span
  // ends at pi's cut point, which is earlier than the compaction time.
  // Spans written before from/to existed render without covers.
  return `<compacted-span n="${n}"${covers ? ` covers="${covers}"` : ""} compacted-at="${compactedAt}" trigger="${reason}">`;
}

interface LocationEntry { id: string; key: string; kind: string; value: string; display: string }
type StoredSpan = TurnSpan & { at: string; reason: string; from?: string; to?: string };

/** The summary writer is retired. Treat saved model summaries and pre-span
 * mechanical checkpoints as opaque bases. Render only spans after the newest
 * base; earlier raw history stays recoverable. */
function collectBaseAndSpans(branchEntries: SessionEntry[]): {
  base: { kind: "model-summary" | "legacy-checkpoint"; at: string; summary: string } | null;
  spans: StoredSpan[];
} {
  const spanDetails = (e: SessionEntry) => {
    if (e.type !== "compaction") return undefined;
    const d = (e as { details?: Record<string, any> }).details;
    if (!d || d.kind !== MECH_KIND || !Array.isArray(d.span?.lines)) return undefined;
    return d.span as TurnSpan & { at?: unknown; reason?: unknown; from?: unknown; to?: unknown };
  };
  let baseIdx = -1;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    if (branchEntries[i].type !== "compaction") continue;
    if (!spanDetails(branchEntries[i])) {
      baseIdx = i;
      break;
    }
  }
  const baseEntry = baseIdx >= 0 ? branchEntries[baseIdx] : null;
  const base = baseEntry
    ? {
        kind: (((baseEntry as { details?: { kind?: string } }).details?.kind === MECH_KIND) as boolean ? "legacy-checkpoint" : "model-summary") as
          | "model-summary"
          | "legacy-checkpoint",
        at: (baseEntry as { timestamp?: string }).timestamp ?? "",
        summary: (baseEntry as { summary?: string }).summary ?? "",
      }
    : null;
  const spans: StoredSpan[] = [];
  for (let i = Math.max(baseIdx + 1, 0); i < branchEntries.length; i++) {
    const sd = spanDetails(branchEntries[i]);
    if (sd)
      spans.push({
        at: String(sd.at ?? (branchEntries[i] as { timestamp?: string }).timestamp ?? ""),
        reason: String(sd.reason ?? "unknown"),
        // from/to are absent on spans written before they existed — render
        // without covers rather than guessing.
        from: typeof sd.from === "string" && sd.from !== "" ? sd.from : undefined,
        to: typeof sd.to === "string" && sd.to !== "" ? sd.to : undefined,
        lines: sd.lines,
        tools: validatedToolLines(sd),
        turnIds: sd.turnIds,
        readPositions: sd.readPositions,
        expansionAnchors: sd.expansionAnchors,
      });
  }
  return { base, spans };
}

interface FilterRevision {
  compactionId: string;
  summary: string;
  filteredTurnIds: string[];
  keptAsideTurnIds: string[];
  fullProseTurnIds?: string[];
  textModes?: TurnTextModes;
  fidelity?: TurnFidelities;
  slots?: TurnSlot[];
  readRetention: ReadRetention;
  expansionTargets: ExpansionTarget[];
}

const RESTORE_POINT_ENTRY = "transparent-compact:restore-point";

/** A dedicated, non-message node is an exact /tree target even after another
 * revision. Never label the user's leaf: it may already have a bookmark, or
 * selecting it may rewind to its parent and put text in the editor. */
async function saveContextEdit(pi: ExtensionAPI, ctx: ExtensionCommandContext, command: "/filter-turns" | "/retain-reads",
  changes: number, commit: () => void): Promise<string> {
  const manager = ctx.sessionManager, parent = manager.getLeafId();
  pi.appendEntry(RESTORE_POINT_ENTRY);
  const point = manager.getLeafEntry();
  if (point?.type !== "custom" || point.customType !== RESTORE_POINT_ENTRY || point.parentId !== parent || manager.getLabel(point.id))
    throw new Error("Could not identify the new context restore point.");
  const unit = command === "/filter-turns" ? "turn" : "file";
  const detail = changes ? `${changes} ${unit}${changes === 1 ? "" : "s"} changed` : "retained reads refreshed";
  const label = `Before ${command} · ${detail} · ${point.id}`;
  const restore = `Restore: /tree → Ctrl-L → ${label} → No summary. Send a message on the restored branch before quitting so Pi resumes there.`;
  // Older Pi versions advance the in-memory leaf before writing to disk.
  // Newer ones unwind a failed append themselves. Never attach a cleanup
  // entry to a failed revision: that would keep the edit on the active path.
  const rewind = async (failure: string) => {
    try {
      const result = await ctx.navigateTree(point.id, { summarize: false });
      if (result.cancelled || manager.getLeafId() !== point.id) throw new Error("Pi did not return to the restore point");
    } catch (rollback) {
      const recovery = manager.getLabel(point.id) === label ? restore : `Check /tree for entry ${point.id}.`;
      throw new Error(`${failure}. Rollback failed: ${errMsg(rollback)}. The edit may still be active. ${recovery}`);
    }
  };
  let beforeWrite = manager.getLeafId();
  try {
    pi.setLabel(point.id, label);
    beforeWrite = manager.getLeafId();
    commit();
  } catch (error) {
    if (manager.getLeafId() !== beforeWrite) await rewind(errMsg(error));
    // Clearing the label also records the restored branch for the next resume.
    if (manager.getLabel(point.id) === label) {
      const beforeCleanup = manager.getLeafId();
      try { pi.setLabel(point.id, undefined); }
      catch (cleanup) {
        const failure = `${errMsg(error)}. Restore point cleanup failed: ${errMsg(cleanup)}`;
        if (manager.getLeafId() !== beforeCleanup) await rewind(failure);
        throw new Error(`${failure}. Previous context active in memory. ${restore}`);
      }
    }
    throw new Error(`${errMsg(error)}. Previous context still active.`);
  }
  return restore;
}

function checkpointLocations(entries: SessionEntry[]): LocationEntry[] {
  return (latestVerbatimCompaction(entries)?.details as { locations?: LocationEntry[] } | undefined)?.locations ?? [];
}

function latestFilterRevision(entries: SessionEntry[]) {
  const compaction = latestVerbatimCompaction(entries);
  if (!compaction) return;
  const entry = entries.slice(entries.indexOf(compaction) + 1).findLast((entry) =>
    entry.type === "custom" && entry.customType === FILTER_REVISION_ENTRY &&
    (entry.data as FilterRevision)?.compactionId === compaction.id);
  return entry?.type === "custom" ? entry as typeof entry & { data: FilterRevision } : undefined;
}

function filteredTurns(entries: SessionEntry[]): string[] {
  return latestFilterRevision(entries)?.data.filteredTurnIds ??
    (latestVerbatimCompaction(entries)?.details as { filteredTurnIds?: string[] } | undefined)?.filteredTurnIds ?? [];
}

function keptAsideTurns(entries: SessionEntry[]): string[] {
  return latestFilterRevision(entries)?.data.keptAsideTurnIds ??
    (latestVerbatimCompaction(entries)?.details as { keptAsideTurnIds?: string[] } | undefined)?.keptAsideTurnIds ?? [];
}

function turnFidelities(entries: SessionEntry[]): TurnFidelities {
  const revision = latestFilterRevision(entries);
  return revision ? revision.data.fidelity ?? {} :
    (latestVerbatimCompaction(entries)?.details as { fidelity?: TurnFidelities } | undefined)?.fidelity ?? {};
}

function fullProseTurns(entries: SessionEntry[]): string[] {
  const revision = latestFilterRevision(entries);
  return (revision ? revision.data : latestVerbatimCompaction(entries)?.details as Pick<FilterRevision, "fullProseTurnIds"> | undefined)
    ?.fullProseTurnIds ?? [];
}

function turnTextModes(entries: SessionEntry[]): TurnTextModes {
  const revision = latestFilterRevision(entries);
  return (revision ? revision.data : latestVerbatimCompaction(entries)?.details as Pick<FilterRevision, "textModes"> | undefined)
    ?.textModes ?? {};
}

function checkpointExpansionTargets(entries: SessionEntry[]): ExpansionTarget[] {
  const revision = latestFilterRevision(entries);
  return (revision ? revision.data : latestVerbatimCompaction(entries)?.details as Pick<FilterRevision, "expansionTargets"> | undefined)
    ?.expansionTargets ?? [];
}

function projectCheckpoint(messages: AgentMessage[], entries: SessionEntry[], model: ExtensionContext["model"]): AgentMessage[] {
  const compaction = latestVerbatimCompaction(entries), revision = latestFilterRevision(entries);
  const fidelity = turnFidelities(entries);
  if (!compaction || (!revision && !Object.keys(fidelity).length)) return messages;
  const saved = revision?.data ?? compaction.details as { slots?: TurnSlot[] };
  if (messages.some((message) => isExpandedCheckpoint(message, revision?.data.summary ?? compaction.summary))) return messages;
  // Expand only the active checkpoint using generated offsets, not historical
  // text patterns. Original records and the retained tail remain untouched.
  return messages.flatMap((message) => message.role === "compactionSummary"
    ? expandCheckpoint(message, revision?.data.summary ?? message.summary, saved.slots ?? [], fidelity, entries, compaction.firstKeptEntryId, model)
    : [message]);
}

// Match Pi's prepared messages to their source entries, including explicit
// context replacements and generated custom messages. No raw bodies are stored.
function preparedMessageSources(entries: SessionEntry[], messages: AgentMessage[]): (MessageSource | null)[] {
  const owners = turnOwners(entries);
  const queues = new Map<string, MessageSource[]>();
  for (const projected of buildSessionProjection(entries).entries) {
    if (projected.sourceEntry.type === "compaction") continue;
    for (const message of projected.messages) {
      const key = JSON.stringify(message);
      const queue = queues.get(key) ?? [];
      queue.push({ entryId: projected.sourceEntry.id, owner: owners.get(projected.sourceEntry.id) ?? null });
      queues.set(key, queue);
    }
  }
  return messages.map((message) => queues.get(JSON.stringify(message))?.shift() ?? null);
}

function filterChoices(entries: SessionEntry[], spans: TurnSpan[], excluded: Set<string>, firstKeptEntryId: string,
  retained: ReadOutput[], selected = excluded, prose?: { maxUserPromptChars: number; maxAssistantProseChars: number; full: Set<string> }) {
  const fidelity = turnFidelities(entries), textModes = turnTextModes(entries);
  const owners = turnOwners(entries), flagged = preflaggedTurns(entries);
  const cut = entries.findIndex((entry) => entry.id === firstKeptEntryId);
  const tailOwners = new Set(entries.slice(cut).filter((entry) => entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary")
    .map((entry) => owners.get(entry.id)));
  const lines = new Map<string, string[]>();
  const locationRefs = new Map<string, Map<number, string[]>>();
  let readNative: ReturnType<typeof fidelityReader> | undefined;
  // Preview what PROSE + SIG would restore, including selected reads hidden by
  // text-only modes, supplied by native turns or marked as belonging to pruned turns.
  const inline = retainReadSpans(spans, retained.filter((read) =>
    entries.findIndex((entry) => entry.id === read.entryId) < cut), new Set());
  const truncated = new Set(prose?.full);
  if (prose) for (const target of checkpointExpansionTargets(entries)) {
    const owner = target.source.kind === "prose" ? owners.get(target.source.entryId) : undefined;
    if (owner) truncated.add(owner);
  }
  for (const span of inline.spans) {
    const limited = prose && limitProseLines(span, prose.maxUserPromptChars, prose.maxAssistantProseChars);
    // Carry validated references through retained-read insertion and grouping.
    const tools = new Map(span.tools?.lines.map((row) => [row.index, row.calls]));
    span.lines.forEach((line, index) => {
      const owner = span.turnIds?.[index];
      if (!owner) return;
      const group = lines.get(owner) ?? [];
      const refs = tools.get(index)?.flatMap((call) => call.locations ?? []);
      if (refs?.length) {
        const rows = locationRefs.get(owner) ?? new Map<number, string[]>();
        rows.set(group.length, [...new Set(refs)]);
        locationRefs.set(owner, rows);
      }
      group.push(line); lines.set(owner, group);
      if (limited && limited[index] !== line) truncated.add(owner);
    });
  }
  const choices = entries.filter((entry) => entry.type === "message" && entry.message.role === "user").map((entry): FilterTurn => {
    const content = lines.get(entry.id) ?? [];
    const deferred = tailOwners.has(entry.id);
    const unavailable = deferred ? (flagged.has(entry.id) ? undefined : "in retained recent tail")
      : content.length === 0 ? "not individually represented in checkpoint" : undefined;
    const cache = new Map<string, { tokens: number; lines: string[] }>();
    return { id: entry.id, fidelity: fidelity[entry.id], textMode: textModes[entry.id], proseTruncated: !unavailable && !deferred && truncated.has(entry.id),
      fullProse: prose?.full.has(entry.id), fidelityInfo: (mode) => {
      if (!cache.has(mode)) {
        readNative ??= fidelityReader(entries, firstKeptEntryId);
        const messages = readNative(entry.id, mode);
        let preview: string[] | undefined;
        cache.set(mode, { tokens: messageTokens(messages), get lines() { return preview ??= previewMessages(messages); } });
      }
      return cache.get(mode)!;
    }, label: content[0] ?? `[User]: ${entry.type === "message" ? textOf((entry.message as any).content).text : ""}`,
      lines: content, locationRefs: locationRefs.get(entry.id), selected: excluded.has(entry.id) || (!unavailable && selected.has(entry.id)),
      filtered: excluded.has(entry.id), deferred, unavailable };
  });
  return { choices, retainedReads: inline.placed };
}

function applyTurnSelection(choices: FilterTurn[], result: TurnSelection, preflags: Set<string>,
  excluded: Set<string>, keptAsides: Set<string>, fidelity: TurnFidelities, fullProse: Set<string>, textModes: TurnTextModes): number {
  const selected = new Set(result.pruned), restoreProse = new Set(result.fullProse);
  let changes = 0;
  for (const turn of choices) {
    if (turn.unavailable) continue;
    const wasKept = keptAsides.has(turn.id);
    if (!turn.deferred) {
      if (selected.has(turn.id)) excluded.add(turn.id); else excluded.delete(turn.id);
      if (!selected.has(turn.id) && result.fidelity[turn.id]) fidelity[turn.id] = result.fidelity[turn.id];
      else delete fidelity[turn.id];
      const textMode = result.textModes?.[turn.id];
      if (!selected.has(turn.id) && !fidelity[turn.id] && textMode) textModes[turn.id] = textMode; else delete textModes[turn.id];
      if (!selected.has(turn.id) && !fidelity[turn.id] && !textModes[turn.id] && turn.proseTruncated && restoreProse.has(turn.id)) fullProse.add(turn.id);
      else fullProse.delete(turn.id);
    }
    if (preflags.has(turn.id)) {
      if (selected.has(turn.id)) keptAsides.delete(turn.id); else keptAsides.add(turn.id);
    }
    // Count each turn once, even when changing mode also clears an aside flag.
    if (wasKept !== keptAsides.has(turn.id) || !!turn.filtered !== excluded.has(turn.id) ||
        !!turn.fullProse !== fullProse.has(turn.id) || turn.fidelity !== fidelity[turn.id] || turn.textMode !== textModes[turn.id]) changes++;
  }
  return changes;
}

const RECOVERY_SOURCE_GUIDANCE = "Re-read project files for their current contents. Prefer lookup for what was observed earlier or to avoid repeating slow external research or expensive computations; cheap local rereads and recomputations remain reasonable.";
const RECOVERY_SCOPE_RULE = "Use the recovery tools for history established by this conversation or its checkpoint, not project discovery, requirements never supplied, other sessions, or abandoned branches.";

const FULL_TAIL_NOTICE = "The recent uncompacted tail remains visible in full.";
const TRIMMED_TAIL_NOTICE = "The recent tail retains at most the last two sentences of reasoning per pre-compaction reply. You can recover the original from the session if needed.";
const REORIENT_BLOCK = `**Post-compaction re-orientation.** ${RECOVERY_HISTORY_NOTE} ${FULL_TAIL_NOTICE}
1. **Restore only information needed to continue the current task.** Re-read project files when you need their current contents; cheap local rereads and recomputations are reasonable. If you need an earlier observation, the source of a finding, or the reason for a conclusion that compaction hid, use \`context_lookup\`. This can avoid repeating slow or unreliable research. Restore inputs, not completed actions: do not redo writes, edits, or other state-changing actions merely because their results are hidden. **Before using \`write\` to replace an existing file, re-read it unless its current contents are already visible in context. Do not reconstruct unchanged sections from memory.**
2. **Distinguish earlier claims from supporting evidence.** Retained assistant prose records what was said, not independent verification. If a task-relevant claim has uncertain provenance or conflicts with new evidence, check its supporting output (using \`context_lookup\` if hidden) or the current source before treating it as established. Historical outputs do not establish current file or build/test state.`;

const RECOVERY_INSTRUCTIONS = `**Recovering hidden details.** Use \`context_lookup\` with a specific historical question. The full session transcript is available to the subagent, which searches it and returns relevant findings.`;

const EVIDENCE_BOUNDARY_RULE = "**Compacted checkpoint boundary:** Tool stubs omit supporting details. Most output and detailed payloads are omitted. Inline observations are historical, not verification of unshown details or current state. Prefer `context_lookup` for omitted observations or provenance. To expand a specific visible tool stub or truncated passage directly, quote it to `context_expand`. Inspect sources for current state.";

const REORIENT_MESSAGE = "transparent-compact:reorient";

function latestVerbatimCompaction(entries: SessionEntry[]) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "compaction")
      return (entry.details as { kind?: string } | undefined)?.kind === MECH_KIND ? entry : undefined;
  }
}

function reorientationText(entries: SessionEntry[], filtered: boolean, fidelity: boolean): string {
  return `${recoveryText(entries, REORIENT_BLOCK)}${filtered ? `\n\n${FILTER_EXPLANATION}` : ""}${fidelity ? `\n\n${FIDELITY_EXPLANATION}` : ""}`;
}

function reorientationMessage(entries: SessionEntry[], compactionId: string, revisionId = compactionId) {
  return { customType: REORIENT_MESSAGE, display: false,
    content: reorientationText(entries, filteredTurns(entries).length > 0, Object.keys(turnFidelities(entries)).length > 0),
    details: { compactionId, ...(revisionId !== compactionId ? { revisionId } : {}) } };
}

function isReorientation(msg: AgentMessage): boolean {
  return msg.role === "custom" && msg.customType === REORIENT_MESSAGE;
}

/** The provider or preference can change after the reminder was saved. */
function withTrimmedTailNotice(msg: AgentMessage): AgentMessage {
  return msg.role === "custom" && isReorientation(msg) && typeof msg.content === "string"
    ? { ...msg, content: msg.content.replace(FULL_TAIL_NOTICE, TRIMMED_TAIL_NOTICE) } : msg;
}

function reorientationFor(record: { customType: string; details?: unknown }, compactionId: string, revisionId: string): boolean {
  const details = record.details as { compactionId?: string; revisionId?: string } | undefined;
  return record.customType === REORIENT_MESSAGE && details?.compactionId === compactionId &&
    (details.revisionId ?? details.compactionId) === revisionId;
}

function hasReorientation(entries: SessionEntry[], compactionId: string, revisionId: string): boolean {
  return entries.some((entry) => entry.type === "custom_message" && reorientationFor(entry, compactionId, revisionId));
}

/** Keep one current checklist, last on the first request and in historical order after that. */
function projectReorientation(messages: AgentMessage[], entries: SessionEntry[], pendingCompactionId?: string): {
  messages: AgentMessage[]; missing?: ReturnType<typeof reorientationMessage>;
} {
  const compaction = latestVerbatimCompaction(entries);
  const anchor = latestFilterRevision(entries) ?? compaction;
  const selected = compaction && anchor ? messages.findLastIndex((m) => m.role === "custom" && reorientationFor(m, compaction.id, anchor.id)) : -1;
  const result = messages.filter((m, i) => !isReorientation(m) || i === selected);
  if (!compaction || !anchor || (selected < 0 && compaction.id !== pendingCompactionId)) return { messages: result };
  const answered = entries.slice(entries.indexOf(anchor) + 1).some((e) =>
    e.type === "message" && e.message.role === "assistant" &&
    e.message.stopReason !== "aborted" && e.message.stopReason !== "error");
  if (answered) return { messages: result };
  if (selected >= 0) return { messages: [...messages.filter((m) => !isReorientation(m)), messages[selected]] };
  if (hasReorientation(entries, compaction.id, anchor.id) || !messages.some((m) => m.role === "compactionSummary")) return { messages: result };
  const missing = reorientationMessage(entries, compaction.id, anchor.id);
  return { messages: [...result, { role: "custom", timestamp: Date.now(), ...missing }], missing };
}

/** Attribute generated notice costs without touching quoted historical text.
 * Notices occur only in the generated prefix, before SECTION_HEADER. Using the
 * real estimator on counterfactual messages keeps counts tied to current text.
 */
function contextNoticeTokens(messages: AgentMessage[], reminder: AgentMessage): NoticeTokens {
  const first = messages.find((message) => message.role === "compactionSummary");
  if (!first || first.role !== "compactionSummary" || reminder.role !== "custom" || typeof reminder.content !== "string")
    throw new Error("Cannot identify generated context notices.");
  const end = first.summary.indexOf(SECTION_HEADER);
  if (end < 0) throw new Error("Cannot identify the checkpoint introduction.");
  let header = first.summary.slice(0, end), content = reminder.content;
  const body = first.summary.slice(end);
  const notes: NoticeTokens = { pruning: 0, fidelity: 0 };
  const parts: [keyof NoticeTokens, string][] = [["pruning", FILTER_EXPLANATION], ["fidelity", FIDELITY_EXPLANATION]];
  for (const [kind, text] of parts) {
    const before = messageTokens([{ ...first, summary: header + body }, { ...reminder, content }]);
    header = header.replace(`${text}\n`, "");
    content = content.replace(`\n\n${text}`, "");
    notes[kind] = before - messageTokens([{ ...first, summary: header + body }, { ...reminder, content }]);
  }
  return notes;
}

function estimateCheckpoint(pi: ExtensionAPI, ctx: ExtensionContext, opts: {
  entries: SessionEntry[]; boundary: string; summary: string; slots: TurnSlot[]; fidelity: TurnFidelities; filtered: boolean;
  tail: AgentMessage[]; dropThinking: boolean;
}, withNotices = false): ContextEstimate {
  const { entries, boundary, summary, slots, fidelity, filtered, tail, dropThinking } = opts;
  const active = new Set(pi.getActiveTools());
  const tools = pi.getAllTools().filter((tool) => active.has(tool.name))
    .map(({ name, description, parameters }) => ({ name, description, parameters }));
  const savedReminder: AgentMessage = { role: "custom", customType: REORIENT_MESSAGE, display: false, timestamp: 0,
    content: reorientationText(entries, filtered, Object.keys(fidelity).length > 0) };
  const reminder = dropThinking ? withTrimmedTailNotice(savedReminder) : savedReminder;
  const messages = checkpointContextMessages(summary, slots, fidelity, entries, boundary, tail);
  const system = normalizeContext({ systemPrompt: ctx.getSystemPrompt(), tools, messages: [] }).messages;
  const estimate = estimateContext([...system, ...frameCheckpoint(messages), reminder], ctx);
  return { ...estimate, ...(withNotices ? { noticeTokens: contextNoticeTokens(messages, reminder) } : {}) };
}

function buildMechanicalSummary(opts: {
  reason: string; // pi's raw reason: "manual" | "threshold" | "overflow"
  branchEntries: SessionEntry[];
  now: string;
  spanLines: string[]; // this compaction's own span, un-capped
  rebuildExisting?: boolean; // no new span or boundary
  spanTools?: ToolLines; // display records; no raw command/program payloads
  locations?: LocationEntry[];
  spanTurnIds?: (string | null)[];
  spanReadPositions?: ReadPosition[];
  spanExpansionAnchors?: ExpansionAnchor[];
  expansionTargets?: ExpansionTarget[]; // output: final visible fragments and internal provenance
  previewRows?: CheckpointRow[]; // UI only: never added to a checkpoint or revision
  filteredTurnIds?: string[];
  fullProseTurnIds?: Set<string>;
  textModes?: TurnTextModes;
  fidelity?: TurnFidelities;
  slots?: TurnSlot[]; // generated output placements; no raw payloads
  spanFrom?: string; // ISO timestamp of the first summarised message
  spanTo?: string; // ISO timestamp of the last summarised message
  firstKeptEntryId?: string; // start of the verbatim (uncompacted) tail
  readRetention: ReadRetention;
  cwd: string;
  maxUserPromptChars: number;
  maxAssistantProseChars: number;
  notify: (msg: string) => void;
  capLimit?: number;
}): { summary: string; capChange?: CapChange } {
  const guidance = (text: string) => recoveryText(opts.branchEntries, text);
  const { base, spans } = collectBaseAndSpans(opts.branchEntries);
  const fidelity = opts.fidelity ?? {};
  const native = Object.keys(fidelity).length ? fidelityMessages(opts.branchEntries, fidelity, opts.firstKeptEntryId!) : new Map<string, AgentMessage[]>();
  const nativeMessages = [...native.values()].flat();
  const nativeChars = estimatedChars(messageTokens(nativeMessages));
  const excluded = new Set(opts.filteredTurnIds);
  const retained = retainedReadOutputs(readCatalog(opts.branchEntries, opts.cwd), opts.readRetention,
    opts.branchEntries, opts.firstKeptEntryId, fidelity, opts.textModes);
  const inserted = retainReadSpans(opts.rebuildExisting ? spans : [...spans, {
    at: opts.now, reason: opts.reason, from: opts.spanFrom, to: opts.spanTo,
    lines: opts.spanLines, tools: opts.spanTools, turnIds: opts.spanTurnIds, readPositions: opts.spanReadPositions,
    expansionAnchors: opts.spanExpansionAnchors,
  }], retained, excluded);
  if (inserted.unplaced.length) throw new Error(`Cannot retain read ${inserted.unplaced[0].entryId} (${inserted.unplaced[0].path}): its original position is not in a verbatim span. Choose another read or set it to OFF.`);
  const rendered = fidelitySpans(filterSpans(inserted.spans, excluded, opts.textModes), fidelity);
  let fullProseChars = 0;
  const allSpans = opts.fullProseTurnIds?.size ? rendered.spans.map((span) => {
    const protectedLines = [...(span.protectedLines ?? [])];
    span.lines.forEach((line, index) => {
      const owner = span.turnIds?.[index];
      if (!owner || !opts.fullProseTurnIds!.has(owner) || !isProseLine(line)) return;
      protectedLines.push(index);
      fullProseChars += line.length + 1;
    });
    return { ...span, protectedLines };
  }) : rendered.spans;
  const locations = new Locations(opts.cwd, opts.locations ?? checkpointLocations(opts.branchEntries));
  const dictionary = (ids: string[]) => locations.render(new Set(ids));
  const dictionaryCost = (ids: string[]) => { const text = dictionary(ids); return text ? text.length + 2 : 0; };
  const coversOf = (s: { from?: string; to?: string }): string | undefined => (s.from && s.to ? `${s.from} → ${s.to}` : undefined);

  // Inline reads count in span size exactly once and are structurally protected
  // from capping. The opaque base and native messages remain fixed overhead.
  const baseOpen = base ? `<compacted-base kind="${base.kind}" compacted-at="${base.at}">` : "";
  const retainedChars = rendered.spans.reduce((total, span) => total + (span.protectedLines ?? [])
    .filter((index) => !rendered.markers.has(span.turnIds?.[index] ?? ""))
    .reduce((n, index) => n + span.lines[index].length + 1, 0), 0);
  let overhead = nativeChars + SECTION_HEADER.length + 2;
  if (base) overhead += baseOpen.length + 1 + BASE_CLOSE.length + 2 + base.summary.length;
  overhead += allSpans.reduce(
    (a, s, i) => a + spanOpen(i + 1, s.at, s.reason, coversOf(s)).length + SPAN_TRIMMED_ATTR.length + TIGHTENED_ATTR.length + 2 + guidance(SPAN_TRIMMED_NOTE).length + 1 + SPAN_CLOSE.length + 2,
    0,
  );
  // Closing line: where the verbatim (uncompacted) tail begins. Spans end at
  // pi's cut point, which is earlier than the compaction time — the tail is
  // named by the first kept entry's timestamp (no time if it cannot be found).
  const keptEntry = opts.firstKeptEntryId ? opts.branchEntries.find((e) => e.id === opts.firstKeptEntryId) : undefined;
  const keptTime = (keptEntry as { timestamp?: unknown } | undefined)?.timestamp;
  const closingLine =
    typeof keptTime === "string" && keptTime !== ""
      ? `Conversation from ${keptTime} onward continues verbatim below — it was not compacted.`
      : `Conversation continues verbatim below — it was not compacted.`;
  overhead += closingLine.length + 2;
  const displayLines = allSpans.map((span) => labelOpaqueToolRows(span,
    limitProseLines(span, opts.maxUserPromptChars, opts.maxAssistantProseChars, guidance)));
  const anchors = opts.expansionTargets && allSpans.map((span) => {
    const rows = new Map<number, ExpansionAnchor[]>();
    for (const anchor of span.expansionAnchors ?? []) {
      const group = rows.get(anchor.index) ?? []; group.push(anchor); rows.set(anchor.index, group);
    }
    return rows;
  });
  const maxChars = opts.capLimit;
  if (maxChars !== undefined && base && base.summary.length > maxChars)
    opts.notify(`transparent-compact: the base block alone is ${base.summary.length.toLocaleString()} chars (budget ${maxChars.toLocaleString()}); it is kept un-capped`);
  if (maxChars !== undefined && retainedChars > maxChars)
    opts.notify(`transparent-compact: retained reads alone are ${retainedChars.toLocaleString()} chars (budget ${maxChars.toLocaleString()}); they are kept un-capped`);
  if (maxChars !== undefined && fullProseChars > maxChars)
    opts.notify(`transparent-compact: FULL PROSE alone is ${fullProseChars.toLocaleString()} chars (budget ${maxChars.toLocaleString()}); it is kept un-capped`);
  if (maxChars !== undefined && nativeChars > maxChars)
    opts.notify(`transparent-compact: full-fidelity turns alone are ~${nativeChars.toLocaleString()} estimated chars (budget ${maxChars.toLocaleString()}); they are kept un-capped.`);
  const owners = opts.previewRows && allSpans.map((): (string | null)[] => []);
  const capped = capSpans(allSpans, maxChars === undefined ? undefined : Math.max(500, maxChars - overhead), dictionaryCost, guidance,
    (anchors || owners) && ((span, index, text, calls, outputIndex) => {
      if (owners) {
        // A folded tool prefix can join rows. Only an unambiguous owner is editable.
        const rows = owners[span], id = allSpans[span].turnIds?.[index] ?? null;
        rows[outputIndex] = outputIndex === rows.length || rows[outputIndex] === id ? id : null;
      }
      for (const anchor of anchors?.[span].get(index) ?? []) {
        if (anchor.source.kind === "prose" && text === allSpans[span].lines[index]) continue;
        const display = anchor.callIndex === undefined ? text : calls?.find((call) => call.index === anchor.callIndex)?.text;
        if (display) opts.expansionTargets?.push({ text: display, source: anchor.source });
      }
    }), displayLines);
  const capChange = capped.trimmed.some(Boolean) ? "trimmed" : capped.tightened.some(Boolean) ? "tightened" : undefined;

  const parts: string[] = [];
  const { previewRows } = opts;
  const partOwners = previewRows && new Map<number, string>();
  parts.push("## Verbatim compaction checkpoint");
  parts.push(CHECKPOINT_EXPLANATION);
  if (opts.filteredTurnIds?.length) parts.push(FILTER_EXPLANATION);
  if (native.size) parts.push(FIDELITY_EXPLANATION);
  if (base?.kind === "model-summary") {
    parts.push(guidance(MIXED_CONTEXT_WARNING));
    opts.notify(guidance(MIXED_CONTEXT_WARNING));
  }
  parts.push(TOOL_DISPLAY_EXPLANATION);
  parts.push("- [tool error] means the result was flagged as an error; [unknown] means no safely matched result/status. Unlabelled does NOT establish exit 0 or passing tests. → exit N is a reported shell status; outputs show selected quotes or extracts of full output.");
  parts.push(guidance("- Custom-message stubs may quote displayed text; full text remains in the session."));
  parts.push(
    "- pi keeps the most recent part of the conversation verbatim. The spans below cover only what came *before* that. The retained verbatim conversation begins after the explicit boundary marker at the end of this checkpoint.",
  );
  parts.push("");
  parts.push(guidance(RECOVERY_INSTRUCTIONS));
  parts.push("");
  parts.push(SECTION_HEADER);
  parts.push("");
  if (base) parts.push(`${baseOpen}\n${base.summary.replace(/\n+$/, "")}\n${BASE_CLOSE}`);
  if (!base && !capped.lines.length) parts.push(guidance("(no user or assistant prose in these spans — use context_lookup)"));
  capped.lines.forEach((lines, i) => {
    if (base || i) parts.push("");
    const s = allSpans[i], trimmed = capped.trimmed[i];
    const open = spanOpen(i + 1, s.at, s.reason, coversOf(s));
    const attributes = (capped.tightened[i] ? TIGHTENED_ATTR : "") + (trimmed ? SPAN_TRIMMED_ATTR : "");
    parts.push(attributes ? `${open.slice(0, -1)}${attributes}>` : open);
    if (trimmed) parts.push(guidance(SPAN_TRIMMED_NOTE));
    lines.forEach((text, index) => {
      const id = owners?.[i][index];
      if (id) partOwners?.set(parts.length, id);
      parts.push(text);
    });
    parts.push(SPAN_CLOSE);
  });
  // The location dictionary stays above the LAST checkpoint line; everything
  // after that line is Pi's verbatim tail.
  const locationTable = dictionary(capped.locationIds);
  if (locationTable) parts.push("", "The following location dictionary resolves `@N` references above; it is not part of the conversation.", locationTable);
  parts.push("");
  parts.push(guidance(EVIDENCE_BOUNDARY_RULE));
  parts.push("");
  parts.push(closingLine);

  const summary = parts.join("\n");
  if (native.size && !opts.slots) throw new Error("Missing full-fidelity placement output.");
  opts.slots?.push(...locateSlots(summary, rendered.markers, fidelity));
  if (previewRows) parts.forEach((text, i) => previewRows.push({ text, turnId: partOwners?.get(i) }));
  return { summary, capChange };
}

// ============================================================================
// context_lookup subagent: searches the transcript in its own context
// ============================================================================

interface Transcript {
  /** Logical transcript name for subagent citations; never a filesystem path. */
  name: string;
  file: string;
  /** Rendered raw branch, with physical lines and an authoritative entry index. */
  lines: string[];
  index: TranscriptIndexEntry[];
}

/** Entry/section owning a physical line. Only the renderer index is trusted:
 * ENTRY-like text and rules inside tool output cannot spoof attribution. */
function entryAt(lines: string[], idx: number, index: TranscriptIndexEntry[]): { id: string; header: string; section?: string } | undefined {
  const lineNo = idx + 1;
  let lo = 0;
  let hi = index.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (index[mid].startLine <= lineNo) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return undefined;
  const e = index[found];
  if (lineNo > e.endLine) return undefined;
  let section: string | undefined;
  for (const s of e.sections ?? []) if (s.startLine <= lineNo) section = s.kind;
  return { id: e.id, header: lines[e.startLine - 1] ?? "", section };
}

// Keep page boundaries between Unicode characters, never inside a surrogate pair.
function characterBoundary(text: string, start: number, end: number): number {
  const prev = text.charCodeAt(end - 1), next = text.charCodeAt(end);
  return end > start && prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? end - 1 : end;
}

// An entry-id boundary pins a paginated listing/search while new tool calls
// and results append to the branch. It is not a snapshot or a filesystem path.
function transcriptWindow(transcripts: Transcript[], file?: string, throughEntry?: string): Transcript[] {
  const targets = file ? transcripts.filter((d) => d.name === file) : transcripts;
  if (!throughEntry) return targets;
  const bounded: Transcript[] = [];
  for (const d of targets) {
    const at = d.index.findIndex((e) => e.id === throughEntry);
    if (at >= 0) bounded.push({ ...d, lines: d.lines.slice(0, d.index[at].endLine), index: d.index.slice(0, at + 1) });
  }
  if (!bounded.length) throw new Error(`Pagination boundary ENTRY "${throughEntry}" is not on this transcript branch. Restart at offset=0 (and charOffset=0 for grep) without throughEntry.`);
  return bounded;
}

// Offsets count JavaScript string characters (UTF-16 code units), not tokens.
// Pagination never discards a suffix: even a single enormous physical line is
// accessible. Only response payloads are capped; small status/cursor notes are extra.
interface PageCursor { offset: number; charOffset?: number; throughEntry?: string }
type OnContinuation = (cursor: PageCursor) => void;

function pageText(text: string, opts: { offset?: number; maxChars: number; maxLines?: number; attribution: string; continuation?: string; onContinuation?: OnContinuation }): string {
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  if (offset >= text.length) return `No more content at offset=${offset} (${text.length} total characters).`;
  let end = Math.min(text.length, offset + opts.maxChars);
  if (opts.maxLines !== undefined) {
    let lines = 0;
    for (let i = offset; i < end; i++) {
      if (text[i] === "\n" && ++lines >= opts.maxLines) { end = i + 1; break; }
    }
  }
  end = characterBoundary(text, offset, end);
  const prefix = offset > 0 ? `[Continuation: ${truncateHead(opts.attribution, 1_000)}; offset=${offset}]\n` : "";
  const body = text.slice(offset, end);
  const notice = end < text.length
    ? `\n[Page limited: characters ${offset}–${end - 1} of ${text.length}; ${text.length - end} characters remain. Continue with the same parameters and offset=${end}${opts.continuation ?? ""}.]`
    : "";
  if (end < text.length && end > offset) opts.onContinuation?.({ offset: end });
  return prefix + body + notice;
}

function listEntries(transcripts: Transcript[], opts: { file?: string; offset?: number; throughEntry?: string } = {}, onContinuation?: OnContinuation): string {
  const targets = transcriptWindow(transcripts, opts.file, opts.throughEntry);
  const throughEntry = targets.length === 1 ? targets[0].index.at(-1)?.id : undefined;
  const parts: string[] = [];
  for (const d of targets) {
    const rows = d.index.map((e) => {
      const header = d.lines[e.startLine - 1] ?? "";
      const next = d.lines[e.startLine] ?? "";
      const preview = next.trim() !== "" && !next.startsWith(HR) ? `  ${next.trim().slice(0, 90)}` : "";
      return `${header}${preview}`;
    });
    parts.push(`### ${d.name} (${rows.length} entries)\n${rows.join("\n")}`);
  }
  return parts.length ? pageText(parts.join("\n\n"), {
    offset: opts.offset, maxChars: cfg.listMaxChars, attribution: `entry listing for ${targets.map((t) => t.name).join(", ")}`,
    continuation: throughEntry ? `, throughEntry=${JSON.stringify(throughEntry)}` : "",
    onContinuation: (cursor) => onContinuation?.({ ...cursor, throughEntry }),
  }) : "(no transcript entries)";
}

interface GrepOptions { pattern: string; file?: string; before?: number; after?: number; maxMatches?: number; offset?: number; charOffset?: number; throughEntry?: string }
function grepTranscript(transcripts: Transcript[], opts: GrepOptions, onContinuation?: OnContinuation): string {
  const targets = transcriptWindow(transcripts, opts.file, opts.throughEntry);
  const throughEntry = targets.length === 1 ? targets[0].index.at(-1)?.id : undefined;
  let re: RegExp;
  try {
    re = new RegExp(opts.pattern, "i");
  } catch {
    re = new RegExp(opts.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
  const before = Math.max(0, Math.floor(opts.before ?? 2));
  const after = Math.max(0, Math.floor(opts.after ?? 6));
  const maxMatches = Math.max(1, Math.floor(opts.maxMatches ?? 15));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const startCharOffset = Math.max(0, Math.floor(opts.charOffset ?? 0));
  let charOffset = startCharOffset;
  const hits: { transcript: Transcript; line: number }[] = [];
  for (const d of targets) {
    for (let i = 0; i < d.lines.length; i++) if (re.test(d.lines[i])) hits.push({ transcript: d, line: i });
  }
  if (hits.length === 0) return `No matches for /${opts.pattern}/ in ${targets.map((t) => t.name).join(", ") || "(no transcripts)"}.`;
  if (offset >= hits.length) return `No more matches at offset=${offset} (${hits.length} total matches).`;

  const out: string[] = [];
  let size = 0;
  let next = offset;
  for (; next < hits.length && next < offset + maxMatches; next++) {
    const { transcript: d, line: i } = hits[next];
    const entry = entryAt(d.lines, i, d.index);
    const header = truncateHead(`--- ${d.name} line ${i + 1}${entry ? `  << ${entry.header}${entry.section ? `  [${entry.section}]` : ""}` : ""}`, 1_000);
    const from = Math.max(0, i - before);
    const to = Math.min(d.lines.length - 1, i + after);
    const body = d.lines.slice(from, to + 1).map((l, n) => (n + from === i ? `>> ${l}` : `   ${l}`)).join("\n");
    if (charOffset >= body.length) return `Invalid charOffset=${charOffset} for match offset=${next}: the current rendered context has only ${body.length} characters. charOffset is valid only with the same pattern, file, before/after, and throughEntry as the page that issued it. Restart this match at offset=${next} with charOffset=0, keeping your intended search/context parameters.`;
    const prefix = `${header}${charOffset ? `  [match offset=${next}, charOffset=${charOffset}]` : ""}\n`;
    const available = cfg.grepMaxChars - size - prefix.length - (out.length ? 2 : 0);
    if (available <= 0) break;
    const end = characterBoundary(body, charOffset, Math.min(body.length, charOffset + available));
    if (end === charOffset) break;
    const chunk = prefix + body.slice(charOffset, end);
    out.push(chunk);
    size += chunk.length + (out.length > 1 ? 2 : 0);
    if (end < body.length) { charOffset = end; break; }
    charOffset = 0;
  }
  const notice = next < hits.length
    ? `\n[Page limited: ${hits.length} total matches; ${hits.length - next} matches remain${charOffset ? " (including the partially shown match)" : ""}. Continue with the same parameters and offset=${next}, charOffset=${charOffset}${throughEntry ? `, throughEntry=${JSON.stringify(throughEntry)}` : ""}.]`
    : "";
  if (next < hits.length && (next > offset || charOffset > startCharOffset)) {
    onContinuation?.({ offset: next, charOffset, throughEntry });
  }
  return out.join("\n\n") + notice;
}

function showEntry(transcripts: Transcript[], opts: { id: string; includeRelated?: boolean; file?: string; maxLines?: number; offset?: number }, onContinuation?: OnContinuation): string {
  const targets = opts.file ? transcripts.filter((d) => d.name === opts.file) : transcripts;
  const out: string[] = [];
  const headers: string[] = [];
  for (const d of targets) {
    const e = d.index.find((x) => x.id === opts.id);
    if (!e) continue;
    const ids = new Set([e.id, ...(opts.includeRelated === true ? e.relatedIds ?? [] : [])]);
    // Chronological, one-hop expansion: a result includes its originating
    // assistant, not all sibling outputs. An assistant includes its results.
    for (const entry of d.index) {
      if (!ids.has(entry.id)) continue;
      const block = d.lines.slice(entry.startLine - 2, entry.endLine);
      out.push(`### ${d.name}\n${block.join("\n")}`);
      headers.push(`${d.name}: ${d.lines[entry.startLine - 1]}`);
    }
  }
  return out.length ? pageText(out.join("\n\n"), {
    offset: opts.offset, maxChars: cfg.showEntryMaxChars,
    maxLines: Math.max(1, Math.floor(opts.maxLines ?? 400)), attribution: headers.join("; "), onContinuation,
  }) : `No entry with id "${opts.id}" found.`;
}

// Subagent paging parameters use logical transcript names, not filesystem paths.
const OFFSET_FIELD = Type.Optional(Type.Integer({ minimum: 0, description: "Character offset (UTF-16 units, default 0). Use the next offset reported by the previous page." }));
const FILE_FIELD = Type.Optional(Type.String({ description: "Logical transcript name. Omit for all." }));
const THROUGH_ENTRY_FIELD = Type.Optional(Type.String({ description: "Last ENTRY id included in this paginated listing/search. Keep the reported throughEntry on subsequent pages to exclude newly appended calls/results; omit to start a fresh search." }));
const LIST_FIELDS = { offset: OFFSET_FIELD, throughEntry: THROUGH_ENTRY_FIELD };
const GREP_FIELDS = {
  pattern: Type.String({ description: "JS regex, case-insensitive" }),
  before: Type.Optional(Type.Integer({ minimum: 0, description: "Context lines before (default 2)" })),
  after: Type.Optional(Type.Integer({ minimum: 0, description: "Context lines after (default 6)" })),
  maxMatches: Type.Optional(Type.Integer({ minimum: 1, description: "Max matches per page (default 15); character limit also applies" })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Match offset (0-based, default 0). Use the next offset reported by the previous page." })),
  charOffset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset within that match's context (default 0). Keep pattern, file, before/after and throughEntry unchanged when continuing; otherwise restart the match with charOffset=0." })),
  throughEntry: THROUGH_ENTRY_FIELD,
};
const SHOW_FIELDS = {
  id: Type.String({ description: "ENTRY id" }),
  includeRelated: Type.Optional(Type.Boolean({ description: "Include unambiguously matched tool call/result entries (default false). Keep unchanged when paging." })),
  maxLines: Type.Optional(Type.Integer({ minimum: 1, description: "Max lines per page (default 400); character limit also applies" })),
  offset: OFFSET_FIELD,
};

// Keep the incomplete-findings marker outside the truncated write-up.
function lookupPartialFindings(text: string, marker: string): string {
  const status = truncateHead(marker, 1_000); // Provider error messages can be large too.
  const budget = cfg.lookupAnswerMaxChars - status.length - 1;
  return `${truncateHead(text, budget)}\n${status}`;
}

const LOOKUP_WRITEUP_PROMPT =
  "Search is finished; no further tool calls are allowed. Report what you found so far: the facts you confirmed (with ENTRY ids), " +
  "what you could not locate in the material searched, and where you'd look next. " +
  "Budget exhaustion or an incomplete search does not establish absence from the transcript.";

const LOOKUP_SYSTEM_PROMPT = `You are a context-lookup subagent for a coding agent whose main context was compacted by verbatim compaction. The full pre-compaction transcript — including assistant thinking blocks and complete tool outputs that were REMOVED from the main context — is in the transcript files named in the request.

You have three tools:
- list_entries: paginated overview of entries (id, role, timestamp, preview)
- grep: paginated transcript search; matches come with surrounding lines and authoritative ENTRY attribution
- show_entry: retrieve an entry by id in bounded pages; includeRelated=true also shows its matched tool call/result

Search tools bound each response, not the underlying history. A partial page is not the entire evidence, but you do NOT need to exhaust every page. Follow continuation parameters only when omitted content is needed to answer the question, keeping all other search/context parameters unchanged. Narrow an overly broad search rather than paging through irrelevant matches. Stop paging once you have sufficient relevant evidence.

Work efficiently: start with list_entries if you don't know where to look, then grep for concrete terms, then show_entry for exact content. When you are confident you have what is needed, stop calling tools and output your final answer as plain text.

Final answer rules (your final message is the ONLY text the main agent sees):
- Return only the important findings. Do not narrate your search process.
- Quote exact error messages, paths, values, and code verbatim where they matter.
- Cite the ENTRY id (and file) for each finding so the main agent can verify.
- A failed or incomplete search does not establish absence from the transcript. Distinguish "not found in the material searched" from "absent from the transcript". If the search was incomplete or budget-limited, state what you did not reach or confirm; do not claim the answer was never recorded or that the session ended before it occurred.

Provenance rules — label each finding with its source type:
- "user instruction" — what the user asked, pasted, or confirmed
- "observed tool output" — what a tool actually returned at the time (ground truth)
- "reasoning at the time (thinking)" — what the agent believed or hypothesized then; NOT verified fact
Grep attributions include a section tag like [thinking] / [text] / [toolCall]. When a finding rests on old thinking, say explicitly that it was reasoning-at-the-time, so the main agent does not treat it as established fact.`;

// Canonical effective parameters identify a specific issued page, not merely
// a positive offset. Defaults may be made explicit without changing a query.
function lookupPageKey(name: string, args: Record<string, any>): string | undefined {
  const number = (key: string, fallback: number, min = 0): number | undefined => {
    const value = args[key] ?? fallback;
    return Number.isSafeInteger(value) && value >= min ? value : undefined;
  };
  const string = (key: string): string | null | undefined => {
    const value = args[key];
    return value == null ? null : typeof value === "string" ? value : undefined;
  };
  let fields: unknown[];
  switch (name) {
    case "list_entries":
      fields = [string("file"), number("offset", 0), string("throughEntry")];
      break;
    case "grep":
      fields = [typeof args.pattern === "string" ? args.pattern : undefined, string("file"),
        number("before", 2), number("after", 6), number("maxMatches", 15, 1),
        number("offset", 0), number("charOffset", 0), string("throughEntry")];
      break;
    case "show_entry":
      fields = [typeof args.id === "string" ? args.id : undefined, string("file"),
        typeof (args.includeRelated ?? false) === "boolean" ? (args.includeRelated ?? false) : undefined,
        number("maxLines", 400, 1), number("offset", 0)];
      break;
    default:
      return undefined;
  }
  return fields.includes(undefined) ? undefined : JSON.stringify([name, ...fields]);
}

async function runLookupSubagent(opts: {
  question: string;
  transcripts: Transcript[];
  model: Model;
  thinkingLevel: ThinkingLevel;
  registry: ModelRegistry;
  lookupTurns: number;
  signal: AbortSignal | undefined;
}): Promise<string> {
  const toc = truncateHead(listEntries(opts.transcripts).split("\n").slice(0, 60).join("\n"), 4_000);

  const tools: AiTool[] = [
    {
      name: "list_entries",
      description: "List ENTRY headers and previews in pages of up to 12000 payload characters, plus cursor notes. If additional previews are needed, follow all reported continuation parameters (offset and throughEntry). Optional file restricts to a logical transcript name.",
      parameters: Type.Object({ ...LIST_FIELDS, file: FILE_FIELD }),
    },
    {
      name: "grep",
      description: "Regex-search transcript lines with surrounding context and authoritative entry attribution. Up to 12000 payload characters per page, plus cursor notes. Follow all reported continuation parameters (offset, charOffset, throughEntry) only if omitted matches/context are needed. pattern is a JS regex (case-insensitive).",
      parameters: Type.Object({ ...GREP_FIELDS, file: FILE_FIELD }),
    },
    {
      name: "show_entry",
      description: "Retrieve an indexed entry by ENTRY id, optionally with matched tool call/result entries (includeRelated=true), in pages of up to 24000 payload characters and maxLines lines, plus attribution/cursor notes. Follow the reported offset only if omitted content is needed; keep includeRelated unchanged when paging.",
      parameters: Type.Object({ ...SHOW_FIELDS, file: FILE_FIELD }),
    },
  ];

  const messages: AiMessage[] = [
    {
      role: "user",
      content:
        `Question: ${opts.question}\n\n` +
        `Transcript files (full raw session branch; ENTRY blocks are anchored by entry id):\n` +
        opts.transcripts.map((d) => `- ${d.file}`).join("\n") +
        `\n\nTranscript overview (first entries; list_entries can retrieve additional previews if needed):\n${toc}`,
      timestamp: Date.now(),
    },
  ];

  // Ephemeral admission state only: no telemetry, saved trace, or cursor
  // parsing from untrusted transcript text. Each issued cursor is single-use.
  const continuations = new Set<string>();
  const dispatch = (name: string, args: Record<string, any>): string => {
    const issued: OnContinuation = (cursor) => {
      const key = lookupPageKey(name, { ...args, ...cursor });
      if (key) continuations.add(key);
    };
    try {
      switch (name) {
        case "list_entries":
          return listEntries(opts.transcripts, args, issued);
        case "grep":
          return grepTranscript(opts.transcripts, args, issued);
        case "show_entry":
          return showEntry(opts.transcripts, args, issued);
        default:
          return `Unknown tool: ${name}`;
      }
    } catch (err) {
      return `Tool error: ${errMsg(err)}`;
    }
  };

  // The lookup model can differ from the session model. Use Pi's provider-neutral
  // reasoning translation for both the search and the tool-free write-up.
  const level = clampThinkingLevel(opts.model, opts.thinkingLevel);
  const sessionId = uuidv7();
  const complete = (tools?: AiTool[]) => opts.registry.streamSimple(
    opts.model,
    normalizeContext({ systemPrompt: LOOKUP_SYSTEM_PROMPT, messages, tools }),
    { signal: opts.signal, sessionId, maxTokens: 4096, reasoning: level === "off" ? undefined : level },
  ).result();

  // Continuations do not spend the substantive-search budget, but still cost
  // inference. Bound ALL search-phase model calls, plus one final write-up.
  const maxModelCalls = Math.min(Number.MAX_SAFE_INTEGER, opts.lookupTurns * 3);
  const searchLimit = `${opts.lookupTurns}-turn limit`;
  let limit = `${maxModelCalls}-call total limit`;
  let searchTurns = 0;
  let pagingOnlyNotified = false;
  let lastText = "";
  for (let turn = 0; turn < maxModelCalls; turn++) {
    if (searchTurns >= opts.lookupTurns) {
      if (continuations.size === 0) { limit = searchLimit; break; }
      if (!pagingOnlyNotified) {
        messages.push({ role: "user", content: "The substantive search-turn budget is exhausted. Only follow previously issued continuation pages if needed, or answer now. Do not start new searches.", timestamp: Date.now() });
        pagingOnlyNotified = true;
      }
    }
    const resp = await complete(tools);
    if (resp.stopReason === "aborted") return "(lookup subagent aborted)";
    if (resp.stopReason === "error") return `(lookup subagent error: ${resp.errorMessage ?? "unknown"})`;

    const toolCalls = resp.content.filter((b) => b.type === "toolCall");
    const text = contentText(resp.content);
    if (text) lastText = text;

    if (toolCalls.length === 0) {
      const answer = text || "(subagent returned no answer)";
      return pagingOnlyNotified
        ? lookupPartialFindings(answer, `[subagent reached the ${searchLimit}; findings may be incomplete]`)
        : truncateHead(answer, cfg.lookupAnswerMaxChars);
    }

    // Check the whole batch against cursors issued BEFORE this response.
    // New queries, changed parameters, invented/replayed cursors and duplicate
    // continuations consume a search turn, even alongside a valid continuation.
    const available = new Set(continuations);
    const keys = toolCalls.map((call) => lookupPageKey(String(call.name), (call.arguments ?? {}) as Record<string, any>));
    const continuationOnly = keys.every((key) => key !== undefined && available.delete(key));
    if (!continuationOnly) {
      if (searchTurns >= opts.lookupTurns) { limit = searchLimit; break; }
      searchTurns++;
    }
    // Consume before dispatch, so a sibling cannot consume a newly issued page.
    for (const key of keys) if (key) continuations.delete(key);
    messages.push(resp);
    for (const call of toolCalls) {
      const args = (call.arguments ?? {}) as Record<string, any>;
      const result = dispatch(String(call.name), args);
      messages.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: String(call.name),
        content: [{ type: "text", text: result }],
        isError: false,
        timestamp: Date.now(),
      });
    }
  }

  // Either budget is exhausted: one extra tool-free write-up still returns
  // usable partial findings without extending searching or paging indefinitely.
  messages.push({ role: "user", content: LOOKUP_WRITEUP_PROMPT, timestamp: Date.now() });
  const marker = `[subagent reached the ${limit}; this is its write-up of partial findings]`;
  let writeupError = "";
  try {
    const resp = await complete();
    const text = resp.stopReason === "aborted" || resp.stopReason === "error" ? "" : contentText(resp.content);
    if (text) return lookupPartialFindings(text, marker);
  } catch (err) {
    writeupError = errMsg(err);
  }
  const why = writeupError ? `; write-up failed: ${writeupError}` : "";
  return lookupPartialFindings(lastText, `[subagent reached the ${limit}; findings may be incomplete${why}]`);
}

// ============================================================================
// Session-backed transcript (rendered only when a recovery tool is called)
// ============================================================================

function sessionEntries(ctx: { sessionManager: { getBranch: () => SessionEntry[] } }): SessionEntry[] {
  const override = process.env.MECH_COMPACT_LOOKUP_SESSION_FILE?.trim();
  let entries: SessionEntry[];
  if (override) {
    // Fail closed: never silently search the pruned fork when an override is
    // misconfigured. Guard open() because pi initializes empty/missing files.
    if (!path.isAbsolute(override)) throw new Error("MECH_COMPACT_LOOKUP_SESSION_FILE must be an absolute path.");
    const stat = fs.statSync(override);
    if (!stat.isFile() || stat.size === 0) throw new Error("MECH_COMPACT_LOOKUP_SESSION_FILE must name a non-empty session JSONL file.");
    entries = SessionManager.open(override).getBranch();
  } else {
    // getBranch() is raw history, unlike buildSessionContext(): compaction
    // and context edits never remove earlier thinking or tool results here.
    entries = ctx.sessionManager.getBranch();
  }
  return entries;
}

function sessionTranscript(ctx: { sessionManager: { getBranch: () => SessionEntry[] } }): Transcript {
  const { lines, index } = branchToTranscript(sessionEntries(ctx));
  return { name: "session", file: "session", lines, index };
}

/** Read only the active checkpoint's generated expansion index. */
export function expandCheckpointText(ctx: { sessionManager: { getBranch: () => SessionEntry[] } }, query: ExpansionQuery): ExpansionResult {
  const branch = ctx.sessionManager.getBranch();
  if (!latestVerbatimCompaction(branch)) return { status: "not-found" };
  return expandTargets(sessionEntries(ctx), checkpointExpansionTargets(branch), query);
}

// ============================================================================
// Main-agent lookup admission
// ============================================================================

/** Count prior lookup attempts since the last user/ordinary-work/bash boundary.
 * Expansion results, text, and thinking neither increase nor reset the count. Deduplicate call/result ids, and include
 * earlier siblings in the current assistant message even before results exist:
 * two parallel lookups cannot both claim the first slot. Later siblings are
 * excluded. Raw branch state follows reload, resume, compaction, and forks. */
function consecutiveLookups(ctx: { sessionManager: { getBranch: () => SessionEntry[] } }, toolCallId: string): number {
  const entries = ctx.sessionManager.getBranch();
  const calls = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type !== "message") continue;
    const m = e.message;
    if (m.role === "user" || m.role === "bashExecution") break;
    if (m.role === "toolResult") {
      if (m.toolName === "context_expand") continue;
      if (m.toolName !== "context_lookup") break;
      calls.add(m.toolCallId);
    } else if (m.role === "assistant") {
      for (const b of m.content ?? []) {
        if (b.type !== "toolCall") continue;
        if (b.id === toolCallId) break;
        if (b.name === "context_lookup") calls.add(b.id);
      }
    }
  }
  return calls.size;
}

// ============================================================================
// Extension
// ============================================================================

export default function (pi: ExtensionAPI) {
  registerSettingsMenu(pi);
  const warnedLegacySummary = new Set<string>();
  const warnLegacySummary = (ctx: ExtensionContext, entries: SessionEntry[]) => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (warnedLegacySummary.has(sessionId) || !legacySummarySelected(pi.getSettings(), entries)) return;
    warnedLegacySummary.add(sessionId);
    ctx.ui.notify("transparent-compact: the saved summary compaction setting is no longer supported. New checkpoints are verbatim; existing summaries remain readable.", "warning");
  };
  // Only bridge a specific /fl submission to its persisted user message.
  // The next input clears a failed/handled submission, so it cannot
  // accidentally flag a later ordinary prompt. Durable state uses raw entries.
  let requestedAside: { sessionId: string; text: string } | undefined;
  let asideInputSession: string | undefined;
  const clearAsideSubmission = () => { requestedAside = undefined; asideInputSession = undefined; };
  // Multiple prompts can be queued before any reach message_end. Keep decisions
  // in memory only until delivery; a steer can overtake a follow-up.
  const promptChoices: { sessionId: string; text: string; followUp: boolean; full: boolean }[] = [];
  pi.on("input", async (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    asideInputSession = event.source === "extension" && requestedAside?.sessionId === sessionId &&
      requestedAside.text === event.text ? sessionId : undefined;
    requestedAside = undefined;
    if (!event.streamingBehavior) promptChoices.length = 0;
    if (event.source !== "interactive" || ctx.mode !== "tui" || !ctx.hasUI || /^\/fl(?:\s|$)/.test(event.text)) return;
    const { maxUserPromptChars: limit, warnOnLargePrompts } = sessionPreferences(pi.getSettings(), ctx.sessionManager.getBranch());
    if (!warnOnLargePrompts || !limit || event.text.length <= limit) return;

    const choice = await pickLargePrompt(ctx, event.text.length, limit);
    if (ctx.sessionManager.getSessionId() !== sessionId) return { action: "handled" };
    if (choice === "cancel") {
      ctx.ui.setEditorText(event.text);
      return { action: "handled" };
    }
    if (choice === "disable") pi.appendEntry(SETTINGS_ENTRY, { warnOnLargePrompts: false });
    if (choice === "full" || event.streamingBehavior) {
      promptChoices.push({ sessionId, text: event.text, followUp: event.streamingBehavior === "followUp", full: choice === "full" });
    }
  });
  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "user") return;
    const sessionId = ctx.sessionManager.getSessionId();
    // Pi persists this user message immediately after message_end handlers.
    if (asideInputSession === sessionId) {
      asideInputSession = undefined;
      pi.appendEntry(PREFLAG_ENTRY, { timestamp: event.message.timestamp });
    } else if (promptChoices.length) {
      const { content } = event.message;
      const text = typeof content === "string" ? content : content.find((block) => block.type === "text")?.text;
      const matches = (choice: typeof promptChoices[number]) => choice.sessionId === sessionId && choice.text === text;
      let index = promptChoices.findIndex((choice) => !choice.followUp && matches(choice));
      if (index < 0) index = promptChoices.findIndex(matches);
      if (index >= 0 && promptChoices.splice(index, 1)[0].full)
        pi.appendEntry(FULL_PROSE_ENTRY, { timestamp: event.message.timestamp });
    }
  });
  let pendingCapNotice: { compactionId: string; sessionId: string; message: string } | undefined;
  const flushCapNotice = (ctx: ExtensionContext) => {
    const notice = pendingCapNotice;
    pendingCapNotice = undefined;
    if (notice && ctx.sessionManager.getSessionId() === notice.sessionId &&
        latestVerbatimCompaction(ctx.sessionManager.getBranch())?.id === notice.compactionId) {
      ctx.ui.notify(notice.message, "info");
    }
  };
  pi.on("agent_start", (_event, ctx) => flushCapNotice(ctx));
  pi.on("agent_settled", (_event, ctx) => {
    promptChoices.length = 0;
    flushCapNotice(ctx);
  });
  pi.on("session_shutdown", () => {
    promptChoices.length = 0;
    clearAsideSubmission();
    pendingCapNotice = undefined;
  });
  pi.on("session_tree", (_event, ctx) => {
    promptChoices.length = 0;
    clearAsideSubmission();
    pendingCapNotice = undefined;
    warnLegacySummary(ctx, ctx.sessionManager.getBranch());
  });

  pi.on("before_agent_start", (_event, ctx) => {
    const entries = ctx.sessionManager.getBranch();
    const compaction = latestVerbatimCompaction(entries);
    if (!compaction) return;
    const revisionId = latestFilterRevision(entries)?.id ?? compaction.id;
    if (!hasReorientation(entries, compaction.id, revisionId))
      return { message: reorientationMessage(entries, compaction.id, revisionId) };
  });

  const capNotices = new WeakMap<object, CapChange>();
  let pendingReorientation: { sessionId: string; compactionId: string; scheduled?: boolean } | undefined;
  pi.on("session_compact", (event, ctx) => {
    pendingReorientation = undefined;
    pendingCapNotice = undefined;
    const details = event.compactionEntry.details as { kind?: string } | undefined;
    if (details?.kind !== MECH_KIND) return;
    const compactionId = event.compactionEntry.id;
    if (event.willRetry || ctx.signal) {
      pi.sendMessage(reorientationMessage(ctx.sessionManager.getBranch(), compactionId), { deliverAs: "steer" });
    } else if (event.reason !== "manual") {
      pendingReorientation = { sessionId: ctx.sessionManager.getSessionId(), compactionId };
    }
    const change = capNotices.get(details);
    capNotices.delete(details);
    if (!change) return;
    const message = capNoticeText(change);
    if (ctx.mode !== "tui") {
      ctx.ui?.notify?.(message, "warning");
      return;
    }
    const notice = pendingCapNotice = { compactionId, sessionId: ctx.sessionManager.getSessionId(), message };
    // Pi redraws the chat after session_compact. A manual compaction may not start another run.
    const afterRedraw = () => {
      if (pendingCapNotice !== notice) return;
      try {
        if (ctx.isIdle()) flushCapNotice(ctx);
        else setTimeout(afterRedraw, 25).unref();
      } catch { pendingCapNotice = undefined; }
    };
    setImmediate(afterRedraw).unref();
  });

  pi.on("context_with_system", (event, ctx) => {
    const entries = ctx.sessionManager.getBranch();
    const hasFullProse = fullProseTurns(entries).length > 0;
    try {
      const signal = ctx.signal;
      const pending = signal && !signal.aborted && pendingReorientation?.sessionId === ctx.sessionManager.getSessionId() ? pendingReorientation : undefined;
      const compaction = latestVerbatimCompaction(entries);
      const trimmed = compaction && shouldDropTailThinking(sessionPreferences(pi.getSettings(), entries).dropTailThinking, ctx.model?.provider)
        ? projectTailThinking(event.messages, entries, compaction, ctx.model) : undefined;
      const checkpoint = projectCheckpoint(trimmed ?? event.messages, entries, ctx.model);
      const projected = projectReorientation(checkpoint, entries, pending?.compactionId);
      const context = trimmed ? projected.messages.map(withTrimmedTailNotice) : projected.messages;
      const messages = compaction ? frameCheckpoint(context) : context;
      if (hasFullProse || Object.keys(turnFidelities(entries)).length) checkContextBudget(estimateContext(messages, ctx), hasFullProse);
      // Context-only persistence must not compete with queued user input.
      if (pending && projected.missing && !pending.scheduled) {
        pi.sendMessage(projected.missing, { triggerTurn: false });
        pending.scheduled = true;
      }
      if (messages.length !== event.messages.length || messages.some((m, i) => m !== event.messages[i])) return { messages };
    } catch (error) {
      ctx.ui.notify(`${hasFullProse ? "Protected turn" : "Full-fidelity"} context blocked: ${errMsg(error)}`, "error");
      ctx.abort(); // Hook errors alone do not cancel Pi requests. Abort explicitly.
      throw error;
    }
  });

  pi.registerCommand("fl", {
    description: "Submit a normal user turn pre-flagged for future checkpoint filtering",
    handler: async (args, ctx) => {
      if (!args.trim()) { ctx.ui.notify("Usage: /fl <message>", "error"); return; }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait until the agent is idle and queued messages have been handled before submitting an aside.", "warning"); return;
      }
      clearAsideSubmission();
      requestedAside = { sessionId: ctx.sessionManager.getSessionId(), text: args };
      try {
        pi.sendUserMessage(args);
      } catch (error) {
        clearAsideSubmission();
        throw error;
      }
    },
  });

  const filterTurns = {
    description: "Choose checkpoint turn modes, including full prose for truncated turns; no compaction",
    handler: async (args: string, ctx: ExtensionCommandContext, reads = false) => {
      const command = reads ? "/retain-reads" : "/filter-turns";
      if (args.trim()) { ctx.ui.notify(`Usage: ${command}`, "error"); return; }
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        ctx.ui.notify(`${command} requires the interactive terminal UI.`, "error"); return;
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait until the agent is idle and queued messages have been handled before filtering turns.", "warning"); return;
      }
      const entries = ctx.sessionManager.getBranch();
      const compaction = latestVerbatimCompaction(entries);
      if (!compaction && !reads) {
        ctx.ui.notify("No verbatim checkpoint on this branch. Run /compact first, then /filter-turns.", "error"); return;
      }
      const catalog = readCatalog(entries, ctx.cwd);
      let retention = readRetentionState(entries, ctx, catalog);
      const readChanges = (result: ReadRetention) => catalog.filter(({ path }) => result.overrides[path] !== retention.overrides[path]).length;
      const sessionId = ctx.sessionManager.getSessionId(), leafId = ctx.sessionManager.getLeafId();
      const signal = new AbortController().signal;
      try {
        if (!compaction) {
          const result = await pickRetainedReads(ctx, catalog, retention, new Set(), signal);
          if (!result) return;
          if (ctx.sessionManager.getSessionId() !== sessionId || ctx.sessionManager.getLeafId() !== leafId || !ctx.isIdle() || ctx.hasPendingMessages()) {
            ctx.ui.notify("Session changed; retention update cancelled.", "warning"); return;
          }
          const changes = readChanges(result);
          if (!changes) { ctx.ui.notify("No read-retention changes.", "info"); return; }
          const restore = await saveContextEdit(pi, ctx, command, changes, () => pi.appendEntry(READ_RETENTION_ENTRY, result));
          ctx.ui.notify(`Read retention saved for future verbatim compactions.\n${restore}`, "info"); return;
        }
        const canonical = compaction.details as { span: StoredSpan; readRetention: ReadRetention };
        if (!canonical.span) {
          ctx.ui.notify(`This checkpoint has no editable spans. Run /compact first, then ${command}.`, "error"); return;
        }
        const revisionId = latestFilterRevision(entries)?.id;
        const previousExcluded = filteredTurns(entries), previousKept = keptAsideTurns(entries);
        const excluded = new Set(previousExcluded), keptAsides = new Set(previousKept);
        const previousFidelity = turnFidelities(entries), fidelity = { ...previousFidelity }, slots: TurnSlot[] = [];
        const previousFullProse = new Set(fullProseTurns(entries)), fullProse = new Set(previousFullProse);
        const previousTextModes = turnTextModes(entries), textModes = { ...previousTextModes };
        const preflags = preflaggedTurns(entries);
        const anchor = latestFilterRevision(entries) ?? compaction;
        const savedRetention = anchor.type === "custom" ? anchor.data.readRetention : canonical.readRetention;
        const savedEntries = entries.slice(0, entries.indexOf(anchor) + 1);
        const previousRetained = renderRetainedReads(readCatalog(savedEntries, ctx.cwd), savedRetention,
          savedEntries, compaction.firstKeptEntryId, excluded, fidelity, textModes);
        const retentionDiffers = (draft: ReadRetention) => JSON.stringify(draft) !== JSON.stringify(savedRetention) ||
          renderRetainedReads(catalog, draft, entries, compaction.firstKeptEntryId,
            new Set(previousExcluded), previousFidelity, previousTextModes) !== previousRetained;
        let retainedReadsChanged = !reads && retentionDiffers(retention);
        const proposed = new Set([...excluded, ...[...preflags].filter((id) => !keptAsides.has(id))]);
        const { capMode, capBudget, maxUserPromptChars, maxAssistantProseChars, dropTailThinking } = sessionPreferences(pi.getSettings(), entries);
        const { choices, retainedReads } = filterChoices(entries, collectBaseAndSpans(entries).spans, excluded,
          compaction.firstKeptEntryId, selectedReads(catalog, retention), proposed,
          { maxUserPromptChars, maxAssistantProseChars, full: previousFullProse });
        const renderCheckpoint = (pruned: Set<string>, modes: TurnFidelities, restored: Set<string>, text: TurnTextModes,
          placements: TurnSlot[], preview: boolean, expansionTargets?: ExpansionTarget[], previewRows?: CheckpointRow[]) => buildMechanicalSummary({
          reason: canonical.span.reason, branchEntries: entries, previewRows,
          now: canonical.span.at, rebuildExisting: true, spanLines: [], filteredTurnIds: [...pruned],
          fullProseTurnIds: restored, textModes: text, fidelity: modes, slots: placements, expansionTargets,
          firstKeptEntryId: compaction.firstKeptEntryId,
          readRetention: retention, cwd: ctx.cwd, maxUserPromptChars, maxAssistantProseChars,
          notify: preview ? () => {} : (message) => ctx.ui.notify(message, "warning"),
          capLimit: resolveCapLimit(capMode, capBudget, ctx.model?.contextWindow),
        });
        const dropThinking = shouldDropTailThinking(dropTailThinking, ctx.model?.provider);
        const tail = retainedTailMessages(entries, compaction.firstKeptEntryId, dropThinking ? entries.indexOf(compaction) : 0, ctx.model);
        const tailTokens = messageTokens(tail);
        const measure = (summary: string, placements: TurnSlot[], modes: TurnFidelities, pruned: Set<string>, shortened = false): ContextEstimate => ({
          ...estimateCheckpoint(pi, ctx, { entries, boundary: compaction.firstKeptEntryId, tail, dropThinking, summary, slots: placements, fidelity: modes, filtered: pruned.size > 0 }, true),
          tailTokens, shortened,
        });
        const saved = latestFilterRevision(entries)?.data ?? { summary: compaction.summary,
          slots: (compaction.details as { slots?: TurnSlot[] }).slots };
        let baseline: Promise<ContextEstimate | undefined> | undefined;
        const prepareDraft = (selection: TurnSelection) => {
          const pruned = new Set(previousExcluded), kept = new Set(previousKept), modes = { ...previousFidelity }, placements: TurnSlot[] = [];
          const restored = new Set(previousFullProse), text = { ...previousTextModes };
          const changes = applyTurnSelection(choices, selection, preflags, pruned, kept, modes, restored, text);
          const render = (rows?: CheckpointRow[]) => renderCheckpoint(pruned, modes, restored, text, placements, true, undefined, rows);
          return { pruned, modes, placements, render, unchanged: !changes && !retainedReadsChanged };
        };
        // The preview updates synchronously on edits. Reuse that render for the
        // queued estimate, without collecting document rows for ordinary browsing.
        let preview: { key: string; draft: ReturnType<typeof prepareDraft>; result: ReturnType<typeof renderCheckpoint> } | undefined;
        const previewCheckpoint = (selection: TurnSelection) => {
          const draft = prepareDraft(selection), rows: CheckpointRow[] = [];
          preview = { key: JSON.stringify(selection), draft, result: draft.render(rows) };
          return rows;
        };
        const estimateSelection = async (selection: TurnSelection, checkpointPreview: boolean): Promise<ContextEstimate> => {
          baseline ??= Promise.resolve().then(() => measure(saved.summary, saved.slots ?? [], previousFidelity, new Set(previousExcluded))).catch(() => undefined);
          const cached = preview && preview.key === JSON.stringify(selection) ? preview : undefined;
          const draft = cached?.draft ?? prepareDraft(selection);
          const { pruned, modes, placements } = draft;
          const original = await baseline;
          // The picker reports actual context when saving would be a no-op.
          // The checkpoint reader always shows a fresh rendering under today's
          // limits, even after undo or restoring the last changed turn.
          if (draft.unchanged && !checkpointPreview)
            return { ...(original ?? measure(saved.summary, saved.slots ?? [], previousFidelity, pruned)), delta: original ? 0 : undefined };
          const { summary, capChange } = cached?.result ?? draft.render();
          const estimated = measure(summary, placements, modes, pruned, capChange !== undefined);
          return { ...estimated, delta: original ? estimated.tokens - original.tokens : undefined,
            noticeDelta: original?.noticeTokens && estimated.noticeTokens ? {
              pruning: (previousExcluded.length > 0) === (pruned.size > 0) ? 0 : estimated.noticeTokens.pruning - original.noticeTokens.pruning,
              fidelity: Boolean(Object.keys(previousFidelity).length) === Boolean(Object.keys(modes).length) ? 0 : estimated.noticeTokens.fidelity - original.noticeTokens.fidelity,
            } : undefined };
        };
        let changes: number;
        if (reads) {
          const result = await pickRetainedReads(ctx, catalog, retention, excluded, signal, textModes);
          if (!result) return;
          changes = readChanges(result);
          if (changes) retention = result;
          retainedReadsChanged = retentionDiffers(retention);
        } else {
          const result = await pickFilteredTurns(ctx, choices, signal, estimateSelection, retainedReadsChanged,
            { entries, locations: checkpointLocations(entries), retainedReads, previewCheckpoint });
          if (result === undefined) return;
          changes = applyTurnSelection(choices, result, preflags, excluded, keptAsides, fidelity, fullProse, textModes);
        }
        if (!changes && !retainedReadsChanged) {
          ctx.ui.notify("No checkpoint context changes.", "info"); return;
        }
        const expansionTargets: ExpansionTarget[] = [];
        const { summary, capChange } = renderCheckpoint(excluded, fidelity, fullProse, textModes, slots, false, expansionTargets);
        if (fullProse.size || Object.keys(fidelity).length) checkContextBudget(estimateCheckpoint(pi, ctx, {
          entries, boundary: compaction.firstKeptEntryId, tail, dropThinking, summary, slots, fidelity, filtered: excluded.size > 0,
        }), fullProse.size > 0);
        const current = ctx.sessionManager.getBranch();
        if (ctx.sessionManager.getSessionId() !== sessionId || latestVerbatimCompaction(current)?.id !== compaction.id ||
            latestFilterRevision(current)?.id !== revisionId || ctx.sessionManager.getLeafId() !== leafId || !ctx.isIdle() || ctx.hasPendingMessages()) {
          ctx.ui.notify("Session/checkpoint changed; filtering update cancelled.", "warning"); return;
        }
        const revision: FilterRevision = { compactionId: compaction.id, summary, readRetention: retention, expansionTargets,
          filteredTurnIds: [...excluded], keptAsideTurnIds: [...keptAsides],
          ...(Object.keys(textModes).length ? { textModes } : {}),
          ...(fullProse.size ? { fullProseTurnIds: [...fullProse] } : {}),
          ...(Object.keys(fidelity).length ? { fidelity, slots } : {}) };
        const restore = await saveContextEdit(pi, ctx, command, changes, () => pi.appendEntry(FILTER_REVISION_ENTRY, revision));
        const notice = capMode === "warn" && capChange ? `\n${capNoticeText(capChange)}` : "";
        ctx.ui.notify(`Checkpoint context updated. No additional history compacted; recent messages and boundary unchanged.${notice}\n${restore}`, "info");
      } catch (error) {
        ctx.ui.notify(`Checkpoint context update failed: ${errMsg(error)}`, "error");
      }
    },
  };

  pi.registerCommand("filter-turns", filterTurns);
  pi.registerCommand("retain-reads", {
    description: "Choose retained file reads: off, first or latest; preview full outputs",
    handler: (args, ctx) => filterTurns.handler(args, ctx, true),
  });
  pi.registerCommand("export-checkpoint", {
    description: "Export the saved checkpoint text, including manual revisions: [path]",
    handler: async (args, ctx) => {
      const argument = args.trim();
      const match = argument.match(/^(?:"([^"]+)"|'([^']+)'|([^\s"']+))$/);
      if (argument && !match) {
        ctx.ui.notify("Usage: /export-checkpoint [path] (quote paths containing spaces)", "error"); return;
      }
      const entries = ctx.sessionManager.getBranch();
      const compaction = entries.findLast((entry) => entry.type === "compaction");
      if (!compaction) {
        ctx.ui.notify("No checkpoint in this branch. Use /compact first.", "info"); return;
      }
      const filename = match?.[1] ?? match?.[2] ?? match?.[3] ?? `pi-checkpoint-${ctx.sessionManager.getSessionId()}.txt`;
      const outputPath = path.resolve(ctx.cwd, filename.replace(/^~(?=$|[/\\])/, () => homedir()));
      // Export the frozen text, not a reconstruction from newer reads or spans.
      // Native turn expansions are separate context messages, not summary text.
      const summary = latestFilterRevision(entries)?.data.summary ?? compaction.summary;
      try {
        fs.writeFileSync(outputPath, summary, { encoding: "utf8", mode: 0o600 });
        ctx.ui.notify(`Checkpoint exported to: ${outputPath}`, "info");
      } catch (error) {
        ctx.ui.notify(`Failed to export checkpoint: ${errMsg(error)}`, "error");
      }
    },
  });

  pi.on("session_start", (_event, ctx) => {
    startMainAgentLookup(pi, ctx, {
      list: { parameters: Type.Object(LIST_FIELDS), run: (context, params) => listEntries([sessionTranscript(context)], params) },
      search: { parameters: Type.Object(GREP_FIELDS), run: (context, params) => grepTranscript([sessionTranscript(context)], params as GrepOptions) },
      show: { parameters: Type.Object(SHOW_FIELDS), run: (context, params) => showEntry([sessionTranscript(context)], params as { id: string }) },
    }, `${RECOVERY_SOURCE_GUIDANCE} ${RECOVERY_SCOPE_RULE}`);
    promptChoices.length = 0;
    clearAsideSubmission();
    const entries = ctx.sessionManager.getBranch();
    warnLegacySummary(ctx, entries);
    if (collectBaseAndSpans(entries).base?.kind === "model-summary") {
      ctx.ui.notify(recoveryText(entries, MIXED_CONTEXT_WARNING), "warning");
    }

    // Amend the built-in command's autocomplete description, not its handler.
    // Older Pi versions without this API keep their original description.
    if (ctx.mode !== "tui" || typeof ctx.ui.addAutocompleteProvider !== "function") return;
    ctx.ui.addAutocompleteProvider((current) => ({
      // Pi assigns the merged triggers to the outermost provider.
      triggerCharacters: current.triggerCharacters,
      async getSuggestions(lines, cursorLine, cursorCol, options) {
        const suggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options);
        if (!suggestions || !/^\/\S*$/.test(suggestions.prefix)) return suggestions;
        return {
          ...suggestions,
          items: suggestions.items.map((item) => item.value === "compact"
            ? { ...item, description: "Manually compact with transparent-compact" }
            : item),
        };
      },
      applyCompletion: (...args) => current.applyCompletion(...args),
      shouldTriggerFileCompletion: (...args) => current.shouldTriggerFileCompletion?.(...args) ?? true,
    }));
  });

  // --------------------------------------------------------------------------
  // Mechanical compaction
  // --------------------------------------------------------------------------
  pi.on("session_before_compact", async (event, ctx) => {
    try {
      const { preparation, branchEntries, reason, signal } = event;
      if (signal?.aborted || !preparation) return { cancel: true };
      if (preparation.messagesToSummarize.length === 0 && preparation.turnPrefixMessages.length === 0) return { cancel: true };

      // 1) Pi carries file lists from Pi-generated compactions. Carry our
      //    own cumulative lists forward from mechanical checkpoints.
      const fileOps = preparation.fileOps as { read: Set<string>; written: Set<string>; edited: Set<string> } | undefined;
      if (fileOps) {
        for (let i = branchEntries.length - 1; i >= 0; i--) {
          const e = branchEntries[i];
          if (e.type === "compaction") {
            const d = (e as { details?: { kind?: string; readFiles?: string[]; modifiedFiles?: string[] } }).details;
            if (d?.kind === MECH_KIND) {
              for (const f of d.readFiles ?? []) fileOps.read.add(f);
              for (const f of d.modifiedFiles ?? []) fileOps.edited.add(f);
              break;
            }
          }
        }
      }

      const modified = new Set([...(fileOps?.edited ?? []), ...(fileOps?.written ?? [])]);
      const canonicalModifiedFiles = [...modified].sort();
      const canonicalReadFiles = [...(fileOps?.read ?? [])].filter((f) => !modified.has(f)).sort();

      // 2) The new span. Pi's preparation span is [previous cut, current cut)
      //    — it includes the previous compaction's retained tail (verified
      //    against prepareCompaction: the projection places the retained tail
      //    right after the previous compaction entry and boundaryStart sits at
      //    it), so consecutive spans tile: nothing is summarized twice or
      //    missed. No entry-id bookkeeping is needed; the next preparation is
      //    authoritative.
      const nowIso = new Date().toISOString();
      const allMessages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
      // Span coverage range: first/last summarised message timestamps (pi
      // message timestamps are epoch ms; ISO strings are accepted too).
      const toIso = (ts: unknown): string | undefined => {
        const t = typeof ts === "number" ? ts : typeof ts === "string" && ts !== "" ? Date.parse(ts) : NaN;
        return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
      };
      const msgTs = (m: AgentMessage): unknown => (m as unknown as { timestamp?: unknown }).timestamp;
      const spanFrom = toIso(msgTs(allMessages[0]));
      const spanTo = toIso(msgTs(allMessages[allMessages.length - 1]));
      const renderer = new ToolRenderer(ctx.cwd, { entries: checkpointLocations(branchEntries) });
      const sources = preparedMessageSources(branchEntries, allMessages);
      const span = await summarizeMessages(allMessages, renderer, sources, (text) => recoveryText(branchEntries, text));
      const spanLines = span.lines;
      const expansionTargets: ExpansionTarget[] = [];

      // 3) Explicit read choices apply independently after whole-turn filtering.
      const catalog = readCatalog(branchEntries, ctx.cwd);
      const canonicalRetained = readRetentionState(branchEntries, ctx, catalog);
      const excluded = new Set(filteredTurns(branchEntries));
      const keptAsides = new Set(keptAsideTurns(branchEntries));
      const fidelity = { ...turnFidelities(branchEntries) }, slots: TurnSlot[] = [];
      const fullProse = new Set(fullProseTurns(branchEntries)), textModes = turnTextModes(branchEntries);
      // Import the send-time choice only when the user message first enters
      // a span. Later checkpoints inherit edits from /filter-turns instead.
      const requestedFull = preflaggedTurns(branchEntries, FULL_PROSE_ENTRY);
      for (const source of sources) if (source && requestedFull.has(source.entryId)) fullProse.add(source.entryId);
      // /fl is an explicit request to prune at the next eligible compaction,
      // manual or automatic. Never prune a turn that overlaps the recent tail,
      // or re-prune an aside the user explicitly kept/restored in the editor.
      const preflags = preflaggedTurns(branchEntries);
      if (preflags.size > 0) {
        const proposed = new Set([...excluded, ...[...preflags].filter((id) => !keptAsides.has(id) && !fullProse.has(id) && !textModes[id])]);
        const { choices } = filterChoices(branchEntries, [...collectBaseAndSpans(branchEntries).spans, span],
          excluded, preparation.firstKeptEntryId, selectedReads(catalog, canonicalRetained), proposed);
        for (const turn of choices)
          if (!turn.unavailable && !turn.deferred && proposed.has(turn.id)) excluded.add(turn.id);
      }
      const filteredTurnIds = [...excluded];
      const { capMode, capBudget, maxUserPromptChars, maxAssistantProseChars, dropTailThinking } = sessionPreferences(pi.getSettings(), branchEntries);
      const { summary, capChange } = buildMechanicalSummary({
        reason, // pi's raw reason, passed through unchanged
        branchEntries,
        now: nowIso,
        spanLines,
        spanTools: span.tools,
        locations: renderer.locations.entries,
        spanTurnIds: span.turnIds,
        spanReadPositions: span.readPositions,
        spanExpansionAnchors: span.expansionAnchors, expansionTargets,
        filteredTurnIds, fullProseTurnIds: fullProse, textModes, fidelity, slots,
        spanFrom,
        spanTo,
        firstKeptEntryId: preparation.firstKeptEntryId,
        readRetention: canonicalRetained,
        cwd: ctx.cwd,
        maxUserPromptChars,
        maxAssistantProseChars,
        notify: (m) => ctx.ui?.notify?.(m, "warning"),
        capLimit: resolveCapLimit(capMode, capBudget, ctx.model?.contextWindow),
      });
      if (signal?.aborted) return { cancel: true };
      if (fullProse.size || Object.keys(fidelity).length) {
        const dropThinking = shouldDropTailThinking(dropTailThinking, ctx.model?.provider);
        const tail = retainedTailMessages(branchEntries, preparation.firstKeptEntryId, dropThinking ? branchEntries.length : 0, ctx.model);
        checkContextBudget(estimateCheckpoint(pi, ctx, {
          entries: branchEntries, boundary: preparation.firstKeptEntryId, tail, dropThinking, summary, slots, fidelity, filtered: excluded.size > 0,
        }), fullProse.size > 0);
      }

      ctx.ui?.notify?.(
        `transparent-compact: ~${preparation.tokensBefore.toLocaleString()} tokens -> verbatim checkpoint; full transcript kept in the session`,
        "info",
      );

      const result = {
        compaction: {
          summary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          details: {
            kind: MECH_KIND,
            // Keep cumulative file metadata independent of rendered turn choices.
            readFiles: canonicalReadFiles,
            modifiedFiles: canonicalModifiedFiles,
            readRetention: canonicalRetained,
            locations: renderer.locations.entries,
            expansionTargets,
            ...(filteredTurnIds.length ? { filteredTurnIds } : {}),
            ...(keptAsides.size ? { keptAsideTurnIds: [...keptAsides] } : {}),
            ...(Object.keys(textModes).length ? { textModes } : {}),
            ...(fullProse.size ? { fullProseTurnIds: [...fullProse] } : {}),
            ...(Object.keys(fidelity).length ? { fidelity, slots } : {}),
            // Only this compaction's own span (un-capped lines). Earlier spans
            // are re-rendered from the earlier entries' details — no nesting.
            span: { at: nowIso, from: spanFrom, to: spanTo, reason, tokensBefore: preparation.tokensBefore,
              lines: spanLines, turnIds: span.turnIds, ...(span.readPositions ? { readPositions: span.readPositions } : {}),
              ...(span.tools ? { tools: span.tools } : {}),
              ...(span.expansionAnchors ? { expansionAnchors: span.expansionAnchors } : {}) },
          },
        },
      };
      if (capMode === "warn" && capChange) capNotices.set(result.compaction.details, capChange);
      return result;
    } catch (err) {
      // An unhandled hook error or no result would let Pi generate a summary.
      try {
        ctx.ui?.notify?.(`transparent-compact: compaction cancelled; could not build a verbatim checkpoint (${errMsg(err)}).`, "error");
      } catch { /* A notification failure must not allow fallback. */ }
      return { cancel: true };
    }
  });

  // --------------------------------------------------------------------------
  // context_lookup tool: subagent research over the raw session branch
  // --------------------------------------------------------------------------
  pi.registerTool({
    name: "context_lookup",
    label: "Context lookup",
    executionMode: "sequential",
    description:
      `Retrieve earlier outputs, findings, decisions, and reasoning hidden by compaction. Ask \`context_lookup\` where an earlier finding came from, what a command actually printed, or why you reached a conclusion, especially when earlier notes conflict with new evidence. A subagent searches this conversation's full raw active branch in its own context and returns relevant findings. ${RECOVERY_SOURCE_GUIDANCE} ${RECOVERY_SCOPE_RULE}`,
    promptSnippet: "Retrieve earlier outputs, findings, decisions, and reasoning hidden by compaction, including the provenance of earlier conclusions",
    parameters: Type.Object({
      question: Type.String({ description: "A specific question about earlier in this conversation: an output, source of a finding, reason for a decision, or evidence behind notes that conflict with new observations." }),
    }),
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const cfg = sessionPreferences(pi.getSettings(), ctx.sessionManager.getBranch());
      if (cfg.lookupMaxCalls > 0 && consecutiveLookups(ctx, toolCallId) >= cfg.lookupMaxCalls) {
        return {
          content: [{ type: "text", text: `context_lookup consecutive-call limit reached (${cfg.lookupMaxCalls}).` }],
          details: undefined,
        };
      }
      let model: Model | undefined;
      if (cfg.lookupModel) {
        const slash = cfg.lookupModel.indexOf("/");
        if (slash > 0) model = ctx.modelRegistry.find(cfg.lookupModel.slice(0, slash), cfg.lookupModel.slice(slash + 1));
      }
      model = model ?? ctx.model;
      if (!model) {
        return { content: [{ type: "text", text: "context_lookup needs a model (session model, transparentCompact.lookupModel, or MECH_COMPACT_LOOKUP_MODEL)." }], details: undefined };
      }

      try {
        if (signal?.aborted) return { content: [{ type: "text", text: "(lookup subagent aborted)" }], details: undefined };
        const transcript = sessionTranscript(ctx);
        if (transcript.index.length === 0)
          return { content: [{ type: "text", text: "No entries found on the session branch." }], details: undefined };
        const answer = await runLookupSubagent({
          question: params.question, transcripts: [transcript], model, registry: ctx.modelRegistry,
          thinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel(), lookupTurns: cfg.lookupTurns, signal,
        });
        return { content: [{ type: "text", text: answer }], details: undefined };
      } catch (err) {
        return { content: [{ type: "text", text: `context_lookup failed: ${errMsg(err)}` }], details: undefined };
      }
    },
  });

  pi.registerTool({
    name: "context_expand",
    label: "Context expansion",
    description: "Use `context_expand` to expand one visible compacted tool stub, custom-message excerpt, or truncated passage by quoting it. Ambiguous matches return candidates; large results are paginated. Use for focused recovery rather than exploration; prefer `context_lookup` for historical questions, locating relevant evidence, or broader recovery.",
    parameters: Type.Object({
      text: Type.String({ minLength: 1, maxLength: 4000, description: "Literal text copied from the compacted stub or truncated passage to expand." }),
      selector: Type.Optional(Type.String({ description: "Candidate selector returned by an ambiguous response. Repeat the original text unchanged." })),
      cursor: Type.Optional(Type.String({ description: "Continuation cursor returned by a limited response. Keep text and selector unchanged." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Context expansion cancelled." }], details: undefined, isError: true };
      try {
        const result = expandCheckpointText(ctx, params);
        return { content: [{ type: "text", text: formatExpansionResult(result) }], details: undefined, isError: result.status === "invalid" };
      } catch (error) {
        return { content: [{ type: "text", text: `context_expand failed: ${errMsg(error)}` }], details: undefined, isError: true };
      }
    },
  });
}
