import { isDeepStrictEqual } from "node:util";
import { uuidv7 } from "@earendil-works/pi-ai";
import { buildSessionProjection, estimateTokens } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TurnSpan } from "./turn-filter.js";
import { estimatedTextTokens } from "./config.js";
import { remapExpansionAnchors } from "./context-expansion.js";

export type Fidelity = "tools" | "full";
export type TextMode = "user-only" | "prose-only";
export type TurnMode = "pruned" | "prose" | "full-prose" | TextMode | Fidelity;
export type TurnFidelities = Record<string, Fidelity>;
export type TurnTextModes = Record<string, TextMode>;
export interface TurnSelection { pruned: string[]; fidelity: TurnFidelities; fullProse?: string[]; textModes?: TurnTextModes }
export interface TurnSlot { turnId: string; mode: Fidelity; offset: number; marker: string }
export const MODE_LABELS: Record<TurnMode, string> = { pruned: "PRUNED", "user-only": "USER ONLY", "prose-only": "PROSE ONLY",
  prose: "PROSE + SIG", "full-prose": "FULL PROSE", tools: "PROSE+TOOLS", full: "FULL" };
export const MODE_SYMBOLS: Record<TurnMode, string> = { pruned: "X", "user-only": "U", "prose-only": "P",
  prose: " ", "full-prose": "+", tools: "○", full: "■" };
export const FIDELITY_EXPLANATION = "Selected PROSE+TOOLS/FULL turns are inserted as original context messages at their labelled positions, replacing their compacted copies. PROSE+TOOLS replaces recorded thinking blocks with [Thinking omitted]; FULL retains all recorded thinking. They are not shortened by the prose cap. Provider/model compatibility transformations still apply. Historical content and thinking are not verification of current facts.";
export const RECOVERY_HISTORY_NOTE = "Compaction hides earlier details from your current view. The original conversation history, including recorded tool outputs and your reasoning, is preserved in the session and can be retrieved.";
export const CHECKPOINT_EXPLANATION = `**Compacted conversation follows.** The earlier part of this conversation has been compacted into the checkpoint below. This is not the full transcript. ${RECOVERY_HISTORY_NOTE}`;
export const CHECKPOINT_MESSAGE = "transparent-compact:checkpoint";
/** Raw user boundaries define whole turns, independent of context edits. */
export function turnOwners(entries: SessionEntry[]): Map<string, string | null> {
  let owner: string | null = null;
  return new Map(entries.map((entry) => {
    if (entry.type === "message" && entry.message.role === "user") owner = entry.id;
    return [entry.id, owner];
  }));
}
const managed = (m: AgentMessage) => m.role === "custom" && m.customType === "transparent-compact:reorient";

/** Disable only compaction in Pi's projection, preserving the branch topology,
 * custom-message conversion and explicit context edits. No raw body is copied
 * into checkpoint metadata, and omitted/replaced content is never resurrected.
 */
export function originalProjection(entries: SessionEntry[]) {
  const uncompacted = entries.map((entry): SessionEntry => entry.type === "compaction"
    ? { id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp, type: "custom", customType: "transparent-compact:projection-boundary", data: null }
    : entry);
  return buildSessionProjection(uncompacted).entries;
}

function validateTools(messages: AgentMessage[], id: string): void {
  const pending = new Map<string, string>(), seen = new Set<string>();
  const invalid = (reason: string) => new Error(`Turn ${id} has ${reason}; choose a compacted mode instead.`);
  for (const msg of messages) {
    if (msg.role === "assistant") {
      if (pending.size) throw invalid("incomplete tool-call/result groups");
      for (const block of msg.content) if (block.type === "toolCall") {
        if (seen.has(block.id)) throw invalid("ambiguous tool-call ids");
        seen.add(block.id); pending.set(block.id, block.name);
      }
    } else if (msg.role === "toolResult") {
      if (pending.get(msg.toolCallId) !== msg.toolName)
        throw invalid("an orphaned tool result (possibly from a context edit)");
      pending.delete(msg.toolCallId);
    }
  }
  if (pending.size) throw invalid("incomplete tool-call/result groups");
}

