"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");

module.exports = async function ({ jiti, factory, load, SessionManager, root, makeContext, user, assistant, text, toolCall }) {
  const { sessionEntryToContextMessages } = await jiti.import("@earendil-works/pi-coding-agent");
  const lib = (name) => jiti.import(path.resolve(__dirname, `../extensions/lib/${name}.ts`));
  const { CAP_ENTRY, SETTINGS_ENTRY } = await lib("config");
  const { FILTER_REVISION_ENTRY } = await lib("turn-filter");
  const { READ_RETENTION_ENTRY } = await lib("read-retention");
  const { contextReserve, messageTokens } = await lib("turn-context");
  const enter = "\r", down = "\x1b[B", cancel = "\x1b";
  const kb = { matches: (value, action) => value === ({ confirm: enter, down, cancel })[action.split(".").at(-1)] };
  const theme = { fg: (_color, s) => s, bg: (_color, s) => s, bold: (s) => s };

  function fixture(name) {
    const cwd = path.join(root, name), manager = SessionManager.inMemory(cwd), ext = load(factory, { current: manager });
    const notices = [], capNotices = [];
    const noDialog = () => assert.fail("the cap must not open a dialog");
    const ctx = { ...makeContext(manager, cwd), model: { contextWindow: 100000, maxTokens: 4096 },
      getSystemPrompt: () => "Test system prompt", mode: "tui", hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
      abort: () => assert.fail("A fitting projection must not abort"), ui: { select: noDialog, input: noDialog, notify: (message, level) => {
        notices.push(message);
        if (message.includes("by the size cap")) {
          assert.equal(level, "info");
          capNotices.push(manager.getLeafId());
        }
      } } };
    const cap = (mode, value = 500) => manager.appendCustomEntry(CAP_ENTRY, { mode, budget: { unit: "chars", value } });
    cap("off");
    const add = (body) => manager.appendMessage(user(body));
    const read = (file, body) => [
      manager.appendMessage(assistant([toolCall("read", { path: file }, "read")], "toolUse")),
      manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "read", isError: false, content: [text(body)], timestamp: 0 }),
    ];
    async function edit(command, keys, { confirm = true, beforeConfirm } = {}) {
      const length = manager.getBranch().length, initialNotices = capNotices.length;
      let screen;
      ctx.ui.custom = async (build) => {
        let response, done = false;
        const picker = build({ terminal: { rows: 26 }, requestRender() {} }, theme, kb, (value) => { response = value; done = true; });
        try {
          if (command === "filter-turns") picker.handleInput("z"); // Unfold for per-turn edits.
          for (const key of [...keys, enter]) picker.handleInput(key);
          await new Promise((resolve) => setImmediate(resolve));
          screen = picker.render(132).join("\n");
          assert.equal(capNotices.length, initialNotices, "preview must not report a save");
          beforeConfirm?.();
          if (confirm) picker.handleInput(enter);
          else {
            picker.handleInput(cancel); picker.handleInput(cancel);
            if (command === "filter-turns") picker.handleInput("y");
          }
          assert(done, "the editor closed");
          return response;
        } finally { picker.dispose(); }
      };
      await ext.commands[command].handler("", ctx);
      const added = manager.getBranch().slice(length);
      return { added, revision: added.find((entry) => entry.customType === FILTER_REVISION_ENTRY)?.data,
        warnedAt: capNotices.slice(initialNotices), screen };
    }
    async function compact(ids, tail) {
      const { compaction: c } = await ext.handlers.session_before_compact({ branchEntries: manager.getBranch(), reason: "manual",
        preparation: { messagesToSummarize: ids.flatMap((id) => sessionEntryToContextMessages(manager.getEntry(id))),
          turnPrefixMessages: [], firstKeptEntryId: tail, tokensBefore: 10000 } }, ctx);
      assert(c, notices.at(-1));
      const id = manager.appendCompaction(c.summary, tail, c.tokensBefore, c.details, true);
      ext.handlers.session_compact({ compactionEntry: manager.getEntry(id), reason: "manual", willRetry: false }, ctx);
      await new Promise((resolve) => setImmediate(resolve));
      return { ...c, id };
    }
    return { manager, ctx, ext, notices, capNotices, add, read, cap, edit, compact };
  }

  console.log("== Checkpoint saves: nonblocking cap notices, cancellation, concurrent appends and dictionary cost ==");
  const editors = fixture("editor-cap"), owner = editors.add("Read a file");
  const readOutput = "RETAINED_READ_CONTENT".repeat(90), other = "OTHER_TURN".repeat(140);
  const ids = [owner, ...editors.read("spec.md", readOutput), editors.add(other)];
  await editors.compact(ids, editors.add("Tail"));
  const capHead = editors.cap("warn");
  const warnHead = editors.manager.appendLabelChange(capHead, "My existing bookmark");
  const before = editors.manager.buildSessionContext().messages;
  for (const [command, keys] of [["filter-turns", [" ", " "]], ["retain-reads", [" "]]]) {
    editors.manager.branch(warnHead);
    const { added, revision, warnedAt } = await editors.edit(command, keys);
    const [point, label, saved] = added;
    assert.deepEqual(added.map((entry) => entry.customType ?? entry.type), ["transparent-compact:restore-point", "label", FILTER_REVISION_ENTRY], editors.notices.at(-1));
    assert.equal(point.parentId, warnHead);
    assert.equal(label.targetId, point.id);
    assert.equal(editors.manager.getLabel(capHead), "My existing bookmark");
    assert.equal(editors.manager.getLabel(point.id), label.label);
    assert(label.label.includes(`Before /${command}`) && label.label.includes(command === "filter-turns" ? "1 turn" : "1 file"));
    assert(editors.notices.at(-1).includes(label.label));
    assert.deepEqual(warnedAt, [saved.id], "one notice after the revision is appended");
    assert.deepEqual(editors.manager.buildSessionContext().messages, before, "bookmarks never become messages");
    editors.manager.branch(point.id);
    assert.deepEqual(editors.manager.buildSessionContext().messages, before);
    assert(!editors.manager.getBranch().some((entry) => entry.id === saved.id));
    assert(editors.manager.getEntry(saved.id), "navigating back never removes the edited branch");
    assert(!revision.summary.includes(other));
    if (command === "filter-turns") assert.deepEqual(revision.filteredTurnIds, [owner]);
    else assert(revision.summary.includes(readOutput));

    editors.manager.branch(warnHead);
    const cancelled = await editors.edit(command, keys, { confirm: false });
    assert.deepEqual(cancelled.added, []);
    assert.deepEqual(cancelled.warnedAt, []);
    let concurrent;
    const raced = await editors.edit(command, keys, { beforeConfirm: () => { concurrent = editors.cap("on", 30000); } });
    assert.deepEqual(raced.added.map(({ id }) => id), [concurrent], "a competing cap write invalidates the draft");
    assert.deepEqual(raced.warnedAt, []);
    assert.match(editors.notices.at(-1), /Session\/checkpoint changed/);
  }

  // Pi's append and label operations are separate. If the revision write
  // fails, no labelled restore point should advertise a save that never happened.
  const failed = fixture("failed-edit");
  await failed.compact([failed.add("Original")], failed.add("Tail"));
  const append = failed.manager.appendCustomEntry.bind(failed.manager);
  failed.manager.appendCustomEntry = (type, data) => {
    if (type === FILTER_REVISION_ENTRY) throw new Error("revision write failed");
    return append(type, data);
  };
  const rejected = await failed.edit("filter-turns", ["x"]);
  assert.match(failed.notices.at(-1), /revision write failed/);
  assert(!rejected.revision && !rejected.added.some(({ id }) => failed.manager.getLabel(id)));

  const floor = fixture("dictionary-cap");
  const floorIds = [floor.add("x".repeat(390)), ...floor.read(`docs/${"p".repeat(105)}.md`, "content"), floor.add("Second turn")];
  const floorTail = floor.add("Tail"), saved = await floor.compact(floorIds, floorTail);
  const rows = saved.details.span.lines.reduce((sum, line) => sum + line.length + 1, 0);
  const dictionary = saved.summary.match(/<locations [\s\S]+?<\/locations>/)[0];
  assert(rows < 500 && rows + dictionary.length + 2 > 500, "only the location table pushes the rows over the minimum budget");
  floor.cap("warn");
  const confirmed = await floor.edit("filter-turns", [down, " "]);
  assert.match(confirmed.screen, /Size limit shortened this preview/);
  assert(!confirmed.revision.summary.includes("read @1"));
  assert.deepEqual(confirmed.warnedAt, [confirmed.added.at(-1).id]);
  floor.manager.branch(floorTail);
  floor.cap("warn");
  const compacted = await floor.compact(floorIds, floorTail);
  assert(!compacted.summary.includes("read @1"));
  assert.deepEqual(floor.capNotices, [confirmed.added.at(-1).id, compacted.id]);

  const protectedRead = fixture("protected-cap"), file = "pin.md";
  protectedRead.manager.appendCustomEntry(READ_RETENTION_ENTRY, { defaults: {}, overrides: { [path.join(protectedRead.ctx.cwd, file)]: "first" } });
  const protectedIds = [protectedRead.add("Pin this read"), ...protectedRead.read(file, readOutput)];
  await protectedRead.compact(protectedIds, protectedRead.add("Tail"));
  protectedRead.cap("warn");
  const pinned = await protectedRead.edit("filter-turns", [" ", " "]);
  assert(pinned.revision.summary.includes(readOutput));
  assert.deepEqual(pinned.warnedAt, [], "protected-only excess does not shorten the checkpoint");
  assert(!pinned.revision.summary.includes('trimmed="true"'));

  console.log("== Protected checkpoint saves: preview, save and request use the same context costs ==");
  const budget = fixture("checkpoint-preflight"), { model } = budget.ctx;
  budget.manager.appendCustomEntry(SETTINGS_ENTRY, { maxUserPromptChars: 256 });
  const prompt = budget.add("Long prompt " + "p".repeat(2000));
  const reply = budget.manager.appendMessage(assistant([{ type: "thinking", thinking: "Recorded thinking".repeat(50) }, text("Reply")]));
  const checkpoint = await budget.compact([prompt, reply], budget.add("Tail"));
  const system = { role: "system", content: budget.ctx.getSystemPrompt(), timestamp: 0,
    toolsAdded: Object.values(budget.ext.tools).map(({ name, description, parameters }) => ({ name, description, parameters })) };
  for (const [mode, count] of [["full-prose", 1], ["tools", 2], ["full", 3]]) {
    budget.manager.branch(checkpoint.id);
    model.contextWindow = 100000;
    const actions = Array(count).fill("f");
    const fit = await budget.edit("filter-turns", actions);
    if (mode === "full-prose") assert.deepEqual(fit.revision.fullProseTurnIds, [prompt]);
    else assert.equal(fit.revision.fidelity[prompt], mode);
    const reminder = { ...budget.ext.handlers.before_agent_start({}, budget.ctx).message, role: "custom", timestamp: 0 };
    const input = [system, ...budget.manager.buildSessionContext().messages, reminder];
    const projected = budget.ext.handlers.context_with_system({ messages: input }, budget.ctx).messages;
    const tokens = messageTokens(projected);
    assert.equal(Number(fit.screen.match(/Estimated context: ~([\d,]+) \//)[1].replaceAll(",", "")), tokens);
    budget.manager.branch(checkpoint.id);
    model.contextWindow = tokens + contextReserve(budget.ctx) - 1;
    const over = await budget.edit("filter-turns", actions);
    assert.match(over.screen, /\bOVER 1\b/);
    assert.deepEqual(over.added, [], `${mode} must not save over budget`);
    assert.match(budget.notices.at(-1), /reserved tokens/);
  }
};
