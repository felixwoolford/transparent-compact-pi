"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");

// Exercise both sides through AgentSession, then run the real Responses
// serializer offline. A matching logical tool list alone is not a cache test:
// Pi can fold later declarations into the head for some model capabilities.
module.exports = async function forkLookupTests(h, { loader, loadExtensions, runtime, model }) {
  const { jiti, root, SessionManager, assistant, user, text, toolCall, toolText } = h;
  const { createAgentSession, SettingsManager } = await jiti.import("@earendil-works/pi-coding-agent");
  const { AssistantMessageEventStream, streamSimple } = await jiti.import("@earendil-works/pi-ai");
  const { Type } = await jiti.import("typebox");
  console.log("== Lookup fork: shared serialized prefix, private transcript dispatch, cache accounting ==");
  const { LookupRequest } = await jiti.import(path.resolve(__dirname, "../extensions/lib/lookup-fork.ts"));
  const ctx = { sessionManager: SessionManager.inMemory(root), model };
  const request = new LookupRequest([
    { role: "system", content: "Prompt", toolsAdded: [{ name: "context_lookup" }] },
    user([{ type: "image", data: "blocked-image", mimeType: "image/png" }]),
  ], ctx, { images: { blockImages: true } });
  const ids = ["same", "session", "model"];
  request.bind(assistant(ids.map(id => toolCall("context_lookup", { question: "Evidence?" }, id)), "toolUse"));
  assert(!request.fork("unrelated", ctx));
  assert(!request.fork("session", { ...ctx, sessionManager: SessionManager.inMemory(root) }));
  assert(!request.fork("model", { ...ctx, model: { ...model, id: "other" } }));
  const fork = request.fork("same", ctx);
  assert(fork && !JSON.stringify(fork.prefix).includes("blocked-image"));
  assert(!request.fork("same", ctx), "a request cannot be reused by replaying a call id");
  for (const [api, native] of [["openai-responses", true], ["openai-responses", false], ["openai-codex-responses", true]]) {
    const loaded = await loadExtensions([path.resolve(__dirname, "../extensions/index.ts")], root);
    assert.deepEqual(loaded.errors, []);
    const manager = SessionManager.inMemory(root);
    manager.appendMessage({ role: "system", content: "Original system prompt", timestamp: 0 });
    const hidden = manager.appendMessage(user("Hidden evidence: CORRECTION-42"));
    manager.appendCompaction("A checkpoint the requester can see", null, 5000);
    const codex = api === "openai-codex-responses";
    if (codex) {
      // An earlier hook changes the actual request after the logical snapshot.
      loaded.extensions[0].handlers.get("before_provider_request").unshift(({ payload }) => ({ ...payload,
        instructions: "Wire-only system prompt", input: [...payload.input, { role: "developer", content: "Wire-only update" }] }));
    }
    const selected = { ...model, provider: codex ? "openai-codex" : "openai", api, reasoning: true,
      compat: { supportsAdditionalTools: native, supportsMidConvoSystemMessages: native } };
    const lookup = (id) => toolCall("context_lookup", { question: `Which correction? ${id}` }, id);
    const search = (tool, args) => native ? toolCall(`transcript_${tool}`, args, tool)
      : toolCall("context_lookup", { question: JSON.stringify({ tool, args }) }, tool);
    const script = [
      [lookup("one"), lookup("two")],
      [toolCall("ordinary_work", {}, "denied"), lookup("recursive"), search("grep", { pattern: "CORRECTION-42" })],
      [text("First finding")],
      [search("list_entries", {}), search("show_entry", { id: hidden })],
      [text("Second finding")],
      [text("Main agent done")],
    ];
    const requests = [];
    let sideEffects = 0;
    runtime.complete = async () => { throw new Error("Unexpected independent lookup"); };
    runtime.streamSimple = (target, context, options) => {
      const content = script[requests.length];
      assert(content, "unexpected extra request");
      const req = { target, messages: structuredClone(context.messages), options };
      requests.push(req);
      const message = { ...assistant(content, content.some(b => b.type === "toolCall") ? "toolUse" : "stop"),
        api: target.api, provider: target.provider, model: target.id };
      message.usage = { ...message.usage, input: 100, cacheRead: 4900, totalTokens: 5000 };
      const stream = new AssistantMessageEventStream();
      const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "offline" } };
      const apiKey = codex ? `test.${Buffer.from(JSON.stringify(claims)).toString("base64")}.test` : "offline";
      streamSimple(target, context, { apiKey, sessionId: options.sessionId, reasoning: options.reasoning,
        maxTokens: options.maxTokens, fetch: () => assert.fail("unexpected network request"),
        onPayload: async payload => {
          req.body = await options.onPayload?.(payload, target) ?? payload;
          throw new Error("captured offline");
        } }).result().then(resp => {
          req.error = resp.errorMessage;
          stream.push({ type: "done", reason: message.stopReason, message });
          stream.end(message);
        });
      return stream;
    };
    const { session } = await createAgentSession({
      cwd: root, agentDir: root, modelRuntime: runtime, model: selected, thinkingLevel: "high",
      resourceLoader: { ...loader, getExtensions: () => loaded }, sessionManager: manager,
      tools: ["context_lookup", "ordinary_work"],
      customTools: [{ name: "ordinary_work", label: "Work", description: "Not a transcript operation", parameters: Type.Object({}),
        execute: async () => { sideEffects++; return { content: [text("unsafe")], details: undefined }; } }],
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
        transparentCompact: { lookupFork: true, lookupModel: "anthropic/claude-sonnet-4-5" } }),
    });
    try {
      await session.bindExtensions({ mode: "json", onError: e => { throw new Error(JSON.stringify(e)); } });
      await session.prompt("Find the result from the previous checkpoint.");
      const results = manager.getBranch().filter(e => e.type === "message" && e.message.role === "toolResult").map(e => e.message);
      assert.deepEqual(results.map(toolText), ["First finding", "Second finding"]);
      assert.equal(requests.length, script.length);
      assert.equal(sideEffects, 0);
      for (const result of results) {
        assert.equal(result.details.mode, "fork");
        assert.equal(result.details.transport, native ? "inline" : "context_lookup");
        assert.equal(result.details.calls, 2);
        assert.equal(result.details.firstCacheRead, 4900);
        assert.equal(result.details.firstInput, 5000);
        assert.equal(result.usage.cacheRead, 9800);
      }
      const [parent, first, followup, sibling, writeup, resumed] = requests;
      assert(JSON.stringify(parent.messages).includes("A checkpoint the requester can see"));
      assert(!JSON.stringify(first.messages).includes("CORRECTION-42"));
      assert(!JSON.stringify(sibling.messages).includes("CORRECTION-42"));
      assert.match(JSON.stringify(first.messages.at(-1)), /Which correction\? one/);
      assert.match(JSON.stringify(sibling.messages.at(-1)), /Which correction\? two/);
      assert.deepEqual(followup.messages.slice(-3).map(m => m.isError), [true, true, false]);
      assert.match(toolText(followup.messages.at(-1)), /CORRECTION-42/);
      assert.match(toolText(writeup.messages.at(-1)), /CORRECTION-42/);
      assert(!/CORRECTION-42|transcript_grep|denied|recursive/.test(JSON.stringify(resumed.messages)));
      const base = parent.body;
      assert(base, parent.error);
      if (codex) assert.equal(base.input.at(-1).content, "Wire-only update");
      assert.equal(base.prompt_cache_key, manager.getSessionId());
      for (const req of [first, followup, sibling, writeup]) {
        assert.equal(req.target.id, parent.target.id);
        assert.equal(req.options.sessionId, parent.options.sessionId);
        assert.equal(req.options.reasoning, parent.options.reasoning);
        assert.equal(req.options.disableContinuation, true);
        assert.deepEqual(req.messages.slice(0, parent.messages.length), parent.messages);
        const body = req.body;
        assert(body, req.error);
        assert(!JSON.stringify(body).includes("lookup-boundary-"));
        assert.equal(body.instructions, base.instructions);
        assert.equal(body.prompt_cache_key, base.prompt_cache_key);
        assert.deepEqual(body.tools, base.tools);
        assert.deepEqual(body.reasoning, base.reasoning);
        assert.equal(JSON.stringify(body.input.slice(0, base.input.length)), JSON.stringify(base.input));
        assert.equal(body.input.slice(base.input.length).some(item => item.type === "additional_tools"), native);
      }
    } finally { session.dispose(); }
  }
};
