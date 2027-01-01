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
  let turn = 0;
  // As Claude Code writes it: each entry of the user carries the number of its turn, a result the one it belongs to.
  const numbered = entries.map((e) => (e.type !== "user" ? e : { ...e, promptId: e.message.content[0]?.type === "tool_result" || e.isInside ? `p${turn}` : `p${++turn}` }));
  fs.writeFileSync(file, before + numbered.map((e) => JSON.stringify(e)).join("\n") + "\n{cut");
  return file;
}
const ask = (/** @type {string} */ file, last = "Done.", extra = {}) => reminder({ transcript_path: file, last_assistant_message: last, ...extra });

test("CHECK1: Claude is told the result when its last answer leaves it out, and only then", (t) => {
  const file = transcript(t, [user("get consensus"), call("a"), result("a", ended)]);
  assert.ok(String(ask(file)).endsWith(SAY));
  assert.equal(ask(file, "Text.\n\n" + SAY), null);
  assert.equal(ask(file, "Text.\n\n" + SAY.replace("⚐", "")), null, "the minimal look has no flag");
  assert.ok(ask(file, "I ran 3 tests ✓ and **all** passed."), "a sign inside a sentence is not the result");
  assert.equal(ask(file, "Done.", { stop_hook_active: true }), null, "once is enough");
  assert.equal(ask(""), null);
  assert.ok(ask(file, "Done.", { prompt_id: "p1" }), "the host names the turn");
  assert.equal(ask(file, "Done.", { prompt_id: "p2" }), null, "a result of another turn");
});

test("CHECK2: an earlier turn, another tool and an unreadable reply say nothing", (t) => {
  assert.equal(ask(transcript(t, [user("get consensus"), call("a"), result("a", ended), answer("Done."), user("thanks")])), null);
  assert.equal(ask(transcript(t, [user("get consensus"), call("a"), result("a", ended), answer(SAY), user("a report of an agent", { isMeta: true }), answer("Noted.")])), null, "a note of the host can start a turn too");
  assert.equal(ask(transcript(t, [user("x"), call("a", "Bash"), result("a", ended)])), null);
  assert.equal(ask(transcript(t, [user("x"), call("a"), result("a", "Error: result exceeds maximum allowed tokens.")])), null);
  assert.equal(ask(transcript(t, [user("x")])), null);
});

test("CHECK5: after an answer that the user broke off, the next one is left alone", (t) => {
  const stop = user("[Request interrupted by user]", { isInside: true });
  assert.equal(ask(transcript(t, [user("get consensus"), call("a"), result("a", ended), stop, user("something else")])), null);
});

