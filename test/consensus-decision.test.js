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
  // The end that is kept never starts with half of a character.
  const halved = start({ carry: `${"a".repeat(100)}\u{1F512}${"z".repeat(5969)}` }).carry;
  assert.equal(halved, `(older entries are not shown)\n${"z".repeat(5969)}`);
  assert.equal(start({ carry: `${"a".repeat(100)}\u{1F512}${"z".repeat(5968)}` }).carry, `(older entries are not shown)\n\u{1F512}${"z".repeat(5968)}`);
  // The text is taken as it is: ids stay, and nothing in it is rewritten.
  const withIds = "- R2-3 [ops] no rollback -> dismissed: covered by the fix for R1-1 (R2-3), see _R1-2_ and (R1-1 OR R1-2)";
  assert.equal(start({ carry: withIds }).carry, withIds);
});

test("FU5: a run that ends returns carry: the earlier entries, then its own blockers with their id and outcome", () => {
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
    "- R1-1 [ops] no rollback -> accepted; answered: fix of round 1",
    "- R2-1 [correctness] R1-1: the rollback misses the queue -> open when the run ended; arbiter: accepted; proposed, not reviewed: drain the queue first",
    "- R2-2 [scope] too wide -> open when the run ended; arbiter: deferred: step 2, before the first prod run",
    "- R2-3 [security] token in the log -> open when the run ended; arbiter: dismissed: the log line is redacted",
  ].join("\n"));
  assert.ok(out.finalReport.includes("**Raised in earlier runs**:\n- [ops] old point -> accepted; answered: fixed\n\n**Settled blockers** (1):"));

  // A converged run: every blocker is settled, a condition is named as one.
  const closing = reviewed(start({ maxRounds: 1 }), [review("codex", "APPROVE", [["ops", "CONDITION: add a rollback before step 2"]])]);
  const done = /** @type {any} */ (loop.finalize(loop.submitAdjudication(closing, { verdict: "APPROVE", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "", action: "condition" }] })));
  assert.equal(done.carry, "- R1-1 [ops] add a rollback before step 2 -> kept as a condition of approval");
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
  assert.ok(kept[kept.length - 1].startsWith("- R1-1 [ops] newest point -> "));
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
  assert.equal(end.carry, "- R1-1 [ops] no rollback -> accepted; answered: added a rollback step");

  const next = await step(srv, { action: "init", prompt: "ship v3", carry: end.carry });
  assert.ok(next.blindPrompt.includes(`## Raised in earlier runs\n${end.carry}`));
  await step(srv, { action: "record_blind", sessionId: next.sessionId, blindVerdict: "RC" });
  const again = await step(srv, { action: "dispatch_peers", sessionId: next.sessionId });
  // The follow-up run numbers its blockers after the ids it was given.
  assert.equal(again.opinions[0].criticalIssues[0].id, "R2-1");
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
  assert.equal(out.carry, `${carry}\n- R1-1 [ops] no rollback -> open when the run ended; arbiter: accepted; answer not reviewed: fix in v2\n- R2-1 [ops] no rollback -> open when the run ended; arbiter: accepted; answer not reviewed: fix in v3`);
});

