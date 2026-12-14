// test/consensus-decision.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const loop = require("../core/consensus-loop.js");
const { parseReview } = require("../core/provider.js");
const { buildServer } = require("../server/mcp/index.js");

/**
 * @param {string} source
 * @param {("APPROVE"|"REQUEST_CHANGES"|"REJECT")} verdict
 * @param {[string, string][]} [issues]  [category, description]
 * @param {string[]} [notes]
 * @returns {any}
 */
function review(source, verdict, issues = [], notes = []) {
  return { source, isError: false, verdict, criticalIssues: issues.map(([category, description]) => ({ category, description })), notes };
}

/** @param {any} [over] @returns {any} */
function start(over = {}) {
  return loop.initConsensusLoop({ plan: "PLAN v1", quorumFloor: 1, frame: {}, ...over });
}

/**
 * One round up to the adjudication.
 * @param {any} state
 * @param {any[]} results
 * @returns {any}
 */
function reviewed(state, results) {
  return loop.addOpinions(loop.recordBlindVerdict(state, "blind"), results);
}

/**
 * A full round that accepts every blocker and revises.
 * @param {any} state
 * @param {any[]} results
 * @param {any} [opts]
 * @returns {any}
 */
function revisedRound(state, results, opts) {
  const s = reviewed(state, results);
  const decisions = s.results.flatMap((/** @type {any} */ r) => r.criticalIssues.map((/** @type {any} */ ci) => ({ id: ci.id, source: r.source, category: ci.category, description: ci.description, action: "accept" })));
  const adj = loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions });
  return loop.submitRevision(adj, `PLAN v${state.round + 1}`, `fix of round ${state.round}`, opts);
}

test("RN1: lines under NOTES: are notes, never blockers, whatever brackets they hold", () => {
  const r = parseReview("VERDICT: REQUEST_CHANGES\n- [ops] no rollback\nNOTES:\n- rename the flag\n- [security] rotate the key some day\n", { notes: true });
  assert.equal(r.verdict, "REQUEST_CHANGES");
  assert.deepEqual(r.criticalIssues, [{ category: "ops", description: "no rollback" }]);
  assert.deepEqual(r.notes, ["rename the flag", "[security] rotate the key some day"]);
});

test("RN2: the NOTES block ends at the verdict line, and the blockers after it still count", () => {
  const r = parseReview("## Notes\n- small point\n\nVERDICT: REQUEST_CHANGES\n- [scope] too wide", { notes: true });
  assert.equal(r.verdict, "REQUEST_CHANGES");
  assert.deepEqual(r.criticalIssues, [{ category: "scope", description: "too wide" }]);
  assert.deepEqual(r.notes, ["small point"]);
});

test("RN3: without the option the reply parses as before and carries no notes key", () => {
  const r = parseReview("VERDICT: APPROVE\nNOTES:\n- [ops] later");
  assert.deepEqual(r, { verdict: "APPROVE", criticalIssues: [{ category: "ops", description: "later" }] });
});

test("DM1: a loop without a frame keeps the old prompts and state", () => {
  const s = loop.initConsensusLoop({ plan: "PLAN" });
  assert.equal("frame" in s, false);
  const { peerPrompt } = loop.prepareRound(s);
  assert.ok(peerPrompt.includes("Review the plan for correctness, security, scope, ambiguity, performance, and ops gaps."));
  assert.equal(peerPrompt.includes("Decision to sign off"), false);
});

test("DM2: the frame heads both prompts; only the peer is told it may block on the frame", () => {
  const s = start({ frame: { decision: "Start step 1?", bar: "Only data loss blocks.", outOfScope: "Step 2." } });
  const { peerPrompt, blindPrompt } = loop.prepareRound(s);
  for (const p of [peerPrompt, blindPrompt]) {
    assert.ok(p.includes("## Decision to sign off\nStart step 1?"));
    assert.ok(p.includes("## What blocks\nOnly data loss blocks."));
    assert.ok(p.includes("## Out of scope\nStep 2."));
    assert.ok(p.includes("NOTES:"));
  }
  assert.ok(peerPrompt.includes("You may block on the frame itself"));
  assert.equal(blindPrompt.includes("You may block on the frame itself"), false);
  assert.equal(peerPrompt.slice(peerPrompt.lastIndexOf("End with a line")), blindPrompt.slice(blindPrompt.lastIndexOf("End with a line")));
  const d = start();
  assert.equal(d.frame.decision, loop.DEFAULT_DECISION);
  assert.equal(d.frame.bar, loop.DEFAULT_BAR);
  assert.equal(loop.prepareRound(d).peerPrompt.includes("## Out of scope"), false);
});

test("DM3: every peer blocker gets an id, and the next round shows it with its outcome", () => {
  const s = reviewed(start(), [review("codex", "REQUEST_CHANGES", [["ops", "no rollback"], ["scope", "too wide"]], ["rename it"])]);
  assert.deepEqual(s.results[0].criticalIssues.map((/** @type {any} */ ci) => ci.id), ["R1-1", "R1-2"]);
  assert.deepEqual(s.notes, [{ round: 1, source: "codex", text: "rename it" }]);
  const adj = loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: [
    { id: "R1-1", source: "codex", category: "ops", description: "no rollback", action: "accept" },
    { id: "R1-2", source: "codex", category: "scope", description: "too wide", action: "dismiss", reason: "step 2 is out of scope" },
    { source: "claude", category: "correctness", description: "my own point", action: "accept" },
  ] });
  assert.equal(adj.status, "await_revision");
  assert.deepEqual(adj.ledger.map((/** @type {any} */ e) => [e.id, e.fromPeer, e.action]), [["R1-1", true, "accept"], ["R1-2", true, "dismiss"], ["R1-3", false, "accept"]]);
  const next = loop.submitRevision(adj, "PLAN v2", "two fixes", { answers: [{ id: "R1-1", change: "added a rollback step" }] });
  const { peerPrompt } = loop.prepareRound(next);
  assert.ok(peerPrompt.includes("- R1-1 [ops] codex: no rollback -> accepted; answered: added a rollback step"));
  assert.ok(peerPrompt.includes("- R1-2 [scope] codex: too wide -> dismissed: step 2 is out of scope"));
  assert.ok(peerPrompt.includes("- R1-3 [correctness] claude: my own point -> accepted; answered: two fixes"));
  assert.ok(peerPrompt.includes("First check each blocker above that came from you"));
});

