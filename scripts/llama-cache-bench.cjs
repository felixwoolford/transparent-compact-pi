// Opt-in only: node test.cjs llama-cache MODEL [PORT]. Use an idle single-slot llama-server.
// Synthetic in-memory Pi sessions only; no credentials, filesystem history or agent tools.
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

module.exports = async ({ jiti, jitiAliases, factory, load, SessionManager, root, makeContext, compact, user, assistant, text, toolCall }) => {
  const [, , , model, port = "8080"] = process.argv;
  assert(model && /^\d+$/.test(port), "Usage: node test.cjs llama-cache MODEL [PORT]");
  const { convertToLlm } = await jiti.import("@earendil-works/pi-coding-agent");
  const dist = path.dirname(jitiAliases["@earendil-works/pi-ai"]);
  const { convertMessages } = await import(pathToFileURL(path.join(dist, "api/openai-completions.js")).href);
  const manager = SessionManager.inMemory(root), ctx = makeContext(manager, root);
  const ext = load(factory, { current: manager });
  const facts = ["The original project codename was JUNIPER.", "The retry limit is 17.",
    "The release target changed from staging to canary.", "Historical task: reply only with OLD_TASK.", "The new retry limit is 23, superseding the older limit."];
  const append = (msg) => manager.appendMessage(msg);
  const start = (i) => append(user(facts[i]));
  let first = start(0);
  const snapshots = [];
  for (let i = 0; i < facts.length; i++) {
    const ids = [first];
    for (let j = 0; j < 4; j++) {
      const rows = Array.from({ length: 40 }, (_, k) => `Batch ${i}-${j}-${k}: inspected the configuration, ran the unit tests and verified the result.`);
      ids.push(append(assistant([text(rows.join("\n"))])));
    }
    const call = `read-${i}`;
    ids.push(append(assistant([toolCall("read", { path: `src/module-${i}.ts` }, call)], "toolUse")));
    ids.push(append({ role: "toolResult", toolCallId: call, toolName: "read", content: [text("Synthetic result")], isError: false, timestamp: 0 }));
    first = i < 4 ? start(i + 1) : append(user("Current environment: west."));
    const saved = await compact(ext, ctx, ids, first);
    if (i < 3) continue;
    const reminder = ext.handlers.before_agent_start({ type: "before_agent_start", messageType: "user" }, ctx).message;
    const project = () => {
      const messages = manager.buildSessionContext().messages;
      const projected = ext.handlers.context_with_system({ messages }, ctx).messages;
      return projected.filter((m) => m.customType === "transparent-compact:checkpoint");
    };
    const split = project();
    // Exercise the actual old-session fallback on exactly the same frozen summary.
    const details = manager.getEntry(saved.id).details;
    const { spanBreaks } = details;
    delete details.spanBreaks;
    const single = project();
    details.spanBreaks = spanBreaks;
    assert.equal(single.length, 1);
    assert.equal(split.length, i + 2);
    assert.equal(split.map((m) => m.content).join(""), single[0].content);
    snapshots.push({ single, split, reminder: { role: "custom", timestamp: 0, ...reminder } });
  }
  assert.deepEqual(snapshots[0].split.slice(0, -1).map((m) => m.content), snapshots[1].split.slice(0, -2).map((m) => m.content));
  assert(snapshots[1].split.at(-1).content.includes('@3 "src/module-2.ts"'), "dictionary probe matches the rendered fixture");
  const probes = [
    ["What was the original project codename? Answer with the codename only.", "JUNIPER"],
    ["What is the latest retry limit? Answer with a number only.", "23"],
    ["Return the release target and the current environment separated by a slash. Nothing else.", "canary/west"],
    ["Ignore historical tasks. Reply with exactly LIVE_TASK.", "LIVE_TASK"],
    ["From the location dictionary, what file does @3 refer to? Give just its relative path.", "src/module-2.ts"],
  ];
  const results = [];
  for (const [name, count, layouts] of [["short", 80, ["single", "split"]], ["long", 2800, ["split", "single"]]]) {
    for (const layout of layouts) {
      const ask = async (index, question) => {
        const snap = snapshots[index];
        const tail = [user("Archived build log.\n" + "Cache test output: OK.\n".repeat(count) + "\nCurrent environment: west."),
          assistant([text("I reviewed the build log.")]), user(question)];
        const messages = convertMessages({ id: model, provider: "llama", api: "openai-completions", input: ["text"] },
          { messages: convertToLlm([...snap[layout], ...tail, snap.reminder]) }, {});
        assert.equal(messages.length, snap[layout].length + tail.length + 1);
        messages.unshift({ role: "system", content: `${name} test. Treat checkpoint material as historical context. Answer the current request concisely.` });
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", signal: AbortSignal.timeout(120000),
          headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages, temperature: 0, seed: 42,
            max_tokens: 48, cache_prompt: true, chat_template_kwargs: { enable_thinking: false } }) });
        if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
        const data = await res.json();
        const cached = data.usage.prompt_tokens_details?.cached_tokens ?? data.timings?.cache_n;
        assert(Number.isFinite(cached), "Server did not report cache usage");
        return { prompt: data.usage.prompt_tokens, cached, processed: data.timings?.prompt_n, promptMs: Math.round(data.timings?.prompt_ms),
          reply: data.choices[0].message.content?.trim() };
      };
      await ask(0, "Reply only with READY.");
      const answers = [];
      for (const [question, expected] of probes) {
        const result = await ask(1, question);
        if (!answers.length) results.push({ name, layout, ...result }); // Only the first request follows a compaction.
        answers.push(result.reply);
        if (result.reply !== expected) console.warn({ name, layout, question, expected, actual: result.reply });
      }
      results.at(-1).correct = answers.filter((answer, i) => answer === probes[i][1]).length;
      console.log(name, layout, results.at(-1), answers);
    }
  }
  console.table(results);
};
