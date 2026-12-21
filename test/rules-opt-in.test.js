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

test("RO9: the guide says when /consensus fits: one decision, on the user's request, and an audit split into lanes", () => {
  const guide = read("docs/guide.md");
  const at = guide.indexOf("## When it fits");
  const end = guide.indexOf("\n## ", at + 1);
  assert.ok(at > 0 && end > at);
  const part = guide.slice(at, end).replace(/\s+/g, " ");
  assert.match(part, /A run reviews one decision: a question with a yes-or-no answer tied to your next step\. Claude starts one only when you ask for it\./);
  assert.match(part, /\*\*An audit of a whole codebase\*\* is many decisions\. Split it into lanes, such as one service, one module or one concern, and ask for one run per lane\./);
  assert.match(part, /so the round limit, the trend check and the open points still apply/);
});

test("RO5: the pre-review of /consensus runs only on request, on Opus, Fable or the host model, hides the host's verdict and asks for a reproduction", () => {
  const cmd = read("commands/consensus.md");
  const at = cmd.indexOf("7. **Pre-review with a fresh reader, only when the user asks.**");
  const end = cmd.indexOf("\n8. Print:", at);
  assert.ok(at > 0 && end > at);
  const step = cmd.slice(at, end).replace(/\s+/g, " ");
  // Each sentence is matched from its start, so a negation in front of it fails the test.
  assert.match(step, /^7\. \*\*Pre-review with a fresh reader, only when the user asks\.\*\* Run this step only when the user asked for it /);
  assert.match(step, /\. Otherwise skip it without a line: /);
  assert.match(step, /Start ONE fresh reader with the Agent tool's `model: "opus"`, or `model: "fable"` when the user asked for Fable .* It is not a vote and replaces no round\. Only if the host cannot start that model, start it on your own model /);
  assert.match(step, /\. Never use another vendor's model for it: the external reviewers are the only other models in a run, and they are called only by `dispatch_peers`\./);
  assert.match(step, /Give the subagent: - .* - NOT your blind verdict, your opinion of the change, or what you expect it to find\. Its task/);
  assert.match(step, /, and run it\. A finding counts only with the input, the result it gave and the result it should give\./);
  assert.match(step, /what it did not check\. When it reports, run each reproduction yourself before you act on it: the report is a claim, not evidence\./);
  // The whole step comes before init and calls no Deliberation tool.
  assert.ok(end < cmd.indexOf("### Init"));
  assert.doesNotMatch(step, /mcp__deliberation__/);
  // The rule that starts a run is unchanged: the pre-review is part of a run the user asked for.
  assert.match(read("rules/consensus.md"), /Start a consensus run only when the user asks for it in the current session/);
});

test("RO6: /consensus asks Claude to check each blocker against the material before ruling, and to defer what it cannot check", () => {
  const cmd = read("commands/consensus.md");
  const at = cmd.indexOf("### `await_adjudication` → `submit_adjudication`");
  const end = cmd.indexOf("### `await_revision` → `submit_revision`", at);
  assert.ok(at > 0 && end > at);
  const section = cmd.slice(at, end).replace(/\s+/g, " ");
  assert.match(section, /\*\*Check a blocker before you rule on it\.\*\* A reviewer's blocker is a claim\. Before you `accept` or `dismiss` it, open the file and line it cites, or run the smallest command that shows the failure/);
  assert.match(section, /and say in `reason` what you checked\./);
  assert.match(section, /`accept` it unchecked only when the failure it names would be costly, and otherwise `defer` it to the step where it can be checked\./);
});
