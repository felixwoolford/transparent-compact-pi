"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function checkCurrentRecoveryLanguage(content) {
  assert.doesNotMatch(content, /\bdump(?:s|dir)?\b|\bdump[-_]context\b|\bcontext[-_]dumps?\b/i,
    "current instructions and packaged resources must not advertise obsolete recovery interfaces");
}

function checkNoFallbackTools(content) {
  assert.doesNotMatch(content, /context_(?:list_entries|grep|show_entry)|bounded fallback|bounded direct tools/i,
    "main-agent guidance must not advertise removed recovery tools");
}

module.exports = function (h) {
  const { ext, factory, load, SessionManager, root, makeContext, user } = h;
  console.log("== Recovery guidance: expansion first, lookup for broader history ==");
  for (const { description, promptSnippet, parameters } of Object.values(ext.tools)) {
    const advertisement = JSON.stringify({ description, promptSnippet, parameters });
    checkCurrentRecoveryLanguage(advertisement);
    checkNoFallbackTools(advertisement);
    assert.doesNotMatch(advertisement, /\brefs?\b|ref=|nothing is lost|retrieve anything|prefer `?context_lookup/i);
    assert.match(description, /compaction|compacted/);
    assert(promptSnippet?.trim(), "each recovery tool provides a prompt snippet");
  }
  const { context_expand: expand, context_lookup: lookup } = ext.tools;
  assert.match(expand.description, /stub/);
  assert.match(expand.promptSnippet, /arguments and output/);
  assert.match(lookup.description, /context_expand.*subagent/);
  assert.deepEqual(lookup.parameters.required, ["question"]);
  assert.deepEqual(expand.parameters.required, ["text"]);

  const skill = fs.readFileSync(path.join(__dirname, "../skills/context-retrieval/SKILL.md"), "utf8");
  checkCurrentRecoveryLanguage(skill);
  checkNoFallbackTools(skill);
  assert.match(skill, /^description: .*context_expand.*context_lookup/m);
  assert.doesNotMatch(skill, /read before|must read|always read|prefer `context_lookup`/i);
  const examples = [...skill.matchAll(/^(context_\w+)\((.*)\)$/gm)];
  assert.deepEqual(examples.map(match => match[1]), Object.keys(ext.tools));
  for (const [, tool, args] of examples) assert.deepEqual(Object.keys(JSON.parse(args)), ext.tools[tool].parameters.required);

  // Missing requirements and session-audit prompts must not inject recovery reminders.
  for (const prompt of [
    "Help me get started in this unfamiliar project.",
    "Implement the feature. I have not provided its requirements yet.",
    "Inspect recent session files for compactions followed by substantial re-reading.",
  ]) {
    const manager = SessionManager.inMemory(root);
    const fresh = load(factory, { current: manager });
    manager.appendMessage(user(prompt));
    const ctx = makeContext(manager, root);
    const before = JSON.stringify(manager.getBranch());
    assert.equal(fresh.handlers.before_agent_start({ type: "before_agent_start", messageType: "user", prompt }, ctx), undefined);
    const messages = manager.buildSessionContext().messages;
    assert.equal(fresh.handlers.context_with_system({ type: "context_with_system", messages }, ctx), undefined);
    assert.equal(JSON.stringify(manager.getBranch()), before, "fresh startup does not add recovery instructions");
    assert(!fresh.handlers.tool_call, "recovery guidance does not install a filesystem access gate");
  }
};
module.exports.checkCurrentRecoveryLanguage = checkCurrentRecoveryLanguage;
module.exports.checkNoFallbackTools = checkNoFallbackTools;