test("DM4: an APPROVE that carries a blocker does not converge, whatever the host decides", () => {
  const results = [review("codex", "APPROVE", [["ops", "no rollback"]])];
  const s = reviewed(start(), results);
  assert.equal(loop.effectiveVerdict(s.results[0]), "REQUEST_CHANGES");
  const adj = loop.submitAdjudication(s, { verdict: "APPROVE", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "no rollback", action: "defer", reason: "later" }] });
  assert.equal(adj.status, "await_revision");
  const legacy = loop.addOpinions(loop.recordBlindVerdict(loop.initConsensusLoop({ plan: "P", quorumFloor: 1 }), "b"), results);
  assert.equal(loop.submitAdjudication(legacy, { verdict: "APPROVE", decisions: [{ source: "codex", category: "ops", description: "no rollback", action: "defer", reason: "later" }] }).status, "converged");
});

test("DM5: a decision must name a blocker of this round; a note-less match by text still links", () => {
  const s = reviewed(start(), [review("codex", "REQUEST_CHANGES", [["ops", "No  Rollback"]])]);
  assert.throws(() => loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: [{ id: "R9-1", source: "codex", category: "ops", description: "x", action: "accept" }] }), /not a blocker of round 1/);
  const adj = loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: [{ source: "codex", category: "ops", description: "no rollback", action: "accept" }] });
  assert.equal(adj.ledger.length, 1);
  assert.equal(adj.ledger[0].action, "accept");
});

test("DM6: the round at the limit is the closing round, and CONDITION lines count only there", () => {
  const early = reviewed(start({ maxRounds: 3 }), [review("codex", "APPROVE", [["ops", "CONDITION: add a rollback before step 2"]])]);
  assert.equal(early.closing, false);
  assert.equal(early.results[0].criticalIssues[0].condition, undefined);
  assert.throws(() => loop.submitAdjudication(early, { verdict: "APPROVE", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "x", action: "condition" }] }), /CONDITION line from the closing round/);

  const s2 = revisedRound(start({ maxRounds: 2 }), [review("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  assert.equal(s2.closing, true);
  const prompts = loop.prepareRound(s2);
  assert.ok(prompts.peerPrompt.includes("This is the closing round") && prompts.peerPrompt.includes("CONDITION:"));
  const last = reviewed(s2, [review("codex", "APPROVE", [["ops", "CONDITION: add a rollback before step 2"]])]);
  assert.deepEqual(last.results[0].criticalIssues[0], { category: "ops", description: "add a rollback before step 2", id: "R2-1", condition: true });
});

test("DM7: an approval with conditions converges only when every condition is kept", () => {
  const closing = () => reviewed(start({ maxRounds: 1 }), [review("codex", "APPROVE", [["ops", "CONDITION: add a rollback before step 2"], ["security", "CONDITION: rotate the key before go-live"]])]);
  const keep = (/** @type {string} */ id) => ({ id, source: "codex", category: "ops", description: "", action: "condition" });

  const done = loop.submitAdjudication(closing(), { verdict: "APPROVE", decisions: [keep("R1-1"), keep("R1-2")] });
  assert.equal(done.status, "converged");
  const out = loop.finalize(done);
  assert.equal(out.confidence, "low");
  assert.ok(out.finalReport.includes("CONVERGED WITH CONDITIONS (2) in 1 round(s) (confidence: low)"));
  assert.ok(out.finalReport.includes("- R1-2 [security] codex: (condition) rotate the key before go-live"));
  assert.equal((out.conditions || []).length, 2);

  const oneMissing = loop.submitAdjudication(closing(), { verdict: "APPROVE", decisions: [keep("R1-1")] });
  assert.equal(oneMissing.status, "unresolved");
  const dismissed = loop.submitAdjudication(closing(), { verdict: "APPROVE", decisions: [keep("R1-1"), { id: "R1-2", source: "codex", category: "security", description: "", action: "dismiss", reason: "not needed" }] });
  assert.equal(dismissed.status, "unresolved");
  const hostSays = loop.submitAdjudication(closing(), { verdict: "REQUEST_CHANGES", decisions: [keep("R1-1"), keep("R1-2")] });
  assert.equal(hostSays.status, "unresolved");
});

test("DM8: a closing round that does not converge ends unresolved, with both sides in the report", () => {
  const s2 = revisedRound(start({ maxRounds: 2, frame: { decision: "Start step 1?" } }), [review("codex", "REQUEST_CHANGES", [["ops", "no rollback"]], ["rename it"])]);
  const last = reviewed(s2, [review("codex", "REQUEST_CHANGES", [["correctness", "R1-1: the rollback misses the queue"], ["scope", "too wide"]])]);
  assert.equal(last.ledger[1].reopens, "R1-1");
  const end = loop.submitAdjudication(last, { verdict: "REQUEST_CHANGES", decisions: [
    { id: "R2-1", source: "codex", category: "correctness", description: "", action: "accept", reason: "drain the queue first" },
    { id: "R2-2", source: "codex", category: "scope", description: "", action: "dismiss", reason: "step 2 is out of scope" },
  ] });
  assert.equal(end.status, "unresolved");
  assert.throws(() => loop.submitRevision(end, "PLAN v3", "late"), /expected status 'await_revision'/);
  const out = loop.finalize(end);
  assert.equal(out.confidence, "none");
  const report = out.finalReport;
  assert.ok(report.includes("**Outcome**: UNRESOLVED after 2 round(s)"));
  assert.ok(report.includes("**Decision**: Start step 1?"));
  assert.ok(report.includes("**Final plan**:\nPLAN v2"));
  assert.ok(report.includes("**Open blockers** (2):"));
  assert.ok(report.includes("  Arbiter: accepted; proposed, not reviewed: drain the queue first"));
  assert.ok(report.includes("  Arbiter: dismissed: step 2 is out of scope"));
  assert.ok(report.includes("**Settled blockers** (1):\n- R1-1 [ops] codex: no rollback -> accepted; answered: fix of round 1"));
  assert.ok(report.includes("**Notes** (1):\n- codex (R1): rename it"));
});

test("DM9: closing: true on a revision closes the loop before the limit", () => {
  const s2 = revisedRound(start({ maxRounds: 5 }), [review("codex", "REQUEST_CHANGES", [["ops", "a"]])], { closing: true });
  assert.equal(s2.round, 2);
  assert.equal(s2.closing, true);
  const end = loop.submitAdjudication(reviewed(s2, [review("codex", "REQUEST_CHANGES", [["ops", "b"]])]), { verdict: "REQUEST_CHANGES", decisions: [] });
  assert.equal(end.status, "unresolved");
});

test("DM10: stalled = a late round with no fewer new blockers than round 1 and none raised again", () => {
  /** @param {string} third */
  const run = (third) => {
    let s = start();
    s = revisedRound(s, [review("codex", "REQUEST_CHANGES", [["ops", "a"], ["ops", "b"]])]);
    s = revisedRound(s, [review("codex", "REQUEST_CHANGES", [["ops", "c"]])]);
    assert.equal(loop.progress(reviewed(s, [review("codex", "REQUEST_CHANGES", [["ops", "x"]])])).stalled, false);
    return loop.progress(reviewed(s, [review("codex", "REQUEST_CHANGES", [["ops", third], ["ops", "e"]])]));
  };
  assert.deepEqual(run("d"), { blockersPerRound: [2, 1, 2], stalled: true });
  assert.equal(run("R1-1: still open").stalled, false);
});

test("DM11: the ledger in a prompt stays within its limit", () => {
  let s = start({ maxRounds: 12 });
  for (let i = 0; i < 9; i++) s = revisedRound(s, [review("codex", "REQUEST_CHANGES", Array.from({ length: 6 }, (_, k) => /** @type {[string, string]} */ (["ops", `blocker ${i}-${k} ${"x".repeat(500)}`])))]);
  const { peerPrompt } = loop.prepareRound(s);
  const block = peerPrompt.slice(peerPrompt.indexOf("## Blockers so far"), peerPrompt.indexOf("First check each blocker"));
  assert.ok(block.length < 6200, `ledger block is ${block.length} characters`);
  assert.ok(block.includes("earlier blockers are not shown"));
  assert.ok(block.includes("R9-6"));
});

test("DM12: a run cut short after a revision says that no reviewer saw the final plan", () => {
  const s2 = revisedRound(start(), [review("codex", "REQUEST_CHANGES", [["ops", "a"]])]);
  const out = loop.finalize({ ...s2, status: "unresolved", round: 1 });
  assert.ok(out.finalReport.includes("**Final plan** (no reviewer saw this version):\nPLAN v2"));
  assert.ok(out.finalReport.includes("  Arbiter: accepted; answer not reviewed: fix of round 1"));
});

/** @param {string} name @param {(p:string)=>string} reply @returns {any} */
function peer(name, reply) {
  return {
    name,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false },
    async health() { return { ok: true }; },
    /** @param {{prompt:string}} req @returns {Promise<any>} */
    async ask(req) { return { provider: name, model: "m", isError: false, text: reply(req.prompt), ms: 1 }; },
  };
}
/** @param {number} maxRounds */
const config = (maxRounds) => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, consensus: { maxRounds } });
let seq = 500;
/** @param {any} srv @param {any} args @returns {Promise<any>} */
async function step(srv, args) {
  const res = await srv.handle({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name: "consensus-step", arguments: args } });
  return JSON.parse(res.result.content[0].text);
}