test("FU7: carry has one line per blocker, with its id, its text as written and its own outcome", () => {
  /** @param {[string, string][][]} rounds  the blockers of each round; the last round is the closing one  @param {(ci:any) => any} [rule] */
  const run = (rounds, rule = () => ({ action: "condition", reason: "kept" })) => {
    let s = start({ maxRounds: rounds.length });
    for (const issues of rounds.slice(0, -1)) s = revisedRound(s, [review("codex", "REQUEST_CHANGES", issues)]);
    const last = reviewed(s, [review("codex", "APPROVE", rounds[rounds.length - 1])]);
    const decisions = last.results[0].criticalIssues.map((/** @type {any} */ ci) => ({ id: ci.id, source: "codex", category: ci.category, description: ci.description, ...rule(ci) }));
    return /** @type {any} */ (loop.finalize(loop.submitAdjudication(last, { verdict: decisions.every((/** @type {any} */ d) => d.action === "condition") ? "APPROVE" : "REQUEST_CHANGES", decisions }))).carry.split("\n");
  };
  // Nothing is cut from a description or rewritten in it: leading signs, ids in any wrapping, grouping.
  const texts = ["--force is passed to the cleanup", ": is not escaped in the key", "Tokens visible in logs"];
  const later = ["R1-3", "R1-1: still open", "(R1-1 OR R1-2) AND R1-3 must hold before cutover.", "see _R1-2_, PR1-2 and (R1-3)"];
  const closing = "-1 must disable retention cleanup before rollout, as R2-1 says";
  assert.deepEqual(run([texts.map((d) => ["ops", d]), later.map((d) => ["security", d]), [["ops", `CONDITION: ${closing}`]]]), [
    ...texts.map((d, i) => `- R1-${i + 1} [ops] ${d} -> accepted; answered: fix of round 1`),
    ...later.map((d, i) => `- R2-${i + 1} [security] ${d} -> accepted; answered: fix of round 2`),
    `- R3-1 [ops] ${closing} -> kept as a condition of approval`,
  ]);

  // Two conditions that raise the same blocker again, with two rulings: a line each, with its own outcome and mark.
  assert.deepEqual(run([[["ops", "No rollback for the queue"]], [["ops", "CONDITION: R1-1: rehearse recovery before staging"], ["ops", "CONDITION: R1-1: test replay before production"]]],
    (ci) => (ci.id === "R2-1" ? { action: "dismiss", reason: "staging is disposable" } : { action: "condition", reason: "kept" })), [
    "- R1-1 [ops] No rollback for the queue -> accepted; answered: fix of round 1",
    "- R2-1 [ops] (condition) R1-1: rehearse recovery before staging -> open when the run ended; arbiter: dismissed: staging is disposable",
    "- R2-2 [ops] R1-1: test replay before production -> open when the run ended; arbiter: kept as a condition of approval",
  ]);

  // A description is cut at 600 characters, a settled reason or answer at 300, the arbiter's position on an open one at 400.
  assert.equal(run([[["ops", "z".repeat(700)]], [["ops", "CONDITION: fine"]]])[0], `- R1-1 [ops] ${"z".repeat(600)}... -> accepted; answered: fix of round 1`);
  assert.equal(run([[["ops", "CONDITION: add a rollback"]]], () => ({ action: "dismiss", reason: "r".repeat(500) }))[0],
    `- R1-1 [ops] (condition) add a rollback -> open when the run ended; arbiter: dismissed: ${"r".repeat(400)}...`);
  // The limits count characters, not UTF-16 units: 600 characters are kept whole, and a cut never splits one.
  for (const lock of ["\u{1F512}", "\u{1F513}"]) {
    assert.equal(run([[["ops", `CONDITION: ${"z".repeat(599)}${lock}`]]])[0], `- R1-1 [ops] ${"z".repeat(599)}${lock} -> kept as a condition of approval`);
    assert.equal(run([[["ops", `CONDITION: ${"z".repeat(599)}${lock}${lock}`]]])[0], `- R1-1 [ops] ${"z".repeat(599)}${lock}... -> kept as a condition of approval`);
  }
  assert.equal(run([[["ops", "CONDITION: add a rollback"]]], () => ({ action: "dismiss", reason: `${"r".repeat(399)}\u{1F512}\u{1F513}` }))[0],
    `- R1-1 [ops] (condition) add a rollback -> open when the run ended; arbiter: dismissed: ${"r".repeat(399)}\u{1F512}...`);
  const dismissed = loop.submitAdjudication(reviewed(start({ maxRounds: 2 }), [review("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]), { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "", action: "dismiss", reason: "r".repeat(500) }] });
  const settled = loop.submitAdjudication(reviewed(loop.submitRevision(dismissed, "PLAN v2", "nothing"), [review("codex", "APPROVE")]), { verdict: "APPROVE", decisions: [] });
  assert.equal(settled.status, "converged");
  assert.equal(/** @type {any} */ (loop.finalize(settled)).carry, `- R1-1 [ops] no rollback -> dismissed: ${"r".repeat(300)}...`);
});

test("FU10: an answer no reviewer saw is carried as open, back to the last round with a verdict", () => {
  const failed = { source: "codex", isError: true, errorKind: "timeout", verdict: null, criticalIssues: [] };
  const accept = (/** @type {string} */ id) => ({ id, source: "codex", category: "ops", description: "", action: "accept" });
  /** @param {number} maxRounds @param {any[]} later  the reviewer's reply in each round after the first */
  const run = (maxRounds, later) => {
    let s = loop.submitAdjudication(reviewed(start({ maxRounds }), [review("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]), { verdict: "REQUEST_CHANGES", decisions: [accept("R1-1")] });
    s = loop.submitRevision(s, "PLAN v2", "x", { answers: [{ id: "R1-1", change: "added rollback" }] });
    for (const [i, reply] of later.entries()) {
      const adj = loop.submitAdjudication(reviewed(s, [reply]), { verdict: reply.verdict || "REQUEST_CHANGES", decisions: i < later.length - 1 ? [{ source: "claude", category: "scope", description: "my own point", action: "accept" }] : [] });
      if (adj.status !== "await_revision") return /** @type {any} */ (loop.finalize({ ...adj, status: adj.status === "converged" ? "converged" : "unresolved" }));
      s = loop.submitRevision(adj, `PLAN v${i + 3}`, `own fix ${i + 2}`);
    }
    throw new Error("the run did not end");
  };
  // The reviewer approved the answer: settled.
  assert.equal(run(2, [review("codex", "APPROVE")]).carry, "- R1-1 [ops] no rollback -> accepted; answered: added rollback");
  // The reviewer timed out in the closing round: no one saw the answer.
  const cutOff = run(2, [failed]);
  assert.equal(cutOff.carry, "- R1-1 [ops] no rollback -> open when the run ended; arbiter: accepted; answer not reviewed: added rollback");
  // The final report keeps master's rule: it goes by the last round that had opinions.
  assert.ok(cutOff.finalReport.includes("**Settled blockers** (1):") && !cutOff.finalReport.includes("**Open blockers**"));
  // Two rounds without a verdict: everything from the last verdict on is open, the arbiter's own point too.
  assert.deepEqual(run(3, [failed, failed]).carry.split("\n"), [
    "- R1-1 [ops] no rollback -> open when the run ended; arbiter: accepted; answer not reviewed: added rollback",
    "- R2-1 [scope] my own point -> open when the run ended; arbiter: accepted; answer not reviewed: own fix 2",
  ]);
  // A verdict after a failed round settles what came before it.
  assert.deepEqual(run(4, [failed, review("codex", "REQUEST_CHANGES", [["ops", "still no drain"]]), failed]).carry.split("\n"), [
    "- R1-1 [ops] no rollback -> accepted; answered: added rollback",
    "- R2-1 [scope] my own point -> accepted; answered: own fix 2",
    "- R3-1 [ops] still no drain -> open when the run ended; arbiter: no decision recorded",
    "- R3-2 [scope] my own point -> open when the run ended; arbiter: accepted; answer not reviewed: own fix 3",
  ]);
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

test("FU9: a follow-up run numbers its blockers after every id in the text it was given", () => {
  /** @param {string} carry @returns {any} */
  const followUp = (carry) => start({ maxRounds: 4, carry });
  const first = (/** @type {any} */ s) => reviewed(s, [review("codex", "REQUEST_CHANGES", [["ops", "new point"], ["ops", "R1-1: still not fixed"]])]);

  // No id in the text: the run numbers from round 1, and the state says nothing more.
  const plain = followUp("- [ops] old point -> accepted");
  assert.equal("idBase" in plain, false);
  assert.deepEqual(first(plain).ledger.map((/** @type {any} */ e) => e.id), ["R1-1", "R1-2"]);

  // The carry of a run that ended in round 2: round 1 of the follow-up run gives out R3-x, the arbiter's own point too.
  const given = "- R1-1 [ops] no rollback -> accepted; answered: fixed\n- R2-1 [ops] R1-1: still open -> open when the run ended; arbiter: accepted";
  const s1 = first(followUp(given));
  assert.equal(s1.idBase, "2");
  assert.deepEqual(s1.ledger.map((/** @type {any} */ e) => [e.id, e.round, e.reopens || null]), [["R3-1", 1, null], ["R3-2", 1, null]]);
  const adj = loop.submitAdjudication(s1, { verdict: "REQUEST_CHANGES", decisions: [
    { id: "R3-1", source: "codex", category: "ops", description: "", action: "accept" },
    { id: "R3-2", source: "codex", category: "ops", description: "", action: "accept" },
    { source: "claude", category: "scope", description: "my own point", action: "accept" },
  ] });
  assert.deepEqual(adj.ledger.map((/** @type {any} */ e) => e.id), ["R3-1", "R3-2", "R3-3"]);
  // Round 2 gives out R4-x, and a line that starts with an id of this run raises that blocker again.
  const s2 = reviewed(loop.submitRevision(adj, "PLAN v2", "fixed"), [review("codex", "REQUEST_CHANGES", [["ops", "R3-1: not fixed"], ["ops", "R2-1: this one too"]])]);
  assert.deepEqual(s2.ledger.slice(3).map((/** @type {any} */ e) => [e.id, e.round, e.reopens || null]), [["R4-1", 2, "R3-1"], ["R4-2", 2, null]]);
  // What it returns starts with what it was given, and its own lines keep their text.
  const out = /** @type {any} */ (loop.finalize({ ...loop.submitAdjudication(s2, { verdict: "REQUEST_CHANGES", decisions: [] }), status: "unresolved" })).carry.split("\n");
  assert.deepEqual(out.slice(0, 2), given.split("\n"));
  assert.equal(out[3], "- R3-2 [ops] R1-1: still not fixed -> accepted; answered: fixed");
  assert.equal(out[6], "- R4-2 [ops] R2-1: this one too -> open when the run ended; arbiter: no decision recorded");

  // However an id is written in the text, no id of the follow-up run occurs in it.
  for (const [text, base] of /** @type {[string, string][]} */ ([
    ["see _R7-2_ and *R3-1*", "7"],
    ["PR9-1 was merged; (R3-1 OR R8-2) must hold", "9"],
    ["`R12-4`, [R5-1], \"R11-10\", R6-1.", "12"],
    ["R4-x, R10- and R-3 are no ids; R2-1x is", "2"],
    ["R007-1 and R8-0", "8"],
    [`R${"9".repeat(30)}-1`, "9".repeat(30)],
  ])) {
    const s = first(followUp(`- [ops] ${text} -> accepted`));
    assert.equal(s.idBase, base, text);
    for (const e of s.ledger) assert.ok(!s.carry.includes(e.id), `${e.id} in ${text}`);
  }
  assert.equal(first(followUp(`R${"9".repeat(30)}-1`)).ledger[0].id, `R1${"0".repeat(30)}-1`);
  // A text over the limit is read as it is kept: the lines that went do not count.
  const many = Array.from({ length: 90 }, (_, n) => `- R${90 - n}-1 [ops] point ${"x".repeat(80)} -> accepted`);
  const clipped = followUp(many.join("\n"));
  const kept = clipped.carry.split("\n").length - 1;
  assert.ok(clipped.carry.startsWith("(older entries are not shown)") && kept < 90);
  assert.equal(clipped.idBase, String(kept));

  // Within a run a line that starts with an id of the run raises that blocker again, in brackets too, so the stall check sees it.
  let s = start({ maxRounds: 5 });
  for (const d of ["no rollback", "no drain"]) s = revisedRound(s, [review("codex", "REQUEST_CHANGES", [["ops", d]])]);
  const third = loop.submitAdjudication(reviewed(s, [review("codex", "REQUEST_CHANGES", [["ops", "(R1-1 OR R2-1) must hold before cutover."]])]), { verdict: "REQUEST_CHANGES", decisions: [{ id: "R3-1", source: "codex", category: "ops", description: "", action: "accept" }] });
  assert.equal(third.ledger[2].reopens, "R1-1");
  assert.equal(loop.progress(third).stalled, false);
});

/** @param {any} r @param {boolean} saw @returns {any} */
const seen = (r, saw) => ({ ...r, sawMaterial: saw });

test("EV1: the confidence label follows who approved with the material, not the round", () => {
  const settle = (/** @type {any} */ s, /** @type {any[]} */ results) => loop.finalize(loop.submitAdjudication(reviewed(s, results), { verdict: "APPROVE", decisions: [] }));
  const first = settle(start(), [seen(review("codex", "APPROVE"), true)]);
  assert.equal(first.confidence, "medium");
  assert.ok(first.finalReport.includes("CONVERGED in 1 round(s) (confidence: medium)"));
  // Three rounds of accepted blockers, then the same single approval: still medium.
  let s = start({ maxRounds: 5 });
  for (let i = 0; i < 3; i++) s = revisedRound(s, [seen(review("codex", "REQUEST_CHANGES", [["ops", `gap ${i}`]]), true)]);
  const late = settle(s, [seen(review("codex", "APPROVE"), true)]);
  assert.equal(late.evidence.rounds, 4);
  assert.equal(late.confidence, "medium");
  assert.equal(settle(start(), [seen(review("codex", "APPROVE"), true), seen(review("gemini", "APPROVE"), true)]).confidence, "high");
  assert.equal(settle(start(), [seen(review("codex", "APPROVE"), true), seen(review("gemini", "APPROVE"), false)]).confidence, "medium");
  assert.equal(settle(start(), [seen(review("codex", "APPROVE"), false)]).confidence, "low");
  assert.equal(settle(start(), [review("codex", "APPROVE")]).confidence, "medium");
});

test("EV2: conditions and material the reviewer still asked for give low, whoever approved", () => {
  const two = (/** @type {[string, string][]} */ issues, /** @type {any} */ extra = {}) => [seen({ ...review("codex", "APPROVE", issues), ...extra }, true), seen(review("gemini", "APPROVE"), true)];
  const cond = loop.submitAdjudication(reviewed(start({ maxRounds: 1 }), two([["ops", "CONDITION: add a rollback before step 2"]])), { verdict: "APPROVE", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "", action: "condition" }] });
  assert.equal(cond.status, "converged");
  const c = loop.finalize(cond);
  assert.deepEqual([c.confidence, c.evidence.conditions, c.evidence.withMaterial], ["low", 1, 2]);
  assert.deepEqual(c.evidence.blockers, { raised: 1, accepted: 0, dismissed: 0, deferred: 0, asCondition: 1, undecided: 0 });
  assert.ok(c.finalReport.includes("- Reviewer blockers: 1 raised (0 accepted, 0 dismissed, 0 deferred, 1 kept as a condition); per round: 1\n- Conditions of approval: 1; "), c.finalReport);
  // Two conditions, one kept and one dismissed: no approval, so no condition of approval, and both are counted as blockers.
  const half = loop.finalize(loop.submitAdjudication(reviewed(start({ maxRounds: 1 }), two([["ops", "CONDITION: add a rollback before step 2"], ["ops", "CONDITION: page the owner before step 3"]])), { verdict: "APPROVE", decisions: [
    { id: "R1-1", source: "codex", category: "ops", description: "", action: "condition" },
    { id: "R1-2", source: "codex", category: "ops", description: "", action: "dismiss", reason: "not needed" }] }));
  assert.deepEqual([half.confidence, half.evidence.conditions], ["none", 0]);
  assert.deepEqual(half.evidence.blockers, { raised: 2, accepted: 0, dismissed: 1, deferred: 0, asCondition: 1, undecided: 0 });
  assert.ok(half.finalReport.includes("- Conditions of approval: 0; "), half.finalReport);
  // A reply that asks for material and gives no verdict still counts as material not given.
  const silent = loop.finalize(loop.submitAdjudication(reviewed(start(), [seen(review("codex", "APPROVE"), true), seen(review("gemini", "APPROVE"), true), seen({ ...review("grok", "APPROVE"), verdict: null, needs: ["db/migrate.sql"] }, true)]), { verdict: "APPROVE", decisions: [] }));
  assert.deepEqual([silent.confidence, silent.evidence.approvals, silent.evidence.unmetNeeds, silent.unmetNeeds.length], ["low", 2, 1, 1]);
  const need = loop.finalize(loop.submitAdjudication(reviewed(start(), two([], { needs: ["the migration script"] })), { verdict: "APPROVE", decisions: [] }));
  assert.deepEqual([need.confidence, need.evidence.unmetNeeds, need.evidence.withMaterial], ["low", 1, 2]);
  // A need of an earlier round that was answered does not count.
  let s = revisedRound(start(), [seen({ ...review("codex", "REQUEST_CHANGES", [["ops", "gap"]]), needs: ["the diff"] }, true)]);
  const met = loop.finalize(loop.submitAdjudication(reviewed(s, [seen(review("codex", "APPROVE"), true)]), { verdict: "APPROVE", decisions: [] }));
  assert.deepEqual([met.confidence, met.evidence.unmetNeeds], ["medium", 0]);
});

test("EV3: the evidence counts the reviewer's blockers by outcome and sets the blind verdict against them", () => {
  let s = start({ maxRounds: 5 });
  // Round 1: blind APPROVE, the reviewer raises three; one accepted, one dismissed, one deferred.
  s = loop.addOpinions(loop.recordBlindVerdict(s, "**Verdict**: APPROVE\n**Critical issues**: none"), [seen(review("codex", "REQUEST_CHANGES", [["ops", "a"], ["scope", "b"], ["security", "c"]]), true)]);
  s = loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: [
    { id: "R1-1", source: "codex", category: "ops", description: "a", action: "accept" },
    { id: "R1-2", source: "codex", category: "scope", description: "b", action: "dismiss", reason: "handled" },
    { id: "R1-3", source: "codex", category: "security", description: "c", action: "defer", reason: "before go-live" },
    { source: "arbiter", category: "ops", description: "my own point", action: "accept" },
  ] });
  s = loop.submitRevision(s, "PLAN v2", "fix");
  // Round 2: blind REQUEST CHANGES, the reviewer raises one, accepted.
  s = loop.addOpinions(loop.recordBlindVerdict(s, "**Verdict**: REQUEST CHANGES\n- [ops] still thin"), [seen(review("codex", "REQUEST_CHANGES", [["ops", "d"]]), true)]);
  s = loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: [{ id: "R2-1", source: "codex", category: "ops", description: "d", action: "accept" }] });
  s = loop.submitRevision(s, "PLAN v3", "fix");
  // Round 3: blind text without a verdict line, the reviewer approves.
  s = loop.addOpinions(loop.recordBlindVerdict(s, "looks fine now"), [seen(review("codex", "APPROVE"), true)]);
  s = loop.submitAdjudication(s, { verdict: "APPROVE", decisions: [] });
  const out = loop.finalize(s);
  assert.deepEqual(out.evidence, {
    rounds: 3, approvals: 1, withMaterial: 1, materialUnknown: 0, conditions: 0, unmetNeeds: 0,
    blockers: { raised: 4, accepted: 2, dismissed: 1, deferred: 1, asCondition: 0, undecided: 0 },
    blockersPerRound: [3, 1, 0],
    blind: [{ round: 1, verdict: "APPROVE", accepted: 1 }, { round: 2, verdict: "REQUEST_CHANGES", accepted: 1 }, { round: 3, verdict: null, accepted: 0 }],
  });
  assert.ok(out.finalReport.includes([
    "**Evidence** (what the confidence label rests on):",
    "- Approvals in the last round: 1; 1 had the material under review",
    "- Reviewer blockers: 4 raised (2 accepted, 1 dismissed, 1 deferred); per round: 3, 1, 0",
    "- Conditions of approval: 0; material asked for and not given: 0",
    "- Arbiter's blind verdict: APPROVE in 1 of the 2 round(s) in which it then accepted a reviewer blocker",
  ].join("\n") + "\n\n**Decision**"), out.finalReport);
});

test("EV4: an unresolved run has confidence none and still reports its evidence; no blind line without an accepted blocker", () => {
  const open = loop.submitAdjudication(reviewed(start({ maxRounds: 1 }), [seen(review("codex", "REQUEST_CHANGES", [["ops", "gap"]]), true)]), { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "gap", action: "dismiss", reason: "not in scope" }] });
  assert.equal(open.status, "unresolved");
  const out = loop.finalize(open);
  assert.equal(out.confidence, "none");
  assert.deepEqual([out.evidence.approvals, out.evidence.blockers.raised, out.evidence.blockers.dismissed], [0, 1, 1]);
  assert.ok(out.finalReport.includes("- Approvals in the last round: 0\n- Reviewer blockers: 1 raised (0 accepted, 1 dismissed, 0 deferred); per round: 1\n"));
  assert.ok(!out.finalReport.includes("Arbiter's blind verdict"));
  // A blocker the arbiter left without a decision is counted as such, so the outcomes add up.
  const left = loop.finalize(loop.submitAdjudication(reviewed(start({ maxRounds: 1 }), [seen(review("codex", "REQUEST_CHANGES", [["ops", "gap"], ["scope", "wide"]]), true)]), { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "gap", action: "accept" }] }));
  assert.deepEqual(left.evidence.blockers, { raised: 2, accepted: 1, dismissed: 0, deferred: 0, asCondition: 0, undecided: 1 });
  assert.ok(left.finalReport.includes("- Reviewer blockers: 2 raised (1 accepted, 0 dismissed, 0 deferred, 1 undecided); per round: 2\n"), left.finalReport);
  // A loop stopped after a revision has no replies of its own: its approvals are those of the last round that ran.
  let cut = loop.submitAdjudication(reviewed(start({ maxRounds: 5 }), [seen(review("codex", "APPROVE"), true)]), { verdict: "REQUEST_CHANGES", decisions: [{ source: "arbiter", category: "ops", description: "my own point", action: "accept" }] });
  cut = loop.submitRevision(cut, "PLAN v2", "fix");
  assert.deepEqual(cut.results, []);
  const stopped = loop.finalize({ ...cut, status: "unresolved", round: 1 });
  assert.deepEqual([stopped.confidence, stopped.evidence.approvals, stopped.evidence.withMaterial], ["none", 1, 1]);
  // An approval that still lists a blocker is not an approval.
  const mixed = loop.finalize(loop.submitAdjudication(reviewed(start({ maxRounds: 1 }), [seen(review("codex", "APPROVE", [["ops", "gap"]]), true)]), { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "gap", action: "accept" }] }));
  assert.equal(mixed.evidence.approvals, 0);
  // Nor is a reply that errored, whatever verdict its record carries.
  const failed = loop.finalize(loop.submitAdjudication(reviewed(start({ maxRounds: 1 }), [seen(review("codex", "APPROVE"), true), seen({ ...review("gemini", "APPROVE"), isError: true }, true)]), { verdict: "APPROVE", decisions: [] }));
  assert.deepEqual([failed.confidence, failed.evidence.approvals, failed.evidence.withMaterial], ["medium", 1, 1]);
  // A blind text the engine cannot read is said so.
  const unread = loop.finalize(loop.submitAdjudication(reviewed(start({ maxRounds: 1 }), [seen(review("codex", "REQUEST_CHANGES", [["ops", "gap"]]), true)]), { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", source: "codex", category: "ops", description: "gap", action: "accept" }] }));
  assert.ok(unread.finalReport.includes("- Arbiter's blind verdict: APPROVE in 0 of the 1 round(s) in which it then accepted a reviewer blocker (1 not readable)"));
});

test("EV5: blindVerdictOf reads the one verdict on the first Verdict line, and nothing else", () => {
  const v = loop.blindVerdictOf;
  assert.equal(v("**Verdict**: APPROVE\n**Critical issues**: none"), "APPROVE");
  assert.equal(v("Some preface.\n- Verdict: request changes\n- [ops] gap"), "REQUEST_CHANGES");
  assert.equal(v("> **Verdict**: REQUEST_CHANGES"), "REQUEST_CHANGES");
  assert.equal(v("## verdict - REJECT"), "REJECT");
  assert.equal(v("__Verdict__: APPROVE"), "APPROVE");
  assert.equal(v("_Verdict_: REJECT"), "REJECT");
  assert.equal(v("Verdicts so far: APPROVE"), null);
  // Emphasis marks around the verdict word do not hide it, and "APPROVED" is not the word.
  assert.equal(v("Verdict: __APPROVE__"), "APPROVE");
  assert.equal(v("**Verdict**: _REQUEST_CHANGES_"), "REQUEST_CHANGES");
  assert.equal(v("Verdict: _REJECT_ or APPROVE"), null);
  assert.equal(v("Verdict: APPROVED"), null);
  assert.equal(v("Verdict: PREAPPROVE"), null);
  // A letter or digit of any script next to the word means it is not the verdict word.
  assert.equal(v("Verdict: APPROVE\u524d\u306b\u4fee\u6b63\u304c\u5fc5\u8981"), null);
  assert.equal(v("Verdict: \u00e9APPROVE"), null);
  assert.equal(v("Verdict: APPROVE\uff12"), null);
  assert.equal(v("Verdict: 2APPROVE"), null);
  assert.equal(v("Verdict\u00e9: APPROVE"), null);
  assert.equal(v("Verdict: \u300cAPPROVE\u300d"), "APPROVE");
  // The first Verdict line decides, whatever a later line says.
  assert.equal(v("**Verdict**: REJECT\nVerdict: APPROVE"), "REJECT");
  // The template line names all three, so it names none.
  assert.equal(v("**Verdict**: APPROVE | REQUEST CHANGES | REJECT"), null);
  assert.equal(v("**Verdict**: undecided\nI would APPROVE this later"), null);
  assert.equal(v("I would APPROVE this. My verdict is APPROVE."), null);
  assert.equal(v("My verdict is APPROVE"), null);
  assert.equal(v("APPROVED by me\nVerdict: APPROVED"), null);
  for (const empty of ["", "looks good", null, undefined]) assert.equal(v(empty), null);
});


/** A structured reply: the stop rule filters only these. @param {string} source @param {string} verdict @param {[string,string][]} [issues] @param {string[]} [notes] */
const sreview = (source, verdict, issues = [], notes = []) => ({ ...review(source, verdict, issues, notes), structured: true });

test("SR1: from strictFrom on, a blocker outside correctness and security is a note, and a request for changes with only those approves", () => {
  let s = start({ strictFrom: 3, maxRounds: 5 });
  assert.doesNotMatch(loop.prepareRound(s).structuredPrompt, /only a correctness or security blocker blocks/);
  s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  const r2 = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [["scope", "too wide"]])]);
  assert.equal(r2.results[0].criticalIssues.length, 1, "round 2 is before the rule");
  s = loop.submitRevision(loop.submitAdjudication(r2, { verdict: "REQUEST_CHANGES", decisions: [{ id: r2.results[0].criticalIssues[0].id, source: "codex", category: "scope", description: "too wide", action: "accept" }] }), "PLAN v3", "narrower");
  const p3 = loop.prepareRound(s);
  assert.doesNotMatch(p3.peerPrompt, /only a correctness or security blocker blocks/, "a free-text reply is not filtered, so its prompt does not state the rule");
  assert.match(p3.structuredPrompt, /From round 3 on, in your second and later verdicts of this run, only a correctness or security blocker blocks/);
  assert.doesNotMatch(p3.blindPrompt, /only a correctness or security blocker blocks/);
  const r3 = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "log level"], ["performance", "slow loop"]]), sreview("gemini", "REQUEST_CHANGES", [["correctness", "off by one"], ["ambiguity", "unclear name"]])]);
  assert.deepEqual([r3.results[0].verdict, r3.results[0].demotedFrom, r3.results[0].criticalIssues.length], ["APPROVE", "REQUEST_CHANGES", 0]);
  // gemini gives its first verdict here, so it still blocks on any category.
  assert.deepEqual([r3.results[1].verdict, r3.results[1].demotedFrom, r3.results[1].criticalIssues.map((/** @type {any} */ c) => c.category)], ["REQUEST_CHANGES", undefined, ["correctness", "ambiguity"]]);
  assert.equal(r3.ledger.filter((/** @type {any} */ e) => e.round === 3).length, 2);
  assert.ok(r3.notes.some((/** @type {any} */ n) => n.round === 3 && n.source === "codex" && /^\[ops\] log level/.test(n.text)));
  const sec = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [["security", "token logged"], ["scope", "too wide"]])]);
  assert.deepEqual([sec.results[0].verdict, sec.results[0].criticalIssues.map((/** @type {any} */ c) => c.category)], ["REQUEST_CHANGES", ["security"]]);
  assert.equal(r3.demoted.length, 2);
});

