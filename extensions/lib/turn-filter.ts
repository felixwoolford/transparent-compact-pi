import { stripVTControlCharacters } from "node:util";
import { matchesKey, Key, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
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
export const FILTER_REVISION_ENTRY = "transparent-compact:filter-revision";

/** Written immediately before the aside's user message is persisted. Consume
 * once at that raw boundary; the timestamp guards against an interrupted append.
 */
export function preflaggedTurns(entries: SessionEntry[]): Set<string> {
  const flagged = new Set<string>();
  let pending: number | undefined;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === PREFLAG_ENTRY)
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

const displayText = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
const TOKEN_WIDTH = 5;
const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 0 });

/** Tree-like whole-turn selection followed by a scrollable, complete preview.
 * Subentries are inspection-only: Space changes their owning user turn.
 */
export async function pickFilteredTurns(ctx: ExtensionContext, turns: FilterTurn[], signal: AbortSignal,
  estimate?: ContextEstimator, retainedReadsChanged = false): Promise<TurnSelection | undefined> {
  return ctx.ui.custom<TurnSelection | undefined>((tui, theme, kb, done) => {
    const selected = new Set(turns.filter((turn) => turn.selected).map((turn) => turn.id));
    const fidelity: TurnFidelities = Object.fromEntries(turns.filter((turn) => turn.fidelity && !selected.has(turn.id)).map((turn) => [turn.id, turn.fidelity!]));
    const fullProse = new Set(turns.filter((turn) => turn.fullProse && !selected.has(turn.id)).map((turn) => turn.id));
    const textModes: TurnTextModes = Object.fromEntries(turns.filter((turn) => turn.textMode && !selected.has(turn.id)).map((turn) => [turn.id, turn.textMode!]));
    const hasTruncatedProse = turns.some((turn) => turn.proseTruncated);
    const originalMode = (turn: FilterTurn): TurnMode => turn.filtered ? "pruned" : turn.fidelity ?? turn.textMode ?? (turn.fullProse ? "full-prose" : "prose");
    const modeOf = (turn: FilterTurn): TurnMode => selected.has(turn.id) ? "pruned" : fidelity[turn.id] ?? textModes[turn.id] ?? (fullProse.has(turn.id) ? "full-prose" : "prose");
    const compactedLines = (turn: FilterTurn, mode: TurnMode) => mode === "user-only" || mode === "prose-only"
      ? turn.lines.filter((line) => keepsText(line, mode)) : turn.lines;
    // Compacted modes share a checkpoint message, so do not add framing per turn.
    // The whole-context estimate applies the cap.
    const textTokens = (lines: string[]) => Math.ceil(lines.reduce((chars, line) => chars + line.length + 1, 0) / 4);
    const proseTokens = new Map(turns.map((turn) => [turn.id, textTokens(turn.lines)]));
    const tokenLabel = (turn: FilterTurn, mode: TurnMode): string => {
      if (turn.unavailable || turn.deferred) return "";
      let tokens: number | undefined;
      try { tokens = mode === "tools" || mode === "full" ? turn.fidelityInfo?.(mode).tokens
        : mode === "prose-only" || mode === "user-only" ? textTokens(compactedLines(turn, mode)) : proseTokens.get(turn.id); }
      catch { return ""; } // An invalid saved native group must remain editable.
      if (!tokens) return "";
      return `~${tokens < 10_000 ? tokens : compactTokens.format(tokens).toLowerCase()}`;
    };
    const setMode = (turn: FilterTurn, mode: TurnMode) => {
      if (mode === "pruned") selected.add(turn.id); else selected.delete(turn.id);
      if (mode === "tools" || mode === "full") fidelity[turn.id] = mode; else delete fidelity[turn.id];
      if (mode === "full-prose") fullProse.add(turn.id); else fullProse.delete(turn.id);
      if (mode === "user-only" || mode === "prose-only") textModes[turn.id] = mode; else delete textModes[turn.id];
      refreshEstimate();
    };
    const selection = (): TurnSelection => ({ pruned: [...selected], fidelity: { ...fidelity },
      ...(fullProse.size ? { fullProse: [...fullProse] } : {}),
      ...(Object.keys(textModes).length ? { textModes: { ...textModes } } : {}) });
    let notice: string | undefined;
    let disposed = false, generation = 0, queued = false, estimating = false;
    let estimated: ContextEstimate | undefined, estimateError = estimate ? "" : "Context estimator unavailable";
    const refreshEstimate = () => {
      if (!estimate || disposed) return;
      generation++; estimating = true; estimateError = "";
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed) return;
        const request = generation, proposed = selection();
        Promise.resolve().then(() => disposed || request !== generation ? undefined : estimate(proposed)).then((value) => {
          if (disposed || request !== generation || !value) return;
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
      const { tokens, contextWindow, reserve, headroom, delta, tailTokens, noticeDelta, shortening } = estimated;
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
      if (shortening) lines.push(shortening === "confirmation"
        ? "Size limit shortened this preview; saving asks for confirmation."
        : "Size limit shortened this preview.");
      return { lines, color: headroom !== undefined && headroom < 0 ? "error" : "accent" };
    };
    const expanded = new Set<string>();
    type PreviewLine = { text: string; kind: "heading" | "content" | "note" };
    let cursor = 0, top = 0, review: PreviewLine[] | undefined, scroll = 0;
    let wrappedReview: { width: number; source: PreviewLine[]; lines: PreviewLine[] } | undefined;
    const rows = () => turns.flatMap((turn, index) => {
      let details: string[] = [];
      if (expanded.has(turn.id)) {
        const mode = modeOf(turn);
        const lines = compactedLines(turn, mode);
        details = lines[0] === turn.label ? lines.slice(1) : lines;
        if (mode === "tools" || mode === "full") {
          try { details = turn.fidelityInfo?.(mode).lines ?? details; }
          catch (error) { details = [String(error), ...details]; }
        }
      }
      return [{ turn, number: index + 1, child: false, text: turn.label },
        ...details.map((text) => ({ turn, number: index + 1, child: true, text }))];
    });
    const pageSize = () => Math.max(1, tui.terminal.rows - (tui.terminal.rows >= 16 ? 10 + sizeReadout(100).lines.length : 9) -
      (!review && hasTruncatedProse ? 1 : 0));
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
      render(width: number): string[] {
        const height = pageSize(), roomy = tui.terminal.rows >= 16, framed = width >= 8;
        const innerWidth = Math.max(1, width - (framed ? 4 : 0));
        const pad = (text: string) => {
          const clipped = truncateToWidth(text, innerWidth);
          return clipped + " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
        };
        const line = (text: string, focused = false) => {
          const content = focused ? theme.bg("selectedBg", pad(text)) : pad(text);
          return framed ? theme.fg("borderMuted", "│ ") + content + theme.fg("borderMuted", " │") : content;
        };
        const rule = (label: string, position: "top" | "middle" | "bottom" = "middle") => {
          if (!framed) return truncateToWidth(label, width);
          const [left, right] = position === "top" ? ["╭", "╮"] : position === "bottom" ? ["╰", "╯"] : ["├", "┤"];
          const caption = truncateToWidth(label ? `─ ${label} ` : "", width - 2);
          return theme.fg("borderMuted", left) + caption +
            theme.fg("borderMuted", "─".repeat(Math.max(0, width - 2 - visibleWidth(caption))) + right);
        };
        const key = (name: string, action: string) => theme.fg("accent", theme.bold(name)) + theme.fg("muted", ` ${action}`);
        const title = review ? "Turn context · 2/2 Review" : "Turn context · 1/2 Select";
        const out = [rule(theme.fg("accent", theme.bold(title)), "top")];
        if (roomy) out.push(line(theme.fg("muted", review
          ? "Standard and text-only modes are size-capped."
          : innerWidth >= 60 ? "Est. tokens (pre-cap); dimmed = PROSE + SIG if restored."
            : "Choose each whole turn's context mode.")));
        if (roomy) out.push(line(review ? theme.fg("accent", changeSummary())
          : theme.fg("warning", "[X] Pruned") + theme.fg("accent", "  [U] User only  [P] Prose only") +
            theme.fg("muted", "  [ ] Prose + sig  ") + theme.fg("accent", "[○] Tools  [■] Full") + theme.fg("dim", "  [-] Locked")));
        if (!review && hasTruncatedProse) out.push(line(theme.fg("warning", "* Truncated prose · f: Full prose")));
        const readout = sizeReadout(innerWidth);
        out.push(line(theme.fg(readout.color, readout.lines[0])));
        if (roomy) {
          out.push(line(theme.fg(readout.color, readout.lines[1])));
          for (const text of readout.lines.slice(2)) out.push(line(theme.fg(text.startsWith("Size limit") ? "warning" : "muted", text)));
        }
        let footer: string;
        if (review) {
          if (wrappedReview?.width !== innerWidth || wrappedReview.source !== review)
            wrappedReview = { width: innerWidth, source: review, lines: review.flatMap((item) =>
              wrapTextWithAnsi(displayText(item.text), innerWidth).map((text) => ({ ...item, text }))) };
          const wrapped = wrappedReview.lines;
          scroll = Math.max(0, Math.min(scroll, wrapped.length - height));
          out.push(rule(theme.fg("muted", `Change preview · ${scroll + 1}–${Math.min(scroll + height, wrapped.length)} / ${wrapped.length} lines`)));
          for (const item of wrapped.slice(scroll, scroll + height))
            out.push(line(theme.fg(item.kind === "heading" ? "accent" : item.kind === "note" ? "muted" : "text",
              item.kind === "heading" ? theme.bold(item.text) : item.text)));
          footer = "Original session history remains unchanged";
        } else {
          const visible = rows();
          cursor = Math.max(0, Math.min(cursor, visible.length - 1));
          top = Math.max(0, Math.min(top, cursor, visible.length - height));
          if (cursor >= top + height) top = cursor - height + 1;
          out.push(rule(theme.fg("muted", `User turns · ${visible.length ? top + 1 : 0}–${Math.min(top + height, visible.length)} / ${visible.length} rows · ${selected.size} pruned`)));
          for (let i = top; i < Math.min(top + height, visible.length); i++) {
            const { turn, number, child, text } = visible[i], state = stateOf(turn), focused = i === cursor;
            const pointer = theme.fg("accent", focused ? "› " : "  ");
            const content = displayText(text).replace(/\s+/g, " ").replace(child ? /^\[([^\]]+)\]:\s*/ : /^\[User\]:\s*/, child ? "$1  " : "");
            let row: string;
            if (child) row = pointer + theme.fg("dim", "    └ ") + theme.fg(focused ? "text" : "muted", content);
            else {
              const mode = modeOf(turn);
              const checkbox = `[${turn.unavailable ? "-" : MODE_SYMBOLS[mode]}]`;
              const tokens = innerWidth >= 60 ? tokenLabel(turn, mode) : "";
              row = pointer + theme.fg("dim", `${expanded.has(turn.id) ? "▾" : "▸"} `) + theme.fg(state.color, checkbox) + " " +
                (innerWidth >= 24 ? theme.fg("dim", `${String(number).padStart(String(turns.length).length)}  `) : "") +
                (innerWidth >= 60 ? theme.fg(state.color, state.label.toUpperCase().padEnd(13)) +
                  theme.fg(mode === "pruned" ? "dim" : "muted", `${tokens.padStart(TOKEN_WIDTH)}  `) : "") +
                (turn.proseTruncated ? theme.fg("warning", "* ") : "") + theme.fg(turn.unavailable ? "dim" : "text", content);
            }
            out.push(line(row, focused));
          }
          if (!visible.length) out.push(line(theme.fg("dim", "No user turns to display.")));
          const current = visible[cursor];
          footer = notice ?? (current ? current.child ? "Agent detail — Space/f changes its whole user turn" : stateOf(current.turn).hint : "Original history stays recoverable");
        }
        out.push(rule(theme.fg("muted", "Controls")));
        out.push(line(review
          ? `${key("↑/↓", "Scroll")}  ${theme.fg("accent", theme.bold("PgUp/PgDn"))}  ${theme.fg("accent", theme.bold("Home/End"))}`
          : `${key("↑/↓", "Move")} ${key("Space", "Cycle")} ${key("f", "Mode")} ${key("←/→", "Fold")}`));
        out.push(line(review
          ? `${key("Enter", "Confirm & save")}   ${key("Esc", "Back")}`
          : `${key("Enter", "Review changes")}   ${key("Esc", "Cancel")}`));
        out.push(rule(theme.fg("dim", footer), "bottom"));
        return out.map((text) => truncateToWidth(text, width));
      },
      handleInput(data: string) {
        const page = pageSize();
        if (kb.matches(data, "tui.select.cancel")) {
          if (review) { review = undefined; scroll = 0; } else { finish(undefined); return; }
        } else if (review) {
          if (kb.matches(data, "tui.select.confirm")) { finish(selection()); return; }
          if (kb.matches(data, "tui.select.up")) scroll--;
          else if (kb.matches(data, "tui.select.down")) scroll++;
          else if (matchesKey(data, Key.pageUp)) scroll -= page;
          else if (matchesKey(data, Key.pageDown)) scroll += page;
          else if (matchesKey(data, Key.home)) scroll = 0;
          else if (matchesKey(data, Key.end)) scroll = Number.MAX_SAFE_INTEGER;
        } else {
          const visible = rows(), current = visible[cursor];
          notice = undefined;
          if (kb.matches(data, "tui.select.up")) cursor = Math.max(0, cursor - 1);
          else if (kb.matches(data, "tui.select.down")) cursor = Math.min(visible.length - 1, cursor + 1);
          else if (matchesKey(data, Key.pageUp)) cursor = Math.max(0, cursor - page);
          else if (matchesKey(data, Key.pageDown)) cursor = Math.min(visible.length - 1, cursor + page);
          else if (matchesKey(data, Key.home)) cursor = 0;
          else if (matchesKey(data, Key.end)) cursor = visible.length - 1;
          else if (current && matchesKey(data, Key.right)) expanded.add(current.turn.id);
          else if (current && matchesKey(data, Key.left)) {
            expanded.delete(current.turn.id);
            cursor = rows().findIndex((row) => row.turn.id === current.turn.id);
          } else if (current && matchesKey(data, Key.space) && !current.turn.unavailable) {
            const mode = modeOf(current.turn);
            const next = mode === "pruned" ? "prose" : mode === "prose" && !current.turn.deferred ? "prose-only" : "pruned";
            setMode(current.turn, next);
            cursor = visible.findIndex((row) => row.turn.id === current.turn.id);
          } else if (current && matchesKey(data, "f") && !current.turn.unavailable) {
            const cycle: TurnMode[] = current.turn.deferred ? ["pruned", "prose"] : [
              "pruned", "user-only", "prose-only", "prose", ...(current.turn.proseTruncated ? ["full-prose" as const] : []), "tools", "full",
            ];
            const next = cycle[(cycle.indexOf(modeOf(current.turn)) + 1) % cycle.length];
            try {
              if (next === "tools" || next === "full") current.turn.fidelityInfo?.(next);
              setMode(current.turn, next);
              cursor = visible.findIndex((row) => row.turn.id === current.turn.id);
            } catch (error) { notice = error instanceof Error ? error.message : String(error); }
          } else if (kb.matches(data, "tui.select.confirm")) {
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
          }
        }
        tui.requestRender();
      },
      invalidate() { wrappedReview = undefined; },
      dispose() { disposed = true; generation++; signal.removeEventListener("abort", abort); },
    };
  });
}
