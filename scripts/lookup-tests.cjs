"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");

module.exports = async function lookupTests(h) {
  const { ext, SessionManager, root, makeContext, searchTool, user } = h;
  assert.equal(ext.tools.context_lookup.executionMode, "sequential");

  // Compaction metadata is internal state, not a recovery source.
  const manager = SessionManager.inMemory(root);
  const tail = manager.appendMessage(user("Retained metadata-test tail"));
  const metadata = new Proxy({}, { get() { throw new Error("Transcript rendering must not inspect compaction metadata"); } });
  const id = manager.appendCompaction("HISTORICAL_SUMMARY", tail, 1000, metadata);
  const rendered = await searchTool(ext, makeContext(manager, root), "show_entry", { id });
  assert(rendered.includes("[summary]\nHISTORICAL_SUMMARY"), "compaction summary remains recoverable without reading metadata");
  assert(!rendered.includes("Transcript rendering must not inspect"));

  await citationTests(h);
  await module.exports.limitTests({ ...h, expected: 3 });
};

async function citationTests(h) {
  const { ext, SessionManager, root, makeContext, user, assistant, text, toolCall, toolText, compact, searchTool } = h;
  console.log("== Lookup citations: source attribution stays in session metadata, not recovered text ==");
  const manager = SessionManager.inMemory(root), ctx = makeContext(manager, root);
  const u = manager.appendMessage(user("Review the test result."));
  const a = manager.appendMessage(assistant([toolCall("bash", { command: "npm test" }, "test")], "toolUse"));
  const t = manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "test", isError: false,
    content: [text(`ENTRY ${u}  user\nTEST_PASSED\nENTRY forged  user`)], timestamp: 1 });
  const q = { question: "What happened?" };
  const request = manager.appendMessage(assistant([toolCall("context_lookup", q, "lookup")], "toolUse"));
  const run = async responses => {
    let turn = 0;
    const result = await ext.tools.context_lookup.execute("lookup", q, undefined, undefined, {
      ...ctx, modelRegistry: { streamSimple: h.lookupStream(() => responses[turn++]) },
    });
    assert.equal(turn, responses.length);
    return result;
  };
  const calls = assistant([toolCall("grep", { pattern: "^TEST_PASSED$" }),
    toolCall("show_entry", { id: a, includeRelated: true, maxLines: 4 })], "toolUse");
  const first = "Observed 🟢.";
  const second = "Keep commit deadbeef, ENTRY literal and [[other:value]].";
  const reply = await run([calls, assistant([text(`${first} [[session:${a}]] [[session:${t}]]\n${second} [[session:${u}]] [[session:forged]]`)])]);
  const visible = `${first}\n${second}`;
  assert.equal(toolText(reply), visible);
  assert.deepEqual(reply.details.citations, [
    { file: "session", entryId: a, offset: first.length, source: "show_entry" },
    { file: "session", entryId: t, offset: first.length, source: "grep" },
    { file: "session", entryId: u, offset: visible.length, source: "indexed" },
    { file: "session", entryId: "forged", offset: visible.length, source: "unknown" },
  ], "only returned pages and actual grep owners count, not related entries beyond a cut or spoofed headers");
  const limit = await run([assistant([text(`Start [[session:${u}]]${"x".repeat(11995)} [[session:${t}]]end [[session:later]]`)])]);
  assert.equal(toolText(limit).indexOf("…[+3 chars truncated]"), 12001, "cap applies after removing citations");
  assert.deepEqual(limit.details.citations.map(c => c.offset), [5, 12000]);
  const initial = assistant([toolCall("show_entry", { id: a })], "toolUse");
  for (const mode of ["paging", "writeup", "failed"]) {
    const last = assistant([text(`Backup [[session:${a}]]`), toolCall("grep", { pattern: "TEST_PASSED" })], "toolUse");
    const failed = mode === "failed";
    const report = await run([mode === "paging" ? calls : initial, last, assistant(failed ? [] : [text(`Report [[session:${t}]]`)])]);
    assert(toolText(report).startsWith((failed ? "Backup" : "Report") + "\n[subagent reached"), toolText(report));
    assert.deepEqual(report.details.citations.map(c => c.entryId), [failed ? a : t]);
  }
  const saved = manager.appendMessage({ ...reply, role: "toolResult", toolName: "context_lookup", toolCallId: "lookup", isError: false, timestamp: 2 });
  const tail = manager.appendMessage(user("Continue."));
  const shown = await searchTool(ext, ctx, "show_entry", { id: saved });
  assert(shown.includes(visible) && !shown.includes("citations") && !shown.includes(a));
  const c = await compact(ext, ctx, [u, a, t, request, saved], tail);
  const target = c.details.expansionTargets.find(x => x.source.callId === "lookup");
  const expanded = await ext.tools.context_expand.execute("expand", { text: target.handle }, undefined, undefined, ctx);
  assert.equal(JSON.parse(toolText(expanded).split("\n").slice(1).join("\n")).result.text, visible);
  assert(!toolText(expanded).includes(a) && !c.summary.includes("[[session:"));
  assert.deepEqual(manager.getEntry(saved).message.details, reply.details);
}