test("SR2: an approval with only other-category blockers converges, and the evidence and report say how many were moved", () => {
  let s = start({ strictFrom: 2, maxRounds: 5 });
  s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  const r2 = reviewed(s, [sreview("codex", "APPROVE", [["ops", "rename the flag"]])]);
  assert.equal(loop.effectiveVerdict(r2.results[0]), "APPROVE");
  const done = loop.submitAdjudication(r2, { verdict: "APPROVE", decisions: [] });
  assert.equal(done.status, "converged");
  const out = /** @type {any} */ (loop.finalize(done));
  assert.deepEqual(out.evidence.strict, { fromRound: 2, demoted: 1 });
  assert.match(out.finalReport, /Stop rule \(from round 2 only correctness and security block\): 1 blocker\(s\) in other categories recorded as notes/);
});

test("SR3: a closing condition and an earlier blocker raised again keep blocking whatever their category; a REJECT stays a REJECT", () => {
  let s = start({ strictFrom: 2, maxRounds: 2 });
  s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "no rollback"]]), sreview("gemini", "REQUEST_CHANGES", [["correctness", "x"]])]);
  assert.equal(s.closing, true);
  const r2 = reviewed(s, [sreview("codex", "APPROVE", [["ops", "CONDITION: add the rollback before prod"], ["ops", "R1-1: still open because the script is missing"]]), sreview("gemini", "REJECT", [["scope", "wrong project"]])]);
  assert.deepEqual(r2.results[0].criticalIssues.map((/** @type {any} */ c) => [c.category, !!c.condition]), [["ops", true], ["ops", false]]);
  assert.equal(r2.results[0].verdict, "APPROVE");
  assert.deepEqual([r2.results[1].verdict, r2.results[1].criticalIssues.length], ["REJECT", 0]);
});

