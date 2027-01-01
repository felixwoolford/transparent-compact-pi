"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");

module.exports = async function (h) {
  const { jiti, root, ext, SessionManager, compact, makeContext, assistant, toolCall, text, user, saveSession } = h;
  const { capSpans, commandPreview, renderCommand, renderToolLine } = await jiti.import(path.resolve(__dirname, "../extensions/lib/checkpoint-cap.ts"));
  console.log("== Progressive cap: presentation rungs precede omissions; canonical records stay immutable ==");
  const command = (value, { suffix = "" } = {}) => ({ prefix: "bash ", command: commandPreview(JSON.stringify(value)), suffix });
  const longA = "cat " + "a".repeat(500) + "/OLDER_TARGET";
  const longB = "cat " + "b".repeat(500) + "/NEWER_TARGET";
  const span = (entries) => {
    const lines = [], records = [];
    for (const entry of entries) {
      if (typeof entry === "string") lines.push(entry);
      else {
        records.push({ index: lines.length, calls: entry.calls, mergeable: entry.mergeable ?? true });
        lines.push(renderToolLine(entry.calls));
      }
    }
    return { lines, tools: { version: 2, lines: records } };
  };
  const chars = (spans) => spans.reduce((n, s) => n + s.lines.reduce((m, l) => m + l.length + 1, 0), 0);
  const freeze = (v) => { if (v && typeof v === "object") { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
  const original = freeze([span(["[User]: KEEP_USER", "[Assistant]: KEEP_PROSE", { calls: [command(longA)] }]),
    span([{ calls: [command(longB)] }, "[User]: KEEP_RECENT"])]);
  const pristine = JSON.stringify(original);
  const normal = capSpans(original, chars(original));
  assert.deepEqual(normal.lines, original.map((s) => s.lines));
  assert.deepEqual(normal.tightened, [false, false]);
  assert.deepEqual(normal.trimmed, [false, false]);
  assert.deepEqual(capSpans(original).lines, normal.lines, "cap off restores the normal rendering");

  const mild = capSpans(original, chars(original) - 20);
  assert(mild.lines[0].some((l) => l.includes(renderCommand(commandPreview(JSON.stringify(longA)), 120))));
  assert.equal(mild.lines[1][0], original[1].lines[0], "stop once the older preview alone makes it fit");
  assert.deepEqual(mild.tightened, [true, false]);
  assert.deepEqual(mild.trimmed, [false, false]);
  assert(mild.lines[0].includes("[Assistant]: KEEP_PROSE"));
  const strong = capSpans(original, chars(original) - 100);
  assert(strong.lines[0].some((l) => l.includes(renderCommand(commandPreview(JSON.stringify(longA)), 80))));
  assert(strong.lines[1][0].includes(renderCommand(commandPreview(JSON.stringify(longB)), 120)), "try all 120-char previews before the oldest 80-char preview");
  assert.deepEqual(strong.trimmed, [false, false]);
  assert.equal(JSON.stringify(original), pristine);
  assert.deepEqual(capSpans(original, chars(original) - 20), mild, "a later larger budget does not inherit an 80-char presentation");

  const observed = freeze([span([{ calls: [command(longA, { suffix: ' [unknown] → output: "no buffers"' })] }])]);
  const shortened = capSpans(observed, chars(observed) - 1);
  assert(shortened.lines[0][0].includes('[unknown] → output: "no buffers"'), "never shorten statuses or output observations");
  assert.deepEqual(shortened.trimmed, [false]);

  const adjacent = freeze([span([{ calls: [command("one")] }, { calls: [command("two")] }])]);
  const positions = [];
  const grouped = capSpans(adjacent, chars(adjacent) - 1, undefined, undefined,
    (span, index, text, calls, outputIndex) => positions.push([index, outputIndex]));
  assert.deepEqual(positions, [[0, 0], [1, 0]], "both source rows contribute to the same displayed checkpoint row");
  assert.equal(grouped.lines[0].length, 1);
  assert.equal(grouped.lines[0][0], adjacent[0].lines[0] + "; " + adjacent[0].lines[1].slice("[Tools]: ".length));
  assert.deepEqual(grouped.trimmed, [false]);
  assert.deepEqual(grouped.tightened, [true]);

  const notAdjacent = freeze([span([{ calls: [command("one")], mergeable: false }, { calls: [command("two")] }, "[User]: boundary"])]);
  const noGroup = capSpans(notAdjacent, chars(notAdjacent) - 1);
  assert.deepEqual(noGroup.tightened, [false], "mixed prose/tool messages are not grouped with their successor");
  assert.deepEqual(noGroup.trimmed, [true]);
  const separated = freeze([span([{ calls: [command("one")] }, "[Assistant]: separator", { calls: [command("two")] }])]);
  assert(!capSpans(separated, chars(separated) - 1).lines[0].some((l) => l.includes('"one"; bash "two"')));

  const calls = [command("first"), command("second"), command("last")];
  const batch = freeze([span(["[User]: KEEP", { calls }])]);
  const lastOnly = chars([span(["[User]: KEEP", { calls: [calls[2]] }])]);
  const dropped = capSpans(batch, lastOnly);
  assert.equal(dropped.lines[0][1], renderToolLine([calls[2]]), "destructive fallback removes individual calls, not the entire batch");
  assert.deepEqual(dropped.trimmed, [true]);
  assert(dropped.lines[0].includes("[User]: KEEP"));
  assert(chars(dropped.lines.map((lines) => ({ lines }))) <= lastOnly);

  const legacy = freeze([{ lines: ['[Tools]: bash "legacy long command ' + "x".repeat(300) + '"', "[User]: KEEP"] }]);
  const legacyResult = capSpans(legacy, chars(legacy) - 1);
  assert.deepEqual(legacyResult.tightened, [false], "text-only spans are opaque, not parsed as new tool metadata");
  assert.deepEqual(legacyResult.trimmed, [true]);
  for (const invalid of [
    { version: 99, lines: adjacent[0].tools.lines },
    { version: 2, lines: [{ index: 0, calls: [command("NOT_THE_SOURCE")], mergeable: true }] },
    { version: 2, lines: [adjacent[0].tools.lines[0], adjacent[0].tools.lines[0]] },
  ]) {
    const data = freeze([{ lines: [adjacent[0].lines[0], "[User]: KEEP"], tools: invalid }]);
    assert.deepEqual(capSpans(data, chars(data) - 1).tightened, [false], "malformed/future metadata fails closed");
  }
  const fakeUser = freeze([{ lines: ["[User]: NEVER_PARSE_ME"], tools: { version: 2, lines: [{ index: 0, calls: [command(longA)], mergeable: true }] } }]);
  assert.deepEqual(capSpans(fakeUser, 500).lines, fakeUser.map((s) => s.lines));

  for (const value of ["x".repeat(72) + "😀".repeat(100), "x".repeat(158) + "😀".repeat(100),
    "a\nb \"quote\" \\slash ".repeat(50), "short"])
    for (const max of [160, 120, 80]) {
      const encoded = JSON.stringify(value);
      const preview = renderCommand(commandPreview(encoded), max);
      let end = Math.min(encoded.length, max);
      if (/[\uD800-\uDBFF]/.test(encoded[end - 1])) end--;
      assert.equal(preview, encoded.slice(0, end) + (encoded.length > max ? "…" : ""), "derive only the original prefix at every rung");
      assert(preview.length <= max + 1 && preview.isWellFormed());
      assert(!preview.includes("\n"));
      assert.equal(preview, renderCommand(JSON.parse(JSON.stringify(commandPreview(JSON.stringify(value)))), max));
    }
  const hiddenMiddle = commandPreview(JSON.stringify("A".repeat(2000) + "MIDDLE_NOT_STORED" + "Z".repeat(2000)));
  assert(!JSON.stringify(hiddenMiddle).includes("MIDDLE_NOT_STORED"), "canonical cap records do not duplicate full script source");
  assert(!JSON.stringify(hiddenMiddle).includes("ZZZZ"), "new records do not preserve a command tail");
  assert.deepEqual(capSpans(original, 0).lines, [[], []], "the final fallback still terminates below tiny budgets");

  console.log("== Headless checkpoints reserve the latest input, not the entire turn ==");
  const instruction = "TASK_START " + "a".repeat(9000) + " TASK_END";
  for (const mode of ["print", "json", "rpc", "tui"]) {
    const session = SessionManager.inMemory(root);
    const context = { ...makeContext(session, root), mode, hasUI: mode === "rpc" || mode === "tui" };
    session.appendCustomEntry("transparent-compact:settings", { maxUserPromptChars: 32, maxAssistantProseChars: 0,
      capMode: "on", capBudget: { unit: "chars", value: 10000 } });
    const older = session.appendMessage(user("older ".repeat(1000) + "OLD_END"));
    const task = session.appendMessage(user(instruction));
    const reply = session.appendMessage(assistant([text("REPLY " + "b".repeat(2000))]));
    const tail = session.appendMessage(assistant([text("continuing work")]));
    const checkpoint = await compact(ext, context, [older, task, reply], tail, "threshold");
    assert(!checkpoint.summary.includes("OLD_END"));
    assert.equal(checkpoint.summary.includes(instruction), mode !== "tui", mode);
    assert.equal(checkpoint.summary.includes("REPLY"), mode === "tui", "only the prompt gets priority");
    assert(checkpoint.summary.includes("[User]: older "), "other content can use the remainder");
    const next = session.appendMessage(assistant([text("still working")]));
    const again = await compact(ext, context, [tail], next, "overflow");
    assert.equal(again.summary.includes(instruction), mode !== "tui", "reselect the input in an earlier span");
    const newer = session.appendMessage(user("new task"));
    const changed = await compact(ext, context, [next], newer);
    assert(!changed.summary.includes("TASK_END"), "a newer user message in the verbatim tail releases the old prompt");
  }

  const split = SessionManager.inMemory(root), splitCtx = makeContext(split, root);
  const budget = 10000, head = "SPLIT_TASK".padEnd(budget - 1, "x"), oversized = head + "😀" + "hidden ending";
  split.appendCustomEntry("transparent-compact:settings", { capMode: "warn", capBudget: { unit: "chars", value: budget } });
  const earlier = split.appendMessage(user("DISPLACE_ME")), task = split.appendMessage(user(oversized));
  const tail = split.appendMessage(assistant([text("verbatim tail")]));
  const { compaction: partial } = await ext.handlers.session_before_compact({ branchEntries: split.getBranch(), reason: "overflow",
    signal: new AbortController().signal, preparation: { messagesToSummarize: [split.getEntry(earlier).message],
      turnPrefixMessages: [split.getEntry(task).message], isSplitTurn: true, firstKeptEntryId: tail, tokensBefore: 50000 } }, splitCtx);
  assert(partial.summary.isWellFormed() && partial.summary.includes(head) && !partial.summary.includes("😀"));
  assert(partial.summary.includes('trimmed="true"') && !partial.summary.includes("DISPLACE_ME"));
  assert.equal(partial.details.span.lines[1], `[User]: ${oversized}`);
  split.appendCompaction(partial.summary, tail, partial.tokensBefore, partial.details, true);
  const expanded = await ext.tools.context_expand.execute("headless", { text: "SPLIT_TASK" }, undefined, undefined, splitCtx);
  assert(!expanded.isError && expanded.content[0].text.endsWith(oversized));
  split.appendCustomEntry("transparent-compact:settings", { capMode: "off" });
  const more = split.appendMessage(assistant([text("more work")]));
  assert((await compact(ext, splitCtx, [tail], more)).summary.includes(oversized), "uncapped headless rebuild restores the complete input");

  console.log("== Tool display records contain only bounded presentation ==");
  const displays = SessionManager.inMemory(root);
  displays.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: 80000 } });
  const displayIds = [displays.appendMessage(assistant([
    toolCall("read", { path: "source.ts" }, "read"),
    toolCall("write", { path: "scratch.py", content: "PRIVATE_PAYLOAD_NOT_IN_CAP_RECORDS" }, "write"),
    toolCall("edit", { path: "source.ts", oldText: "PRIVATE_OLD_TEXT", newText: "PRIVATE_NEW_TEXT" }, "edit"),
    toolCall("bash", { command: longA }, "bash"),
  ], "toolUse"))];
  const displayTail = displays.appendMessage(user("Tail"));
  const checkpoint = await compact(ext, makeContext(displays, root), displayIds, displayTail);
  const displayCalls = checkpoint.details.span.tools.lines.flatMap((line) => line.calls);
  assert.equal(displayCalls.length, 4);
  for (const call of displayCalls) {
    assert(Object.keys(call).every((key) => ['command', 'prefix', 'suffix', 'locations'].includes(key)));
    for (const id of call.locations ?? []) assert(checkpoint.details.locations.some((entry) => entry.id === id));
  }
  assert.doesNotMatch(checkpoint.summary, /\bref=/);
  assert.doesNotMatch(JSON.stringify(checkpoint.details.span), /PRIVATE_PAYLOAD_NOT_IN_CAP_RECORDS|PRIVATE_OLD_TEXT|PRIVATE_NEW_TEXT/);

  console.log("== Unusable stored tool records degrade to labeled text without changing history ==");
  for (const [fault, allOpaque, corrupt] of [
    ["missing lines", true, (tools) => { delete tools.lines; }],
    ["missing calls", false, (tools) => { delete tools.lines[0].calls; }],
    ["unsupported version", true, (tools) => { tools.version = 99; }],
    ["mismatched canonical line", false, (tools) => { tools.lines[0].calls[0].prefix = "read @99"; }],
  ]) {
    const session = SessionManager.inMemory(root), context = makeContext(session, root);
    session.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: 80000 } });
    const read = (file) => session.appendMessage(assistant([toolCall("read", { path: file }, file)], "toolUse"));
    const old = [session.appendMessage(user("Read two files")), read("untrusted.ts"), read("valid.ts")];
    const tail = session.appendMessage(user("Tail"));
    const first = await compact(ext, context, old, tail);
    const saved = session.getEntry(first.id);
    corrupt(saved.details.span.tools);
    const before = JSON.stringify(saved);
    const next = read("new.ts"), kept = session.appendMessage(user("Next tail"));
    const rebuilt = await compact(ext, context, [tail, next], kept);
    assert.match(rebuilt.summary, /^\[Tools\]: read @1 .*location IDs unresolved/m, fault);
    assert(!rebuilt.summary.includes('@1 "untrusted.ts"') && !rebuilt.summary.includes("read @99"), fault);
    assert.equal(rebuilt.summary.includes('@2 "valid.ts"'), !allOpaque, fault);
    assert(rebuilt.summary.includes('@3 "new.ts"'), fault);
    const targetIds = rebuilt.details.expansionTargets.filter(({ source }) => source.kind === "tool").map(({ source }) => source.callId);
    assert.deepEqual(targetIds, allOpaque ? ["new.ts"] : ["valid.ts", "new.ts"], fault);
    assert.equal(JSON.stringify(saved), before, fault);
  }

  console.log("== Progressive cap integration: retroactive rendering, immutable history, resume/fork, and cap-off restoration ==");
  const manager = SessionManager.inMemory(root);
  manager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: 80000 } });
  const ids = [manager.appendMessage(user("PRESERVED_INSTRUCTION")), manager.appendMessage(assistant([text("PRESERVED_EARLIER_PROSE")]))];
  for (let i = 0; i < 25; i++) {
    ids.push(manager.appendMessage(assistant([toolCall("bash", { command: `command-${'x'.repeat(200)} file-${i}.txt` }, `cap-${i}`)], "toolUse")));
    ids.push(manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: `cap-${i}`, isError: false, content: [text("read output")], timestamp: 0 }));
  }
  const kept = manager.appendMessage(user("First recent tail"));
  const ctx = makeContext(manager, root);
  const first = await compact(ext, ctx, ids, kept);
  const canonical = JSON.stringify(first.details);
  assert(first.details.span.tools.lines.length === 25);
  assert.equal(first.details.span.tools.version, 2);
  const lineSize = first.details.span.lines.reduce((n, l) => n + l.length + 1, 0);
  manager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "warn", budget: { unit: "chars", value: lineSize } });
  const notices = [];
  const interactive = { ...ctx, hasUI: true, ui: { notify: (message) => notices.push(message), select: () => assert.fail("the cap must not prompt") } };
  const next = manager.appendMessage(user("Second recent tail"));
  const second = await compact(ext, interactive, [kept], next);
  const capNotices = () => notices.filter((message) => message.includes("by the size cap"));
  assert.equal(capNotices().length, 0);
  ext.handlers.session_compact({ compactionEntry: manager.getEntry(second.id), reason: "manual", willRetry: false }, interactive);
  assert.equal(capNotices().length, 1, "signature tightening alone triggers a post-save notice");
  assert(second.summary.includes('tools-tightened="true"') && !second.summary.includes('trimmed="true"'));
  assert(second.summary.includes("PRESERVED_INSTRUCTION") && second.summary.includes("PRESERVED_EARLIER_PROSE"));
  assert.equal(JSON.stringify(manager.getEntry(first.id).details), canonical, "earlier compaction metadata is not rewritten");
  const saved = path.join(root, "progressive-cap-session.jsonl");
  saveSession(manager, saved);
  for (const resumed of [SessionManager.open(saved), SessionManager.forkFrom(saved, root, path.join(root, "progressive-forks"))]) {
    const leaf = resumed.appendMessage(user("Resumed tail"));
    const c = await compact(ext, makeContext(resumed, root), [next], leaf);
    assert(c.summary.includes('tools-tightened="true"') && !c.summary.includes('trimmed="true"'), "stored structured records survive resume/fork");
    assert.equal(JSON.stringify(resumed.getEntry(first.id).details), canonical);
  }
  manager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: lineSize } });
  const final = manager.appendMessage(user("Uncapped tail"));
  const restored = await compact(ext, ctx, [next], final);
  const unnumbered = restored.summary.replace(/^\[Tool\d+\]: /gm, "[Tools]: ");
  for (const line of first.details.span.lines) assert(unnumbered.includes(line), "restore full 160-char lines from canonical metadata");
  assert.deepEqual(restored.details.expansionTargets, first.details.expansionTargets, "restoring the budget restores the numbered index");
  assert(!restored.summary.includes('tools-tightened="true"') && !restored.summary.includes('trimmed="true"'));
  assert.equal(JSON.stringify(manager.getEntry(first.id).details), canonical);
};
