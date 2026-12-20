import { stripVTControlCharacters } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isProseLine, isToolLine, isUserLine } from "./checkpoint-cap.js";
import { originalProjection, turnOwners } from "./turn-context.js";
import type { FilterTurn } from "./turn-filter.js";

/** Transient editor inputs, never serialized with a checkpoint or revision. */
export interface TurnHistory {
  entries: SessionEntry[];
  retainedReads?: ReadonlyMap<string, string>; // compacted result entry ID → folded copy
  locations: { id: string; kind: string; display: string; value: string }[];
}

export const displayText = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
export const singleLine = (text: string) => displayText(text).replace(/\s+/g, " ").trim();

// Keep UTF-16 offsets stable (lowercasing İ adds a code unit) and match sigma
// independently of whether it occurs at the end of a word.
export function foldCase(text: string) {
  const lower = text.includes("İ") ? text.split("İ").map((part) => part.toLowerCase()).join("İ") : text.toLowerCase();
  return lower.replaceAll("ς", "σ");
}

/** Non-overlapping offsets in case-folded strings. Even an escaped literal
 * can exceed V8's regexp size limit when a long search is pasted. */
export function literalMatches(text: string, needle: string) {
  const hits: number[] = [];
  if (needle) for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) hits.push(at);
  return hits;
}

/** Inclusive indices into the original list of user turns, NOT visible rows. */
export interface Interval { first: number; last: number }
interface Group extends Interval { title: string; shortTitle: string }
export interface BrowserRow extends Interval {
  kind: "group" | "turn" | "detail";
  group: Group;
  text: string;
  part?: number; // Position within the uncapped turn, not a match on preview text.
}

/** A break belongs where compaction ran, not at the older retained-tail cut.
 * Count the same raw user entries as filterChoices; a continuation cannot
 * split a turn and consecutive compactions don't manufacture empty groups. */
function compactionGroups(entries: SessionEntry[]): Group[] {
  const groups: Group[] = [];
  let first = 0, count = 0, number = 0;
  for (const entry of entries) {
    if (entry.type === "message" && entry.message.role === "user") count++;
    if (entry.type !== "compaction") continue;
    number++;
    if (first === count) continue;
    const reason = (entry.details as { span?: { reason?: unknown } })?.span?.reason;
    const trigger = reason === "manual" ? "manual" : reason === "threshold" || reason === "overflow" ? "auto" : "";
    groups.push({ first, last: count - 1, shortTitle: `C${number}`, title: `Compaction ${number}${trigger ? ` · ${trigger}` : ""}` });
    first = count;
  }
  if (count > first) groups.push({ first, last: count - 1, title: "Since last compaction", shortTitle: "Recent" });
  return groups;
}

/** Keep navigation independent of the draft. Only changes to folds or detail
 * contents rebuild the flattened rows, not scrolling or estimator updates. */
export class TurnBrowser {
  private readonly groups: Group[];
  private readonly folded = new Map<Group, number>(); // group → turn to refocus when leaving the overview with z
  readonly expanded = new Set<number>();
  rows: BrowserRow[] = [];
  cursor = 0;
  anchor?: Interval;

  constructor(private turns: FilterTurn[], entries: SessionEntry[], private details: (turn: FilterTurn) => { text: string; part: number }[]) {
    this.groups = compactionGroups(entries);
    if (!this.groups.length && turns.length) this.groups.push({ first: 0, last: turns.length - 1, title: "Session", shortTitle: "Session" });
    if (entries.some((entry) => entry.type === "compaction")) {
      for (const group of this.groups) this.folded.set(group, group.first);
    }
    this.rebuild(0);
  }

  get current(): BrowserRow | undefined { return this.rows[this.cursor]; }

  get range(): Interval | undefined {
    const row = this.current;
    if (!row) return;
    if (!this.anchor) return row.kind === "group" ? row.group : undefined;
    return { first: Math.min(this.anchor.first, row.first), last: Math.max(this.anchor.last, row.last) };
  }

