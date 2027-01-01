"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");

module.exports = async function expansionLimitTests(h) {
  const { factory, load, root, SessionManager, compact, makeContext, user, assistant, text, toolCall, toolText, saveSession } = h;
  console.log("== Expansion limits: whole sources, delivered pages, branch budgets and transient rejections ==");
  const manager = SessionManager.inMemory(root), ctx = makeContext(manager, root);
  const ext = load(factory, { current: manager });
  const execute = (id, args, context = ctx) => ext.tools.context_expand.execute(id, args, undefined, undefined, context);
  const options = data => manager.appendCustomEntry("transparent-compact:settings", data);
  const result = (id, reply) => manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "context_expand",
    content: reply.content, details: reply.details, isError: !!reply.isError, timestamp: 1 });
  const attempt = async (id, args) => {
    manager.appendMessage(assistant([toolCall("context_expand", args, id)], "toolUse"));
    const reply = await execute(id, args);
    result(id, reply);
    return reply;
  };
  const refused = (reply, reason) => {
    assert(reply.isError);
    assert.equal(reply.details?.expansionLimit, reason);
    assert.equal(toolText(reply).includes("lookup"), Object.keys(ext.tools).length > 1);
    assert.doesNotMatch(toolText(reply), /SECRET|cursor:|locked/);
  };
  const view = (context = ctx) => {
    const messages = context.sessionManager.buildSessionContext().messages;
    return ext.handlers.context_with_system({ messages }, context)?.messages ?? messages;
  };
  const large = { text: "OVERSIZE_PROMPT" }, fits = { text: "AT_BOUNDARY" };
  const ids = [manager.appendMessage(user(fits.text.padEnd(12000, "a"))),
    manager.appendMessage(user(large.text.padEnd(11995, "b") + "SECRET"))];
  const tail = manager.appendMessage(user("First tail"));
  const first = await compact(ext, ctx, ids, tail);
  const fresh = manager.getLeafId();
  // A 12,001-character source is refused before a 12,000-character first page.
  for (let i = 0; i < 5; i++) refused(await attempt(`large-${i}`, large), "size");
  const accepted = await attempt("at-limit", fits);
  assert(!accepted.isError && toolText(accepted).endsWith("a".repeat(11989)));
  // Two such replies fit in 10k estimated tokens; another would exceed 35k characters.
  assert(!(await attempt("second", fits)).isError);
  const beforeThird = manager.getLeafId();
  manager.appendMessage(user("More work"));
  manager.appendCustomEntry("transparent-compact:filter-revision", { compactionId: first.id, summary: first.summary,
    expansionTargets: first.details.expansionTargets, filteredTurnIds: [], keptAsideTurnIds: [], readRetention: first.details.readRetention });
  refused(await attempt("third", fits), "budget");
  const spent = path.join(root, "limits-spent.jsonl");
  saveSession(manager, spent);
  for (const sm of [SessionManager.open(spent), SessionManager.forkFrom(spent, root, path.join(root, "limit-forks"))])
    refused(await execute("resumed", fits, makeContext(sm, root)), "budget");
  options({ expansionBudgetTokens: 0 });
  assert(!(await execute("unlimited-budget", fits)).isError);
  refused(await execute("independent-size", large), "size");
  manager.branch(beforeThird);
  refused(await execute("still-spent", fits), "budget");
  manager.branch(fresh);
  assert(!(await execute("unspent", fits)).isError);

  // Paging remains available when permitted. Charge only a page actually
  // delivered, including framing, and never bypass the source cap with a cursor.
  options({ maxExpansionChars: 0 });
  const page = await attempt("first-page", large);
  const cursor = /^cursor: (\S+)$/m.exec(toolText(page))?.[1];
  assert(cursor && !page.isError);
  const next = { ...large, cursor };
  options({ maxExpansionChars: 12000 });
  refused(await execute("no-bypass", next), "size");
  options({ maxExpansionChars: 12001 });
  const last = await execute("last-page", next);
  assert(!last.isError && toolText(last).endsWith("T"));
  const sufficient = Math.ceil((toolText(page).length + toolText(last).length) / 3.5);
  options({ expansionBudgetTokens: sufficient - 1 });
  refused(await attempt("over-by-one", next), "budget");
  options({ expansionBudgetTokens: sufficient });
  assert(!(await attempt("exact", next)).isError, "rejections consume no budget");
  manager.branch(fresh);

  // Interleave a refusal with a successful sibling and a normal miss, then
  // leave them all in the verbatim tail through a compaction and a resume.
  const keep = manager.appendMessage(user("Keep the following batch"));
  const batch = manager.appendMessage(assistant([text("Keep this prose."), toolCall("context_expand", large, "denied"),
    toolCall("read", { path: "kept.ts" }, "sibling"), toolCall("context_expand", { text: "wrong quote" }, "miss")], "toolUse"));
  const denied = result("denied", await execute("denied", large));
  manager.appendMessage({ role: "toolResult", toolCallId: "sibling", toolName: "read", content: [text("KEEP_OUTPUT")], isError: false, timestamp: 1 });
  result("miss", await execute("miss", { text: "wrong quote" }));
  assert(view().some(m => m.toolCallId === "denied"));
  const paid = await attempt("paid", fits);
  assert(!paid.isError);
  options({ expansionBudgetTokens: 3500 });
  refused(await attempt("budget-denied", fits), "budget");
  const before = JSON.stringify(manager.getEntry(batch));
  await compact(ext, ctx, [tail], keep);
  const filename = path.join(root, "limits-session.jsonl");
  saveSession(manager, filename);
  for (const sm of [manager, SessionManager.open(filename)]) {
    const context = makeContext(sm, root), projected = view(context);
    assert(!JSON.stringify(projected).includes("denied"));
    assert(projected.some(m => m.toolCallId === "paid"), "successful results survive in the tail");
    const kept = projected.find(m => m.role === "assistant" && m.content.some(b => b.id === "sibling"));
    assert.deepEqual(kept.content.map(b => b.id || b.text), ["Keep this prose.", "sibling", "miss"]);
    assert(projected.some(m => m.toolCallId === "miss") && projected.some(m => m.toolCallId === "sibling"));
    assert(!(await execute("reset", fits, context)).isError, "compaction resets the budget even with a retained tail");
    assert.equal(JSON.stringify(sm.getEntry(batch)), before);
    assert.equal(sm.getEntry(denied).message.details.compactionId, first.id);
  }
  // The same batch now enters a span. Preserve original block indexes.
  const spanIds = manager.getBranch().slice(manager.getBranch().findIndex(e => e.id === keep)).filter(e => e.type === "message").map(e => e.id);
  const finalTail = manager.appendMessage(user("Final tail"));
  const third = await compact(ext, ctx, spanIds, finalTail);
  const lines = third.details.span.lines.join("\n");
  assert(!lines.includes(large.text));
  assert.equal((lines.match(/context_expand\(/g) || []).length, 2, "only the normal miss and paid expansion remain");
  const target = third.details.expansionTargets.find(t => t.source.callId === "sibling");
  assert.equal(target.source.blockIndex, 2);
  assert.match(toolText(await execute("recover", { text: target.handle })), /KEEP_OUTPUT/);

  // Candidate lists are visible context too. Charge successes, not miss or refusal notices.
  const ambiguous = { text: "[User]: " };
  const choices = await execute("choices", ambiguous);
  assert.match(toolText(choices), /matches\. To expand/);
  options({ expansionBudgetTokens: Math.ceil(toolText(choices).length / 3.5) });
  assert(!(await attempt("paid-choices", ambiguous)).isError);
  refused(await attempt("more-choices", ambiguous), "budget");

  // The budget is too small for either result. Changing targets must not
  // allow unlimited empty rounds, even when no matching failures occur.
  options({ expansionBudgetTokens: 1 });
  manager.appendMessage(user("Try several sources"));
  for (let i = 1; i <= 31; i++) {
    const reply = await attempt(`cycle-${i}`, [large, fits, ambiguous][i % 3]);
    assert(reply.isError && reply.details.expansionLimit);
    assert(!reply.terminate);
    if (i >= 8) assert.doesNotMatch(toolText(reply), /lookup/);
  }
  const beforeStop = manager.getLeafId();
  const stopped = await attempt("end-cycle", fits);
  assert(stopped.terminate && stopped.isError && stopped.details.expansionLimit === "budget");
  manager.branch(beforeStop);
  options({ expansionBudgetTokens: 0 });
  const success = await attempt("last-chance", fits);
  assert(!success.terminate && !success.isError, "a useful 32nd round still works");
  options({ expansionBudgetTokens: 1 });
  assert(!(await attempt("fresh-streak", fits)).terminate);
};
