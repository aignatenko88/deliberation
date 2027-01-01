"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { describe } = require("../core/say.js");
const sentenceOf = (/** @type {unknown} */ say) => /^\*\*\S+ (.+?)\*\*/.exec(String(say ?? ""))?.[1] ?? "";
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
  const { say = null, outcome = null, sentence } = describe(state, /** @type {any} */ (progress), open, over.isMinimal);
  if (outcome) assert.equal(sentence, sentenceOf(say), "the sentence is a field of its own");
  return { say, outcome };
}
const say = (/** @type {any} */ over, /** @type {any[]} */ open = []) => run(over, open).say;

test("SAY1: while a review runs, one or two sentences say what happens now", () => {
  const check = (/** @type {any} */ over, /** @type {string} */ expected) => { const text = say(over); assert.equal(text, expected); assert.ok(expected.length <= 200, expected); };
  check({}, "**⚑→ GPT is reviewing this now.** This usually takes 1–5 minutes.");
  check({ round: 2, ledger: [ruling(1, "accept")] }, "**⚑→ GPT is checking my changes in round 2.** This usually takes 1–5 minutes.");
  check({ round: 2, ledger: [ruling(1, "dismiss")] }, "**⚑→ GPT is reviewing this again in round 2.** This usually takes 1–5 minutes.");
  check({ ...gemini }, "**⚑→ GPT and Gemini are reviewing this now.** This usually takes 1–5 minutes.");
  const four = [1, 2, 3, 4].map((n) => issue("p" + n));
  check({ status: "await_adjudication", results: [said("REQUEST_CHANGES", four)] }, "**⚑→ GPT found 4 problems, and I'm checking each one.**");
  check({ status: "await_adjudication", results: [said("REQUEST_CHANGES", [issue("a")])] }, "**⚑→ GPT found 1 problem, and I'm checking it.**");
  check({ status: "await_adjudication", results: [said("APPROVE")] }, "**⚑→ GPT found no problems, and I'm finishing this round.**");
  check({ status: "await_adjudication", results: [said("APPROVE", [issue("a", { condition: true })])] }, "**⚑→ GPT would agree on 1 condition, and I'm checking it.**");
  check({ status: "await_adjudication", results: [said(null, [], { isError: true })] }, "**⚐× GPT did not reply in round 1.** I ask again in the next round.");
  check({ status: "await_adjudication", closing: true, results: [said(null, [], { isError: true })] }, "**⚐× GPT did not reply in round 1.**");
  check({ status: "await_adjudication", ...gemini, results: [said("REQUEST_CHANGES", four), { ...said(null, [], { isError: true }), source: "gemini" }] }, "**⚑→ GPT found 4 problems, and I'm checking each one.** Gemini did not reply.");
  const ruled = (/** @type {any[]} */ ...actions) => ({ status: "await_revision", ledger: actions.map((a) => ruling(1, a)) });
  check(ruled("accept", "accept", "accept", "dismiss"), "**⚑→ I agree with 3 of the 4 problems.** I rejected 1.");
  check(ruled("accept", "dismiss", "defer"), "**⚑→ I agree with 1 of the 3 problems.** I rejected 1 and postponed 1.");
  check(ruled("accept", "accept"), "**⚑→ I agree with both problems.**");
  check(ruled("accept"), "**⚑→ I agree with the problem.**");
  const mine = (/** @type {string} */ action) => ruling(1, action, { fromPeer: false });
  check({ status: "await_revision", ledger: [ruling(1, "accept"), mine("dismiss")] }, "**⚑→ I agree with the problem.**");
  check({ status: "await_revision", ledger: [mine("accept")] }, "**⚑→ I'm working on 1 point of my own.**");
  check(ruled("dismiss"), "**⚑→ I'm preparing round 2 with GPT.**");
});

test("SAY2: an answer that does not count is never called an agreement", () => {
  for (const result of [said("APPROVE", [], { structured: false }), said("APPROVE", [], { invalidReply: true }), said("APPROVE", [], { disqualified: true })]) {
    assert.equal(say({ status: "await_adjudication", results: [result] }), "**⚑→ GPT replied, and I'm reading the reply.**");
  }
  assert.doesNotMatch(String(say({ status: "await_adjudication", results: [said("APPROVE", [issue("a")])] })), /agree/);
});