  move(by: number) {
    const index = Math.max(0, Math.min(this.rows.length - 1, this.cursor + by));
    const row = this.rows[index];
    // Only a single step targets an open header. Decide before clamping: Home
    // and page jumps must not select a whole group just because it was nearby.
    this.cursor = Math.abs(by) > 1 && row?.kind === "group" && !this.folded.has(row.group)
      ? index + (index > 0 && by < 0 ? -1 : 1) : index;
  }

  rebuild(index: number, focusHeader = false) {
    this.rows = [];
    for (const group of this.groups) {
      if (group.first <= index && index <= group.last) this.cursor = this.rows.length;
      this.rows.push({ kind: "group", group, first: group.first, last: group.last, text: group.title });
      if (this.folded.has(group)) continue;
      for (let i = group.first; i <= group.last; i++) {
        const turn = this.turns[i];
        if (i === index && !focusHeader) this.cursor = this.rows.length;
        this.rows.push({ kind: "turn", group, first: i, last: i, text: turn.label });
        if (this.expanded.has(i)) for (const child of this.details(turn))
          this.rows.push({ kind: "detail", group, first: i, last: i, ...child });
      }
    }
  }

  isFolded(group: Group) { return this.folded.has(group); }

  /** False means there is nothing more to show inline; open the reader instead. */
  expand(): boolean {
    const row = this.current;
    if (row?.kind === "group") {
      if (!this.folded.delete(row.group)) return false;
      this.rebuild(row.first, true);
      return true;
    }
    if (row?.kind !== "turn" || this.expanded.has(row.first)) return false;
    this.expanded.add(row.first);
    this.rebuild(row.first);
    if (this.rows[this.cursor + 1]?.kind === "detail") return true;
    // A prompt-only turn or text-mode filter may leave no visible children.
    this.expanded.delete(row.first);
    return false;
  }

  collapse() {
    const row = this.current;
    if (!row || this.folded.has(row.group)) return;
    if (row.kind === "group" || !this.expanded.delete(row.first)) this.folded.set(row.group, row.first);
    this.rebuild(row.first);
  }

  get overview() { return this.folded.size === this.groups.length; }

  toggleOverview() {
    const row = this.current;
    if (!row) return;
    const index = this.folded.get(row.group) ?? row.first;
    if (this.overview) this.folded.clear();
    else for (const group of this.groups) {
      if (!this.folded.has(group)) this.folded.set(group, group === row.group ? index : group.first);
    }
    this.rebuild(index);
  }

  reveal(index: number) {
    for (const group of this.groups) if (group.first <= index && index <= group.last) this.folded.delete(group);
    this.rebuild(index);
  }
}

export const snippet = (text: string) => singleLine(text.slice(0, 160)) + (text.length > 160 ? "…" : "");
export function projectedSignature(call: { name: string; arguments: Record<string, unknown> }) {
  const hint = call.name === "bash" ? call.arguments?.command : call.arguments?.path;
  return singleLine(call.name) + (typeof hint === "string" ? ` ${snippet(hint)}` : "");
}
export function messageText(content: string | Array<{ type: "text"; text: string } | { type: "image"; mimeType: string }>) {
  return typeof content === "string" ? content : content.map((b) => b.type === "text" ? b.text : `[Image attachment: ${b.mimeType}]`).join("\n");
}

/** Share the reader's decision about stale or partial rows with picker search.
 * An omitted message has no replacement row; never fall back to the old text. */
