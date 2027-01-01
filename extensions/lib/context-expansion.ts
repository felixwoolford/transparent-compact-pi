/** Handle and quote expansion backend. No tool registration, prompts, model calls, or writes.
 * Targets come from renderer provenance, never from parsing checkpoint text.
 */
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type ExpansionSource = (
  | { kind: "tool"; entryId: string; blockIndex: number; callId: string; name: string }
  | { kind: "prose" | "bash" | "custom"; entryId: string }
) & { digest: string };
export interface ExpansionAnchor { index: number; source: ExpansionSource; callIndex?: number; handle?: string }
export interface ExpansionTarget { text: string; source: ExpansionSource; handle?: string }
export interface ExpansionQuery { text: string; selector?: string; cursor?: string }
export interface ExpansionCandidate {
  selector: string;
  kind: ExpansionSource["kind"];
  preview: string;
  before?: string;
  after?: string;
}
export type ExpansionResult =
  | { status: "not-found"; reason?: "empty" | "visible" | "location" | "handle"; location?: string }
  | { status: "invalid"; reason: "query" | "selector" | "cursor" }
  | { status: "unavailable" }
  | { status: "limited"; reason: "size" | "budget" }
  | { status: "ambiguous"; total: number; candidates: ExpansionCandidate[]; nextCursor?: string }
  | { status: "expanded"; kind: ExpansionSource["kind"]; entryIds: string[]; content: string; nextCursor?: string };

export function remapExpansionAnchors(anchors: ExpansionAnchor[] | undefined, indices: Map<number, number>): ExpansionAnchor[] | undefined {
  return anchors?.filter((anchor) => indices.has(anchor.index)).map((anchor) => ({ ...anchor, index: indices.get(anchor.index)! }));
}

// Pair by call ID AND tool name. Concurrent duplicate IDs stay ambiguous;
// sequential reuse is allowed only after consuming a result.
export function pairedToolResults(messages: AgentMessage[]): Map<object, Record<string, any>> {
  const results = new Map<object, Record<string, any>>();
  const pending = new Map<string, { block: object; name: string } | null>();
  for (const message of messages) {
    const m = message as unknown as Record<string, any>;
    if (m.role === "assistant") {
      for (const block of m.content ?? []) {
        if (block.type !== "toolCall" || typeof block.id !== "string" || !block.id) continue;
        pending.set(block.id, pending.has(block.id) ? null : { block, name: block.name });
      }
    } else if (m.role === "toolResult") {
      const call = pending.get(m.toolCallId);
      if (!call || call.name !== m.toolName) continue;
      results.set(call.block, m);
      pending.delete(m.toolCallId);
    }
  }
  return results;
}