const DISCOVERY = "List every blocker you can find in this round.";
const LATE = (/** @type {string} */ since) => `Raise a new blocker only if it meets "What blocks" and either concerns something that changed since ${since}, or states the concrete failure it causes (for code: an input and the wrong result). Put every other new point under NOTES.`;
const CONTINUES = "This run continues an earlier review of the same material.";

test("FU1: round 1 of a fresh run asks for every blocker; later rounds take a new one only on what changed or on a shown failure", () => {
  const s1 = start({ maxRounds: 4 });
  const r1 = loop.prepareRound(s1);
  assert.ok(r1.peerPrompt.includes(DISCOVERY));
  assert.ok(!r1.peerPrompt.includes("Raise a new blocker only if"));
  assert.ok(!r1.peerPrompt.includes("Raised in earlier runs") && !r1.peerPrompt.includes(CONTINUES));
  // The arbiter's own prompt carries neither instruction.
  assert.ok(!r1.blindPrompt.includes(DISCOVERY) && !r1.blindPrompt.includes("Raise a new blocker only if"));

  const s2 = revisedRound(s1, [review("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  const r2 = loop.prepareRound(s2);
  assert.ok(!r2.peerPrompt.includes(DISCOVERY));
  const check = r2.peerPrompt.indexOf("First check each blocker above that came from you");
  const rule = r2.peerPrompt.indexOf(LATE("the previous round"));
  assert.ok(check > 0 && rule > check && rule < r2.peerPrompt.indexOf("## Plan under review"));
  assert.ok(!r2.blindPrompt.includes("Raise a new blocker only if"));

  // A second round with nothing in the ledger still has the rule, without the check of earlier blockers.
  const quiet = loop.submitRevision(loop.submitAdjudication(reviewed(start({ maxRounds: 4 }), [review("codex", "REQUEST_CHANGES")]), { verdict: "REQUEST_CHANGES", decisions: [] }), "PLAN v2", "reworded");
  const q2 = loop.prepareRound(quiet);
  assert.ok(q2.peerPrompt.includes(LATE("the previous round")));
  assert.ok(!q2.peerPrompt.includes("First check each blocker above"));

  // A run of one round has no later round to announce.
  const only = loop.prepareRound(start({ maxRounds: 1 }));
  assert.ok(!only.peerPrompt.includes(DISCOVERY) && !only.peerPrompt.includes("Raise a new blocker only if"));
});

test("FU2: carry makes a run a follow-up: the earlier blockers head every prompt and round 1 checks them", () => {
  const carry = "- [ops] no rollback -> accepted; answered: added a rollback step\n- [scope] too wide -> dismissed: step 2 is out of scope";
  const s1 = start({ maxRounds: 4, carry: `\n  ${carry}  \n` });
  assert.equal(s1.carry, carry);
  const r1 = loop.prepareRound(s1);
  const block = r1.peerPrompt.indexOf(`## Raised in earlier runs\n${carry}`);
  const note = r1.peerPrompt.indexOf(CONTINUES);
  const rule = r1.peerPrompt.indexOf(LATE("the earlier run"));
  assert.ok(block > r1.peerPrompt.indexOf("## What blocks") && note > block && rule > note && rule < r1.peerPrompt.indexOf("## Plan under review"));
  assert.ok(!r1.peerPrompt.includes(DISCOVERY));
  assert.ok(r1.blindPrompt.includes(`## Raised in earlier runs\n${carry}`));
  assert.ok(!r1.blindPrompt.includes(CONTINUES) && !r1.blindPrompt.includes("Raise a new blocker only if"));

  // Round 2 keeps the block, before this run's own ledger, and measures change from the previous round.
  const r2 = loop.prepareRound(revisedRound(s1, [review("codex", "REQUEST_CHANGES", [["ops", "no drain"]])]));
  assert.ok(r2.peerPrompt.indexOf("## Raised in earlier runs") < r2.peerPrompt.indexOf("## Blockers so far"));
  assert.ok(!r2.peerPrompt.includes(CONTINUES));
  assert.ok(r2.peerPrompt.includes(LATE("the previous round")) && !r2.peerPrompt.includes(LATE("the earlier run")));

  // A one-round follow-up still checks the earlier blockers.
  assert.ok(loop.prepareRound(start({ maxRounds: 1, carry })).peerPrompt.includes(LATE("the earlier run")));
});

test("FU3: carry that is empty or not text starts a fresh run; without a frame it is ignored", () => {
  for (const carry of ["", "   \n ", undefined, null, 7, ["- [ops] x"], { text: "x" }]) {
    const s = start({ carry });
    assert.equal("carry" in s, false);
    assert.ok(loop.prepareRound(s).peerPrompt.includes(DISCOVERY));
  }
  const plain = loop.initConsensusLoop({ plan: "p", carry: "- [ops] x -> accepted" });
  assert.equal("carry" in plain, false);
});

test("FU4: carry stays within 6,000 characters; over it the oldest lines go, behind a marker", () => {
  const line = (/** @type {number} */ n) => `- [ops] point ${String(n).padStart(3, "0")} ${"x".repeat(80)} -> accepted`;
  const lines = Array.from({ length: 100 }, (_, n) => line(n));
  const fits = lines.slice(0, 50).join("\n");
  assert.ok(fits.length <= 6000);
  assert.equal(start({ carry: fits }).carry, fits);
  const exact = "y".repeat(6000);
  assert.equal(start({ carry: exact }).carry, exact);

  const clipped = start({ carry: lines.join("\n") }).carry;
  assert.ok(clipped.length <= 6000, `length ${clipped.length}`);
  const kept = clipped.split("\n");
  assert.equal(kept[0], "(older entries are not shown)");
  assert.equal(kept[kept.length - 1], line(99));
  // Whole lines only, the newest ones, and as many as fit.
  assert.deepEqual(kept.slice(1), lines.slice(100 - (kept.length - 1)));
  assert.ok(clipped.length + line(0).length + 1 > 6000);
  // The marker and its line breaks count toward the limit: seven lines fit exactly, a fourth of these would be one character over.
  const seven = Array.from({ length: 8 }, (_, n) => String(n).repeat(852));
  const full = start({ carry: seven.join("\n") }).carry;
  assert.equal(full.length, 6000);
  assert.deepEqual(full.split("\n").slice(1), seven.slice(1));
  const five = Array.from({ length: 5 }, (_, n) => String(n).repeat(1492));
  assert.deepEqual(start({ carry: five.join("\n") }).carry.split("\n").slice(1), five.slice(2));
  // One line that cannot fit keeps its end, within the limit.
  const long = start({ carry: `${"a".repeat(3000)}${"z".repeat(6000)}` }).carry;
  assert.equal(long, `(older entries are not shown)\n${"z".repeat(6000 - 30)}`);
  assert.equal(long.length, 6000);
  // An id of the earlier run is not carried: it would name a blocker of this run.
  assert.equal(start({ carry: "- [ops] no rollback -> dismissed: covered by the fix for R1-1 (R2-3)" }).carry, "- [ops] no rollback -> dismissed: covered by the fix for an earlier point an earlier point");
  assert.equal(start({ carry: "- [ops] the R1 region and PR1-2 stay" }).carry, "- [ops] the R1 region and PR1-2 stay");
});

test("FU5: a run that ends returns carry: the earlier entries, then its own blockers with their outcome, without ids", () => {
  const s2 = revisedRound(start({ maxRounds: 2, carry: "- [ops] old point -> accepted; answered: fixed" }), [review("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  const last = reviewed(s2, [review("codex", "REQUEST_CHANGES", [["correctness", "R1-1: the rollback misses the queue"], ["scope", "too wide"], ["security", "token in the log"]])]);
  const end = loop.submitAdjudication(last, { verdict: "REQUEST_CHANGES", decisions: [
    { id: "R2-1", source: "codex", category: "correctness", description: "", action: "accept", reason: "drain the queue first" },
    { id: "R2-2", source: "codex", category: "scope", description: "", action: "defer", reason: "step 2, before the first prod run" },
    { id: "R2-3", source: "codex", category: "security", description: "", action: "dismiss", reason: "the log line is redacted" },
  ] });
  const out = /** @type {any} */ (loop.finalize(end));
  assert.equal(out.carry, [
    "- [ops] old point -> accepted; answered: fixed",
    "- [correctness] no rollback; raised again: the rollback misses the queue -> open when the run ended; arbiter: accepted; proposed, not reviewed: drain the queue first",
    "- [scope] too wide -> open when the run ended; arbiter: deferred: step 2, before the first prod run",
    "- [security] token in the log -> open when the run ended; arbiter: dismissed: the log line is redacted",
  ].join("\n"));
  assert.ok(out.finalReport.includes("**Raised in earlier runs**:\n- [ops] old point -> accepted; answered: fixed\n\n**Settled blockers** (1):"));

  // A converged run: every blocker is settled, a condition is named as one.
  const closing = reviewed(start({ maxRounds: 1 }), [review("codex", "APPROVE", [["ops", "CONDITION: add a rollback before step 2"]])]);
  const done = /** @type {any} */ (loop.finalize(loop.submitAdjudication(closing, { verdict: "APPROVE", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "", action: "condition" }] })));
  assert.equal(done.carry, "- [ops] add a rollback before step 2 -> kept as a condition of approval");
  assert.ok(!done.finalReport.includes("Raised in earlier runs"));

  // Nothing raised and nothing carried in: nothing to carry on.
  const clean = /** @type {any} */ (loop.finalize(loop.submitAdjudication(reviewed(start(), [review("codex", "APPROVE")]), { verdict: "APPROVE", decisions: [] })));
  assert.equal(clean.carry, "");
});

test("FU6: the carry a run returns is clipped like the one it was given", () => {
  const old = Array.from({ length: 65 }, (_, n) => `- [ops] earlier ${String(n).padStart(2, "0")} ${"x".repeat(60)} -> accepted`).join("\n");
  const s = reviewed(start({ carry: old }), [review("codex", "REQUEST_CHANGES", [["ops", "newest point"]])]);
  const out = /** @type {any} */ (loop.finalize({ ...loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "", action: "accept" }] }), status: "unresolved" }));
  assert.ok(old.length <= 6000 && out.carry.length <= 6000);
  const kept = out.carry.split("\n");
  assert.equal(kept[0], "(older entries are not shown)");
  assert.ok(kept[kept.length - 1].startsWith("- [ops] newest point -> "));
});

