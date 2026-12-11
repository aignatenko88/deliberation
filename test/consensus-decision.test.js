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
