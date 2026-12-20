import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isProseLine, isToolLine, isUserLine } from "./checkpoint-cap.js";
import { displayText, foldCase, literalMatches, messageText, projectedSignature, singleLine, snippet, turnProjection } from "./turn-browser.js";
import type { Interval, TurnHistory } from "./turn-browser.js";
import type { TurnMode } from "./turn-context.js";
import type { FilterTurn } from "./turn-filter.js";

// A thunk is a folded payload. Neither the picker nor a closed section should
// stringify arguments, split tool output into lines, or wrap retained reads.
interface Part {
  kind: "user" | "assistant" | "activity";
  title: string;
  body: string | (() => string);
  preview?: string;
}
const user = (body: string): Part => ({ kind: "user", title: "User", body });
const assistant = (body: string): Part => ({ kind: "assistant", title: "Assistant", body });
const activity = (title: string, body: Part["body"]): Part => ({ kind: "activity", title, body });

function compactParts(turn: FilterTurn, locations: Map<string, string>): Part[] {
  // Canonical rows can contain arbitrarily many physical lines. Only the
  // original row boundary can introduce a role, never a line inside prose.
  const parts = turn.lines.map((line, index) => {
    if (isUserLine(line)) return user(line.slice("[User]: ".length));
    if (isProseLine(line)) return assistant(line.slice("[Assistant]: ".length));
    if (line.startsWith("<retained-read")) return activity("Retained read", () => line);
    const label = /^\[([^\]\n]+)\]: /.exec(line);
    const refs = turn.locationRefs?.get(index) ?? [];
    const paths = refs.filter((ref) => locations.has(ref)).map((ref) => `${ref} = ${locations.get(ref)}`);
    return activity(singleLine(label?.[1] ?? "Activity"), [line.slice(label?.[0].length ?? 0), ...paths].join("\n"));
  });
  if (parts[0]?.kind !== "user") parts.unshift(user(isUserLine(turn.label) ? turn.label.slice("[User]: ".length) : "[Prompt unavailable]"));
  return parts;
}

/** For a split/locked turn, an explicit context edit or a native draft, use
 * the entire projected turn instead of merging partial or stale span rows. */
function projectedParts(messages: AgentMessage[], mode: TurnMode, retained: ReadonlyMap<AgentMessage, string>): Part[] {
  const native = mode === "tools" || mode === "full";
  const parts: Part[] = [];
  for (const msg of messages) {
    if (msg.role === "user") parts.push(user(messageText(msg.content)));
    else if (msg.role === "assistant") {
      for (const block of msg.content) {
        if (block.type === "text") parts.push(assistant(block.text));
        else if (block.type === "toolCall") {
          const signature = projectedSignature(block);
          parts.push(native ? activity(`Call · ${signature}`, () => JSON.stringify(block.arguments, null, 2)) : activity("Tools", signature));
        } else if (block.type === "thinking" && native) {
          if (mode === "full") {
            const text = block.redacted ? "[Redacted]" : block.thinking;
            parts.push({ ...activity("Thinking", () => text), preview: snippet(text) });
          } else parts.push(activity("Thinking", "[Thinking omitted]"));
        }
      }
    } else if (msg.role === "toolResult") {
      // Native modes already show the complete result. In compacted modes only
      // show retained copies, at their projected result position, never by path.
      const read = retained.get(msg);
      if (native) parts.push(activity(`Result · ${singleLine(msg.toolName)}${msg.isError ? " · error" : ""}`, () => messageText(msg.content)));
      else if (read !== undefined) parts.push(activity("Retained read", () => read));
    } else if (msg.role === "bashExecution" && !msg.excludeFromContext) {
      parts.push(activity("Bash", native ? () => `${msg.command}\n${msg.output}` : snippet(msg.command)));
    } else if (msg.role === "custom" && msg.display && msg.customType !== "transparent-compact:reorient") {
      parts.push(activity(`Custom · ${singleLine(msg.customType)}`, () => messageText(msg.content)));
    } else if (msg.role === "branchSummary") parts.push(activity("Branch summary", () => msg.summary));
  }
  if (parts[0]?.kind !== "user") parts.unshift(user("[Prompt unavailable in projected history]"));
  return parts;
}

/** Shared by inline details and the reader so a child always opens at its
 * own section, even with repeated prose, suppressed tools or multiline text. */