test("SR4: without strictFrom, or below 2, nothing is moved and the evidence has no stop-rule entry", () => {
  for (const over of [{}, { strictFrom: 0 }, { strictFrom: 1 }]) {
    let s = start({ ...over, maxRounds: 5 });
    s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "a"]])]);
    s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "b"]])]);
    assert.doesNotMatch(loop.prepareRound(s).structuredPrompt, /only a correctness or security blocker blocks/);
    const r3 = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "c"]])]);
    assert.equal(r3.results[0].criticalIssues.length, 1, JSON.stringify(over));
    assert.equal(/** @type {any} */ (loop.finalize({ ...r3, status: "unresolved" })).evidence.strict, undefined);
  }
});

test("SR5: a voice giving its first verdict after the rule starts still blocks on any category, and a moved blocker shows in the voice's notes", () => {
  let s = start({ strictFrom: 2, maxRounds: 5 });
  s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  const r2 = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "log level"]], ["keep the flag"]), sreview("gemini", "REQUEST_CHANGES", [["scope", "too wide"]])]);
  assert.deepEqual(r2.results[0].notes, ["keep the flag", "[ops] log level (a blocker in another category; from round 2 only correctness and security block)"]);
  assert.equal(r2.results[0].verdict, "APPROVE");
  assert.deepEqual([r2.results[1].verdict, r2.results[1].criticalIssues.map((/** @type {any} */ c) => c.category)], ["REQUEST_CHANGES", ["scope"]]);
});

