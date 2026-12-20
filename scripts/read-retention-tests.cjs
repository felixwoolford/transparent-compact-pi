"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function ({ factory, load, SessionManager, root, makeContext, assistant, toolCall, text, user, saveSession, jiti }) {
  console.log("== Explicit read retention: defaults, episodes, edits, tail/native deduplication and independent turn filtering ==");
  const { readCatalog, episodeCoverage, readMode, retentionOverrides } = await jiti.import(path.resolve(__dirname, "../extensions/lib/read-retention.ts"));
  const restorePoint = (manager) => manager.getBranch().findLast((e) => e.customType === "transparent-compact:restore-point");
  const { visibleWidth } = await jiti.import("@earendil-works/pi-tui");
  const { buildSessionProjection } = await jiti.import("@earendil-works/pi-coding-agent");
  const cwd = path.join(root, "retained-reads"); fs.mkdirSync(cwd);
  const declaration = "Mentioned.md is merely mentioned.\n<retain-reads>\ndocs/SPEC.md\nlatest: GUIDE.md\na guide.md\nREPLACED.md\nOMIT.md\nFAILED.md\nIMAGE.md\nDUP.md\nWRONG.md\nUNKNOWN.md\nCALL-OMITTED.md\n</retain-reads>";
  const sources = [{ path: path.join(cwd, "AGENTS.md"), content: declaration }];
  function rig(manager = SessionManager.inMemory(cwd), contextFiles = sources) {
    const notices = [], ext = load(factory, { current: manager });
    const ctx = { ...makeContext(manager, cwd), mode: "tui", hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
      getSystemPromptOptions: () => ({ contextFiles }), ui: { notify: (message) => notices.push(message) } };
    let counter = manager.getBranch().length;
    const append = (m) => manager.appendMessage(m);
    const call = (file, args = {}, name = "read", id = `read-${counter++}`) => {
      const entry = append(assistant([toolCall(name, { path: file, ...args }, id)], "toolUse")); return { entry, id };
    };
    const result = (id, value, isError = false, name = "read", details) => append({ role: "toolResult", toolCallId: id, toolName: name,
      isError, content: typeof value === "string" ? [text(value)] : value, timestamp: 0, details });
    const read = (file, value, args = {}) => { const c = call(file, args); return result(c.id, value); };
    const compact = async (kept) => {
      const entries = manager.getBranch(), previous = entries.findLast((e) => e.type === "compaction");
      const start = previous ? entries.findIndex((e) => e.id === previous.firstKeptEntryId) : 0;
      const end = entries.findIndex((e) => e.id === kept);
      const response = await ext.handlers.session_before_compact({ branchEntries: entries, reason: "manual", signal: new AbortController().signal,
        preparation: { messagesToSummarize: buildSessionProjection(entries).entries
          .filter(({ sourceEntry }) => sourceEntry.type !== "compaction" && entries.indexOf(sourceEntry) >= start && entries.indexOf(sourceEntry) < end)
          .flatMap(({ messages }) => messages),
          turnPrefixMessages: [], firstKeptEntryId: kept, tokensBefore: 90000,
          fileOps: { read: new Set(), written: new Set(), edited: new Set() } } }, ctx);
      assert(response?.compaction, JSON.stringify(notices));
      const c = response.compaction, id = manager.appendCompaction(c.summary, kept, c.tokensBefore, c.details, true);
      return { ...c, id };
    };
    const project = () => {
      const messages = manager.buildSessionContext().messages;
      return ext.handlers.context_with_system({ messages }, ctx)?.messages ?? messages;
    };
    return { manager, ctx, notices, ext, append, call, result, read, compact, project };
  }
  // Providers may serialize omitted optional arguments as null. These are
  // successful ordinary reads, including batched calls, not invalid ranges.
  const nullable = rig(); nullable.append(user("Read with nullable arguments"));
  nullable.append(assistant([
    toolCall("read", { path: "docs/SPEC.md", offset: 1, limit: null }, "null-spec"),
    toolCall("read", { path: "GUIDE.md", offset: null, limit: null }, "null-guide"),
  ], "toolUse"));
  nullable.result("null-spec", "NULL_SPEC_CONTENT");
  nullable.result("null-guide", "NULL_GUIDE_FIRST");
  nullable.read("GUIDE.md", "NULL_GUIDE_LATEST", { offset: null, limit: null });
  nullable.read("null-pages", "a\nb\n\n[1 more lines in file. Use offset=3 to continue.]", { offset: null, limit: 2 });
  nullable.read("null-pages", "c", { offset: 3, limit: null });
  for (const limit of [0, -1, 1.5, "2", false]) nullable.read("invalid-limit", "INVALID_LIMIT_CONTENT", { limit });
  const nullCatalog = readCatalog(nullable.manager.getBranch(), cwd);
  assert.equal(nullCatalog.length, 3, "null means omitted; other invalid limits remain excluded");
  const nullGuide = nullCatalog.find((f) => f.path.endsWith("/GUIDE.md"));
  assert.equal(nullGuide.episodes.length, 2);
  assert.equal(nullGuide.episodes[0].reads[0].offset, 1);
  assert.equal(nullGuide.episodes[0].reads[0].limit, undefined);
  assert.equal(episodeCoverage(nullGuide.episodes[0]), "full");
  const nullPages = nullCatalog.find((f) => f.path.endsWith("/null-pages"));
  assert.equal(nullPages.episodes.length, 1);
  assert.equal(nullPages.episodes[0].reads.length, 2);
  assert.equal(episodeCoverage(nullPages.episodes[0]), "full");
  const nullTail = nullable.append(user("Tail")), nullCheckpoint = await nullable.compact(nullTail);
  assert(nullCheckpoint.summary.includes("NULL_SPEC_CONTENT") && nullCheckpoint.summary.includes("NULL_GUIDE_LATEST"));
  assert(!nullCheckpoint.summary.includes("NULL_GUIDE_FIRST"));

  const r = rig();
  const owner = r.append(user("First task"));
  const page1 = "SPEC_PAGE_ONE\n  whitespace  \n\n[2 more lines in file. Use offset=3 to continue.]";
  const page2 = "SPEC_PAGE_TWO\nend";
  const p1 = r.read("docs/SPEC.md", page1, { limit: 2 });
  r.append(assistant([text("Continue reading the document.")]));
  const p2 = r.read("./docs/SPEC.md", page2, { offset: 3 });
  r.read("GUIDE.md", "GUIDE_FIRST");
  r.read("Mentioned.md", "NOT_EXPLICITLY_RETAINED");
  r.read("a guide.md", "SPACED_PATH_CONTENT");
  r.read("nested/AGENTS.md", "<retain-reads>\nEXTRA.md\n</retain-reads>");
  r.read("nested/EXTRA.md", "NESTED_CONTENT");
  const omitted = r.read("OMIT.md", "OMITTED_CONTENT"); r.manager.appendContextEdit(omitted, null);
  const replaced = r.read("REPLACED.md", "OLD_CONTENT"); r.manager.appendContextEdit(replaced, { content: "REPLACEMENT_CONTENT" });
  const failed = r.call("FAILED.md"); r.result(failed.id, "FAILED_CONTENT", true);
  const unknown = r.call("UNKNOWN.md");
  r.append({ role: "toolResult", toolCallId: unknown.id, toolName: "read", content: [text("UNKNOWN_CONTENT")], timestamp: 0 });
  r.read("IMAGE.md", [text("IMAGE_CONTENT"), { type: "image", data: "IMAGE_BYTES", mimeType: "image/png" }]);
  r.call("DUP.md", {}, "read", "duplicate"); r.call("DUP.md", {}, "read", "duplicate"); r.result("duplicate", "AMBIGUOUS_CONTENT");
  const wrong = r.call("WRONG.md"); r.result(wrong.id, "WRONG_TOOL_CONTENT", false, "bash");
  const omittedCall = r.call("CALL-OMITTED.md"); r.result(omittedCall.id, "OMITTED_CALL_CONTENT"); r.manager.appendContextEdit(omittedCall.entry, null);
  r.append(user("Second task"));
  r.read("docs/SPEC.md", "SPEC_LATER");
  r.read("GUIDE.md", "GUIDE_LATEST");
  const tail = r.append(user("Tail"));
  const first = await r.compact(tail);
  const catalog = readCatalog(r.manager.getBranch(), cwd), spec = catalog.find((f) => f.path.endsWith("/docs/SPEC.md"));
  assert.equal(spec.episodes.length, 2);
  assert.deepEqual(spec.episodes[0].reads.map((read) => read.entryId), [p1, p2]);
  assert.equal(episodeCoverage(spec.episodes[0]), "full");
  for (const value of [page1, page2, "GUIDE_LATEST", "SPACED_PATH_CONTENT", "NESTED_CONTENT", "REPLACEMENT_CONTENT"])
    assert(first.summary.includes(value), value);
  for (const value of ["SPEC_LATER", "GUIDE_FIRST", "NOT_EXPLICITLY_RETAINED", "OMITTED_CONTENT", "OLD_CONTENT", "FAILED_CONTENT", "UNKNOWN_CONTENT", "IMAGE_CONTENT", "IMAGE_BYTES", "AMBIGUOUS_CONTENT", "WRONG_TOOL_CONTENT", "OMITTED_CALL_CONTENT"])
    assert(!first.summary.includes(value), value);
  assert(!JSON.stringify(first.details.readRetention).includes(page1), "selection metadata does not duplicate raw outputs");
  assert(!JSON.stringify(first.details.span).includes(page1), "canonical spans keep read positions, not retained payload copies");
  assert(first.details.span.readPositions.some((position) => position.entryId === p1));
  assert(first.summary.indexOf(page1) < first.summary.indexOf("[Assistant]: Continue reading the document."));
  assert(first.summary.indexOf(page2) > first.summary.indexOf("[Assistant]: Continue reading the document."));
  assert(first.summary.indexOf(page2) < first.summary.indexOf("[User]: Second task"));
  assert(first.summary.indexOf("GUIDE_LATEST") > first.summary.indexOf("[User]: Second task"));
  assert(first.summary.indexOf("GUIDE_LATEST") < first.summary.indexOf("</compacted-span>"));

  const file = path.join(root, "read-retention-resume.jsonl"); saveSession(r.manager, file);
  const resumed = rig(SessionManager.open(file));
  resumed.read("GUIDE.md", "GUIDE_AFTER_RESUME");
  const next = resumed.append(user("Next tail")), repeated = await resumed.compact(next);
  assert(repeated.summary.includes(page1) && repeated.summary.includes("GUIDE_AFTER_RESUME"));
  assert.equal(repeated.summary.split(page1).length - 1, 1);
  r.manager.branch(p1);
  const alternateTail = r.append(user("Different task")), alternate = await r.compact(alternateTail);
  assert(alternate.summary.includes(page1) && !alternate.summary.includes(page2), "only the active branch supplies read candidates");

  // A split episode can cross the checkpoint boundary without duplicating its tail page.
  const split = rig(); split.append(user("Long task"));
  split.read("docs/SPEC.md", page1, { limit: 2 });
  const splitCall = split.call("docs/SPEC.md", { offset: 3 }); split.result(splitCall.id, page2);
  const splitCheckpoint = await split.compact(splitCall.entry);
  assert(splitCheckpoint.summary.includes(page1) && !splitCheckpoint.summary.includes(page2));
  assert.equal(JSON.stringify(split.project()).split("SPEC_PAGE_TWO").length - 1, 1);
  const splitTail = split.append(user("Next task")), splitAgain = await split.compact(splitTail);
  assert(splitAgain.summary.includes(page1) && splitAgain.summary.includes(page2));

  const latestTail = rig(); latestTail.append(user("Read guide"));
  latestTail.read("GUIDE.md", "GUIDE_OLDER_SNAPSHOT");
  const guideCall = latestTail.call("GUIDE.md"); latestTail.result(guideCall.id, "GUIDE_IN_TAIL");
  const latestCheckpoint = await latestTail.compact(guideCall.entry);
  assert(!latestCheckpoint.summary.includes("GUIDE_OLDER_SNAPSHOT") && !latestCheckpoint.summary.includes("GUIDE_IN_TAIL"));
  assert.equal(JSON.stringify(latestTail.project()).split("GUIDE_IN_TAIL").length - 1, 1, "LATEST follows a read into the tail without retaining an older extra snapshot");

  // FIRST/LATEST chooses outputs, not where they appear. A file first seen
  // earlier must not pull its LATEST output ahead of another file's read.
  const ordered = rig(); ordered.append(user("Chronological reads"));
  ordered.read("GUIDE.md", "OLDER_GUIDE_OFF");
  ordered.read("docs/SPEC.md", "SPEC_IN_PLACE");
  ordered.append(assistant([text("BETWEEN_SPEC_AND_LATEST")]));
  ordered.read("GUIDE.md", "GUIDE_IN_PLACE");
  ordered.append(assistant([text("AFTER_LATEST_GUIDE")]));
  const orderedTail = ordered.append(user("Tail")), orderedCheckpoint = await ordered.compact(orderedTail);
  assert(orderedCheckpoint.summary.indexOf("SPEC_IN_PLACE") < orderedCheckpoint.summary.indexOf("BETWEEN_SPEC_AND_LATEST"));
  assert(orderedCheckpoint.summary.indexOf("BETWEEN_SPEC_AND_LATEST") < orderedCheckpoint.summary.indexOf("GUIDE_IN_PLACE"));
  assert(orderedCheckpoint.summary.indexOf("GUIDE_IN_PLACE") < orderedCheckpoint.summary.indexOf("AFTER_LATEST_GUIDE"));

  const batched = rig(); batched.append(user("Batched reads"));
  batched.append(assistant([toolCall("read", { path: "docs/SPEC.md" }, "batch-spec"),
    toolCall("read", { path: "GUIDE.md" }, "batch-guide")], "toolUse"));
  batched.result("batch-guide", "BATCH_GUIDE_RESULT_FIRST");
  batched.result("batch-spec", "BATCH_SPEC_RESULT_SECOND");
  const batchedTail = batched.append(user("Tail")), batchedCheckpoint = await batched.compact(batchedTail);
  assert(batchedCheckpoint.summary.indexOf("BATCH_GUIDE_RESULT_FIRST") < batchedCheckpoint.summary.indexOf("BATCH_SPEC_RESULT_SECOND"),
    "batch outputs stay in recorded result order, not catalog order");

  const fallback = rig(undefined, []);
  delete fallback.ctx.getSystemPromptOptions;
  fallback.ctx.getSystemPrompt = () => `<project_instructions path="${path.join(cwd, "AGENTS.override.md")}">\n<retain-reads>\nGUIDE.md\n</retain-reads>\n</project_instructions>`;
  fallback.append(user("Read")); fallback.read("GUIDE.md", "FALLBACK_EXPLICIT_CONTENT");
  const fallbackTail = fallback.append(user("Tail"));
  assert((await fallback.compact(fallbackTail)).summary.includes("FALLBACK_EXPLICIT_CONTENT"));

  // Opaque model summaries have no original prose/read insertion points. Do
  // not silently move a selected read or fall back to another model summary.
  const opaque = rig(); opaque.append(user("Before model summary"));
  opaque.read("docs/SPEC.md", "OPAQUE_READ_OUTPUT");
  const opaqueTail = opaque.append(user("Previous tail"));
  opaque.manager.appendCompaction("Opaque model summary", opaqueTail, 10000, {}, false);
  const afterOpaque = opaque.append(user("New tail"));
  const opaqueBefore = JSON.stringify(opaque.manager.getBranch());
  const opaqueResult = await opaque.ext.handlers.session_before_compact({ branchEntries: opaque.manager.getBranch(), reason: "manual", signal: new AbortController().signal,
    preparation: { messagesToSummarize: [opaque.manager.getEntry(opaqueTail).message], turnPrefixMessages: [], firstKeptEntryId: afterOpaque,
      tokensBefore: 10000, fileOps: { read: new Set(), written: new Set(), edited: new Set() } } }, opaque.ctx);
  assert.deepEqual(opaqueResult, { cancel: true });
  assert.equal(JSON.stringify(opaque.manager.getBranch()), opaqueBefore);
  assert(opaque.notices.some((notice) => notice.includes("original position is not in a verbatim span")));

  console.log("== Read episodes: adjacency, gaps, overlaps, mutations, errors and actual coverage ==");
  const e = rig(undefined, []); e.append(user("Ranges"));
  e.read("ranges", "a\nb\n\n[8 more lines in file. Use offset=3 to continue.]", { limit: 2 });
  e.read("ranges", "b\nc\n\n[7 more lines in file. Use offset=4 to continue.]", { offset: 2, limit: 2 });
  e.read("ranges", "gap", { offset: 9, limit: 1 }); // gap starts a new episode
  e.call("ranges", { edits: [] }, "edit");
  e.read("ranges", "after edit", { offset: 10 });
  e.append(user("New user boundary"));
  e.read("ranges", "new turn", { offset: 11 });
  e.read("ranges", "restart", { offset: 1, limit: 1 });
  const bad = e.call("ranges", { offset: 2 }); e.result(bad.id, "failure", true);
  e.read("ranges", "after error", { offset: 2 });
  const episodes = readCatalog(e.manager.getBranch(), cwd)[0].episodes;
  assert.equal(episodes.length, 6);
  assert.equal(episodes[0].reads.length, 2);
  assert.equal(episodeCoverage(episodes[0]), "partial: 1–3");
  assert.equal(episodeCoverage(episodes[1]), "partial: 9–9");
  const bytes = rig(undefined, []); bytes.append(user("Byte cap"));
  bytes.read("big", "chunk\n\n[Showing lines 1-2 of 3 (50KB limit). Use offset=3 to continue.]", { limit: 100 });
  bytes.read("big", "last", { offset: 3 });
  assert.equal(episodeCoverage(readCatalog(bytes.manager.getBranch(), cwd)[0].episodes[0]), "full");
  const unknownCoverage = rig(undefined, []); unknownCoverage.append(user("Oversized line"));
  const huge = unknownCoverage.call("huge"); unknownCoverage.result(huge.id, "[Line 1 is 100KB, exceeds 50KB limit. Use bash: ...]", false, "read", { truncation: { truncated: true } });
  assert.equal(episodeCoverage(readCatalog(unknownCoverage.manager.getBranch(), cwd)[0].episodes[0]), "partial: 1–?");

  const hiddenMutation = rig(undefined, []); hiddenMutation.append(user("Omitted mutation"));
  hiddenMutation.read("changing", "a\n\n[1 more lines in file. Use offset=2 to continue.]", { limit: 1 });
  const mutation = hiddenMutation.call("changing", { content: "changed" }, "write");
  hiddenMutation.manager.appendContextEdit(mutation.entry, null);
  hiddenMutation.read("changing", "b", { offset: 2 });
  assert.equal(readCatalog(hiddenMutation.manager.getBranch(), cwd)[0].episodes.length, 2, "an omitted mutation still breaks read episodes");

  console.log("== Read picker: first/latest ordering, complete preview, cancellation, defaults and checkpoint revisions ==");
  const key = { up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", enter: "\r", esc: "\x1b", end: "\x1b[F", home: "\x1b[H" };
  const kb = { matches: (data, action) => data === key[action.split(".").at(-1).replace("confirm", "enter").replace("cancel", "esc")] };
  const interact = (actions, rows = 18, bg = (_c, s) => s) => async (create, options) => {
    assert(options.overlay && options.overlayOptions.width === "100%" && options.overlayOptions.maxHeight === "100%");
    let done = false, result;
    const terminal = { rows };
    const component = create({ terminal, requestRender() {} }, { fg: (_c, s) => s, bg, bold: (s) => s }, kb,
      (value) => { result = value; done = true; });
    const render = (width = 150) => {
      const lines = component.render(width); for (const line of lines) assert.equal(visibleWidth(line), width);
      assert.equal(lines.length, terminal.rows, "even short previews fill the terminal"); return lines.join("\n");
    };
    try {
      for (const width of [1, 8, 42, 150]) render(width);
      for (const action of actions) { if (typeof action === "function") action(render(), render, terminal); else { component.handleInput(key[action] ?? action); render(); } }
      assert(done, "interaction completes"); return result;
    } finally { component.dispose(); }
  };
  console.log("== Detailed reader: retained results survive prompt edits, respect result edits and never duplicate native results ==");
  const edited = rig(), prompt = edited.append(user("ORIGINAL_PROMPT"));
  const pinned = edited.read("docs/SPEC.md", "PINNED_RESULT");
  edited.read("unselected.md", "UNSELECTED_RESULT");
  await edited.compact(edited.append(user("Tail")));
  edited.manager.appendContextEdit(prompt, { content: "REPLACED_PROMPT" });
  const examine = async (inspectResults = true) => {
    const frames = {};
    const capture = (name) => (screen) => { frames[name] = screen; };
    const results = ["j", "j", "j", "j", "right", capture("open"), "esc", "f", "e", capture("native"), "esc", "esc", "y"];
    edited.ctx.ui.custom = interact(["c", capture("checkpoint"), "esc", "z", "e", capture("folded"),
      ...(inspectResults ? results : ["esc", "esc"])], 38);
    await edited.ext.commands["filter-turns"].handler("", edited.ctx);
    return frames;
  };
  const viewed = await examine();
  assert(viewed.checkpoint.includes("PINNED_RESULT"));
  assert(viewed.folded.includes("REPLACED_PROMPT") && viewed.folded.includes("▶ Retained read"));
  assert(!/ORIGINAL_PROMPT|PINNED_RESULT|UNSELECTED_RESULT/.test(viewed.folded));
  assert(viewed.open.includes("PINNED_RESULT") && !viewed.open.includes("UNSELECTED_RESULT"));
  assert(!viewed.native.includes("Retained read") && viewed.native.match(/Result · read/g)?.length === 2);
  edited.manager.appendContextEdit(pinned, { content: "UPDATED_RESULT" });
  const updated = await examine();
  assert(updated.open.includes("UPDATED_RESULT") && !updated.open.includes("PINNED_RESULT"));
  edited.manager.appendContextEdit(pinned, null);
  const omittedRead = await examine(false);
  assert(!/Retained read|PINNED_RESULT|UPDATED_RESULT|UNSELECTED_RESULT/.test(omittedRead.folded));

  // All pages of a pruned turn follow its one marker, even if the original
  // read episode crossed a compaction boundary. Restoring moves them back.
  const splitSources = JSON.stringify(split.manager.getBranch().filter((entry) => entry.type === "compaction"));
  split.ctx.ui.custom = interact(["z", " ", " ", "enter", "enter"]);
  await split.ext.commands["filter-turns"].handler("", split.ctx);
  const prunedSplit = split.manager.getBranch().at(-1).data.summary;
  const marker = "\n[Turn manually filtered]\n";
  const afterMarker = prunedSplit.slice(prunedSplit.indexOf(marker) + marker.length);
  assert(afterMarker.startsWith("<retained-read "));
  assert(afterMarker.indexOf(page1) < afterMarker.indexOf(page2));
  assert(afterMarker.indexOf(page2) < afterMarker.indexOf("</compacted-span>"), "later-span reads move directly after the first marker");
  assert.equal(prunedSplit.split(page1).length - 1, 1);
  assert.equal(prunedSplit.split(page2).length - 1, 1);
  assert.equal(JSON.stringify(split.manager.getBranch().filter((entry) => entry.type === "compaction")), splitSources);
  split.ctx.ui.custom = interact(["z", " ", "enter", "enter"]);
  await split.ext.commands["filter-turns"].handler("", split.ctx);
  const restoredSplit = split.manager.getBranch().at(-1).data.summary;
  assert(restoredSplit.indexOf(page1) < restoredSplit.indexOf("</compacted-span>"));
  assert(restoredSplit.indexOf(page2) > restoredSplit.indexOf("</compacted-span>"), "restoring a turn restores its original read positions");

  const following = rig(); following.append(user("Follow latest"));
  const oldGuide = following.read("GUIDE.md", "OLD_SELECTED_GUIDE");
  const followingTail = following.append(user("Tail")), followingCheckpoint = await following.compact(followingTail);
  const review = async (refresh, confirm = true) => {
    const leaf = following.manager.getLeafId();
    following.ctx.ui.custom = interact(["enter", (screen) => {
      assert.equal(/refresh retained reads/i.test(screen), refresh);
      assert.equal(screen.includes("Keep the current checkpoint"), !refresh);
    }, ...(confirm ? ["enter"] : ["esc", "esc"])]);
    await following.ext.commands["filter-turns"].handler("", following.ctx);
    if (refresh && confirm) assert.equal(following.manager.getLeafEntry().customType, "transparent-compact:filter-revision");
    else assert.equal(following.manager.getLeafId(), leaf);
  };
  await review(false);
  following.manager.appendContextEdit(oldGuide, { content: [text("REPLACED_GUIDE_OUTPUT")] });
  await review(true);
  assert(following.manager.getLeafEntry().data.summary.includes("REPLACED_GUIDE_OUTPUT"));
  const refreshPoint = restorePoint(following.manager);
  assert(following.manager.getLabel(refreshPoint.id).includes("retained reads refreshed"));
  following.manager.branch(refreshPoint.id);
  assert(JSON.stringify(following.project()).includes("OLD_SELECTED_GUIDE"), "refresh-only saves also have a restore point");
  following.manager.branch(followingCheckpoint.id);
  const originalPromptOptions = following.ctx.getSystemPromptOptions;
  following.ctx.getSystemPromptOptions = () => ({ contextFiles: [] });
  await review(true);
  assert(!following.manager.getLeafEntry().data.summary.includes("OLD_SELECTED_GUIDE"));
  following.ctx.getSystemPromptOptions = originalPromptOptions;
  following.manager.branch(followingCheckpoint.id);
  const newerGuide = following.read("GUIDE.md", "NEW_TAIL_GUIDE");
  await review(true, false);
  await review(true);
  assert(!following.manager.getLeafEntry().data.summary.includes("OLD_SELECTED_GUIDE"));
  assert.equal(JSON.stringify(following.project()).split("NEW_TAIL_GUIDE").length - 1, 1);
  following.manager.branch(newerGuide);
  following.ctx.ui.custom = interact(["enter", "enter"]);
  await following.ext.commands["retain-reads"].handler("", following.ctx);
  assert.equal(following.manager.getBranch().at(-1).customType, "transparent-compact:filter-revision");
  assert(!JSON.stringify(following.project()).includes("OLD_SELECTED_GUIDE"), "saving LATEST refreshes its candidate even without a mode toggle");
  assert.equal(JSON.stringify(following.project()).split("NEW_TAIL_GUIDE").length - 1, 1);
  assert.equal(following.manager.getBranch().filter((e) => e.type === "compaction").length, 1);

  const ui = rig(); const uiOwner = ui.append(user("Read things"));
  ui.read("docs/SPEC.md", "FIRST_VERSION\n" + "large line\n".repeat(40) + "FIRST_END");
  ui.read("other", "OTHER_OUTPUT");
  ui.read("docs/SPEC.md", "LATEST_VERSION");
  const beforePicker = JSON.stringify(ui.manager.getBranch());
  console.log("== Full-screen retained reads: path search, short previews, wrapped output search and review isolation ==");
  const resize = (_screen, render, terminal) => {
    for (const height of [1, 3, 8, 40, 18]) {
      terminal.rows = height;
      for (const width of [1, 7, 32, 150]) render(width);
    }
  };
  const focused = (name) => (screen) => assert(screen.split("\n").find((line) => line.startsWith("›")).includes(name));
  const paths = rig(undefined, []);
  paths.append(user("Find paths"));
  paths.read("first-[j.k].md", "first file");
  paths.read("second.md", "nonmatch");
  paths.read("deep/".repeat(16) + "third-[J.K].md", "last file");
  paths.read("first-[j.k].md", "newer");
  const highlight = (color, s) => color === "searchMatchBg" ? `\x1b[43m${s}\x1b[49m` : s;
  let position;
  paths.ctx.ui.custom = interact([
    "/", `\x1b[200~${"x".repeat(35000)}\x1b[201~`, (s) => assert(s.includes("No matches")), "esc",
    "j", focused("second.md"), "/", ..."[j.k]", (s, render) => {
      assert(s.includes("first-") && s.includes("second.md") && s.includes("third-"), "nonmatching paths stay in place");
      assert(s.includes("\x1b[43m[J.K]"), "highlight the literal match at or after the cursor");
      assert(render(26).includes("\x1b[43m[J.K]"), "long paths reveal the matching text");
    }, "enter", (s) => { position = s; }, "n", focused("first-"), "N", (s) => assert.equal(s, position),
    "/", ..."no such file", (s) => assert(s.includes("No matches") && s.includes("second.md")), "esc", (s) => assert.equal(s, position),
    "k", focused("second.md"), "n", focused("third-"), "o", "n", focused("first-"), "N", focused("third-"), "esc",
  ], 18, highlight);
  await paths.ext.commands["retain-reads"].handler("", paths.ctx);
  ui.ctx.ui.custom = interact([
    "/", ..."OTHEr", (s) => assert(s.includes("SPEC.md")), focused("other"), "esc", focused("SPEC.md"),
    "/", ..."retained-reads/", "down", "enter", focused("other"), "n", focused("SPEC.md"), "N", focused("other"),
    "p", (s) => { assert(s.includes("OTHER_OUTPUT")); position = s; }, "j", (s) => assert.notEqual(s, position),
    "k", (s) => assert.equal(s, position), resize, "/", ..."other_output", resize,
    (s, render) => assert(render(8).includes("OTHER_OU") && render(8).includes("TPUT"), "a hit spans soft wraps"),
    "enter", "esc", "home", "right", "/", ..."first_", "enter", "n",
    (s) => { assert(s.includes("FIRST_END") && !s.includes("FIRST_VERSION")); position = s; },
    "/", ..."latest_version", "enter", (s) => assert(s.includes("No matches")), "esc",
    (s) => assert.equal(s, position, "Esc restores the prior output match and viewport"),
    "N", (s) => assert(s.includes("FIRST_VERSION")), "left", "enter", (s) => { position = s; },
    "j", (s) => assert.notEqual(s, position), "k", (s) => assert.equal(s, position), "/", ..."first_end", "enter",
    (s) => assert(s.includes("FIRST_END"), "Enter in review search jumps, never saves"), "esc", "esc",
  ]);
  await ui.ext.commands["retain-reads"].handler("", ui.ctx);
  assert.equal(JSON.stringify(ui.manager.getBranch()), beforePicker);
  ui.ctx.ui.custom = interact([" ", "esc"]); await ui.ext.commands["retain-reads"].handler("", ui.ctx);
  assert.equal(JSON.stringify(ui.manager.getBranch()), beforePicker);
  ui.ctx.ui.custom = interact([
    (s) => assert(s.includes("FIRST") && s.includes("full")), "p", "end", (s) => assert(s.includes("FIRST_END")), "esc",
    "o", (s) => assert(s.indexOf("other") < s.indexOf("SPEC.md")), " ", // selected file follows the cursor after sorting: FIRST -> LATEST
    "enter", "enter",
  ]);
  await ui.ext.commands["retain-reads"].handler("", ui.ctx);
  const policy = ui.manager.getLeafEntry(), policyPoint = restorePoint(ui.manager);
  assert.equal(policy.customType, "transparent-compact:read-retention");
  assert(ui.manager.getLabel(policyPoint.id).includes("Before /retain-reads"));
  ui.manager.branch(policyPoint.id);
  assert.deepEqual(retentionOverrides(ui.manager.getBranch()), {}, "pre-compaction restore excludes the new policy");
  ui.manager.branch(policy.id);
  const uiTail = ui.append(user("Tail")), uiCheckpoint = await ui.compact(uiTail);
  assert(uiCheckpoint.summary.includes("LATEST_VERSION") && !uiCheckpoint.summary.includes("FIRST_VERSION"));
  const rawTail = JSON.stringify(ui.manager.buildSessionContext().messages.filter((m) => m.role !== "compactionSummary"));
  ui.ctx.ui.custom = interact([" ", "enter", "enter"]); // LATEST -> OFF
  await ui.ext.commands["retain-reads"].handler("", ui.ctx);
  const offRevision = ui.manager.getBranch().at(-1);
  assert.equal(offRevision.customType, "transparent-compact:filter-revision");
  assert(!JSON.stringify(ui.project()).includes("LATEST_VERSION"));
  const beforeOff = restorePoint(ui.manager);
  ui.manager.branch(beforeOff.id);
  assert(JSON.stringify(ui.project()).includes("LATEST_VERSION"));
  ui.manager.branch(offRevision.id);
  assert.equal(JSON.stringify(ui.manager.buildSessionContext().messages.filter((m) => m.role !== "compactionSummary")), rawTail);
  ui.ctx.ui.custom = interact(["d", "enter", "enter"]); // return to declared FIRST
  await ui.ext.commands["retain-reads"].handler("", ui.ctx);
  assert(JSON.stringify(ui.project()).includes("FIRST_VERSION"));
  ui.ctx.ui.custom = interact(["z", " ", " ", "enter", "enter"]); await ui.ext.commands["filter-turns"].handler("", ui.ctx);
  assert(JSON.stringify(ui.project()).includes("FIRST_VERSION") && JSON.stringify(ui.project()).includes('filtered-turn=\\"true\\"'));
  ui.ctx.ui.custom = interact([(s) => assert(s.includes("[filtered turn]")), "esc"]);
  await ui.ext.commands["retain-reads"].handler("", ui.ctx);
  const newTail = ui.append(user("Further task")), inherited = await ui.compact(newTail);
  assert(inherited.summary.includes("FIRST_VERSION") && inherited.details.filteredTurnIds.includes(uiOwner));
  assert.equal(readMode(inherited.details.readRetention, path.join(cwd, "docs/SPEC.md")), "first");
  // OFF choice remains an explicit override of the declaration after reload.
  saveSession(ui.manager, file);
  const loaded = rig(SessionManager.open(file)); loaded.ctx.ui.custom = interact([" ", " ", "enter", "enter"]); // first -> latest -> off
  await loaded.ext.commands["retain-reads"].handler("", loaded.ctx);
  const offHead = loaded.manager.getLeafId();
  loaded.ctx.ui.custom = interact(["enter", "enter"]);
  await loaded.ext.commands["retain-reads"].handler("", loaded.ctx);
  assert.equal(loaded.manager.getLeafId(), offHead, "saving an unchanged retention selection appends no revision");
  loaded.ctx.ui.custom = interact([" ", () => loaded.append(user("Concurrent input")), "enter", "enter"]);
  await loaded.ext.commands["retain-reads"].handler("", loaded.ctx);
  assert(loaded.notices.at(-1).includes("Session/checkpoint changed"));
  assert.equal(loaded.manager.getBranch().at(-1).type, "message", "a raced selection is not persisted");
  const loadedTail = loaded.append(user("Reloaded task")), loadedCheckpoint = await loaded.compact(loadedTail);
  assert(!loadedCheckpoint.summary.includes("FIRST_VERSION") && !loadedCheckpoint.summary.includes("LATEST_VERSION"));
  assert.equal(readMode(loadedCheckpoint.details.readRetention, path.join(cwd, "docs/SPEC.md")), "off");

  // Retained bytes remain intact even if they alone exceed the prose budget.
  const capped = rig(); capped.manager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "on", budget: { unit: "chars", value: 500 } });
  capped.append(user("First")); const large = "LARGE_START\n" + "reference contents\n".repeat(200) + "LARGE_END";
  capped.read("docs/SPEC.md", large); capped.append(assistant([text("Trimmable prose. ".repeat(500))]));
  const cappedTail = capped.append(user("Second")), cap = await capped.compact(cappedTail);
  assert(cap.summary.includes(large) && !cap.summary.includes("Trimmable prose."));
  assert(capped.notices.some((s) => s.includes("retained reads alone") && s.includes("kept un-capped")));
  capped.ctx.ui.custom = interact(["z", " ", " ", "enter", "enter"]);
  await capped.ext.commands["filter-turns"].handler("", capped.ctx);
  const cappedPruned = capped.manager.getBranch().at(-1).data.summary;
  assert(cappedPruned.includes(large));
  assert(cappedPruned.slice(cappedPruned.indexOf(marker) + marker.length).startsWith("<retained-read "));
  assert.deepEqual(fs.readdirSync(cwd), [], "retention only uses prompt/session data, never source-file IO");
};