test("SAY3: an agreement names the question, what was found and every condition", () => {
  const ledger = [ruling(1, "accept"), ruling(1, "accept"), ruling(1, "accept"), ruling(1, "dismiss"), ruling(1, "accept", { fromPeer: false })];
  const history = [{ round: 1, results: [said("REQUEST_CHANGES")] }];
  assert.deepEqual(run({ status: "converged", round: 2, history, ledger, results: [said("APPROVE")] }), { outcome: "agreed", say: [
    "**⚐✓ GPT and I agree.**", "", "- The question was, “Is the CSV export safe to merge?”", "- GPT raised 4 points in 2 rounds. I fixed 3 and rejected 1.", "- This review is for guidance only."].join("\n") });
  assert.match(String(say({ status: "converged", results: [said("APPROVE")] })), /\n- GPT found no problems\.\n- This review is for guidance only\.$/);
  assert.match(String(say({ status: "converged", round: 2, history, ledger: [ruling(1, "accept")], results: [said("APPROVE")] })), /GPT raised 1 point in 2 rounds\. I fixed it\.\n/);
  assert.match(String(say({ status: "converged", round: 2, history: [{ round: 1, results: [lost("codex")] }], results: [said("APPROVE")] })), /\n- GPT found no problems\.\n- This review is for guidance only\.$/, "a round without an answer is not counted");
  assert.match(String(say({ status: "converged", ...gemini, results: [said("APPROVE"), { ...said("APPROVE"), source: "gemini" }] })), /^\*\*⚐✓ GPT, Gemini and I agree\.\*\*/);
  const conditions = ["Run the full tests once more before the merge.", "Keep old files for 90 days."].map((description) => ruling(2, "condition", { description }));
  assert.equal(say({ status: "converged", round: 2, ledger: [...ledger, ...conditions], results: [said("APPROVE")] }), [
    "**⚐✓ GPT and I agree, with 2 conditions.**", "", "- Run the full tests once more before the merge.", "- Keep old files for 90 days.", "- This review is for guidance only."].join("\n"));
});

