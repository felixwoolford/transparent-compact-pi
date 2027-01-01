"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { locationId } = require('./location-test-helpers.cjs');

module.exports = async function ({ ext, SessionManager, root, compact, makeContext, assistant, toolCall, text, user, searchTool }) {
  console.log("== Checkpoint evidence: per-call outcomes, removed document contents, and closing rule ==");
  const cwd = path.join(root, "checkpoint-evidence");
  fs.mkdirSync(cwd);
  const manager = SessionManager.inMemory(cwd);
  const ids = [];
  const append = (message) => ids.push(manager.appendMessage(message));
  const call = (name, args, id) => assistant([toolCall(name, args, id)], "toolUse");
  const result = (id, name, isError) => ({ role: "toolResult", toolCallId: id, toolName: name,
    isError, content: [text("REMOVED_EVIDENCE_SECRET: ERROR; tests failed; document says N=99")], timestamp: 0 });
  append(user("Inspect SPEC.md and run the checks."));
  append(assistant([
    text("All checks passed."),
    toolCall("bash", { command: "check" }, "ok"),
    toolCall("read", { path: "missing.md" }, "error"),
  ], "toolUse"));
  // Parallel results arrive in reverse order. Output text must not determine status.
  append(result("error", "read", true));
  append(result("ok", "bash", false));
  append(call("read", { path: "unfinished.md" }, "unfinished"));
  append(call("read", { path: "missing-status.md" }, "missing-status"));
  append(result("missing-status", "read", undefined));
  append(call("read", { path: "wrong-name.md" }, "wrong-name"));
  append(result("wrong-name", "write", false));
  append(result("too-early", "read", false));
  append(call("read", { path: "before-call.md" }, "too-early"));
  append(call("bash", { command: "first-reuse" }, "reuse"));
  append(result("reuse", "bash", false));
  append(call("bash", { command: "second-reuse" }, "reuse"));
  append(result("reuse", "bash", true));
  append(assistant([
    toolCall("read", { path: "duplicate-a.md" }, "duplicate"),
    toolCall("read", { path: "duplicate-b.md" }, "duplicate"),
  ], "toolUse"));
  append(result("duplicate", "read", false));
  append(result("duplicate", "read", true));
  append(call("read", { path: "outside-selection.md" }, "outside-selection"));
  // Exists on the raw branch but is not selected for this compaction.
  manager.appendMessage(result("outside-selection", "read", false));
  const kept = manager.appendMessage(user("Retained tail"));
  const ctx = makeContext(manager, cwd);
  const c = await compact(ext, ctx, ids, kept, "manual", {
    read: new Set(["SPEC.md", "docs/a guide.md"]), written: new Set(), edited: new Set(["changed.ts"]),
  });
  assert(c.summary.replace(/; \[Tool\d+\]: /g, '; ').includes(`bash "check"; read ${locationId(c, 'missing.md')} [tool error]`));
  assert(c.summary.includes('[Assistant]: All checks passed.'), "assistant prose stays verbatim, not endorsed");
  assert(c.summary.includes('bash "first-reuse"'));
  assert(c.summary.includes('bash "second-reuse" [tool error]'));
  for (const file of ["unfinished.md", "missing-status.md", "wrong-name.md", "before-call.md", "duplicate-a.md", "duplicate-b.md", "outside-selection.md"]) {
    assert(c.summary.includes(`read ${locationId(c, file)} [unknown]`), file);
  }
  assert(!c.summary.includes("REMOVED_EVIDENCE_SECRET"), "neither successful nor failed output bodies leak");
  for (const file of ["docs/a guide.md", "changed.ts"]) assert(!c.summary.includes(file), "operation metadata is not a separate inventory in context");
  assert.deepEqual(c.details.readFiles, ["SPEC.md", "docs/a guide.md"], "metadata retains bare paths");
  assert.deepEqual(c.details.modifiedFiles, ["changed.ts"]);
  const rule = c.summary.split("\n").find((line) => line.startsWith("**Compacted checkpoint boundary:**"));
  assert(rule, "checkpoint has a closing evidence rule");
  assert(c.summary.includes(`</locations>\n\n${rule}\n\nConversation`), "rule sits after the location dictionary, immediately before the tail boundary");
  const next = manager.appendMessage(user("Next retained tail"));
  const repeated = await compact(ext, ctx, [kept], next);
  assert(repeated.summary.includes('bash "check"'), "signatures persist in saved uncapped spans");
  assert(!repeated.summary.includes("docs/a guide.md"), "repeated compaction does not reintroduce operation inventories");
  assert.equal(repeated.summary.split(rule).length - 1, 1, "closing rule is not nested on repeated compaction");

  const split = SessionManager.inMemory(cwd);
  const a = split.appendMessage(call("read", { path: "split.md" }, "split"));
  const t = split.appendMessage(result("split", "read", true));
  const tail = split.appendMessage(assistant([text("Kept tail")]));
  const splitResult = await ext.handlers.session_before_compact({
    branchEntries: split.getBranch(), reason: "threshold", signal: new AbortController().signal,
    preparation: { messagesToSummarize: [split.getEntry(a).message], turnPrefixMessages: [split.getEntry(t).message],
      isSplitTurn: true, firstKeptEntryId: tail, tokensBefore: 1000 },
  }, makeContext(split, cwd));
  assert(splitResult.compaction.summary.includes(`read ${locationId(splitResult.compaction, 'split.md')} [tool error]`), "pairing spans both preparation arrays");
  assert(splitResult.compaction.summary.includes(rule), "rule is present without any file inventory");

  const old = SessionManager.inMemory(cwd);
  const oldTail = old.appendMessage(user("Old retained tail"));
  const oldLine = '[Assistant tool calls] (outputs removed): read(path="OLD.md")';
  const oldOk = '[Assistant tool calls] (outputs removed): bash(command="old-check") [ok]';
  const oldCustom = '[Custom]: LEGACY_CUSTOM_BODY';
  old.appendCompaction("OLD_CHECKPOINT", oldTail, 1000, {
    kind: "mech-compact", readFiles: ["OLD.md"], modifiedFiles: [],
    span: { at: "2026-01-01T00:00:00Z", reason: "manual", lines: [oldLine, oldOk, oldCustom] },
  }, true);
  const newTail = old.appendMessage(user("New retained tail"));
  const legacy = await compact(ext, makeContext(old, cwd), [oldTail], newTail);
  const legacyLines = legacy.summary.split("\n");
  for (const line of [oldLine, oldOk]) assert(legacyLines.includes(line), "old tool rows are not rewritten with guessed outcomes");
  assert(legacyLines.includes(oldCustom), "previously saved custom-message bodies are not migrated");
  assert(!legacy.summary.includes("<locations "), "opaque prose does not create dictionary references");
  console.log("== Custom messages: generic bounded stubs, raw recovery, and repeated compaction ==");
  const custom = SessionManager.inMemory(cwd);
  // The cap is off: removing bodies is compaction policy, not size trimming.
  custom.appendCustomEntry("transparent-compact:cap-compaction", { mode: "off", budget: { unit: "chars", value: 80000 } });
  const cases = [
    { type: "shell-background-result", content: '<shell_background_result id="bg-4">\n[bg-4 · failed · exit 1 · 31.7s]\n' + "one longer line of process output\n".repeat(450) + "CUSTOM_OUTPUT_SECRET", display: true },
    { type: "shell-background-ready", content: "Background result ready: bg-4.", display: true },
    { type: "another-extension", content: [text("first block"), { type: "image", data: "CUSTOM_IMAGE_SECRET", mimeType: "image/png" }, text("second block")], display: true },
    { type: "unrelated:instructions", content: [text("CUSTOM_INSTRUCTIONS_SECRET"),
      { type: "image", data: "CUSTOM_IMAGE_SECRET", mimeType: "image/png" }], display: false },
    { type: "empty", content: "", display: true },
    { type: 'long\n"' + "x".repeat(1000), content: "CUSTOM_LONG_TYPE_SECRET", display: false },
  ];
  const customIds = cases.map((c) => custom.appendCustomMessageEntry(c.type, c.content, c.display,
    { arbitrary: "CUSTOM_DETAILS_SECRET" }));
  const originals = customIds.map((id) => structuredClone(custom.getEntry(id)));
  const customTail = custom.appendCustomMessageEntry("retained", "CUSTOM_TAIL_VERBATIM", true);
  const customCtx = makeContext(custom, cwd);
  const customResult = await compact(ext, customCtx, customIds, customTail);
  const stubs = customResult.details.span.lines;
  assert.equal(stubs.length, cases.length);
  const targets = customResult.details.expansionTargets;
  assert.deepEqual(targets.map(t => t.source.entryId), customIds.slice(0, 3), "only displayed text is expandable");
  assert(stubs[0].includes("[bg-4 · failed · exit 1 · 31.7s]"));
  assert(stubs[0].split(" → ")[1].length <= 160 && JSON.parse(stubs[0].split(" → ")[1]).endsWith("…"));
  assert(stubs[1].includes(cases[1].content));
  assert(stubs[2].includes('"first block\\nsecond block"'));
  assert(stubs.every((line) => line.length < 360 && !line.includes("\n")),
    "even multiline/oversized types produce bounded one-line stubs");
  assert(stubs.at(-1).includes("…"), "long custom types are abbreviated like tool arguments");
  for (const checkpoint of [customResult.summary, JSON.stringify(customResult.details)]) {
    for (const secret of ["CUSTOM_OUTPUT_SECRET", "CUSTOM_INSTRUCTIONS_SECRET", "CUSTOM_IMAGE_SECRET", "CUSTOM_DETAILS_SECRET", "CUSTOM_LONG_TYPE_SECRET"])
      assert(!checkpoint.includes(secret), secret);
  }
  assert.deepEqual(customIds.map((id) => custom.getEntry(id)), originals, "original session entries remain intact");
  const recovered = await searchTool(ext, customCtx, "show_entry", { id: customIds[0], maxLines: 1000 });
  assert(recovered.includes(cases[0].content), "the full custom body remains recoverable from raw history");
  assert(custom.buildSessionContext().messages.some((m) => m.role === "custom" && m.content === "CUSTOM_TAIL_VERBATIM"),
    "custom messages in Pi's retained tail remain verbatim");
  const customNextTail = custom.appendMessage(user("Next custom tail"));
  const customRepeated = await compact(ext, customCtx, [customTail], customNextTail);
  for (const stub of stubs) assert(customRepeated.summary.includes(stub), "saved stubs survive repeated compaction");
  assert(!customRepeated.summary.includes("CUSTOM_OUTPUT_SECRET"));
  // Exercise the public quote/continuation protocol after a second compaction.
  const expand = async (query) => (await ext.tools.context_expand.execute("custom", query, undefined, undefined, customCtx)).content[0].text;
  assert(!(await expand({ text: stubs[0] })).includes("CUSTOM_OUTPUT_SECRET"));
  custom.appendCustomEntry("transparent-compact:settings", { maxExpansionChars: cases[0].content.length });
  const firstPage = await expand({ text: stubs[0] });
  const cursor = /^cursor: ([\w-]+)$/m.exec(firstPage)?.[1]; assert(cursor);
  const body = (reply) => reply.slice(reply.indexOf("\n") + 1).split("\n\nMore content is available.")[0];
  assert.equal(body(firstPage) + body(await expand({ text: stubs[0], cursor })), cases[0].content);
  assert.equal(body(await expand({ text: cases[1].content })), cases[1].content, "readiness does not expand to a different event");
  assert.equal(body(await expand({ text: "first block" })), "first block\nsecond block");
  assert(!(await expand({ text: "CUSTOM_OUTPUT_SECRET" })).startsWith("Historical expansion"), "omitted text is not indexed");
  assert(!(await expand({ text: "unrelated:instructions" })).startsWith("Historical expansion"));
  custom.getEntry(customIds[1]).content = "different notice";
  assert((await expand({ text: cases[1].content })).includes("unavailable"), "a different source cannot satisfy the saved digest");
  assert.deepEqual(fs.readdirSync(cwd), [], "evidence metadata requires no disk snapshots");
};