/** Chat Completions can replay plain thinking (including llama.cpp). These
 * signatures name text fields; signed or opaque provider items aren't editable. */
function thinkingExcerpt(content: Extract<AgentMessage, { role: "assistant" }>["content"]) {
  const blocks = content.filter((block) => block.type === "thinking");
  if (blocks.some((block) => block.redacted || (block.thinkingSignature &&
      !["reasoning_content", "reasoning", "reasoning_text"].includes(block.thinkingSignature)))) return;
  // Count across the whole reply. A period followed by whitespace separates
  // sentences without splitting decimals, paths, or the final punctuation.
  const full = blocks.map((block) => block.thinking).join("\n").trim();
  if (!full) return;
  const thinking = full.split(/(?<=\.)(?=\s)/).slice(-2).join("").trimStart();
  return { ...blocks[0], thinking };
}

/** Pi checks call/result pairs before its Responses adapter splits
 * callId|itemId, so shorten both sides together when omitting reasoning. */
function projectThinking(messages: AgentMessage[], mode: "tail" | "tools", model?: ExtensionContext["model"], eligible?: Set<AgentMessage>): AgentMessage[] {
  const responses = model && ["openai-responses", "openai-codex-responses", "azure-openai-responses"].includes(model.api);
  const pending = new Map<string, string>();
  const output: AgentMessage[] = [];
  for (const msg of messages) {
    // A missing result must not cause an unrelated later ID to be rewritten.
    if (msg.role === "assistant" || msg.role === "user") pending.clear();
    if (msg.role === "assistant" && (!eligible || eligible.has(msg)) && msg.content.some((block) => block.type === "thinking")) {
      // Pi already handles cross-model replay. Leave other providers' opaque IDs alone.
      const unpair = responses && msg.api === model.api && msg.provider === model.provider && msg.model === model.id;
      const content: typeof msg.content = [];
      const excerpt = mode === "tail" && msg.api === "openai-completions" ? thinkingExcerpt(msg.content) : undefined;
      const lastThinking = excerpt && msg.content.findLast((block) => block.type === "thinking");
      for (const block of msg.content) {
        if (block.type === "thinking") {
          if (mode === "tools") content.push({ type: "text", text: "[Thinking omitted]" });
          else if (excerpt && block === lastThinking) content.push(excerpt);
        } else if (unpair && block.type === "toolCall" && block.id.includes("|")) {
          const [id] = block.id.split("|", 1);
          pending.set(block.id, id);
          content.push({ ...block, id });
        } else content.push(block);
      }
      if (content.length) output.push({ ...msg, content });
    } else if (msg.role === "toolResult" && pending.has(msg.toolCallId)) {
      output.push({ ...msg, toolCallId: pending.get(msg.toolCallId)! });
      pending.delete(msg.toolCallId);
    } else output.push(msg);
  }
  return output;
}

/** Pi clones request messages. Match the projected assistant prefix in order,
 * before inserting native turns. Entry order (not timestamps or a later filter
 * revision) separates the retained tail from new replies. If another transform
 * changed that prefix, don't guess which messages are safe to strip. */
export function projectTailThinking(messages: AgentMessage[], entries: SessionEntry[], compaction: Extract<SessionEntry, { type: "compaction" }>,
  model?: ExtensionContext["model"]): AgentMessage[] | undefined {
  const summary = messages.findLastIndex((msg) => msg.role === "compactionSummary");
  const cut = entries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
  if (summary < 0 || cut < 0) return;
  const before = new Set(entries.slice(cut, entries.indexOf(compaction)).map((entry) => entry.id));
  const eligible = new Set<AgentMessage>();
  let index = summary;
  for (const { sourceEntry, messages: projected } of buildSessionProjection(entries).entries) {
    if (!before.has(sourceEntry.id)) continue;
    for (const original of projected) {
      if (original.role !== "assistant") continue;
      index++;
      while (index < messages.length && messages[index].role !== "assistant") index++;
      const msg = messages[index];
      if (msg?.role !== "assistant" || msg.timestamp !== original.timestamp || !isDeepStrictEqual(msg.content, original.content)) return;
      eligible.add(msg);
    }
  }
  return projectThinking(messages, "tail", model, eligible);
}

