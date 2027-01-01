"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");

module.exports = async function ({ factory, load, SessionManager, root, makeContext, user, assistant, text, toolCall, jiti, piRoot, saveSession, searchTool }) {
  console.log("== Turn filtering: require an editable checkpoint, never trigger compaction ==");
  const { FILTER_MARKER, FILTER_EXPLANATION, PREFLAG_ENTRY, FILTER_REVISION_ENTRY, preflaggedTurns, filterSpans } = await jiti.import(path.resolve(__dirname, "../extensions/lib/turn-filter.ts"));
  const { capSpans } = await jiti.import(path.resolve(__dirname, "../extensions/lib/checkpoint-cap.ts"));
  const { visibleWidth } = await jiti.import("@earendil-works/pi-tui");
  const { sessionEntryToContextMessages, buildSessionProjection } = await jiti.import("@earendil-works/pi-coding-agent");
  const key = { up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", enter: "\r", esc: "\x1b", end: "\x1b[F", home: "\x1b[H" };
  const kb = { matches: (data, action) => data === key[action.split(".").at(-1).replace("confirm", "enter").replace("cancel", "esc")] };
  const interact = (actions, rows = 18, columns = 100) => async (factory) => {
    let settled = false, result;
    const component = factory({ terminal: { rows }, requestRender() {} },
      { fg: (_color, s) => s, bg: (_color, s) => s, bold: (s) => s }, kb, (value) => { settled = true; result = value; });
    const render = (width = columns) => {
      const lines = component.render(width);
      for (const line of lines) assert(visibleWidth(line) <= width);
      return lines.join("\n");
    };
    for (const width of [1, 8, 42, 100]) render(width);
    for (const action of actions) {
      if (typeof action === "function") action(render());
      else { component.handleInput(key[action] ?? action); render(); }
    }
    assert(settled, "interaction completes"); component.dispose(); return result;
  };
  const cwd = path.join(root, "filtered-project"), manager = SessionManager.inMemory(cwd), ref = { current: manager };
  let ext = load(factory, ref);
  manager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: 80000 } });
  const first = manager.appendMessage(user("LOW_VALUE_STARTUP"));
  const call = manager.appendMessage(assistant([text("LOW_VALUE_PROSE " + "wide 漢字 👋 ".repeat(50)), toolCall("read", { path: "ASIDE.md" }, "aside-read")], "toolUse"));
  const read = manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "aside-read", content: [text("LOW_VALUE_STARTUP_OUTPUT")], isError: false, timestamp: 0 });
  const split = manager.appendMessage(assistant([text("LOW_VALUE_AFTER_SPLIT"), toolCall("write", { path: "aside-only.ts", content: "PAYLOAD" }, "aside-write")], "toolUse"));
  const write = manager.appendMessage({ role: "toolResult", toolName: "write", toolCallId: "aside-write", content: [text("done")], isError: false, timestamp: 0 });
  const useful = manager.appendMessage(user("USEFUL_USER"));
  const usefulAgent = manager.appendMessage(assistant([text("USEFUL_AGENT"), toolCall("read", { path: "kept.ts" }, "kept-read")], "toolUse"));
  const tail = manager.appendMessage(user("RECENT_TAIL"));
  const notices = [];
  const ctx = { ...makeContext(manager, cwd), mode: "tui", hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    getSystemPromptOptions: () => ({ contextFiles: [{ path: "AGENTS.md", content: "<retain-reads>\nASIDE.md\n</retain-reads>" }] }),
    ui: { notify: (...args) => notices.push(args) } };
  const prepare = async (extension, context, session, ids, kept, reason = "manual", fileOps) => extension.handlers.session_before_compact({
    reason, signal: new AbortController().signal, branchEntries: session.getBranch(),
    preparation: { messagesToSummarize: ids.flatMap((id) => sessionEntryToContextMessages(session.getEntry(id))),
      turnPrefixMessages: [], firstKeptEntryId: kept, tokensBefore: 10000,
      fileOps: fileOps ?? { read: new Set(), written: new Set(), edited: new Set() } },
  }, context);
  const compact = async (ids, kept, reason = "manual", fileOps) => {
    const result = await prepare(ext, ctx, manager, ids, kept, reason, fileOps);
    assert(result?.compaction, "ordinary compaction supplies a checkpoint");
    const c = result.compaction;
    const id = manager.appendCompaction(c.summary, c.firstKeptEntryId, c.tokensBefore, c.details, true);
    return { ...c, id };
  };
  const edit = async (actions, context = ctx, extension = ext) => {
    context.ui.custom = interact(["z", ...actions]); // Unfold for per-turn actions.
    await extension.commands["filter-turns"].handler("", context);
  };
  const project = (extension = ext, session = manager) => {
    const messages = session.buildSessionContext().messages;
    return extension.handlers.context_with_system({ messages }, { ...ctx, sessionManager: session })?.messages ?? messages;
  };
  const isCheckpoint = (m) => m.role === "custom" && m.customType === "transparent-compact:checkpoint";
  const summary = () => project().filter(isCheckpoint).map((m) => m.content).join("\n");
  const command = ext.commands["filter-turns"];
  let unexpectedPickerCalls = 0;
  const noPicker = () => { unexpectedPickerCalls++; throw new Error("picker must not open"); };
  ctx.ui.custom = noPicker;
  ctx.compact = () => assert.fail("filtering must never initiate compaction");
  const requireCompaction = async () => {
    const before = JSON.stringify(manager.getBranch());
    await command.handler("", ctx);
    const [message, level] = notices.pop();
    assert.equal(level, "error");
    assert.match(message, /\/compact\s/, "direct the user to Pi's built-in compaction command");
    assert.equal(unexpectedPickerCalls, 0);
    assert.equal(JSON.stringify(manager.getBranch()), before);
  };
  await requireCompaction();
  manager.appendCompaction("Legacy checkpoint", tail, 1000, { kind: "mech-compact" }, true);
  await requireCompaction();
  manager.branch(tail);
  const older = await compact([first, call, read], split, "manual", { read: new Set(["ASIDE.md"]), written: new Set(), edited: new Set() });
  assert(older.summary.includes("LOW_VALUE_STARTUP_OUTPUT"));
  assert(older.details.span.turnIds.every((id) => id === first));
  for (const bad of [{ mode: "rpc" }, { mode: "json" }, { mode: "print" }, { hasUI: false },
    { isIdle: () => false }, { hasPendingMessages: () => true }]) {
    await command.handler("", { ...ctx, ...bad });
  }
  await command.handler("unexpected", ctx);
  assert.equal(unexpectedPickerCalls, 0, "invalid commands never open the editor");
  assert.equal(manager.getLeafId(), older.id);

  // A split turn stays locked but inspection can follow the response across the retained tail.
  let lockedStart, lockedEnd, lockedCheckpoint;
  ctx.ui.custom = interact(["c", "x", (screen) => { lockedCheckpoint = screen; }, "esc",
    "z", "e", "d", (screen) => { lockedStart = screen; }, "end", (screen) => { lockedEnd = screen; }, "esc",
    " ", "enter", (screen) => assert(screen.includes("No filtering changes")), "esc", "esc"]);
  const beforeLocked = JSON.stringify(manager.getBranch());
  await command.handler("", ctx);
  assert(lockedCheckpoint.includes("LOW_VALUE_STARTUP") && lockedCheckpoint.includes("Turn 1 · Locked"));
  assert(lockedStart.includes("LOW_VALUE_STARTUP") && lockedStart.includes("LOW_VALUE_PROSE"));
  assert(lockedEnd.includes("LOW_VALUE_AFTER_SPLIT") && !/PAYLOAD|LOW_VALUE_STARTUP_OUTPUT|USEFUL_AGENT/.test(lockedEnd));
  assert.equal(JSON.stringify(manager.getBranch()), beforeLocked);

  const completed = await compact([split, write, useful, usefulAgent], tail, "manual",
    { read: new Set(["kept.ts"]), written: new Set(["aside-only.ts"]), edited: new Set() });
  assert(completed.summary.includes("LOW_VALUE_AFTER_SPLIT") && !completed.details.filteredTurnIds);
  console.log("== Live checkpoint: exact rendered rows, pruning across spans, retained reads and isolated drafts ==");
  // At this width no checkpoint line wraps. Compare the actual document, not
  // the editor's own heading, hints or padding, with the persisted summaries.
  const snapshots = {};
  const capture = (name) => (screen) => {
    const lines = screen.split("\n"), dividers = lines.flatMap((line, i) => line.startsWith("├") ? [i] : []);
    snapshots[name] = lines.slice(dividers[0] + 1, dividers[1]).map((line) => line.slice(2, -2).trimEnd()).join("\n").trimEnd();
  };
  const displayed = (summary) => summary.split("\n").map((line) => line.trimEnd()).join("\n");
  ctx.ui.custom = interact(["c", "home", "x", capture("initial"), "]", "down", "x", capture("pruned"),
    " ", capture("restored"), "esc", "esc"], 80, 1200);
  await command.handler("", ctx);
  assert.equal(snapshots.initial, displayed(completed.summary));
  assert.equal(snapshots.restored, snapshots.initial);
  assert.equal(manager.getLeafId(), completed.id);
  ctx.ui.custom = interact(["z", "right", "down", " ", " ", "enter", (screen) => assert(screen.includes("LOW_VALUE_STARTUP")),
    "end", (screen) => { assert(screen.includes("LOW_VALUE_AFTER_SPLIT")); assert(screen.includes("LOW_VALUE_STARTUP_OUTPUT")); },
    "esc", "enter", "home", "enter"]);
  await command.handler("", ctx);
  const filteredRevision = manager.getBranch().at(-1), filteredHead = filteredRevision.id;
  assert.equal(filteredRevision.customType, FILTER_REVISION_ENTRY);
  assert.equal(filteredRevision.data.compactionId, completed.id);
  assert.deepEqual(filteredRevision.data.filteredTurnIds, [first]);
  assert.equal(snapshots.pruned, displayed(filteredRevision.data.summary));
  assert.deepEqual(completed.details.expansionTargets.map(t => t.handle), ["Tool1", "Tool2", "Tool3"]);
  assert.deepEqual(filteredRevision.data.expansionTargets.map(t => t.handle), ["Tool3"], "pruning cannot retarget earlier handles");
  const expand = (text) => ext.tools.context_expand.execute("filter-check", { text }, undefined, undefined, ctx);
  assert((await expand("Tool1")).isError, "pruned calls cannot be expanded by number");
  assert((await expand("[Tool3]")).content[0].text.includes("kept.ts"));
  assert(!snapshots.pruned.includes("RECENT_TAIL"));
  ctx.ui.custom = interact(["c", " ", "]", "x", "r", "esc", "r", "enter"]);
  await command.handler("", ctx);
  assert.deepEqual(manager.getLeafEntry().data.filteredTurnIds, [useful], "reviewing from the checkpoint can save a restore and a prune");
  manager.branch(filteredHead);
  assert(!summary().includes("LOW_VALUE_PROSE") && !summary().includes("LOW_VALUE_AFTER_SPLIT") && !summary().includes("aside-only.ts"));
  assert(summary().includes("LOW_VALUE_STARTUP_OUTPUT") && summary().includes('filtered-turn="true"'), "explicit read retention survives turn pruning");
  assert(summary().includes("USEFUL_USER") && summary().includes("USEFUL_AGENT") && summary().includes("kept.ts"));
  assert.equal(summary().split(FILTER_MARKER).length - 1, 2, "one explanation plus one positioned marker across spans");
  assert(manager.getEntry(completed.id).summary.includes("LOW_VALUE_AFTER_SPLIT"), "saved checkpoint is not rewritten");
  assert.deepEqual(completed.details.readRetention, older.details.readRetention);
  assert.deepEqual(completed.details.readFiles, ["ASIDE.md", "kept.ts"]);
  assert.deepEqual(completed.details.modifiedFiles, ["aside-only.ts"]);
  assert(ext.handlers.before_agent_start({}, ctx).message.content.includes(FILTER_EXPLANATION));

  // Changing the active branch or session while reviewing must invalidate the draft.
  const untouched = JSON.stringify(manager.getBranch());
  let currentSession = manager;
  const switchedContext = { ...ctx, get sessionManager() { return currentSession; } };
  for (const change of [() => manager.branch(older.id), () => { currentSession = SessionManager.inMemory(cwd); }]) {
    await edit([" ", "enter", change, "enter"], switchedContext);
    assert.match(notices.pop()[0], /Session\/checkpoint changed/);
    assert.equal(manager.getLeafId(), currentSession === manager ? older.id : filteredHead);
    manager.branch(filteredHead);
    assert.equal(JSON.stringify(manager.getBranch()), untouched);
  }

  console.log("== Standalone revisions: persistence, cancellation, raw recovery and subsequent compactions ==");
  const originalTail = project().filter((m) => !isCheckpoint(m));
  for (const actions of [["esc"], [" ", "enter", "esc", "esc", "y"]]) {
    const before = JSON.stringify(manager.getBranch()); await edit(actions); assert.equal(JSON.stringify(manager.getBranch()), before);
  }
  ctx.ui.custom = async () => { throw new Error("UI failed"); };
  await ext.commands["filter-turns"].handler("", ctx); assert.equal(JSON.stringify(manager.getBranch()), untouched);
  manager.branch(filteredHead);
  const priorProjection = summary();
  await edit([" ", "enter", (screen) => assert(screen.includes("Restore: turn")), "enter"]);
  const restoredHead = manager.getLeafId();
  const lastPoint = () => manager.getBranch().findLast((e) => e.customType === "transparent-compact:restore-point");
  const beforeRestore = lastPoint();
  assert.equal(beforeRestore.parentId, filteredHead, "successive edits bookmark the exact prior revision");
  manager.branch(beforeRestore.id);
  assert.equal(summary(), priorProjection);
  manager.branch(restoredHead);
  assert(summary().includes("LOW_VALUE_STARTUP_OUTPUT") && summary().includes("aside-only.ts"));
  assert(!summary().includes(FILTER_EXPLANATION));
  assert.deepEqual(project().filter((m) => !isCheckpoint(m)), originalTail);
  const compactions = manager.getBranch().filter((e) => e.type === "compaction").length;
  const beforeNoOp = manager.getLeafId(); await edit(["enter", "enter"]); assert.equal(manager.getLeafId(), beforeNoOp);
  assert.equal(manager.getBranch().filter((e) => e.type === "compaction").length, compactions);
  manager.branch(filteredHead);
  ext = load(factory, ref);
  const next = manager.appendMessage(user("NEXT_TAIL"));
  const later = await compact([tail], next, "threshold");
  assert.deepEqual(later.details.filteredTurnIds, [first]);
  assert(!later.summary.includes("LOW_VALUE_PROSE") && later.summary.includes("LOW_VALUE_STARTUP_OUTPUT"));
  const file = path.join(root, "filtered-session.jsonl"); saveSession(manager, file);
  // The first compaction ran after RECENT_TAIL was entered but cut halfway
  // through the first turn. All three prompts belong to that first group,
  // even though their canonical rows are distributed over three spans.
  await edit(["z", "/", "aside-only.ts", "enter", "left", "x", "enter", "enter"]);
  const groupEdit = manager.getBranch().at(-1);
  assert.equal(groupEdit.customType, FILTER_REVISION_ENTRY);
  assert.deepEqual(groupEdit.data.filteredTurnIds, [first, useful, tail]);
  assert(manager.getLabel(lastPoint().id).includes("2 turns"), "count changes, not the already pruned turn");
  assert.notEqual(manager.getLabel(lastPoint().id), manager.getLabel(beforeRestore.id));
  assert(!summary().includes("USEFUL_USER") && summary().includes("LOW_VALUE_STARTUP_OUTPUT"));
  manager.branch(later.id);
  const reopened = SessionManager.open(file), resumed = load(factory, { current: reopened });
  assert.equal(reopened.getLabel(beforeRestore.id), manager.getLabel(beforeRestore.id));
  reopened.branch(beforeRestore.id);
  assert.equal(project(resumed, reopened).find(isCheckpoint).content, priorProjection);
  reopened.branch(later.id);
  assert(project(resumed, reopened).find(isCheckpoint).content.includes("LOW_VALUE_STARTUP_OUTPUT"));
  const recovered = await searchTool(resumed, { ...ctx, sessionManager: reopened }, "show_entry", { id: read });
  assert(JSON.stringify(recovered).includes("LOW_VALUE_STARTUP_OUTPUT"));
  manager.branch(older.id); assert(!ext.handlers.before_agent_start({}, ctx).message.content.includes(FILTER_EXPLANATION));
  manager.branch(restoredHead);
  const restoredNext = manager.appendMessage(user("RESTORED_NEXT_TAIL"));
  const restoredLater = await compact([tail], restoredNext);
  assert(!restoredLater.details.filteredTurnIds && restoredLater.summary.includes("LOW_VALUE_STARTUP_OUTPUT"));

  console.log("== Text-only modes: split turns, read suppression, persistence and restoration ==");
  manager.branch(restoredHead);
  await edit([" ", "enter", "end", (screen) => {
    assert(screen.includes("LOW_VALUE_AFTER_SPLIT"));
    assert(!screen.includes("LOW_VALUE_STARTUP_OUTPUT") && !screen.includes("aside-only.ts"));
  }, "enter"]);
  const proseOnly = manager.getBranch().at(-1);
  assert.deepEqual(proseOnly.data.textModes, { [first]: "prose-only" });
  assert(!proseOnly.data.fidelity && !proseOnly.data.slots);
  assert(summary().includes("LOW_VALUE_STARTUP") && summary().includes("LOW_VALUE_PROSE") && summary().includes("LOW_VALUE_AFTER_SPLIT"));
  assert(!summary().includes("LOW_VALUE_STARTUP_OUTPUT") && !summary().includes("ASIDE.md") && !summary().includes("aside-only.ts"));
  assert(summary().includes("USEFUL_AGENT") && summary().includes("kept.ts"), "other turns retain their tool signatures");
  const toolTarget = (entryId) => proseOnly.data.expansionTargets.some((target) => target.source.kind === "tool" && target.source.entryId === entryId);
  assert(toolTarget(usefulAgent), "surviving signatures keep their expansion targets");
  assert(!toolTarget(split) && !toolTarget(call), "removed signatures have no visible expansion target");
  await edit([" ", "f", "enter", (screen) => {
    assert(screen.includes("LOW_VALUE_STARTUP") && !screen.includes("LOW_VALUE_PROSE"));
  }, "enter"]);
  const userOnly = manager.getBranch().at(-1);
  assert.deepEqual(userOnly.data.textModes, { [first]: "user-only" });
  assert(summary().includes("[User]: LOW_VALUE_STARTUP"));
  assert(!summary().includes("LOW_VALUE_PROSE") && !summary().includes("LOW_VALUE_AFTER_SPLIT") && !summary().includes("LOW_VALUE_STARTUP_OUTPUT"));
  assert.deepEqual(project().filter((m) => !isCheckpoint(m)), originalTail);
  ctx.ui.custom = interact(["f", "enter", "enter"]); // FIRST -> LATEST
  await ext.commands["retain-reads"].handler("", ctx);
  assert.notEqual(manager.getLeafId(), userOnly.id);
  assert.deepEqual(manager.getBranch().at(-1).data.textModes, userOnly.data.textModes, "read-retention revisions preserve text modes");
  assert(!summary().includes("LOW_VALUE_STARTUP_OUTPUT"), "text-only turns still suppress selected reads");
  manager.branch(userOnly.id);
  const nextTextTail = manager.appendMessage(user("TEXT_MODE_NEXT_TAIL"));
  const textCheckpoint = await compact([tail], nextTextTail);
  assert.deepEqual(textCheckpoint.details.textModes, userOnly.data.textModes);
  assert(textCheckpoint.summary.includes("[User]: LOW_VALUE_STARTUP") && !textCheckpoint.summary.includes("LOW_VALUE_AFTER_SPLIT"));
  const textFile = path.join(root, "text-only-session.jsonl");
  saveSession(manager, textFile);
  const reopenedText = SessionManager.open(textFile), resumedText = load(factory, { current: reopenedText });
  assert.equal(project(resumedText, reopenedText).find(isCheckpoint).content, summary());
  await edit(["enter", "enter"]);
  assert.equal(manager.getLeafId(), textCheckpoint.id, "reopening the picker does not reset a saved text mode");
  await edit(["f", "f", "enter", "enter"]);
  assert(!manager.getBranch().at(-1).data.textModes, "clearing the last text mode does not fall back to the compaction's mode");
  assert(summary().includes("LOW_VALUE_AFTER_SPLIT") && summary().includes("LOW_VALUE_STARTUP_OUTPUT") && summary().includes("aside-only.ts"));

  console.log("== FULL PROSE: selective eligibility, protected text, context budget and inherited revisions ==");
  const proseManager = SessionManager.inMemory(cwd), proseExt = load(factory, { current: proseManager });
  const proseCtx = { ...ctx, sessionManager: proseManager, model: { ...ctx.model, contextWindow: 100000 },
    ui: { notify: (...args) => notices.push(args) } };
  proseManager.appendCustomEntry("transparent-compact:settings", { maxUserPromptChars: 256, maxAssistantProseChars: 320, capMode: "off" });
  const userLong = "LONG_USER_PROSE " + "u".repeat(1500) + " USER_END";
  const assistantLong = "LONG_ASSISTANT_PROSE " + "a".repeat(1700) + " ASSISTANT_END";
  const longUser = proseManager.appendMessage(user(userLong));
  const assistantOnly = proseManager.appendMessage(user("ASSISTANT_ONLY_TRUNCATION"));
  const longAssistant = proseManager.appendMessage(assistant([text(assistantLong), toolCall("bash", { command: "printf compact-stub" }, "prose-bash")], "toolUse"));
  const proseResult = proseManager.appendMessage({ role: "toolResult", toolCallId: "prose-bash", toolName: "bash",
    content: [text("FULL_TOOL_OUTPUT is not prose")], isError: false, timestamp: 0 });
  const short = proseManager.appendMessage(user("SHORT_UNMARKED_TURN"));
  const proseTail = proseManager.appendMessage(user("NEW_PROSE_TAIL"));
  const saveProseCheckpoint = async (ids, kept) => {
    const { compaction: c } = await prepare(proseExt, proseCtx, proseManager, ids, kept);
    return proseManager.appendCompaction(c.summary, kept, c.tokensBefore, c.details, true);
  };
  const baselineProse = await saveProseCheckpoint([longUser, assistantOnly, longAssistant, proseResult, short], proseTail);
  const proseSummary = (extension = proseExt, session = proseManager) => {
    const messages = session.buildSessionContext().messages;
    return extension.handlers.context_with_system({ messages }, { ...proseCtx, sessionManager: session }).messages.find(isCheckpoint).content;
  };
  assert(!proseSummary().includes("USER_END") && !proseSummary().includes("ASSISTANT_END"));
  await edit([(screen) => {
    assert(screen.split("\n").some((line) => line.includes("* LONG_USER_PROSE")));
    assert(screen.split("\n").some((line) => line.includes("* ASSISTANT_ONLY_TRUNCATION")));
    assert(!screen.includes("* SHORT_UNMARKED_TURN") && !screen.includes("* NEW_PROSE_TAIL"));
    assert(screen.includes("* Truncated prose"), "the star has an explanation outside the turns");
  }, "down", "down", "f", (screen) => {
    assert(screen.split("\n").some((line) => line.includes("PROSE+TOOLS") && line.includes("SHORT_UNMARKED_TURN")));
  }, "esc", "y"], proseCtx, proseExt);
  assert.equal(proseManager.getLeafId(), baselineProse);
  await edit(["f", "enter", "enter"], { ...proseCtx, model: { ...proseCtx.model, contextWindow: 4200, maxTokens: 1 } }, proseExt);
  assert.equal(proseManager.getLeafId(), baselineProse, "restoring prose that cannot fit must not save a revision");
  assert(notices.at(-1)[0].includes("Protected turn context needs"));
  await edit(["f", "down", "f", "enter", "enter"], proseCtx, proseExt);
  const protectedRevision = proseManager.getBranch().at(-1);
  assert.deepEqual(protectedRevision.data.fullProseTurnIds, [longUser, assistantOnly]);
  assert(!protectedRevision.data.fidelity && !protectedRevision.data.slots, "restored prose is not native replay");
  assert(proseSummary().includes(userLong) && proseSummary().includes(assistantLong));
  assert(proseSummary().includes('bash "printf compact-stub"') && !proseSummary().includes("FULL_TOOL_OUTPUT"));
  const proseSessionFile = path.join(root, "full-prose-session.jsonl");
  saveSession(proseManager, proseSessionFile);
  const reopenedProse = SessionManager.open(proseSessionFile);
  assert(proseSummary(load(factory, { current: reopenedProse }), reopenedProse).includes(assistantLong));

  proseManager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "on", budget: { unit: "chars", value: 700 } });
  const laterProseTail = proseManager.appendMessage(user("LATER_PROSE_TAIL"));
  const cappedProse = await saveProseCheckpoint([proseTail], laterProseTail);
  assert.deepEqual(proseManager.getEntry(cappedProse).details.fullProseTurnIds, [longUser, assistantOnly]);
  assert(proseSummary().includes(userLong) && proseSummary().includes(assistantLong), "the overall cap cannot shorten restored prose");
  assert(!proseSummary().includes("SHORT_UNMARKED_TURN"), "the overall cap still trims ordinary turns");
  proseCtx.ui.custom = interact(["c", "home", capture("capped"), "esc", "esc"], 90, 2000);
  await proseExt.commands["filter-turns"].handler("", proseCtx);
  assert.equal(snapshots.capped, displayed(proseManager.getEntry(cappedProse).summary), "preview respects prose protection and the overall cap");
  await edit(["enter", "enter"], proseCtx, proseExt);
  assert.equal(proseManager.getLeafId(), cappedProse, "reopening retained FULL PROSE does not write a revision");
  await edit([" ", " ", "enter", "enter"], proseCtx, proseExt);
  assert.deepEqual(proseManager.getBranch().at(-1).data.fullProseTurnIds, [assistantOnly]);
  assert(!proseSummary().includes("USER_END") && proseSummary().includes(assistantLong));
  proseManager.branch(baselineProse);
  assert(!proseSummary().includes("USER_END") && !proseSummary().includes("ASSISTANT_END"), "rewinding leaves the original truncated checkpoint intact");

  console.log("== Large prompts: interactive decisions, queued delivery and checkpoint inheritance ==");
  const prompts = SessionManager.inMemory(cwd), promptRef = { current: prompts,
    settings: { transparentCompact: { maxUserPromptChars: 256, maxAssistantProseChars: 320, capMode: "off" } } };
  const promptExt = load(factory, promptRef);
  let dialogs = 0, answer = 1;
  const promptCtx = { ...proseCtx, sessionManager: prompts, ui: { ...proseCtx.ui,
    custom: async (build) => { dialogs++; return interact([...Array(answer).fill("down"), "enter"])(build); } } };
  const input = (value, extra = {}, context = promptCtx) => promptExt.handlers.input({ text: value, source: "interactive", ...extra }, context);
  const deliver = (value) => {
    const message = user([text(value)], Date.now());
    promptExt.handlers.message_end({ message }, promptCtx);
    return prompts.appendMessage(message);
  };
  await input("a".repeat(256));
  await input(userLong, { source: "extension" });
  await input(userLong, { source: "rpc" });
  await input(userLong, {}, { ...promptCtx, mode: "rpc" });
  await input(userLong, {}, { ...promptCtx, hasUI: false });
  await input("/fl " + userLong);
  promptRef.settings.transparentCompact.maxUserPromptChars = 0;
  await input(userLong);
  promptRef.settings.transparentCompact.maxUserPromptChars = 256;
  assert.equal(dialogs, 0);
  await input(userLong, { streamingBehavior: "followUp" });
  answer = 0;
  await input(userLong, { streamingBehavior: "steer" });
  const ordinary = deliver(userLong), protectedId = deliver(userLong);
  const reply = prompts.appendMessage(assistant([text(assistantLong)]));
  answer = 2;
  await input(userLong);
  const muted = deliver(userLong);
  await input(userLong);
  assert.equal(dialogs, 3, "disabling warnings takes effect immediately");
  const boundary = deliver("Recent");
  const resumedPrompts = load(factory, promptRef);
  const advance = async (ids, kept) => {
    const { compaction: c } = await prepare(resumedPrompts, promptCtx, prompts, ids, kept, "threshold");
    prompts.appendCompaction(c.summary, kept, c.tokensBefore, c.details, true);
    return c;
  };
  const beforePin = await advance([ordinary], protectedId);
  assert(!beforePin.details.fullProseTurnIds && !beforePin.summary.includes("USER_END"));
  const pinned = await advance([protectedId], reply);
  assert.deepEqual(pinned.details.fullProseTurnIds, [protectedId], "pin applies even when the reply remains in the tail");
  assert(pinned.summary.includes(userLong));
  const afterPin = await advance([reply, muted], boundary);
  assert(afterPin.summary.includes(assistantLong));
  assert.equal(afterPin.summary.split("USER_END").length, 2, "only one copy of the repeated prompt is protected");
  await edit(["down", " ", " ", "enter", "enter"], promptCtx, resumedPrompts);
  const unpinned = await advance([boundary], deliver("Next"));
  assert(!unpinned.details.fullProseTurnIds && !unpinned.summary.includes("USER_END"), "a later filter edit supersedes the send-time choice");

  console.log("== Pre-flags: idle submission, pending cancellation, automatic application and keep overrides ==");
  const asideManager = SessionManager.inMemory(cwd), asideRef = { current: asideManager };
  const asideExt = load(factory, asideRef);
  const asideCtx = { ...ctx, sessionManager: asideManager, ui: { notify: (...args) => notices.push(args) } };
  asideManager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: 80000 } });
  const appendUser = (value, source = "interactive") => {
    asideExt.handlers.input({ text: value, source }, asideCtx);
    const message = user(value, Date.now()); asideExt.handlers.message_end({ message }, asideCtx);
    return asideManager.appendMessage(message);
  };
  asideRef.sendUserMessage = (content) => appendUser(content, "extension");
  const noMessageLeaf = asideManager.getLeafId();
  assert(!asideExt.commands.aside);
  const flag = asideExt.commands.fl;
  await flag.handler("", asideCtx); assert.equal(notices.at(-1)[0], "Usage: /fl <message>");
  await flag.handler("busy", { ...asideCtx, isIdle: () => false });
  await flag.handler("queued", { ...asideCtx, hasPendingMessages: () => true });
  assert.equal(asideManager.getLeafId(), noMessageLeaf);
  await flag.handler("PREFLAGGED_USER", asideCtx);
  const asideUser = asideManager.getLeafId();
  assert.deepEqual([...preflaggedTurns(asideManager.getBranch())], [asideUser]);
  const asideAgent = asideManager.appendMessage(assistant([text("PREFLAGGED_AGENT"), toolCall("read", { path: "ASIDE.md" }, "preflag-read")], "toolUse"));
  const asideRead = asideManager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "preflag-read", isError: false, content: [text("PREFLAGGED_READ_OUTPUT")], timestamp: 0 });
  const asideTail = appendUser("ORDINARY_TAIL");
  const runAside = (ids, kept, reason = "threshold") => prepare(asideExt, asideCtx, asideManager, ids, kept, reason,
    { read: new Set(["ASIDE.md"]), written: new Set(), edited: new Set() });
  const persistAside = (c) => asideManager.appendCompaction(c.summary, c.firstKeptEntryId, c.tokensBefore, c.details, true);
  // DEPRECATED autoFilter compatibility fixtures. TODO(1.x.x): remove these
  // three legacy settings/history writes. They cannot disable an explicit /fl request.
  asideRef.settings = { transparentCompact: { autoFilter: false } };
  asideManager.appendCustomEntry("transparent-compact:auto-filter", { enabled: false });
  asideManager.appendCustomEntry("transparent-compact:settings", { autoFilter: false });
  for (const reason of ["manual", "threshold", "overflow"]) {
    const automatic = (await runAside([asideUser, asideAgent, asideRead], asideTail, reason)).compaction;
    assert.deepEqual(automatic.details.filteredTurnIds, [asideUser], `${reason} prunes eligible pre-flags without an opt-in`);
    assert(!automatic.summary.includes("PREFLAGGED_AGENT") && !automatic.summary.includes("PREFLAGGED_USER"));
    assert(automatic.summary.includes("PREFLAGGED_READ_OUTPUT"), "explicitly retained reads survive aside pruning");
  }
  const policyLeaf = asideManager.getLeafId();
  for (const reason of ["manual", "threshold", "overflow"]) {
    const locked = SessionManager.inMemory(cwd), lockedExt = load(factory, { current: locked });
    locked.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: 80000 } });
    const earlier = locked.appendMessage(user("EARLIER_TASK"));
    locked.appendCustomEntry(PREFLAG_ENTRY, { timestamp: 123 });
    const flagged = locked.appendMessage(user("LOCKED_ASIDE_CONTENT", 123));
    const agent = locked.appendMessage(assistant([text("LOCKED_ASIDE_RESPONSE")]));
    const recent = locked.appendMessage(user("RECENT_BOUNDARY"));
    const lockedCtx = { ...asideCtx, sessionManager: locked, ui: { notify() {}, custom: noPicker } };
    const first = (await prepare(lockedExt, lockedCtx, locked, [earlier], flagged, reason)).compaction;
    assert(!first.details.filteredTurnIds, `${reason} leaves a wholly retained aside pending`);
    locked.appendCompaction(first.summary, flagged, first.tokensBefore, first.details, true);
    assert(JSON.stringify(locked.buildSessionContext()).includes("LOCKED_ASIDE_CONTENT"));
    const next = (await prepare(lockedExt, lockedCtx, locked, [flagged, agent], recent, reason)).compaction;
    assert.deepEqual(next.details.filteredTurnIds, [flagged], `${reason} prunes the aside once the boundary advances`);
    assert(!next.summary.includes("LOCKED_ASIDE_CONTENT") && !next.summary.includes("LOCKED_ASIDE_RESPONSE"));
    assert.equal(locked.getEntry(flagged).message.content, "LOCKED_ASIDE_CONTENT", "raw history remains recoverable");
  }
  const splitAside = (await runAside([asideUser], asideAgent)).compaction, splitAsideId = persistAside(splitAside);
  assert(!splitAside.details.filteredTurnIds, "never strip half a turn from the recent tail");
  await edit([" ", "enter", "enter"], asideCtx, asideExt);
  assert.deepEqual(asideManager.getBranch().at(-1).data.keptAsideTurnIds, [asideUser]);
  assert.equal(asideManager.getEntry(splitAsideId).firstKeptEntryId, asideAgent);
  asideManager.branch(splitAsideId);
  asideCtx.ui.custom = noPicker;
  for (const reason of ["manual", "threshold", "overflow"]) {
    const automatic = (await runAside([asideAgent, asideRead], asideTail, reason)).compaction;
    assert.deepEqual(automatic.details.filteredTurnIds, [asideUser]);
    assert(!automatic.summary.includes("PREFLAGGED_AGENT") && !automatic.summary.includes("PREFLAGGED_USER"));
    assert(automatic.summary.includes("PREFLAGGED_READ_OUTPUT"), "automatic turn pruning also preserves explicitly retained reads");
    const id = persistAside(automatic);
    asideExt.handlers.session_compact({ compactionEntry: asideManager.getEntry(id), willRetry: true }, asideCtx);
    assert(asideManager.getBranch().at(-1).content.includes(FILTER_EXPLANATION));
    asideManager.branch(splitAsideId);
  }
  await edit([" ", "enter", (screen) => assert(screen.includes("Cancel pre-flag")), "enter"], asideCtx, asideExt);
  const kept = (await runAside([asideAgent, asideRead], asideTail)).compaction; persistAside(kept);
  assert(!kept.details.filteredTurnIds && kept.summary.includes("PREFLAGGED_READ_OUTPUT"));
  await edit([" ", " ", "enter", "enter"], asideCtx, asideExt);
  const prunedAsideHead = asideManager.getLeafId();
  assert.deepEqual(asideManager.getBranch().at(-1).data.filteredTurnIds, [asideUser]);
  assert.deepEqual(asideManager.getBranch().at(-1).data.keptAsideTurnIds, []);
  const secondTail = appendUser("SECOND_TAIL");
  const repeated = (await runAside([asideTail], secondTail, "manual")).compaction; persistAside(repeated);
  assert.deepEqual(repeated.details.filteredTurnIds, [asideUser], "subsequent manual compaction preserves existing pruning");
  await edit([" ", "enter", "enter"], asideCtx, asideExt);
  const thirdTail = appendUser("THIRD_TAIL");
  const restored = (await runAside([secondTail], thirdTail, "overflow")).compaction; persistAside(restored);
  assert(!restored.details.filteredTurnIds && restored.summary.includes("PREFLAGGED_AGENT"));
  assert.deepEqual(restored.details.keptAsideTurnIds, [asideUser]);
  const asideFile = path.join(root, "aside-resume.jsonl"); saveSession(asideManager, asideFile);
  const reopenedAside = SessionManager.open(asideFile);
  assert.deepEqual(reopenedAside.getBranch().at(-1).details.keptAsideTurnIds, [asideUser]);
  asideManager.branch(prunedAsideHead);
  assert.deepEqual(asideManager.getBranch().at(-1).data.filteredTurnIds, [asideUser]);
  asideManager.branch(policyLeaf);
  assert.deepEqual((await runAside([asideUser, asideAgent, asideRead], asideTail, "manual")).compaction.details.filteredTurnIds, [asideUser],
    "branch navigation never restores the removed opt-out policy");
  asideRef.sendUserMessage = (content) => asideExt.handlers.input({ text: content, source: "extension" }, asideCtx);
  await asideExt.commands.fl.handler("UNSENT_ASIDE", asideCtx);
  assert(!preflaggedTurns(asideManager.getBranch()).has(appendUser("AFTER_FAILED_ASIDE")));
  const flagsBefore = [...preflaggedTurns(asideManager.getBranch())];
  asideManager.appendCustomEntry(PREFLAG_ENTRY, { timestamp: -1 }); appendUser("AFTER_ORPHANED_FLAG");
  assert.deepEqual([...preflaggedTurns(asideManager.getBranch())], flagsBefore);

  // Canonical filtering preserves tool indices and raw ownership under edits.
  const spans = [{ lines: ["[User]: aside", "[Tools]: read", "[User]: kept", "[Tools]: bash"], turnIds: ["a", "a", "b", "b"],
    tools: { version: 2, lines: [{ index: 1, calls: [], mergeable: true }, { index: 3, calls: [], mergeable: true }] } },
    { lines: ["[Assistant]: continuation"], turnIds: ["a"] }];
  const beforeSpans = JSON.stringify(spans), filtered = filterSpans(spans, new Set(["a"]));
  assert.deepEqual(filtered.map((s) => s.lines), [[FILTER_MARKER, "[User]: kept", "[Tools]: bash"], []]);
  assert.deepEqual(filtered[0].tools.lines.map((r) => r.index), [2]); assert.equal(JSON.stringify(spans), beforeSpans);
  assert.deepEqual(capSpans(filtered, 0).lines, [[FILTER_MARKER], []]);
  const duplicates = SessionManager.inMemory(cwd);
  duplicates.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: 80000 } });
  const da = duplicates.appendMessage(user("identical")), aa = duplicates.appendMessage(assistant([text("identical response")]));
  const db = duplicates.appendMessage(user("identical")); duplicates.appendMessage(assistant([text("identical response")]));
  const dt = duplicates.appendMessage(user("duplicate tail")); duplicates.appendContextEdit(aa, { content: [text("explicit replacement")] });
  const projected = buildSessionProjection(duplicates.getBranch()).entries;
  const replacementResult = await ext.handlers.session_before_compact({ reason: "manual", branchEntries: duplicates.getBranch(),
    preparation: { messagesToSummarize: projected.slice(0, projected.findIndex((e) => e.sourceEntry.id === dt)).flatMap((e) => e.messages),
      turnPrefixMessages: [], firstKeptEntryId: dt, tokensBefore: 10000, fileOps: { read: new Set(), edited: new Set(), written: new Set() } } }, { ...ctx, sessionManager: duplicates });
  assert(replacementResult.compaction.summary.includes("explicit replacement"));
  assert.deepEqual(replacementResult.compaction.details.span.turnIds, [da, da, db, db]);

  console.log("== Actual Pi: separate compaction and editing, cancellation, automatic inheritance and provider requests ==");
  const fs = require("node:fs"), scenario = require("./reorientation-fixture.cjs");
  const { ModelRuntime } = await jiti.import("@earendil-works/pi-coding-agent");
  const { AssistantMessageEventStream } = await jiti.import("@earendil-works/pi-ai");
  const runtimeCwd = path.join(root, "filtered-runtime"); fs.mkdirSync(runtimeCwd);
  const runtimeManager = SessionManager.inMemory(runtimeCwd);
  runtimeManager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: 80000 } });
  const asideId = runtimeManager.appendMessage(user("RUNTIME_LOW_VALUE_USER"));
  runtimeManager.appendMessage(assistant([text("RUNTIME_LOW_VALUE_AGENT")]));
  runtimeManager.appendMessage(user("RUNTIME_USEFUL_TASK"));
  for (let i = 0; i < 24; i++) runtimeManager.appendMessage(assistant([text(`KEEP_RUNTIME_${i} ` + "Useful retained context. ".repeat(200))]));
  const runtime = await ModelRuntime.create({ authPath: path.join(runtimeCwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.hasConfiguredAuth = () => true; runtime.getAuth = async () => ({ auth: { apiKey: "test-only-no-network" } });
  runtime.complete = async () => { throw new Error("No model call during compact/filter commands"); };
  const requests = [];
  runtime.streamSimple = (_model, context) => {
    requests.push(structuredClone(context));
    const stream = new AssistantMessageEventStream(), message = assistant([text("Done.")]);
    stream.push({ type: "done", reason: "stop", message }); stream.end(message); return stream;
  };
  const model = { id: "stub-model", provider: "stub", api: "test", name: "Test", baseUrl: "http://127.0.0.1:1/never",
    reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await scenario.createSession({ jiti, piRoot, cwd: runtimeCwd, manager: runtimeManager, runtime, model });
  try {
    let pickerCalls = 0, draft;
    const runtimeUi = { notify() {}, setEditorText(value) { draft = value; }, custom: async (factory) => {
      pickerCalls++;
      assert(runtimeManager.getBranch().some((e) => e.type === "compaction"), "real Pi saved the checkpoint before opening controls");
      assert(session.isIdle, "compaction is no longer busy");
      return interact(["esc"])(factory);
    } };
    await session.bindExtensions({ mode: "tui", uiContext: runtimeUi,
      commandContextActions: { navigateTree: (id, options) => session.navigateTree(id, options) } });
    const beforeCompact = runtimeManager.getLeafId();
    await session.prompt("/filter-turns");
    assert.equal(runtimeManager.getLeafId(), beforeCompact, "filtering before compaction leaves the branch untouched");
    await session.compact();
    assert.equal(pickerCalls, 0, "neither an uncompacted session nor ordinary compaction opens the picker");
    const checkpoint = runtimeManager.getBranch().at(-1);
    assert.equal(checkpoint.type, "compaction"); assert(checkpoint.summary.includes("RUNTIME_LOW_VALUE"));
    await session.prompt("/filter-turns");
    assert.equal(pickerCalls, 1); assert.equal(requests.length, 0);
    assert.equal(runtimeManager.getLeafId(), checkpoint.id, "Escape leaves the completed checkpoint unchanged");
    runtimeUi.custom = interact(["e", "x", "enter", "enter", "enter"]);
    await session.prompt("/filter-turns");
    const revision = runtimeManager.getBranch().at(-1);
    assert.equal(revision.data.compactionId, checkpoint.id); assert.deepEqual(revision.data.filteredTurnIds, [asideId]);
    assert.equal(runtimeManager.getBranch().filter((e) => e.type === "compaction").length, 1);
    runtimeUi.custom = interact(["esc"]);
    await session.prompt("/filter-turns");
    assert.equal(runtimeManager.getLeafId(), revision.id);
    // A late failure restoring a pruned turn must leave the last successful
    // revision in force in the real agent request, not just in the picker.
    const append = runtimeManager.appendCustomEntry.bind(runtimeManager);
    let failedRevision;
    runtimeManager.appendCustomEntry = (type, data) => {
      const id = append(type, data);
      if (type === FILTER_REVISION_ENTRY) { failedRevision = id; throw new Error("late revision failure"); }
      return id;
    };
    runtimeUi.custom = interact(["z", " ", "enter", "enter"]);
    try { await session.prompt("/filter-turns"); }
    finally { runtimeManager.appendCustomEntry = append; }
    assert(failedRevision && runtimeManager.getBranch().every((e) => e.id !== failedRevision));
    assert.equal(runtimeManager.getBranch().findLast((e) => e.customType === FILTER_REVISION_ENTRY).id, revision.id);
    await session.prompt("Continue the useful task.");
    assert.equal(requests.length, 1);
    assert(!JSON.stringify(requests[0]).includes("RUNTIME_LOW_VALUE"));
    assert(JSON.stringify(requests[0]).includes("KEEP_RUNTIME_23") && JSON.stringify(requests[0]).includes(FILTER_EXPLANATION));
    const editedLeaf = runtimeManager.getLeafId();
    const { TreeSelectorComponent, initTheme } = await jiti.import("@earendil-works/pi-coding-agent");
    const { KeybindingsManager } = await jiti.import(path.join(piRoot, "dist/core/keybindings.js"));
    const { getKeybindings, setKeybindings } = await jiti.import("@earendil-works/pi-tui");
    const previousKeys = getKeybindings();
    let point;
    try {
      initTheme("dark", false);
      setKeybindings(KeybindingsManager.create(runtimeCwd));
      const tree = new TreeSelectorComponent(runtimeManager.getTree(), editedLeaf, 24,
        (id) => { point = runtimeManager.getEntry(id); }, () => assert.fail("tree selection cancelled"));
      tree.handleInput("\x0c"); // Ctrl-L, labelled entries only
      tree.handleInput("\r");
    } finally { setKeybindings(previousKeys); }
    assert.equal(point.parentId, checkpoint.id);
    assert(runtimeManager.getLabel(point.id).includes("Before /filter-turns"));
    assert(!JSON.stringify(requests[0]).includes(runtimeManager.getLabel(point.id)));
    const back = await session.navigateTree(point.id, { summarize: false });
    assert(!back.cancelled && !back.editorText && !back.summaryEntry);
    assert.equal(runtimeManager.getLeafId(), point.id);
    await session.prompt("Continue without the edit.");
    assert(JSON.stringify(requests.at(-1)).includes("RUNTIME_LOW_VALUE"));
    assert(!JSON.stringify(requests.at(-1)).includes(FILTER_EXPLANATION));
    await session.navigateTree(editedLeaf, { summarize: false });
    assert(runtimeManager.getBranch().some((entry) => entry.id === revision.id));

    let unsubscribe;
    const settled = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { unsubscribe(); reject(new Error("/fl did not settle")); }, 10000);
      unsubscribe = session.subscribe((event) => { if (event.type === "agent_settled") { clearTimeout(timer); unsubscribe(); resolve(); } });
    });
    await session.prompt("/fl RUNTIME_PREFLAGGED_TURN"); await settled;
    const [runtimeAsideId] = preflaggedTurns(runtimeManager.getBranch()); assert(runtimeAsideId);
    assert(JSON.stringify(requests.at(-1)).includes("RUNTIME_PREFLAGGED_TURN"));
    await session.prompt("USEFUL_BOUNDARY_AFTER_ASIDE");
    for (let i = 0; i < 24; i++) runtimeManager.appendMessage(assistant([text(`KEEP_AFTER_ASIDE_${i} ` + "Useful retained context. ".repeat(200))]));
    const lastAssistant = session.agent.state.messages.findLast((m) => m.role === "assistant");
    lastAssistant.usage = { ...lastAssistant.usage, input: 90000, totalTokens: 90000 }; lastAssistant.timestamp = Date.now() + 1000;
    session.setAutoCompactionEnabled(true); runtimeUi.custom = noPicker;
    await session.prompt("CONTINUE_AFTER_AUTO_FILTERING");
    const autoCheckpoint = runtimeManager.getBranch().findLast((e) => e.type === "compaction");
    assert.deepEqual(autoCheckpoint.details.filteredTurnIds, [asideId, runtimeAsideId]);
    assert(!JSON.stringify(requests.at(-1)).includes("RUNTIME_PREFLAGGED_TURN"));
    const count = runtimeManager.getBranch().filter((e) => e.type === "compaction").length, requestsBefore = requests.length;
    runtimeUi.custom = interact(["z", " ", "down", "down", "down", "down", " ", "enter", "enter"]);
    await session.prompt("/filter-turns");
    assert.deepEqual(runtimeManager.getBranch().at(-1).data.filteredTurnIds, []);
    assert.deepEqual(runtimeManager.getBranch().at(-1).data.keptAsideTurnIds, [runtimeAsideId]);
    assert.equal(requests.length, requestsBefore); assert.equal(runtimeManager.getBranch().filter((e) => e.type === "compaction").length, count);
    await session.prompt("CONTINUE_AFTER_RESTORATION");
    assert(JSON.stringify(requests.at(-1)).includes("RUNTIME_PREFLAGGED_TURN") && JSON.stringify(requests.at(-1)).includes("RUNTIME_LOW_VALUE"));
    assert(!JSON.stringify(requests.at(-1)).includes(FILTER_EXPLANATION));
    runtimeUi.custom = interact(["z", " ", " ", "enter", "enter"]); await session.prompt("/filter-turns");
    const large = "Advance the normal compaction boundary.\n" + "Additional useful task context. ".repeat(500);
    const beforeCancel = requests.length;
    for (const actions of [["esc"], ["down", "down", "down", "enter"]]) {
      draft = undefined;
      runtimeUi.custom = interact(actions);
      await session.prompt(large);
      assert.equal(draft, large);
      assert.equal(requests.length, beforeCancel, "Esc and Go back both restore the draft without dispatch");
    }
    runtimeUi.custom = interact(["down", "enter"]);
    await session.prompt(large);
    assert(requests.at(-1).messages.some((m) => m.role === "user" && m.content[0]?.text === large));
    const largeId = runtimeManager.getBranch().findLast((entry) => entry.message?.role === "user").id;
    await session.compact();
    const afterNormal = runtimeManager.getBranch().findLast((e) => e.type === "compaction");
    assert.deepEqual(afterNormal.details.filteredTurnIds, [asideId]);
    assert.deepEqual(afterNormal.details.keptAsideTurnIds, [runtimeAsideId]);

    session.setAutoCompactionEnabled(false);
    runtimeManager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "warn", budget: { unit: "chars", value: 500 } });
    runtimeManager.appendMessage(user("NEW_CAP_HISTORY"));
    for (let i = 0; i < 24; i++) runtimeManager.appendMessage(assistant([text("New cap history. ".repeat(400))]));
    runtimeManager.appendMessage(user("NEW_CAP_TAIL"));
    const transcript = [], beforeCapped = requests.length;
    const captureBanner = session.subscribe((event) => {
      if (event.type === "compaction_end" && event.result) transcript.push(["banner", runtimeManager.getLeafId()]);
    });
    runtimeUi.select = () => assert.fail("the cap must not open a dialog");
    runtimeUi.setStatus = () => assert.fail("the cap must not set a footer status");
    runtimeUi.notify = (message, level) => {
      if (message.includes("by the size cap")) transcript.push([level, runtimeManager.getLeafId()]);
    };
    runtimeUi.custom = noPicker;
    await session.bindExtensions({ mode: "tui", uiContext: runtimeUi });
    try {
      await session.compact();
      await new Promise((resolve) => setImmediate(resolve));
      const capped = runtimeManager.getLeafEntry();
      assert.equal(capped.type, "compaction");
      assert(capped.summary.includes('trimmed="true"'));
      assert.deepEqual(capped.details.fullProseTurnIds, [largeId]);
      assert(capped.summary.includes(large), "send-time FULL PROSE survives the overall cap");
      assert.deepEqual(transcript, [["banner", capped.id], ["info", capped.id]], "one chat notice after redraw");
      assert.equal(requests.length, beforeCapped);
    } finally { captureBanner(); }
    assert.equal(unexpectedPickerCalls, 0, "manual and automatic compaction never open controls");
  } finally { session.dispose(); }
};