export function inspectionSource(history: TurnHistory | undefined, modeOf: (turn: FilterTurn) => TurnMode, projection = turnProjection(history)) {
  const locations = new Map(history?.locations.map((l) => [l.id, l.display]));
  const cache = new Map<FilterTurn, { mode: TurnMode; parts: Part[] }>();
  const sections = (turn: FilterTurn) => {
    // Text modes and pruning affect the draft, not what can be inspected.
    // Keep part identity (including folds and wrapping) across those edits.
    const draft = modeOf(turn), cached = cache.get(turn);
    const mode = draft === "tools" || draft === "full" ? draft : "prose";
    if (cached?.mode === mode) return cached.parts;
    const parts = history && (projection.needed(turn) || mode === "tools" || mode === "full")
      ? projectedParts(projection.messages(turn), mode, projection.retained) : compactParts(turn, locations);
    cache.set(turn, { mode, parts });
    return parts;
  };
  const details = (turn: FilterTurn) => {
    const mode = modeOf(turn);
    if (mode === "user-only") return [];
    return sections(turn).flatMap(({ kind, title, body, preview }, part) => {
      if (!part || (mode === "prose-only" && kind === "activity")) return [];
      const text = typeof body === "string" ? body : preview ?? "▶ e to examine";
      return [{ part, text: `[${title}]: ${text}` }];
    });
  };
  return { sections, details };
}

export type ReadingView = "Detailed" | "Conversation" | "Input";
interface Position { turn: number; part: number; line: number }

/** Both readers scroll by wrapped lines without laying out the whole document. */
abstract class ReaderViewport<T> {
  protected offset = 0;
  protected height = 1;
  notice?: string;
  anchor?: number;
  constructor(protected cursor: T) {}
  protected abstract step(at: T, direction: 1 | -1): T | undefined;

  // The picker and each reader have independent marks. The turn reader
  // selects whole turns; the checkpoint measures whole physical lines.
  protected abstract get markIndex(): number;
  toggleMark() { this.anchor = this.anchor === undefined ? this.markIndex : undefined; }
  get range(): Interval | undefined {
    if (this.anchor === undefined) return;
    return { first: Math.min(this.anchor, this.markIndex), last: Math.max(this.anchor, this.markIndex) };
  }

  move(rows: number) {
    const direction = rows < 0 ? -1 : 1, page = Math.abs(rows) > 1;
    // Keep a line of overlap when paging through continuous prose.
    const distance = Math.min(Math.abs(rows), Math.max(1, this.height - 1));
    for (let i = 0; i < distance; i++) {
      const next = this.step(this.cursor, direction);
      if (!next) {
        if (page) this.offset = direction === 1 ? this.height - 1 : 0;
        break;
      }
      this.cursor = next;
      if (!page) this.offset = Math.max(0, Math.min(this.height - 1, this.offset + direction));
    }
  }

  protected seek(direction: 1 | -1, target: T, reached: (at: T) => boolean, offscreenOffset?: number) {
    // Walk only to the viewport edge, then skip directly to the target.
    const room = direction === 1 ? this.height - 1 - this.offset : this.offset;
    for (let i = 0; i < room; i++) {
      this.move(direction);
      if (reached(this.cursor)) return;
    }
    this.cursor = target;
    if (offscreenOffset !== undefined) this.offset = offscreenOffset;
  }

  protected viewport(height: number): T[] {
    this.height = height;
    const rows = [this.cursor];
    while (rows.length <= Math.min(this.offset, height - 1)) {
      const previous = this.step(rows[0], -1);
      if (!previous) break;
      rows.unshift(previous);
    }
    this.offset = rows.length - 1;
    while (rows.length < height) {
      const next = this.step(rows[rows.length - 1], 1);
      if (!next) break;
      rows.push(next);
    }
    return rows;
  }
}

/** The cursor is a document address, not a row in a flattened transcript.
 * Jumping over turns need not build them. Only wrap sections reached by the
 * viewport, caching plain text (not theme colors) at the current width. */
export class TurnReader extends ReaderViewport<Position> {
  private width = 80;
  private wrapped = new WeakMap<Part, string[]>();
  private readonly folds = new WeakMap<Part, boolean>();

  constructor(readonly scope: Interval, readonly title: string, private sections: (turn: number) => Part[],
    public view: ReadingView, part = 0) {
    super({ turn: scope.first, part, line: 0 });
  }

  get turn() { return this.cursor.turn; }
  protected get markIndex() { return this.turn; }

