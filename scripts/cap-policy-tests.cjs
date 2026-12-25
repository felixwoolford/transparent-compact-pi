"use strict";

// Cap-policy integration tests for the maintained release; no live model calls.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function capPolicyTests({ factory, SessionManager, root, load, makeContext, compact, saveSession, user, capControl }) {
  console.log("== Cap policy: modes, budgets, post-save notices, and branch persistence ==");
  const cwd = path.join(root, "cap-policy-project");
  fs.mkdirSync(cwd);
  const huge = "CAP_POLICY_CONTENT ".repeat(12000) + "CAP_POLICY_END";
  const make = (content = huge) => {
    const manager = SessionManager.inMemory(cwd);
    manager.appendCustomEntry("transparent-compact:settings", { maxUserPromptChars: 0 });
    const u = manager.appendMessage(user(content));
    const kept = manager.appendMessage(user("Retained tail"));
    const ref = { current: manager };
    const ext = load(factory, ref);
    const notices = [];
    const ctx = { ...makeContext(manager, cwd), model: { contextWindow: 192000 }, ui: {
      notify: (message, level) => notices.push({ message, level }),
    } };
    return { manager, u, kept, ref, ext, notices, ctx, command: capControl(ext) };
  };
  const set = (f, args) => f.command.handler(args, f.ctx);
  const attempt = (f, reason = "manual", signal = new AbortController().signal) => {
    const preparation = { messagesToSummarize: [f.manager.getEntry(f.u).message], turnPrefixMessages: [],
      firstKeptEntryId: f.kept, tokensBefore: 123456, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } };
    return f.ext.handlers.session_before_compact({ preparation, branchEntries: f.manager.getBranch(), reason, signal }, f.ctx);
  };
  const normalise = (summary) => summary.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>");
  const latest = (f) => f.notices.at(-1).message;
  const capNotices = (f) => f.notices.filter((n) => n.message.includes("by the size cap"));
  const nextTask = () => new Promise((resolve) => setImmediate(resolve));
  const save = (f, c, reason = "manual") => {
    const id = f.manager.appendCompaction(c.summary, c.firstKeptEntryId, c.tokensBefore, c.details, true);
    f.ext.handlers.session_compact({ compactionEntry: f.manager.getEntry(id), reason, willRetry: false }, f.ctx);
    return id;
  };

  const defaults = make();
  const initialLeaf = defaults.manager.getLeafId();
  const initialContext = JSON.stringify(defaults.manager.buildSessionContext());
  await set(defaults, "");
  assert(latest(defaults).includes("cap: warn; budget 80000c"));
  assert.equal(defaults.manager.getLeafId(), initialLeaf, "status does not persist state");
  for (const args of ["invalid", "on extra", "on 10c extra", "0c", "-1t", "1.5t", "0%", "101%", "Infinity%", "NaNc", "20000", "9007199254740992c", "9007199254740991t"]) {
    await set(defaults, args);
    assert.equal(defaults.notices.at(-1).level, "error", `reject ${args}`);
    assert.equal(defaults.manager.getLeafId(), initialLeaf, "invalid args do not write state");
  }
  const fallback = await attempt(defaults);
  assert(fallback.compaction && !fallback.compaction.summary.includes(huge));
  assert.equal(capNotices(defaults).length, 0, "preparing without an interactive UI does not report a saved checkpoint");
  await set(defaults, "on 80000c");
  const explicit = await attempt(defaults);
  assert.equal(normalise(explicit.compaction.summary), normalise(fallback.compaction.summary), "80000c preserves the original budget/scope/trimming exactly");
  assert.equal(JSON.stringify(defaults.manager.buildSessionContext()), initialContext, "cap settings stay out of model context");
  const onLeaf = defaults.manager.getLeafId();
  await set(defaults, "on");
  await set(defaults, "");
  assert.equal(defaults.manager.getLeafId(), onLeaf, "identical settings and status do not duplicate state");
  await set(defaults, "on 20000t");
  const tokenCap = await attempt(defaults);
  await set(defaults, "70000c");
  assert.equal(normalise((await attempt(defaults)).compaction.summary), normalise(tokenCap.compaction.summary), "20000 estimated tokens equals 70000c");
  await set(defaults, "25%");
  assert(latest(defaults).includes("48,000 estimated tokens at 3.5 chars/token; 168,000 chars"));
  assert(!(await attempt(defaults)).compaction.summary.includes(huge));
  defaults.ctx.model.contextWindow = 384000;
  await set(defaults, "");
  assert(latest(defaults).includes("96,000 estimated tokens at 3.5 chars/token; 336,000 chars"));
  assert((await attempt(defaults)).compaction.summary.includes(huge), "percentage recalculates after model changes");
  defaults.ctx.model.contextWindow = 192001;
  await set(defaults, "12.5%");
  assert(latest(defaults).includes("24,000 estimated tokens at 3.5 chars/token; 84,000 chars"), "fractional percentages round down to whole tokens");

  const small = make("Small span");
  const { compaction: smallCheckpoint } = await attempt(small);
  assert(smallCheckpoint.summary.includes("Small span"));
  save(small, smallCheckpoint);
  assert.equal(capNotices(small).length, 0, "no notice if the cap does not shorten anything");

  for (const [reason, view, nextEvent] of [["manual", "json"], ["manual", "tui"],
    ["threshold", "tui", "agent_settled"], ["overflow", "tui", "agent_start"], ["overflow", "rpc"]]) {
    for (const mode of ["warn", "on"]) {
      const f = make();
      if (mode === "on") await set(f, "on");
      let redrawn = false;
      f.ctx.mode = view;
      f.ctx.hasUI = view !== "json";
      f.ctx.isIdle = () => redrawn && nextEvent !== "agent_start";
      f.ctx.ui.select = f.ctx.ui.input = () => assert.fail("the cap must not prompt");
      f.ctx.ui.setStatus = () => assert.fail("the cap must not set a footer status");
      const { compaction } = await attempt(f, reason);
      assert(compaction && !compaction.summary.includes(huge));
      assert(compaction.details.span.lines[0].includes(huge), "trimming never destroys stored span contents");
      assert.equal(capNotices(f).length, 0, "no notice before commit");
      const id = save(f, compaction, reason);
      if (view === "tui") {
        if (nextEvent) await nextTask();
        assert.equal(capNotices(f).length, 0, "no notice before the banner is drawn");
        redrawn = true;
        if (nextEvent) f.ext.handlers[nextEvent]({}, f.ctx);
        await nextTask();
      }
      assert.deepEqual(capNotices(f).map((n) => n.level), mode === "on" ? [] : [view === "tui" ? "info" : "warning"]);
      assert.equal(f.manager.getLeafId(), id, "the notice does not add a session entry");
    }
  }

  const moved = make();
  moved.ctx.mode = "tui";
  moved.ctx.isIdle = () => true;
  save(moved, (await attempt(moved)).compaction);
  moved.manager.branch(moved.kept);
  moved.ext.handlers.session_tree({}, moved.ctx);
  await nextTask();
  assert.equal(capNotices(moved).length, 0, "a delayed notice must not appear on another branch");

  const bypass = make();
  await set(bypass, "off");
  const first = await compact(bypass.ext, bypass.ctx, [bypass.u], bypass.kept);
  assert(first.summary.includes(huge));
  await set(bypass, "");
  assert(latest(bypass).includes("cap: off; budget 80000c"));
  const nextTail = bypass.manager.appendMessage(user("Next tail"));
  const second = await compact(bypass.ext, bypass.ctx, [bypass.kept], nextTail, "threshold");
  assert(second.summary.includes(huge), "the next compaction does not recap a bypassed span");
  const saved = path.join(root, "cap-policy-session.jsonl");
  saveSession(bypass.manager, saved);
  for (const manager of [SessionManager.open(saved), SessionManager.forkFrom(saved, cwd, path.join(root, "cap-policy-forks"))]) {
    const ref = { current: manager };
    const ext = load(factory, ref);
    const ctx = { ...bypass.ctx, sessionManager: manager };
    await ext.handlers.session_start({ reason: "resume" }, ctx);
    await capControl(ext).handler("", ctx);
    assert(latest(bypass).includes("cap: off; budget 80000c"), "resume/reload/fork preserve cap state");
  }
  bypass.manager.branch(bypass.kept);
  await set(bypass, "");
  assert(latest(bypass).includes("cap: warn; budget 80000c"), "navigation before a choice restores the earlier policy");
  await set(bypass, "off 25%");
  await set(bypass, "80000c");
  assert(latest(bypass).includes("cap: off; budget 80000c"), "budget-only input preserves mode");
  await set(bypass, "warn");
  assert(latest(bypass).includes("cap: warn; budget 80000c"), "mode-only input preserves budget");

  const aborted = make();
  const leaf = aborted.manager.getLeafId();
  assert.deepEqual(await attempt(aborted, "manual", AbortSignal.abort()), { cancel: true });
  assert.equal(aborted.manager.getLeafId(), leaf);
  assert.equal(capNotices(aborted).length, 0);

  const unknown = make();
  unknown.manager.appendCustomEntry("transparent-compact:compaction-method", { method: "summary" });
  unknown.ctx.model = undefined;
  await set(unknown, "warn 25%");
  assert(latest(unknown).includes("context window unavailable"));
  assert.deepEqual(await attempt(unknown), { cancel: true }, "a retired summary setting cannot bypass an unresolved cap");
  await set(unknown, "off");
  assert((await attempt(unknown)).compaction.summary.includes(huge), "off works even when percentage cannot be resolved");

  const protectedBase = make("Small new span");
  protectedBase.manager.appendCompaction("OPAQUE_BASE_".repeat(9000), protectedBase.kept, 1000);
  await set(protectedBase, "warn 80000c");
  const baseResult = await attempt(protectedBase);
  assert(baseResult.compaction.summary.includes("OPAQUE_BASE_".repeat(9000)), "opaque bases remain uncapped");
  save(protectedBase, baseResult.compaction);
  assert(protectedBase.notices.some((n) => n.message.includes("base block alone")));
  assert.equal(capNotices(protectedBase).length, 0, "overshoot alone is not shortening");

  const fresh = make("Fresh session");
  await set(fresh, "");
  assert(latest(fresh).includes("cap: warn; budget 80000c"));
  assert.deepEqual(fs.readdirSync(cwd), [], "cap state adds no local files");
};