test("SR6: dispatch_peers shows the voice's original verdict word when the stop rule turned it into an approval", async () => {
  const json = (/** @type {string} */ text) => JSON.stringify({ verdict: "REQUEST_CHANGES", blockers: [{ category: "ops", text, condition: false }], notes: [], needs: [] });
  const replies = [json("no rollback in deploy.sh"), json("the log level in deploy.sh")];
  let n = 0;
  const cfg = config(5);
  const dir = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "sr6-"));
  const srv = buildServer({ providers: [{ ...peer("codex", () => replies[n++]), structuredReplies: true }], getConfig: () => ({ ...cfg, sessions: { persist: true }, consensus: { ...cfg.consensus, strictFromRound: 2 } }), sessionsDir: dir });
  const init = await step(srv, { action: "init", prompt: "PLAN", decision: "d", bar: "b" });
  const sid = init.sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "VERDICT: APPROVE" });
  const d1 = await step(srv, { action: "dispatch_peers", sessionId: sid });
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id: d1.opinions[0].criticalIssues[0].id, source: "codex", category: "ops", description: "x", action: "accept" }] });
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "PLAN v2", diffSummary: "rollback" });
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "VERDICT: APPROVE" });
  const d2 = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.deepEqual([d2.opinions[0].verdict, d2.opinions[0].demotedFrom, d2.opinions[0].criticalIssues.length], ["APPROVE", "REQUEST_CHANGES", 0], JSON.stringify(d2.opinions[0]));
  assert.match(d2.opinions[0].notes.join("\n"), /\[ops\] the log level/);
  const done = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] });
  assert.equal(done.converged, true, JSON.stringify(done).slice(0, 400));
  assert.deepEqual(done.evidence.strict, { fromRound: 2, demoted: 1 });
  const rec = /** @type {any} */ (require("../core/sessions.js").readSession(done.sessionId, { dir }));
  assert.deepEqual(rec.opinions.map((/** @type {any} */ o) => [o.verdict, o.demotedFrom]).at(-1), ["APPROVE", "REQUEST_CHANGES"], JSON.stringify(rec.opinions));
});