  /** Native mode changes can replace a signature with several sections, or
   * remove the very result being read. Never reuse a stale payload offset. */
  edit(apply: () => void) {
    const before = this.sections(this.turn), { part, line } = this.cursor;
    apply();
    const after = this.sections(this.turn);
    if (before === after) return;
    const section = before[part];
    if (section.kind === "activity") return this.jump(this.turn);
    const ordinal = before.slice(0, part).filter((p) => p.kind === section.kind).length;
    const replacement = after.filter((p) => p.kind === section.kind)[ordinal];
    if (!replacement) return this.jump(this.turn);
    this.cursor.part = after.indexOf(replacement);
    if (line) this.cursor.line = Math.min(line, this.lines(replacement).length);
  }

  private folded(part: Part) { return this.folds.get(part) ?? typeof part.body === "function"; }
  private visible(part: Part) {
    return this.view === "Detailed" || part.kind === "user" || (this.view === "Conversation" && part.kind === "assistant");
  }
  private lines(part: Part) {
    if (this.folded(part)) return [];
    let lines = this.wrapped.get(part);
    if (!lines) {
      const body = typeof part.body === "string" ? part.body : part.body();
      lines = wrapTextWithAnsi(displayText(body).replaceAll("\t", "    "), this.width);
      this.wrapped.set(part, lines);
    }
    return lines;
  }

  protected step(at: Position, direction: 1 | -1): Position | undefined {
    let { turn, part, line } = at;
    const parts = this.sections(turn);
    if (direction === 1 && line < this.lines(parts[part]).length) return { turn, part, line: line + 1 };
    if (direction === -1 && line > 0) return { turn, part, line: line - 1 };
    if (!this.folded(parts[0])) {
      for (part += direction; part >= 0 && part < parts.length; part += direction)
        if (this.visible(parts[part])) return { turn, part, line: direction === 1 ? 0 : this.lines(parts[part]).length };
    }
    turn += direction;
    if (turn < this.scope.first || turn > this.scope.last) return;
    return direction === 1 ? { turn, part: 0, line: 0 } : this.last(turn);
  }

  private last(turn: number): Position {
    const parts = this.sections(turn);
    const part = this.folded(parts[0]) ? 0 : parts.findLastIndex((p) => this.visible(p));
    return { turn, part, line: this.lines(parts[part]).length };
  }

  moveTurn(direction: 1 | -1) { this.reveal(this.turn + direction); }
  reveal(turn: number) {
    if (turn === this.turn && !this.cursor.part && !this.cursor.line) return;
    if (turn < this.scope.first || turn > this.scope.last) return;
    const direction = turn > this.turn ? 1 : -1;
    this.seek(direction, { turn, part: 0, line: 0 }, (at) => at.turn === turn && !at.part && !at.line);
  }
  home() { this.jump(this.scope.first); }
  private jump(turn: number) {
    if (turn < this.scope.first || turn > this.scope.last) return;
    this.cursor = { turn, part: 0, line: 0 };
    this.offset = 0;
  }
  end() { this.cursor = this.last(this.scope.last); this.offset = this.height - 1; }
  show(view: ReadingView) {
    this.view = view;
    if (!this.visible(this.sections(this.turn)[this.cursor.part])) this.jump(this.turn);
  }
  toggleFold() {
    const section = this.sections(this.turn)[this.cursor.part];
    if (this.folded(section)) {
      this.folds.set(section, false);
      this.offset = Math.min(this.offset, Math.floor(this.height / 2));
    } else {
      this.folds.set(section, true);
      this.offset = Math.max(0, this.offset - this.cursor.line);
      this.cursor.line = 0;
    }
  }

  page(width: number, height: number) {
    if (this.width !== width) {
      this.width = width;
      this.wrapped = new WeakMap();
      if (this.cursor.line) this.cursor.line = Math.min(this.cursor.line, this.lines(this.sections(this.turn)[this.cursor.part]).length);
    }
    return this.viewport(height).map((row) => {
      const { turn, part, line } = row;
      const section = this.sections(turn)[part];
      const folded = this.folded(section);
      const preview = folded && typeof section.body === "string" ? `  ${snippet(section.body)}` : "";
      return { turn, first: !part, focused: row === this.cursor, heading: !line, kind: section.kind,
        text: line ? this.lines(section)[line - 1] : `${folded ? "▶" : "▼"} ${part ? "" : `${turn + 1}  `}${section.title}${preview}` };
    });
  }
}

/** Produced by the checkpoint renderer, never by parsing transcript text. */
export interface CheckpointRow { text: string; turnId?: string | null }
interface CheckpointPosition { row: number; line: number }
interface CheckpointSearch { query: string; hits: number[]; index: number }