test("CSD1: init returns the frame; opinions carry ids, notes and a contradictory approve", async () => {
  const srv = buildServer({ providers: [peer("codex", () => "VERDICT: APPROVE\n- [ops] no rollback\nNOTES:\n- rename the flag")], getConfig: () => config(5) });
  const init = await step(srv, { action: "init", prompt: "ship it", decision: "Start step 1?", bar: "Only data loss blocks." });
  assert.deepEqual(init.frame, { decision: "Start step 1?", bar: "Only data loss blocks.", outOfScope: "" });
  assert.equal(init.closing, false);
  assert.ok(init.blindPrompt.includes("## Decision to sign off\nStart step 1?"));
  await step(srv, { action: "record_blind", sessionId: init.sessionId, blindVerdict: "APPROVE" });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: init.sessionId });
  assert.deepEqual(dp.opinions[0].criticalIssues, [{ category: "ops", description: "no rollback", id: "R1-1" }]);
  assert.deepEqual(dp.opinions[0].notes, ["rename the flag"]);
  assert.equal(dp.opinions[0].verdict, "APPROVE");
  assert.equal(dp.opinions[0].countsAs, "REQUEST_CHANGES");
  const adj = await step(srv, { action: "submit_adjudication", sessionId: init.sessionId, verdict: "APPROVE", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "no rollback", action: "dismiss", reason: "covered" }] });
  assert.equal(adj.status, "await_revision");
  assert.deepEqual(adj.blockersPerRound, [1]);
});