/** Project once per draft, even when a whole range switches to native replay.
 * Only validate turns requested by the caller: an unrelated broken turn must
 * not prevent editing another one. */
export function fidelityReader(entries: SessionEntry[], boundary: string, wanted?: Set<string>) {
  const owners = turnOwners(entries), cut = entries.findIndex((e) => e.id === boundary);
  if (cut < 0) throw new Error("Cannot locate the retained context boundary.");
  const groups = new Map<string, AgentMessage[]>(), overlaps = new Set<string>();
  const positions = new Map(entries.map((entry, index) => [entry.id, index]));
  for (const { sourceEntry, messages } of originalProjection(entries)) {
    const id = owners.get(sourceEntry.id);
    if (!id || (wanted && !wanted.has(id))) continue;
    const content = messages.filter((m) => m.role !== "system" && !managed(m) && !(m.role === "bashExecution" && m.excludeFromContext));
    if (!content.length) continue;
    if (positions.get(sourceEntry.id)! >= cut) overlaps.add(id);
    const group = groups.get(id) ?? [];
    group.push(...content);
    groups.set(id, group);
  }
  return (id: string, mode: Fidelity, model?: ExtensionContext["model"]): AgentMessage[] => {
    if (overlaps.has(id)) throw new Error(`Turn ${id} still overlaps the retained recent tail.`);
    if (mode !== "tools" && mode !== "full") throw new Error(`Unknown fidelity mode for turn ${id}.`);
    const messages = groups.get(id);
    if (messages?.[0]?.role !== "user") throw new Error(`Original user turn ${id} is unavailable or explicitly omitted.`);
    validateTools(messages, id);
    return mode === "full" ? messages : projectThinking(messages, "tools", model);
  };
}

export function fidelityMessages(entries: SessionEntry[], fidelity: TurnFidelities, boundary: string, model?: ExtensionContext["model"]): Map<string, AgentMessage[]> {
  const ids = Object.keys(fidelity), read = fidelityReader(entries, boundary, new Set(ids));
  return new Map(ids.map((id) => [id, read(id, fidelity[id], model)]));
}

/** Replace every compacted copy, across span boundaries, with one protected
 * slot. The random marker is generated, not interpreted from historical text.
 */
export function fidelitySpans<T extends TurnSpan>(spans: T[], fidelity: TurnFidelities) {
  const markers = new Map<string, string>();
  const result = spans.map((span) => {
    const lines: string[] = [], turnIds: (string | null)[] = [], protectedLines: number[] = [], indices = new Map<number, number>();
    span.lines.forEach((line, index) => {
      const owner = span.turnIds?.[index] ?? null;
      if (owner && fidelity[owner]) {
        if (!markers.has(owner)) {
          const marker = `[Full-fidelity turn ${owner}: ${MODE_LABELS[fidelity[owner]]}; slot ${uuidv7()}]`;
          markers.set(owner, marker); protectedLines.push(lines.length); lines.push(marker); turnIds.push(owner);
        }
      } else {
        indices.set(index, lines.length);
        if (span.protectedLines?.includes(index)) protectedLines.push(lines.length);
        lines.push(line); turnIds.push(owner);
      }
    });
    const tools = span.tools && { ...span.tools, lines: span.tools.lines.filter((r) => indices.has(r.index))
      .map((r) => ({ ...r, index: indices.get(r.index)! })) };
    return { ...span, lines, turnIds, tools, protectedLines,
      expansionAnchors: remapExpansionAnchors(span.expansionAnchors, indices) };
  });
  for (const id of Object.keys(fidelity)) if (!markers.has(id)) throw new Error(`Turn ${id} has no editable checkpoint position.`);
  return { spans: result, markers };
}

export function locateSlots(summary: string, markers: Map<string, string>, fidelity: TurnFidelities): TurnSlot[] {
  return [...markers].map(([turnId, marker]) => {
    const offset = summary.indexOf(marker);
    if (offset < 0 || offset !== summary.lastIndexOf(marker)) throw new Error(`Full-fidelity placement for ${turnId} was lost or duplicated.`);
    return { turnId, mode: fidelity[turnId], offset, marker };
  }).sort((a, b) => a.offset - b.offset);
}