/** First matching index in a sorted sequence, or its length. */
function lowerBound<T>(values: T[], matches: (value: T) => boolean) {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (matches(values[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export class CheckpointReader extends ReaderViewport<CheckpointPosition> {
  readonly title = "Checkpoint preview";
  private readonly indices: Map<string, number>;
  private rows: {
    text: string; start: number; sourceEnd: number; turn?: number;
    alternate: boolean; first: boolean; kind?: "user" | "tool";
  }[] = [];
  private starts: number[] = [];
  private width = 80;
  private wrapped = new Map<number, { text: string; start: number }[]>();
  private document?: string;
  private search: CheckpointSearch = { query: "", hits: [], index: -1 };
  private origin?: { start: number; offset: number; search: CheckpointSearch };

  constructor(turns: FilterTurn[], rows: CheckpointRow[], focus?: number | Interval) {
    super({ row: 0, line: 0 });
    this.indices = new Map(turns.map(({ id }, index) => [id, index]));
    this.replace(rows, focus);
  }
  get turn() { return this.rows[this.cursor.row].turn; }
  protected get markIndex() { return this.cursor.row; }
  // Count the intervening newlines, not a trailing separator, display padding
  // or expanded tabs. Jumping over a long read never needs to wrap or join it.
  countChars({ first, last }: Interval) {
    return this.rows[last].sourceEnd - (first ? this.rows[first - 1].sourceEnd + 1 : 0);
  }
  get lineNumber() { return this.cursor.row + 1; }
  get lineCount() { return this.rows.length; }
  get query() { return this.search.query; }
  get matchCount() { return this.search.hits.length; }
  get matchNumber() { return this.search.index + 1; }

  replace(rows: CheckpointRow[], focus?: number | Interval) {
    // Alternate represented turns, not raw indices: the cap can remove whole
    // turns, and one turn can continue past an intervening span header.
    const starts = new Map<number, number>(), next: typeof this.rows = [];
    const alternate = new Set<number>();
    let start = 0, sourceEnd = 0;
    for (const { text, turnId } of rows) {
      const turn = turnId ? this.indices.get(turnId) : undefined;
      if (turn !== undefined && !starts.has(turn)) {
        if (starts.size % 2) alternate.add(turn);
        starts.set(turn, next.length);
      }
      // Only a rendered message boundary can introduce a role. Quoted labels
      // inside prose or a retained read inherit the enclosing row's style.
      const kind = turn === undefined ? undefined : isUserLine(text) ? "user" : isToolLine(text) ? "tool" : undefined;
      for (const line of text.split("\n")) {
        const clean = displayText(line).replaceAll("\t", "    ");
        // Search uses display offsets, measurement uses the exact stored UTF-16 text.
        sourceEnd += line.length;
        next.push({ text: clean, start, sourceEnd, turn, kind, alternate: turn !== undefined && alternate.has(turn),
          first: turn !== undefined && starts.get(turn) === next.length });
        sourceEnd++;
        start += clean.length + 1;
      }
    }
    if (!next.length) throw new Error("Empty checkpoint preview.");
    this.rows = next;
    this.starts = [...starts.values()];
    this.wrapped.clear();
    this.document = undefined;
    if (this.query) this.scan(this.query); // Refresh hits without stealing focus from the edited turn.
    if (focus === undefined) return this.home();
    // The cap can omit leading turns. Never fall through to the next group.
    const { first, last } = typeof focus === "number" ? { first: focus, last: focus } : focus;
    for (let turn = first; turn <= last; turn++) {
      const row = starts.get(turn);
      if (row !== undefined) { this.cursor = { row, line: 0 }; return; }
    }
    this.home();
    const target = typeof focus === "number" ? `Turn ${first + 1}` : "This group";
    this.notice = `${target} is not in this preview (recent tail or size limit).`;
  }

  private lines(row: number) {
    let lines = this.wrapped.get(row);
    if (!lines) {
      const source = this.rows[row];
      let from = 0;
      // Wrapping can drop inter-word spaces. Locate each fragment in order
      // so a hit spanning a soft wrap keeps its exact document offsets.
      lines = wrapTextWithAnsi(source.text, this.width).map((text) => {
        const start = source.text.indexOf(text, from);
        from = start + text.length;
        return { text, start: source.start + start };
      });
      this.wrapped.set(row, lines);
    }
    return lines;
  }
  private position(start: number): CheckpointPosition {
    const row = lowerBound(this.rows, (r) => r.start > start) - 1;
    return { row, line: lowerBound(this.lines(row), (l) => l.start > start) - 1 };
  }
  private get cursorStart() {
    const { start, text } = this.lines(this.cursor.row)[this.cursor.line];
    const active = this.search.hits[this.search.index];
    return active >= start && active < start + text.length ? active : start;
  }

  // Search sanitized checkpoint text, not the picker index or the wrapped
  // viewport. Store offsets only; even a very common query need not wrap hits.
  private scan(query: string) {
    if (query) this.document ??= foldCase(this.rows.map((row) => row.text).join("\n"));
    const hits = literalMatches(this.document ?? "", foldCase(query));
    this.search = { query, hits, index: -1 };
  }
  beginFind() {
    this.origin = { start: this.cursorStart, offset: this.offset, search: this.search };
    this.scan("");
  }
  find(query: string) {
    if (!this.origin) return;
    this.cursor = this.position(this.origin.start);
    this.offset = this.origin.offset;
    this.scan(query.trim());
    this.nextMatch(1);
  }
  endFind(cancel: boolean) {
    if (cancel && this.origin) {
      this.cursor = this.position(this.origin.start);
      this.offset = this.origin.offset;
      this.search = this.origin.search;
    }
    this.origin = undefined;
  }
  nextMatch(direction: 1 | -1) {
    const { hits, index } = this.search;
    if (!hits.length) return;
    const start = this.cursorStart;
    const next = hits[index] === start ? index + direction
      : lowerBound(hits, (hit) => hit >= start) + (direction === 1 ? 0 : -1);
    this.search.index = (next + hits.length) % hits.length;
    const target = this.position(hits[this.search.index]);
    const distance = target.row - this.cursor.row || target.line - this.cursor.line;
    // Preserve the page for nearby hits. Give distant matches some context
    // on both sides, especially when the phrase continues on the next line.
    if (distance) this.seek(distance > 0 ? 1 : -1, target,
      (at) => at.row === target.row && at.line === target.line, Math.floor(this.height / 2));
  }

  protected step({ row, line }: CheckpointPosition, direction: 1 | -1) {
    if (direction === 1 && line + 1 < this.lines(row).length) return { row, line: line + 1 };
    if (direction === -1 && line) return { row, line: line - 1 };
    row += direction;
    if (row < 0 || row >= this.rows.length) return;
    return { row, line: direction === 1 ? 0 : this.lines(row).length - 1 };
  }
  home() { this.cursor = { row: 0, line: 0 }; this.offset = 0; }
  end() {
    const row = this.rows.length - 1;
    this.cursor = { row, line: this.lines(row).length - 1 };
    this.offset = this.height - 1;
  }
  moveTurn(direction: 1 | -1) {
    const row = direction === 1 ? this.starts.find((i) => i > this.cursor.row)
      : this.starts.findLast((i) => i < this.cursor.row && this.rows[i].turn !== this.turn);
    if (row !== undefined) this.seek(direction, { row, line: 0 }, (at) => at.row === row && !at.line);
  }
  moveChange(direction: 1 | -1, changed: (index: number) => boolean) {
    const starts = this.starts.filter((row) => changed(this.rows[row].turn!));
    if (!starts.length) { this.notice = "No edited turns in this preview."; return; }
    const row = direction === 1 ? starts.find((i) => i > this.cursor.row) ?? starts[0]
      : starts.findLast((i) => i < this.cursor.row && this.rows[i].turn !== this.turn) ?? starts[starts.length - 1];
    if (row !== this.cursor.row || this.cursor.line)
      this.seek(row > this.cursor.row ? 1 : -1, { row, line: 0 }, (at) => at.row === row && !at.line);
  }
  page(width: number, height: number) {
    if (this.width !== width) {
      const start = this.cursorStart;
      this.width = width;
      this.wrapped.clear();
      this.cursor = this.position(start);
    }
    const { hits, query, index } = this.search, range = this.range;
    return this.viewport(height).map((at) => {
      const { text, start } = this.lines(at.row)[at.line];
      const matches = [];
      for (let i = lowerBound(hits, (hit) => hit + query.length > start); i < hits.length && hits[i] < start + text.length; i++) {
        const offset = hits[i] - start;
        matches.push({ from: Math.max(0, offset), to: Math.min(text.length, offset + query.length), active: i === index });
      }
      const { turn, kind, first, alternate } = this.rows[at.row];
      const marked = range && range.first <= at.row && at.row <= range.last;
      return { text, focused: at === this.cursor, turn, kind, first, startsTurn: first && at.line === 0, alternate, marked, matches };
    });
  }
}