module.exports.defaultBudgetTests = async function ({ factory, SessionManager, root, load, makeContext, user, capControl }) {
  console.log("== Default cap: automatic window scaling, without a character environment override ==");
  const manager = SessionManager.inMemory(root);
  manager.appendCustomEntry("transparent-compact:settings", { maxUserPromptChars: 0 });
  const content = "DEFAULT_PERCENT_CAP ".repeat(12000);
  const u = manager.appendMessage(user(content));
  const kept = manager.appendMessage(user("Retained tail"));
  const ext = load(factory, { current: manager });
  const notices = [];
  const ctx = { ...makeContext(manager, root), hasUI: true, mode: "tui", model: { contextWindow: 192000 }, ui: {
    notify: (message, level) => notices.push({ message, level }),
    select: () => assert.fail("the default cap must not prompt"),
  } };
  const command = capControl(ext);
  const leaf = manager.getLeafId();
  await command.handler("", ctx);
  assert(notices.at(-1).message.includes("cap: warn; budget auto (43,200 estimated tokens at 3.5 chars/token; 151,200 chars)"));
  assert.equal(manager.getLeafId(), leaf, "fresh defaults require no saved state");
  const attempt = () => ext.handlers.session_before_compact({ reason: "manual", branchEntries: manager.getBranch(),
    signal: new AbortController().signal, preparation: { messagesToSummarize: [manager.getEntry(u).message],
      turnPrefixMessages: [], firstKeptEntryId: kept, tokensBefore: 123456 } }, ctx);
  assert(!(await attempt()).compaction.summary.includes(content));
  ctx.model.contextWindow = 384000;
  assert((await attempt()).compaction.summary.includes(content), "the cap follows the active model window");
  assert.equal(manager.getLeafId(), leaf, "preparing a checkpoint does not modify session state");
  ctx.model = undefined;
  assert.deepEqual(await attempt(), { cancel: true });
  await command.handler("on 80000c", ctx);
  assert(!(await attempt()).compaction.summary.includes(content), "explicit character budget also works without a model");
  await command.handler("off", ctx);
  assert((await attempt()).compaction.summary.includes(content));
};