test("SR7: a returning reviewer's correctness blocker keeps blocking, and so does a blocker that names any blocker id, however it is written", () => {
  let s = start({ strictFrom: 2, maxRounds: 5, carry: "- R7-3 [ops] rollback script missing -> open when the run ended" });
  s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  const r2 = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [["correctness", "off by one"], ["ops", "log level"], ["ops", "`R8-1`: still open, rollback missing"], ["ops", "**R7-3** still open"], ["scope", "see (R8-1) above"]])]);
  assert.deepEqual(r2.results[0].criticalIssues.map((/** @type {any} */ c) => c.description), ["off by one", "`R8-1`: still open, rollback missing", "**R7-3** still open", "see (R8-1) above"]);
  assert.equal(r2.results[0].verdict, "REQUEST_CHANGES");
  assert.equal(r2.demoted.length, 1);
});

test("SR8: only a structured reply is filtered; free text keeps every blocker, since the parser drops what stood before a tag", () => {
  let s = start({ strictFrom: 2, maxRounds: 5 });
  s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  const prose = reviewed(s, [review("codex", "APPROVE", [["ambiguity", "only if [security] the authorization check is restored"], ["ops", "rollback still missing"]])]);
  assert.deepEqual([prose.results[0].criticalIssues.length, loop.effectiveVerdict(prose.results[0]), prose.demoted.length], [2, "REQUEST_CHANGES", 0]);
  const structured = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [["ambiguity", "unclear name"], ["ops", "log level"]])]);
  assert.deepEqual([structured.results[0].criticalIssues.length, structured.results[0].verdict], [0, "APPROVE"]);
});

