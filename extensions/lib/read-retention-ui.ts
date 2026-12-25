import { Input, Key, matchesKey, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { estimatedTextTokens } from "./config.js";
import { episodeCoverage, readMode, selectedEpisode } from "./read-retention.js";
import type { ReadFile, ReadMode, ReadRetention } from "./read-retention.js";
import { displayText, foldCase, literalMatches } from "./turn-browser.js";
import type { TurnTextModes } from "./turn-context.js";
import { CheckpointReader } from "./turn-reader.js";

/** Local draft only. Enter reviews; a second Enter saves. Escape from the
 * preview returns to selection, Escape from selection discards the draft. */
export async function pickRetainedReads(ctx: ExtensionContext, files: ReadFile[], initial: ReadRetention,
  filtered: Set<string>, signal: AbortSignal, textModes: TurnTextModes = {}): Promise<ReadRetention | undefined> {
  return ctx.ui.custom<ReadRetention | undefined>((tui, theme, kb, done) => {
    const state: ReadRetention = { defaults: { ...initial.defaults }, overrides: { ...initial.overrides } };
    let cursor = 0, top = 0, latestOrder = false, ordered = files;
    let preview: { review: boolean; doc: CheckpointReader } | undefined;
    let focused = true, finished = false, search: Input | undefined;
    const findPaths = (query: string) => {
      const needle = foldCase(query), matches = new Map<number, number[]>();
      if (query) ordered.forEach((file, i) => {
        const offsets = literalMatches(foldCase(displayText(file.path)), needle);
        if (offsets.length) matches.set(i, offsets);
      });
      return { query, matches, hits: [...matches.keys()] };
    };
    let confirmed = findPaths(""), pending = confirmed, match = 0;
    const highlight = (part: string, active: boolean) => active
      ? theme.bg("searchMatchBg", theme.fg("searchMatchText", theme.bold(part))) : theme.fg("accent", part);
    const pageSize = () => Math.max(1, tui.terminal.rows - 7);
    const episodeOf = (file: ReadFile) => selectedEpisode(file, readMode(state, file.path) === "off" ? "first" : readMode(state, file.path))!;
    const turnNote = (owner: string | null) => owner && textModes[owner] ? "hidden by text-only mode" : filtered.has(owner ?? "") ? "filtered turn" : "";
    const chars = (file: ReadFile) => episodeOf(file).reads.reduce((n, r) => n + r.text.join("\n").length, 0);
    const heading = (file: ReadFile, path = file.path) => {
      const note = turnNote(episodeOf(file).reads[0].owner); // All pages in an episode share one turn.
      return `${readMode(state, file.path).toUpperCase().padEnd(6)} ${path} · ${episodeCoverage(episodeOf(file))}` +
        ` · ${chars(file).toLocaleString()} chars${note ? ` [${note}]` : ""}`;
    };
    const contents = (file: ReadFile) => [heading(file), ...episodeOf(file).reads.flatMap((r) => [
      `Entry ${r.entryId} · offset ${r.offset}${r.limit === undefined ? "" : ` · limit ${r.limit}`}${turnNote(r.owner) ? ` · ${turnNote(r.owner)}` : ""}`,
      ...r.text, "",
    ])];
    const selected = () => files.filter((f) => readMode(state, f.path) !== "off");
    const open = (file?: ReadFile) => {
      const lines = file ? contents(file) : selected().flatMap(contents);
      if (!file) {
        if (!lines.length) lines.push("No additional read outputs selected.");
        lines.unshift("Selected outputs (OFF adds no retained copy; normal tail/native content is unchanged):", "");
      }
      // Unowned rows reuse the checkpoint's lazy wrapping and literal search, without turn actions.
      preview = { review: !file, doc: new CheckpointReader([], lines.map((text) => ({ text }))) };
    };
    const searchInput = (data: string, input: Input) => {
      const doc = preview?.doc;
      if (kb.matches(data, "tui.select.cancel")) {
        doc?.endFind(true);
        search = undefined;
      } else if (kb.matches(data, "tui.select.confirm")) {
        if (doc ? !doc.matchCount : !pending.hits.length) return;
        if (doc) doc.endFind(false);
        else { confirmed = pending; cursor = confirmed.hits[match]; }
        search = undefined;
      } else if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down")) {
        const direction = kb.matches(data, "tui.select.up") ? -1 : 1;
        if (doc) doc.nextMatch(direction);
        else if (pending.hits.length) match = (match + direction + pending.hits.length) % pending.hits.length;
      } else {
        const before = input.getValue();
        input.handleInput(data);
        const value = displayText(input.getValue());
        if (value !== input.getValue()) input.setValue(value);
        if (before === value) return;
        if (doc) return doc.find(value);
        pending = findPaths(value.trim());
        match = Math.max(0, pending.hits.findIndex((i) => i >= cursor));
      }
    };
    const finish = (value: ReadRetention | undefined) => {
      if (finished) return;
      finished = true; signal.removeEventListener("abort", abort); done(value);
    };
    const abort = () => finish(undefined);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) queueMicrotask(abort);
    return {
      capturesViewportInput: true,
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; if (search) search.focused = value; },
      render(width: number): string[] {
        const rows = Math.max(1, tui.terminal.rows), height = pageSize(), doc = preview?.doc;
        const line = (text: string) => {
          const clipped = truncateToWidth(text, width);
          return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
        };
        const kept = selected(), total = kept.reduce((n, f) => n + chars(f), 0);
        const header = [theme.fg("accent", theme.bold(`Read retention · ${preview?.review ? "Review" : preview ? "Output preview" : "Select"}`)),
          theme.fg("muted", `${kept.length} file${kept.length === 1 ? "" : "s"} · ${total.toLocaleString()} output chars (~${estimatedTextTokens(total).toLocaleString()} tokens); tail/native duplicates omitted`),
          theme.fg("muted", preview ? "Historical outputs; text-only turn modes hide retained copies." : `Order: ${latestOrder ? "latest" : "first"} read ascending · OFF / FIRST / LATEST`), ""];
        const body: string[] = [];
        const paths = search ? pending : confirmed;
        if (doc) {
          for (const row of doc.page(Math.max(1, width), height)) {
            let text = "", from = 0;
            for (const hit of row.matches) {
              const part = row.text.slice(hit.from, hit.to);
              text += row.text.slice(from, hit.from) + highlight(part, hit.active);
              from = hit.to;
            }
            text = line(text + row.text.slice(from));
            body.push(row.focused && !row.matches.some((hit) => hit.active) ? theme.bg("selectedBg", text) : text);
          }
        } else {
          // Preview a jump in the complete list. Esc leaves cursor, viewport and prior search intact.
          const index = search ? pending.hits[match] ?? cursor : cursor;
          const start = Math.max(0, index - height + 1, Math.min(top, index, ordered.length - height));
          const prefixRoom = Math.max(0, width - "› LATEST ".length - "...".length - visibleWidth(paths.query));
          if (!search) top = start;
          for (let i = start; i < Math.min(start + height, ordered.length); i++) {
            const file = ordered[i], active = i === index;
            let path = displayText(file.path);
            const offsets = paths.matches.get(i);
            if (offsets) {
              // Keep the match visible even if the absolute path would truncate before it.
              const prefix = path.slice(0, offsets[0]), skip = visibleWidth(prefix) - prefixRoom;
              let marked = skip <= 0 ? prefix : prefixRoom ? "…" + sliceByColumn(prefix, skip + 1, prefixRoom - 1) : "";
              let from = offsets[0];
              for (const at of offsets) {
                const end = at + paths.query.length;
                marked += path.slice(from, at) + highlight(path.slice(at, end), active);
                from = end;
              }
              path = marked + path.slice(from);
            }
            const text = line(`${active ? "›" : " "} ${heading(file, path)}`);
            body.push(active && !offsets ? theme.bg("selectedBg", text) : text);
          }
          if (!ordered.length) body.push(line("No successful text read outputs in this branch."));
        }
        const count = doc?.matchCount ?? paths.hits.length;
        const current = doc?.matchNumber ?? (search ? match + 1 : paths.hits.indexOf(cursor) + 1);
        const status = !count ? "No matches" : current ? `Match ${current}/${count}` : count === 1 ? "1 match" : `${count} matches`;
        const repeat = (doc ? doc.query : confirmed.query) ? " · n/N: next/prev" : "";
        const controls = search ? [
          theme.fg("muted", search.getValue().trim() ? status : doc ? "Find in output" : "Find file path"),
          theme.fg("accent", "↑/↓: match · Enter: jump · Esc: back"), search.render(width)[0],
        ] : [
          theme.fg("muted", `/ Find${repeat}` + (doc ? ` · Line ${doc.lineNumber}/${doc.lineCount}` : "") + (repeat ? ` · ${status}` : "")),
          theme.fg("accent", preview ? "↑/↓ PgUp/PgDn Home/End: scroll" : "↑/↓: move · Space/f: mode · o: order · p/→: full preview · d: declared default"),
          theme.fg("accent", preview?.review ? "Enter: confirm & save · Esc: back" : preview ? "←/Esc: back" : "Enter: review & save · Esc: cancel"),
        ];
        // Keep controls pinned even for one short file. In tiny splits prefer the body and search input.
        const footer = controls.slice(Math.max(0, controls.length + height - rows));
        return [...header.slice(0, rows - height - footer.length).map(line), ...body,
          ...Array(height - body.length).fill(line("")), ...footer.map(line)];
      },
      handleInput(data: string) {
        const file = ordered[cursor], page = pageSize();
        if (search) searchInput(data, search);
        else if (kb.matches(data, "tui.select.cancel") || (preview && matchesKey(data, Key.left))) {
          if (preview) preview = undefined; else { finish(undefined); return; }
        } else if (matchesKey(data, Key.slash)) {
          search = new Input({ prompt: "/ " }); search.focused = focused;
          preview?.doc.beginFind();
          pending = findPaths(""); match = 0;
        } else if (matchesKey(data, "n") || matchesKey(data, Key.shift("n"))) {
          const direction = matchesKey(data, "n") ? 1 : -1;
          if (preview) preview.doc.nextMatch(direction);
          else if (confirmed.hits.length) {
            const { hits } = confirmed;
            cursor = direction === 1 ? hits.find((i) => i > cursor) ?? hits[0]
              : hits.findLast((i) => i < cursor) ?? hits[hits.length - 1];
          }
        } else if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down") || matchesKey(data, "j") || matchesKey(data, "k")) {
          const direction = kb.matches(data, "tui.select.up") || matchesKey(data, "k") ? -1 : 1;
          if (preview) preview.doc.move(direction);
          else cursor = Math.max(0, Math.min(ordered.length - 1, cursor + direction));
        } else if (preview) {
          const { doc, review } = preview;
          if (review && kb.matches(data, "tui.select.confirm")) { finish(state); return; }
          if (matchesKey(data, Key.pageUp)) doc.move(-page);
          else if (matchesKey(data, Key.pageDown)) doc.move(page);
          else if (matchesKey(data, Key.home)) doc.home();
          else if (matchesKey(data, Key.end)) doc.end();
        } else if (matchesKey(data, Key.pageUp)) cursor = Math.max(0, cursor - page);
        else if (matchesKey(data, Key.pageDown)) cursor = Math.max(0, Math.min(ordered.length - 1, cursor + page));
        else if (matchesKey(data, Key.home)) cursor = 0;
        else if (matchesKey(data, Key.end)) cursor = Math.max(0, ordered.length - 1);
        else if (matchesKey(data, "o")) {
          latestOrder = !latestOrder;
          ordered = latestOrder ? [...files].sort((a, b) => a.episodes.at(-1)!.reads.at(-1)!.order - b.episodes.at(-1)!.reads.at(-1)!.order) : files;
          confirmed = findPaths(confirmed.query);
          cursor = file ? ordered.indexOf(file) : 0; top = 0;
        } else if (file && (matchesKey(data, Key.space) || matchesKey(data, "f"))) {
          const modes: ReadMode[] = ["off", "first", "latest"];
          state.overrides[file.path] = modes[(modes.indexOf(readMode(state, file.path)) + 1) % modes.length];
        } else if (file && matchesKey(data, "d")) delete state.overrides[file.path];
        else if (file && (matchesKey(data, "p") || matchesKey(data, Key.right))) open(file);
        else if (kb.matches(data, "tui.select.confirm")) open();
        tui.requestRender();
      },
      invalidate() { search?.invalidate(); },
      dispose() { finished = true; signal.removeEventListener("abort", abort); },
    };
  }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" } });
}