test("CSD2: the closing round ends the run as converged with the reviewer's conditions", async () => {
  const reviewer = peer("codex", (p) => (p.includes("This is the closing round")
    ? "VERDICT: APPROVE\n- [ops] CONDITION: add a rollback before step 2"
    : "VERDICT: REQUEST_CHANGES\n- [ops] no rollback"));
  const srv = buildServer({ providers: [reviewer], getConfig: () => config(2) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" })).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
  await step(srv, { action: "dispatch_peers", sessionId: sid });
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "no rollback", action: "accept" }] });
  const rev = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "rollback", answers: [{ id: "R1-1", change: "added a rollback step" }] });
  assert.equal(rev.closing, true);
  assert.ok(rev.blindPrompt.includes("R1-1 [ops] codex: no rollback -> accepted; answered: added a rollback step"));
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(dp.closing, true);
  assert.deepEqual(dp.opinions[0].criticalIssues, [{ category: "ops", description: "add a rollback before step 2", id: "R2-1", condition: true }]);
  assert.equal(dp.opinions[0].countsAs, undefined);
  const end = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [{ id: "R2-1", source: "codex", category: "ops", description: "", action: "condition" }] });
  assert.equal(end.status, "converged");
  assert.equal(end.confidence, "low");
  assert.deepEqual(end.conditions, [{ id: "R2-1", source: "codex", category: "ops", description: "add a rollback before step 2" }]);
  assert.ok(end.finalReport.includes("CONVERGED WITH CONDITIONS (1) in 2 round(s)"));
});

test("CSD3: a stalled loop is flagged, and closing: true makes the next round the last", async () => {
  let n = 0;
  const srv = buildServer({ providers: [peer("codex", () => `VERDICT: REQUEST_CHANGES\n- [ops] new point ${++n}`)], getConfig: () => config(6) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" })).sessionId;
  /** @type {any} */ let adj;
  for (let round = 1; round <= 3; round++) {
    await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
    const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
    adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id: dp.opinions[0].criticalIssues[0].id, source: "codex", category: "ops", description: "", action: "accept" }] });
    if (round < 3) {
      assert.equal(adj.stalled, false);
      await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: `v${round + 1}`, diffSummary: "fix" });
    }
  }
  assert.equal(adj.stalled, true);
  assert.deepEqual(adj.blockersPerRound, [1, 1, 1]);
  const rev = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v4", diffSummary: "fix", closing: true });
  assert.equal(rev.round, 4);
  assert.equal(rev.closing, true);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
  await step(srv, { action: "dispatch_peers", sessionId: sid });
  const end = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [] });
  assert.equal(end.status, "unresolved");
  assert.equal(end.stopReason, "closing-round");
  assert.equal(end.openBlockers.length, 1);
});

