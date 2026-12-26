import { Input, matchesKey, Key, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { CHARS_PER_TOKEN, estimatedTextTokens } from "./config.js";
import { displayText, singleLine, TurnBrowser, turnProjection, turnSearch } from "./turn-browser.js";
import type { Interval, SearchHit, TurnHistory } from "./turn-browser.js";
import { CheckpointReader, inspectionSource, TurnReader } from "./turn-reader.js";
import type { CheckpointRow } from "./turn-reader.js";
import { TurnPanels } from "./turn-panels.js";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { FILTER_MARKER, isProseLine, isUserLine } from "./checkpoint-cap.js";
import type { SpanContent, ToolLines } from "./checkpoint-cap.js";
import { remapExpansionAnchors } from "./context-expansion.js";
import type { ExpansionAnchor } from "./context-expansion.js";
export { FILTER_MARKER } from "./checkpoint-cap.js";
export { turnOwners } from "./turn-context.js";
import { MODE_LABELS, MODE_SYMBOLS } from "./turn-context.js";
import type { ContextEstimate, ContextEstimator, Fidelity, TextMode, TurnFidelities, TurnMode, TurnSelection, TurnTextModes } from "./turn-context.js";

const keepsText = (line: string, mode: TextMode) => mode === "user-only" ? isUserLine(line) : isProseLine(line);

export const PREFLAG_ENTRY = "transparent-compact:aside-turn";
export const FULL_PROSE_ENTRY = "transparent-compact:full-prose-turn";
export const FILTER_REVISION_ENTRY = "transparent-compact:filter-revision";

/** Written immediately before the flagged user message is persisted. Consume
 * once at that raw boundary; the timestamp guards against an interrupted append.
 */
export function preflaggedTurns(entries: SessionEntry[], type = PREFLAG_ENTRY): Set<string> {
  const flagged = new Set<string>();
  let pending: number | undefined;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === type)
      pending = (entry.data as { timestamp?: number })?.timestamp;
    else if (entry.type === "message" && entry.message.role === "user") {
      if (pending !== undefined && entry.message.timestamp === pending) flagged.add(entry.id);
      pending = undefined;
    }
  }
  return flagged;
}
export const FILTER_EXPLANATION = "`[Turn manually filtered]` marks a user turn and its following agent/tool activity that the user chose to exclude as low-value context. Its contents remain retrievable from the full history. Do not recover filtered turns unless needed for the current task.";
export interface ReadPosition { entryId: string; index: number }
export interface TurnSpan extends SpanContent {
  turnIds?: (string | null)[];
  /** Internal provenance only; never rendered into checkpoint text. */
  expansionAnchors?: ExpansionAnchor[];
  /** Read-result entry IDs at boundaries between canonical prose/tool lines. */
  readPositions?: ReadPosition[];
}

/** Drop canonical rows before capping, remapping tools and expansion anchors.
 * A pruned turn can cross spans; its protected reads follow its first marker.
 */
export function filterSpans<T extends TurnSpan>(spans: T[], excluded: Set<string>, textModes: TurnTextModes = {}): T[] {
  if (excluded.size === 0 && !Object.keys(textModes).length) return spans;
  const retained = new Map<string, string[]>();
  for (const span of spans) for (const index of span.protectedLines ?? []) {
    const owner = span.turnIds?.[index];
    if (owner && excluded.has(owner)) {
      const lines = retained.get(owner) ?? []; lines.push(span.lines[index]); retained.set(owner, lines);
    }
  }
  const marked = new Set<string>();
  return spans.map((span) => {
    const lines: string[] = [], turnIds: (string | null)[] = [], protectedLines: number[] = [];
    const indices = new Map<number, number>();
    span.lines.forEach((line, index) => {
      const owner = span.turnIds?.[index] ?? null;
      if (owner && excluded.has(owner)) {
        if (!marked.has(owner)) {
          marked.add(owner);
          lines.push(FILTER_MARKER);
          turnIds.push(owner);
          for (const read of retained.get(owner) ?? []) {
            protectedLines.push(lines.length); lines.push(read); turnIds.push(owner);
          }
        }
      } else {
        const textMode = owner ? textModes[owner] : undefined;
        if (textMode && !keepsText(line, textMode)) return;
        indices.set(index, lines.length);
        if (span.protectedLines?.includes(index)) protectedLines.push(lines.length);
        lines.push(line);
        turnIds.push(owner);
      }
    });
    const tools: ToolLines | undefined = span.tools && { ...span.tools, lines: span.tools.lines
      .filter((record) => indices.has(record.index))
      .map((record) => ({ ...record, index: indices.get(record.index)! })) };
    return { ...span, lines, turnIds, tools, protectedLines,
      expansionAnchors: remapExpansionAnchors(span.expansionAnchors, indices) };
  });
}

export interface FilterTurn {
  id: string;
  label: string;
  lines: string[];
  locationRefs?: Map<number, string[]>;
  selected?: boolean;
  filtered?: boolean;
  proseTruncated?: boolean;
  fullProse?: boolean;
  textMode?: TextMode;
  fidelity?: Fidelity;
  fidelityInfo?: (mode: Fidelity) => { tokens: number; lines: string[] };
  deferred?: boolean;
  unavailable?: string;
}

const TOKEN_WIDTH = 5;
const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 0 });

/** Tree-like whole-turn selection followed by a scrollable, complete preview.
 * Subentries are inspection-only: Space changes their owning user turn.
 */
