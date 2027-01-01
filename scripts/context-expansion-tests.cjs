"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function (h) {
  const { jiti, ext, factory, load, root, SessionManager, compact, makeContext, user, assistant, text, toolCall, toolText, saveSession } = h;
  const { expandTargets, expansionDigest, pairedToolResults } = await jiti.import(path.resolve(__dirname, "../extensions/lib/context-expansion.ts"));
  const { expandCheckpointText } = await jiti.import(path.resolve(__dirname, "../extensions/index.ts"));
  const { capSpans, commandPreview, renderToolLine } = await jiti.import(path.resolve(__dirname, "../extensions/lib/checkpoint-cap.ts"));
  const { filterSpans } = await jiti.import(path.resolve(__dirname, "../extensions/lib/turn-filter.ts"));
  const { fidelitySpans } = await jiti.import(path.resolve(__dirname, "../extensions/lib/turn-context.ts"));
  const { retainReadSpans } = await jiti.import(path.resolve(__dirname, "../extensions/lib/read-retention.ts"));
  console.log("== Quote expansion backend: renderer provenance, ambiguity, isolation, bounded pages and stale cursors ==");
  assert.deepEqual(Object.keys(ext.tools), ["context_expand", "context_lookup"]);
  const expansion = ext.tools.context_expand;
  assert.deepEqual(Object.keys(expansion.parameters.properties), ["text", "selector", "cursor"]);
  assert.deepEqual(expansion.parameters.required, ["text"]);
  assert(expansion.promptSnippet);
  const manager = SessionManager.inMemory(root), ctx = makeContext(manager, root);
  const invoke = (params, context = ctx, signal) => expansion.execute("expand-test", params, signal, undefined, context);
  const nextCursor = (reply) => /^cursor: ([\w-]+)$/m.exec(reply)?.[1];
  const payload = (reply) => reply.slice(reply.indexOf("\n") + 1).split("\n\nMore content is available.")[0];
  const ids = [];
  const add = (message) => { const id = manager.appendMessage(message); ids.push(id); return id; };
  const output = (id, name, value, content) => ({ role: "toolResult", toolCallId: id, toolName: name,
    content: content ?? [text(value)], isError: false, timestamp: 0 });
  const baseline = add(user("Run the baseline tests"));
  const first = add(assistant([text("Baseline pass"), toolCall("bash", { command: "npm test", hidden: "FIRST_FULL_ARGUMENT" }, "test")], "toolUse"));
  const firstResult = add(output("test", "bash", "FIRST_OBSERVED_OUTPUT"));
  add(user("Run tests after the parser fix"));
  const second = add(assistant([{ type: "thinking", thinking: "THINKING_MUST_NOT_LEAK" },
    toolCall("bash", { command: "npm test", hidden: "SECOND_FULL_ARGUMENT" }, "test"),
    toolCall("write", { path: "scratch.txt", content: "SIBLING_PAYLOAD_MUST_NOT_LEAK" }, "write")], "toolUse"));
  add(output("write", "write", "SIBLING_OUTPUT_MUST_NOT_LEAK"));
  const secondResult = add(output("test", "bash", "SECOND_OBSERVED_OUTPUT"));
  const kept = manager.appendMessage(user("Retained tail"));
  const checkpoint = await compact(ext, ctx, ids, kept);
  assert(checkpoint.details.expansionTargets.length >= 3);
  assert(checkpoint.details.expansionTargets.every((target) => checkpoint.summary.includes(target.text)), "only final displayed fragments are indexed");
  for (const hidden of ["FIRST_FULL_ARGUMENT", "SECOND_FULL_ARGUMENT", "THINKING_MUST_NOT_LEAK", "SIBLING_PAYLOAD_MUST_NOT_LEAK"])
    assert(!JSON.stringify(checkpoint.details).includes(hidden), "provenance stores no omitted payload copies");
  const query = { text: 'bash "npm test"' };
  const before = JSON.stringify(manager.getBranch());
  const choices = expandCheckpointText(ctx, query);
  assert.equal(choices.status, "ambiguous"); assert.equal(choices.total, 2);
  assert.equal(choices.candidates[0].before, "Run the baseline tests");
  assert.equal(choices.candidates[1].before, "Run tests after the parser fix");
  assert(!JSON.stringify(choices).includes("FULL_ARGUMENT"), "ambiguity responses do not expose raw payloads");
  const selected = expandCheckpointText(ctx, { ...query, selector: choices.candidates[1].selector });
  assert.equal(selected.status, "expanded");
  assert.deepEqual(selected.entryIds, [second, secondResult]);
  assert(selected.content.includes("SECOND_FULL_ARGUMENT") && selected.content.includes("SECOND_OBSERVED_OUTPUT"));
  for (const hidden of ["FIRST_FULL_ARGUMENT", "THINKING_MUST_NOT_LEAK", "SIBLING_PAYLOAD_MUST_NOT_LEAK", "SIBLING_OUTPUT_MUST_NOT_LEAK"])
    assert(!selected.content.includes(hidden), "tool expansion stays within the selected call/result pair");
  const firstQuery = { ...query, selector: choices.candidates[0].selector };
  const firstSelected = expandCheckpointText(ctx, firstQuery);
  assert.equal(firstSelected.status, "expanded"); assert.deepEqual(firstSelected.entryIds, [first, firstResult]);
  assert.equal(expandCheckpointText(ctx, { ...firstQuery, text: '[Tools]: bash "npm test"' }).status, "expanded");

  // Identical signatures, reused IDs and batched siblings get distinct handles.
  assert.deepEqual(checkpoint.details.expansionTargets.map(t => t.handle), ["Tool1", "Tool2", "Tool3"]);
  for (const t of checkpoint.details.expansionTargets) assert(checkpoint.summary.includes(`[${t.handle}]: ${t.text}`));
  assert.deepEqual(expandCheckpointText(ctx, { text: "Tool1" }), firstSelected);
  for (const text of ['Tool2', '[Tool2]', '[Tool2]:', '[Tool2]: bash "npm test"'])
    assert.deepEqual(expandCheckpointText(ctx, { text }), selected);
  const handledBatch = checkpoint.summary.split("\n").find(line => line.startsWith("[Tool2]: "));
  assert.match(handledBatch, /; \[Tool3\]: write /);
  for (const text of [handledBatch, handledBatch.replace('; [Tool3]', '\n[Tool3]')])
    assert.equal(expandCheckpointText(ctx, { text }).total, 2);
  for (const text of ["Tool4", "[Tool01]", "Tool1 write @1", "[Tool2]: read @1", "[Tool2]: bash"])
    assert.equal(expandCheckpointText(ctx, { text }).status, "not-found");
  const byNumber = await invoke({ text: "[Tool2]" });
  assert(!byNumber.isError && payload(toolText(byNumber)) === selected.content);
  const legacy = checkpoint.details.expansionTargets.map(({ handle, ...t }) => t);
  const oldIndex = legacy.map((t, i) => ({ ...t, handle: `E${i + 1}` }));
  for (const text of ['E2', '[Tools]: E2 bash "npm test"'])
    assert.deepEqual(expandTargets(manager.getBranch(), oldIndex, { text }), selected);
  const oldBatch = `[Tools]: E2 ${legacy[1].text}; E3 ${legacy[2].text}`;
  assert.equal(expandTargets(manager.getBranch(), oldIndex, { text: oldBatch }).total, 2);
  assert.deepEqual(expandTargets(manager.getBranch(), legacy, query), choices);
  assert.deepEqual(expandTargets(manager.getBranch(), legacy, firstQuery), firstSelected);
  assert.deepEqual(expandTargets(manager.getBranch(), [{ ...legacy[0], text: 'bash "echo E1"' }], { text: "E1" }), firstSelected);
  assert.equal(expandTargets(manager.getBranch(), [{ ...legacy[0], handle: "E10", text: 'bash "echo E1"' }], { text: "E1" }).status, "not-found");

  // Exercise the registered tool and follow the guidance actually returned to the agent.
  const offered = await invoke(query);
  assert.equal(offered.details, undefined, "do not persist a duplicate response payload in details");
  assert(!offered.isError);
  const selectors = [...toolText(offered).matchAll(/^selector: (\w+)$/gm)].map((match) => match[1]);
  assert.deepEqual(selectors, choices.candidates.map((candidate) => candidate.selector));
  assert(toolText(offered).includes("Run the baseline tests") && toolText(offered).includes("Run tests after the parser fix"));
  const viaTool = await invoke({ ...query, selector: selectors[1] }, { ...ctx, model: undefined });
  assert(!viaTool.isError);
  assert.equal(toolText(viaTool), `Historical expansion:\n${selected.content}`, "entry IDs stay internal, without rewriting the original payload");
  assert.deepEqual(JSON.parse(payload(toolText(viaTool))), JSON.parse(selected.content));
  const unknownFragment = toolText(await invoke({ text: "not a displayed fragment" }));
  assert.match(unknownFragment, /not a search/);
  for (const text of ["Run the baseline tests", "Retained tail"]) {
    assert.equal(expandCheckpointText(ctx, { text }).reason, "visible");
    const reply = await invoke({ text });
    assert(reply.isError);
    assert.notEqual(toolText(reply), unknownFragment, "visible text gets a distinct diagnostic");
  }
  assert.match(toolText(await invoke({ text: "scratch.txt" })), /stub containing @1/);
  assert.match(toolText(await invoke({ text: "FIRST_FULL_ARGUMENT" })), /not a search/);
  assert.equal(expandCheckpointText(ctx, { ...query, selector: "", cursor: "" }).status, "ambiguous");
  assert.match(toolText(await invoke({ text: "different quote", cursor: "bad" })), /^Invalid cursor/);
  assert.match(toolText(await invoke({ ...query, selector: "bad" })), /^Invalid selector/);
  assert((await invoke({ ...query, selector: "invented" })).isError);
  assert((await invoke({ text: " " })).isError);
  const aborted = new AbortController(); aborted.abort();
  const cancelled = await invoke(query, { sessionManager: { getBranch() { throw new Error("Cancelled expansion must not read history"); } } }, aborted.signal);
  assert(cancelled.isError && toolText(cancelled).includes("cancelled"));
  assert.equal(expandCheckpointText(ctx, { text: "npm.*test" }).status, "not-found", "quotes are literal, not regexes");
  assert.equal(expandCheckpointText(ctx, { text: "THINKING_MUST_NOT_LEAK" }).status, "not-found", "not a general history search");
  assert.equal(expandCheckpointText(ctx, { text: "Run the baseline tests" }).status, "not-found", "ordinary untruncated prose remains a lookup task");
  assert.equal(expandCheckpointText(ctx, { ...query, selector: "invented" }).status, "invalid");
  for (const value of ["", " ", "[Tools]: ", "x".repeat(4001)]) assert.equal(expandCheckpointText(ctx, { text: value }).status, "invalid");
  assert.equal(JSON.stringify(manager.getBranch()), before, "expansion is read-only and model-free");
  const secondArgs = manager.getEntry(second).message.content[1].arguments;
  secondArgs.command = "different command, same call ID";
  assert.equal(expandCheckpointText(ctx, { ...query, selector: choices.candidates[1].selector }).status, "unavailable",
    "matching an ID/name is insufficient when projected call contents differ from the raw source");
  secondArgs.command = "npm test";

  // A checkpoint may repeat an alias of the same underlying source. Count the source once.
  const targets = checkpoint.details.expansionTargets;

  const natural = 'bash "rg -n "option" C:\\work"';
  const escaped = `bash ${JSON.stringify('rg -n "option" C:\\work')}`;
  const match = (displays, text, selector) => expandTargets(manager.getBranch(),
    displays.map((display, i) => ({ ...targets[i], text: display })), { text, selector });
  assert.deepEqual(match([escaped], natural).entryIds, [first, firstResult]);
  assert.deepEqual(match([escaped, natural], natural).entryIds, [second, secondResult], "literal always wins");
  assert.equal(match([escaped, escaped], natural).status, "ambiguous");
  assert.equal(match([escaped], natural.replace("option", "OPTION")).status, "not-found");
  const pair = ["read @2", "read @12"];
  for (const quote of ["[Tools]: read @2; read @12", "read @2\n[Tools]: read @12"]) {
    const choices = match(pair, quote);
    assert.equal(choices.total, 2);
    assert.deepEqual(match(pair, quote, choices.candidates[1].selector).entryIds, [second, secondResult]);
  }
  assert.equal(match(pair, "read @2; read @1").status, "not-found");
  assert.equal(match(['bash "ls; pwd"', ...pair], 'bash "ls; pwd"; read @2').total, 2);
  assert.equal(match([...pair, pair.join("; ")], pair.join("; ")).status, "expanded");

  // Keep numeric counts, references and ranges distinct, including when no exact
  // match exists. Partial quotes and matches followed by status labels still work.
  for (const [display, quote, status] of [
    ["edit @1 ×12", "edit @1 ×1", "not-found"],
    ["edit @1 ×13", "edit @1 ×1", "not-found"],
    ["edit @12 ×1", "edit @1", "not-found"],
    ["read @1:1-120", "read @1:1-12", "not-found"],
    ["read @1:11-20", "1-20", "not-found"],
    ["read @1:11-20; read @1:1-20", "1-20", "expanded"],
    ["edit @1 ×1 [tool error]", "edit @1 ×1", "expanded"],
    ["read @1:1-120", "read @1", "expanded"],
    ["edit @1 ×12", "edit", "expanded"],
  ]) {
    assert.equal(expandTargets(manager.getBranch(), [{ ...targets[0], text: display }], { text: quote }).status,
      status, `${JSON.stringify(quote)} in ${JSON.stringify(display)}`);
  }
  const numericTargets = [
    { ...targets[0], text: "edit @1 ×1" },
    { ...targets[1], text: "edit @1 ×12" },
    { ...targets[2], text: "edit @1 ×13" },
  ];
  const numericMatch = expandTargets(manager.getBranch(), numericTargets, { text: "edit @1 ×1" });
  assert.equal(numericMatch.status, "expanded");
  assert.deepEqual(numericMatch.entryIds, [first, firstResult]);

  const unique = expandTargets(manager.getBranch(), [...targets, targets[0]], query);
  assert.equal(unique.status, "ambiguous"); assert.equal(unique.total, 2); assert.equal(unique.candidates.length, 2);
  const pagedMatches = expandTargets(manager.getBranch(), targets, query, { maxCandidates: 1 });
  assert.equal(pagedMatches.total, 2); assert.equal(pagedMatches.candidates.length, 1); assert(pagedMatches.nextCursor);
  const nextMatches = expandTargets(manager.getBranch(), targets, { ...query, cursor: pagedMatches.nextCursor }, { maxCandidates: 1 });
  assert.equal(nextMatches.candidates[0].selector, choices.candidates[1].selector); assert(!nextMatches.nextCursor);
  assert.equal(expandTargets(manager.getBranch(), targets, { text: "write", cursor: pagedMatches.nextCursor }).status, "invalid");

  // Exact Unicode reconstruction, media omission, and cursor binding to data/query.
  const huge = "BEGIN\n" + "😀".repeat(12000) + "\nEND";
  const rawResult = manager.getEntry(secondResult).message;
  rawResult.content = [text(huge), { type: "image", mimeType: "image/png", data: "IMAGE_BINARY_MUST_NOT_LEAK" }];
  rawResult.structuredContent = { value: "STRUCTURED_OUTPUT" };
  const selectedQuery = { ...query, selector: choices.candidates[1].selector };
  const numberPage = expandCheckpointText(ctx, { text: "Tool2" });
  assert(numberPage.nextCursor);
  assert.equal(expandCheckpointText(ctx, { text: "Tool2", cursor: numberPage.nextCursor }).status, "expanded");
  assert.equal(expandCheckpointText(ctx, { text: "Tool1", cursor: numberPage.nextCursor }).status, "invalid");
  let cursor, joined = "", pages = 0, firstCursor;
  do {
    const page = expandTargets(manager.getBranch(), targets, { ...selectedQuery, ...(cursor ? { cursor } : {}) }, { maxChars: 97 });
    assert.equal(page.status, "expanded"); assert(page.content.length <= 97 && page.content.isWellFormed());
    joined += page.content; cursor = page.nextCursor; firstCursor ??= cursor; assert(++pages < 1000);
  } while (cursor);
  const recovered = JSON.parse(joined);
  assert.equal(recovered.result.text, huge); assert.equal(recovered.result.imagesOmitted, 1);
  assert.equal(recovered.result.structuredContent.value, "STRUCTURED_OUTPUT");
  assert(!joined.includes("IMAGE_BINARY_MUST_NOT_LEAK"));
  // Opt out of the admission limit to exercise the original paging protocol.
  manager.appendCustomEntry("transparent-compact:settings", { maxExpansionChars: 0 });
  let apiCursor, apiJoined = "", apiPages = 0;
  do {
    const page = await invoke({ ...selectedQuery, ...(apiCursor ? { cursor: apiCursor } : {}) });
    assert(!page.isError && page.details === undefined);
    const reply = toolText(page), body = payload(reply);
    assert(body.length <= 12000 && body.isWellFormed());
    apiJoined += body; apiCursor = nextCursor(reply); assert(++apiPages < 10);
  } while (apiCursor);
  assert(apiPages > 1);
  assert.equal(apiJoined, joined, "real tool cursors reconstruct the exact same call/result payload");
  assert.equal(expandTargets(manager.getBranch(), targets, { ...firstQuery, cursor: firstCursor }).status, "invalid");
  rawResult.content = [text("SOURCE_CHANGED")];
  assert.equal(expandTargets(manager.getBranch(), targets, { ...selectedQuery, cursor: firstCursor }).status, "invalid");
  assert.equal(expandTargets(manager.getBranch(), targets, { ...selectedQuery, cursor: "not-a-cursor" }).status, "invalid");

  // Branch membership and resume do not rely on an in-memory cache.
  const file = path.join(root, "expansion-session.jsonl"); saveSession(manager, file);
  const resumed = SessionManager.open(file);
  assert.equal(expandCheckpointText(makeContext(resumed, root), firstQuery).status, "expanded");
  assert.deepEqual(expandCheckpointText(makeContext(resumed, root), { text: "[Tool1]" }).entryIds, [first, firstResult]);
  const leaf = manager.getLeafId(); manager.branch(baseline);
  assert.equal(expandCheckpointText(ctx, query).status, "not-found"); manager.branch(leaf);
  const pruned = SessionManager.inMemory(root);
  const prunedTail = pruned.appendMessage(user("Pruned tail"));
  pruned.appendCompaction(checkpoint.summary, prunedTail, 1000, checkpoint.details);
  assert.equal(expandCheckpointText(makeContext(pruned, root), firstQuery).status, "unavailable");
  const sourceTarget = targets.find((target) => target.source.entryId === first);
  assert.equal(expandTargets(pruned.getBranch(), [sourceTarget], { text: sourceTarget.text }).status, "unavailable");
  assert(toolText(await invoke(firstQuery, makeContext(pruned, root))).includes("original source is unavailable"));
  try {
    process.env.MECH_COMPACT_LOOKUP_SESSION_FILE = file;
    assert.equal(expandCheckpointText(makeContext(pruned, root), firstQuery).status, "expanded");
    process.env.MECH_COMPACT_LOOKUP_SESSION_FILE = "relative.jsonl";
    assert.throws(() => expandCheckpointText(ctx, query), /absolute path/);
    const failed = await invoke(query);
    assert(failed.isError && toolText(failed).startsWith("context_expand failed:") && toolText(failed).includes("absolute path"));
  } finally { delete process.env.MECH_COMPACT_LOOKUP_SESSION_FILE; }

  // Original prose can already be expanded when the cap truncates a user message.
  const proseManager = SessionManager.inMemory(root), proseCtx = makeContext(proseManager, root);
  proseManager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "on", budget: { unit: "chars", value: 5000 } });
  const longProse = "USER_PROSE_START " + "q".repeat(12000) + " USER_PROSE_END";
  const proseId = proseManager.appendMessage(user(longProse));
  const proseTail = proseManager.appendMessage(user("Prose tail"));
  const proseCheckpoint = await compact(ext, proseCtx, [proseId], proseTail);
  const proseTarget = proseCheckpoint.details.expansionTargets.find((target) => target.source.kind === "prose");
  assert(proseTarget && proseTarget.text.length < longProse.length);
  let proseCursor, whole = "";
  do {
    const page = expandCheckpointText(proseCtx, { text: "USER_PROSE_START", ...(proseCursor ? { cursor: proseCursor } : {}) });
    assert.equal(page.status, "expanded"); whole += page.content; proseCursor = page.nextCursor;
  } while (proseCursor);
  assert.equal(whole, longProse);

  for (const [encodedLength, padding, batched] of [[121, 200, false], [81, 275, false], [121, 200, true]]) {
    const session = SessionManager.inMemory(root), context = makeContext(session, root);
    session.appendCustomEntry("transparent-compact:cap-compaction", { mode: "on", budget: { unit: "chars", value: 500 } });
    const commands = ["echo " + "a".repeat(encodedLength - 7), "echo " + "b".repeat(150)];
    const calls = commands.map((command, i) => toolCall("bash", { command }, `boundary-${i}`));
    const args = [session.appendMessage(user("u".repeat(padding)))], sourceIds = [];
    if (batched) {
      const id = session.appendMessage(assistant(calls, "toolUse"));
      args.push(id); sourceIds.push(id, id);
    }
    const resultIds = calls.map((call, i) => {
      if (!batched) {
        const id = session.appendMessage(assistant([call], "toolUse"));
        args.push(id); sourceIds.push(id);
      }
      const id = session.appendMessage(output(call.id, "bash", `RESULT_${i}`));
      args.push(id); return id;
    });
    const kept = session.appendMessage(user("Tail"));
    const c = await compact(ext, context, args, kept);
    const rows = c.summary.split("\n").filter((line) => /^\[Tool\d+\]: /.test(line));
    assert.equal(rows.length, batched ? 1 : 2);
    const stubs = rows.flatMap((line) => line.split("; "));
    assert.equal(stubs.length, 2);
    if (!batched) assert(stubs[0].includes(JSON.stringify(commands[0])), "the equal-length replacement was not applied");
    assert(stubs[1].includes("…"), "the second call was tightened");
    stubs.forEach((text, i) => assert.deepEqual(expandCheckpointText(context, { text }).entryIds, [sourceIds[i], resultIds[i]], text));
  }

  // A partially dropped batch must neither renumber the survivor nor provide
  // a back door to the omitted arguments via a guessed label.
  const cappedManager = SessionManager.inMemory(root), cappedCtx = makeContext(cappedManager, root);
  cappedManager.appendCustomEntry("transparent-compact:cap-compaction", { mode: "on", budget: { unit: "chars", value: 500 } });
  const batch = Array.from({ length: 12 }, (_, i) => toolCall("bash", { command: `echo ${i} ` + "x".repeat(130) }, `trim-${i}`));
  const batchId = cappedManager.appendMessage(assistant(batch, "toolUse"));
  const tailId = cappedManager.appendMessage(user("Keep this"));
  const capped = await compact(ext, cappedCtx, [batchId], tailId);
  const survivors = capped.details.expansionTargets;
  assert(survivors.length && survivors.length < batch.length);
  assert.equal(survivors.at(-1).handle, "Tool12");
  assert.equal(expandCheckpointText(cappedCtx, { text: "Tool1" }).status, "not-found");
  for (const target of survivors) {
    assert(capped.summary.includes(`[${target.handle}]: ${target.text}`));
    const result = expandCheckpointText(cappedCtx, { text: target.handle });
    assert.deepEqual(JSON.parse(result.content).call.arguments, batch[Number(target.handle.slice(4)) - 1].arguments);
  }

  // Stable final-row provenance through preview tightening, prefix folding, deletion,
  // retained-read insertion, whole-turn filtering and native-fidelity replacement.
  const calls = ["A", "B"].map((label) => ({ prefix: "bash ", command: commandPreview(JSON.stringify(label.repeat(500))), suffix: "" }));
  const anchor = (index, callIndex, entryId) => ({ index, callIndex,
    source: { kind: "tool", entryId, blockIndex: 0, callId: entryId, name: "bash", digest: "test-only" } });
  const span = { lines: ["[User]: user", renderToolLine(calls), renderToolLine([calls[1]])], turnIds: ["u", "u", "v"],
    tools: { version: 2, lines: [{ index: 1, calls, mergeable: true }, { index: 2, calls: [calls[1]], mergeable: true }] },
    expansionAnchors: [anchor(1, 0, "a"), anchor(1, 1, "b"), anchor(2, 0, "c")], readPositions: [{ entryId: "read", index: 1 }] };
  const originalSpan = JSON.stringify(span), chars = span.lines.reduce((n, line) => n + line.length + 1, 0);
  const observed = [];
  capSpans([span], chars - 30, undefined, undefined, (...row) => observed.push(row));
  assert(observed.some((row) => row[3]?.some((call) => call.text.length < renderToolLine(calls).length / 2)));
  const dropped = [];
  capSpans([span], 160, undefined, undefined, (...row) => dropped.push(row));
  assert(dropped.flatMap((row) => row[3] ?? []).length < 3, "removed calls have no expansion target");
  assert.equal(JSON.stringify(span), originalSpan);
  const inserted = retainReadSpans([span], [{ entryId: "read", owner: "u", path: "file", offset: 1, text: ["read output"] }], new Set()).spans[0];
  assert.deepEqual(inserted.expansionAnchors.map((a) => a.index), [2, 2, 3]);
  const filtered = filterSpans([span], new Set(["u"]))[0];
  assert.deepEqual(filtered.expansionAnchors.map((a) => a.source.entryId), ["c"]);
  assert.equal(filtered.expansionAnchors[0].index, 1);
  const native = fidelitySpans([span], { u: "tools" }).spans[0];
  assert.deepEqual(native.expansionAnchors.map((a) => a.source.entryId), ["c"]);
  assert.equal(native.expansionAnchors[0].index, 1);

  // Repeated compaction uses canonical provenance, not already truncated text.
  const next = manager.appendMessage(user("Next retained tail"));
  const repeated = await compact(ext, ctx, [kept], next);
  assert(repeated.details.expansionTargets.some((target) => target.source.entryId === first));
  assert.equal(expandCheckpointText(ctx, firstQuery).status, "expanded");
  // Explicit checkpoint revisions replace the index, never silently reuse stale targets.
  manager.appendCustomEntry("transparent-compact:filter-revision", { compactionId: repeated.id, summary: repeated.summary,
    expansionTargets: [], filteredTurnIds: [], keptAsideTurnIds: [], readRetention: repeated.details.readRetention });
  assert.equal(expandCheckpointText(ctx, query).status, "not-found");
  assert.equal(expandCheckpointText(ctx, { text: "Tool1" }).status, "not-found");

  // A recovery call quotes the original stub. Keep that history visible, but
  // never offer it as a second match or lose a sibling from the same row.
  const history = SessionManager.inMemory(root), historyCtx = makeContext(history, root);
  const readIds = [
    history.appendMessage(assistant([toolCall("read", { path: "source.txt" }, "source")], "toolUse")),
    history.appendMessage(output("source", "read", "ORIGINAL_CONTENT")),
  ];
  const recover = history.appendMessage(user("Recover the read"));
  const initial = await compact(ext, historyCtx, readIds, recover);
  const original = { text: initial.details.expansionTargets[0].text };
  const request = history.appendMessage(assistant([toolCall("context_expand", original, "expand"),
    toolCall("read", { path: "other.txt" }, "sibling")], "toolUse"));
  const reply = history.appendMessage(output("expand", "context_expand", toolText(await invoke(original, historyCtx))));
  const sibling = history.appendMessage(output("sibling", "read", "OTHER_CONTENT"));
  let pending = [recover, request, reply, sibling];
  for (let i = 0; i < 2; i++) {
    const tail = history.appendMessage(user(`Continue ${i}`));
    const rebuilt = await compact(ext, historyCtx, pending, tail);
    assert(rebuilt.summary.includes("context_expand(text="));
    assert(!rebuilt.summary.includes("ORIGINAL_CONTENT"));
    assert.deepEqual(rebuilt.details.expansionTargets.map(t => t.source.callId), ["source", "sibling"]);
    assert.deepEqual(rebuilt.details.expansionTargets.map(t => t.handle), ["Tool1", "Tool2"]);
    assert.deepEqual(expandCheckpointText(historyCtx, { text: "[Tool2]" }).entryIds, [request, sibling]);
    assert.match(rebuilt.summary, /^\[Tools\]: context_expand\(.*; \[Tool2\]: read /m);
    assert.deepEqual(expandCheckpointText(historyCtx, original).entryIds, readIds);
    assert.deepEqual(expandCheckpointText(historyCtx, { text: rebuilt.details.expansionTargets[1].text }).entryIds, [request, sibling]);
    assert.equal(expandCheckpointText(historyCtx, { text: "context_expand(text=" }).status, "not-found");
    pending = [tail];
  }

  // Bash executions expand their own output, not neighbouring tool calls.
  const bashManager = SessionManager.inMemory(root);
  const bash = { role: "bashExecution", command: "printf hello", output: "hello", exitCode: 0, cancelled: false, truncated: false, timestamp: 0 };
  const bashId = bashManager.appendMessage(bash);
  const bashTarget = { text: 'bash "printf hello" [output removed]',
    source: { kind: "bash", entryId: bashId, digest: expansionDigest([bash.command, bash.output]) } };
  const bashExpanded = expandTargets(bashManager.getBranch(), [bashTarget], { text: "printf hello" });
  assert.equal(bashExpanded.status, "expanded"); assert.equal(JSON.parse(bashExpanded.content).output, "hello");
  assert.deepEqual(expandTargets(bashManager.getBranch(), [bashTarget], { text: `[BashExecution]: ${bashTarget.text}` }), bashExpanded);
  assert.equal(match([bashTarget.text], `[BashExecution]: ${bashTarget.text}`).status, "not-found");

  const bashCtx = makeContext(bashManager, root), bashTail = bashManager.appendMessage(user("Tail"));
  const bashCheckpoint = await compact(ext, bashCtx, [bashId], bashTail);
  assert(bashCheckpoint.summary.includes(`[BashExecution]: Tool1 ${bashTarget.text}`));
  assert.deepEqual(expandCheckpointText(bashCtx, { text: "Tool1" }), bashExpanded);
  assert.deepEqual(expandCheckpointText(bashCtx, { text: `[BashExecution]: Tool1 ${bashTarget.text}` }), bashExpanded);
  assert.deepEqual(expandTargets(bashManager.getBranch(), [{ ...bashTarget, handle: 'E1' }],
    { text: `[BashExecution]: E1 ${bashTarget.text}` }), bashExpanded);

  // Pairing does not invent relations from duplicate concurrent IDs or mismatched names.
  const a = toolCall("bash", {}, "dup"), b = toolCall("bash", {}, "dup");
  assert.equal(pairedToolResults([assistant([a, b]), output("dup", "bash", "ambiguous")]).size, 0);
  assert.equal(pairedToolResults([assistant([a]), output("dup", "read", "wrong tool")]).size, 0);
  assert.equal(pairedToolResults([assistant([a]), output("dup", "bash", "first"), assistant([b]), output("dup", "bash", "second")]).size, 2);
  assert.deepEqual(Object.keys(load(factory).tools), ["context_expand", "context_lookup"]);

  // Candidate-list pagination uses the same protocol; selection starts without its cursor.
  const many = SessionManager.inMemory(root), manyCtx = makeContext(many, root), manyIds = [];
  for (let i = 0; i < 11; i++) {
    manyIds.push(many.appendMessage(user(`Candidate turn ${i}`)));
    manyIds.push(many.appendMessage(assistant([toolCall("bash", { command: "echo fixture" }, `candidate-${i}`)], "toolUse")));
    manyIds.push(many.appendMessage(output(`candidate-${i}`, "bash", `RESULT_${i}`)));
  }
  const manyTail = many.appendMessage(user("Many candidates tail"));
  await compact(ext, manyCtx, manyIds, manyTail);
  const manyQuery = { text: 'bash "echo fixture"' };
  for (const n of [1, 10, 11]) {
    const result = await invoke({ text: `Tool${n}` }, manyCtx);
    assert.equal(JSON.parse(payload(toolText(result))).result.text, `RESULT_${n - 1}`);
  }
  const firstChoices = toolText(await invoke(manyQuery, manyCtx));
  assert.equal([...firstChoices.matchAll(/^selector:/gm)].length, 8);
  const candidateCursor = nextCursor(firstChoices); assert(candidateCursor);
  const lastChoices = toolText(await invoke({ ...manyQuery, cursor: candidateCursor }, manyCtx));
  const lastSelectors = [...lastChoices.matchAll(/^selector: (\w+)$/gm)].map((match) => match[1]);
  assert.equal(lastSelectors.length, 3); assert(!nextCursor(lastChoices));
  const lastChoice = await invoke({ ...manyQuery, selector: lastSelectors[2] }, manyCtx);
  assert.equal(JSON.parse(payload(toolText(lastChoice))).result.text, "RESULT_10");
  assert((await invoke({ ...manyQuery, selector: lastSelectors[2], cursor: candidateCursor }, manyCtx)).isError);
  assert.equal(fs.readFileSync(file, "utf8").includes("IMAGE_BINARY_MUST_NOT_LEAK"), false);

  // Consecutive failures are branch-local, including invalid parameters.
  // A real result or a candidate list, not narration, interrupts the streak.
  const attempt = async (id, args) => {
    many.appendMessage(assistant([toolCall("context_expand", args, id)], "toolUse"));
    const result = await invoke(args, manyCtx);
    many.appendMessage({ ...output(id, "context_expand", toolText(result)), isError: !!result.isError });
    return result;
  };
  const valid = { ...manyQuery, selector: lastSelectors[2] };
  for (const [id, args] of [["choice", manyQuery], ["payload", valid]]) {
    for (let i = 0; i < 3; i++) {
      const miss = await attempt(`${id}-${i}`, { text: `guess ${i}` });
      assert(miss.isError);
      assert.equal(toolText(miss), unknownFragment, "the pending tool call does not make its own guess visible");
    }
    assert(!(await attempt(id, args)).isError, "the fourth attempt may succeed");
  }
  await attempt("wrong-selector", { ...manyQuery, selector: "incorrect" });
  await attempt("no-match", { text: "unmatched" });
  await attempt("another-miss", { text: "different guess" });
  const beforeLock = many.getLeafId();
  many.appendMessage(assistant([text("Trying a different quote.")]));
  const fourth = await attempt("bad-page", { ...valid, cursor: "bogus" });
  assert.match(toolText(fourth), /^Invalid cursor.*locked/);
  const locked = await attempt("valid-but-blocked", valid);
  for (const result of [fourth, locked]) {
    assert(result.isError);
    assert.match(toolText(result), /locked/);
    assert.equal(toolText(result).includes("context_lookup"), !!ext.tools.context_lookup);
  }
  const lockedLeaf = many.getLeafId();
  many.branch(beforeLock);
  assert(!(await invoke(valid, manyCtx)).isError);
  for (const boundary of [user("New task"), output("work", "read", "Done"), output("lookup", "context_lookup", "Found")]) {
    many.branch(lockedLeaf);
    many.appendMessage(boundary);
    assert(!(await invoke(valid, manyCtx)).isError);
  }
  await require("./expansion-limit-tests.cjs")(h);
};