test("CSD-FU1: init takes carry, the reviewer gets it, and the reply that ends the run returns the next one", async () => {
  /** @type {string[]} */ const seen = [];
  const reviewer = peer("codex", (p) => { seen.push(p); return p.includes("This is the closing round") ? "VERDICT: APPROVE" : "VERDICT: REQUEST_CHANGES\n- [ops] no rollback"; });
  const srv = buildServer({ providers: [reviewer], getConfig: () => config(2) });
  const first = await step(srv, { action: "init", prompt: "ship it" });
  assert.ok(!first.blindPrompt.includes("Raised in earlier runs"));
  await step(srv, { action: "record_blind", sessionId: first.sessionId, blindVerdict: "RC" });
  await step(srv, { action: "dispatch_peers", sessionId: first.sessionId });
  assert.ok(seen[0].includes("List every blocker you can find in this round."));
  await step(srv, { action: "submit_adjudication", sessionId: first.sessionId, verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "no rollback", action: "accept" }] });
  await step(srv, { action: "submit_revision", sessionId: first.sessionId, revisedPlan: "v2", diffSummary: "rollback", answers: [{ id: "R1-1", change: "added a rollback step" }] });
  await step(srv, { action: "record_blind", sessionId: first.sessionId, blindVerdict: "APPROVE" });
  await step(srv, { action: "dispatch_peers", sessionId: first.sessionId });
  const end = await step(srv, { action: "submit_adjudication", sessionId: first.sessionId, verdict: "APPROVE", decisions: [] });
  assert.equal(end.status, "converged");
  assert.equal(end.carry, "- [ops] no rollback -> accepted; answered: added a rollback step");

  const next = await step(srv, { action: "init", prompt: "ship v3", carry: end.carry });
  assert.ok(next.blindPrompt.includes(`## Raised in earlier runs\n${end.carry}`));
  await step(srv, { action: "record_blind", sessionId: next.sessionId, blindVerdict: "RC" });
  await step(srv, { action: "dispatch_peers", sessionId: next.sessionId });
  const prompt = seen[seen.length - 1];
  assert.ok(prompt.includes(`## Raised in earlier runs\n${end.carry}`) && prompt.includes("This run continues an earlier review of the same material."));
  assert.ok(!prompt.includes("List every blocker you can find in this round."));

  // A run with nothing to carry returns no carry.
  const calm = buildServer({ providers: [peer("codex", () => "VERDICT: APPROVE")], getConfig: () => config(2) });
  const sid = (await step(calm, { action: "init", prompt: "ship it" })).sessionId;
  await step(calm, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  await step(calm, { action: "dispatch_peers", sessionId: sid });
  const ok = await step(calm, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] });
  assert.equal(ok.converged, true);
  assert.equal("carry" in ok, false);
});

test("CSD-FU2: a run cut short before a fan-out still returns its carry", async () => {
  const dead = { ...peer("codex", () => ""), async ask() { return { provider: "codex", model: "m", isError: true, errorKind: "timeout", retryable: false, message: "timed out", ms: 1 }; } };
  const srv = buildServer({ providers: [dead], getConfig: () => config(4) });
  const carry = "- [scope] earlier -> dismissed: out of scope";
  const sid = (await step(srv, { action: "init", prompt: "ship it", carry })).sessionId;
  for (const plan of ["v2", "v3"]) {
    await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
    await step(srv, { action: "dispatch_peers", sessionId: sid });
    await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ source: "claude", category: "ops", description: "no rollback", action: "accept" }] });
    await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: plan, diffSummary: `fix in ${plan}` });
  }
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(out.stopReason, "all-providers-circuit-broken");
  // The answer to the last blocker reached no reviewer: the follow-up run is told so.
  assert.equal(out.carry, `${carry}\n- [ops] no rollback -> accepted; answered: fix in v2\n- [ops] no rollback -> open when the run ended; arbiter: accepted; answer not reviewed: fix in v3`);
});

test("FU7: a blocker raised again is carried as one line with its first wording, and no id is carried", () => {
  /** @param {string} again @param {any} [decision] */
  const carried = (again, decision = { action: "accept", reason: "see R1-1 and R9-9" }) => {
    const s2 = revisedRound(start({ maxRounds: 2 }), [review("codex", "REQUEST_CHANGES", [["correctness", "parse() reads past the buffer"], ["ops", "the queue is not drained"]])]);
    const last = reviewed(s2, [review("codex", "REQUEST_CHANGES", [["correctness", again]])]);
    const end = loop.submitAdjudication(last, { verdict: "REQUEST_CHANGES", decisions: [{ id: "R2-1", source: "codex", category: "correctness", description: "", ...decision }] });
    return /** @type {any} */ (loop.finalize(end)).carry.split("\n");
  };
  const open = "open when the run ended; arbiter: accepted; proposed, not reviewed: see \"parse() reads past the buffer\" and an earlier point";
  assert.deepEqual(carried("R1-1: still open, the check is after the read"), [
    "- [ops] the queue is not drained -> accepted; answered: fix of round 1",
    `- [correctness] parse() reads past the buffer; raised again: still open, the check is after the read -> ${open}`,
  ]);
  // A reply that gives only the id still says which blocker is open.
  assert.equal(carried("R1-1")[1], `- [correctness] parse() reads past the buffer; raised again -> ${open}`);
  assert.equal(carried("(R1-1)")[1], `- [correctness] parse() reads past the buffer; raised again -> ${open}`);
  assert.equal(carried("R1-1 - not settled")[1], `- [correctness] parse() reads past the buffer; raised again: not settled -> ${open}`);
  // A second id in the text is named by the start of its blocker, not carried.
  assert.equal(carried("R1-1 and R1-2: both still open")[1], `- [correctness] parse() reads past the buffer; raised again: "parse() reads past the buffer" and "the queue is not drained": both still open -> ${open}`);
  // An id that is not at the start does not link the blockers, and is still not carried.
  const loose = carried("the fix for R1-2 broke the header", { action: "dismiss", reason: "R1-2 is unrelated" });
  assert.deepEqual(loose, [
    "- [correctness] parse() reads past the buffer -> accepted; answered: fix of round 1",
    "- [ops] the queue is not drained -> accepted; answered: fix of round 1",
    "- [correctness] the fix for \"the queue is not drained\" broke the header -> open when the run ended; arbiter: dismissed: \"the queue is not drained\" is unrelated",
  ]);
  for (const line of loose.concat(carried("R1-1"))) assert.ok(!/R\d+-\d+/.test(line), line);

  // The start of a long blocker stands for it: 60 characters.
  const longFirst = `${"w".repeat(60)}tail of the description`;
  const s2 = revisedRound(start({ maxRounds: 2 }), [review("codex", "REQUEST_CHANGES", [["ops", longFirst]])]);
  const ended = loop.submitAdjudication(reviewed(s2, [review("codex", "REQUEST_CHANGES", [["scope", "too wide"]])]), { verdict: "REQUEST_CHANGES", decisions: [{ id: "R2-1", source: "codex", category: "scope", description: "", action: "dismiss", reason: "follows from R1-1" }] });
  assert.equal(/** @type {any} */ (loop.finalize(ended)).carry.split("\n")[1], `- [scope] too wide -> open when the run ended; arbiter: dismissed: follows from "${"w".repeat(60)}..."`);

  // A condition the arbiter did not keep is carried as a condition.
  const closing = reviewed(start({ maxRounds: 1 }), [review("codex", "APPROVE", [["ops", "CONDITION: add a rollback before step 2"]])]);
  const dropped = /** @type {any} */ (loop.finalize(loop.submitAdjudication(closing, { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "", action: "dismiss", reason: "not needed" }] })));
  assert.equal(dropped.carry, "- [ops] (condition) add a rollback before step 2 -> open when the run ended; arbiter: dismissed: not needed");
});