export async function pickFilteredTurns(ctx: ExtensionContext, choices: FilterTurn[], signal: AbortSignal,
  estimate?: ContextEstimator, retainedReadsChanged = false,
  history?: TurnHistory & { previewCheckpoint?: (selection: TurnSelection) => CheckpointRow[] }): Promise<TurnSelection | undefined> {
  const previewCheckpoint = history?.previewCheckpoint;
  return ctx.ui.custom<TurnSelection | undefined>((tui, theme, kb, done) => {
    const projection = turnProjection(history), turns = choices.map(projection.relabel);
    let selected = new Set(turns.filter((turn) => turn.selected).map((turn) => turn.id));
    let fidelity: TurnFidelities = Object.fromEntries(turns.filter((turn) => turn.fidelity && !selected.has(turn.id)).map((turn) => [turn.id, turn.fidelity!]));
    let fullProse = new Set(turns.filter((turn) => turn.fullProse && !selected.has(turn.id)).map((turn) => turn.id));
    let textModes: TurnTextModes = Object.fromEntries(turns.filter((turn) => turn.textMode && !selected.has(turn.id)).map((turn) => [turn.id, turn.textMode!]));
    const hasTruncatedProse = turns.some((turn) => turn.proseTruncated);
    const unprunedMode = (turn: FilterTurn): TurnMode => turn.fidelity ?? turn.textMode ?? (turn.fullProse ? "full-prose" : "prose");
    const originalMode = (turn: FilterTurn): TurnMode => turn.filtered ? "pruned" : unprunedMode(turn);
    const modeOf = (turn: FilterTurn): TurnMode => selected.has(turn.id) ? "pruned" : fidelity[turn.id] ?? textModes[turn.id] ?? (fullProse.has(turn.id) ? "full-prose" : "prose");
    const compactedLines = (turn: FilterTurn, mode: TurnMode) => mode === "user-only" || mode === "prose-only"
      ? turn.lines.filter((line) => keepsText(line, mode)) : turn.lines;
    // Compacted modes share a checkpoint message, so do not add framing per turn.
    // The whole-context estimate applies the cap.
    const textTokens = (lines: string[]) => estimatedTextTokens(lines.reduce((chars, line) => chars + line.length + 1, 0));
    const proseTokens = new Map(turns.map((turn) => [turn.id, textTokens(turn.lines)]));
    const tokenCount = (turn: FilterTurn, mode: TurnMode) => {
      if (turn.unavailable || turn.deferred) return;
      try { return mode === "tools" || mode === "full" ? turn.fidelityInfo?.(mode).tokens
        : mode === "prose-only" || mode === "user-only" ? textTokens(compactedLines(turn, mode)) : proseTokens.get(turn.id); }
      catch { return; } // An invalid saved native group must remain editable.
    };
    const tokenLabel = (turn: FilterTurn, mode: TurnMode): string => {
      const tokens = tokenCount(turn, mode);
      if (!tokens) return "";
      return `~${tokens < 10_000 ? tokens : compactTokens.format(tokens).toLowerCase()}`;
    };
    const setMode = (turn: FilterTurn, mode: TurnMode) => {
      if (mode === "pruned") selected.add(turn.id); else selected.delete(turn.id);
      if (mode === "tools" || mode === "full") fidelity[turn.id] = mode; else delete fidelity[turn.id];
      if (mode === "full-prose") fullProse.add(turn.id); else fullProse.delete(turn.id);
      if (mode === "user-only" || mode === "prose-only") textModes[turn.id] = mode; else delete textModes[turn.id];
    };
    const selection = (): TurnSelection => ({ pruned: [...selected], fidelity: { ...fidelity },
      ...(fullProse.size ? { fullProse: [...fullProse] } : {}),
      ...(Object.keys(textModes).length ? { textModes: { ...textModes } } : {}) });
    // Compare against the opening draft, not the checkpoint: pending flags
    // and retained-read refreshes aren't edits made in this interaction.
    const changed = (turn: FilterTurn) => modeOf(turn) !== (turn.selected ? "pruned" : unprunedMode(turn));
    const hasEdits = () => turns.some(changed);
    // One small delta per operation, not a copy of every turn on every keystroke.
    // A reader savepoint includes the redo branch: Esc must undo even an undo.
    type Edit = { turn: FilterTurn; before: TurnMode; after: TurnMode }[];
    let past: Edit[] = [], future: Edit[] = [];
    const savepoint = () => ({ draft: selection(), past: past.slice(), future: future.slice() });
    const restore = (draft: TurnSelection) => {
      selected = new Set(draft.pruned);
      fidelity = draft.fidelity;
      fullProse = new Set(draft.fullProse);
      textModes = draft.textModes ?? {};
    };
    let confirmingDiscard = false;
    let notice: string | undefined;
    let disposed = false, generation = 0, queued = false, estimating = false;
    let estimated: ContextEstimate | undefined, estimateError = estimate ? "" : "Context estimator unavailable";
    // The live checkpoint can differ from the saved context even on an
    // unchanged draft. Cache both readouts until an edit invalidates them.
    const readouts = new Map<boolean, ContextEstimate>();
    const refreshEstimate = (viewOnly = false) => {
      if (!estimate || disposed) return;
      generation++; estimateError = "";
      if (!viewOnly) readouts.clear();
      else {
        const cached = readouts.get(showingCheckpoint());
        if (cached) { estimated = cached; estimating = false; return; }
      }
      estimating = true;
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed || !estimating) return;
        const request = generation, proposed = selection(), preview = showingCheckpoint();
        Promise.resolve().then(() => disposed || request !== generation ? undefined : estimate(proposed, preview)).then((value) => {
          if (disposed || request !== generation || !value) return;
          readouts.set(preview, value);
          estimated = value; estimating = false; tui.requestRender();
        }).catch((error) => {
          if (disposed || request !== generation) return;
          estimated = undefined; estimating = false;
          estimateError = displayText(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
          tui.requestRender();
        });
      });
    };
    const sizeReadout = (width: number): { lines: string[]; color: "accent" | "warning" | "error" | "muted" } => {
      if (estimating && !estimated) return { lines: ["Estimated context: calculating tokens…", "Includes checkpoint, native turns, tail and system/tools."], color: "muted" };
      if (!estimated) return { lines: ["Estimated context: unavailable", estimateError], color: "warning" };
      const { tokens, contextWindow, reserve, headroom, delta, tailTokens, noticeDelta } = estimated;
      const overhead = noticeDelta ? noticeDelta.pruning + noticeDelta.fidelity : 0;
      const scaffolding = (format: (n: number) => string) => overhead
        ? ` · ${overhead < 0 ? "−" : "+"}~${format(Math.abs(overhead))} scaffolding` : "";
      const longTotal = `Estimated context: ~${tokens.toLocaleString()}${contextWindow ? ` / ${contextWindow.toLocaleString()}` : ""} tokens` +
        `${contextWindow ? ` (${(100 * tokens / contextWindow).toFixed(1)}%)` : ""} · incl. ${tailTokens === undefined ? "tail" : `~${tailTokens.toLocaleString()} tail`}` +
        scaffolding((n) => n.toLocaleString());
      const short = width < 70 || visibleWidth(longTotal) > width;
      const number = (n: number) => !short ? n.toLocaleString() : n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}m`
        : n >= 1e3 ? `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}k` : n.toLocaleString();
      const total = short ? `Est. ~${number(tokens)}${contextWindow ? `/${number(contextWindow)} ${(100 * tokens / contextWindow).toFixed(0)}%` : " tokens"}` +
        ` incl. ${tailTokens === undefined ? "tail" : `~${number(tailTokens)} tail`}${scaffolding(number)}` : longTotal;
      const signed = (n: number) => `${n < 0 ? "−" : "+"}${number(Math.abs(n))}`;
      const change = delta === undefined ? "Net Δ unknown" : `Net Δ ${signed(delta)}`;
      const room = headroom === undefined ? "window unknown" : headroom < 0 ? `OVER ${number(-headroom)}` : `free ${number(headroom)}`;
      const lines = [total, `${change} · ${room} · ${short ? "rsv" : "reserve"} ${number(reserve)}`];
      return { lines, color: headroom !== undefined && headroom < 0 ? "error" : "accent" };
    };
    type PreviewLine = { text: string; kind: "heading" | "content" | "note" };
    let top = 0, review: PreviewLine[] | undefined, scroll = 0;
    let wrappedReview: { width: number; source: PreviewLine[]; lines: PreviewLine[] } | undefined;
    const source = inspectionSource(history, modeOf, projection);
    const browser = new TurnBrowser(turns, history?.entries ?? [], source.details);
    const panels = new TurnPanels();
    type Savepoint = ReturnType<typeof savepoint>;
    let reader: TurnReader | CheckpointReader | undefined, readerBase: Savepoint | undefined;
    const showingCheckpoint = () => !review && reader instanceof CheckpointReader;
    let parent: { checkpoint: CheckpointReader; base?: Savepoint } | undefined;
    const pendingFlags = turns.filter((turn) => turn.deferred && !turn.unavailable);
    const numbers = ({ first, last }: Interval) => first === last ? `${first + 1}` : `${first + 1}–${last + 1}`;
    const batch = (range: Interval) => {
      const targets = turns.slice(range.first, range.last + 1).filter((turn) => !turn.unavailable && !turn.deferred);
      const skipped = range.last - range.first + 1 - targets.length;
      const first = targets.length ? modeOf(targets[0]) : undefined;
      const mode = targets.every((turn) => modeOf(turn) === first) ? first : undefined;
      return { targets, mode, skipped };
    };
    const applyEdit = (edit: Edit, action: "edit" | "undo" | "redo") => {
      if (!edit.length) return;
      const base = reader && !readerBase ? savepoint() : readerBase;
      const apply = () => {
        for (const { turn, before, after } of edit) setMode(turn, action === "undo" ? before : after);
      };
      if (reader instanceof CheckpointReader) {
        const previous = selection();
        apply();
        try { reader.replace(previewCheckpoint!(selection()), reader.turn); }
        catch (error) {
          restore(previous);
          reader.notice = singleLine(error instanceof Error ? error.message : String(error));
          return;
        }
      } else if (reader) reader.edit(apply);
      else {
        apply();
        const row = browser.current;
        if (row) browser.rebuild(row.first, row.kind === "group");
      }
      readerBase = base;
      if (action === "undo") { past.pop(); future.push(edit); }
      else {
        if (action === "redo") future.pop(); else future = [];
        past.push(edit);
      }
      refreshEstimate();
    };
    const recordEdit = (targets: FilterTurn[], after: TurnMode) => {
      const edit = targets.map((turn) => ({ turn, before: modeOf(turn), after })).filter((item) => item.before !== after);
      applyEdit(edit, "edit");
    };
    const sharedInput = (data: string) => {
      const undo = matchesKey(data, "u") || matchesKey(data, Key.ctrl("z")) || kb.matches(data, "tui.editor.undo");
      const redo = matchesKey(data, Key.ctrl("r")) || matchesKey(data, Key.ctrl("y"));
      const forward = matchesKey(data, Key.period);
      if (!undo && !redo && !forward && !matchesKey(data, Key.comma)) return false;
      const message = (text?: string) => { if (reader) reader.notice = text; else notice = text; };
      message();
      if (undo || redo) {
        const edit = (undo ? past : future).at(-1);
        if (reader instanceof CheckpointReader && reader.anchor !== undefined) message("Unmark before editing.");
        else if (!edit) message(undo ? "Nothing to undo." : "Nothing to redo.");
        else applyEdit(edit, undo ? "undo" : "redo");
      } else if (reader instanceof CheckpointReader) {
        reader.moveChange(forward ? 1 : -1, (index) => changed(turns[index]));
      } else {
        const scope = reader?.scope ?? { first: 0, last: turns.length - 1 };
        const current = browser.current;
        const from = reader?.turn ?? (current ? current.first - (forward && current.kind === "group" ? 1 : 0) : -1);
        const indices = [];
        for (let i = scope.first; i <= scope.last; i++) if (changed(turns[i])) indices.push(i);
        const hit = forward ? indices.find((i) => i > from) ?? indices[0] : indices.findLast((i) => i < from) ?? indices.at(-1);
        if (hit === undefined) message("No edited turns in this view.");
        else if (reader) reader.reveal(hit);
        else browser.reveal(hit);
      }
      return true;
    };
    const changeMode = (data: string) => {
      const action = matchesKey(data, Key.space) ? "cycle" : matchesKey(data, "f") ? "mode" : matchesKey(data, "x") ? "prune" : undefined;
      const row = browser.current;
      if (!action || !row || reader instanceof CheckpointReader) return;
      const turn = turns[reader?.turn ?? row.first], range = reader ? reader.range : browser.range;
      // Only a deliberate single-turn edit may change a pending aside flag.
      if (!range && turn.unavailable) return;
      const { targets, mode } = range ? batch(range) : { targets: [turn], mode: modeOf(turn) };
      if (!targets.length) return;
      const cycle: TurnMode[] = !range && turn.deferred ? ["pruned", "prose"] : [
        "pruned", "user-only", "prose-only", "prose", ...(targets.every((t) => t.proseTruncated) ? ["full-prose" as const] : []), "tools", "full",
      ];
      let next: TurnMode = "pruned";
      if (action === "mode" && mode) next = cycle[(cycle.indexOf(mode) + 1) % cycle.length];
      else if (action === "cycle" && mode === "pruned") next = "prose";
      else if (action === "cycle" && mode === "prose" && cycle.includes("prose-only")) next = "prose-only";
      if (next === mode) return;
      // Validate the entire operation before touching even one draft choice.
      try {
        if (next === "tools" || next === "full") for (const target of targets) target.fidelityInfo?.(next);
      } catch (error) {
        const message = singleLine(error instanceof Error ? error.message : String(error));
        if (reader) reader.notice = message; else notice = message;
        return;
      }
      recordEdit(targets, next);
    };
    let focused = true, search: Input | undefined, find: ReturnType<typeof turnSearch> | undefined;
    let hits: SearchHit[] = [], match = 0, previousHits: SearchHit[] = [];
    const jump = (hit: SearchHit) => {
      browser.reveal(hit.index);
      notice = `${hit.source}: ${hit.before}${hit.matched}${hit.after}`;
    };
    const findNext = (forward: boolean) => {
      const index = browser.current?.first ?? 0;
      const hit = forward ? previousHits.find((h) => h.index > index) ?? previousHits[0]
        : previousHits.findLast((h) => h.index < index) ?? previousHits.at(-1);
      if (hit) jump(hit);
    };
    const startSearch = () => {
      search = new Input({ prompt: "/ " }); search.focused = focused;
      if (reader instanceof CheckpointReader) reader.beginFind();
      else { hits = []; match = 0; }
    };
    const searchInput = (data: string, input: Input) => {
      const doc = reader instanceof CheckpointReader ? reader : undefined;
      if (kb.matches(data, "tui.select.cancel")) {
        doc?.endFind(true);
        search = undefined;
      } else if (kb.matches(data, "tui.select.confirm")) {
        if (doc) {
          if (doc.matchCount) { doc.endFind(false); search = undefined; }
        } else if (hits.length) { previousHits = hits; jump(hits[match]); search = undefined; }
      } else if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down")) {
        const direction = kb.matches(data, "tui.select.up") ? -1 : 1;
        if (doc) doc.nextMatch(direction);
        else if (hits.length) match = (match + direction + hits.length) % hits.length;
      } else {
        const before = input.getValue();
        input.handleInput(data);
        const value = displayText(input.getValue());
        if (value !== input.getValue()) input.setValue(value);
        if (before !== value) {
          if (doc) return doc.find(value);
          find ??= turnSearch(turns, history, projection);
          hits = find(value);
          match = Math.max(0, hits.findIndex((hit) => hit.index >= (browser.current?.first ?? 0)));
        }
      }
    };
    const startReview = () => {
      const changes = turns.filter((turn) => !turn.unavailable &&
        (modeOf(turn) !== originalMode(turn) || (!!turn.selected && !selected.has(turn.id))));
      review = [
        ...(retainedReadsChanged ? [{ kind: "note" as const, text: "Saving will refresh retained reads." }] : []),
        ...changes.flatMap((turn): PreviewLine[] => {
          const checked = selected.has(turn.id), mode = modeOf(turn);
          const action = turn.deferred && checked ? "Pending exclusion (recent tail unchanged)"
            : checked ? "Prune" : turn.filtered ? "Restore" : turn.selected && mode === "prose" ? "Cancel pre-flag (keep turn)" : "Change mode";
          const before = originalMode(turn);
          const asContent = (lines: string[]): PreviewLine[] => lines.flatMap((line) => line.split("\n")).map((text) => ({ text, kind: "content" }));
          let content: PreviewLine[];
          if ((before === "tools" || before === "full") && mode !== "tools" && mode !== "full") {
            let previous: string[];
            try { previous = turn.fidelityInfo?.(before).lines ?? turn.lines; }
            catch (error) { previous = [`Original native group unavailable: ${String(error)}`]; }
            content = [{ text: "Current native content being removed:", kind: "note" }, ...asContent(previous)];
            if (mode !== "pruned") content.push({ text: `Retained as ${MODE_LABELS[mode]}:`, kind: "note" }, ...asContent(compactedLines(turn, mode)));
          } else content = asContent(turn.deferred ? [turn.label] : mode === "tools" || mode === "full"
            ? turn.fidelityInfo?.(mode).lines ?? turn.lines : compactedLines(turn, mode));
          return [{ text: `${action}: turn ${turn.id} (${MODE_LABELS[before]} → ${MODE_LABELS[mode]})`, kind: "heading" },
            ...content, { text: "", kind: "content" }];
        }),
        ...(changes.length || retainedReadsChanged ? [] : [{ kind: "note" as const, text: selected.size ? "No changes; previously filtered turns remain excluded."
          : "No filtering changes. Keep the current checkpoint." }])];
      scroll = 0;
    };
    // Signed steps use the last rendered content height, excluding fixed controls.
    // Keep search outside this mapping: its text and editing keys belong to Input.
    let page = 1;
    const navigation = (data: string) => {
      if (kb.matches(data, "tui.select.up") || matchesKey(data, "k")) return -1;
      if (kb.matches(data, "tui.select.down") || matchesKey(data, "j")) return 1;
      if (matchesKey(data, Key.left) || matchesKey(data, "h")) return Key.left;
      if (matchesKey(data, Key.right) || matchesKey(data, "l")) return Key.right;
      if (matchesKey(data, Key.home) || matchesKey(data, "g")) return Key.home;
      if (matchesKey(data, Key.end) || matchesKey(data, Key.shift("g"))) return Key.end;
      if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("b"))) return -page;
      if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("f"))) return page;
      const half = Math.max(1, Math.floor(page / 2));
      if (matchesKey(data, Key.ctrl("u"))) return -half;
      if (matchesKey(data, Key.ctrl("d"))) return half;
    };
    const editCheckpoint = (data: string, doc: CheckpointReader) => {
      const index = doc.turn;
      if (doc.anchor !== undefined || index === undefined || !previewCheckpoint) return;
      const turn = turns[index];
      if (turn.unavailable || turn.deferred) return;
      const prior = modeOf(turn);
      if (prior === "pruned" ? !matchesKey(data, Key.space) : !matchesKey(data, "x")) return;
      if (prior !== "pruned") return recordEdit([turn], "pruned");
      // Consult only the live branch since entering the checkpoint. This also
      // covers a prune made in its nested reader, but not one undone or cancelled.
      if (readerBase) for (let i = past.length - 1; i >= 0 && past[i] !== readerBase.past[i]; i--) {
        const change = past[i].find((item) => item.turn === turn);
        if (change) return recordEdit([turn], change.before);
      }
      recordEdit([turn], "prose");
    };
    const readerInput = (data: string, doc: TurnReader | CheckpointReader, nav: ReturnType<typeof navigation>) => {
      doc.notice = undefined;
      if (kb.matches(data, "tui.select.cancel")) {
        if (doc.anchor !== undefined) { doc.anchor = undefined; return; }
        if (readerBase) {
          restore(readerBase.draft);
          past = readerBase.past;
          future = readerBase.future;
          refreshEstimate();
        }
        reader = parent?.checkpoint;
        readerBase = parent?.base;
        parent = undefined;
      } else if (kb.matches(data, "tui.select.confirm") || nav === Key.left) {
        if (parent) {
          if (readerBase && readerBase.past.at(-1) !== past.at(-1)) {
            try { parent.checkpoint.replace(previewCheckpoint!(selection()), doc.turn); }
            catch (error) { doc.notice = singleLine(error instanceof Error ? error.message : String(error)); return; }
          }
          reader = parent.checkpoint;
          readerBase = parent.base ?? readerBase;
          parent = undefined;
          return;
        }
        if (doc.turn !== undefined) browser.reveal(doc.turn);
        else if (readerBase && browser.current) browser.rebuild(browser.current.first, browser.current.kind === "group");
        notice = undefined;
        readerBase = undefined;
        reader = undefined;
      } else if (typeof nav === "number") doc.move(nav);
      else if (nav === Key.home) doc.home();
      else if (nav === Key.end) doc.end();
      else if (matchesKey(data, Key.leftbracket) || matchesKey(data, Key.shift("k"))) doc.moveTurn(-1);
      else if (matchesKey(data, Key.rightbracket) || matchesKey(data, Key.shift("j"))) doc.moveTurn(1);
      else if (matchesKey(data, "r")) startReview();
      else if (matchesKey(data, "v")) doc.toggleMark();
      else if (doc instanceof CheckpointReader) {
        if (matchesKey(data, "e") && doc.turn !== undefined && doc.anchor === undefined) {
          const index = doc.turn;
          parent = { checkpoint: doc, base: readerBase };
          readerBase = undefined;
          reader = new TurnReader({ first: index, last: index }, `Turn ${index + 1}`, (i) => source.sections(turns[i]), "Detailed");
        } else if (matchesKey(data, Key.slash)) startSearch();
        else if (matchesKey(data, "n")) doc.nextMatch(1);
        else if (matchesKey(data, Key.shift("n"))) doc.nextMatch(-1);
        else editCheckpoint(data, doc);
      } else if (nav === Key.right) doc.toggleFold();
      else if (matchesKey(data, "i")) doc.show("Input");
      else if (matchesKey(data, "c")) doc.show("Conversation");
      else if (matchesKey(data, "d")) doc.show("Detailed");
      else changeMode(data);
    };
    const stateOf = (turn: FilterTurn): { label: string; color: "dim" | "warning" | "success" | "text" | "accent"; hint: string } => {
      const checked = selected.has(turn.id);
      if (turn.unavailable) return { label: "Locked", color: "dim", hint: `Locked — ${turn.unavailable}` };
      if (turn.deferred) return checked
        ? { label: "Pending", color: "warning", hint: "Pending pruning — recent tail unchanged; f only toggles the flag" }
        : { label: MODE_LABELS.prose, color: "success", hint: "Keep — pending exclusion cancelled" };
      const mode = modeOf(turn);
      if (mode === "user-only" || mode === "prose-only") return { label: MODE_LABELS[mode], color: "accent",
        hint: mode === "user-only" ? "USER ONLY — keep only the user input" : "PROSE ONLY — keep user and assistant prose, no tools" };
      if (mode === "full-prose") return { label: MODE_LABELS[mode], color: "accent", hint: "FULL PROSE — no prose trimming; tools stay as signatures" };
      if (mode === "tools" || mode === "full") return { label: MODE_LABELS[mode], color: "accent",
        hint: mode === "tools" ? "PROSE+TOOLS — complete tools; thinking markers only" : "FULL — all recorded content, including thinking" };
      if (checked) return { label: "PRUNED", color: "warning", hint: turn.filtered
        ? "Already pruned — Space restores PROSE + SIG; f cycles modes" : "Prune — replace this whole turn with a marker" };
      return { label: MODE_LABELS.prose, color: turn.filtered || turn.selected ? "success" : "text", hint: turn.filtered
        ? "Restore — compacted prose and tool signatures return" : turn.selected ? "Keep — pre-flag cancelled" : "Space → PROSE ONLY · standard compaction includes tool signatures" };
    };
    const changeSummary = () => {
      let exclude = 0, restore = 0, pending = 0, keep = 0, restoredProse = 0, userOnly = 0, proseOnly = 0, tools = 0, full = 0;
      for (const turn of turns) {
        if (turn.unavailable) continue;
        const checked = selected.has(turn.id), mode = modeOf(turn);
        if (mode === "user-only") { if (mode !== originalMode(turn)) userOnly++; continue; }
        if (mode === "prose-only") { if (mode !== originalMode(turn)) proseOnly++; continue; }
        if (mode === "full-prose") { if (mode !== originalMode(turn)) restoredProse++; continue; }
        if (mode === "tools") { if (mode !== originalMode(turn)) tools++; continue; }
        if (mode === "full") { if (mode !== originalMode(turn)) full++; continue; }
        if (checked && turn.deferred) pending++;
        else if (checked && !turn.filtered) exclude++;
        else if (!checked && turn.filtered) restore++;
        else if (!checked && turn.selected) keep++;
      }
      return `${exclude} pruned · ${restore} restored · ${keep} keep · ${pending} pending` +
        `${userOnly ? ` · ${userOnly} user only` : ""}${proseOnly ? ` · ${proseOnly} prose only` : ""}` +
        `${restoredProse ? ` · ${restoredProse} full prose` : ""} · ${tools} tools · ${full} full`;
    };
    const finish = (value: TurnSelection | undefined) => { disposed = true; generation++; signal.removeEventListener("abort", abort); done(value); };
    const abort = () => finish(undefined);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) queueMicrotask(abort);
    refreshEstimate();
    return {
      capturesViewportInput: true,
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; if (search) search.focused = value; },
      render(width: number): string[] {
        const rows = Math.max(1, tui.terminal.rows), roomy = rows >= 16, framed = width >= 8;
        const innerWidth = Math.max(1, width - (framed ? 4 : 0));
        const pad = (text: string) => {
          const clipped = truncateToWidth(text, innerWidth);
          return clipped + " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
        };
        const framedLine = (content: string, mark = " ", edge = theme.fg("borderMuted", "│")) => framed
          ? edge + mark + content + theme.fg("borderMuted", " │") : content;
        const dot = theme.fg("warning", "•");
        const line = (text: string, focused = false, marked = false, edited = false) => {
          // Paint the whole row, including empty lines. Keep the moving end
          // distinct from the rest of the visual selection.
          const bg = focused ? "selectedBg" : marked ? "searchMatchBg" : undefined;
          return framedLine(bg ? theme.bg(bg, pad(text)) : pad(text), edited ? dot : undefined);
        };
        const rule = (label: string, position: "top" | "middle" | "bottom" = "middle") => {
          if (!framed) return truncateToWidth(label, width);
          const [left, right] = position === "top" ? ["╭", "╮"] : position === "bottom" ? ["╰", "╯"] : ["├", "┤"];
          const caption = truncateToWidth(label ? `─ ${label} ` : "", width - 2);
          return theme.fg("borderMuted", left) + caption +
            theme.fg("borderMuted", "─".repeat(Math.max(0, width - 2 - visibleWidth(caption))) + right);
        };
        const key = (name: string, action: string) => theme.fg("accent", theme.bold(name)) + theme.fg("muted", ` ${action}`);
        const header: string[] = [], body: string[] = [], controls: string[] = [];
        const capacity = (reserved = 0) => Math.max(1, rows - header.length - controls.length - reserved);
        const frame = () => {
          // In a tiny split, keep at least the focused item. Drop secondary
          // header lines first and then controls, starting from the top.
          if (rows === 1) return body;
          if (header.length + controls.length >= rows) {
            header.splice(1, header.length + controls.length + 1 - rows);
            controls.splice(0, Math.max(0, header.length + controls.length + 1 - rows));
          }
          const gap = rows - header.length - body.length - controls.length;
          return [...header, ...body, ...Array(gap).fill(line("")), ...controls];
        };
        if (panels.visible) {
          controls.push(rule(theme.fg("muted", "Controls")), line(`${key("↑/↓", panels.helping ? "Scroll" : "Move")}  ${key("PgUp/PgDn", "Page")}`),
            line(panels.helping ? key("Esc / ?", "Back") : `${key("Enter", "Reveal")}  ${key("Esc", "Back")}  ${key("?", "Help")}`));
          page = capacity(2);
          const panel = panels.page(innerWidth, page, theme, turns, changed);
          header.push(rule(theme.fg("accent", theme.bold(panel.title)), "top"));
          for (const row of panel.rows) body.push(line(row.text, row.focused));
          controls.push(rule(theme.fg("muted", panel.footer), "bottom"));
          return frame();
        }
        const checkpoint = showingCheckpoint();
        const pickerSearch = search && !reader;
        const title = review ? "2/2 Review" : pickerSearch ? "Find" : reader ? `Reader · ${reader.title}` : "1/2 Select";
        header.push(rule(theme.fg("accent", theme.bold(`Turn context · ${title}`)), "top"));
        const readout = sizeReadout(innerWidth);
        header.push(line(theme.fg(readout.color, readout.lines[0])));
        if (roomy) {
          header.push(line(theme.fg(readout.color, readout.lines[1])));
          // Replace the normal tip rather than shifting the document when an edit hits the cap.
          if (estimated?.shortened) header.push(line(theme.fg("warning", "Size limit shortened this preview.")));
          else if (!pickerSearch) header.push(line(theme.fg("muted", review ? "Standard and text-only modes are size-capped."
            : checkpoint ? innerWidth >= 60 ? "Draft checkpoint · token estimate includes the recent tail." : "Estimate includes recent tail."
            : innerWidth >= 60 ? "Turn tokens (pre-cap); pruned = PROSE + SIG if restored."
              : "Choose each whole turn's context mode.")));
          if (!pickerSearch) header.push(line(review || checkpoint ? theme.fg("accent", changeSummary()) : innerWidth < 90
            ? theme.fg("muted", "[X] Prune  [U] User  [P] Prose  [ ] +Sig  [○] Tools  [■] Full  [-] Locked")
            : theme.fg("warning", "[X] Pruned") + theme.fg("accent", "  [U] User only  [P] Prose only") +
              theme.fg("muted", "  [ ] Prose + sig  ") + theme.fg("accent", "[○] Tools  [■] Full") + theme.fg("dim", "  [-] Locked")));
        }
        if (!review && !pickerSearch && hasTruncatedProse && rows >= 10) header.push(line(theme.fg("warning",
          checkpoint ? "Some turns have truncated prose." : "* Truncated prose · f: Full prose")));
        const movementLine = (text: string) => {
          const hint = "  (vim navigation also works)";
          return line(visibleWidth(text) + hint.length <= innerWidth ? text + theme.fg("dim", hint) : text);
        };
        let controlsTitle = confirmingDiscard ? theme.fg("warning", theme.bold(innerWidth < 23 ? "Discard edits?" : "Discard unsaved edits?"))
          : theme.fg("muted", "Controls");
        const helpKey = key("?", "Help");
        if (!confirmingDiscard && !search) controlsTitle += theme.fg("dim", " · ") + helpKey;
        const controlsDivider = () => {
          if (!confirmingDiscard && !search) {
            const hints = [];
            if (!reader && !review) hints.push(key("t", "Largest"));
            if (!review) hints.push(`${dot} Edited`, key("u", "Undo"), key("Ctrl-R", "Redo"));
            for (const hint of hints) {
              const next = controlsTitle + theme.fg("dim", " · ") + hint;
              if (visibleWidth(next) >= innerWidth) break;
              controlsTitle = next;
            }
          }
          return rule(controlsTitle);
        };
        if (reader && !review) {
          controls.push(controlsDivider());
          const compact = innerWidth < 38;
          const markedRange = reader.range;
          const keep = innerWidth >= 50 ? "Keep edits" : "Keep";
          const cancel = markedRange ? "Unmark" : innerWidth >= 50 ? "Discard edits" : "Cancel";
          const exit = line(compact ? `${key("↵/←", keep)} ${key("Esc", markedRange ? "End" : "Drop")} ${key("r", innerWidth < 27 ? "Rev" : "Review")}`
            : `${key("Enter/←", keep)}  ${key("Esc", cancel)}  ${key("r", "Review")}`);
          if (reader instanceof CheckpointReader) {
            const index = reader.turn, item = index === undefined ? undefined : turns[index];
            const editable = item && !item.unavailable && !item.deferred;
            let status = index === undefined ? "No turn on this line" : `Turn ${index + 1} · ${editable ? MODE_LABELS[modeOf(item)] : "Locked"}`;
            if (markedRange) {
              const chars = reader.countChars(markedRange), tokens = estimatedTextTokens(chars);
              const size = `${chars.toLocaleString()} chars · ~${tokens.toLocaleString()} tokens`;
              const label = `${markedRange.first === markedRange.last ? "Line" : "Lines"} ${numbers(markedRange)} · ${size}`;
              status = label.length < innerWidth ? label : size.length < innerWidth ? size : `${chars}c ~${tokens}t`;
            }
            header.push(rule(theme.fg(reader.notice ? "error" : "accent", reader.notice ?? status)));
            const { query, matchCount, matchNumber, lineNumber, lineCount } = reader;
            const count = !matchCount ? "No matches" : matchNumber ? `Match ${matchNumber}/${matchCount}`
              : matchCount === 1 ? "1 match" : `${matchCount} matches`;
            if (search) {
              controls.push(line(theme.fg(query && !matchCount ? "warning" : "muted", query ? count : "Find in draft checkpoint")),
                line(search.render(innerWidth)[0]), line(`${key("↑/↓", "Match")}  ${key("Enter", "Jump")}  ${key("Esc", "Back")}`));
            } else {
              const measure = key("v", markedRange ? "Unmark" : "Measure");
              controls.push(movementLine(`${key("↑/↓", "Scroll")} ${key("[]", "Turns")}` +
                (innerWidth < 56 ? `  ${measure}` : `  ${key("PgUp/PgDn", "Page")}  ${key("Home/End", "")}`)));
              const actions = markedRange ? [] : [key("x", "Prune"), key("Space", "Restore"), key("e", innerWidth < 46 ? "Read" : "Reader")];
              if (innerWidth >= 56) actions.push(measure);
              actions.push(key("/", "Find"));
              if (query && (innerWidth >= 68 || markedRange)) actions.push(key("n/N", innerWidth < 46 ? "Hits" : "Next/prev"));
              controls.push(line(actions.join(innerWidth < 40 ? " " : "  ")), exit);
            }
            const progress = compact ? `Line ${lineNumber}/${lineCount}` : `Line ${lineNumber} of ${lineCount}`;
            const hint = query ? `${count}  /${query}` : markedRange ? `Measure only · ~${CHARS_PER_TOKEN} chars/token`
              : editable ? "Edits affect the whole turn" : "[] Move to a turn";
            controls.push(rule(theme.fg("muted", progress) + (search || (!query && hint.length + progress.length + 4 > innerWidth)
              ? "" : theme.fg("dim", `  ·  ${hint}`)), "bottom"));
            page = capacity();
            for (const row of reader.page(innerWidth, page)) {
              // Use the existing border column so turn boundaries don't change
              // the checkpoint's wrapping or compete with selection backgrounds.
              const edge = row.turn === undefined ? undefined
                : theme.fg(row.alternate ? "borderAccent" : "border", row.startsTurn ? "┏" : "┃");
              const bg = row.focused ? "selectedBg" : row.marked ? "searchMatchBg" : undefined;
              const user = row.kind === "user";
              const fg = row.turn === undefined ? "muted" : row.first && selected.has(turns[row.turn].id) ? "warning"
                : user ? "accent" : row.kind === "tool" ? "muted" : "text";
              // Secondary search hits need contrast against already-accented prompts.
              const hitColor = user ? "text" : "accent";
              const paint = (text: string, hit = false) => {
                const part = theme.fg(hit ? hitColor : fg, user ? theme.bold(text) : text);
                return bg ? theme.bg(bg, part) : part;
              };
              let content = "", from = 0;
              for (const hit of row.matches) {
                content += paint(row.text.slice(from, hit.from));
                const matched = row.text.slice(hit.from, hit.to);
                content += hit.active ? theme.bg("searchMatchBg", theme.fg("searchMatchText", theme.bold(matched))) : paint(matched, true);
                from = hit.to;
              }
              const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(row.text)));
              content += paint(row.text.slice(from) + padding);
              const mark = row.marked ? theme.fg("accent", row.focused ? "›" : "┃")
                : row.startsTurn && row.turn !== undefined && changed(turns[row.turn]) ? dot : undefined;
              body.push(framedLine(truncateToWidth(content, innerWidth), mark, edge));
            }
            return frame();
          }
          const { turn, range, view } = reader;
          const indent = innerWidth >= 16 ? 4 : 0;
          const current = turns[turn], state = stateOf(current);
          let status = `Turn ${turn + 1} · ${state.label.toUpperCase()}`;
          if (range) {
            const { targets, mode, skipped } = batch(range);
            status = `Range ${numbers(range)} · ${targets.length} editable` + (skipped ? ` · ${skipped} skipped` : "") +
              (targets.length ? ` · ${mode ? MODE_LABELS[mode] : "Mixed → PRUNED"}` : "");
          } else if (current.unavailable) status += ` · ${current.unavailable}`;
          else if (current.deferred) status += " · Pending flag only";
          else {
            const tokens = tokenLabel(current, modeOf(current));
            if (tokens) status += `  ${tokens}${selected.has(current.id) ? " if restored" : ""}`;
          }
          header.push(rule(theme.fg(reader.notice ? "error" : "accent", reader.notice ?? status)));
          const space = !range && selected.has(current.id) ? "Restore" : "Cycle";
          const cycle = compact ? "" : ` ${key("Space", space)}`;
          controls.push(movementLine(`${key("↑/↓", compact ? "Move" : "Scroll")}${cycle} ${key("f", "Mode")} ${key("→", innerWidth >= 46 ? "Fold/open" : "Fold")}`));
          controls.push(line(`${key("v", range ? "Unmark" : "Range")} ${key("x", "Prune")} ${key("[]", "Turns")}` +
            (innerWidth >= 52 ? `  ${key("PgUp/PgDn", "Page")}  ${key("Home/End", "")}` : "")));
          controls.push(exit);
          const viewKey = (shortcut: string, name: TurnReader["view"], short: string) => {
            const label = innerWidth >= 35 ? name : innerWidth >= 22 ? short : "";
            const text = label ? `${shortcut} ${label}` : shortcut;
            return view === name ? theme.fg("accent", theme.bold(`[${text}]`)) : key(shortcut, label);
          };
          const views = `${viewKey("i", "Input", "Input")} ${viewKey("c", "Conversation", "Chat")} ${viewKey("d", "Detailed", "All")}`;
          controls.push(rule((innerWidth >= 46 ? theme.fg("muted", "View:  ") : "") + views, "bottom"));
          page = capacity();
          for (const row of reader.page(Math.max(1, innerWidth - indent), page)) {
            const marked = range && row.turn >= range.first && row.turn <= range.last;
            const prefix = !indent ? "" : theme.fg("accent", marked ? (row.focused ? "›┃" : " ┃") : "  ") + (row.heading && row.first ? "" : "  ");
            let label = "";
            if (row.heading && row.first) {
              const item = turns[row.turn], state = stateOf(item);
              const symbol = item.unavailable ? "-" : MODE_SYMBOLS[modeOf(item)];
              label = theme.fg(state.color, `  [${symbol}] ${state.label.toUpperCase()}`);
            }
            const color = row.kind === "activity" ? "muted" : row.heading ? "accent" : "text";
            body.push(line(prefix + theme.fg(color, row.heading ? theme.bold(row.text) : row.text) + label, row.focused, marked,
              row.heading && row.first && changed(turns[row.turn])));
          }
          return frame();
        }
        if (confirmingDiscard) {
          controls.push(line(key("Enter", "Review changes")), line(key("Esc/n", "Keep editing")), line(key("y", "Discard and exit")));
        } else if (search) {
          header.push(line(search.render(innerWidth)[0]));
          controls.push(line(`${key("↑/↓", "Match")}  ${key("Enter", "Jump")}  ${key("Esc", "Back")}`));
        } else if (review) {
          controls.push(line(`${key("↑/↓", "Scroll")}  ${theme.fg("accent", theme.bold("PgUp/PgDn"))}  ${theme.fg("accent", theme.bold("Home/End"))}`));
          controls.push(line(`${key("Enter", "Confirm & save")}   ${key("Esc", "Back")}`));
        } else {
          const arrows = innerWidth >= 48 ? `${key("←", "Fold")} ${key("→", "Open/read")}` : key("←/→", "Fold");
          controls.push(movementLine(`${key("↑/↓", "Move")} ${key("Space", "Cycle")} ${key("f", "Mode")} ${arrows}`));
          const tools = `${key("v", browser.anchor ? "Unmark" : "Range")} ${key("x", "Prune")} ${key("/", "Find")} ${key("e", innerWidth < 44 ? "Read" : "Reader")} ` +
            key("z", innerWidth < 44 ? browser.overview ? "Open" : "Fold" : browser.overview ? "Open all" : "Fold all");
          const previewKey = previewCheckpoint ? ` ${key("c", innerWidth < 38 ? "Checkpoint" : "Agent's view of Checkpoint")}` : "";
          const wrapKey = !!previewKey && visibleWidth(tools + previewKey) > innerWidth;
          if (wrapKey) {
            if (visibleWidth(controlsTitle + previewKey) + 2 >= innerWidth) controlsTitle = helpKey;
            controlsTitle += theme.fg("dim", " ·") + previewKey;
          }
          controls.push(line(tools + (wrapKey ? "" : previewKey)));
          const short = innerWidth < 38 || (previousHits.length && innerWidth < 60);
          controls.push(line(`${key("Enter", short ? "Review" : "Review changes")}  ${key("Esc", browser.anchor ? "End range" : "Cancel")}` +
            (previousHits.length ? `  ${key("n/N", short ? "Hits" : "Next/prev match")}` : "")));
        }
        controls.unshift(controlsDivider());
        // Reserve the list divider and bottom hint, whose labels depend on the page.
        const height = capacity(2);
        page = height;
        let footer: string;
        if (review) {
          if (wrappedReview?.width !== innerWidth || wrappedReview.source !== review)
            wrappedReview = { width: innerWidth, source: review, lines: review.flatMap((item) =>
              wrapTextWithAnsi(displayText(item.text), innerWidth).map((text) => ({ ...item, text }))) };
          const wrapped = wrappedReview.lines;
          scroll = Math.max(0, Math.min(scroll, wrapped.length - height));
          header.push(rule(theme.fg("muted", `Change preview · ${scroll + 1}–${Math.min(scroll + height, wrapped.length)} / ${wrapped.length} lines`)));
          for (const item of wrapped.slice(scroll, scroll + height))
            body.push(line(theme.fg(item.kind === "heading" ? "accent" : item.kind === "note" ? "muted" : "text",
              item.kind === "heading" ? theme.bold(item.text) : item.text)));
          footer = "Original session history remains unchanged";
        } else if (search) {
          header.push(rule(theme.fg("accent", `Matching turns · ${hits.length ? match + 1 : 0}/${hits.length}`)));
          const start = Math.max(0, Math.min(match - Math.floor(height / 2), hits.length - height));
          for (let i = start; i < Math.min(start + height, hits.length); i++) {
            const hit = hits[i];
            const number = String(hit.index + 1).padStart(String(turns.length).length);
            body.push(line(theme.fg("accent", `${i === match ? "›" : " "} ${number}  `) +
              theme.fg("muted", `${hit.source}: `) + theme.fg("text", hit.before) +
              theme.fg("accent", theme.bold(hit.matched)) + theme.fg("text", hit.after), i === match));
          }
          if (!hits.length) body.push(line(theme.fg("muted", search.getValue() ? "No matches" : "Search prompts, assistant prose and paths, including folded groups.")));
          footer = hits.length ? singleLine(turns[hits[match].index].label) : "Search does not change any modes";
        } else {
          const { rows: visible, cursor, current, range } = browser;
          top = Math.max(0, Math.min(top, cursor, visible.length - height));
          if (cursor >= top + height) top = cursor - height + 1;
          if (range) {
            const { targets, mode, skipped } = batch(range);
            const scope = browser.anchor ? "Range" : "Group";
            header.push(rule(theme.fg("accent", `${scope} ${numbers(range)} · ${targets.length} editable` +
              (skipped ? ` · ${skipped} skipped` : "") + (targets.length ? ` · ${mode ? MODE_LABELS[mode] : "Mixed"}` : ""))));
            footer = !targets.length ? "No editable turns · locked and recent turns skipped"
              : !mode ? "Mixed modes · Space or f sets all editable turns to PRUNED"
                : browser.anchor ? "Space/f changes the range · Esc ends the range, keeping draft changes"
                : `→ ${current && browser.isFolded(current.group) ? "Open" : "Read"} group · Space/f changes all editable turns`;
          } else {
            const pending = pendingFlags.filter((turn) => selected.has(turn.id)).length;
            const group = current && visible[top]?.group === current.group && visible[top]?.kind !== "group" ? ` · ${current.group.title}` : "";
            header.push(rule(theme.fg("muted", `User turns · ${turns.length} total · ${selected.size - pending} pruned` + (pending ? ` · ${pending} pending` : "") + group)));
            footer = current ? current.kind === "detail" ? "Agent detail — Space/f changes its whole user turn" : stateOf(turns[current.first]).hint : "Original history stays recoverable";
          }
          for (let i = top; i < Math.min(top + height, visible.length); i++) {
            const { first, last, kind, group, text } = visible[i], focused = i === cursor;
            const marked = browser.anchor && range && first >= range.first && last <= range.last;
            const pointer = theme.fg("accent", (focused ? "›" : " ") + (marked ? "┃" : " "));
            if (kind === "group") {
              const folded = browser.isFolded(group);
              const { targets, mode } = batch(group);
              const pruned = folded ? 0 : targets.filter((turn) => selected.has(turn.id)).length;
              const title = innerWidth < 60 ? group.shortTitle : text;
              const symbol = !targets.length ? "-" : mode ? MODE_SYMBOLS[mode] : "~";
              const summary = folded ? `▶ [${symbol}] ${numbers(group)}  ${title}` : `▼ ${title} · ${numbers(group)}`;
              const prompt = folded ? singleLine(turns[first].label).replace(/^\[User\]:\s*/, "") : "";
              body.push(line(pointer + theme.fg("accent", theme.bold(summary)) +
                (pruned ? theme.fg("warning", ` · ${pruned} pruned`) : "") + (folded ? theme.fg("text", `  ${prompt}`) : ""),
                focused, marked, turns.slice(first, last + 1).some(changed)));
              continue;
            }
            const turn = turns[first], number = first + 1, child = kind === "detail", state = stateOf(turn);
            const content = singleLine(text).replace(child ? /^\[([^\]]+)\]:\s*/ : /^\[User\]:\s*/, child ? "$1  " : "");
            let row: string;
            if (child) row = pointer + theme.fg("dim", "    └ ") + theme.fg(focused ? "text" : "muted", content);
            else {
              const mode = modeOf(turn);
              const checkbox = `[${turn.unavailable ? "-" : MODE_SYMBOLS[mode]}]`;
              const tokens = innerWidth >= 60 ? tokenLabel(turn, mode) : "";
              row = pointer + theme.fg("dim", `${innerWidth >= 40 ? "  " : ""}${browser.expanded.has(first) ? "▾" : "▸"} `) + theme.fg(state.color, checkbox) + " " +
                (innerWidth >= 24 ? theme.fg("dim", `${String(number).padStart(String(turns.length).length)}  `) : "") +
                (innerWidth >= 60 ? theme.fg(state.color, state.label.toUpperCase().padEnd(13)) +
                  theme.fg(mode === "pruned" ? "dim" : "muted", `${tokens.padStart(TOKEN_WIDTH)}  `) : "") +
                (turn.proseTruncated ? theme.fg("warning", "* ") : "") + theme.fg(turn.unavailable ? "dim" : "text", content);
            }
            body.push(line(row, focused, marked, !child && changed(turn)));
          }
          if (!visible.length) body.push(line(theme.fg("dim", "No user turns to display.")));
          if (notice) footer = notice;
        }
        controls.push(rule(confirmingDiscard ? theme.fg("warning", "Filter edits not saved") : theme.fg("dim", footer), "bottom"));
        return frame();
      },
      handleInput(data: string) {
        const wasCheckpoint = showingCheckpoint();
        const nav = search || confirmingDiscard ? undefined : navigation(data);
        if (confirmingDiscard) {
          if (matchesKey(data, "y")) { finish(undefined); return; }
          if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "n")) confirmingDiscard = false;
          else if (kb.matches(data, "tui.select.confirm")) { confirmingDiscard = false; startReview(); }
        } else if (search) searchInput(data, search);
        else if (panels.input(data, nav, kb.matches(data, "tui.select.cancel"), kb.matches(data, "tui.select.confirm"),
          (index) => { browser.reveal(index); notice = undefined; }) || (!review && sharedInput(data))) {
          tui.requestRender(); return;
        } else if (reader && !review) readerInput(data, reader, nav);
        else if (!review && browser.current && (matchesKey(data, "e") || nav === Key.right)) {
          if (nav === Key.right && browser.expand()) notice = undefined;
          else {
            const { current, range } = browser;
            const scope = range ?? current;
            const title = browser.anchor ? `Turns ${numbers(scope)}` : current.kind === "group"
              ? `${current.group.title} · ${numbers(scope)}` : `Turn ${numbers(scope)}`;
            // A group is still an overview even when it contains just one turn.
            reader = new TurnReader(scope, title, (index) => source.sections(turns[index]),
              range ? "Input" : "Detailed", range ? 0 : current.part);
          }
        } else if (kb.matches(data, "tui.select.cancel")) {
          if (review) { review = undefined; scroll = 0; }
          else if (browser.anchor) { browser.anchor = undefined; notice = undefined; }
          else if (hasEdits()) confirmingDiscard = true;
          else { finish(undefined); return; }
        } else if (review) {
          if (kb.matches(data, "tui.select.confirm")) { finish(selection()); return; }
          if (typeof nav === "number") scroll += nav;
          else if (nav === Key.home) scroll = 0;
          else if (nav === Key.end) scroll = Number.MAX_SAFE_INTEGER;
        } else {
          const { current } = browser;
          notice = undefined;
          if (typeof nav === "number") browser.move(nav);
          else if (nav === Key.home) browser.move(-Infinity);
          else if (nav === Key.end) browser.move(Infinity);
          else if (nav === Key.left) browser.collapse();
          else if (matchesKey(data, "t")) panels.showLargest(turns, (turn) => {
            const mode = modeOf(turn);
            return mode === "pruned" ? undefined : tokenCount(turn, mode);
          });
          else if (previewCheckpoint && matchesKey(data, "c")) {
            const focus = browser.anchor ? undefined : current?.kind === "group" ? current.group : current?.first;
            try { reader = new CheckpointReader(turns, previewCheckpoint(selection()), focus); }
            catch (error) { notice = singleLine(error instanceof Error ? error.message : String(error)); }
          } else if (matchesKey(data, "z")) browser.toggleOverview();
          else if (current && matchesKey(data, "v")) browser.anchor = browser.anchor ? undefined : { first: current.first, last: current.last };
          else if (matchesKey(data, Key.slash)) startSearch();
          else if (matchesKey(data, "n")) findNext(true);
          else if (matchesKey(data, Key.shift("n"))) findNext(false);
          else if (kb.matches(data, "tui.select.confirm")) { browser.anchor = undefined; startReview(); }
          else changeMode(data);
        }
        if (wasCheckpoint !== showingCheckpoint()) refreshEstimate(true);
        tui.requestRender();
      },
      invalidate() { wrappedReview = undefined; search?.invalidate(); },
      dispose() { disposed = true; generation++; signal.removeEventListener("abort", abort); },
    };
  }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" } });
}