test("SAY4: open points are the user's turn, each with my position", () => {
  const rows = { id: "a", description: "Rows can get lost when the file is larger than 10 MB. Input: 11 MB. Result: 3 rows less. Expected: all." };
  const old = { id: "b", description: "Old files stay readable for 90 days." };
  assert.deepEqual(run({ status: "unresolved", stopReason: "closing-round" }, [{ ...rows, action: "accept" }, { ...old, action: "dismiss" }]), { outcome: "yourTurn", say: [
    "**⚑! 2 points are still open.**", "", "- Rows can get lost when the file is larger than 10 MB.  ", "  I agree, and it is not fixed yet.", "- Old files stay readable for 90 days.  ", "  I'd leave this as it is.", "- This review is for guidance only."].join("\n") });
  assert.match(String(say({ status: "unresolved" }, [{ ...old, action: "dismiss" }])), /^\*\*⚑! GPT and I disagree on 1 point\.\*\*/);
  assert.match(String(say({ status: "unresolved" }, [{ ...old, action: "accept", change: "now 30 days" }])), /I changed this, but it is not confirmed yet\./);
  assert.match(String(say({ status: "unresolved" }, [{ ...old, action: "accept", source: "host" }])), /I found this myself, and it is not fixed yet\./);
  const five = String(say({ status: "stopped" }, [1, 2, 3, 4, 5].map((n) => ({ description: `Point ${n}.`, action: null }))));
  assert.match(five, /5 points are still open[^]*- Point 5\.\n- This review is for guidance only\.$/);
  assert.match(String(say({ status: "stopped" }, [1, 2, 3, 4, 5, 6, 7].map((n) => ({ description: `Point ${n}.`, action: "dismiss" })))), /- Point 5\.\n- Ask me for the other 2\.\n- I'd leave all 7 as they are\.\n/);
  assert.match(String(say({ status: "unresolved", stopReason: "all-providers-circuit-broken" }, [{ ...old, action: "accept", change: "x" }])), /\n- No reply from GPT in two rounds\.\n- Old files/);
  assert.match(String(say({ status: "unresolved", stopReason: "closing-round", results: [said("APPROVE", [], { structured: false })] })), /^\*\*⚑! GPT's reply does not count, so the decision is yours\.\*\*[^]*\n- GPT approved in free text, which does not count as agreement\./);
  assert.match(String(say({ status: "unresolved", stopReason: "closing-round", results: [said("REJECT", [], { structured: false })] })), /\n- GPT rejected it in free text/);
  assert.match(String(say({ status: "unresolved", stopReason: "closing-round", results: [said(null, [], { invalidReply: true })] })), /\n- GPT sent a reply that does not count\./);
  assert.match(String(say({ status: "stopped", stopReason: "text-only-review", results: [said("APPROVE", [], { structured: false })] })), /^\*\*⚑! GPT's reply does not count/);
});

test("SAY5: a run without a result says why", () => {
  assert.deepEqual(run({ status: "unresolved", stopReason: "all-providers-circuit-broken" }), { outcome: "failed", say: [
    "**⚐× No reply from GPT in two rounds.**", "", "- The review stopped. Try again later, or name another reviewer."].join("\n") });
  for (const [reason, words] of [["budget-exhausted", "ran out of time"], ["material-changed", "files changed"], ["idle-expired", "waited too long"], ["ledger-too-large", "no longer fit"], ["no-providers", "could not be asked"], ["something-new", "without a result"]]) {
    const { outcome, say: text } = run({ status: "unresolved", stopReason: reason });
    assert.equal(outcome, "failed");
    assert.match(String(text), new RegExp(`^\\*\\*⚐× [^]*${words}`));
  }
  assert.match(String(say({ status: "unresolved", stopReason: "ended-by-host" })), /^\*\*⚐\? I ended the review early\.\*\*/);
  assert.match(String(say({ status: "unresolved", stopReason: "closing-round", results: [said("REQUEST_CHANGES")] })), /^\*\*⚐\? GPT did not agree\.\*\*[^]*No single point/);
});

test("SAY6: a sign-off and a progress that cannot be shown have no text", () => {
  for (const status of ["await_peers", "converged", "unresolved"]) assert.equal(say({ mode: "signoff", status, results: [said("APPROVE")] }), null);
  assert.equal(say({ status: "await_blind" }), null);
  assert.deepEqual(describe({}, /** @type {any} */ ({}), []), {});
});

test("SAY7: words of a model stay one harmless line, and the flag is the only one", () => {
  const nasty = "# <img src=x> [link](https://a.b) **bold** `code` | a\n- b‮\u0007 " + "word ".repeat(80);
  const text = String(say({ status: "unresolved", frame: { decision: nasty } }, [{ description: nasty, action: "accept" }, { description: "1. Input: only this", action: null }]));
  assert.equal(text.split("\n").length, 6);
  assert.doesNotMatch(text, /(?<!\\)<|(?<!\\)\[|`|‮|\u0007|(?<!^)\*\*b/);
  for (const row of text.split("\n")) assert.ok(row.length <= 235, row);
  assert.equal(text.match(/[⚐⚑]/g)?.length, 1);
  assert.equal(sentenceOf(text), "2 points are still open.");
  assert.equal(sentenceOf(null), "");
});

const other = (/** @type {any} */ verdict, /** @type {any[]} */ issues = [], extra = {}) => ({ ...said(verdict, issues, extra), source: "gemini" });
const lost = (/** @type {any} */ who) => ({ ...said(null, [], { isError: true }), source: who });

test("SAY8: the reviewer that failed is named, not the one that answered", () => {
  const { say: text, outcome } = run({ ...gemini, status: "unresolved", stopReason: "quorum-lost", errorStreak: { gemini: 2 }, results: [said("APPROVE"), lost("gemini")] });
  assert.equal(outcome, "failed");
  assert.equal(text, "**⚐× No reply from Gemini in two rounds.**\n\n- The review stopped. Try again later, or name another reviewer.\n- GPT agreed.");
  assert.equal(say({ status: "await_adjudication", round: 2, errorStreak: { codex: 2 }, results: [lost("codex")] }), "**⚐× GPT did not reply in round 2.** This was the second time in a row, so the review ends.");
});

test("SAY9: a last round without open points says who did not agree, and why", () => {
  const last = (/** @type {any[]} */ results, extra = {}) => run({ status: "unresolved", stopReason: "closing-round", results, ...extra });
  assert.deepEqual([last([lost("codex")]).outcome, sentenceOf(last([lost("codex")]).say)], ["failed", "GPT did not reply in the last round."]);
  assert.deepEqual([last([said("APPROVE")]).outcome, sentenceOf(last([said("APPROVE")]).say)], ["unclear", "I do not agree yet."]);
  const half = last([said("APPROVE"), lost("gemini")], gemini);
  assert.equal(sentenceOf(half.say), "Gemini did not reply in the last round.");
  assert.match(String(half.say), /\n- GPT agreed\.$/);
  assert.equal(sentenceOf(last([said("REQUEST_CHANGES"), other("APPROVE")], gemini).say), "GPT did not agree.");
});

test("SAY10: only those who raised a point are named with it", () => {
  assert.equal(say({ ...gemini, status: "await_adjudication", results: [said("REQUEST_CHANGES", [issue("a")]), other("APPROVE")] }), "**⚑→ GPT found 1 problem, and I'm checking it.** Gemini found none.");
  const open = [{ description: "Old files stay.", action: "dismiss", source: "codex", fromPeer: true }];
  assert.equal(sentenceOf(say({ ...gemini, status: "unresolved" }, open)), "GPT and I disagree on 1 point.");
  const free = run({ ...gemini, status: "stopped", stopReason: "text-only-review", results: [said("REJECT", [issue("a")], { structured: false }), other("APPROVE")] }, open);
  assert.equal(free.outcome, "yourTurn");
  assert.match(String(free.say), /^\*\*⚑! GPT and I disagree on 1 point\.\*\*\n\n- GPT rejected it in free text, which does not count as agreement\. Gemini agreed\.\n- Old files stay\./);
});

test("SAY11: a point is never cut in a way that hides the rest", () => {
  const point = (/** @type {string} */ description) => String(say({ status: "unresolved" }, [{ description, action: null }])).split("\n- ")[1];
  assert.equal(point("The migration is safe to repeat. It deletes rows when the table is locked. Input: a. Result: b. Expected: c."), "The migration is safe to repeat. It deletes rows when the table is locked.");
  assert.equal(point("Use e.g. Redis for the lock."), "Use e.g. Redis for the lock.");
  assert.match(point("word ".repeat(80)), /word…$/);
  assert.equal(point("The form field Input: name is not checked."), "The form field Input: name is not checked.");
  assert.equal(point("Use https:// for every link, never http://."), "Use https:// for every link, never http://.");
});

test("SAY12: at the end nobody is left out", () => {
  const last = (/** @type {any[]} */ results, open = /** @type {any[]} */ ([]), extra = {}) => String(say({ ...gemini, status: "unresolved", stopReason: "closing-round", results, ...extra }, open));
  const lines = (/** @type {string} */ text) => text.split("\n").filter(Boolean);
  assert.deepEqual(lines(last([said("REJECT"), lost("gemini")])), ["**⚐? GPT did not agree.**", "- The question was, “Is the CSV export safe to merge?”", "- No single point is left open.", "- Gemini did not reply.", "- This review is for guidance only."]);
  assert.match(last([said("REJECT"), other("APPROVE", [], { structured: false })]), /^\*\*⚑! Gemini's reply does not count[^]*\n- GPT did not agree\. Gemini approved in free text/);
  const open = [{ description: "Old files stay.", action: "dismiss", source: "codex", fromPeer: true }];
  assert.deepEqual(lines(last([said("REQUEST_CHANGES", [issue("a")]), lost("gemini")], open)).slice(0, 2), ["**⚑! GPT and I disagree on 1 point.**", "- Gemini did not reply."]);
  assert.deepEqual(lines(last([said("REQUEST_CHANGES", [issue("a")]), other("REJECT")], open)).slice(0, 2), ["**⚑! GPT and I disagree on 1 point.**", "- Gemini did not agree."]);
  assert.match(last([said("REJECT")], [], { stopReason: "ended-by-host", pinnedProviders: [{ name: "codex" }] }), /^\*\*⚐\? I ended the review early\.\*\*[^]*\n- GPT did not agree\.\n/);
  assert.equal(say({ ...gemini, status: "await_adjudication", results: [said("REQUEST_CHANGES", [issue("a")]), other("REJECT")] }), "**⚑→ GPT found 1 problem, and I'm checking it.** Gemini did not agree.");
  assert.match(last([lost("codex")], [{ ...open[0], action: "accept" }], { pinnedProviders: [{ name: "codex" }] }), /1 point is still open\.\*\*\n\n- GPT did not reply\./);
});

test("SAY13: after the second failure nothing promises another round", () => {
  const state = { status: "await_revision", round: 2, errorStreak: { codex: 2 }, results: [lost("codex")] };
  assert.equal(say(state), "**⚑→ I'm closing the review, because GPT did not reply twice.**");
  assert.equal(say({ ...state, status: "await_peers", round: 3 }), say(state));
});

test("SAY14: the minimal look has the same words with one sign and no flag", () => {
  const states = [{}, { status: "converged", results: [said("APPROVE")] }, { status: "unresolved", stopReason: "all-providers-circuit-broken", errorStreak: { codex: 2 } }, { status: "unresolved", stopReason: "ended-by-host" }];
  for (const state of [...states, { status: "unresolved", openProblems: 1 }]) {
    const full = String(say(state)), plain = String(say({ ...state, isMinimal: true }));
    assert.match(plain, /^\*\*[→!✓×?] /);
    assert.equal(plain, full.replace(/^\*\*[⚐⚑]/, "**"));
    assert.equal(sentenceOf(plain), sentenceOf(full));
  }
});

test("SAY15: two models of one maker have two names", () => {
  const pair = { pinnedProviders: [{ name: "codex" }, { name: "codex:sol" }] };
  assert.equal(say(pair), "**⚑→ GPT and GPT sol are reviewing this now.** This usually takes 1–5 minutes.");
  assert.equal(sentenceOf(say({ ...pair, status: "unresolved", stopReason: "quorum-lost", errorStreak: { "codex:sol": 2 }, results: [said("APPROVE"), lost("codex:sol")] })), "No reply from GPT sol in two rounds.");
  assert.equal(sentenceOf(say({ ...pair, status: "unresolved" }, [{ description: "Old.", action: "dismiss", source: "codex:sol", fromPeer: true }])), "GPT sol and I disagree on 1 point.");
  assert.match(String(say({ pinnedProviders: [{ name: "codex:sol" }] })), /GPT is reviewing/, "alone it is just GPT");
});

test("SAY16: what GPT found in its review of these texts", () => {
  const last = (/** @type {any} */ over, /** @type {any[]} */ open = []) => run({ status: "unresolved", stopReason: "closing-round", ...over }, open);
  const loose = { ...said("APPROVE"), structured: undefined };
  assert.doesNotMatch(String(last({ results: [loose] }).say), /GPT agreed/, "an approval without the fixed form is no agreement");
  const kept = (/** @type {string} */ description) => String(say({ status: "converged", results: [said("APPROVE")], ledger: [ruling(1, "condition", { description })] }));
  assert.match(kept("-1 must disable retries before rollout."), /\n- -1 must disable retries/);
  assert.match(kept("Use the new Input: abc Result: blocked before release."), /Input: abc Result: blocked before release\./);
  assert.match(kept("> 5 replicas must survive."), /\n- \\> 5 replicas must survive\./);
  assert.match(kept("- 3 retries, not 5"), /\n- \\- 3 retries, not 5/);
  const mixed = { ...gemini, status: "unresolved", stopReason: "quorum-lost", errorStreak: { codex: 2 }, history: [{ round: 1, results: [said(null, [], { structured: undefined })] }], round: 2, results: [lost("codex")] };
  mixed.history.push({ round: 2, results: mixed.results });
  assert.match(kept("- Input: 0 retries. Result: retries forever. Expected: disable retries."), /Expected: disable retries\.\n/, "nothing stands before the proof");
  assert.match(String(say(mixed)), /^\*\*⚐× No usable reply from GPT in two rounds\./, "one answer without a verdict, one failure");
  const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => ruling(1, "condition", { description: `Condition ${n}.` }));
  assert.match(String(say({ status: "converged", results: [said("APPROVE")], ledger: seven })), /Condition 7\.\n- This review/, "every condition is listed");
  const words = run({ ...gemini, status: "unresolved", stopReason: "quorum-lost", errorStreak: { codex: 2 }, results: [said(null, [], { structured: false }), other("REJECT")] });
  assert.equal(sentenceOf(words.say), "No usable reply from GPT in two rounds.");
  const earlier = String(last({ stopReason: "ended-by-host", isRevisedSince: true, results: [said("APPROVE")], ledger: [ruling(1, "accept", { fromPeer: false })] }).say);
  assert.match(earlier, /early\.\*\*\n\n- Nobody has checked my last change\. Ask for a new review before you rely on it\.\n/);
  assert.match(String(last({}, [{ description: "Old.", action: "accept", change: "x", closedRound: 2 }]).say), /I changed this, but it was raised again\./);
});

test("SAY17: an open point has both positions, and a run without a result needs no word on guidance", () => {
  const point = (/** @type {string} */ description, /** @type {string} */ action, /** @type {string} */ reason) => ({ description, action, reason, source: "codex", fromPeer: true });
  const files = point("Files above 10 MB can lose rows, so split them.", "dismiss", "a size limit does the same with less code"), old = point("Keep old files for 90 days.", "defer", "The rule for it comes in March.");
  assert.equal(say({ status: "unresolved" }, [files, old]), ["**⚑! GPT and I disagree on 2 points.**", "", "- Files above 10 MB can lose rows, so split them.  ", "  I'd leave this as it is. A size limit does the same with less code.",
    "- Keep old files for 90 days.  ", "  I'd do this later. The rule for it comes in March.", "- This review is for guidance only."].join("\n"));
  assert.match(String(say({ status: "unresolved" }, [{ ...files, action: "accept", reason: "split the file before the export" }])), /\n {2}I agree, and it is not fixed yet\. Split the file before the export\.\n/, "what I propose");
  assert.match(String(say({ status: "unresolved" }, [{ ...files, action: "condition", reason: "it costs nothing" }])), /\n {2}I'd keep this as a condition\. It costs nothing\.\n/);
  assert.doesNotMatch(String(say({ status: "unresolved" }, [point("a", "dismiss", "**x** <b>" + "y ".repeat(300))])), /(?<!\\)<b>|[^\n]{236}/);
  for (const stopReason of ["all-providers-circuit-broken", "no-providers", "budget-exhausted"]) assert.doesNotMatch(String(say({ status: "unresolved", stopReason })), /guidance/, stopReason);
});

test("SAY18: an unchecked change is named only when there is one", () => {
  const round = (/** @type {number} */ n, /** @type {any[]} */ ...results) => ({ round: n, results });
  const end = (/** @type {any} */ over) => String(say({ status: "unresolved", stopReason: "budget-exhausted", round: 3, isRevisedSince: true, results: [], ...over }));
  const unchecked = /\*\*\n\n- Nobody has checked my last change\./;
  assert.doesNotMatch(end({ round: 2, history: [round(1, said("REQUEST_CHANGES"))], ledger: [ruling(1, "dismiss")] }), unchecked, "a rejection changes nothing");
  assert.doesNotMatch(end({ history: [round(1, said("REQUEST_CHANGES")), round(2, said("APPROVE"), lost("gemini"))], ledger: [ruling(1, "accept")], ...gemini }), unchecked, "GPT saw the change in round 2");
  assert.match(end({ history: [round(1, said("REQUEST_CHANGES")), round(2, said("REQUEST_CHANGES"))], ledger: [ruling(1, "accept"), ruling(2, "accept")] }), unchecked);
  assert.match(end({ history: [round(1, said("REQUEST_CHANGES")), round(2, lost("codex"))], ledger: [ruling(1, "accept")] }), unchecked, "nobody replied in round 2");
  const planned = (/** @type {string} */ currentPlan, /** @type {any[]} */ ledger = []) => end({ round: 2, currentPlan, ledger, history: [{ ...round(1, said("REQUEST_CHANGES")), plan: "split the file" }] });
  assert.match(planned("limit the file", [ruling(1, "dismiss")]), unchecked, "another plan, though I accepted nothing");
  assert.match(planned("limit the file"), unchecked);
  assert.doesNotMatch(planned("split the file\n", [ruling(1, "dismiss")]), unchecked);
  const asked = { stopReason: "closing-round", isRevisedSince: false, round: 2, currentPlan: "limit the file", history: [{ ...round(1, said("REQUEST_CHANGES")), plan: "split the file" }] };
  assert.match(end({ ...asked, results: [lost("codex")] }), unchecked, "round 2 was asked, and nobody replied");
  assert.doesNotMatch(end({ ...asked, results: [said("REQUEST_CHANGES")] }), unchecked, "GPT saw it");
  assert.match(end({ ...asked, history: [{ ...round(1, lost("codex")), plan: "split the file" }], results: [lost("codex")] }), unchecked, "nobody ever replied");
});

test("SAY19: my reason stays as I wrote it, apart from its first and last letter", () => {
  const why = (/** @type {string} */ reason) => /as it is\.(.*)/.exec(String(say({ status: "unresolved" }, [{ description: "x", action: "dismiss", reason }])))?.[1];
  for (const [reason, expected] of [["checked in the code", " Checked in the code."], ["src/app.js already checks it", " src/app.js already checks it."], ["retryCount is enough.", " retryCount is enough."], ["foo.js does it", " foo.js does it."],
    ["Він каже «ні».", " Він каже «ні»."], ["it says \"no.\"", " It says \"no.\""], ["  ", ""], ["\u200b", ""]]) assert.equal(why(reason), expected, reason);
});
