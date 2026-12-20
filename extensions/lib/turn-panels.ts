import { Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { singleLine } from "./turn-browser.js";
import type { FilterTurn } from "./turn-filter.js";

const shortcuts = [
  ["Draft edits",
    "u / Ctrl-R     Undo / redo one operation, including a whole group or range. Ctrl-Z / Ctrl-Y also work.",
    "•              Edited since opening the picker. A dot on a group means it contains edits.",
    ", / .          Previous / next edited turn in this view. Wraps at either end.",
    "x / Space / f  Prune / cycle pruning / cycle fidelity in the picker or turn reader.",
    "v              Mark or unmark a range. Locked turns and pending flags are skipped by bulk edits."],
  ["Picker",
    "← / → / z      Fold / expand or read / toggle all groups. A group heading targets the whole group.",
    "e              Read a turn, group or marked range. Each reader has its own mark.",
    "c              Find the focused turn or the group's first visible turn in the checkpoint. Marked ranges start at the top.",
    "t              List the largest editable turns by estimated tokens. Enter reveals one in the picker.",
    "Enter / Esc    Review the draft / unmark or exit. Only confirming review saves changes."],
  ["Turn reader",
    "i / c / d      Input (user prompts only) / Conversation / Detailed. → toggles a fold.",
    "x / Space / f  Edit the focused whole turn, not an individual message or tool."],
  ["Checkpoint preview",
    "e              Inspect the turn behind a line, including a pruning marker. Return here with Enter or ←.",
    "x / Space      Prune / restore the focused turn. Generated lines are not editable.",
    "v              Measure whole lines, including newlines. Unmark before editing."],
  ["Both readers",
    "[ / ] or K / J Previous / next turn.  r  Review all changes.",
    "Enter or ←     Go back, keeping edits in the draft.",
    "Esc            Unmark first, then discard changes since entering this reader."],
  ["Search and navigation",
    "/              Search turns in the picker or visible draft text in the checkpoint. ↑/↓ choose a match, Enter jumps, Esc cancels.",
    "n / N          Next / previous match after a search.",
    "h j k l        Left, down, up, right.  g / G  Home / End.",
    "Ctrl-U / Ctrl-D    Half page up / down. Ctrl-B / Ctrl-F or PgUp / PgDn for a full page.",
    "?              Show or hide these shortcuts outside text input."],
];

/** Read-only layers. Neither changes the underlying cursor until a ranked turn
 * is confirmed. Help can also cover the ranking or an in-progress review. */
export class TurnPanels {
  private helpTop?: number;
  private ranking?: { index: number; tokens: number }[];
  private cursor = 0;
  get visible() { return this.helpTop !== undefined || !!this.ranking; }
  get helping() { return this.helpTop !== undefined; }

  showLargest(turns: FilterTurn[], cost: (turn: FilterTurn) => number | undefined) {
    this.cursor = 0;
    this.ranking = turns.flatMap((turn, index) => {
      const tokens = cost(turn);
      return tokens ? [{ index, tokens }] : [];
    }).sort((a, b) => b.tokens - a.tokens || a.index - b.index);
  }

  input(data: string, nav: string | number | undefined, cancel: boolean, confirm: boolean, reveal: (index: number) => void) {
    const move = (at: number) => nav === Key.home ? 0 : nav === Key.end ? Number.MAX_SAFE_INTEGER
      : Math.max(0, at + (typeof nav === "number" ? nav : 0));
    if (matchesKey(data, Key.question) || matchesKey(data, Key.shift("/"))) {
      this.helpTop = this.helping ? undefined : 0;
    } else if (this.helpTop !== undefined) {
      this.helpTop = cancel || confirm ? undefined : move(this.helpTop);
    } else if (this.ranking) {
      if (cancel || confirm) {
        const hit = this.ranking[this.cursor];
        if (confirm && hit) reveal(hit.index);
        this.ranking = undefined;
      } else this.cursor = Math.min(Math.max(0, this.ranking.length - 1), move(this.cursor));
    } else return false;
    return true;
  }

  page(width: number, height: number, theme: Theme, turns: FilterTurn[], changed: (turn: FilterTurn) => boolean) {
    if (this.helpTop !== undefined) {
      const lines = shortcuts.flatMap(([heading, ...items]) => [theme.fg("accent", theme.bold(heading)),
        ...items.flatMap((text) => wrapTextWithAnsi(text, width)), ""]);
      this.helpTop = Math.min(this.helpTop, Math.max(0, lines.length - height));
      const rows = lines.slice(this.helpTop, this.helpTop + height).map((text) => ({ text, focused: false }));
      return { title: "Keyboard shortcuts", rows, footer: `${this.helpTop + 1}–${this.helpTop + rows.length} / ${lines.length}` };
    }
    const ranking = this.ranking!;
    const start = Math.max(0, Math.min(this.cursor - Math.floor(height / 2), ranking.length - height));
    const rows = ranking.slice(start, start + height).map(({ index, tokens }, i) => {
      const turn = turns[index], focused = start + i === this.cursor;
      const label = singleLine(turn.label).replace(/^\[User\]:\s*/, "");
      const prefix = `${focused ? "›" : " "}${changed(turn) ? "•" : " "}${String(index + 1).padStart(String(turns.length).length)}  `;
      return { focused, text: theme.fg("accent", prefix) + theme.fg("muted", `~${tokens.toLocaleString()}  `) + label };
    });
    if (!ranking.length) rows.push({ text: "No kept, editable turns with a token estimate.", focused: false });
    return { title: "Largest turns · pre-cap tokens", rows, footer: "Kept, editable turns only · estimates, not savings" };
  }
}