test("CHECK3: answers to a question and notes of the host do not start a new turn, and the last run counts", (t) => {
  const second = { ...ended, say: "**⚐? GPT did not agree.**" };
  const file = transcript(t, [user("x"), call("a"), result("a", ended), call("q", "AskUserQuestion"), result("q", "Good"), user("note", { isMeta: true, isInside: true }), call("b"), result("b", second), user("and hurry", { isInside: true }), answer("Done.")]);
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

test("CHECK6: a review that was left halfway is named once, with its next step", (t) => {
  const start = (/** @type {any} */ reply) => { const c = call("a"); /** @type {any} */ (c.message.content[0]).input = { action: "init" }; return [user("get consensus"), c, result("a", { sessionId: "s", status: "await_blind", ...reply })]; };
  assert.match(String(ask(transcript(t, start({})), "VERDICT: APPROVE")), /has not ended\. Its next step is `record_blind`/);
  assert.equal(ask(transcript(t, start({})), "x", { stop_hook_active: true }), null);
  assert.equal(ask(transcript(t, start({ mode: "signoff" })), "Please sign."), null, "a sign-off waits for the signature");
  assert.match(String(ask(transcript(t, [...start({}), call("b"), result("b", { status: "await_peers", say: "**⚑→ x**", progress: {} })]), "**⚑→ x**")), /`dispatch_peers`/);
  assert.equal(ask(transcript(t, [...start({}), call("b"), result("b", ended)]), SAY), null, "ended and told");
});

test("CHECK7: what GPT found in its review of this check", (t) => {
  const made = (/** @type {string} */ id, /** @type {any} */ input) => { const c = call(id); /** @type {any} */ (c.message.content[0]).input = input; return c; };
  const done = [user("get consensus"), made("a", { action: "submit_adjudication", sessionId: "s" }), result("a", ended)];
  const signoff = [...done, made("b", { action: "init" }), result("b", { mode: "signoff", sessionId: "z", status: "await_blind" })];
  assert.equal(ask(transcript(t, signoff), "Please sign."), null, "an earlier approval stays away from a sign-off");
  assert.ok(String(ask(transcript(t, [...done, made("b", { action: "rate", sessionId: "s", rating: "good" }), result("b", { status: "rated" })]))).endsWith(SAY), "the rating does not take the result away");
  assert.ok(ask(transcript(t, done), "**⚐? GPT did not agree.**"), "another result is not this one");
  assert.ok(ask(transcript(t, done), "**⚑→ GPT is reviewing this now.**"));
  const open = [user("x"), call("a"), result("a", { ...ended, status: "unresolved", say: "**⚑! 1 point is still open.**", progress: { outcome: "yourTurn" } })];
  assert.ok(ask(transcript(t, open), "**⚐✓ GPT and I agree.**"), "nobody has chosen anything");
  const rated = [call("r", "AskUserQuestion"), result("r", "Good"), made("b", { action: "rate", sessionId: "s", rating: "good" }), result("b", { status: "rated" })];
  assert.ok(ask(transcript(t, [...open, ...rated]), "**⚐✓ GPT and I agree.**"), "a rating is no choice");
  assert.equal(ask(transcript(t, [...open, call("q", "AskUserQuestion"), result("q", "Fix it"), ...rated]), "**⚐✓ I fixed the lost rows.**"), null);
  assert.equal(ask(transcript(t, [...open, call("q", "AskUserQuestion"), result("q", "Fix it")]), "**⚐✓ I fixed the lost rows.**"), null, "the user has chosen, and Claude says what it did");
  assert.equal(ask(transcript(t, [...done, made("b", { action: "init" }), result("b", { error: "review-file-invalid" })]), "Sign-off failed."), null, "a new run that did not start");
  const landed = (/** @type {any} */ reply) => [user("x"), made("a", { action: "dispatch_peers", sessionId: "s" }), result("a", { status: "await_adjudication", say: "**⚑→ x**", progress: {}, ...reply })];
  assert.match(String(ask(transcript(t, landed({})))), /`submit_adjudication`/);
  assert.equal(ask(transcript(t, landed({ workspaceMutated: ["codex"] }))), null);
  assert.equal(ask(transcript(t, landed({ opinions: [{ isError: true, errorKind: "config" }] }))), null);
  assert.match(String(ask(transcript(t, landed({ opinions: [{ isError: true, errorKind: "config" }, { verdict: "REQUEST_CHANGES" }] })))), /`submit_adjudication`/, "one of two still answered");
  assert.equal(ask(transcript(t, [...landed({}), made("b", { action: "dispatch_peers", sessionId: "s" }), result("b", { error: "session-expired" })])), null);
  assert.equal(ask(transcript(t, landed({})), "Which file should I review?"), null, "Claude waits for an answer");
  assert.ok(ask(transcript(t, done, "\n".repeat(4 * 1024 * 1024 - 5000))), "empty lines cost no time");
});

test("CHECK8: Claude may wait for a review that goes on in the background, and its report counts like a reply", (t) => {
  const host = "some words of the host", asked = { status: "await_peers", say: "**⚑→ GPT is reviewing this now.**", sessionId: "s" };
  const open = [user("get consensus"), call("a"), result("a", asked)], away = [...open, call("b"), result("b", host)];
  assert.match(String(ask(transcript(t, open), "Later.")), /dispatch_peers/);
  assert.equal(ask(transcript(t, away), "I wait for GPT."), null);
  const report = (/** @type {any} */ reply) => user(`<task-notification>\n<task-id>k1</task-id>\n<status>completed</status>\n<result>\n${typeof reply === "string" ? reply : JSON.stringify(reply)}\n</result>\n</task-notification>`, { origin: { kind: "task-notification" } });
  assert.match(String(ask(transcript(t, [...away, report({ status: "await_adjudication", say: "**⚑→ GPT found 1 problem.**", sessionId: "s" })]), "Later.")), /submit_adjudication/);
  assert.ok(String(ask(transcript(t, [...away, report({ ...ended, sessionId: "s" })]))).endsWith(SAY), "the result came with the report");
  for (const other of ["text of a shell", '{"status":"ok"}', "{cut"]) assert.match(String(ask(transcript(t, [...open, { ...report(other), isInside: true }]), "Later.")), /dispatch_peers/, "another task changes nothing");
  const acting = (/** @type {string} */ id, /** @type {string} */ action) => { const c = call(id); c.message.content[0].input = { action }; return c; };
  for (const action of ["init", "dispatch_peers"]) assert.equal(ask(transcript(t, [user("two reviews"), call("a"), result("a", ended), acting("b", action), result("b", host)]), "Waiting."), null, `${action}: the review before is no longer what the user waits for`);
  assert.match(String(ask(transcript(t, [...open, acting("r", "rate"), result("r", host)]), "Later.")), /dispatch_peers/, "a rating changes nothing");
});