test("FU8: a reviewer's first answer is its round for new blockers, whatever the round number", () => {
  const err = { source: "codex", isError: true, errorKind: "auth", verdict: null, criticalIssues: [] };
  const adjudicate = (/** @type {any} */ s) => loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: [] }), "PLAN v2", "reworded");
  // Nobody answered in round 1: round 2 is still the round that collects.
  const none = adjudicate(reviewed(start({ maxRounds: 4 }), [err]));
  assert.deepEqual(none.answered, []);
  const p2 = loop.prepareRound(none).peerPrompt;
  assert.ok(p2.includes(DISCOVERY) && !p2.includes("Raise a new blocker only if"));
  // Whoever answers now has its first look, and needs no note: the shared prompt already collects.
  assert.deepEqual(loop.firstLookVoices(none, ["codex", "grok"]), { note: loop.firstLookVoices(none, []).note, voices: [], first: ["codex", "grok"] });

  // One voice answered, the other joins in round 2: the shared prompt has the late rule, and the newcomer gets the note.
  const mixed = adjudicate(reviewed(start({ maxRounds: 4 }), [err, review("grok", "REQUEST_CHANGES")]));
  assert.deepEqual(mixed.answered, ["grok"]);
  assert.ok(loop.prepareRound(mixed).peerPrompt.includes(LATE("the previous round")));
  const first = loop.firstLookVoices(mixed, ["codex", "grok", "gemini"]);
  assert.deepEqual(first.voices, ["codex", "gemini"]);
  assert.deepEqual(first.first, ["codex", "gemini"]);
  assert.ok(first.note.includes("first review in this run") && first.note.includes("list every blocker"));
  const both = adjudicate(reviewed(mixed, [review("codex", "REQUEST_CHANGES"), review("grok", "REQUEST_CHANGES")]));
  assert.deepEqual(both.answered, ["grok", "codex"]);
  assert.deepEqual(loop.firstLookVoices(both, ["codex", "grok"]).first, []);

  // No first look in round 1, in a follow-up run, or without a frame.
  for (const s of [start({ maxRounds: 4 }), { ...mixed, carry: "- [ops] old point -> accepted" }, { ...mixed, frame: undefined }]) {
    const f = loop.firstLookVoices(s, ["codex"]);
    assert.deepEqual([f.voices, f.first], [[], []]);
  }
  // A closing round is no exception: a voice that has not reviewed yet is not held to the rule for late blockers.
  const closing = loop.firstLookVoices({ ...mixed, closing: true }, ["codex", "grok"]);
  assert.deepEqual([closing.voices, closing.first], [["codex"], ["codex"]]);
});

