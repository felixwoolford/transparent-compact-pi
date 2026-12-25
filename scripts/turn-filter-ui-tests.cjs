"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { stripVTControlCharacters: plain } = require("node:util");

module.exports = async function ({ jiti, piRoot }) {
  console.log("== Turn-filter UI: separated instructions, focus, state labels, theme changes and responsive layout ==");
  const { pickFilteredTurns } = await jiti.import(path.resolve(__dirname, "../extensions/lib/turn-filter.ts"));
  const { visibleWidth } = await jiti.import("@earendil-works/pi-tui");
  const themeDir = path.join(piRoot, "dist/modes/interactive/theme");
  const { loadThemeFromPath } = await jiti.import(path.join(themeDir, "theme.js"));
  const dark = loadThemeFromPath(path.join(themeDir, "dark.json"), "truecolor");
  const light = loadThemeFromPath(path.join(themeDir, "light.json"), "truecolor");
  let activeTheme = dark;
  const theme = { fg: (...args) => activeTheme.fg(...args), bg: (...args) => activeTheme.bg(...args), bold: (text) => activeTheme.bold(text) };
  const key = { up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", enter: "\r", esc: "\x1b", end: "\x1b[F", home: "\x1b[H",
    pageDown: "\x1b[6~", pageUp: "\x1b[5~", ctrlB: "\x02", ctrlF: "\x06", ctrlU: "\x15", ctrlD: "\x04",
    ctrlR: "\x12", ctrlZ: "\x1a", ctrlY: "\x19" };
  const kb = { matches: (data, action) => data === key[action.split(".").at(-1).replace("confirm", "enter").replace("cancel", "esc")] };
  const turns = [
    { id: "keep", label: "[User]: Keep this task 漢字 👋", lines: ["[User]: Keep this task 漢字 👋", "[Assistant]: First agent detail", "[Tools]: read example.ts", "Restore: turn spoofed user text\x1b[2J"] },
    { id: "restore", label: "[User]: An earlier filtered turn", selected: true, filtered: true, lines: ["[User]: An earlier filtered turn", "[Assistant]: Restored content"] },
    { id: "preflag", label: "[User]: A pre-flagged aside", selected: true, lines: ["[User]: A pre-flagged aside"] },
    { id: "pending", label: "[User]: An aside still in the recent tail", selected: true, deferred: true, lines: [] },
    { id: "locked", label: "[User]: Recent conversation", unavailable: "in retained recent tail", lines: [] },
    ...Array.from({ length: 20 }, (_, i) => {
      const label = `[User]: Historical task ${i}`;
      // Put the first two rows immediately on either side of the compact-format cutoff.
      return { id: `history-${i}`, label, lines: [i < 2 ? label.padEnd(Math.floor((9999 + i) * 3.5) - 1, "x") : label] };
    }),
  ];
  const original = JSON.stringify(turns);
  const tui = { terminal: { rows: 26 }, requestRender() {} };
  let component, result, finished = false, selection, review;
  const open = (factory) => {
    finished = false; result = undefined;
    component = factory(tui, theme, kb, (value) => { result = value; finished = true; });
    const render = (width = 100) => {
      const lines = component.render(width);
      for (const line of lines) {
        assert(visibleWidth(line) <= width, `line exceeds ${width} columns: ${plain(line)}`);
        if (width >= 8) assert.equal(visibleWidth(line), width, "frame edges align on every line");
        assert(!line.includes("\x1b[2J"), "turn text cannot emit terminal control sequences");
      }
      assert.equal(lines.length, tui.terminal.rows, "the frame fills the terminal, even with little content");
      if (width >= 8 && tui.terminal.rows >= 3) {
        assert(plain(lines[0]).startsWith("╭") && plain(lines.at(-1)).startsWith("╰"), "borders stay at the viewport edges");
      }
      return lines;
    };
    const press = (name) => { component.handleInput(key[name] ?? name); return render(); };
    return { render, press };
  };
  const ctx = { ui: { custom: async (factory, options) => {
    assert(options?.overlay && options.overlayOptions.width === "100%", "cover the chat and host footer, not just the editor");
    const { render, press } = open(factory);
    render(); await new Promise((resolve) => setImmediate(resolve));
    selection = render();
    const selectedText = selection.map(plain).join("\n");
    assert(selectedText.includes("1/2 Select"));
    assert(selectedText.includes("[X] Pruned") && selectedText.includes("[ ] Prose + sig") && selectedText.includes("[○] Tools") && selectedText.includes("[■] Full") && selectedText.includes("[-] Locked"));
    const rowsStart = selection.findIndex((line) => plain(line).includes("User turns"));
    const instructionsStart = selection.findIndex((line) => plain(line).includes("Controls"));
    assert(rowsStart > 1 && instructionsStart > rowsStart + 1);
    assert(selectedText.includes("PRUNED") && selectedText.includes("PENDING") && selectedText.includes("LOCKED"));
    assert(selectedText.includes("Enter Review changes") && selectedText.includes("Space Cycle"));
    const focus = selection.filter((line) => line.includes(dark.getBgAnsi("selectedBg")));
    assert.equal(focus.length, 1, "one clearly highlighted focused row");
    assert(plain(focus[0]).includes("Keep this task"));
    const pruned = selection.find((line) => plain(line).includes("An earlier filtered turn"));
    assert(pruned.split(dark.getFgAnsi("dim")).some((part) => part.trimStart().startsWith("~")),
      "a pruned turn dims its PROSE estimate");
    const exact = selectedText.split("\n").find((line) => line.includes("Historical task 0"));
    const compact = selectedText.split("\n").find((line) => line.includes("Historical task 1"));
    assert(exact.includes("~9999  Historical task 0") && compact.includes("~10k  Historical task 1"),
      "the count switches to k at 10,000 tokens and leaves two spaces before the prompt");
    assert.equal(exact.indexOf("Historical task 0"), compact.indexOf("Historical task 1"),
      "abbreviating tokens does not move the turn label");
    assert(!selection.slice(rowsStart + 1, instructionsStart).some((line) => plain(line).includes("Review changes")), "instructions live outside the selectable list");
    const visibleRows = instructionsStart - rowsStart - 1;
    const paged = press("pageDown");
    assert(plain(paged.find((line) => line.includes(dark.getBgAnsi("selectedBg")))).includes(turns[visibleRows].label.slice(8)),
      "PageDown moves by the full list height, excluding the fixed header and controls");
    const start = press("home");
    const half = press("ctrlD").find((line) => line.includes(dark.getBgAnsi("selectedBg")));
    assert(plain(half).includes(turns[Math.floor(visibleRows / 2)].label.slice(8)), "Ctrl-D moves half the visible content height");
    assert.deepEqual(press("ctrlU"), start);
    assert.deepEqual(press("ctrlF"), paged);
    assert.deepEqual(press("ctrlB"), start);

    for (const rows of [10, 18, 32]) for (const width of [1, 8, 24, 42, 80, 120]) {
      tui.terminal.rows = rows;
      render(width);
    }
    tui.terminal.rows = 26;
    const narrowControls = render(42).map(plain).join("\n");
    assert(narrowControls.includes("Space Cycle") && narrowControls.includes("f Mode") && narrowControls.includes("←/→ Fold") && narrowControls.includes("Esc Cancel"), "core controls fit a narrow split terminal");
    const beforeTheme = render();
    activeTheme = light;
    component.invalidate();
    const afterTheme = render();
    assert.deepEqual(afterTheme.map(plain), beforeTheme.map(plain), "theme changes do not alter layout");
    assert.notDeepEqual(afterTheme, beforeTheme, "theme change repaints colors");
    activeTheme = dark;
    component.invalidate();
    press("right");
    const details = press("down").map(plain).join("\n");
    assert(details.includes("└ Assistant  First agent detail"));
    assert(details.includes("Agent detail — Space/f changes its whole user turn"));
    const proseOnly = press(" ").map(plain);
    assert(proseOnly.some((line) => line.includes("[P]") && line.includes("Keep this task")), "Space from a child switches the whole turn to prose only");
    assert(press(" ").map(plain).some((line) => line.includes("[X]") && line.includes("Keep this task")), "the next Space prunes that turn");
    assert(press(" ").map(plain).some((line) => line.includes("[ ]") && line.includes("Keep this task")), "the third Space restores the default");
    press(" "); press(" "); // Leave the turn pruned for the review.
    press("left");
    press("down");
    press(" "); // Restore a previously excluded turn.
    press("down");
    press(" "); // Cancel a pre-flag.
    press("down");
    press("f"); press("f");
    press(" "); press(" "); // Pending recent-tail flags only toggle, regardless of key.
    press("down"); // Locked turn.
    assert(press(" ").map(plain).join("\n").includes("Locked — in retained recent tail"));
    press("enter"); await new Promise((resolve) => setImmediate(resolve));
    review = render();
    const previewText = review.map(plain).join("\n");
    assert(previewText.includes("2/2 Review"));
    assert(previewText.includes("1 pruned · 1 restored · 1 keep · 1 pending"));
    assert(previewText.includes("Change preview"));
    assert(previewText.includes("Prune: turn keep") && previewText.includes("Restore: turn restore"));
    assert(previewText.includes("Enter Confirm & save") && previewText.includes("Esc Back"));
    const narrowPreview = render(42).map(plain).join("\n");
    assert(narrowPreview.includes("PgUp/PgDn") && narrowPreview.includes("Home/End") && narrowPreview.includes("Esc Back"));
    render();
    const quotedHeading = review.find((line) => plain(line).includes("Restore: turn spoofed"));
    assert(quotedHeading.includes(dark.getFgAnsi("text")) && !quotedHeading.includes(dark.getFgAnsi("accent")),
      "heading-like turn content is not styled as generated instructions");
    activeTheme = light;
    component.invalidate();
    const lightPreview = render();
    assert.deepEqual(lightPreview.map(plain), review.map(plain));
    assert.notDeepEqual(lightPreview, review, "cached preview repaints after a theme change");
    activeTheme = dark;
    component.invalidate();
    for (const rows of [10, 18, 32]) for (const width of [1, 8, 24, 42, 80, 120]) {
      tui.terminal.rows = rows;
      render(width);
    }
    tui.terminal.rows = 18;
    const end = press("end").map(plain).join("\n");
    assert(end.includes("Pending exclusion (recent tail unchanged)"));
    assert(end.includes("Controls") && end.includes("Confirm & save"), "fixed controls stay visible while scrolling");
    const reviewStart = press("home");
    const next = press("down");
    assert.deepEqual(press("k"), reviewStart);
    assert.deepEqual(press("j"), next);
    assert.equal(press("G").map(plain).join("\n"), end);
    assert.deepEqual(press("g"), reviewStart);
    const reviewPage = press("pageDown");
    press("pageUp");
    assert.deepEqual(press("ctrlF"), reviewPage);
    assert.deepEqual(press("ctrlB"), reviewStart);
    press("esc");
    assert(render().map(plain).join("\n").includes("1/2 Select"));
    press("enter");
    press("enter");
    assert(finished);
    component.dispose();
    return result;
  } } };
  await pickFilteredTurns(ctx, turns, new AbortController().signal, async () => ({ tokens: 42600, contextWindow: 200000,
    delta: -8300, reserve: 8192, headroom: 149208, tailTokens: 19730 }));
  assert.deepEqual(result, { pruned: ["keep", "pending"], fidelity: {} }, "visual changes preserve whole-turn selection semantics");
  assert.equal(JSON.stringify(turns), original, "rendering never mutates input turns");
  console.log("== Turn browser: compaction events, folded search, ranges, batch validation and draft isolation ==");
  const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
  const session = SessionManager.inMemory(process.cwd());
  const items = [];
  const add = (prompt, extra = {}) => {
    const id = session.appendMessage({ role: "user", content: prompt, timestamp: 0 });
    const label = `[User]: ${prompt}`;
    items.push({ id, label, lines: [label], ...extra });
    return id;
  };
  const first = add("Keep context");
  items[0].lines.push("[Assistant]: Look for shared evidence", "[Tools]: read @1");
  const second = add("Start investigation");
  session.appendCompaction("one", second, 100, { span: { reason: "manual" } }, true);
  session.appendMessage({ role: "assistant", content: [{ type: "text", text: "continued" }], timestamp: 1 });
  const third = add("Follow lead", { filtered: true, selected: true });
  items[2].lines.push("[Assistant]: " + "Long sentence. ".repeat(20) + "Shared evidence 漢字\x1b[2J", "<retained-read>hidden-output</retained-read>");
  add("Old locked turn", { unavailable: "no checkpoint representation" });
  const pending = add("Deferred flag", { deferred: true, selected: true });
  session.appendCompaction("two", pending, 200, { span: { reason: "threshold" } }, true);
  const sixth = add("End investigation");
  add("Unrelated work");
  session.appendCompaction("three", items[6].id, 300, { span: { reason: "manual" } }, true);
  add("Uncompacted", { deferred: true, unavailable: "in retained recent tail" });
  session.appendMessage({ role: "assistant", content: [{ type: "thinking", thinking: "hidden-reasoning" },
    { type: "text", text: "tail prose" }, { type: "toolCall", name: "write", id: "t", arguments: { path: "tail.md", content: "hidden-body" } }], timestamp: 2 });
  const history = { entries: session.getBranch(), locations: [{ id: "@1", kind: "path", display: "src/folded.ts", value: "/project/src/folded.ts" }] };
  items[0].locationRefs = new Map([[2, ["@1"]]]);
  const before = JSON.stringify({ history, items });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const run = async (actions, previewCheckpoint) => {
    tui.terminal.rows = 32;
    const estimates = [];
    return pickFilteredTurns({ ui: { custom: async (factory) => {
      const { render, press } = open(factory);
      const screen = (...keys) => {
        for (const k of keys) press(k);
        return render().map(plain).join("\n");
      };
      const focus = () => plain(render().find((line) => line.includes(dark.getBgAnsi("selectedBg"))));
      await tick();
      await actions({ screen, focus, render, estimates });
      assert(finished);
      component.dispose();
      return result;
    } } }, items, new AbortController().signal, async (s) => { estimates.push(s); return { tokens: 1000, reserve: 100 }; }, false, { ...history, previewCheckpoint });
  };
  console.log("== Full-screen editor: fixed controls for short pages, empty searches and window resizing ==");
  await run(({ screen, render }) => {
    const shortcuts = () => render().map(plain).findIndex((line) => line.includes("Enter") && line.includes("Esc"));
    const picker = shortcuts();
    screen("right"); assert.equal(shortcuts(), picker);
    screen("left", "e"); const reader = shortcuts();
    screen("d", "right"); assert.equal(shortcuts(), reader);
    screen("esc", "/", "investigation"); const search = shortcuts();
    screen("missing"); assert.equal(shortcuts(), search);
    screen("esc", "enter"); const preview = shortcuts();
    assert.deepEqual([picker, reader, search, preview], [30, 30, 30, 30], "exit shortcuts stay on the same row across views");
    for (const rows of [1, 3, 6, 9, 12, 40]) { tui.terminal.rows = rows; render(42); }
    screen("esc", "esc");
  });
  await run(({ screen, render }) => {
    const layout = (width) => {
      const lines = render(width).map(plain);
      const dividers = lines.flatMap((text, i) => text.startsWith("├") ? [i] : []);
      assert.equal(dividers.length, 2);
      assert.match(lines[1], /Est(imated context:|\.) ~/);
      assert.equal(lines.filter((text) => /Est(imated context:|\.) ~/.test(text)).length, 1);
      return { dividers, header: lines.slice(1, dividers[0]) };
    };
    for (const rows of [10, 16, 32]) for (const width of [28, 42, 100]) {
      tui.terminal.rows = rows;
      const picker = layout(width);
      screen("e"); assert.deepEqual(layout(width), picker, "the token readout and viewport edges stay in place on opening a group");
      screen("d"); assert.deepEqual(layout(width), picker);
      screen("esc"); assert.deepEqual(layout(width), picker);
    }
    screen("esc");
  });
  console.log("== Checkpoint reader: no folds, safe ownership, local rollback and review ==");
  await run(({ screen, focus }) => {
    screen("c"); assert(focus().includes("second prompt"), "a capped group starts at its first surviving turn");
    const folded = screen("esc", "down");
    screen("c"); assert(focus().includes("[Turn manually filtered]"), "a pruned first turn still locates its group");
    assert.equal(screen("esc"), folded);
    const expanded = screen("right");
    screen("c"); assert(focus().includes("[Turn manually filtered]"), "open headers target the same turn");
    assert.equal(screen("esc"), expanded);
    screen("v", "c"); assert(focus().includes("Header"), "an explicit range still opens at the top");
    screen("esc", "esc", "c", "enter"); assert(focus().includes("Follow lead"));
    screen("esc");
  }, () => [{ text: "Header" }, { turnId: second, text: "second prompt" }, { text: "span break" },
    { turnId: third, text: "[Turn manually filtered]" }, { turnId: sixth, text: "later group" }]);
  await run(({ screen, focus }) => {
    const missing = screen("down", "c");
    assert(focus().includes("Header") && missing.includes("not in this preview"), "a missing group never targets a later one");
    screen("esc", "esc");
  }, () => [{ text: "Header" }, { turnId: first, text: "first prompt" }, { turnId: sixth, text: "later group" }]);
  const previews = [];
  const checkpointEdit = await run(async ({ screen, focus, render, estimates }) => {
    const picker = screen("right", "down", " ", "v", "down");
    const prior = screen("c");
    assert.equal(previews[0].textModes[first], "prose-only", "the preview starts with unsaved picker edits");
    assert.equal(screen("right", "f", "x", " "), prior, "a header is never an edit target, even over a picker range");
    assert.equal(screen("]", "j", "x", "esc"), picker, "Esc restores the earlier draft, range and folds");
    await tick(); assert.deepEqual(estimates.at(-1), previews[0]);
    screen("c", "J", "j"); assert(focus().includes("[User]: quoted"));
    const pruned = screen("x");
    assert(focus().includes("[Turn manually filtered]"), "the cursor follows the marker, not the old line number");
    await tick(); assert.deepEqual(estimates.at(-1).pruned, [third, pending, first]);
    assert.equal(screen("r", "esc"), pruned);
    screen(" "); assert.equal(previews.at(-1).textModes[first], "prose-only", "Space restores the pre-prune fidelity");
    screen("]", "x"); assert(focus().includes("[Turn manually filtered]"));
    for (const rows of [3, 12, 16, 32]) for (const width of [1, 8, 42, 100]) { tui.terminal.rows = rows; render(width); }
    const count = previews.length;
    screen("J", "x", " ", "end", "x", " ");
    assert.equal(previews.length, count, "locked pending flags and generated text cannot be edited");
    screen("K", "K", "left"); assert(focus().includes("Start investigation") && focus().includes("PRUNED"));
    screen("enter", "enter");
  }, (draft) => {
    previews.push(draft);
    const row = (turnId) => ({ turnId, text: draft.pruned.includes(turnId) ? "[Turn manually filtered]" : "identical\n[User]: quoted\x1b[2J" });
    return [{ text: "[User]: header" }, row(first), row(second), row(pending), { text: "Location table" }];
  });
  assert.deepEqual(checkpointEdit, { pruned: [third, pending, second], fidelity: {}, textModes: { [first]: "prose-only" } });
  await run(async ({ screen, estimates }) => {
    screen("c");
    await tick(); const calls = estimates.length;
    assert(screen("x").includes("Cannot render"));
    await tick(); assert.equal(estimates.length, calls);
    screen("enter", "esc"); assert(finished, "a failed render rolls back the edit");
  }, (draft) => {
    if (draft.pruned.includes(first)) throw new Error("Cannot render\x1b[2J");
    return [{ text: "Header" }, { turnId: first, text: "Prompt" }];
  });
  console.log("== Checkpoint search: visible draft, wrapped matches, turn edges and document position ==");
  await run(({ screen, render, focus }) => {
    const initial = screen("c", "g");
    assert.match(initial, /Line 1 of 9\b/);
    for (const palette of [dark, light]) {
      activeTheme = palette; component.invalidate();
      const frame = render();
      assert.equal(frame.map(plain).join("\n"), initial);
      const firstEdge = palette.fg("border", "┏"), secondEdge = palette.fg("borderAccent", "┏");
      const continuation = palette.fg("borderAccent", "┃");
      const at = (text) => frame.find((line) => plain(line).includes(text));
      const markers = frame.filter((line) => plain(line).includes("[Turn manually filtered]"));
      assert.equal(markers.length, 2);
      assert(markers[0].includes(palette.getFgAnsi("warning")) && !markers[1].includes(palette.getFgAnsi("warning")),
        "a quoted marker in a retained read is not the pruning marker");
      assert(at("first prompt").startsWith(firstEdge) && markers[0].startsWith(secondEdge) && at("last prompt").startsWith(firstEdge),
        "turn edges alternate by represented turn even when a turn was completely trimmed");
      assert(markers[1].startsWith(continuation) && at("continued").startsWith(continuation),
        "a turn keeps its edge across retained reads and span boundaries without another start notch");
      for (const text of ["Header", "span break", "locations"]) assert(plain(at(text)).startsWith("│ "));
      assert(!frame.some((line) => line.includes(palette.getBgAnsi("toolPendingBg"))));
      const narrow = render(20);
      assert.equal(narrow.filter((line) => line.startsWith(secondEdge)).length, 1, "a wrapped marker has just one turn start");
      assert(narrow.some((line) => line.startsWith(continuation) && plain(line).includes("filtered]")));
    }
    activeTheme = dark; component.invalidate();
    assert.match(screen("G"), /Line 9 of 9\b/);
    assert.match(screen("K"), /Line 8 of 9\b/);
    screen("/", "continued"); assert(focus().includes("continued"));
    assert(render().find((line) => plain(line).includes("continued")).includes(dark.getBgAnsi("searchMatchBg")));
    screen("esc", "g", "esc", "esc");
  }, () => [
    { text: "Header" }, { turnId: first, text: "first prompt" }, // The cap skipped the second turn.
    { turnId: third, text: "[Turn manually filtered]" }, { turnId: third, text: "retained read\n[Turn manually filtered]" },
    { text: "span break" }, { turnId: third, text: "continued" }, { turnId: sixth, text: "last prompt" }, { text: "locations" },
  ]);
  await run(({ screen, render }) => {
    screen("c", "g");
    for (const palette of [dark, light]) {
      activeTheme = palette; component.invalidate();
      const frame = render(42);
      const hasColor = (text, color) => frame.some((line) => plain(line).includes(text) && line.includes(palette.getFgAnsi(color)));
      assert(hasColor("real prompt", "accent") && hasColor("wrapped prompt", "accent") && hasColor("quoted tool", "accent"));
      assert(hasColor("answer", "text") && hasColor("quoted prompt", "text"), "multiline prose keeps its role despite quoted labels");
      assert(hasColor("read file", "muted") && hasColor("echo example", "muted"));
      assert(hasColor("header", "muted"), "unowned text is not a prompt");
    }
    activeTheme = dark; component.invalidate();
    screen("/", "prompt", "enter");
    assert(render().some((line) => plain(line).includes("real prompt") && line.includes(dark.getBgAnsi("searchMatchBg"))));
    screen("esc", "esc");
  }, () => [
    { text: "[User]: header" },
    { turnId: first, text: "[User]: real prompt with a long first line and wrapped prompt\n[Tools]: quoted tool" },
    { turnId: first, text: "[Assistant]: answer\n[User]: quoted prompt" },
    { turnId: first, text: "[Tools]: read file" }, { turnId: first, text: "[BashExecution]: echo example" },
  ]);
  await run(async ({ screen, render, focus, estimates }) => {
    screen("/", "investigation", "enter");
    const picker = focus();
    screen("c"); assert(focus().includes("second prompt"), "c locates the focused turn");
    const initial = screen("g");
    await tick(); const calls = estimates.length;
    assert(screen("/", "Follow lead").includes("No matches"), "the preview cannot search the pruned original or picker index");
    assert.equal(screen("esc"), initial);
    const firstHit = screen("/", "[a+]");
    assert(firstHit.includes("Match 1/4") && focus().includes("first hit"));
    const paint = () => render().find((line) => line.includes(dark.getBgAnsi("searchMatchBg")));
    const firstPaint = paint();
    assert(screen("down").includes("Match 2/4") && focus().includes("first hit"));
    assert.notEqual(paint(), firstPaint, "two occurrences on the same line are separate stops");
    assert.equal(screen("up"), firstHit);
    screen("enter", "N"); assert(focus().includes("locations"), "previous wraps to the dictionary");
    const current = screen("n", "n", "n");
    assert(current.includes("Match 3/4") && focus().includes("second hit"));
    assert(screen("/", ..."hjklgGnxr ").includes("No matches"));
    assert.equal(screen("esc"), current, "cancel restores the confirmed search and scroll position");
    await tick(); assert.equal(estimates.length, calls, "search keys cannot edit or trigger token estimates");
    const pruned = screen("x");
    assert(focus().includes("[Turn manually filtered]") && pruned.includes("Line 3 of 5"));
    assert(screen("n").includes("Match 3/3") && focus().includes("locations"), "hits follow the re-rendered draft");
    screen("[", " ");
    assert(screen("n").includes("Match 3/4") && focus().includes("second hit"));
    screen("esc"); assert.equal(focus(), picker);
    screen("n"); assert(focus().includes("End investigation"), "picker search is independent");
    screen("esc");
  }, (draft) => [
    { text: "Header" }, { turnId: first, text: "first hit [A+] and [a+]" },
    { turnId: second, text: draft.pruned.includes(second) ? "[Turn manually filtered]" : "second prompt\nsecond hit [A+]" },
    { text: "closing tag" }, { text: "locations [A+]" },
  ]);
  await run(({ screen, render }) => {
    tui.terminal.rows = 16;
    const initial = screen("c");
    screen("/", "漢字 Needle");
    const matches = (width) => render(width).filter((line) => line.includes(dark.getBgAnsi("searchMatchBg"))).map(plain);
    assert(matches(100).some((line) => line.includes("漢字 Needle")));
    assert.deepEqual(matches(14).map((line) => line.slice(2, -2).trim()), ["漢字", "Needle"], "a soft wrap does not split a search hit");
    render(1); // A highlighted wide character must not split a terminal escape when clipped.
    for (const width of [8, 14, 38, 42, 100]) {
      const frame = render(width);
      assert(frame.some((line) => line.includes(dark.getBgAnsi("selectedBg")) && line.includes(dark.getBgAnsi("searchMatchBg"))));
      if (width >= 42) assert.match(plain(frame.at(-1)), /Line 3 of 4\b/);
    }
    assert.equal(screen("esc"), initial, "incremental search across a long line can be rolled back");
    screen("esc", "esc");
  }, () => [{ text: "header" }, { turnId: first, text: "first prompt\n" + "0123456789 ".repeat(60) + "漢字 Needle" }, { text: "end" }]);
  const pasted = "x[.]+".repeat(7000);
  await run(({ screen }) => {
    const initial = screen("c");
    assert(screen("/", `\x1b[200~${pasted}Z\x1b[201~`).includes("No matches"));
    assert.equal(screen("esc"), initial);
    assert(screen("/", `\x1b[200~${pasted}\x1b[201~`).includes("Match 1/1"), "a large pasted literal matches in full");
    screen("enter", "esc", "esc");
  }, () => [{ turnId: first, text: pasted.toUpperCase() }]);
  console.log("== Checkpoint measurement: physical lines, reversible marks, no edits ==");
  const longLine = "wide 漢字 " + "measured prose ".repeat(7) + "end";
  const measured = ["Header", "a\tb\r", "", longLine + "\x1b[2J", "next turn", "[Turn manually filtered]", "Dictionary"];
  await run(async ({ screen, render, estimates }) => {
    const size = (from, to) => {
      const chars = measured.slice(from - 1, to).join("\n").length;
      return `${chars} chars · ~${Math.ceil(chars / 3.5)} tokens`;
    };
    const highlights = (width) => render(width).filter((line) => line.includes(activeTheme.getBgAnsi("searchMatchBg"))).map(plain);
    const checkpoint = screen("c", "g");
    await tick(); const calls = estimates.length;
    assert(screen("v", "G").includes(size(1, 7)), "count the exact source, including CRLF and stripped terminal controls");
    assert.equal(screen("g", "esc"), checkpoint, "Esc only clears the first-line mark");
    assert(screen("]", "v").includes(size(2, 2)), "measure one line, not the owning turn; a tab is one character");
    assert(screen("j").includes(size(2, 3)), "only the physical newline between selected lines counts");
    assert(screen("v", "v").includes(size(3, 3)), "a blank line alone is empty");
    const range = screen("]");
    assert(range.includes(size(3, 5)));
    for (const palette of [dark, light]) {
      activeTheme = palette; component.invalidate();
      for (const width of [42, 100]) {
        const lines = render(width), tinted = highlights(width);
        assert(lines.map(plain).join("\n").includes(size(3, 5)), "wrapping and theme changes cannot alter the count");
        assert(tinted.some((line) => !line.slice(2, -2).trim()), "empty lines are painted");
        assert(tinted.filter((line) => line.includes("measured")).length > 1, "all wrapped fragments are selected");
        assert(!tinted.some((line) => /Header|filtered|Dictionary/.test(line)));
        const cursor = lines.filter((line) => line.includes(palette.getBgAnsi("selectedBg")));
        assert.equal(cursor.length, 1); assert(plain(cursor[0]).includes("next turn"));
      }
    }
    activeTheme = dark; component.invalidate();
    assert.equal(screen("x", "r", "esc"), range, "measuring cannot prune the focused turn; review preserves the mark");
    assert(screen("j", " ").includes(size(3, 6)), "Space cannot restore a marker while measuring");
    assert(screen("v", "v", "[").includes(size(5, 6)), "a backward selection includes both endpoints");
    assert(screen("/", "Header").includes(size(1, 6)), "search extends a measure to a distant line");
    assert(screen("esc").includes(size(5, 6)), "cancel search restores the prior measurement");
    await tick(); assert.equal(estimates.length, calls, "measuring never recalculates the whole-context estimate");
    screen("esc"); assert.equal(highlights(100).length, 0);
    const edited = screen("x");
    assert(edited.includes("Turn 2 · PRUNED"));
    assert.equal(screen("v", "esc"), edited, "clearing the measure leaves earlier draft edits intact");
    screen("esc", "esc");
  }, (draft) => [
    { text: measured[0] }, { turnId: first, text: measured.slice(1, 4).join("\n") },
    { turnId: second, text: draft.pruned.includes(second) ? measured[5] : measured[4] },
    { turnId: third, text: draft.pruned.includes(third) ? measured[5] : "restored" }, { text: measured[6] },
  ]);
  console.log("== Draft history: bulk undo, redo branches, markers and navigation across views ==");
  await run(async ({ screen, render, focus, estimates }) => {
    const marked = () => render().map(plain).filter((line) => line.startsWith("│•"));
    const start = screen();
    assert.equal(marked().length, 0, "existing pruning and preflags aren't user edits");
    const pruned = screen("x");
    assert.equal(marked().length, 1, "a folded group signals edits");
    assert.equal(screen("u"), start, "a whole group takes one undo");
    assert.equal(screen("ctrlR"), pruned);
    screen("."); assert(focus().includes("Keep context"));
    assert.equal(marked().length, 3, "the group and both revealed edits are marked");
    screen("."); assert(focus().includes("Start investigation"));
    screen("."); assert(focus().includes("Keep context"), "change navigation wraps");
    screen(","); assert(focus().includes("Start investigation"));
    screen("e", "i", "u");
    assert(screen().includes("[i Input]") && !focus().includes("PRUNED"), "u undoes a picker edit instead of changing the reading view");
    screen("esc"); assert(focus().includes("PRUNED"), "Esc rolls back an undo made in the reader");
    screen("ctrlZ"); assert.equal(marked().length, 0);
    screen("e", "f", "esc", "ctrlY"); assert(focus().includes("PRUNED"), "cancelled edits preserve the redo branch");
    screen("u", " ", "ctrlR"); assert(focus().includes("PROSE ONLY"), "a fresh edit invalidates redo");
    screen("v", "up", "x", "u");
    await tick(); assert.deepEqual(estimates.at(-1), { pruned: [third, pending], fidelity: {}, textModes: { [second]: "prose-only" } },
      "undo restores mixed modes, not a single mode for the whole range");
    screen("esc", "u", "esc"); assert(finished, "undoing every operation leaves a clean picker");
  });
  const draftRows = (draft) => [
    { text: "Header" }, ...[first, second, third].map((turnId, index) => ({ turnId,
      text: draft.pruned.includes(turnId) ? "[Turn manually filtered]" : `[User]: Draft ${index + 1}\nextra ${index + 1}` })),
    { text: "Dictionary" },
  ];
  await run(({ screen, focus }) => {
    const picker = screen("z", "down", " ");
    const here = screen("c", "j"); assert(focus().includes("extra 2"));
    assert(screen("e").includes("Start investigation"));
    assert.equal(screen("left"), here, "nested inspection preserves the exact checkpoint line");
    assert.equal(screen("e", "x", "u", "enter"), here, "undo before returning does not reset checkpoint position");
    screen("e", "x", "enter");
    assert(screen(" ").includes("Turn 2 · PROSE ONLY"), "Space restores the mode before a nested prune");
    const pruned = screen("x");
    assert(screen("e").includes("Start investigation"), "e can inspect the original turn behind a pruning marker");
    assert.equal(screen(" ", "esc"), pruned, "nested Esc discards only nested edits");
    screen("e", " ", "enter"); assert(focus().includes("Draft 2"));
    screen("u"); assert(focus().includes("[Turn manually filtered]"));
    screen("ctrlR"); assert(focus().includes("Draft 2"));
    assert.equal(screen("esc"), picker, "outer Esc also discards kept child edits, retaining earlier picker edits");
    screen("u", "ctrlR"); assert(focus().includes("PROSE ONLY"));
    screen("u", "esc");
  }, draftRows);
  await run(({ screen, focus }) => {
    screen("x", "c"); assert(screen().includes("Turn 1 · PRUNED"));
    screen("."); assert(screen().includes("Turn 2 · PRUNED"));
    screen(","); assert(screen().includes("Turn 1 · PRUNED"));
    screen("u"); assert(focus().includes("Draft 1"));
    screen("ctrlR", "left", "u", "esc");
  }, draftRows);
  await run(({ screen, focus }) => {
    screen("z", "end", "c");
    assert(focus().includes("Header") && screen().includes("not in this preview"), "no false match for an unrepresented turn");
    screen("esc", "esc");
  }, draftRows);
  console.log("== Largest turns and help: modal navigation, return paths, no edits or estimates ==");
  await run(async ({ screen, render, focus, estimates }) => {
    const start = screen();
    const largest = screen("t");
    assert(focus().includes("Keep context"));
    assert(!/Follow lead|Deferred flag|Old locked turn|Uncompacted/.test(largest));
    assert.equal(screen("x", "u", " "), largest);
    const help = screen("?"); assert(help.includes("Keyboard shortcuts"));
    assert.notEqual(screen("G"), help); assert.equal(screen("g"), help);
    assert.equal(screen("?"), largest);
    assert.equal(screen("esc"), start);
    screen("t", "end", "enter"); assert(focus().includes("Unrelated work"));
    screen("x", "t"); assert(!screen().includes("Unrelated work"));
    screen("esc", "u");
    const reader = screen("e");
    assert.equal(screen("?", "x", "u", "r", "esc"), reader);
    const review = screen("r");
    assert.equal(screen("?", "enter"), review, "help cannot accidentally confirm review");
    screen("esc", "esc", "/", ..."iu?t,."); assert(screen().includes("iu?t,."), "all shortcuts are literal in search");
    screen("esc");
    for (const key of ["t", "?"]) {
      screen(key);
      for (const height of [1, 5, 12, 28]) for (const width of [1, 8, 42, 100]) { tui.terminal.rows = height; render(width); }
    }
    screen("esc", "esc", "esc");
    await tick(); assert.equal(estimates.length, 1, "read-only actions do not request new token estimates");
  });
  console.log("== Vim motions follow the same folds, reader scope and range as the arrow keys ==");
  await run(({ screen, focus }) => {
    const overview = screen();
    const lastGroup = screen("end");
    assert.equal(screen("g"), overview);
    assert.equal(screen("G"), lastGroup);
    assert.equal(screen("g", "j", "k"), overview);
    const open = screen("right");
    assert.equal(screen("h"), overview);
    assert.equal(screen("l"), open);
    screen("j", "v", "j"); assert(screen().includes("Range 1–2"));
    screen("k"); assert(focus().includes("Keep context") && !screen().includes("Range 1–2"));
    const reader = screen("esc", "k", "l");
    assert(focus().includes("1  User"));
    screen("j"); assert(focus().includes("Keep context"));
    assert.equal(screen("k"), reader);
    const folded = screen("right");
    assert.equal(screen("l"), reader);
    assert.equal(screen("l"), folded, "l toggles a reader fold");
    screen("l", "G"); assert(focus().includes("Start investigation"), "G stops at the end of this reader scope");
    assert.equal(screen("g"), reader);
    screen("d", "j", "j"); assert(focus().includes("Assistant"));
    screen("v", "J"); assert(focus().includes("2  User") && screen().includes("Range 1–2"));
    const last = screen();
    assert.equal(screen("J"), last, "J cannot leave the inspected group");
    screen("K"); assert(focus().includes("1  User"));
    assert.equal(screen("J"), last, "turn jumps skip detailed sections and extend the range");
    screen("esc", "x", "h");
    assert(focus().includes("Start investigation") && focus().includes("PRUNED"), "h returns with the edit like Left");
    assert(screen("/", ..."hjklgGJK").includes("hjklgGJK"), "navigation letters remain literal in the search box");
    const prompt = screen("esc", "esc");
    assert.equal(screen("j", "G", "l", "ctrlD"), prompt, "navigation cannot bypass discard confirmation");
    screen("y");
  });
  await run(({ screen, render, focus }) => {
    // Compare the entire viewport (including cursor background) with walking
    // to the same heading. Cover both visible targets and both scroll edges.
    const frame = (...keys) => { screen(...keys); return render(); };
    const walk = (key, turn) => {
      const target = `${turn}  User`;
      for (let i = 0; i < 20 && !focus().includes(target); i++) screen(key);
      assert(focus().includes(target));
      return render();
    };
    screen("v", "G", "e");
    for (const [rows, view] of [[32, "d"], [16, "d"], [16, "i"]]) {
      tui.terminal.rows = rows;
      screen("g", view, "j");
      const second = walk("j", 2);
      const third = walk("j", 3);
      const back = walk("k", 2);
      assert.deepEqual(frame("g", "j", "J"), second);
      assert.deepEqual(frame("]"), third);
      assert.deepEqual(frame("K"), back);
      const first = walk("k", 1);
      assert.deepEqual(frame("]", "["), first);
    }
    screen("esc", "esc", "esc");
  });
  for (const motion of ["g", "home"]) for (const from of [[], ["j"], ["k"], ["end"]]) {
    const saved = await run(({ screen, focus }) => {
      screen("z", ...from, motion);
      assert(focus().includes("Keep context"), "Home targets the first turn of an open group at any distance");
      screen("x", "enter", "enter");
    });
    assert.deepEqual(saved.pruned, [third, pending, first], "Home then prune must not edit the whole open group");
  }
  console.log("== Open compaction headers and Right-to-read navigation ==");
  await run(async ({ screen, focus, estimates }) => {
    const rightReads = () => {
      const picker = screen();
      const expected = screen("e");
      assert.equal(screen("esc"), picker);
      assert.equal(screen("right"), expected, "Right uses the same scope, view and section as e");
      assert.equal(screen("esc"), picker, "returning restores the exact open tree and focused row");
      return expected;
    };
    const open = screen("down", "right");
    assert(focus().includes("▼ Compaction 2") && open.includes("Old locked turn"), "Right expands the group without leaving its header");
    const group = rightReads();
    assert(group.includes("Deferred flag") && !group.includes("Shared evidence"), "open headers read the whole group in Input view");
    screen("down"); assert(focus().includes("Follow lead"));
    assert.equal(screen("up"), open, "Up selects the open parent, not the previous compaction");
    screen("down", "right"); assert(focus().includes("Follow lead") && screen().includes("Long sentence"));
    assert(rightReads().includes("Shared evidence"), "an expanded turn opens in Detailed view");
    screen("up", "left"); assert(focus().includes("▶") && !screen().includes("Old locked turn"));
    screen("right"); assert(screen().includes("Long sentence"), "folding the parent preserves the turn expansion");
    screen("up", "right", "up"); assert(focus().includes("▼ Compaction 1"), "Up stops at the first open header");
    screen("down", "right", "down");
    assert(rightReads().includes("shared evidence"), "assistant rows open their own section");
    screen("down");
    const tool = rightReads();
    assert(tool.includes("src/folded.ts") && !tool.includes("shared evidence"), "tool rows jump directly to the tool section");
    const lastTurn = screen("down"); assert(focus().includes("Start investigation"));
    const nextHeader = screen("down");
    assert(focus().includes("▼ Compaction 2") && nextHeader.includes("Old locked turn"), "Down stops on the next open header without folding it");
    screen("down"); assert(focus().includes("Follow lead"));
    assert.equal(screen("up"), nextHeader);
    assert.equal(screen("up"), lastTurn, "Up retraces both Down steps across the group boundary");
    assert(rightReads().includes("Start investigation"), "a childless turn opens immediately");
    screen("v", "up"); assert(rightReads().includes("Start investigation"), "a marked range still takes precedence over a child");
    screen("esc", "esc"); await tick(); assert.equal(estimates.length, 1, "tree navigation does not change the draft");
  });
  const editedHeader = await run(({ screen, focus }) => {
    screen("right", "down", "down", "left", "right");
    assert(focus().includes("▼ Compaction 1"), "Right stays on the header even after folding from a later turn");
    screen("x");
    assert(focus().includes("▼ Compaction 1") && screen().includes("Start investigation"), "editing a header preserves focus and folds");
    screen("enter", "enter");
  });
  assert.deepEqual(editedHeader.pruned, [third, pending, first, second]);
  console.log("== Examine: whole-turn scopes, view filters, folding, detail anchors and return paths ==");
  const examined = await run(async ({ screen, focus, render, estimates }) => {
    const overview = screen();
    assert(focus().includes("Compaction 1") && !overview.includes("Start investigation"), "the picker opens on the first folded compaction");
    const prompts = screen("e");
    assert(!prompts.includes("Follow lead"));
    for (const width of [28, 42, 100]) {
      const shortcuts = plain(render(width).at(-1));
      assert(shortcuts.includes("[i Input]") && shortcuts.includes("c ") && shortcuts.includes("d "), "view keys stay together in the reader footer");
    }
    assert(prompts.includes("Keep context") && prompts.includes("Start investigation") && !prompts.includes("shared evidence") && !prompts.includes("read @1"));
    const prose = screen("c");
    assert(prose.includes("shared evidence") && !prose.includes("read @1"));
    const group = screen("d");
    assert(group.includes("read @1") && group.includes("src/folded.ts"));
    assert.equal(screen("i"), prompts); screen("d");
    screen("]"); assert(focus().includes("2"));
    screen("["); assert(focus().includes("1"));
    assert(!screen("right").includes("shared evidence"), "folding the user heading hides the turn's children");
    assert(screen("right").includes("shared evidence"));
    assert.equal(screen("esc"), overview, "Esc restores folds when leaving the reader");
    const recent = screen("end", "e");
    assert(recent.includes("Uncompacted") && !recent.includes("tail prose"), "even a one-turn group starts in Input view");
    screen("esc", "home", "e", "]", "enter");
    assert(focus().includes("Start investigation"), "Enter reveals the inspected turn without reviewing or saving");
    const single = screen("up", "e");
    assert(single.includes("shared evidence") && single.includes("read @1") && !single.includes("Start investigation"),
      "opening a single turn shows its assistant prose and tool signatures immediately");
    const detail = screen("esc", "right", "down");
    screen("e"); assert(focus().includes("Assistant"));
    assert(!screen().includes("Keep context") && screen().includes("shared evidence"));
    assert(screen("home").includes("Keep context"));
    assert.equal(screen("esc"), detail);
    screen("down", "e"); assert(focus().includes("Tools"));
    screen("esc", "left", "z", "/", "Follow lead", "enter");
    const hit = screen();
    const pruned = screen("e");
    assert(pruned.includes("PRUNED") && pruned.includes("Shared evidence 漢字") && !pruned.includes("hidden-output"));
    assert(screen("end", "right").includes("hidden-output"), "retained reads require deliberate expansion");
    assert(!screen("right").includes("hidden-output"));
    for (const rows of [10, 16, 26]) for (const width of [1, 8, 24, 42, 80, 120]) { tui.terminal.rows = rows; render(width); }
    tui.terminal.rows = 32;
    assert.equal(screen("esc"), hit, "Esc preserves the search hit and notice");
    const range = screen("v", "end");
    const all = screen("e");
    assert(all.includes("Follow lead") && all.includes("Old locked turn") && all.includes("Unrelated work") && all.includes("Uncompacted"));
    assert(!all.includes("Start investigation") && !all.includes("tail prose"));
    const last = screen("end", "d");
    assert(last.includes("tail prose") && last.includes("tail.md") && !last.includes("hidden-body") && !last.includes("hidden-reasoning"));
    assert.equal(screen("esc"), range, "Esc leaves a live range intact");
    screen("e", "]", "]", "enter");
    assert(focus().includes("Deferred flag") && screen().includes("3–5"), "Enter moves just the live endpoint");
    await tick(); assert.equal(estimates.length, 1, "inspecting does not touch the draft");
    screen("esc", "esc");
  });
  assert.equal(examined, undefined);
  await run(({ screen, render }) => {
    const marked = (width = 100) => render(width).filter((line) => line.includes(activeTheme.getBgAnsi("searchMatchBg"))).map(plain);
    screen("right", "down", "right", "v");
    assert(marked().some((row) => row.includes("shared evidence")), "marking a turn highlights its expanded children");
    assert(!marked().some((row) => row.includes("Start investigation")));
    screen("esc", "z", "v", "down");
    assert(marked().some((row) => row.includes("1–2")), "a folded group in the range is highlighted");
    screen("e", "]", "v", "[");
    const selection = marked();
    assert(selection.some((row) => row.includes("Keep context")) && selection.some((row) => row.includes("Start investigation")));
    assert(!selection.some((row) => row.includes("Follow lead")), "backward visual range stops at its anchor");
    assert.equal(render().filter((row) => row.includes(dark.getBgAnsi("selectedBg"))).length, 1, "the cursor stays distinct from marked rows");
    activeTheme = light; component.invalidate();
    assert.deepEqual(marked(), selection, "the selection uses the active theme");
    activeTheme = dark; component.invalidate();
    screen("esc"); assert.equal(marked().length, 0);
    screen("]", "]", "d", "v");
    assert(marked(42).filter((row) => row.includes("sentence")).length > 3, "wrapped assistant prose is highlighted across lines");
    screen("esc", "esc", "esc", "esc");
  });
  console.log("== Reader edits: independent marks, focused pruning, shared draft and review ==");
  const edited = await run(async ({ screen, focus, estimates }) => {
    screen("e", "]", "x");
    assert(focus().includes("PRUNED") && screen().includes("Start investigation"), "pruning keeps the prompt visible");
    await tick(); assert.deepEqual(estimates.at(-1).pruned, [third, pending, second], "a folded group does not become an implicit edit target");
    assert(screen(" ").includes("PROSE + SIG"), "Space restores a pruned turn in place");
    screen("x", "enter");
    assert(focus().includes("PRUNED") && focus().includes("Start investigation"), "Enter keeps reader edits without saving");
    screen("up", "right", "down", "e", "down");
    assert(focus().includes("shared evidence"));
    screen("x"); assert(focus().includes("shared evidence"), "an edit from assistant prose preserves the line");
    await tick(); assert(estimates.at(-1).pruned.includes(first));
    screen("esc"); assert(focus().includes("shared evidence"), "cancelling returns to the original child");
    await tick(); assert.deepEqual(estimates.at(-1).pruned, [third, pending, second], "cancel restores the earlier draft and re-estimates");
    screen("left", "e", " ");
    assert(screen().includes("PROSE ONLY"), "picker and reader modify the same turn draft");
    await tick();
    const document = screen();
    assert(screen("r").includes("2/2 Review") && !finished);
    assert.equal(screen("esc"), document, "review backs out to the same reader");
    screen("r", "enter");
  });
  assert.deepEqual(edited, { pruned: [third, pending, second], textModes: { [first]: "prose-only" }, fidelity: {} });
  const marked = await run(async ({ screen, focus, estimates }) => {
    screen("v", "end", "e", "i", "end", "x", "f");
    await tick(); assert.equal(estimates.length, 1, "the locked tail is not editable, even inside a marked picker range");
    screen("[", "[", "v", "[", "[", "[", "[");
    assert(screen().includes("Range 2–6") && screen().includes("2 skipped"));
    screen("x", "f"); await tick();
    assert.deepEqual(estimates.at(-1), { pruned: [pending], textModes: { [second]: "user-only", [third]: "user-only", [sixth]: "user-only" }, fidelity: {} });
    screen("esc"); assert(focus().includes("USER ONLY"), "Esc clears only the reader mark");
    screen("]", "]", "]", " "); // Pending flag can be changed individually.
    assert(screen("enter").includes("Range 1–5"), "keeping edits moves the outer range endpoint to the focused turn");
    screen("enter", "enter");
  });
  assert.deepEqual(marked, { pruned: [], textModes: { [second]: "user-only", [third]: "user-only", [sixth]: "user-only" }, fidelity: {} });
  const rollback = await run(async ({ screen, estimates }) => {
    screen("z", " ", "down", "f", "v", "end"); // Preserve both text and native choices from the picker.
    await tick(); const base = estimates.at(-1);
    screen("e", "v", "end", "x", "esc", "home", "]", "]", "]", " ");
    await tick(); assert.notDeepEqual(estimates.at(-1), base);
    screen("r", "esc", "esc");
    await tick(); assert.deepEqual(estimates.at(-1), base, "cancel after review restores all modes and pending flags");
    assert(screen().includes("Range 2–8"));
    screen("enter", "enter");
  });
  assert.deepEqual(rollback, { pruned: [third, pending], fidelity: { [second]: "tools" }, textModes: { [first]: "prose-only" } });
  console.log("== Leaving the reader and protecting unsaved filter edits ==");
  const kept = await run(({ screen, focus, render }) => {
    const draft = screen("e", "]", "x", "left");
    assert(focus().includes("Start investigation") && focus().includes("PRUNED"), "Left keeps the edit and reveals the reader's turn");
    const warning = screen("esc");
    assert(!finished && warning.includes("Discard unsaved edits?"));
    for (const width of [24, 42, 100]) render(width);
    assert.equal(screen("x", "down"), warning, "the prompt blocks editing and navigation");
    assert.equal(screen("esc"), draft, "repeated Escape resumes the same draft instead of discarding it");
    assert.equal(screen("esc", "n"), draft);
    assert(screen("esc", "enter").includes("2/2 Review") && !finished, "Enter offers review, not immediate save");
    screen("enter");
  });
  assert.deepEqual(kept, { pruned: [third, pending, second], fidelity: {} });
  assert.equal(await run(({ screen }) => {
    screen("e", "x", "enter", "esc"); assert(!finished);
    screen("y");
  }), undefined, "only explicit discard abandons the reader edits kept with Enter");
  await run(({ screen }) => {
    screen("right", "down", "x", " ", "e", "f", "esc", "esc");
    assert(finished, "undone edits, cancelled reader edits, and existing flags don't require confirmation");
  });
  await run(({ screen }) => {
    screen("right", "down", "f", "v", "esc", "/", "esc");
    assert(!finished && screen("esc").includes("Discard unsaved edits?"), "fidelity edits are protected after leaving a range and search");
    screen("y");
  });
  const ranged = await run(async ({ screen, focus, render, estimates }) => {
    screen("z", "down", "z", "z");
    assert(focus().includes("Start investigation"), "an overview round trip keeps the current turn");
    const folded = screen("z");
    assert(folded.includes("1–2") && folded.includes("3–5") && folded.includes("6–7"), "group breaks follow compaction events, not tail cuts");
    assert(!folded.includes("Start investigation") && !folded.includes("Unrelated work"));
    screen("down", "right", "down");
    assert(focus().includes("Follow lead"));
    const collapsed = screen("left");
    assert(!collapsed.includes("Old locked turn"));
    screen("/", "SHARED");
    assert(focus().includes("Shared evidence"), "live matching starts near the cursor and shows text beyond the ordinary preview");
    screen("up"); assert(focus().includes("Look for shared"));
    screen("down", "x"); assert(screen().includes("No matches"), "editing shortcuts are literal while searching");
    screen("enter"); assert(!finished && screen().includes("No matches"));
    screen("\x7f", " evidence 漢字"); assert(focus().includes("漢字"));
    for (const rows of [10, 16, 24]) for (const width of [1, 8, 24, 42, 80, 120]) { tui.terminal.rows = rows; render(width); }
    tui.terminal.rows = 32;
    assert.equal(screen("esc"), collapsed, "cancelling leaves the cursor on the folded group");
    assert(!screen().includes("Old locked turn"));
    assert(screen("/", "folded.ts").includes("src/folded.ts"));
    screen("enter"); assert(focus().includes("Keep context"));
    assert(!screen().includes("Old locked turn"), "jump opens only the matching group");
    screen("/", "tail prose"); assert(focus().includes("tail prose"));
    screen("esc", "/", "tail.md"); assert(focus().includes("tail.md"));
    assert(screen("esc", "/", "hidden-").includes("No matches"), "no thinking, read contents or write payloads in search");
    screen("esc", "/", "shared", "enter", "n"); assert(focus().includes("Follow lead"));
    screen("n"); assert(focus().includes("Keep context"));
    screen("N"); assert(focus().includes("Follow lead"));
    screen("z", "/", "end investigation", "enter", "v", "/", "start investigation", "enter");
    assert(focus().includes("Start investigation"));
    assert(screen().includes("2–6") && screen().includes("3 editable"));
    assert(!screen().includes("Old locked turn"), "the middle group stays collapsed inside a backwards range");
    await tick(); assert.equal(estimates.length, 1, "search and range navigation do not re-estimate");
    screen("x", "f"); await tick();
    assert.equal(estimates.length, 2);
    assert.deepEqual(estimates[1].textModes, { [second]: "user-only", [third]: "user-only", [sixth]: "user-only" });
    assert.deepEqual(estimates[1].pruned, [pending], "batch edits do not cancel pending flags");
    screen("esc"); assert(!finished, "Esc ends the range before cancelling the editor");
    screen("enter", "esc", "enter", "enter");
  });
  assert.deepEqual(ranged, { pruned: [pending], fidelity: {}, textModes: { [second]: "user-only", [third]: "user-only", [sixth]: "user-only" } });
  const grouped = await run(({ screen }) => {
    screen(" ", "down", "x", "down", "f", "enter", "enter");
  });
  assert.deepEqual(grouped, { pruned: [third, pending], fidelity: { [sixth]: "tools", [items[6].id]: "tools" },
    textModes: { [first]: "prose-only", [second]: "prose-only" } });
  const cancelled = await run(({ screen }) => {
    screen("v", "end", "x", "enter", "esc", "esc");
    assert(!finished, "leaving review doesn't bypass the discard prompt");
    screen("y");
  });
  assert.equal(cancelled, undefined, "even a session-wide edit is only a draft before confirmation");
  assert.equal(JSON.stringify({ history, items }), before);
  items[1].fidelityInfo = () => { throw new Error("incomplete tool group"); };
  const failed = await run(async ({ screen, estimates }) => {
    assert(screen("z", "right", "down", "v", "down", "down", "f").includes("incomplete tool group"));
    await tick(); assert.equal(estimates.length, 1, "an invalid native turn aborts the entire batch");
    screen("enter", "enter");
  });
  assert.deepEqual(failed, { pruned: [third, pending], fidelity: {} });
  const readerFailed = await run(async ({ screen, estimates }) => {
    assert(screen("e", "v", "]", "f").includes("incomplete tool group"));
    await tick(); assert.equal(estimates.length, 1, "failed reader edits also validate the entire range before changing it");
    screen("r", "enter");
  });
  assert.deepEqual(readerFailed, failed);

  const long = "[User]: A long prompt\n" + Array.from({ length: 20 }, (_, i) => `line ${i + 1} 漢字\n`).join("") + "end of prompt\x1b[2J";
  items[0] = { ...items[0], label: long, proseTruncated: true, textMode: "prose-only",
    lines: [long, "[Tools]: read @1", "[Assistant]: first reply", "[Tools]: write @2", "[Assistant]: second reply"] };
  await run(({ screen, focus }) => {
    tui.terminal.rows = 16;
    const picker = screen("right", "down");
    const top = screen("e", "i");
    const dividers = (view) => view.split("\n").flatMap((text, i) => text.startsWith("├") ? [i] : []);
    assert.deepEqual(dividers(top), dividers(picker), "the truncated-prose warning takes the same space in both views");
    assert(top.includes("A long prompt") && !top.includes("end of prompt"));
    const paged = screen("pageDown");
    assert(!paged.includes("A long prompt"));
    assert.equal(screen("pageUp"), top);
    assert.equal(screen("ctrlF"), paged);
    assert.equal(screen("ctrlB"), top);
    screen("ctrlD"); assert(focus().includes("line 1 漢字"), "half a four-row page skips the heading and first prompt line");
    assert.equal(screen("ctrlU"), top, "half-page scrolling does not switch reader views");
    const bottom = screen("end");
    assert(bottom.includes("end of prompt") && !bottom.includes("first reply"));
    assert(screen("home", "d", "end").includes("second reply"));
    screen("esc", "right", "down", "down");
    assert(focus().includes("second reply"), "inline prose-only hides the interleaved tools");
    const detail = screen("e");
    assert(detail.includes("second reply") && !detail.includes("first reply"), "reader restores signatures without shifting the focused child");
    screen("esc", "esc");
  });
  return { selection: selection.map(plain).join("\n"), review: review.map(plain).join("\n") };
};