const expanded = new WeakMap<AgentMessage, string>();
export function isExpandedCheckpoint(message: AgentMessage, summary: string): boolean {
  const previous = expanded.get(message);
  if (previous !== undefined && previous !== summary) throw new Error("Stale full-fidelity projection; rebuild context from the session before continuing.");
  return previous === summary;
}

export function expandCheckpoint(message: Extract<AgentMessage, { role: "compactionSummary" }>, summary: string,
  slots: TurnSlot[], fidelity: TurnFidelities, entries: SessionEntry[], boundary: string, model?: ExtensionContext["model"]): AgentMessage[] {
  if (!Object.keys(fidelity).length) return [{ ...message, summary }];
  const groups = fidelityMessages(entries, fidelity, boundary, model), output: AgentMessage[] = [], seen = new Set<string>();
  let from = 0, ending = "";
  for (const slot of slots) {
    if (!Number.isSafeInteger(slot.offset) || typeof slot.marker !== "string" || !slot.marker || slot.offset < from || summary.slice(slot.offset, slot.offset + slot.marker.length) !== slot.marker ||
        slot.mode !== fidelity[slot.turnId] || seen.has(slot.turnId) || !groups.has(slot.turnId))
      throw new Error("Full-fidelity checkpoint placements are inconsistent; revise turn modes before continuing.");
    output.push({ ...message, summary: ending + summary.slice(from, slot.offset) + `\n[Full-fidelity turn ${slot.turnId}: ${MODE_LABELS[slot.mode]}]\n` });
    // Request-local copies: later transforms must not mutate saved records.
    output.push(...groups.get(slot.turnId)!.map((item) => structuredClone(item)));
    ending = `\n[End full-fidelity turn ${slot.turnId}]\n`;
    seen.add(slot.turnId); from = slot.offset + slot.marker.length;
  }
  if (seen.size !== groups.size) throw new Error("Full-fidelity checkpoint has missing placements; revise turn modes before continuing.");
  output.push({ ...message, summary: ending + summary.slice(from) });
  for (const item of output) if (item.role === "compactionSummary") expanded.set(item, summary);
  return output;
}

/** Frame TC's active checkpoint for the model only. Pi converts custom
 * messages to user messages without adding its compaction summary wrapper.
 * A full-fidelity checkpoint may straddle native turns; frame it once.
 */
export function frameCheckpoint(messages: AgentMessage[]): AgentMessage[] {
  const first = messages.findIndex((m) => m.role === "compactionSummary");
  if (first < 0) return messages;
  const last = messages.findLastIndex((m) => m.role === "compactionSummary");
  return messages.map((message, i) => {
    if (message.role !== "compactionSummary") return message;
    let content = message.summary;
    if (i === first) {
      // Move only the generated second line, never a matching quote in the body.
      const start = content.indexOf("\n") + 1;
      const intro = `${CHECKPOINT_EXPLANATION}\n`;
      if (start > 0 && content.startsWith(intro, start)) {
        content = `${CHECKPOINT_EXPLANATION}\n\n<compacted-checkpoint>\n${content.slice(0, start)}${content.slice(start + intro.length)}`;
      } else {
        content = `<compacted-checkpoint>\n${content}`;
      }
    }
    if (i === last) content += "\n</compacted-checkpoint>";
    return { role: "custom", customType: CHECKPOINT_MESSAGE, content, display: false, timestamp: message.timestamp };
  });
}

export interface NoticeTokens { pruning: number; fidelity: number }
export interface ContextEstimate {
  tokens: number;
  contextWindow?: number;
  reserve: number;
  headroom?: number;
  delta?: number;
  tailTokens?: number;
  noticeTokens?: NoticeTokens;
  noticeDelta?: NoticeTokens;
  shortened?: boolean;
}
export type ContextEstimator = (selection: TurnSelection, checkpointPreview: boolean) => Promise<ContextEstimate>;
export const contextReserve = (ctx: ExtensionContext) => Math.min(ctx.model?.maxTokens || 16384, 16384) + 4096;
export function estimateContext(messages: AgentMessage[], ctx: ExtensionContext): ContextEstimate {
  const tokens = messageTokens(messages), contextWindow = ctx.model?.contextWindow, reserve = contextReserve(ctx);
  return { tokens, contextWindow, reserve, headroom: contextWindow ? contextWindow - tokens - reserve : undefined };
}

