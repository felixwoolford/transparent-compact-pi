"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { jitiAliases } = require("./pi-runtime.cjs");

module.exports = async function ({ factory, load, compact, SessionManager, root, makeContext, assistant, user, text, toolCall, jiti }) {
  console.log("== Tail thinking: checkpoint boundaries, provider switches and OpenAI Responses replay ==");
  const { convertToLlm } = await jiti.import("@earendil-works/pi-coding-agent");
  const ai = path.dirname(jitiAliases["@earendil-works/pi-ai"]);
  const { convertResponsesMessages } = await import(pathToFileURL(path.join(ai, "api/openai-responses-shared.js")).href);
  const manager = SessionManager.inMemory(path.join(root, "tail-thinking"));
  const ref = { current: manager }, ext = load(factory, ref);
  const model = { provider: "openai", api: "openai-responses", id: "llama-model-name", input: ["text"], contextWindow: 128000 };
  const ctx = { ...makeContext(manager, manager.getCwd()), model, abort: () => assert.fail("projection failed") };
  const reply = (content, stop) => ({ ...assistant(content, stop), api: model.api, provider: model.provider, model: model.id });
  const thinking = (id) => ({ type: "thinking", thinking: id, thinkingSignature: JSON.stringify({ type: "reasoning", id: `rs_${id}`, summary: [] }) });
  const call = (id) => toolCall("read", { path: id }, `call_${id}|fc_${id}`);
  const result = (id) => ({ role: "toolResult", toolCallId: call(id).id, toolName: "read", content: [text(`result_${id}`)], isError: false, timestamp: 1 });
  const project = (provider = model.provider) => {
    const messages = structuredClone(manager.buildSessionContext().messages);
    return ext.handlers.context_with_system({ messages }, { ...ctx, model: { ...model, provider } })?.messages ?? messages;
  };
  const wire = (messages) => JSON.parse(JSON.stringify(convertResponsesMessages(model, { messages: convertToLlm(messages) }, new Set([model.provider]))));
  const checkPair = (input, id, paired) => {
    const items = input.filter((item) => item.call_id === `call_${id}`);
    assert.deepEqual(items.map((item) => item.type), ["function_call", "function_call_output"], "one real result, no synthetic duplicate");
    assert.equal(items[0].id, paired ? `fc_${id}` : undefined);
    assert.equal(items[1].output, `result_${id}`);
  };
  const first = manager.appendMessage(user("Earlier turn"));
  const native = manager.appendMessage(reply([thinking("native"), call("native")], "toolUse"));
  const output = manager.appendMessage(result("native"));
  const tail = manager.appendMessage(user("Kept user"));
  const omitted = manager.appendMessage(reply([thinking("edited_out")]));
  manager.appendMessage(reply([{ ...thinking("only"), thinking: "", redacted: true }]));
  manager.appendMessage(reply([thinking("tail"), call("a"), call("b")], "toolUse"));
  manager.appendMessage(result("b"));
  manager.appendMessage(result("a"));
  manager.appendMessage(reply([call("plain")], "toolUse"));
  manager.appendMessage(result("plain"));
  manager.appendMessage(reply([text("visible"), thinking("old")]));
  assert(JSON.stringify(project("llama.cpp")).includes("rs_tail"), "no stripping before compaction");
  await compact(ext, ctx, [first, native, output], tail);
  manager.appendContextEdit(omitted, null);
  const reminder = ext.handlers.before_agent_start({}, ctx).message;
  manager.appendCustomMessageEntry(reminder.customType, reminder.content, false, reminder.details);
  // All assistant timestamps are deliberately identical, including this new message.
  const fresh = manager.appendMessage(reply([thinking("fresh"), call("fresh")], "toolUse"));
  manager.appendMessage(result("fresh"));
  const before = structuredClone(manager.getBranch());
  for (const provider of ["openai", "ollama", "other"]) assert(JSON.stringify(project(provider)).includes("rs_tail"));
  for (const provider of ["llama", "llama.cpp", "LLAMA-CPP", "local-llamacpp"]) {
    const messages = project(provider), json = JSON.stringify(messages);
    assert(!/rs_(only|tail|old|edited_out)|Thinking omitted/.test(json));
    assert(json.includes("rs_fresh") && json.includes("visible") && json.includes("call_a|fc_a"));
    assert.equal(messages.filter((m) => m.role === "assistant").length, 4);
  }
  ref.settings = { transparentCompact: { dropTailThinking: "off" } };
  assert(JSON.stringify(project("llama.cpp")).includes("rs_tail"));
  checkPair(wire(project()), "a", true);
  ref.settings.transparentCompact.dropTailThinking = "on";
  const changed = structuredClone(manager.buildSessionContext().messages);
  changed.find((m) => m.role === "assistant").content = [text("prior extension replacement")];
  const unaligned = ext.handlers.context_with_system({ messages: changed }, ctx).messages;
  assert(JSON.stringify(unaligned).includes("rs_tail"), "do not guess the boundary after an unrelated context transform");
  const stripped = project(), input = wire(stripped);
  assert.deepEqual(input.filter((m) => m.type === "reasoning").map((m) => m.id), ["rs_fresh"]);
  for (const id of ["a", "b"]) checkPair(input, id, false);
  for (const id of ["plain", "fresh"]) checkPair(input, id, true);
  assert.deepEqual(manager.getBranch(), before);
  assert.deepEqual(ext.handlers.context_with_system({ messages: stripped }, ctx)?.messages ?? stripped, stripped);
  // Plain Chat Completions thinking uses a field name, not a signed reasoning item.
  const local = SessionManager.inMemory(path.join(root, "llama-tail"));
  const localExt = load(factory, { current: local });
  const localModel = { ...model, api: "openai-completions", provider: "llama.cpp", id: "qwen" };
  const localCtx = { ...ctx, sessionManager: local, model: localModel };
  const think = (thinking) => ({ type: "thinking", thinking, thinkingSignature: "reasoning_content" });
  const add = (content) => local.appendMessage({ ...assistant(content), api: localModel.api, provider: localModel.provider, model: localModel.id });
  const start = local.appendMessage(user("Earlier")), boundary = local.appendMessage(user("Recent"));
  add([think("Discard this. Still 3.14 left."), text("visible"), think("Open src/main.ts.")]);
  add([think("One. Two. Three")]);
  add([think("Only one.")]);
  add([{ ...think("Signed data"), thinkingSignature: "opaque" }, text("other")]);
  await compact(localExt, localCtx, [start], boundary);
  add([think("Fresh. Keep. All.")]);
  const raw = local.buildSessionContext().messages;
  const localInput = localExt.handlers.context_with_system({ messages: structuredClone(raw) }, localCtx).messages;
  assert.deepEqual(localInput.filter(m => m.role === "assistant").map(m => m.content), [
    [text("visible"), think("Still 3.14 left.\nOpen src/main.ts.")], [think("Two. Three")], [think("Only one.")],
    [text("other")], [think("Fresh. Keep. All.")],
  ]);
  const { retainedTailMessages } = await jiti.import(path.resolve(__dirname, "../extensions/lib/turn-context.ts"));
  const branch = local.getBranch();
  const estimated = retainedTailMessages(branch, boundary, branch.findIndex(e => e.type === "compaction"), localModel);
  assert.deepEqual(estimated, localInput.slice(1), "the estimate includes the same excerpts as the request");
  assert.deepEqual(local.buildSessionContext().messages, raw);
  // Replaying a previous turn as PROSE+TOOLS already removes reasoning, even with the tail setting off.
  for (const mode of ["tools", "full"]) {
    const marker = "slot";
    manager.appendCompaction(marker, fresh, 1000, { kind: "mech-compact", fidelity: { [first]: mode },
      slots: [{ turnId: first, mode, offset: 0, marker }] }, true);
    manager.appendCustomEntry("transparent-compact:settings", { dropTailThinking: mode === "tools" ? "off" : "on" });
    const projected = project(), replay = wire(projected);
    checkPair(replay, "native", mode === "full");
    checkPair(replay, "fresh", mode === "tools");
    assert.equal(JSON.stringify(projected).includes("[Thinking omitted]"), mode === "tools");
    assert.equal(JSON.stringify(projected).includes("rs_native"), mode === "full");
  }
};
