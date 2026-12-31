"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { reminder } = require("../scripts/say-check.js");

const SAY = "**⚐✓ GPT and I agree.**\n\n- GPT found no problems.";
const NAME = "mcp__plugin_deliberation_deliberation__consensus-step";
const user = (/** @type {string} */ text, extra = {}) => ({ type: "user", message: { role: "user", content: text }, ...extra });
const call = (/** @type {string} */ id, name = NAME) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] } });
const answer = (/** @type {string} */ text) => ({ type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } });
const result = (/** @type {string} */ id, /** @type {any} */ reply) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: typeof reply === "string" ? reply : JSON.stringify(reply) }] }] } });
const ended = { status: "converged", say: SAY, progress: { outcome: "agreed" } };

function transcript(/** @type {import("node:test").TestContext} */ t, /** @type {any[]} */ entries, before = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "say-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "t.jsonl");
  fs.writeFileSync(file, before + entries.map((e) => JSON.stringify(e)).join("\n") + "\n{cut");
  return file;
}
const ask = (/** @type {string} */ file, last = "Done.", extra = {}) => reminder({ transcript_path: file, last_assistant_message: last, ...extra });

test("CHECK1: Claude is told the result when its last answer leaves it out, and only then", (t) => {
  const file = transcript(t, [user("get consensus"), call("a"), result("a", ended)]);
  assert.ok(String(ask(file)).endsWith(SAY));
  assert.equal(ask(file, "Text.\n\n" + SAY), null);
  assert.equal(ask(file, "Done.", { stop_hook_active: true }), null, "once is enough");
  assert.equal(ask(""), null);
});

test("CHECK2: an earlier turn, a running review, another tool and an unreadable reply say nothing", (t) => {
  assert.equal(ask(transcript(t, [user("get consensus"), call("a"), result("a", ended), answer("Done."), user("thanks")])), null);
  assert.equal(ask(transcript(t, [user("get consensus"), call("a"), result("a", ended), answer(SAY), user("a report of an agent", { isMeta: true }), answer("Noted.")])), null, "a note of the host can start a turn too");
  assert.equal(ask(transcript(t, [user("x"), call("a"), result("a", { status: "await_peers", say: "**⚑→ x**", progress: {} })])), null);
  assert.equal(ask(transcript(t, [user("x"), call("a", "Bash"), result("a", ended)])), null);
  assert.equal(ask(transcript(t, [user("x"), call("a"), result("a", "Error: result exceeds maximum allowed tokens.")])), null);
  assert.equal(ask(transcript(t, [user("x")])), null);
});

test("CHECK5: after an answer that the user broke off, the next one is left alone", (t) => {
  const stop = user("[Request interrupted by user]");
  assert.equal(ask(transcript(t, [user("get consensus"), call("a"), result("a", ended), stop, user("something else")])), null);
});

test("CHECK3: answers to a question and notes of the host do not start a new turn, and the last run counts", (t) => {
  const second = { ...ended, say: "**⚐? GPT did not agree.**" };
  const file = transcript(t, [user("x"), call("a"), result("a", ended), call("q", "AskUserQuestion"), result("q", "Good"), user("note", { isMeta: true }), call("b"), result("b", second), user("and hurry"), answer("Done.")]);
  assert.ok(String(ask(file)).endsWith(second.say));
});

test("CHECK4: as a program it is quick on a long transcript, prints valid JSON and never fails", (t) => {
  const file = transcript(t, [user("x"), call("a"), result("a", ended)], (JSON.stringify(user("y".repeat(1000))) + "\n").repeat(30_000));
  const start = Date.now();
  const go = (/** @type {string} */ input) => spawnSync(process.execPath, [path.join(__dirname, "..", "scripts", "say-check.js")], { input, encoding: "utf8" });
  const { status, stdout } = go(JSON.stringify({ transcript_path: file, last_assistant_message: "Done." }));
  assert.ok(Date.now() - start < 3000);
  assert.equal(status, 0);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.hookEventName, "Stop");
  for (const bad of ["", "{", "null", JSON.stringify({ transcript_path: "/does/not/exist" })]) assert.deepEqual([go(bad).status, go(bad).stdout, go(bad).stderr], [0, "", ""]);
});