module.exports.envBudgetTests = async function ({ factory, SessionManager, root, load, makeContext, user, expectedBudget, capControl }) {
  console.log(`== Environment cap: percent=${process.env.MECH_COMPACT_MAX_SUMMARY_PERCENT}, chars=${process.env.MECH_COMPACT_MAX_SUMMARY_CHARS ?? "unset"}, expected ${expectedBudget} ==`);
  assert(expectedBudget === "auto" || /^(\d+(?:\.\d+)?)(%|c)$/.test(expectedBudget), "test must supply an explicit expected budget");
  const manager = SessionManager.inMemory(root);
  const u = manager.appendMessage(user("ENV_CAP_TEXT ".repeat(26000)));
  const kept = manager.appendMessage(user("Retained tail"));
  const ext = load(factory, { current: manager });
  const notices = [];
  const ctx = { ...makeContext(manager, root), model: { contextWindow: 192000 }, ui: {
    notify: (message, level) => notices.push({ message, level }),
  } };
  const command = capControl(ext);
  const leaf = manager.getLeafId();
  await command.handler("", ctx);
  assert(notices.at(-1).message.includes(`cap: warn; budget ${expectedBudget} (`));
  assert.equal(manager.getLeafId(), leaf, "environment configuration does not create session state");
  const isFixed = expectedBudget.endsWith("c");
  const value = Number(expectedBudget.slice(0, -1));
  if (!isFixed) {
    const tokens = expectedBudget === "auto" ? 43200 : Math.floor(192000 * value / 100);
    assert(notices.at(-1).message.includes(`${tokens.toLocaleString()} estimated tokens at 3.5 chars/token; ${Math.floor(tokens * 3.5).toLocaleString()} chars`));
    ctx.model.contextWindow = 384000;
    await command.handler("", ctx);
    const switchedTokens = expectedBudget === "auto" ? 96000 : Math.floor(384000 * value / 100);
    assert(notices.at(-1).message.includes(`${switchedTokens.toLocaleString()} estimated tokens`), "environment percentages still follow model switches");
  } else {
    ctx.model = undefined;
    await command.handler("", ctx);
    assert(notices.at(-1).message.includes(`${value.toLocaleString()} chars`), "explicit chars override percent without needing a model");
  }
  // Effective defaults are resolved on use, without an import-time cache.
  process.env.MECH_COMPACT_MAX_SUMMARY_PERCENT = "75";
  await command.handler("", ctx);
  assert(notices.at(-1).message.includes(`budget ${isFixed ? expectedBudget : "75%"} (`));
  await command.handler("warn 10%", ctx);
  assert(notices.at(-1).message.includes("budget 10% ("), "session settings override either environment unit");
  await command.handler("on 20000c", ctx);
  ctx.model = undefined;
  const result = await ext.handlers.session_before_compact({ reason: "manual", branchEntries: manager.getBranch(),
    signal: new AbortController().signal, preparation: { messagesToSummarize: [manager.getEntry(u).message],
      turnPrefixMessages: [], firstKeptEntryId: kept, tokensBefore: 123456 } }, ctx);
  assert(result.compaction, "session character override compacts normally regardless of the environment defaults");
};