test("FU9: carry keeps a description whole, names a reopening by its first wording, and has one line per blocker", () => {
  /** @param {[string, string][][]} rounds  the blockers of each round; the last round is the closing one */
  const run = (rounds) => {
    let s = start({ maxRounds: rounds.length });
    for (const issues of rounds.slice(0, -1)) s = revisedRound(s, [review("codex", "REQUEST_CHANGES", issues)]);
    const last = reviewed(s, [review("codex", "APPROVE", rounds[rounds.length - 1])]);
    const decisions = last.results[0].criticalIssues.map((/** @type {any} */ ci) => ({ id: ci.id, source: "codex", category: ci.category, description: ci.description, action: "condition", reason: "kept" }));
    return /** @type {any} */ (loop.finalize(loop.submitAdjudication(last, { verdict: "APPROVE", decisions }))).carry.split("\n");
  };
  // A description that starts with a hyphen or a colon is not a reopening: nothing is cut from it.
  assert.deepEqual(run([[["ops", "--force is passed to the cleanup"], ["ops", ": is not escaped in the key"]], [["ops", "CONDITION: -1 must disable retention cleanup before rollout"]]]), [
    "- [ops] --force is passed to the cleanup -> accepted; answered: fix of round 1",
    "- [ops] : is not escaped in the key -> accepted; answered: fix of round 1",
    "- [ops] -1 must disable retention cleanup before rollout -> kept as a condition of approval",
  ]);
  // After the id of a reopening, one separator goes and the wording stays.
  assert.equal(run([[["ops", "retention is off by one"]], [["ops", "CONDITION: R1-1: -1 must still disable the cleanup"]]])[0],
    "- [ops] retention is off by one; raised again: -1 must still disable the cleanup -> kept as a condition of approval");
  assert.equal(run([[["ops", "retention is off by one"]], [["ops", "CONDITION: R1-1 - -1 must still disable the cleanup"]]])[0],
    "- [ops] retention is off by one; raised again: -1 must still disable the cleanup -> kept as a condition of approval");
  // Without a separator after the id the description is kept whole, with the id named.
  assert.equal(run([[["ops", "retention is off by one"]], [["ops", "CONDITION: R1-1 -1 must still disable the cleanup"]]])[0],
    "- [ops] retention is off by one; raised again: \"retention is off by one\" -1 must still disable the cleanup -> kept as a condition of approval");

  // An id that names a reopening stands for the blocker in its first wording, also when the reopening gave the id alone.
  assert.deepEqual(run([[["security", "first point"], ["security", "Tokens visible in logs"]], [["ops", "something new"], ["security", "R1-2"]], [["ops", "CONDITION: Verify the fix for R2-2 in staging before deployment"]]]), [
    "- [security] first point -> accepted; answered: fix of round 1",
    "- [ops] something new -> accepted; answered: fix of round 2",
    "- [security] Tokens visible in logs; raised again -> accepted; answered: fix of round 2",
    "- [ops] Verify the fix for \"Tokens visible in logs\" in staging before deployment -> kept as a condition of approval",
  ]);

  // Raised again twice, by the first id or through the reopening: still one line, with the last category and outcome.
  const twice = "- [scope] No rollback for the queue; raised again: still open; raised again: test rollback before deployment -> kept as a condition of approval";
  assert.deepEqual(run([[["ops", "No rollback for the queue"]], [["ops", "R1-1: still open"]], [["scope", "CONDITION: R1-1: test rollback before deployment"]]]), [twice]);
  assert.deepEqual(run([[["ops", "No rollback for the queue"]], [["ops", "R1-1: still open"]], [["scope", "CONDITION: R2-1: test rollback before deployment"]]]), [twice]);

  // Raised twice in the last round with two rulings: a line for each, both with the earlier wording.
  const s2 = revisedRound(start({ maxRounds: 2 }), [review("codex", "REQUEST_CHANGES", [["ops", "No rollback for the queue"]])]);
  const last = reviewed(s2, [review("codex", "APPROVE", [["ops", "CONDITION: R1-1: rehearse recovery before staging"], ["ops", "CONDITION: R1-1: test replay before production"]])]);
  const end = loop.submitAdjudication(last, { verdict: "APPROVE", decisions: [
    { id: "R2-1", source: "codex", category: "ops", description: "", action: "dismiss", reason: "staging is disposable" },
    { id: "R2-2", source: "codex", category: "ops", description: "", action: "condition", reason: "kept" },
  ] });
  assert.deepEqual(/** @type {any} */ (loop.finalize(end)).carry.split("\n"), [
    "- [ops] (condition) No rollback for the queue; raised again: rehearse recovery before staging -> open when the run ended; arbiter: dismissed: staging is disposable",
    "- [ops] No rollback for the queue; raised again: test replay before production -> open when the run ended; arbiter: kept as a condition of approval",
  ]);

  // Parentheses that group several ids stay, in the carried line and in a carry that is given back with ids in it.
  const grouped = run([[["ops", "Snapshot restored"], ["ops", "Replica promoted"], ["ops", "Checksums verified"]], [["ops", "CONDITION: Require (R1-1 OR R1-2) AND R1-3 before cutover, see (R1-3)."]]]);
  assert.equal(grouped[3], "- [ops] Require (\"Snapshot restored\" OR \"Replica promoted\") AND \"Checksums verified\" before cutover, see \"Checksums verified\". -> kept as a condition of approval");
  assert.equal(start({ carry: "- [ops] Require (R1-1 OR R1-2) AND R1-3, see (R1-3) -> kept" }).carry, "- [ops] Require (an earlier point OR an earlier point) AND an earlier point, see an earlier point -> kept");
  // A description that starts with a group of ids raises none of them again: it is an entry of its own, carried whole.
  const lead = run([[["ops", "Snapshot restored"], ["ops", "Replica promoted"], ["ops", "Checksums verified"]], [["ops", "CONDITION: (R1-1 OR R1-2) AND R1-3 must hold before cutover."]]]);
  assert.deepEqual(lead.slice(0, 3).map((/** @type {string} */ l) => l.includes("raised again")), [false, false, false]);
  assert.equal(lead[3], "- [ops] (\"Snapshot restored\" OR \"Replica promoted\") AND \"Checksums verified\" must hold before cutover. -> kept as a condition of approval");
  // The same without parentheses does raise the first id again, as on master, and nothing of it is lost.
  assert.equal(run([[["ops", "Snapshot restored"], ["ops", "Replica promoted"]], [["ops", "CONDITION: R1-1 OR R1-2 must hold before cutover."]]])[1],
    "- [ops] Snapshot restored; raised again: \"Snapshot restored\" OR \"Replica promoted\" must hold before cutover. -> kept as a condition of approval");

  // A wording is cut at 600 characters before its ids are replaced, so the quoted blockers never cost it its end.
  const long = (/** @type {string} */ c) => `${c.repeat(70)} tail`;
  const refs = run([[["ops", long("a")], ["ops", long("b")], ["ops", long("c")], ["ops", long("d")]], [["ops", `CONDITION: Verify the fixes for R1-1, R1-2, R1-3 and R1-4 in staging ${"x".repeat(330)} before disabling the legacy queue in production.`]]]);
  assert.equal(refs[4], `- [ops] Verify the fixes for ${["a", "b", "c", "d"].map((c) => `"${c.repeat(60)}..."`).join(", ").replace(/, ("d+\.\.\.")$/, " and $1")} in staging ${"x".repeat(330)} before disabling the legacy queue in production. -> kept as a condition of approval`);
  assert.equal(run([[["ops", "z".repeat(700)]], [["ops", "CONDITION: fine"]]])[0], `- [ops] ${"z".repeat(600)}... -> accepted; answered: fix of round 1`);
});
