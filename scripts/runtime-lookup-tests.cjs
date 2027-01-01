"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// Real SDK AgentSession + extension loader + tool pipeline. Only model transport
// and auth are stubbed; persistence ordering is owned by Pi, not this test.
module.exports = async function runtimeLookupTests(h) {
  const { jiti, piRoot, root, SessionManager, assistant, text, toolCall, toolText } = h;
  const { createAgentSession, ModelRuntime, SettingsManager } = await jiti.import("@earendil-works/pi-coding-agent");
  const { AssistantMessageEventStream, getCurrentTools } = await jiti.import("@earendil-works/pi-ai");
  const { Type } = await jiti.import("typebox");
  const { loadExtensions } = await import(pathToFileURL(path.join(piRoot, "dist/core/extensions/loader.js")).href);
  console.log("== Real Pi turns: assistant persistence, narration, same-batch limits, and parallel compatibility ==");
  for (const sequential of [true, false]) {
    const manager = SessionManager.inMemory(root);
    const loaded = await loadExtensions([path.resolve(__dirname, "../extensions/index.ts")], root);
    assert.deepEqual(loaded.errors, []);
    const definition = loaded.extensions[0].tools.get("context_lookup").definition;
    assert.equal(definition.executionMode, "sequential");
    if (!sequential) delete definition.executionMode; // Emulate a runtime ignoring this override.
    const observed = [];
    const original = definition.execute;
    definition.execute = async (id, args, signal, onUpdate, ctx) => {
      const branch = ctx.sessionManager.getBranch();
      assert(branch.some((e) => e.type === "message" && e.message.role === "assistant" && e.message.content.some((b) => b.type === "toolCall" && b.id === id)), "Pi persists the assistant tool-call message before execute");
      const result = await original(id, args, signal, onUpdate, ctx);
      observed.push([id, toolText(result)]);
      return result;
    };
    const loader = {
      getExtensions: () => loaded,
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => "Deterministic regression test.",
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources: () => {},
      reload: async () => {},
    };
    const runtime = await ModelRuntime.create({ authPath: path.join(root, "runtime-auth.json"), modelsPath: null, refreshOnCreate: false });
    runtime.hasConfiguredAuth = () => true;
    runtime.getAuth = async () => ({ auth: { apiKey: "test-only-no-network" } });
    let subagentCalls = 0;
    const lookupSessionIds = [];
    const thinkingLevel = sequential ? "medium" : "off";
    const lookup = (id) => toolCall("context_lookup", { question: "Recover prior evidence" }, id);
    const expand = (id) => toolCall("context_expand", { text: "prior evidence" }, id);
    const work = (id) => toolCall("ordinary_work", {}, id);
    const scripted = [
      assistant([text("Not found yet, let me use the three lookup slots."), lookup("a"), lookup("a2"), lookup("a3"), lookup("b")], "toolUse"),
      assistant([text("Let me narrate and try again."), lookup("c")], "toolUse"),
      assistant([expand("expansion")], "toolUse"),
      assistant([lookup("d")], "toolUse"),
      ...(sequential ? [assistant([expand("between"), lookup("e")], "toolUse")] : []),
      assistant([work("reset")], "toolUse"),
      assistant([lookup("f")], "toolUse"),
      ...(sequential ? [assistant([work("same-batch-reset"), lookup("g")], "toolUse")] : []),
      assistant([text("Done.")]),
    ];
    const declarations = [];
    let turns = 0;
    runtime.streamSimple = (_model, _context, options) => {
      const lookupCall = options.sessionId !== manager.getSessionId();
      if (lookupCall) {
        assert(!Object.hasOwn(options, "cacheRetention"));
        assert.equal(options.reasoning, thinkingLevel === "off" ? undefined : thinkingLevel);
        lookupSessionIds.push(options.sessionId);
        subagentCalls++;
      }
      if (!lookupCall) {
        declarations.push(JSON.stringify(getCurrentTools(_context.messages)));
        for (const m of _context.messages.filter(m => m.role === "toolResult" && m.toolName === "context_lookup")) {
          assert(!m.details?.citations, "provider request omits session-only citation metadata");
          assert(!toolText(m).includes("[[session:"));
        }
      }
      const source = manager.getBranch().find(e => e.type === "message" && e.message.role === "user");
      const message = lookupCall ? assistant([text(`Runtime findings. [[session:${source.id}]]`)]) : scripted[turns++];
      assert(message, "unexpected extra model turn");
      const stream = new AssistantMessageEventStream();
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end(message);
      return stream;
    };
    const model = { id: "stub-model", provider: "stub", api: "test", name: "Test model", baseUrl: "http://127.0.0.1:1/never", reasoning: true, input: ["text"], contextWindow: 100000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const { session } = await createAgentSession({
      cwd: root, agentDir: root, modelRuntime: runtime, model, resourceLoader: loader,
      sessionManager: manager, tools: ["context_lookup", "context_expand", "ordinary_work"], thinkingLevel,
      customTools: [{ name: "ordinary_work", label: "Ordinary work", description: "Test-only recovery boundary", parameters: Type.Object({}),
        execute: async () => ({ content: [text("Ordinary work done")], details: undefined }),
      }],
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }),
    });
    try {
      const notices = [];
      await session.bindExtensions({ mode: "json", uiContext: { notify: (message, level) => notices.push({ message, level }) },
        onError: (error) => { throw new Error(JSON.stringify(error)); } });
      session.agent.toolExecution = "parallel";
      await session.prompt("Recover prior evidence.");
      assert.equal(turns, scripted.length);
      const results = new Map(observed);
      for (const id of ["a", "a2", "a3"]) assert.equal(results.get(id), "Runtime findings.");
      assert(results.get("b")?.includes("consecutive-call limit reached"));
      assert(results.get("c")?.includes("consecutive-call limit reached"), "narration cannot reset the cap");
      assert(results.get("d")?.includes("consecutive-call limit reached"), "expansion cannot reset the cap");
      if (sequential) assert(results.get("e")?.includes("consecutive-call limit reached"), "same-message expansion cannot reset the cap");
      assert.equal(results.get("f"), "Runtime findings.", "ordinary-work result resets the streak");
      if (sequential) assert.equal(results.get("g"), "Runtime findings.", "ordinary work between same-message calls is a boundary");
      assert.equal(subagentCalls, sequential ? 5 : 4);
      assert.equal(new Set(lookupSessionIds).size, subagentCalls, "independent lookups have separate cache identities");
      const persisted = manager.getBranch().filter((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "context_lookup");
      assert.equal(persisted.length, observed.length);
      const firstUser = manager.getBranch().find(e => e.type === "message" && e.message.role === "user");
      assert.equal(persisted[0].message.details.citations[0].entryId, firstUser.id, "Pi retains citations on the raw branch");
      for (const e of persisted) assert.equal(toolText(e.message), results.get(e.message.toolCallId));

      // Five calls in one parallel-configured batch: block the fifth before
      // matching without changing the provider-facing tool declarations.
      scripted.push(assistant([1, 2, 3, 4, 5].map(i => expand(`lock-${i}`)), "toolUse"),
        assistant([lookup("fallback")], "toolUse"), assistant([text("Recovered.")]));
      await session.prompt("Recover another item.");
      const attempts = manager.getBranch().filter(e => e.type === "message" && e.message.role === "toolResult" &&
        e.message.toolCallId.startsWith("lock-")).map(e => toolText(e.message));
      assert.equal(attempts.length, 5);
      assert.doesNotMatch(attempts[2], /locked/);
      assert.match(attempts[3], /^No matching fragment.*locked.*context_lookup/);
      assert.match(attempts[4], /context_expand.*locked.*context_lookup/);
      assert(attempts[3].endsWith(attempts[4]), "blocked calls repeat the lock notice from the fourth failure");
      const [initial, locked, afterLookup] = declarations.slice(-3);
      const names = JSON.parse(initial).map(t => t.name);
      assert(names.includes("context_expand") && names.includes("context_lookup"));
      assert.equal(locked, initial, "the execution lock preserves the tool prefix");
      assert.equal(afterLookup, initial, "unlocking also preserves the tool prefix");
      assert.equal(observed.at(-1)[1], "Runtime findings.");

      if (sequential) {
        // The guard counts failed assistant batches, not identical questions
        // or siblings. Pi must actually stop before another provider request.
        const blocked = prefix => assistant([lookup(prefix + "-1"), lookup(prefix + "-2")], "toolUse");
        const exhaust = prefix => assistant([1, 2, 3].map(i => lookup(`${prefix}-${i}`)), "toolUse");
        const failures = prefix => Array.from({ length: 31 }, (_, i) => blocked(`${prefix}-${i}`));
        const start = turns;
        assert.equal(notices.length, 0, "ordinary refusals don't interrupt the run");
        scripted.push(exhaust("successful"), ...failures("denied"), blocked("final"));
        await session.prompt("Recover the history.");
        assert.equal(turns, start + 33);
        assert.equal(subagentCalls, 9, "only three new subagents run");
        assert.equal(manager.getBranch().at(-1).message.toolCallId, "final-2");
        assert.equal(notices.length, 1, "one interruption notice for the whole batch");
        assert.equal(notices[0].level, "warning");
        const replies = new Map(observed);
        assert.notEqual(replies.get("denied-7-1"), replies.get("denied-6-1"), "warning starts at round eight");
        assert.equal(new Set(declarations.slice(start)).size, 1);

        // The same limit also catches alternating refusals and misses, but
        // real work in the 32nd batch must still get its follow-up.
        scripted.push(exhaust("next"), ...failures("retry"), assistant([lookup("last"), work("sibling")], "toolUse"),
          assistant([lookup("after-sibling")], "toolUse"), assistant([text("Done.")]));
        await session.prompt("A new task.");
        assert.equal(notices.length, 1, "no interruption notice when a sibling succeeds");
        assert.equal(turns, scripted.length);
        assert.equal(observed.at(-1)[1], "Runtime findings.");
        scripted.push(exhaust("busy"), ...Array.from({ length: 32 }, (_, i) =>
          assistant([i % 2 ? expand(`miss-${i}`) : lookup(`blocked-${i}`)], "toolUse")));
        await session.prompt("Alternating failed recovery tools.");
        assert.equal(turns, scripted.length);
        assert.equal(manager.getBranch().at(-1).message.toolCallId, "miss-31");
        assert.equal(notices.length, 2, "a loop ending in expansion also notifies once");
      }
    } finally {
      session.dispose();
    }
  }
};
