// test/rules-opt-in.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repo = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

test("RO1: the full rule set delegates only when the user asks", () => {
  assert.match(read("extras/rules/triggers.md"), /Delegate ONLY when the user asks for it in the current session/);
  assert.match(read("extras/rules/orchestration.md"), /Delegate only when the user asks for it in the current session/);
  for (const rel of ["extras/rules/triggers.md", "extras/rules/orchestration.md", "extras/rules/model-selection.md"]) {
    assert.doesNotMatch(read(rel), /PROACTIVE|every message|delegate automatically/i, rel);
  }
});

test("RO2: the steering copies carry the same rule, without the Claude-only workflow", () => {
  const triggers = read("steering/deliberation-triggers.md");
  assert.match(triggers, /Delegate ONLY when the user asks for it in the current session/);
  assert.doesNotMatch(triggers, /CLAUDE_PLUGIN_ROOT|When a trigger matches/);
  assert.match(read("steering/deliberation.md"), /only when the user asks/);
});

test("RO3: the tool guide other hosts are built from says the same", () => {
  assert.match(read("docs/tool-guide.md"), /Delegate only when the user asks for it in the current session/);
});

test("RO4: rules/ holds the consensus rule alone, and it runs only on request", () => {
  assert.deepEqual(fs.readdirSync(path.join(repo, "rules")).sort(), ["consensus.md"]);
  const rule = read("rules/consensus.md");
  assert.match(rule, /Start a consensus run only when the user asks for it in the current session/);
  assert.doesNotMatch(rule, /PROACTIVE|every message|automatically/i);
});
