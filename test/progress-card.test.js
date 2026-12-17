"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { progressCard } = require("../core/progress-card.js");
const { progressOf } = require("../core/run-cost.js");

const MIN = 60000;
const issue = (description, extra = {}) => ({ category: "ops", description, ...extra });
const said = (verdict, issues = [], extra = {}) => ({ source: "codex", verdict, structured: true, isError: false, criticalIssues: issues, ...extra });
const ruling = (round, action, fromPeer = true) => ({ id: `R${round}`, round, action, fromPeer, description: "x" });

function card(over = {}, open = [], spent = { rounds: 1, reviewerMs: 4 * MIN, hostMs: 2 * MIN }) {
  const state = {
    mode: "advisory", status: "await_peers", round: 1, maxRounds: 3, history: [], ledger: [], results: [], host: "Claude",
    pinnedProviders: [{ name: "codex" }], frame: { decision: "Is this change safe to merge?" }, ...over,
  };
  return progressCard(state, progressOf({ ...state, spent, budgetMs: 30 * MIN, roundMs: { low: MIN, high: 3 * MIN } }), open);
}

test("a running card shows each finished round, the current step and the time", () => {
  const history = [{ round: 1, results: [said("REQUEST_CHANGES", [issue("a"), issue("b"), issue("c")])] }];
  const ledger = [ruling(1, "accept"), ruling(1, "accept"), ruling(1, "dismiss"), ruling(1, "accept", false)];
  assert.equal(card({ round: 2, history, ledger }), [
    "```",
    "Consensus · Is this change safe to merge?",
    "  ✔ Round 1     GPT found 3 problems · 2 accepted, 1 dismissed",
    "  ▸ Round 2     Sending the plan to GPT for review (usually 1m–3m)…",
    "  ○ Result      when all agree, or after round 3.",
    "  ■■□  2 of 3 rounds · GPT 4m of 30 minutes · at most 6 minutes more",
    "```",
  ].join("\n"));
});

test("the last card says how the run ended, what is open and what to do", () => {
  const agreed = card({ status: "converged", round: 2, results: [said("APPROVE")], history: [{ round: 1, results: [said(null, [], { isError: true })] }] });
  assert.equal(agreed, [
    "```",
    "✔ Agreed · Is this change safe to merge?",
    "  ✖ Round 1     GPT did not answer",
    "  ✔ Round 2     GPT approved",
    "  → Next        the decision can go ahead.",
    "  ■■□  2 of 3 rounds · GPT 4m · Claude 2m",
    "```",
  ].join("\n"));
  const open = [1, 2, 3, 4, 5].map(n => ({ id: "R1-codex-" + n, description: "problem " + n }));
  const failed = card({ status: "unresolved", round: 3, results: [said("REQUEST_CHANGES", open)], openProblems: 5, stopReason: "closing-round" }, open);
  assert.match(failed, /^```\n✖ Not agreed · /);
  assert.match(failed, /○ Open {8}R1-codex-3: problem 3\n {2}○ Open {8}2 more in the report\n {2}→ Next {8}decide on the open problems/);
  assert.doesNotMatch(failed, /problem 4/);
  assert.match(card({ status: "unresolved", stopReason: "budget-exhausted" }), /▸ Why {9}Stopped: the 30-minute review time limit was reached\.\n {2}→ Next {8}remove the cause/);
  assert.match(card({ status: "stopped", stopReason: "text-only-review", results: [said("APPROVE", [], { structured: false })] }), /^```\n■ Stopped, not agreed[^]*GPT did not approve[^]*read the reviewer's answer/);
});

test("an approval that does not count is never shown as one", () => {
  const round = (result) => card({ round: 2, history: [{ round: 1, results: [result] }] });
  for (const result of [said("APPROVE", [], { structured: false }), said("APPROVE", [], { invalidReply: true }), said("APPROVE", [], { disqualified: true }),
    said("APPROVE", [issue("a")]), said("APPROVE", [], { isError: true })]) assert.doesNotMatch(round(result), /approved/);
  assert.match(round(said("APPROVE", [issue("a", { condition: true })])), /GPT approved on 1 condition/);
  const kept = { status: "converged", results: [said("APPROVE", [issue("a", { condition: true })])], ledger: [ruling(1, "condition")] };
  assert.match(card(kept), /^```\n✔ Agreed on 1 condition[^]*meet each condition/);
});

test("only rulings on the reviewers' findings are counted, with every kind named", () => {
  const history = [{ round: 1, results: [said("REQUEST_CHANGES", [issue("a"), issue("b"), issue("c"), issue("d")])] }];
  const ledger = [ruling(1, "accept"), ruling(1, "dismiss"), ruling(1, "defer"), ruling(1, "condition"), { ...ruling(1, "accept"), fromPeer: false }, ruling(2, "accept")];
  assert.match(card({ round: 2, history, ledger }), /GPT found 4 problems · 1 accepted, 1 dismissed, 1 postponed, 1 kept\n +as a condition/);
});

test("a run in its last round, one without a reason to repeat and a very long one", () => {
  assert.match(card({ round: 3, closing: true }), /○ Result {6}after this round\./);
  const closed = { status: "unresolved", stopReason: "closing-round", results: [said("REQUEST_CHANGES", [issue("a")])] };
  assert.doesNotMatch(card({ ...closed, openProblems: 1 }, [{ id: "R1-1", description: "a" }]), /Why/);
  assert.match(card(closed), /▸ Why {9}Done without agreement/);
  assert.match(card({ ...closed, stopReason: "ended-by-host", openProblems: 1 }, [{ id: "R1-1", description: "a" }]), /▸ Why[^]*○ Open {8}R1-1: a/);
  assert.match(card({ maxRounds: 21 }), /\n {2}1 of 21 rounds/);
});

test("a sign-off has no card", () => {
  for (const status of ["await_peers", "converged", "unresolved"]) assert.equal(card({ mode: "signoff", status, results: [said("APPROVE")] }), null);
});

test("text in the card stays inside its code block and its width", () => {
  const text = "bad ```\n# title‮\u0007 " + "word ".repeat(60);
  const shown = card({ host: "a```b", status: "unresolved", frame: { decision: text }, openProblems: 1, stopReason: "closing-round" }, [{ id: "R1", description: text }]);
  assert.equal(shown.match(/```/g)?.length, 2);
  assert.doesNotMatch(shown, /\n#|‮|\u0007/);
  for (const line of shown.split("\n")) assert.ok(line.length <= 86, line);
});

test("there is no card when the progress cannot be shown", () => {
  assert.equal(card({ status: "await_blind" }), null);
  assert.equal(progressCard({}, /** @type {any} */ ({}), []), null);
});