function textContent(content: unknown, separator = ""): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text).join(separator) : "";
}
// Only the displayed text participates: never copy extension details or image data.
export function displayedCustomText(message: { display?: boolean; content?: unknown }): string {
  return message.display === true ? textContent(message.content, "\n") : "";
}
const imageCount = (content: unknown) => Array.isArray(content) ? content.filter((block) => block?.type === "image").length : 0;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
export const expansionDigest = hash;
function head(text: string, length: number): string {
  let end = Math.min(length, text.length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return text.slice(0, end);
}
// A quoted count, location or range must not join digits from a larger number.
function containsQuote(text: string, quote: string): boolean {
  const numericStart = /^\d/.test(quote), numericEnd = /\d$/.test(quote);
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    if ((numericStart && /\d/.test(text[at - 1] ?? "")) ||
      (numericEnd && /\d/.test(text[at + quote.length] ?? ""))) continue;
    return true;
  }
  return false;
}
// The renderer JSON-quotes shell arguments and excerpts. Accept a natural
// copy of the displayed quotes/backslashes, never interpret shell escapes.
const unescapeDisplay = (text: string) => text.replace(/\\(["\\])/g, "$1");

/** Keep literal matches authoritative. On a miss, accept one layer of display
 * escaping or a run of whole adjacent stubs. Never split a command at ';':
 * compare complete renderer targets, and offer choices rather than merging
 * payloads. In particular, don't guess ranges or fuzzy-match commands. */
function matchingTargets(targets: readonly ExpansionTarget[], quote: string): ExpansionTarget[] {
  const literal = targets.filter(target => containsQuote(target.text, quote));
  if (literal.length) return literal;
  const bash = quote.startsWith("[BashExecution]:");
  const fragment = bash ? quote.slice("[BashExecution]:".length).trimStart() : quote;
  if (!fragment) return [];
  const decoded = targets.filter(target => bash ? target.source.kind === "bash" &&
    (containsQuote(target.text, fragment) || containsQuote(unescapeDisplay(target.text), fragment)) :
    target.source.kind !== "prose" && target.text.includes("\\") && containsQuote(unescapeDisplay(target.text), fragment));
  if (decoded.length) return decoded;
  return adjacentTargets(targets, quote, false);
}

function adjacentTargets(targets: readonly ExpansionTarget[], quote: string, numbered: boolean): ExpansionTarget[] {
  if (!quote.includes("; ") && !quote.includes("\n[Tool")) return [];
  const joined = new Set<ExpansionTarget>();
  for (let start = 0; start < targets.length; start++) {
    let at = 0;
    for (let i = start; i < targets.length && targets[i].source.kind === "tool"; i++) {
      const { handle, text } = targets[i];
      const stub = !numbered || !handle ? text : handle.startsWith("Tool") ? `[${handle}]: ${text}` : `${handle} ${text}`;
      if (!quote.startsWith(stub, at)) break;
      at += stub.length;
      if (at === quote.length) {
        for (let j = start; j <= i; j++) joined.add(targets[j]);
        break;
      }
      if (quote.startsWith("; ", at)) at += 2;
      else if (quote.startsWith("\n[Tools]: ", at)) at += "\n[Tools]: ".length;
      else if (numbered && quote.startsWith("\n[Tool", at)) at++;
      else break;
    }
  }
  return [...joined];
}

// Miss diagnostics only. Never use native messages as expansion targets, nor
// count the current expansion request itself as evidence the quote was seen.
export function visibleInMessages(messages: AgentMessage[], quote: string): boolean {
  const contains = (value: unknown): boolean => typeof value === "string" ? value.includes(quote)
    : !!value && typeof value === "object" && Object.values(value).some(contains);
  return messages.some(m => {
    if (m.role === "bashExecution") return !m.excludeFromContext && (m.command.includes(quote) || m.output.includes(quote));
    if (m.role !== "assistant" && m.role !== "user" && m.role !== "toolResult" && m.role !== "custom") return false;
    if (typeof m.content === "string") return m.content.includes(quote);
    return m.content.some(block => block.type === "text" ? block.text.includes(quote) :
      block.type === "toolCall" && block.name !== "context_expand" && contains(block.arguments));
  });
}

function preview(entry: SessionEntry): string {
  if (entry.type !== "message" || (entry.message.role !== "user" && entry.message.role !== "assistant")) return "";
  const value = textContent(entry.message.content, "\n").trim();
  return value ? head(value, 160) : "";
}
function neighbours(entries: readonly SessionEntry[], at: number): { before?: string; after?: string } {
  const result: { before?: string; after?: string } = {};
  if (at < 0) return result;
  for (const [key, step] of [["before", -1], ["after", 1]] as const) {
    for (let i = at + step; i >= 0 && i < entries.length; i += step) {
      const text = preview(entries[i]);
      if (text) { result[key] = text; break; }
    }
  }
  return result;
}
function cursor(key: string, offset: number): string {
  return Buffer.from(JSON.stringify({ key, offset })).toString("base64url");
}
function offsetOf(value: string | undefined, key: string): number | undefined {
  if (value === undefined) return 0;
  if (typeof value !== "string" || value.length > 256 || !/^[\w-]+$/.test(value)) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    return decoded.key === key && Number.isSafeInteger(decoded.offset) && decoded.offset >= 0 ? decoded.offset : undefined;
  } catch { return undefined; }
}

/** Case-sensitive matching of displayed fragments, not history search.
 * Selectors exist only in results; cursors bind the query and exact backing data.
 * The tool adapter formats these results without changing the recovered content.
 */
export function expandTargets(entries: readonly SessionEntry[], targets: readonly ExpansionTarget[], query: ExpansionQuery,
  limits: { maxChars?: number; maxCandidates?: number; maxPayloadChars?: number } = {}): ExpansionResult {
  if (!query || typeof query.text !== "string" || !query.text.trim() || query.text.length > 4000)
    return { status: "invalid", reason: "query" };
  const maxChars = limits.maxChars ?? 12000, maxCandidates = limits.maxCandidates ?? 8;
  if (!Number.isSafeInteger(maxChars) || maxChars < 2 || !Number.isSafeInteger(maxCandidates) || maxCandidates < 1)
    throw new Error("Invalid expansion limits.");
  const quote = query.text.trim().replace(/^\[Tools\]:\s*/, "");
  if (!quote) return { status: "invalid", reason: "query" };
  // Some providers fill unused optional strings with "".
  const selector = query.selector === "" ? undefined : query.selector;
  const continuation = query.cursor === "" ? undefined : query.cursor;
  // A label is an exact active-index key, not an offset or substring.
  // Only reserve the syntax used by this index: E-numbers in older builds,
  // Tool labels now. Earlier quote-only checkpoints have neither.
  const tagged = /^(\[BashExecution\]:\s*)?(?:(E\d+|Tool\d+)|\[(Tool\d+)\]:?)(?:\s+([\s\S]+))?$/.exec(quote);
  const handle = tagged?.[2] ?? tagged?.[3];
  const numbered = handle && targets.some(target => target.handle?.startsWith(handle[0]));
  let found: ExpansionTarget[];
  if (tagged && numbered) {
    const [, bash, , , stub] = tagged;
    // Never ignore mismatched text after a copied label.
    found = targets.filter(t => t.handle === handle && (!bash || t.source.kind === "bash") &&
      (!stub || t.text === stub || unescapeDisplay(t.text) === stub));
    if (!found.length && !bash) found = adjacentTargets(targets, quote, true);
  } else found = matchingTargets(targets, quote);
  if (!found.length) {
    if (continuation !== undefined) return { status: "invalid", reason: "cursor" };
    if (selector !== undefined) return { status: "invalid", reason: "selector" };
    if (numbered) return { status: "not-found", reason: "handle" };
    return targets.length ? { status: "not-found" } : { status: "not-found", reason: "empty" };
  }
  const positions = new Map(entries.map((entry, index) => [entry.id, index]));
  const matches: { target: ExpansionTarget; candidate: ExpansionCandidate }[] = [];
  const seen = new Set<string>();
  for (const target of found) {
    const id = hash([quote, target.source]);
    if (seen.has(id)) continue;
    seen.add(id);
    const adjacent = neighbours(entries, positions.get(target.source.entryId) ?? -1);
    matches.push({ target, candidate: { selector: id, kind: target.source.kind, preview: head(target.text, 200), ...adjacent } });
  }
  const selected = selector === undefined ? (matches.length === 1 ? matches[0] : undefined)
    : matches.find((match) => match.candidate.selector === selector);
  if (selector !== undefined && !selected) return { status: "invalid", reason: "selector" };
  if (!selected) {
    const key = hash(["matches", matches.map((match) => match.candidate)]), offset = offsetOf(continuation, key);
    if (offset === undefined || offset >= matches.length) return { status: "invalid", reason: "cursor" };
    const candidates = matches.slice(offset, offset + maxCandidates).map((match) => match.candidate);
    const end = offset + candidates.length;
    return { status: "ambiguous", total: matches.length, candidates, ...(end < matches.length ? { nextCursor: cursor(key, end) } : {}) };
  }
  const source = selected.target.source, entry = entries[positions.get(source.entryId) ?? -1];
  if (!entry) return { status: "unavailable" };
  const m: Record<string, any> | undefined = entry.type === "message" ? entry.message :
    entry.type === "custom_message" && source.kind === "custom" ? { ...entry, role: "custom" } : undefined;
  if (!m) return { status: "unavailable" };
  const entryIds = [entry.id];
  let content: string;
  if (source.kind === "tool") {
    const call = m.role === "assistant" && m.content?.[source.blockIndex];
    if (!call || call.type !== "toolCall" || call.id !== source.callId || call.name !== source.name ||
      hash([call.name, call.id, call.arguments ?? {}]) !== source.digest) return { status: "unavailable" };
    const messages = entries.filter((e) => e.type === "message").map((e) => e.message);
    const result = pairedToolResults(messages).get(call);
    const resultEntry = result && entries.find((e) => e.type === "message" && e.message === result);
    if (resultEntry) entryIds.push(resultEntry.id);
    content = JSON.stringify({ call: { name: call.name, arguments: call.arguments ?? {} }, result: result ? {
      toolName: result.toolName, isError: result.isError, text: textContent(result.content),
      imagesOmitted: imageCount(result.content), ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
    } : null }, null, 2);
  } else if (source.kind === "custom") {
    if (m.role !== "custom" || m.display !== true) return { status: "unavailable" };
    content = displayedCustomText(m);
    if (hash([m.customType, content]) !== source.digest) return { status: "unavailable" };
  } else if (source.kind === "bash") {
    if (m.role !== "bashExecution" || hash([m.command ?? "", m.output ?? ""]) !== source.digest) return { status: "unavailable" };
    content = JSON.stringify({ command: m.command, output: m.output, exitCode: m.exitCode, cancelled: m.cancelled, truncated: m.truncated }, null, 2);
  } else {
    if (m.role !== "user" && m.role !== "assistant") return { status: "unavailable" };
    content = textContent(m.content, m.role === "assistant" ? "\n" : "");
    if (hash(m.role === "assistant" ? content.trim() : m.content) !== source.digest) return { status: "unavailable" };
  }
  // Admission is for the complete source, not just the requested page.
  if (limits.maxPayloadChars && content.length > limits.maxPayloadChars) return { status: "limited", reason: "size" };
  const key = hash(["content", selected.candidate.selector, entryIds, content]), offset = offsetOf(continuation, key);
  if (offset === undefined || (offset >= content.length && !(offset === 0 && content.length === 0)) ||
    (offset > 0 && /[\uD800-\uDBFF]/.test(content[offset - 1]) && /[\uDC00-\uDFFF]/.test(content[offset])))
    return { status: "invalid", reason: "cursor" };
  const page = head(content.slice(offset), maxChars), end = offset + page.length;
  return { status: "expanded", kind: source.kind, entryIds, content: page, ...(end < content.length ? { nextCursor: cursor(key, end) } : {}) };
}

/** Procedural guidance appears only in tool results, when it is needed. */
export function formatExpansionResult(result: ExpansionResult, query: ExpansionQuery, onFailure?: string): string {
  // Echo short inputs once, not once per candidate or an entire long passage.
  const sameText = typeof query?.text === "string" && query.text.length <= 200 ? `text: ${JSON.stringify(query.text)}` : "the original text unchanged";
  let text: string;
  switch (result.status) {
    case "expanded":
      text = `Historical expansion:\n${result.content}`;
      break;
    case "ambiguous":
      text = `${result.total} matches. To expand one, use its selector with ${sameText}. Omit cursor.\n\n` +
        result.candidates.map((candidate) => [
          `selector: ${candidate.selector}`,
          `preview: ${JSON.stringify(candidate.preview)}`,
          ...(candidate.before ? [`before: ${JSON.stringify(candidate.before)}`] : []),
          ...(candidate.after ? [`after: ${JSON.stringify(candidate.after)}`] : []),
        ].join("\n")).join("\n\n");
      break;
    case "not-found": {
      const miss = "No matching fragment.";
      if (onFailure) return `${miss} ${onFailure}`;
      if (result.reason === "empty") return `${miss} This checkpoint has no expandable fragments.`;
      if (result.reason === "handle") return `${miss} Copy just the call label from the current checkpoint.`;
      if (result.reason === "location") return `${miss} That is a location, not a call. Use the call label or copy the stub containing ${result.location}.`;
      if (result.reason === "visible") return `${miss} The text you quoted is not expandable. To recover a tool result, use the call's label from the compacted checkpoint.`;
      return `${miss} Use one visible call label, stub, custom excerpt or marked truncation. This is not a search for hidden text.`;
    }
    case "limited":
      return result.reason === "size" ? "This source is too large to expand."
        : "This result exceeds the remaining expansion budget, which resets at compaction.";
    case "unavailable":
      if (onFailure) return `The original source is unavailable. ${onFailure}`;
      return "The original source is unavailable.";
    case "invalid":
      if (onFailure) return `${result.reason === "query" ? "context_expand failed: invalid text" : `Invalid ${result.reason}`}. ${onFailure}`;
      if (result.reason === "query") return "context_expand failed: provide one call label or 1–4000 characters from a checkpoint stub or marked truncation.";
      if (result.reason === "cursor") return "Invalid cursor. Use the returned cursor with its original text and selector, or omit cursor to start over.";
      return `Invalid selector for this quote. Copy a selector returned for the same text, or restart without selector or cursor using ${sameText}.`;
  }
  if (result.nextCursor) {
    const selected = query.selector ? `\nselector: ${query.selector}` : "";
    text += `\n\nMore content is available. For the next page use ${sameText}${selected}\ncursor: ${result.nextCursor}`;
  }
  return text;
}
