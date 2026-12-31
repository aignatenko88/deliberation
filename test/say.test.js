"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { sayOf, sentenceOf, outcomeOf } = require("../core/say.js");
const { progressOf } = require("../core/run-cost.js");

const MIN = 60_000;
const issue = (/** @type {string} */ description, extra = {}) => ({ category: "ops", description, ...extra });
const said = (/** @type {any} */ verdict, /** @type {any[]} */ issues = [], extra = {}) => ({ source: "codex", verdict, structured: true, isError: false, criticalIssues: issues, ...extra });
const ruling = (/** @type {number} */ round, /** @type {string|null} */ action, extra = {}) => ({ id: `R${round}`, round, action, fromPeer: true, description: "x", ...extra });
const gemini = { pinnedProviders: [{ name: "codex" }, { name: "gemini" }] };

function run(/** @type {any} */ over = {}, /** @type {any[]} */ open = []) {
  const state = {
    mode: "advisory", status: "await_peers", round: 1, maxRounds: 3, history: [], ledger: [], results: [], host: "Claude",
    pinnedProviders: [{ name: "codex" }], frame: { decision: "Is the CSV export safe to merge?" }, stopReason: null, openProblems: open.length, ...over,
  };
  const progress = progressOf({ ...state, spent: { rounds: 1, reviewerMs: 4 * MIN, hostMs: 2 * MIN }, budgetMs: 30 * MIN, roundMs: { low: 38_000, high: 294_000 } });
  return { say: sayOf(state, /** @type {any} */ (progress), open), outcome: outcomeOf(/** @type {any} */ (progress)) };
}
const say = (/** @type {any} */ over, /** @type {any[]} */ open = []) => run(over, open).say;

test("SAY1: while a review runs, one or two sentences say what happens now", () => {
  const check = (/** @type {any} */ over, /** @type {string} */ expected) => { const text = say(over); assert.equal(text, expected); assert.ok(expected.length <= 200, expected); };
  check({}, "**⚑→ GPT is reviewing this now.** This usually takes 1–5 minutes.");
  check({ round: 2 }, "**⚑→ GPT is checking my changes in round 2.** This usually takes 1–5 minutes.");
  check({ ...gemini }, "**⚑→ GPT and Gemini are reviewing this now.** This usually takes 1–5 minutes.");
  const four = [1, 2, 3, 4].map((n) => issue("p" + n));
  check({ status: "await_adjudication", results: [said("REQUEST_CHANGES", four)] }, "**⚑→ GPT found 4 problems, and I'm checking each one.**");
  check({ status: "await_adjudication", results: [said("REQUEST_CHANGES", [issue("a")])] }, "**⚑→ GPT found 1 problem, and I'm checking it.**");
  check({ status: "await_adjudication", results: [said("APPROVE")] }, "**⚑→ GPT found no problems, and I'm finishing this round.**");
  check({ status: "await_adjudication", results: [said("APPROVE", [issue("a", { condition: true })])] }, "**⚑→ GPT would agree on 1 condition, and I'm checking it.**");
  check({ status: "await_adjudication", results: [said(null, [], { isError: true })] }, "**⚐× GPT did not answer in round 1.** I ask again in the next round.");
  check({ status: "await_adjudication", closing: true, results: [said(null, [], { isError: true })] }, "**⚐× GPT did not answer in round 1.**");
  check({ status: "await_adjudication", ...gemini, results: [said("REQUEST_CHANGES", four), { ...said(null, [], { isError: true }), source: "gemini" }] }, "**⚑→ GPT found 4 problems, and I'm checking each one.** Gemini did not answer.");
  const ruled = (/** @type {any[]} */ ...actions) => ({ status: "await_revision", ledger: actions.map((a) => ruling(1, a)) });
  check(ruled("accept", "accept", "accept", "dismiss"), "**⚑→ I'm fixing 3 of the 4 problems, and GPT checks the result next.** I rejected 1.");
  check(ruled("accept", "dismiss", "defer"), "**⚑→ I'm fixing 1 of the 3 problems, and GPT checks the result next.** I rejected 1 and postponed 1.");
  check(ruled("accept"), "**⚑→ I'm fixing the problem, and GPT checks the result next.**");
  check(ruled("dismiss"), "**⚑→ I'm preparing round 2 with GPT.**");
});

test("SAY2: an answer that does not count is never called an agreement", () => {
  for (const result of [said("APPROVE", [], { structured: false }), said("APPROVE", [], { invalidReply: true }), said("APPROVE", [], { disqualified: true })]) {
    assert.equal(say({ status: "await_adjudication", results: [result] }), "**⚑→ GPT answered, and I'm reading the answer.**");
  }
  assert.doesNotMatch(String(say({ status: "await_adjudication", results: [said("APPROVE", [issue("a")])] })), /agree/);
});