test("SR9: the stop-rule sentence goes out only once a reviewer has given a verdict in the run", () => {
  let s = start({ strictFrom: 2, maxRounds: 5 });
  s = revisedRound(s, [{ source: "codex", isError: true, verdict: null, criticalIssues: [] }]);
  assert.equal(s.round, 2);
  assert.doesNotMatch(loop.prepareRound(s).structuredPrompt, /only a correctness or security blocker blocks/);
  let t = start({ strictFrom: 2, maxRounds: 5 });
  t = revisedRound(t, [sreview("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  const p = loop.prepareRound(t).structuredPrompt;
  assert.match(p, /only a correctness or security blocker blocks/);
  assert.match(p, /Every blocker still blocks in your first verdict of this run, as does a CONDITION in the closing round and a blocker that names an earlier blocker id/);
});

test("SR10: through the server, a free-text reply after the rule starts keeps an id-led blocker and a closing condition written before the tag as blockers", async () => {
  const replies = ["VERDICT: REQUEST_CHANGES\n- [ops] no rollback in deploy.sh", "VERDICT: REQUEST_CHANGES\n- R1-1 [ops] rollback still missing", "VERDICT: APPROVE\n- CONDITION: [ops] verify rollback before deploy"];
  let n = 0;
  const cfg = config(3);
  const srv = buildServer({ providers: [peer("codex", () => replies[n++])], getConfig: () => ({ ...cfg, consensus: { ...cfg.consensus, strictFromRound: 2 } }) });
  const init = await step(srv, { action: "init", prompt: "PLAN", decision: "d", bar: "b" });
  const sid = init.sessionId;
  const round = async () => {
    await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "VERDICT: APPROVE" });
    return step(srv, { action: "dispatch_peers", sessionId: sid });
  };
  const accept = (/** @type {any} */ d) => d.opinions[0].criticalIssues.map((/** @type {any} */ c) => ({ id: c.id, source: "codex", category: c.category, description: "x", action: "accept" }));
  const d1 = await round();
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: accept(d1) });
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "PLAN v2", diffSummary: "rollback" });
  const d2 = await round();
  assert.deepEqual([d2.opinions[0].verdict, d2.opinions[0].criticalIssues.length, d2.opinions[0].demotedFrom], ["REQUEST_CHANGES", 1, undefined], JSON.stringify(d2.opinions[0]));
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: accept(d2) });
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "PLAN v3", diffSummary: "script" });
  const d3 = await round();
  assert.equal(d3.closing, true);
  assert.deepEqual([d3.opinions[0].criticalIssues.length, d3.opinions[0].countsAs, d3.opinions[0].demotedFrom], [1, "REQUEST_CHANGES", undefined], JSON.stringify(d3.opinions[0]));
});