// Pi estimates message content at four chars/token. Rescale content, not the framing allowance.
export const messageTokens = (messages: AgentMessage[]) => messages.reduce((sum, m) =>
  m.role === "bashExecution" && m.excludeFromContext ? sum : sum + estimatedTextTokens(estimateTokens(m) * 4) + 8, 0);

export function checkContextBudget({ tokens, contextWindow, reserve }: ContextEstimate, fullProse = false): void {
  if (!contextWindow) throw new Error(`Cannot budget ${fullProse ? "protected prose" : "full-fidelity turns"} without the model's context window.`);
  if (tokens + reserve > contextWindow) {
    const name = fullProse ? "Protected turn context" : "Full-fidelity context";
    const modes = fullProse ? "FULL PROSE, PROSE+TOOLS or FULL" : "PROSE+TOOLS/FULL";
    throw new Error(`${name} needs ~${tokens.toLocaleString()} input tokens plus ${reserve.toLocaleString()} reserved tokens (window ${contextWindow.toLocaleString()}). Change ${modes} turns to a size-capped mode or PRUNED with /filter-turns. Nothing was silently shortened.`);
  }
}

export function retainedTailMessages(entries: SessionEntry[], boundary: string, stripBefore = 0, model?: ExtensionContext["model"]): AgentMessage[] {
  const cut = entries.findIndex((e) => e.id === boundary);
  if (cut < 0) throw new Error("Cannot locate the retained context boundary.");
  const positions = new Map(entries.map((entry, index) => [entry.id, index]));
  const tail: AgentMessage[] = [], eligible = new Set<AgentMessage>();
  for (const { sourceEntry, messages } of originalProjection(entries)) {
    const index = positions.get(sourceEntry.id)!;
    if (index < cut) continue;
    for (const msg of messages) if (msg.role !== "system" && !managed(msg)) {
      tail.push(msg);
      if (index < stripBefore) eligible.add(msg);
    }
  }
  return eligible.size ? projectThinking(tail, "tail", model, eligible) : tail;
}

export function checkpointContextMessages(summary: string, slots: TurnSlot[], fidelity: TurnFidelities,
  entries: SessionEntry[], boundary: string, tail = retainedTailMessages(entries, boundary)): AgentMessage[] {
  const summaryMessage = { role: "compactionSummary" as const, summary, tokensBefore: 0, timestamp: 0 };
  return [...expandCheckpoint(summaryMessage, summary, slots, fidelity, entries, boundary), ...tail];
}

/** UI-only, complete text/arguments/output preview; image bytes are identified,
 * not drawn or dumped as base64. Native image blocks are retained in context.
 */
export function previewMessages(messages: AgentMessage[]): string[] {
  const lines: string[] = [];
  for (const msg of messages) {
    lines.push(msg.role === "toolResult" ? `[Tool result ${msg.toolName} (${msg.toolCallId})${msg.isError ? "; error" : ""}]:` : `[${msg.role}]:`);
    if ("content" in msg) {
      if (typeof msg.content === "string") lines.push(...msg.content.split("\n"));
      else for (const block of msg.content) {
        if (block.type === "text") lines.push(...block.text.split("\n"));
        else if (block.type === "thinking") lines.push("[Thinking]", ...block.thinking.split("\n"), ...(block.redacted ? ["[Opaque/redacted thinking retained]"] : []));
        else if (block.type === "toolCall") lines.push(`[Tool call ${block.name} (${block.id})]: ${JSON.stringify(block.arguments)}`);
        else if (block.type === "image") lines.push(`[Image attachment: ${block.mimeType}]`);
      }
    } else if (msg.role === "bashExecution") lines.push(msg.command, ...msg.output.split("\n"));
    else if (msg.role === "branchSummary") lines.push(msg.summary);
  }
  return lines;
}