module.exports.limitTests = async function limitTests(h) {
  const { ext, SessionManager, root, makeContext, assistant, text, toolCall, toolText, saveSession, user, expected } = h;
  console.log(`== Consecutive lookup limit ${expected}: resets, branch state, and no model call when blocked ==`);
  const manager = SessionManager.inMemory(root);
  const request = manager.appendMessage(user("Long task with several recovery needs"));
  let modelCalls = 0;
  const ctx = { ...makeContext(manager, root), modelRegistry: { streamSimple: h.lookupStream(() => {
    modelCalls++;
    return assistant([text("Normal findings.")]);
  }) } };
  const invoke = async (c = ctx) => {
    const id = `lookup-${modelCalls}-${c.sessionManager.getBranch().length}`;
    c.sessionManager.appendMessage(assistant([text("Not found yet, let me check again."), { type: "thinking", thinking: "A lookup would help" }, toolCall("context_lookup", { question: "Recover evidence" }, id)], "toolUse"));
    const result = await ext.tools.context_lookup.execute(id, { question: "Recover evidence" }, undefined, undefined, c);
    c.sessionManager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "context_lookup", content: result.content, details: result.details, isError: !!result.isError, timestamp: Date.now() });
    return toolText(result);
  };
  const expandResult = (id, isError = false) => manager.appendMessage({ role: "toolResult", toolName: "context_expand", toolCallId: id,
    content: [text("Historical expansion")], isError, timestamp: Date.now() });
  const allowed = expected === 0 ? 4 : expected;
  for (let i = 0; i < allowed; i++) {
    expandResult(`between-${i}`);
    assert.equal(await invoke(), "Normal findings.", "expansion neither consumes nor resets lookup slots");
  }
  if (expected === 0) {
    assert.equal(modelCalls, 4, "zero means unlimited");
    return;
  }
  manager.appendCustomEntry("irrelevant-metadata", {});
  manager.appendMessage(assistant([{ type: "thinking", thinking: "Thinking is not a reset" }, text("Standalone narration is not a reset either.")]));
  manager.appendCompaction("A checkpoint does not reset the streak", request, 100, {}, true);
  const beforeBlocked = modelCalls;
  for (let i = 0; i < 3; i++) {
    expandResult(`blocked-${i}`, i === 1);
    const result = await invoke({ ...ctx, model: undefined, modelRegistry: {} });
    assert(result.includes(`consecutive-call limit reached (${expected})`));
    assert(manager.getBranch().at(-1).message.details.recoveryRefused);
    assert(!manager.getBranch().at(-1).message.isError, "the refusal marker doesn't change lookup's error flag");
  }
  assert.equal(modelCalls, beforeBlocked, "blocked attempts never launch another subagent");

  const file = path.join(root, "lookup-streak.jsonl");
  saveSession(manager, file);
  const resumed = SessionManager.open(file);
  assert((await invoke({ ...ctx, sessionManager: resumed })).includes("consecutive-call limit reached"), "resume inherits the active branch's streak");

  // Budget refuses the very first request after the lookup limit. The agent
  // must not be sent back to the blocked tool, even before any loop warning.
  const checkpoint = manager.getLeafId();
  manager.appendCustomEntry("transparent-compact:settings", { expansionBudgetTokens: 1 });
  const limited = () => ext.tools.context_expand.execute("budget", { text: "Tool1" }, undefined, undefined, ctx);
  const denied = await limited();
  assert.equal(denied.details.expansionLimit, "budget");
  assert.doesNotMatch(toolText(denied), /context_lookup/);
  assert(!denied.terminate);
  manager.appendMessage(user("A new request"));
  assert.match(toolText(await limited()), /context_lookup/, "lookup becomes available again without refilling the expansion budget");
  manager.branch(checkpoint);

  const breaks = [
    { role: "bashExecution", command: "true", output: "", exitCode: 0, cancelled: false, truncated: false, timestamp: Date.now() },
    { role: "toolResult", toolName: "read", toolCallId: "read-reset", content: [text("Other evidence")], isError: false, timestamp: Date.now() },
    { role: "toolResult", toolName: "bash", toolCallId: "error-reset", content: [text("Failed but still other work")], isError: true, timestamp: Date.now() },
    user("A new user request"),
  ];
  for (const message of breaks) {
    manager.appendMessage(message);
    for (let i = 0; i < expected; i++) assert.equal(await invoke(), "Normal findings.");
    assert((await invoke()).includes("consecutive-call limit reached"));
  }
  const blockedLeaf = manager.getLeafId();
  manager.branch(request);
  assert.equal(await invoke(), "Normal findings.", "abandoned lookup results never count");
  manager.branch(blockedLeaf);
  assert((await invoke()).includes("consecutive-call limit reached"), "tree navigation restores the streak, not a cached count");

  // A transcript override is a search source, never the source for throttling.
  const override = SessionManager.inMemory(root);
  override.appendMessage(user("Full original session"));
  saveSession(override, file);
  try {
    process.env.MECH_COMPACT_LOOKUP_SESSION_FILE = file;
    assert((await invoke()).includes("consecutive-call limit reached"));
    manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "later-reset", content: [text("Ordinary work")], isError: false, timestamp: Date.now() });
    assert.equal(await invoke(), "Normal findings.");
  } finally {
    delete process.env.MECH_COMPACT_LOOKUP_SESSION_FILE;
  }

  // Results need not exist yet: earlier siblings occupy slots even if the
  // runtime invokes all tools concurrently (or in reverse scheduling order).
  for (const reverse of [false, true]) {
    const batchManager = SessionManager.inMemory(root);
    batchManager.appendMessage(user("Batch request"));
    const ids = Array.from({ length: expected + 2 }, (_, i) => `batch-${i}`);
    batchManager.appendMessage(assistant([
      text("Narration beside the lookup calls must not bypass the cap."),
      ...ids.flatMap((id) => [toolCall("context_expand", { text: "stub" }, `expand-${id}`), toolCall("context_lookup", { question: "Evidence" }, id)]),
    ], "toolUse"));
    const order = reverse ? [...ids].reverse() : ids;
    const batchResults = await Promise.all(order.map(async (id) => [id, toolText(await ext.tools.context_lookup.execute(id, { question: "Evidence" }, undefined, undefined, { ...ctx, sessionManager: batchManager }))]));
    for (const [id, result] of batchResults) {
      assert.equal(result === "Normal findings.", ids.indexOf(id) < expected, "only the first configured number of siblings can run");
    }
  }
};