test("SAY3: an agreement names the question, what was found and every condition up to three", () => {
  const ledger = [ruling(1, "accept"), ruling(1, "accept"), ruling(1, "accept"), ruling(1, "dismiss"), ruling(1, "accept", { fromPeer: false })];
  assert.deepEqual(run({ status: "converged", round: 2, ledger, results: [said("APPROVE")] }), { outcome: "agreed", say: [
    "**⚐✓ GPT and I agree.**", "", "- The question was, “Is the CSV export safe to merge?”", "- GPT raised 4 points in 2 rounds. I fixed 3 and rejected 1."].join("\n") });
  assert.match(String(say({ status: "converged", results: [said("APPROVE")] })), /\n- GPT found no problems\.$/);
  const conditions = ["Run the full tests once more before the merge.", "Keep old files for 90 days."].map((description) => ruling(2, "condition", { description }));
  assert.equal(say({ status: "converged", round: 2, ledger: [...ledger, ...conditions], results: [said("APPROVE")] }), [
    "**⚐✓ GPT and I agree, on 2 conditions.**", "", "- Run the full tests once more before the merge.", "- Keep old files for 90 days."].join("\n"));
});

test("SAY4: open points are the user's turn, each with my position", () => {
  const rows = { id: "a", description: "Rows can get lost when the file is larger than 10 MB. Input: 11 MB. Result: 3 rows less. Expected: all." };
  const old = { id: "b", description: "Old files stay readable for 90 days." };
  assert.deepEqual(run({ status: "unresolved", stopReason: "closing-round" }, [{ ...rows, action: "accept" }, { ...old, action: "dismiss" }]), { outcome: "yourTurn", say: [
    "**⚑! 2 points are still open.**", "", "- Rows can get lost when the file is larger than 10 MB.  ", "  I agree, and it is not fixed yet.", "- Old files stay readable for 90 days.  ", "  I'd leave this as it is."].join("\n") });
  assert.match(String(say({ status: "unresolved" }, [{ ...old, action: "dismiss" }])), /^\*\*⚑! GPT and I disagree on 1 point\.\*\*/);
  assert.match(String(say({ status: "unresolved" }, [{ ...old, action: "accept", change: "now 30 days" }])), /I changed this, and nobody has checked the change yet\./);
  const five = String(say({ status: "stopped" }, [1, 2, 3, 4, 5].map((n) => ({ description: `Point ${n}.`, action: null }))));
  assert.match(five, /5 points are still open/);
  assert.match(five, /- Point 3\.\n- Ask me for the other 2\.$/);
  assert.match(String(say({ status: "unresolved", stopReason: "all-providers-circuit-broken" }, [{ ...old, action: "accept", change: "x" }])), /\n- GPT did not answer two times in a row\.\n- Old files/);
  assert.match(String(say({ status: "stopped", stopReason: "text-only-review" })), /^\*\*⚑! GPT answered in free text, so the decision is yours\.\*\*/);
});

test("SAY5: a run without a result says why", () => {
  assert.deepEqual(run({ status: "unresolved", stopReason: "all-providers-circuit-broken" }), { outcome: "failed", say: [
    "**⚐× The review stopped without an answer.**", "", "- GPT did not answer two times in a row.", "- So I can't tell you yet what GPT thinks."].join("\n") });
  for (const [reason, words] of [["budget-exhausted", "ran out of time"], ["material-changed", "files changed"], ["idle-expired", "waited too long"], ["ledger-too-large", "no longer fit"], ["no-providers", "could not answer"], ["something-new", "without an answer"]]) {
    const { outcome, say: text } = run({ status: "unresolved", stopReason: reason });
    assert.equal(outcome, "failed");
    assert.match(String(text), new RegExp(`^\\*\\*⚐× [^]*${words}`));
  }
  assert.match(String(say({ status: "unresolved", stopReason: "ended-by-host" })), /^\*\*⚐\? I ended the review early\.\*\*/);
  assert.match(String(say({ status: "unresolved", stopReason: "closing-round" })), /^\*\*⚐\? GPT did not agree\.\*\*/);
});

test("SAY6: a sign-off and a progress that cannot be shown have no text", () => {
  for (const status of ["await_peers", "converged", "unresolved"]) assert.equal(say({ mode: "signoff", status, results: [said("APPROVE")] }), null);
  assert.equal(say({ status: "await_blind" }), null);
  assert.equal(sayOf({}, /** @type {any} */ ({}), []), null);
});

test("SAY7: words of a model stay one harmless line, and the flag is the only one", () => {
  const nasty = "# <img src=x> [link](https://a.b) **bold** `code` | a\n- b‮\u0007 " + "word ".repeat(80);
  const text = String(say({ status: "unresolved", frame: { decision: nasty } }, [{ description: nasty, action: "accept" }, { description: "1. Input: only this", action: null }]));
  assert.equal(text.split("\n").length, 5);
  assert.doesNotMatch(text, /(?<!\\)<|(?<!\\)\[|`|‮|\u0007|(?<!^)\*\*b/);
  for (const row of text.split("\n")) assert.ok(row.length <= 190, row);
  assert.equal(text.match(/[⚐⚑]/g)?.length, 1);
  assert.equal(sentenceOf(text), "2 points are still open.");
  assert.equal(sentenceOf(null), "");
});