export function turnProjection(history?: TurnHistory) {
  const entries = history?.entries ?? [];
  let owners: ReturnType<typeof turnOwners> | undefined, projected: Map<string, AgentMessage[]> | undefined;
  const edited = new Set<string>();
  const retained = new Map<AgentMessage, string>();
  for (const entry of entries) if (entry.type === "context_edit") {
    owners ??= turnOwners(entries);
    const owner = owners.get(entry.targetId);
    if (owner) edited.add(owner);
  }
  const messages = (turn: FilterTurn) => {
    if (!projected) {
      owners ??= turnOwners(entries);
      projected = new Map();
      for (const { sourceEntry, messages } of originalProjection(entries)) {
        const owner = owners.get(sourceEntry.id);
        if (!owner || !messages.length) continue;
        const group = projected.get(owner) ?? [];
        const read = history?.retainedReads?.get(sourceEntry.id);
        if (read !== undefined) for (const msg of messages) if (msg.role === "toolResult") retained.set(msg, read);
        group.push(...messages);
        projected.set(owner, group);
      }
    }
    return projected.get(turn.id) ?? [];
  };
  const needed = (turn: FilterTurn) => !!history && !!(turn.deferred || turn.unavailable || edited.has(turn.id));
  // Search footers, group headers and jump destinations use the same prompt.
  // Keep canonical rows intact for the cost estimate and save preview.
  const relabel = (turn: FilterTurn) => {
    if (!edited.has(turn.id)) return turn;
    const prompt = messages(turn)[0];
    return { ...turn, label: `[User]: ${prompt?.role === "user" ? messageText(prompt.content) : "[Prompt unavailable in projected history]"}` };
  };
  return { relabel, needed, messages, retained };
}

interface SearchField { source: string; text: string; lower: string }
export interface SearchHit { index: number; source: string; before: string; matched: string; after: string }

/** Build lazily on the first search. Never request native fidelity previews:
 * those would also search thinking, tool outputs and large write payloads. */
export function turnSearch(turns: FilterTurn[], history?: TurnHistory, projection = turnProjection(history)) {
  const fields = turns.map((): SearchField[] => []);
  const add = (index: number, source: string, value: string) => {
    const text = singleLine(value);
    if (text) fields[index].push({ source, text, lower: foldCase(text) });
  };
  const paths = new Map(history?.locations.filter((l) => l.kind === "path").map((l) => [l.id, l]));
  for (const [i, turn] of turns.entries()) {
    const projected = projection.needed(turn);
    if (!projected) {
      add(i, "User", turn.label.replace(/^\[User\]: /, ""));
      for (const line of turn.lines) {
        if (line === turn.label || !isProseLine(line)) continue;
        add(i, isUserLine(line) ? "User" : "Assistant", line.replace(/^\[\w+\]: /, ""));
      }
      // Only validated references, never @N strings in prose or stale tool rows.
      for (const refs of turn.locationRefs?.values() ?? []) for (const ref of refs) {
        const path = paths.get(ref);
        if (path) {
          add(i, "Path", path.display);
          if (path.value !== path.display) add(i, "Path", path.value);
        }
      }
    }
    // Direct paths also cover old signatures and tools without location records.
    if (history) for (const message of projection.messages(turn)) {
      if (projected && message.role === "user") add(i, "User", messageText(message.content));
      if (projected && message.role === "bashExecution" && !message.excludeFromContext) add(i, "Tool", snippet(message.command));
      if (message.role !== "assistant") continue;
      for (const block of message.content) {
        if (projected && block.type === "text") add(i, "Assistant", block.text);
        if (block.type !== "toolCall") continue;
        if (typeof block.arguments?.path === "string") add(i, "Path", block.arguments.path);
        if (projected) add(i, "Tool", projectedSignature(block));
      }
    }
    if (!projected) for (const line of turn.lines)
      if (isToolLine(line)) add(i, "Tool", line.slice(line.indexOf(": ") + 2));
  }

  return (query: string): SearchHit[] => {
    const needle = foldCase(singleLine(query));
    if (!needle) return [];
    const hits: SearchHit[] = [];
    fields.forEach((lines, index) => {
      for (const { source, text, lower } of lines) {
        const at = lower.indexOf(needle);
        if (at < 0) continue;
        const from = Math.max(0, at - 12);
        const end = at + needle.length;
        hits.push({ index, source, before: (from ? "…" : "") + text.slice(from, at),
          matched: text.slice(at, end), after: text.slice(end, end + 120) });
        break; // One navigation stop per whole turn.
      }
    });
    return hits;
  };
}