test("SR11: a returning structured reviewer's request for changes with no blockers stays a request for changes", () => {
  let s = start({ strictFrom: 2, maxRounds: 5 });
  s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "no rollback"]])]);
  const r = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [])]);
  assert.deepEqual([r.results[0].verdict, r.results[0].demotedFrom, loop.effectiveVerdict(r.results[0])], ["REQUEST_CHANGES", undefined, "REQUEST_CHANGES"]);
  assert.notEqual(loop.submitAdjudication(r, { verdict: "APPROVE", decisions: [] }).status, "converged");
});

test("SR12: the journal keeps a demoted review as the reviewer gave it, so the dashboard analyzer still sees the dissent", () => {
  const { journalVerdict } = require("../core/orchestrate.js");
  const { analyze } = require("../server/dashboard/analyzer.js");
  let s = start({ strictFrom: 2, maxRounds: 5 });
  s = revisedRound(s, [sreview("codex", "REQUEST_CHANGES", [["correctness", "a"]]), sreview("gemini", "REQUEST_CHANGES", [["correctness", "b"]])]);
  const r = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [["ops", "no rollback"]]), sreview("gemini", "REJECT", [["correctness", "wrong total"]])]);
  const verdicts = r.results.map(journalVerdict);
  assert.deepEqual(verdicts[0], { provider: "codex", verdict: "REQUEST_CHANGES", structured: true, countsAs: "APPROVE", categories: ["ops"] });
  const mixed = reviewed(s, [sreview("codex", "REQUEST_CHANGES", [["correctness", "x"], ["ops", "y"]])]);
  assert.deepEqual([journalVerdict(mixed.results[0]).categories, journalVerdict(mixed.results[0]).countsAs], [["correctness", "ops"], undefined]);
  const events = [
    { kind: "run_start", runId: "sr12", at: 1000, tool: "consensus-step", workflow: "consensus-step", providers: ["codex", "gemini"] },
    { kind: "state", runId: "sr12", state: "adjudicate", round: 2, verdicts },
    { kind: "run_end", runId: "sr12", status: "converged", rounds: 2 },
  ];
  const codex = analyze([{ summary: { runId: "sr12", status: "converged", project: null, startedAt: 1000 }, events }]).models.find((/** @type {any} */ m) => m.provider === "codex");
  assert.deepEqual([codex.addsNothing, codex.loneDissent], [0, 1], JSON.stringify(codex));
});
