// test/mcp-consensus-step.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { jsonServer: buildServer } = require("./_helpers.js");
const sessions = require("../core/sessions.js");

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "delib-cs-"));

/** @param {string} name @param {(p:string)=>string} reply */
function peer(name, reply) {
  return {
    name,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false },
    async health() { return { ok: true }; },
    /** @param {{prompt:string}} req @returns {Promise<any>} */
    async ask(req) { return { provider: name, model: "m", isError: false, text: reply(req.prompt), ms: 1 }; },
  };
}
const approve = (n) => peer(n, () => "**Verdict**: APPROVE");
const revSensitive = (n) => peer(n, (p) => (p.includes("REVISED") ? "**Verdict**: APPROVE" : "**Verdict**: REQUEST_CHANGES\n- [scope] thin"));
const reject = (n) => peer(n, () => "**Verdict**: REQUEST_CHANGES\n- [ops] needs work");
const config = { providers: {}, openrouter: { maxFanout: 3, models: [] } };
/** config carrying a low consensus.maxRounds, so the step loop hits the cap fast. */
const configCap = (n) => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, consensus: { maxRounds: n } });

/** Drive one consensus-step action; return the parsed payload. */
async function step(srv, args, id) {
  const res = await srv.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "consensus-step", arguments: args } });
  return JSON.parse(res.result.content[0].text);
}

test("CS1: tools/list advertises consensus-step (state-writing + external)", async () => {
  const srv = buildServer({ providers: [approve("codex")], getConfig: () => config });
  const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const t = res.result.tools.find((x) => x.name === "consensus-step");
  assert.ok(t);
  // consensus-step mutates the ephemeral loop store every call and dispatches
  // providers via dispatch_peers, so it is NOT read-only; the annotation reflects
  // the write contract (additive, open-world).
  assert.equal(t.annotations.readOnlyHint, false);
  assert.equal(t.annotations.openWorldHint, true);
  assert.equal(t.annotations.destructiveHint, false);
});

test("CS2: full happy path converges in round 1", async () => {
  const srv = buildServer({ providers: [approve("codex"), approve("grok")], getConfig: () => config });
  const init = await step(srv, { action: "init", prompt: "ship it", expert: "architect" }, 2);
  assert.equal(init.status, "await_blind");
  assert.ok(init.sessionId && init.blindPrompt.includes("ship it"));
  const sid = init.sessionId;

  const rb = await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "looks good, APPROVE" }, 3);
  assert.equal(rb.status, "await_peers");

  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 4);
  assert.equal(dp.status, "await_adjudication");
  assert.equal(dp.opinions.length, 2);
  assert.ok(dp.opinions.every((o) => o.verdict === "APPROVE"));

  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 5);
  assert.equal(adj.converged, true);
  assert.equal(adj.verdict, "APPROVE");
  assert.ok(typeof adj.finalReport === "string" && adj.finalReport.length > 0);
});

test("CS2b: a dissent with no [category] bullets carries a bounded excerpt; tagged or approving voices do not", async () => {
  const prose = "The plan skips the rollback step entirely. " + "z".repeat(2000) + "\nVERDICT: REQUEST_CHANGES";
  const srv = buildServer({ providers: [{ ...peer("codex", () => prose), structuredReplies: false }, revSensitive("grok"), approve("gemini")], getConfig: () => config });
  const init = await step(srv, { action: "init", prompt: "ship it" }, 2);
  const sid = init.sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 3);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 4);
  const by = Object.fromEntries(dp.opinions.map((/** @type {any} */ o) => [o.source, o]));
  assert.equal(by.codex.verdict, "REQUEST_CHANGES");
  assert.deepEqual(by.codex.criticalIssues, []);
  assert.match(by.codex.excerpt, /^The plan skips the rollback step/);
  assert.match(by.codex.excerpt, /\.\.\.\[cut\]\.\.\.\n[\s\S]*VERDICT: REQUEST_CHANGES$/);
  assert.ok(by.codex.excerpt.length <= 1200 + "\n...[cut]...\n".length);
  assert.equal("excerpt" in by.grok, false, "a voice with parsed issues needs no excerpt");
  assert.equal("excerpt" in by.gemini, false, "an approving voice needs no excerpt");
});

test("CS3: out-of-order action -> structured error (no throw)", async () => {
  const srv = buildServer({ providers: [approve("codex")], getConfig: () => config });
  const init = await step(srv, { action: "init", prompt: "x" }, 6);
  // skip record_blind -> dispatch_peers while status is await_blind
  const bad = await step(srv, { action: "dispatch_peers", sessionId: init.sessionId }, 7);
  assert.equal(bad.error, "unexpected-action-for-status");
});

test("CS3b: dispatch_peers again after the round landed returns the same reply and calls no reviewer", async () => {
  let calls = 0;
  const srv = buildServer({ providers: [peer("codex", () => { calls++; return "**Verdict**: REQUEST_CHANGES\n- [ops] needs work"; })], getConfig: () => config });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 30)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "REQUEST_CHANGES" }, 31);
  const first = await step(srv, { action: "dispatch_peers", sessionId: sid }, 32);
  const again = await step(srv, { action: "dispatch_peers", sessionId: sid }, 33);
  assert.equal(calls, 1);
  assert.equal(again.error, undefined);
  assert.equal(again.repeated, true);
  assert.equal(again.status, "await_adjudication");
  assert.deepEqual(again.opinions, first.opinions);
  assert.deepEqual(again.hostFindings, first.hostFindings);
  const id = again.opinions[0].criticalIssues[0].id;
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id, source: "codex", category: "ops", description: "", action: "accept" }] }, 34);
  assert.equal(adj.status, "await_revision");
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId: sid }, 35)).error, "unexpected-action-for-status", "after the ruling the round is not repeated");
});

test("CS4: unknown/expired sessionId -> session-expired error", async () => {
  const srv = buildServer({ providers: [approve("codex")], getConfig: () => config });
  const out = await step(srv, { action: "record_blind", sessionId: "nope-not-real", blindVerdict: "x" }, 8);
  assert.equal(out.error, "session-expired");
  assert.match(out.note, /in the same mode/);
});

test("CS4b: an advisory run idle past the TTL ends on its next call, keeps its record and returns its carry", async () => {
  const dir = tmpDir();
  const srv = buildServer({ providers: [reject("codex")], getConfig: () => ({ ...config, sessions: { persist: true } }), sessionsDir: dir, loopTtlMs: 200 });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 20)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "REQUEST_CHANGES" }, 21);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 22);
  const id = dp.opinions[0].criticalIssues[0].id;
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id, source: "codex", category: "ops", description: "", action: "accept" }] }, 23);
  await new Promise((r) => setTimeout(r, 300));
  const late = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "fix" }, 24);
  assert.equal(late.error, "session-expired");
  assert.equal(late.status, "unresolved");
  assert.equal(late.stopReason, "idle-expired");
  assert.deepEqual(late.openBlockers.map((/** @type {any} */ b) => b.id), [id]);
  assert.match(late.carry, new RegExp(`^- ${id} \\[ops\\]`, "m"));
  assert.match(late.note, /carry/);
  assert.equal(late.persisted, true);
  const rec = sessions.readSession(late.sessionId, { dir });
  assert.equal(rec.question, "ship it");
  assert.equal(rec.converged, false);
  const again = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "fix" }, 25);
  assert.equal(again.error, "session-expired");
  assert.equal(again.carry, undefined, "the run ends once");
  const next = await step(srv, { action: "init", prompt: "v2", carry: late.carry }, 26);
  assert.match(next.blindPrompt, new RegExp(id));
});

test("CS4c: a run that lapses with no finding ends without a carry, and its note asks for none", async () => {
  const srv = buildServer({ providers: [approve("codex")], getConfig: () => config, loopTtlMs: 200 });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 27)).sessionId;
  await new Promise((r) => setTimeout(r, 300));
  const late = await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 28);
  assert.equal(late.error, "session-expired");
  assert.equal(late.stopReason, "idle-expired");
  assert.equal(late.carry, undefined);
  assert.doesNotMatch(late.note, /carry/);
});

test("CS5: dissent -> revise -> converge in round 2", async () => {
  const srv = buildServer({ providers: [revSensitive("codex"), revSensitive("grok")], getConfig: () => config });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 10)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "needs work" }, 11);
  const dp1 = await step(srv, { action: "dispatch_peers", sessionId: sid }, 12);
  assert.ok(dp1.opinions.every((o) => o.verdict === "REQUEST_CHANGES"));
  const adj1 = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ source: "codex", category: "scope", description: "thin", action: "accept" }] }, 13);
  assert.equal(adj1.status, "await_revision");
  const rev = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "REVISED plan with detail", diffSummary: "added detail" }, 14);
  assert.equal(rev.status, "await_blind");
  assert.equal(rev.round, 2);

  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "better now" }, 15);
  const dp2 = await step(srv, { action: "dispatch_peers", sessionId: sid }, 16);
  assert.ok(dp2.opinions.every((o) => o.verdict === "APPROVE"));
  const adj2 = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 17);
  assert.equal(adj2.converged, true);
});

test("CS7: dispatch_peers with record_blind skipped errors WITHOUT fanning out to peers", async () => {
  let calls = 0;
  const counted = {
    name: "codex",
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false },
    async health() { return { ok: true }; },
    /** @returns {Promise<any>} */
    async ask() { calls++; return { provider: "codex", model: "m", isError: false, text: "**Verdict**: APPROVE", ms: 1 }; },
  };
  const srv = buildServer({ providers: [counted], getConfig: () => config });
  const sid = (await step(srv, { action: "init", prompt: "x" }, 30)).sessionId;
  const bad = await step(srv, { action: "dispatch_peers", sessionId: sid }, 31); // skipped record_blind
  assert.equal(bad.error, "unexpected-action-for-status");
  assert.equal(calls, 0); // guard fired before any provider call
});

test("CS8: a non-init action without sessionId -> missing-sessionId", async () => {
  const srv = buildServer({ providers: [approve("codex")], getConfig: () => config });
  const out = await step(srv, { action: "record_blind", blindVerdict: "x" }, 32);
  assert.equal(out.error, "missing-sessionId");
});

test("CS6: no-silent-dismissal - a dismiss without a reason is rejected", async () => {
  const srv = buildServer({ providers: [approve("codex")], getConfig: () => config });
  const sid = (await step(srv, { action: "init", prompt: "x" }, 20)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "b" }, 21);
  await step(srv, { action: "dispatch_peers", sessionId: sid }, 22);
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ source: "codex", category: "ops", description: "x", action: "dismiss" }] }, 23);
  assert.ok(adj.error); // submitAdjudication throws -> structured error
});

test("CS9: config consensus.maxRounds caps the step loop -> unresolved (engine owns the cap)", async () => {
  // Persistent dissent: peers never APPROVE, so the loop can only end by hitting the cap.
  const srv = buildServer({ providers: [reject("codex"), reject("grok")], getConfig: () => configCap(2) });
  let calls = 0;
  const drive = async (args) => { calls++; return step(srv, args, 40 + calls); };

  const init = await drive({ action: "init", prompt: "ship it", expert: "architect" });
  assert.equal(init.round, 1);
  const sid = init.sessionId;

  // Round 1: blind -> peers -> adjudicate (accept the issue, stays REQUEST_CHANGES) -> revise.
  await drive({ action: "record_blind", sessionId: sid, blindVerdict: "needs work" });
  const dp1 = await drive({ action: "dispatch_peers", sessionId: sid });
  assert.ok(dp1.opinions.every((o) => o.verdict === "REQUEST_CHANGES"));
  const adj1 = await drive({ action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ source: "codex", category: "ops", description: "needs work", action: "accept" }] });
  assert.equal(adj1.status, "await_revision");
  const rev1 = await drive({ action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "tried" });
  assert.equal(rev1.status, "await_blind");
  assert.equal(rev1.round, 2); // engine advanced the round from config maxRounds=2

  assert.equal(rev1.closing, true);

  // Round 2 == cap: the closing round. Its adjudication ends the run; no revision follows.
  await drive({ action: "record_blind", sessionId: sid, blindVerdict: "still not there" });
  await drive({ action: "dispatch_peers", sessionId: sid });
  const adj2 = await drive({ action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ source: "codex", category: "ops", description: "needs work", action: "accept" }] });

  assert.equal(adj2.status, "unresolved");
  assert.equal(adj2.converged, false);
  assert.equal(calls, 8); // bounded: init + round 1 x 4 actions + round 2 x 3; the cap held (no round 3)
  // The unresolved report carries the plan the reviewers saw (v2) and what stayed open.
  assert.ok(typeof adj2.finalReport === "string" && adj2.finalReport.includes("v2") && adj2.finalReport.includes("**Open blockers** (2)"));
  assert.equal(adj2.openBlockers.length, 2);
  assert.equal(adj2.confidence, "none");
  const late = await drive({ action: "submit_revision", sessionId: sid, revisedPlan: "v3", diffSummary: "too late" });
  assert.equal(late.error, "session-expired");
});

test("CS3c: end or closing that is not a JSON boolean fails and changes nothing", async () => {
  const srv = buildServer({ providers: [reject("codex")], getConfig: () => config });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 40)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "REQUEST_CHANGES" }, 41);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 42);
  const id = dp.opinions[0].criticalIssues[0].id;
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id, source: "codex", category: "ops", description: "", action: "accept" }] }, 43);
  for (const [field, value] of [["end", "true"], ["closing", "true"], ["end", 1], ["closing", "yes"]]) {
    const bad = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "Ended by the arbiter", diffSummary: "stop", [field]: value }, 44);
    assert.equal(bad.error, "argument-invalid", `${field}=${JSON.stringify(value)}`);
    assert.equal(bad.field, field);
    assert.match(bad.note, /true or false/);
  }
  const rev = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "fix", closing: false, end: null }, 45);
  assert.equal(rev.round, 2, "the run is where it was; false works, and null counts as left out");
  assert.equal(rev.closing, false);
});

test("CS10: HOST is the arbiter - a host REQUEST_CHANGES blocks convergence even when every peer APPROVES", async () => {
  // Regression for the consensus tool merge: consensus-step stays host-arbitrated.
  // Peers all APPROVE, but the host's adjudication verdict gates the round.
  const srv = buildServer({ providers: [approve("codex"), approve("grok")], getConfig: () => config });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 50)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "looks risky" }, 51);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 52);
  assert.ok(dp.opinions.every((o) => o.verdict === "APPROVE")); // peers approve
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [] }, 53);
  assert.equal(adj.converged, undefined); // not converged - the host vote, not the peers, decides
  assert.equal(adj.status, "await_revision");
});

test("CS11: a converged terminal run persists ONE tool:consensus record with question=ORIGINAL prompt", async () => {
  // Dissent -> revise -> converge, so currentPlan ("REVISED...") != the original prompt.
  // The persisted `question` must be the ORIGINAL, not the final revision.
  const dir = tmpDir();
  const srv = buildServer({ providers: [revSensitive("codex"), revSensitive("grok")], getConfig: () => ({ ...config, sessions: { persist: true } }), sessionsDir: dir });
  const sid = (await step(srv, { action: "init", prompt: "ORIGINAL ship it", expert: "architect" }, 60)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "needs work" }, 61);
  await step(srv, { action: "dispatch_peers", sessionId: sid }, 62);
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ source: "codex", category: "scope", description: "thin", action: "accept" }] }, 63);
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "REVISED detailed plan", diffSummary: "added detail" }, 64);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "better" }, 65);
  await step(srv, { action: "dispatch_peers", sessionId: sid }, 66);
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 67);

  assert.equal(adj.converged, true);
  assert.equal(adj.persisted, true);
  assert.ok(adj.sessionId, "durable record id returned on success");
  assert.notEqual(adj.sessionId, sid, "record id differs from the ephemeral loop sid");
  assert.equal(adj.loopSessionId, sid);

  const rec = sessions.readSession(adj.sessionId, { dir });
  assert.ok(rec, "record written to disk");
  assert.equal(rec.tool, "consensus");
  assert.equal(rec.question, "ORIGINAL ship it"); // NOT "REVISED detailed plan"
  assert.equal(rec.converged, true);
  assert.equal(rec.rounds, 2);
  assert.equal(rec.opinions.length, 2);
  assert.equal(sessions.listSessions({ dir }).length, 1, "exactly one record per loop");
});

test("CS12: persist OFF -> terminal returns persisted:false, no sessionId, writes nothing", async () => {
  const srv = buildServer({ providers: [approve("codex"), approve("grok")], getConfig: () => config }); // no sessionsDir
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 70)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "ok APPROVE" }, 71);
  await step(srv, { action: "dispatch_peers", sessionId: sid }, 72);
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 73);
  assert.equal(adj.converged, true);
  assert.equal(adj.persisted, false);
  assert.equal(adj.sessionId, undefined); // omitted on non-persist
  assert.equal(adj.loopSessionId, sid);   // still correlatable
});

test("CS13: an UNRESOLVED (cap) terminal run also persists ONE record with the ORIGINAL question", async () => {
  const dir = tmpDir();
  const srv = buildServer({ providers: [reject("codex"), reject("grok")], getConfig: () => ({ ...configCap(1), sessions: { persist: true } }), sessionsDir: dir });
  const sid = (await step(srv, { action: "init", prompt: "ORIGINAL never approves" }, 80)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "nope" }, 81);
  await step(srv, { action: "dispatch_peers", sessionId: sid }, 82);
  const rev = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ source: "codex", category: "ops", description: "needs work", action: "accept" }] }, 83);

  assert.equal(rev.status, "unresolved");
  assert.equal(rev.persisted, true);
  assert.ok(rev.sessionId);
  const rec = sessions.readSession(rev.sessionId, { dir });
  assert.equal(rec.tool, "consensus");
  assert.equal(rec.question, "ORIGINAL never approves");
  assert.equal(rec.converged, false);
  assert.equal(sessions.listSessions({ dir }).length, 1);
});

test("CS14: captureText ON -> consensus-step record stores the raw provider RESPONSE (opinion text)", async () => {
  const dir = tmpDir();
  const srv = buildServer({ providers: [approve("codex"), approve("grok")], getConfig: () => ({ ...config, sessions: { persist: true, captureText: true } }), sessionsDir: dir });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 90)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "ok APPROVE" }, 91);
  await step(srv, { action: "dispatch_peers", sessionId: sid }, 92);
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 93);
  const rec = sessions.readSession(adj.sessionId, { dir });
  assert.ok(rec);
  assert.equal(rec.opinions.length, 2);
  assert.ok(rec.opinions.every((o) => typeof o.text === "string" && o.text.includes("APPROVE")), "raw response captured under captureText");
});

test("CS15: captureText OFF (default) -> consensus-step record OMITS opinion text, keeps verdict summary", async () => {
  const dir = tmpDir();
  const srv = buildServer({ providers: [approve("codex"), approve("grok")], getConfig: () => ({ ...config, sessions: { persist: true } }), sessionsDir: dir });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 100)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "ok" }, 101);
  await step(srv, { action: "dispatch_peers", sessionId: sid }, 102);
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 103);
  const rec = sessions.readSession(adj.sessionId, { dir });
  assert.ok(rec);
  assert.ok(rec.opinions.every((o) => o.text === undefined), "no response body without captureText");
  assert.ok(rec.opinions.every((o) => o.verdict === "APPROVE"), "verdict summary still present");
});

test("CS16: captureText gates ask-all opinion text at the SAME shared chokepoint", async () => {
  const callAll = async (srv, id) => {
    const res = await srv.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "ask-all", arguments: { prompt: "q" } } });
    return JSON.parse(res.result.content[0].text);
  };
  const dirOn = tmpDir();
  const on = buildServer({ providers: [approve("codex")], getConfig: () => ({ ...config, sessions: { persist: true, captureText: true } }), sessionsDir: dirOn });
  const recOn = sessions.readSession((await callAll(on, 110)).sessionId, { dir: dirOn });
  assert.ok(recOn);
  assert.ok(typeof recOn.opinions[0].text === "string", "captureText on -> ask-all response stored");

  const dirOff = tmpDir();
  const off = buildServer({ providers: [approve("codex")], getConfig: () => ({ ...config, sessions: { persist: true } }), sessionsDir: dirOff });
  const recOff = sessions.readSession((await callAll(off, 111)).sessionId, { dir: dirOff });
  assert.ok(recOff);
  assert.equal(recOff.opinions[0].text, undefined, "captureText off -> ask-all response omitted");
});

test("CS17: dispatch_peers wire response NEVER carries raw opinion text, even with captureText ON", async () => {
  // The raw response is retained on the in-memory loop result (so a terminal
  // persist can store it when captureText is on), but must NOT ride the wire.
  const srv = buildServer({ providers: [approve("codex"), approve("grok")], getConfig: () => ({ ...config, sessions: { persist: true, captureText: true } }) });
  const sid = (await step(srv, { action: "init", prompt: "x" }, 120)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "ok" }, 121);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 122);
  assert.equal(dp.opinions.length, 2);
  assert.ok(dp.opinions.every((o) => !("text" in o)), "raw response text must not leak onto the wire response");
});

// --- circuit breaker + wall budget on the HOST-arbiter path -----------------
// These lived only in runToConvergence (the provider-arbiter driver). The live
// /consensus command drives consensus-step, so a peer that failed every round was
// re-dispatched every round - paying its ceiling to contribute nothing - and a run
// had no wall-clock ceiling at all.

/** A peer that always returns an error envelope, counting how often it was asked. */
function deadPeer(name, errorKind = "timeout") {
  const p = {
    name, calls: 0,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false },
    async health() { return { ok: true }; },
    async ask() { p.calls++; return { provider: name, model: "m", isError: true, errorKind, retryable: false, ms: 1 }; },
  };
  return p;
}

/** Run one full round (blind -> peers -> adjudicate -> revise). Returns dispatch payload. */
async function runRound(srv, sid, n) {
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "needs work" }, n);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, n + 1);
  if (dp.status !== "await_adjudication") return dp;
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [] }, n + 2);
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: `v${n}`, diffSummary: "tried" }, n + 3);
  return dp;
}

test("CS-CB1: a peer failing two rounds is dropped, and the run ends because it never approved", async () => {
  const dead = deadPeer("grok", "network");
  const srv = buildServer({ providers: [reject("codex"), reject("gemini"), dead], getConfig: () => configCap(9) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 300)).sessionId;

  const r1 = await runRound(srv, sid, 310);
  assert.equal(r1.opinions.length, 3);
  assert.equal(r1.droppedProviders, undefined, "one failure is not yet a pattern");

  const r2 = await runRound(srv, sid, 320);
  assert.equal(r2.opinions.length, 3, "still dispatched on its second failing round");

  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "v" }, 330);
  const r3 = await step(srv, { action: "dispatch_peers", sessionId: sid }, 331);
  assert.deepEqual([r3.status, r3.stopReason, r3.droppedProviders], ["unresolved", "objector-dropped", ["grok"]]);
  assert.match(r3.finalReport, /failed two rounds in a row/);
  // One call per round: the next round asks again, so a failed call is not repeated inside one.
  assert.equal(dead.calls, 2, "the dead peer is never asked again");
});

test("CS-CB2: one success resets the streak (a flaky peer is not punished)", async () => {
  let fail = true;
  const flaky = {
    name: "grok", calls: 0,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false },
    async health() { return { ok: true }; },
    async ask() {
      flaky.calls++;
      // `timeout` rather than `network`: it is never retried, so one call == one round
      // and the alternation under test is not muddied by the retry ladder.
      if (fail) { fail = false; return { provider: "grok", model: "m", isError: true, errorKind: "timeout", retryable: false, ms: 1 }; }
      fail = true;
      return { provider: "grok", model: "m", isError: false, text: "**Verdict**: REQUEST_CHANGES\n- [ops] x", ms: 1 };
    },
  };
  const srv = buildServer({ providers: [reject("codex"), flaky], getConfig: () => configCap(9) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 400)).sessionId;
  for (const n of [410, 420, 430, 440]) await runRound(srv, sid, n);
  assert.equal(flaky.calls, 4, "alternating failures never reach two in a row");
});

test("CS-CB3: an all-dead panel terminates instead of looping on an empty fan-out", async () => {
  const srv = buildServer({ providers: [deadPeer("grok"), deadPeer("codex")], getConfig: () => configCap(9) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 500)).sessionId;
  await runRound(srv, sid, 510);
  await runRound(srv, sid, 520);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 530);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 531);
  assert.equal(out.status, "unresolved");
  assert.equal(out.converged, false);
  assert.equal(out.stopReason, "all-providers-circuit-broken");
});

/**
 * A clock the test moves: Date.now() reads the real time plus what `add` has added.
 * @param {any} t
 */
function movedClock(t) {
  const real = Date.now;
  let skew = 0;
  Date.now = () => real() + skew;
  t.after(() => { Date.now = real; });
  return { add: (/** @type {number} */ ms) => { skew += ms; } };
}
/** A peer that asks for changes and whose answer takes `ms` on the moved clock. */
const slowReject = (/** @type {string} */ n, /** @type {{add:(ms:number)=>void}} */ clock, /** @type {number} */ ms) =>
  peer(n, () => { clock.add(ms); return "**Verdict**: REQUEST_CHANGES\n- [ops] needs work"; });
const budget = (/** @type {number} */ maxWallMs, extra = {}) => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, consensus: { maxRounds: 9, maxWallMs }, ...extra });

test("CS-CB4: the budget counts the reviewers' time and stops before the next fan-out once it is spent", async (t) => {
  const clock = movedClock(t);
  const srv = buildServer({ providers: [slowReject("codex", clock, 300001)], getConfig: () => budget(600000) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 600)).sessionId;
  assert.equal((await runRound(srv, sid, 601)).status, "await_adjudication");   // 300,001 ms spent
  assert.equal((await runRound(srv, sid, 611)).status, "await_adjudication");   // 600,002 ms spent
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 621);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 622);
  assert.equal(out.stopReason, "budget-exhausted");
  assert.equal(out.status, "unresolved");
  assert.equal(out.confidence, "none");
  assert.deepEqual([out.evidence.rounds, out.evidence.approvals, out.evidence.blockers.raised], [2, 0, 2]);
  assert.equal("unmetNeeds" in out, false);
  assert.equal(out.spent.rounds, 2);
  assert.ok(out.spent.reviewerMs >= 600002);
});

test("CS-CB4g: a run cut before a fan-out still lists the material the reviewer asked for", async (t) => {
  const clock = movedClock(t);
  const asks = peer("codex", () => { clock.add(600001); return "**Verdict**: REQUEST_CHANGES\n- [ops] needs work\nNEEDS:\n- db/schema.sql"; });
  const srv = buildServer({ providers: [asks], getConfig: () => budget(600000) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 630)).sessionId;
  assert.equal((await runRound(srv, sid, 631)).status, "await_adjudication");
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 641);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 642);
  assert.equal(out.stopReason, "budget-exhausted");
  assert.deepEqual(out.unmetNeeds, [{ source: "codex", text: "db/schema.sql" }]);
  assert.equal(out.evidence.unmetNeeds, 1);
  assert.match(out.finalReport, /\*\*Not seen by the reviewer\*\* \(1\)/);
});

test("CS-CB4b: the time the host takes between two calls does not count toward the budget", async (t) => {
  const clock = movedClock(t);
  /** @type {number[]} */ const limits = [];
  const codex = { ...reject("codex"), async ask(/** @type {any} */ req) { limits.push(req.timeoutMs); return { provider: "codex", model: "m", isError: false, text: "**Verdict**: REQUEST_CHANGES\n- [ops] needs work", ms: 1 }; } };
  const srv = buildServer({ providers: [codex], getConfig: () => budget(100000) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 630)).sessionId;
  clock.add(60000);                                    // the host thinks before round 1
  assert.equal((await runRound(srv, sid, 631)).status, "await_adjudication");
  clock.add(100001);                                   // ... and fixes and tests for longer than the budget
  const dp = await runRound(srv, sid, 641);
  assert.equal(dp.status, "await_adjudication");
  assert.equal(dp.spent.rounds, 2);
  assert.ok(dp.spent.hostMs >= 160001 && dp.spent.reviewerMs < 5000);
  // A call may run until the budget is spent: neither wait shortened its limit.
  assert.equal(limits.length, 2);
  for (const ms of limits) assert.ok(ms > 95000 && ms <= 100000, `limit ${ms}`);
});

test("CS-CB4c: a call gets what is left of the budget after the earlier fan-outs", async (t) => {
  const clock = movedClock(t);
  /** @type {number[]} */ const limits = [];
  const codex = { ...reject("codex"), async ask(/** @type {any} */ req) { limits.push(req.timeoutMs); clock.add(40000); return { provider: "codex", model: "m", isError: false, text: "**Verdict**: REQUEST_CHANGES\n- [ops] needs work", ms: 1 }; } };
  const srv = buildServer({ providers: [codex], getConfig: () => budget(100000) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 650)).sessionId;
  await runRound(srv, sid, 651);
  await runRound(srv, sid, 661);
  assert.ok(limits[0] > 95000 && limits[0] <= 100000, `first limit ${limits[0]}`);
  assert.ok(limits[1] > 55000 && limits[1] <= 60000, `second limit ${limits[1]}`);
});

test("CS-CB4d: a fan-out cut at the deadline has spent the budget, even when its timer fired two milliseconds early", async (t) => {
  const clock = movedClock(t);
  let n = 0;
  const codex = { ...reject("codex"), async ask(/** @type {any} */ req) {
    if (++n === 1) { clock.add(40000); return { provider: "codex", model: "m", isError: false, text: "**Verdict**: REQUEST_CHANGES\n- [ops] needs work", ms: 40000 }; }
    clock.add(req.timeoutMs - 2);
    return { provider: "codex", model: "m", isError: true, errorKind: "timeout", retryable: false, message: "Call deadline expired", ms: req.timeoutMs - 2 };
  } };
  const srv = buildServer({ providers: [codex], getConfig: () => budget(100000) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 670)).sessionId;
  await runRound(srv, sid, 671);
  const cut = await runRound(srv, sid, 675);
  assert.equal(cut.opinions[0].errorKind, "timeout");
  assert.ok(cut.spent.reviewerMs >= 100000, `reviewerMs ${cut.spent.reviewerMs}`);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 679);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 680);
  assert.equal(out.stopReason, "budget-exhausted");
  assert.equal(out.spent.rounds, 2);
  assert.equal(n, 2);
});

test("CS-CB4e: a fan-out that ends well before its deadline is charged what it took", async (t) => {
  const clock = movedClock(t);
  const srv = buildServer({ providers: [slowReject("codex", clock, 90000)], getConfig: () => budget(100000) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 685)).sessionId;
  const dp = await runRound(srv, sid, 686);
  assert.ok(dp.spent.reviewerMs >= 90000 && dp.spent.reviewerMs < 99998, `reviewerMs ${dp.spent.reviewerMs}`);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 690);
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId: sid }, 691)).status, "await_adjudication");
});

test("CS-CB4f: a reply that lands two milliseconds before the deadline is charged what it took", async (t) => {
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  t.after(() => { Date.now = real; });
  /** @type {number[]} */ const limits = [];
  const codex = { ...reject("codex"), async ask(/** @type {any} */ req) {
    limits.push(req.timeoutMs);
    if (limits.length === 1) now += req.timeoutMs - 2;
    return { provider: "codex", model: "m", isError: false, text: "**Verdict**: REQUEST_CHANGES\n- [ops] needs work", ms: 1 };
  } };
  const srv = buildServer({ providers: [codex], getConfig: () => budget(100000) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 692)).sessionId;
  const dp = await runRound(srv, sid, 693);
  assert.equal(dp.spent.reviewerMs, limits[0] - 2);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 697);
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId: sid }, 698)).status, "await_adjudication");
});

test("CS-CB5: the budget gates STARTING a round, never a round already under way", async () => {
  // A generous budget must not interfere; the loop converges normally.
  const cfg = { providers: {}, openrouter: { maxFanout: 3, models: [] }, consensus: { maxWallMs: 600000 } };
  const srv = buildServer({ providers: [approve("codex")], getConfig: () => cfg });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 700)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 701);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 702);
  assert.equal(dp.status, "await_adjudication");
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 703);
  assert.equal(adj.converged, true);
});

test("CS-CB6: an empty panel from config is `no-providers`, not a circuit break", async () => {
  const srv = buildServer({ providers: [], getConfig: () => config });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 800)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 801);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 802);
  assert.equal(out.stopReason, "no-providers");
});

test("CS-CB7: a terminal stop keeps the last completed round's opinions", async (t) => {
  // terminateLoop fires from dispatch_peers, where cur.results was reset to [] by the
  // previous round's submitRevision - so the persisted record dropped every round that
  // actually ran, and analyze's agreement lens saw a run with zero voices.
  const dir = tmpDir();
  const clock = movedClock(t);
  const srv = buildServer({ providers: [slowReject("codex", clock, 600001)], getConfig: () => budget(600000, { sessions: { persist: true } }), sessionsDir: dir });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 900)).sessionId;
  await runRound(srv, sid, 910);                       // round 1 really ran, and spent the budget
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 920);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 921);
  assert.equal(out.stopReason, "budget-exhausted");
  assert.equal(out.persisted, true);
  const rec = sessions.readSession(out.sessionId, { dir });
  assert.equal(rec.opinions.length, 1, "round 1's panel must survive the stop");
  assert.equal(rec.opinions[0].provider, "codex");
});

test("CS-CB8: a stop before a fan-out reports the rounds that COMPLETED", async (t) => {
  const clock = movedClock(t);
  const srv = buildServer({ providers: [slowReject("codex", clock, 600001)], getConfig: () => budget(600000) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 930)).sessionId;
  await runRound(srv, sid, 940);                       // exactly one completed round
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 950);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 951);
  assert.match(out.finalReport, /UNRESOLVED after 1 round/);
});

test("CS-CB9: droppedProviders reports only the NEWLY dropped, not the whole set", async () => {
  const dead = deadPeer("grok");
  const srv = buildServer({ providers: [reject("codex"), reject("gemini"), dead], getConfig: () => configCap(9) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 960)).sessionId;
  await runRound(srv, sid, 970);
  await runRound(srv, sid, 980);
  const r3 = await runRound(srv, sid, 990);
  assert.deepEqual(r3.droppedProviders, ["grok"], "announced on the round it is first dropped");
  const r4 = await runRound(srv, sid, 1000);
  assert.equal(r4.droppedProviders, undefined, "a dropped peer's streak never decays, so it must not be re-announced");
});

test("CS-CB10: edits cannot empty the pinned panel; tripped peers still count toward quorum loss", async () => {
  // `dropped` was read off the whole streak map, so a peer that tripped earlier kept it
  // non-empty and made every later empty panel look circuit-broken - the exact
  // conflation the adjacent comment claims to prevent.
  const dead = deadPeer("grok");
  let cfg = configCap(9);
  const srv = buildServer({ providers: [reject("codex"), dead], getConfig: () => cfg });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1010)).sessionId;
  await runRound(srv, sid, 1020);
  await runRound(srv, sid, 1030);                       // grok is now tripped
  cfg = { ...cfg, providers: { codex: { enabled: false }, grok: { enabled: false } } };
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 1040);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1041);
  assert.equal(out.stopReason, "quorum-lost");
});

test("CS-CB11: droppedProviders never names a peer that is not on the panel", async () => {
  const dead = deadPeer("grok");
  let cfg = configCap(9);
  const srv = buildServer({ providers: [reject("codex"), reject("gemini"), dead], getConfig: () => cfg });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1050)).sessionId;
  await runRound(srv, sid, 1060);
  await runRound(srv, sid, 1070);                       // grok is now tripped
  cfg = { ...cfg, providers: { grok: { enabled: false } } };  // and now removed entirely
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "v" }, 1080);
  const r3 = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1081);
  assert.deepEqual([r3.stopReason, r3.droppedProviders], ["objector-dropped", ["grok"]], "grok remains in the pinned panel and leaves via breaker");
});

test("CS-ID1: mid-session peer substitution / identity drift is prevented across rounds", async () => {
  let cfg = configCap(5);
  const provs = [reject("codex"), reject("gemini")];
  const srv = buildServer({ providers: provs, getConfig: () => cfg });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1100)).sessionId;
  const r1 = await runRound(srv, sid, 1110);
  assert.deepEqual(r1.opinions.map((o) => o.source).sort(), ["codex", "gemini"]);

  // Inject a new provider mid-session into the config & provider registry
  cfg = { ...cfg, providers: { ...cfg.providers, grok: { enabled: true } } };
  provs.push(reject("grok"));

  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "v" }, 1120);
  const r2 = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1121);
  // grok must NOT be introduced mid-session:
  assert.deepEqual(r2.opinions.map((o) => o.source).sort(), ["codex", "gemini"]);
});

test("CS-CB12: substantive technical dissent (REJECT/REQUEST_CHANGES) never trips the circuit breaker", async () => {
  const cfg = configCap(5);
  const srv = buildServer({ providers: [reject("codex"), reject("gemini")], getConfig: () => cfg });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1150)).sessionId;
  // Run 3 consecutive rounds of REJECT (CIRCUIT_BREAK_AFTER = 2)
  await runRound(srv, sid, 1160);
  await runRound(srv, sid, 1170);
  const r3 = await runRound(srv, sid, 1180);
  // Neither codex nor gemini should be dropped:
  assert.equal(r3.droppedProviders, undefined);
  assert.equal(r3.opinions.length, 2);
});

test("CS-QF1: dropping below quorumFloor terminates consensus-step with stopReason: quorum-lost", async () => {
  const dead = deadPeer("grok");
  const srv = buildServer({ providers: [reject("codex"), dead], getConfig: () => configCap(9) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1200)).sessionId;
  await runRound(srv, sid, 1210); // round 1
  await runRound(srv, sid, 1220); // round 2: grok trips breaker
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "v" }, 1230);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1231);
  assert.equal(out.status, "unresolved");
  assert.equal(out.converged, false);
  assert.equal(out.stopReason, "quorum-lost");
  assert.deepEqual(out.droppedProviders, ["grok"]);
  assert.match(out.finalReport, /UNRESOLVED after 2 round/);
});

/** An approving peer that counts how often it was asked. */
function countingPeer(name, reply = () => "**Verdict**: APPROVE") {
  const p = peer(name, reply);
  const ask = p.ask;
  return Object.assign(p, { calls: 0, async ask(req) { p.calls++; return ask(req); } });
}

test("CS-V1: init voices limits the loop to that subset and caps the quorum floor at its size", async () => {
  const codex = countingPeer("codex");
  const grok = countingPeer("grok");
  const gemini = countingPeer("gemini", (p) => (p.includes("REVISED") ? "**Verdict**: APPROVE" : "**Verdict**: REQUEST_CHANGES\n- [scope] thin"));
  const cfg = { ...config, consensus: { quorumFloor: 2 } };
  const srv = buildServer({ providers: [codex, gemini, grok], getConfig: () => cfg });
  const init = await step(srv, { action: "init", prompt: "ship it", voices: ["gemini"] }, 1300);
  assert.deepEqual(init.voices, ["gemini"]);
  const sid = init.sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 1301);
  const r1 = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1302);
  assert.deepEqual(r1.opinions.map((o) => o.source), ["gemini"]);
  const a1 = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ source: "gemini", category: "scope", description: "thin", action: "accept", reason: "real" }] }, 1303);
  assert.equal(a1.status, "await_revision");
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "REVISED plan", diffSummary: "more detail" }, 1304);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 1305);
  const r2 = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1306);
  assert.deepEqual(r2.opinions.map((o) => o.source), ["gemini"]);
  const a2 = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 1307);
  assert.equal(a2.converged, true, "one approving voice meets a floor capped at the subset size");
  assert.equal(gemini.calls, 2);
  assert.equal(codex.calls + grok.calls, 0, "voices outside the subset are never called");
});

test("CS-V2: a voice outside the panel, or a malformed list, fails init", async () => {
  const srv = buildServer({ providers: [approve("codex"), approve("gemini")], getConfig: () => config });
  const gone = await step(srv, { action: "init", prompt: "x", voices: ["codex", "grok"] }, 1310);
  assert.equal(gone.error, "voices-unavailable");
  assert.deepEqual(gone.missing, ["grok"]);
  assert.deepEqual(gone.available, ["codex", "gemini"]);
  assert.equal(gone.sessionId, undefined);
  for (const bad of [[], "codex", [""], [7]]) {
    assert.equal((await step(srv, { action: "init", prompt: "x", voices: bad }, 1311)).error, "voices-invalid");
  }
});

test("CS-V3: voices cannot change after init", async () => {
  const codex = countingPeer("codex");
  const srv = buildServer({ providers: [codex, approve("gemini")], getConfig: () => config });
  const sid = (await step(srv, { action: "init", prompt: "x", voices: ["codex"] }, 1320)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 1321);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid, voices: ["gemini"] }, 1322);
  assert.equal(out.error, "voices-init-only");
  assert.equal(codex.calls, 0);
});

test("CS-V4: a subset loop neither dispatches nor reports the rest of the panel, and its lone voice must answer", async () => {
  const down = { ...approve("gemini"), async health() { return { ok: false, reason: "no key" }; } };
  const dead = deadPeer("codex");
  const srv = buildServer({ providers: [dead, down, approve("grok")], getConfig: () => config });
  const whole = (await step(srv, { action: "init", prompt: "x" }, 1330)).sessionId;
  await step(srv, { action: "record_blind", sessionId: whole, blindVerdict: "APPROVE" }, 1331);
  const all = await step(srv, { action: "dispatch_peers", sessionId: whole }, 1332);
  assert.deepEqual(all.unavailableProviders, [{ name: "gemini", reason: "no key" }]);

  const sid = (await step(srv, { action: "init", prompt: "x", voices: ["codex"] }, 1333)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 1334);
  const one = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1335);
  assert.deepEqual(one.opinions.map((o) => o.source), ["codex"]);
  assert.equal(one.unavailableProviders, undefined);
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 1336);
  assert.notEqual(adj.converged, true, "an errored lone voice is no approval");
});

test("CS-V5: a voice whose health check fails after init is asked all the same, and its failure is no approval", async () => {
  let up = true;
  const gemini = { ...approve("gemini"), async ask() { return { provider: "gemini", model: "m", isError: true, errorKind: "auth", retryable: false, message: "no key", ms: 1 }; }, async health() { return up ? { ok: true } : { ok: false, reason: "no key" }; } };
  const srv = buildServer({ providers: [approve("codex"), gemini], getConfig: () => config });
  const sid = (await step(srv, { action: "init", prompt: "x", voices: ["gemini"] }, 1340)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 1341);
  up = false;
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1342);
  assert.deepEqual(out.opinions.map((/** @type {any} */ o) => [o.source, o.errorKind, o.message]), [["gemini", "auth", "no key"]]);
  assert.equal((await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 1343)).status, "await_revision");
});

// --- estimate (init) and spent (dispatch_peers and the reply that ends the run) ---

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * A peer that reports a model, a duration and token counts. `calls` is one entry per call
 * (the last one repeats): { ms, usage, text, error, wait }.
 */
function metered(name, model, calls, configured = model) {
  let n = 0;
  return {
    name,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false },
    resolveSettings: () => (configured ? { model: configured } : {}),
    async health() { return { ok: true }; },
    async ask() {
      const c = calls[Math.min(n++, calls.length - 1)];
      if (c.wait) await sleep(c.wait);
      if (c.error) return { provider: name, model, isError: true, errorKind: "timeout", retryable: false, message: "timed out", ms: c.ms };
      return { provider: name, model, isError: false, text: c.text || "**Verdict**: APPROVE", ms: c.ms, usage: c.usage };
    },
  };
}
const GEM_USAGE = { promptTokens: 1000, completionTokens: 200, totalTokens: 1500, cachedTokens: 400 };
const PRICING = { "gem-x": { inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.5 }, "gpt-x": { inputPerMTok: 1, outputPerMTok: 4 } };
const priced = (extra = {}) => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, pricing: PRICING, ...extra });
const NO_CALLS = { calls: 0, ms: null, tokens: null, costUsd: null, unpriced: "no-calls" };

test("CS-TC1: init returns an estimate without figures before any voice has answered", async () => {
  const srv = buildServer({ providers: [metered("codex", "gpt-x", [{ ms: 40 }]), metered("grok", "gem-x", [{ ms: 70 }])], getConfig: () => priced({ consensus: { maxRounds: 3, maxWallMs: 60000 } }) });
  const init = await step(srv, { action: "init", prompt: "ship it" }, 1400);
  assert.deepEqual(init.estimate, {
    rounds: 3, roundMs: null, runMs: null, costUsd: null, costCents: null, budgetMs: 60000,
    voices: [{ source: "codex", model: "gpt-x", ...NO_CALLS }, { source: "grok", model: "gem-x", ...NO_CALLS }],
  });
  // No budget in the config: none in the estimate; the round limit is the engine's default.
  const bare = await step(buildServer({ providers: [approve("codex")], getConfig: () => config }), { action: "init", prompt: "x" }, 1401);
  assert.equal(bare.estimate.budgetMs, null);
  assert.equal(bare.estimate.rounds, 5);
});

test("CS-TC2: dispatch_peers and the closing reply return the totals of the run; the next init estimates from its calls", async () => {
  const codex = metered("codex", "gpt-x", [{ ms: 40, usage: { totalTokens: 900 }, text: "**Verdict**: REQUEST_CHANGES\n- [ops] thin", wait: 30 }, { ms: 20, usage: { totalTokens: 500 }, wait: 30 }]);
  const grok = metered("grok", "gem-x", [{ ms: 70, usage: GEM_USAGE }, { ms: 30, usage: GEM_USAGE }]);
  const cfg = priced({ consensus: { maxRounds: 4 } });
  const srv = buildServer({ providers: [codex, grok], getConfig: () => cfg });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1410)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 1411);
  const dp1 = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1412);
  assert.equal(dp1.spent.rounds, 1);
  assert.equal(dp1.spent.costUsd, 0.0064);
  assert.deepEqual(dp1.spent.voices, [
    { source: "codex", model: "gpt-x", calls: 1, errors: 0, ms: 40, tokens: { input: null, cachedInput: null, output: null, total: 900 }, costUsd: null, unpriced: "no-split" },
    { source: "grok", model: "gem-x", calls: 1, errors: 0, ms: 70, tokens: { input: 1000, cachedInput: 400, output: 500, total: 1500 }, costUsd: 0.0064 },
  ]);
  // The round took at least as long as its slowest voice waited.
  assert.ok(dp1.spent.reviewerMs >= 25, `reviewerMs ${dp1.spent.reviewerMs}`);
  assert.ok(dp1.spent.wallMs >= dp1.spent.reviewerMs);
  assert.equal(dp1.spent.hostMs, dp1.spent.wallMs - dp1.spent.reviewerMs);

  const adj1 = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id: dp1.opinions[0].criticalIssues[0].id, source: "codex", category: "ops", description: "thin", action: "accept" }] }, 1413);
  assert.equal(adj1.status, "await_revision");
  assert.equal(adj1.spent, undefined);
  // The prices of a run are the ones in the config when it started.
  cfg.pricing = {};
  await sleep(20);
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "thicker" }, 1414);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 1415);
  const dp2 = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1416);
  assert.equal(dp2.spent.rounds, 2);
  const end = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 1417);
  assert.equal(end.converged, true);
  assert.equal(end.spent.rounds, 2);
  assert.equal(end.spent.costUsd, 0.0128);
  assert.deepEqual(end.spent.voices, [
    { source: "codex", model: "gpt-x", calls: 2, errors: 0, ms: 60, tokens: { input: null, cachedInput: null, output: null, total: 1400 }, costUsd: null, unpriced: "no-split" },
    { source: "grok", model: "gem-x", calls: 2, errors: 0, ms: 100, tokens: { input: 2000, cachedInput: 800, output: 1000, total: 3000 }, costUsd: 0.0128 },
  ]);
  assert.ok(end.spent.reviewerMs >= 50, `reviewerMs ${end.spent.reviewerMs}`);
  // The time between the rounds is the host's, not the reviewers'.
  assert.ok(end.spent.hostMs >= 15, `hostMs ${end.spent.hostMs}`);
  assert.equal(end.spent.wallMs, end.spent.reviewerMs + end.spent.hostMs);

  // A later run on the same server is estimated from those calls, at the prices in the config now.
  cfg.pricing = PRICING;
  const next = await step(srv, { action: "init", prompt: "another" }, 1418);
  assert.deepEqual(next.estimate, {
    rounds: 4, roundMs: { low: 30, high: 70 }, runMs: { low: 30, high: 280 }, costUsd: { low: 0.0064, high: 0.0256 }, costCents: { low: 1, high: 3 }, budgetMs: null,
    voices: [
      { source: "codex", model: "gpt-x", calls: 2, ms: { low: 20, high: 40 }, tokens: { low: 500, high: 900 }, costUsd: null, unpriced: "no-split" },
      { source: "grok", model: "gem-x", calls: 2, ms: { low: 30, high: 70 }, tokens: { low: 1500, high: 1500 }, costUsd: { low: 0.0064, high: 0.0064 } },
    ],
  });
  // The estimate covers the voices of the loop only.
  const lone = await step(srv, { action: "init", prompt: "another", voices: ["codex"] }, 1419);
  assert.deepEqual(lone.estimate.roundMs, { low: 20, high: 40 });
  assert.equal(lone.estimate.costUsd, null);
  assert.deepEqual(lone.estimate.voices.map((v) => v.source), ["codex"]);
});

test("init returns a printable estimateLine before and after reviewer calls", async () => {
  const srv = buildServer({ providers: [metered("codex", "gpt-x", [{ ms: 4000, usage: { totalTokens: 900 } }])], getConfig: () => priced() });
  const first = await step(srv, { action: "init", prompt: "first" }, 1);
  assert.match(first.estimateLine, /^Consensus review: GPT \(gpt-x\) checks the plan; Claude fixes what it finds\. No timing data for GPT yet\. Up to 5 rounds\.$/);
  const sessionId = first.sessionId;
  await step(srv, { action: "record_blind", sessionId, blindVerdict: "APPROVE" }, 2);
  await step(srv, { action: "dispatch_peers", sessionId }, 3);
  const next = await step(srv, { action: "init", prompt: "next" }, 4);
  assert.match(next.estimateLine, /^Consensus review: GPT \(gpt-x\) checks the plan; Claude fixes what it finds\. Expect 1 to 5 rounds of 4s each, at most 20s\./);
});

test("CS-TC3: an errored call counts its time, adds no tokens and is no basis for an estimate", async () => {
  const failing = metered("grok", "gpt-x", [{ ms: 15, error: true }]);
  const codex = metered("codex", "gem-x", [{ ms: 70, usage: GEM_USAGE }], null);
  const srv = buildServer({ providers: [failing, codex], getConfig: () => priced() });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1420)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" }, 1421);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1422);
  assert.deepEqual(dp.spent.voices[1], { source: "grok", model: "gpt-x", calls: 1, errors: 1, ms: 15, tokens: null, costUsd: null, unpriced: "no-calls" });
  assert.equal(dp.spent.voices[0].costUsd, 0.0064);
  const next = await step(srv, { action: "init", prompt: "another" }, 1423);
  assert.deepEqual(next.estimate.voices[1], { source: "grok", model: "gpt-x", ...NO_CALLS });
  // Codex with no model in the config is matched to the model it last answered with.
  assert.deepEqual(next.estimate.voices[0], { source: "codex", model: "gem-x", calls: 1, ms: { low: 70, high: 70 }, tokens: { low: 1500, high: 1500 }, costUsd: { low: 0.0064, high: 0.0064 } });
  assert.equal(next.estimate.roundMs, null);
});

test("CS-TC4: a run that stops before a fan-out still reports what the earlier rounds took", async (t) => {
  const clock = movedClock(t);
  const base = metered("codex", "gpt-x", [{ ms: 40, usage: { totalTokens: 900 }, text: "**Verdict**: REQUEST_CHANGES\n- [ops] thin" }]);
  const codex = { ...base, async ask() { clock.add(600001); return base.ask(); } };
  const srv = buildServer({ providers: [codex], getConfig: () => priced({ consensus: { maxRounds: 9, maxWallMs: 600000 } }) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1430)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 1431);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1432);
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id: dp.opinions[0].criticalIssues[0].id, source: "codex", category: "ops", description: "thin", action: "accept" }] }, 1433);
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "thicker" }, 1434);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 1435);
  const out = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1436);
  assert.equal(out.stopReason, "budget-exhausted");
  assert.equal(out.spent.rounds, 1);
  assert.deepEqual(out.spent.voices, [{ source: "codex", model: "gpt-x", calls: 1, errors: 0, ms: 40, tokens: { input: null, cachedInput: null, output: null, total: 900 }, costUsd: null, unpriced: "no-split" }]);
  assert.ok(out.spent.reviewerMs >= 600001 && out.spent.wallMs >= out.spent.reviewerMs);
});

test("CS-TC5: with the debug log on, the first estimate starts from its consensus calls, read once", async () => {
  const dir = tmpDir();
  const logPath = path.join(dir, "debug.jsonl");
  const line = (e) => JSON.stringify({ event: "provider_result", tool: "consensus", provider: "codex", model: "gpt-x", ms: 100, isError: false, ...e }) + "\n";
  fs.writeFileSync(logPath, [
    line({ ms: 60000, usage: { totalTokens: 4000 } }),
    line({ ms: 90000, usage: { totalTokens: 7000 } }),
    line({ ms: 999000, isError: true }),
    line({ ms: 1, cached: true }),
    line({ ms: 2, tool: "ask-all" }),
    line({ ms: 3, event: "round" }),
    line({ ms: 4, model: "gpt-old" }),
    line({ ms: 5, provider: "grok" }),
    "not json\n",
  ].join(""));
  const cfg = priced({ debug: { enabled: true, path: logPath } });
  const srv = buildServer({ providers: [metered("codex", "gpt-x", [{ ms: 40 }])], getConfig: () => cfg });
  const first = await step(srv, { action: "init", prompt: "ship it" }, 1440);
  assert.deepEqual(first.estimate.voices, [{ source: "codex", model: "gpt-x", calls: 2, ms: { low: 60000, high: 90000 }, tokens: { low: 4000, high: 7000 }, costUsd: null, unpriced: "no-split" }]);
  assert.deepEqual(first.estimate.runMs, { low: 60000, high: 450000 });
  // The log is read once: this process's own calls are added in memory from then on.
  fs.appendFileSync(logPath, line({ ms: 500000 }));
  const again = await step(srv, { action: "init", prompt: "ship it" }, 1441);
  assert.equal(again.estimate.voices[0].calls, 2);

  // With the debug log off the file is not read.
  const off = buildServer({ providers: [metered("codex", "gpt-x", [{ ms: 40 }])], getConfig: () => priced({ debug: { enabled: false, path: logPath } }) });
  assert.equal((await step(off, { action: "init", prompt: "x" }, 1442)).estimate.voices[0].calls, 0);
  // A log that is not there yet leaves the estimate empty.
  const none = buildServer({ providers: [metered("codex", "gpt-x", [{ ms: 40 }])], getConfig: () => priced({ debug: { enabled: true, path: path.join(dir, "nope.jsonl") } }) });
  assert.equal((await step(none, { action: "init", prompt: "x" }, 1443)).estimate.voices[0].calls, 0);
});

test("CS-TC6: only the end of a long debug log is read for the estimate", async () => {
  const dir = tmpDir();
  const logPath = path.join(dir, "debug.jsonl");
  const line = (provider, ms) => JSON.stringify({ event: "provider_result", tool: "consensus", provider, model: "gpt-x", ms, isError: false, pad: "x".repeat(900) }) + "\n";
  // Three old codex calls, about 1 MiB of another voice's calls, then two recent codex calls:
  // the old ones lie before the 512 KiB that is read.
  fs.writeFileSync(logPath, line("codex", 900000).repeat(3) + line("grok", 1).repeat(1100) + line("codex", 60000) + line("codex", 90000));
  assert.ok(fs.statSync(logPath).size > 2 * 512 * 1024);
  const srv = buildServer({ providers: [metered("codex", "gpt-x", [{ ms: 40 }])], getConfig: () => priced({ debug: { enabled: true, path: logPath } }) });
  const init = await step(srv, { action: "init", prompt: "ship it" }, 1450);
  assert.deepEqual(init.estimate.voices, [{ source: "codex", model: "gpt-x", calls: 2, ms: { low: 60000, high: 90000 }, tokens: null, costUsd: null, unpriced: "no-split" }]);
});

test("CS-TC7: a failed call is not repeated inside a round, and the next round asks again", async () => {
  let n = 0;
  const flaky = { ...metered("gemini", "gem-x", [{ ms: 25 }]), async ask() {
    return n++ === 0
      ? { provider: "gemini", model: "gem-x", isError: true, errorKind: "empty", retryable: true, message: "stub", ms: 75 }
      : { provider: "gemini", model: "gem-x", isError: false, text: "**Verdict**: APPROVE", ms: 25, usage: GEM_USAGE };
  } };
  const srv = buildServer({ providers: [flaky], getConfig: () => priced() });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1500)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 1501);
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId: sid }, 1502)).opinions[0].isError, true);
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] }, 1504);
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "ship it" }, 1505);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 1506);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1507);
  assert.equal(dp.opinions[0].isError, false);
  assert.deepEqual(dp.spent.voices.map((/** @type {any} */ v) => [v.calls, v.errors, v.ms]), [[2, 1, 100]]);
  // The answer, not the failed attempt, is what the next estimate goes by.
  const next = await step(srv, { action: "init", prompt: "again" }, 1503);
  assert.deepEqual([next.estimate.voices[0].calls, next.estimate.voices[0].ms], [1, { low: 25, high: 25 }]);
});

test("CS-TC8: a voice with a preset and no model is matched to that preset's calls only", async () => {
  let preset = "a";
  const usage = { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 };
  const voice = { ...metered("grok", "", [{ ms: 40 }]), resolveSettings: () => ({ model: "", preset }),
    async ask() { return { provider: "grok", model: `@preset/${preset}`, isError: false, text: "**Verdict**: APPROVE", ms: 40, usage }; } };
  const cfg = { ...priced(), pricing: { "@preset/a": { inputPerMTok: 5, outputPerMTok: 10 }, "@preset/b": { inputPerMTok: 50, outputPerMTok: 100 } } };
  const srv = buildServer({ providers: [voice], getConfig: () => cfg });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1510)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 1511);
  await step(srv, { action: "dispatch_peers", sessionId: sid }, 1512);
  const same = await step(srv, { action: "init", prompt: "again" }, 1513);
  assert.deepEqual(same.estimate.voices, [{ source: "grok", model: "@preset/a", calls: 1, ms: { low: 40, high: 40 }, tokens: { low: 1200, high: 1200 }, costUsd: { low: 0.007, high: 0.007 } }]);
  preset = "@preset/b";
  const other = await step(srv, { action: "init", prompt: "again" }, 1514);
  assert.deepEqual(other.estimate.voices, [{ source: "grok", model: "@preset/b", ...NO_CALLS }]);
  assert.equal(other.estimate.costUsd, null);
  // The panel tool still shows what the config names: no model for this voice.
  const res = await srv.handle({ jsonrpc: "2.0", id: 1515, method: "tools/call", params: { name: "panel", arguments: { for: "consensus" } } });
  assert.equal(JSON.parse(res.result.content[0].text).models["grok"], null);
});

test("CS-TC9: only Codex goes by the model of its last call; another voice that loses its model starts over", async () => {
  let settings = { model: "a" };
  const usage = { promptTokens: 1000, completionTokens: 100, totalTokens: 1100 };
  const run = async (/** @type {string} */ name, /** @type {number} */ id) => {
    const voice = { ...metered(name, "", [{ ms: 40 }]), resolveSettings: () => settings,
      async ask() { return { provider: name, model: "a", isError: false, text: "**Verdict**: APPROVE", ms: 40, usage }; } };
    const srv = buildServer({ providers: [voice], getConfig: () => ({ ...priced({ consensus: { maxRounds: 3 } }), pricing: { a: { inputPerMTok: 2, outputPerMTok: 10 } } }) });
    const sid = (await step(srv, { action: "init", prompt: "ship it" }, id)).sessionId;
    await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, id + 1);
    await step(srv, { action: "dispatch_peers", sessionId: sid }, id + 2);
    return async () => (await step(srv, { action: "init", prompt: "again" }, id + 3)).estimate;
  };
  const known = { calls: 1, ms: { low: 40, high: 40 }, tokens: { low: 1100, high: 1100 }, costUsd: { low: 0.003, high: 0.003 } };
  // A record that names its model, then loses it: its calls will report no model, and the old model's figures are not its own.
  const delegate = await run("grok", 1520);
  assert.deepEqual((await delegate()).voices, [{ source: "grok", model: "a", ...known }]);
  settings = { model: "" };
  const unnamed = await delegate();
  assert.deepEqual(unnamed.voices, [{ source: "grok", model: null, ...NO_CALLS }]);
  assert.equal(unnamed.costUsd, null);
  // A model id is taken as written, whatever it looks like.
  settings = { model: "inherited / unknown" };
  assert.deepEqual((await delegate()).voices, [{ source: "grok", model: "inherited / unknown", ...NO_CALLS }]);
  settings = { model: "CLI inherited / unknown" };
  assert.deepEqual((await delegate()).voices, [{ source: "grok", model: "CLI inherited / unknown", ...NO_CALLS }]);
  // Codex with no model in the config runs the CLI's own: the estimate goes by what its last call reported.
  settings = { model: "CLI inherited / unknown" };
  const codex = await run("codex", 1530);
  const inherited = await codex();
  assert.deepEqual(inherited.voices, [{ source: "codex", model: "a", ...known }]);
  assert.deepEqual(inherited.costUsd, { low: 0.003, high: 0.009 });
  // A voice that answers under another id than the config names (Gemini through agy does) keeps its figures.
  settings = { model: "auto-gemini-3" };
  const alias = await run("grok", 1535);
  assert.deepEqual((await alias()).voices, [{ source: "grok", model: "a", ...known }]);
  settings = { model: "other" };
  assert.deepEqual((await alias()).voices, [{ source: "grok", model: "other", ...NO_CALLS }]);
  settings = { model: "CLI inherited / unknown" };
  // A second Codex voice (a `codex:<id>` record without a model) is Codex too.
  const base = { ...metered("codex", "", [{ ms: 40 }]), async ask() { return { provider: "codex", model: "a", isError: false, text: "**Verdict**: APPROVE", ms: 40, usage }; } };
  const srv = buildServer({ providers: [base], getConfig: () => ({ ...priced({ consensus: { maxRounds: 3 }, openrouter: { maxFanout: 3, models: [{ alias: "sol", provider: "codex", consensus: true }] } }), pricing: { a: { inputPerMTok: 2, outputPerMTok: 10 } } }) });
  const first = await step(srv, { action: "init", prompt: "ship it", voices: ["codex:sol"] }, 1540);
  await step(srv, { action: "record_blind", sessionId: first.sessionId, blindVerdict: "x" }, 1541);
  await step(srv, { action: "dispatch_peers", sessionId: first.sessionId }, 1542);
  assert.deepEqual((await step(srv, { action: "init", prompt: "again", voices: ["codex:sol"] }, 1543)).estimate.voices, [{ source: "codex:sol", model: "a", ...known }]);
});

test("CS-TC10: a call cut by the wall budget is an errored call in spent", async () => {
  const slow = { ...metered("codex", "gpt-x", [{ ms: 1 }]),
    ask: () => new Promise((resolve) => { setTimeout(() => resolve({ provider: "codex", model: "gpt-x", isError: false, text: "**Verdict**: APPROVE", ms: 600 }), 600).unref(); }) };
  const srv = buildServer({ providers: [slow], getConfig: () => priced({ consensus: { maxWallMs: 150 } }) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" }, 1550)).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "x" }, 1551);
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid }, 1552);
  assert.equal(dp.opinions[0].errorKind, "timeout");
  const { ms, ...voice } = dp.spent.voices[0];
  assert.deepEqual(voice, { source: "codex", model: "gpt-x", calls: 1, errors: 1, tokens: null, costUsd: null, unpriced: "no-calls" });
  assert.ok(ms > 0 && ms <= 300, `cut at the budget, got ${ms} ms`);
  assert.equal(dp.spent.costUsd, null);
  // A cut call is no basis for the next estimate.
  assert.deepEqual((await step(srv, { action: "init", prompt: "again" }, 1553)).estimate.voices, [{ source: "codex", model: "gpt-x", ...NO_CALLS }]);
});

test("CS-TC11: calls read from the debug log are matched by the configured model; only Codex without one goes by its last logged call", async () => {
  const dir = tmpDir();
  const logPath = path.join(dir, "debug.jsonl");
  const line = (/** @type {string} */ provider, /** @type {string} */ model, /** @type {number} */ ms) => JSON.stringify({ event: "provider_result", tool: "consensus", provider, model, ms, isError: false }) + "\n";
  fs.writeFileSync(logPath, line("codex", "gpt-old", 10) + line("codex", "gpt-new", 20) + line("codex:sol", "gpt-sol", 30) + line("grok", "a", 40) + line("gemini", "agy-settings-default", 50));
  const voice = (/** @type {string} */ name, /** @type {any} */ settings) => ({ ...metered(name, "", [{ ms: 1 }]), resolveSettings: () => settings });
  const cfg = priced({ debug: { enabled: true, path: logPath }, openrouter: { maxFanout: 5, models: [{ alias: "sol", provider: "codex", consensus: true }] } });
  const srv = buildServer({ providers: [voice("codex", { model: "CLI inherited / unknown" }), voice("grok", { model: "" }), voice("gemini", { model: "auto-gemini-3" })], getConfig: () => cfg });
  const est = (await step(srv, { action: "init", prompt: "ship it" }, 1560)).estimate;
  const by = Object.fromEntries(est.voices.map((/** @type {any} */ v) => [v.source, [v.model, v.calls, v.ms && v.ms.high]]));
  // Codex and a `codex:<id>` record leave the model to the CLI: the last logged call names it.
  assert.deepEqual(by.codex, ["gpt-new", 1, 20]);
  assert.deepEqual(by["codex:sol"], ["gpt-sol", 1, 30]);
  // A record without a model does not pick up a model from the log, and a configured model is matched as written.
  assert.deepEqual(by.grok, [null, 0, null]);
  assert.deepEqual(by.gemini, ["auto-gemini-3", 0, null]);
  // The panel tool shows no model for a voice whose model the CLI picks.
  const res = await srv.handle({ jsonrpc: "2.0", id: 1561, method: "tools/call", params: { name: "panel", arguments: { for: "consensus" } } });
  const models = JSON.parse(res.result.content[0].text).models;
  assert.deepEqual([models.codex, models["codex:sol"], models.grok, models.gemini], [null, null, null, "auto-gemini-3"]);
});

test("CS-TC12: a debug log path that is a named pipe with no writer does not hang init", { skip: process.platform === "win32" }, () => {
  const { spawnSync } = require("node:child_process");
  const fifo = path.join(tmpDir(), "pipe");
  if (spawnSync("mkfifo", [fifo]).status !== 0) return;
  const script = `
    const { buildServer } = require(${JSON.stringify(path.resolve(__dirname, "../server/mcp/index.js"))});
    const p = { name: "codex", isAvailable: () => true, capabilities: () => ({}), resolveSettings: () => ({ model: "gpt-x" }), ask: async () => ({ provider: "codex", model: "gpt-x", isError: false, text: "VERDICT: APPROVE", ms: 1 }) };
    const srv = buildServer({ providers: [p], getConfig: () => ({ version: 1, debug: { enabled: true, path: ${JSON.stringify(fifo)} } }) });
    srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: { action: "init", prompt: "ship it" } } })
      .then((res) => { const r = JSON.parse(res.result.content[0].text); process.exit(r.status === "await_blind" && r.estimate.roundMs === null ? 0 : 3); }, () => process.exit(4));`;
  const r = spawnSync(process.execPath, ["-e", script], { timeout: 10000 });
  assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal} ${r.stderr}`);
});

test("CS-FL1: a voice that answers for the first time in round 2 is asked for every blocker; the others are not", async () => {
  /** @type {Record<string,string[]>} */ const prompts = { codex: [], grok: [] };
  let codexCalls = 0;
  const codex = { ...reject("codex"), async ask(/** @type {any} */ req) {
    prompts.codex.push(req.prompt);
    return ++codexCalls === 1
      ? { provider: "codex", model: "m", isError: true, errorKind: "auth", retryable: false, message: "not logged in", ms: 1 }
      : { provider: "codex", model: "m", isError: false, text: "**Verdict**: REQUEST_CHANGES\n- [ops] needs work", ms: 1 };
  } };
  const grok = peer("grok", (p) => { prompts.grok.push(p); return "**Verdict**: REQUEST_CHANGES\n- [ops] needs work"; });
  const srv = buildServer({ providers: [codex, grok], getConfig: () => configCap(5) });
  const sid = (await step(srv, { action: "init", prompt: "ship it", decision: "ready?", bar: "a wrong result" }, 1600)).sessionId;
  const first = "This is your first review in this run: list every blocker you can find.";
  const late = "Raise a new blocker only if";
  const r1 = await runRound(srv, sid, 1601);
  assert.ok(r1.opinions.every((/** @type {any} */ o) => !("firstLook" in o)));
  assert.ok(!prompts.grok[0].includes(first) && !prompts.grok[0].includes(late));
  const r2 = await runRound(srv, sid, 1605);
  assert.ok(prompts.codex[1].indexOf(first) >= 0 && prompts.codex[1].indexOf(first) < prompts.codex[1].indexOf(late), prompts.codex[1].slice(0, 300));
  assert.ok(!prompts.grok[1].includes(first) && prompts.grok[1].includes(late));
  assert.deepEqual(r2.opinions.map((/** @type {any} */ o) => [o.source, o.firstLook === true]), [["codex", true], ["grok", false]]);
  // From its second answer on, the voice is like the others.
  const r3 = await runRound(srv, sid, 1609);
  assert.ok(!prompts.codex[2].includes(first) && prompts.codex[2].includes(late));
  assert.ok(r3.opinions.every((/** @type {any} */ o) => !("firstLook" in o)));
});

test("CS-FL2: when no voice answered in round 1, the first verdict of round 2 is a first look, and an error is not", async () => {
  /** @type {string[]} */ const grokPrompts = [];
  let grokCalls = 0;
  const failing = { provider: "x", model: "m", isError: true, errorKind: "auth", retryable: false, message: "not logged in", ms: 1 };
  const codex = { ...reject("codex"), async ask() { return { ...failing, provider: "codex" }; } };
  const grok = { ...reject("grok"), async ask(/** @type {any} */ req) {
    grokPrompts.push(req.prompt);
    return ++grokCalls === 1 ? { ...failing, provider: "grok" } : { provider: "grok", model: "m", isError: false, text: "**Verdict**: REQUEST_CHANGES\n- [ops] needs work", ms: 1 };
  } };
  const srv = buildServer({ providers: [codex, grok], getConfig: () => configCap(5) });
  const sid = (await step(srv, { action: "init", prompt: "ship it", decision: "ready?", bar: "a wrong result" }, 1620)).sessionId;
  const r1 = await runRound(srv, sid, 1621);
  assert.ok(r1.opinions.every((/** @type {any} */ o) => o.isError && !("firstLook" in o)));
  const r2 = await runRound(srv, sid, 1625);
  assert.deepEqual(r2.opinions.map((/** @type {any} */ o) => [o.source, o.isError, o.firstLook === true]), [["codex", true, false], ["grok", false, true]]);
  // The shared prompt still collects, so the voice needs no note.
  assert.ok(grokPrompts[1].includes("List every blocker you can find in this round.") && !grokPrompts[1].includes("This is your first review in this run") && !grokPrompts[1].includes("Raise a new blocker only if"));
});

async function progressRun(srv, maxRounds, budgetMs) {
  let id = 1, reviewerMs = 0;
  const init = await step(srv, { action: "init", prompt: "review this plan" }, id++);
  const { sessionId, estimate } = init;
  assert.equal(init.maxRounds, maxRounds);
  assert.equal(estimate.budgetMs, budgetMs);
  if (estimate.roundMs) assert.equal(estimate.runMs.high, estimate.roundMs.high * maxRounds);
  const expected = { raised: 0, accepted: 0, dismissed: 0, deferred: 0, conditions: 0, pending: 0 };
  const ruling = { accept: "accepted", dismiss: "dismissed", defer: "deferred", condition: "conditions" };
  async function send(action, args = {}, error) {
    const reply = await step(srv, { sessionId, action, ...args }, id++);
    assert.equal(reply.error, error, JSON.stringify(reply));
    if (error || action === "submit_revision") return reply;
    for (const opinion of reply.opinions || []) {
      expected.raised += opinion.criticalIssues.length;
      expected.pending += opinion.criticalIssues.length;
    }
    for (const decision of args.decisions || []) {
      expected[ruling[decision.action]]++;
      expected.pending--;
    }
    const { progress: p, progressLine, spent } = reply;
    assert.match(progressLine, /^Round /);
    assert.equal(p.maxRounds, maxRounds);
    assert.ok(p.round >= 1 && p.round <= maxRounds);
    assert.ok(progressLine.startsWith(`Round ${p.round} of ${maxRounds} `));
    assert.equal(p.round, reply.round ?? spent.rounds);
    assert.deepEqual(p.blockers, expected);
    const { raised, accepted, dismissed, deferred, conditions, pending } = p.blockers;
    assert.equal(raised, accepted + dismissed + deferred + conditions + pending);
    assert.ok(p.reviewerMs >= reviewerMs);
    reviewerMs = p.reviewerMs;
    if (spent) {
      assert.equal(p.reviewerMs, spent.reviewerMs);
      assert.equal(p.hostMs, spent.hostMs);
    }
    assert.equal(p.budgetMs, budgetMs);
    if (p.leftMs) {
      assert.ok(0 <= p.leftMs.low && p.leftMs.low <= p.leftMs.high);
      if (budgetMs !== null) assert.ok(p.leftMs.high <= Math.max(0, budgetMs - reviewerMs));
      if (p.round === 1 && estimate.runMs) assert.ok(p.leftMs.high <= estimate.runMs.high);
    }
    if (reply.status === "unresolved" || reply.status === "converged") assert.equal(p.leftMs, null);
    return reply;
  }
  return { send, estimate };
}

for (const maxRounds of [1, 2, 5]) {
  test(`progress: new blockers every round end at the dispatch limit of ${maxRounds}`, async (t) => {
    const clock = movedClock(t);
    let calls = 0;
    const reviewer = peer("codex", () => {
      clock.add(1000);
      return `VERDICT: REQUEST_CHANGES\n- [scope] missing case ${++calls}`;
    });
    const cfg = priced({ consensus: { maxRounds, maxWallMs: 60000 } });
    const { send } = await progressRun(buildServer({ providers: [reviewer], getConfig: () => cfg }), maxRounds, 60000);
    for (let round = 1; round <= maxRounds; round++) {
      const blind = await send("record_blind", { blindVerdict: "APPROVE" });
      assert.equal(blind.round, round);
      assert.equal(blind.progress.closing, round === maxRounds);
      assert.equal(blind.progress.blockers.accepted, round - 1);
      const panel = await send("dispatch_peers");
      assert.equal(panel.spent.rounds, round);
      assert.equal(panel.progress.blockers.pending, 1);
      assert.match(panel.progressLine, /GPT asked for changes: 1 problem that must be fixed/);
      const [issue] = panel.opinions[0].criticalIssues;
      assert.equal(issue.description, `missing case ${round}`);
      const adj = await send("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [{ id: issue.id, action: "accept" }] });
      assert.equal(adj.progress.blockers.accepted, round);
      assert.match(adj.progressLine, round === maxRounds ? /1 problem still open/ : /Claude agreed with 1 and is fixing the plan/);
      if (round === maxRounds) {
        assert.equal(adj.status, "unresolved");
        assert.equal(adj.stopReason, "closing-round");
        assert.equal(adj.spent.rounds, maxRounds);
      } else {
        assert.equal(adj.status, "await_revision");
        const revision = await send("submit_revision", { revisedPlan: `covered cases through ${round}` });
        assert.equal(revision.round, round + 1);
      }
    }
    for (const action of ["submit_revision", "record_blind", "dispatch_peers", "submit_adjudication"]) {
      await send(action, {}, "session-expired");
    }
    assert.equal(calls, maxRounds);
  });
}

test("progress: persistent errors trip the circuit without another reviewer call", async () => {
  const { CIRCUIT_BREAK_AFTER } = require("../core/consensus-loop.js");
  const reviewer = deadPeer("codex");
  const srv = buildServer({ providers: [reviewer], getConfig: () => budget(60000) });
  const { send } = await progressRun(srv, 9, 60000);
  for (let round = 1; round <= CIRCUIT_BREAK_AFTER; round++) {
    await send("record_blind", { blindVerdict: "APPROVE" });
    const panel = await send("dispatch_peers");
    assert.equal(panel.opinions[0].isError, true);
    assert.equal(panel.progress.leftMs, null);
    await send("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [] });
    await send("submit_revision", { revisedPlan: `attempt ${round}` });
  }
  await send("record_blind", { blindVerdict: "APPROVE" });
  const stop = await send("dispatch_peers");
  assert.equal(stop.status, "unresolved");
  assert.equal(stop.stopReason, "all-providers-circuit-broken");
  assert.equal(stop.spent.rounds, CIRCUIT_BREAK_AFTER);
  await send("dispatch_peers", {}, "session-expired");
  assert.equal(reviewer.calls, CIRCUIT_BREAK_AFTER);
});

test("progress: repeated and premature actions preserve the round, panel and rulings", async () => {
  const reviewer = metered("codex", "gpt-x", [
    { ms: 30000 },
    { ms: 20000, text: "VERDICT: REQUEST_CHANGES\n- [ops] first\n- [scope] second\n- [scope] third" },
    { ms: 20000, text: "VERDICT: APPROVE\n- [ops] CONDITION: test before rollout" },
  ]);
  const cfg = priced({ consensus: { maxRounds: 5, maxWallMs: 60000 } });
  const srv = buildServer({ providers: [reviewer], getConfig: () => cfg });
  const warm = await progressRun(srv, 5, 60000);
  await warm.send("record_blind", { blindVerdict: "APPROVE" });
  const first = await warm.send("dispatch_peers");
  assert.equal(first.progress.leftMs.high, 60000 - first.spent.reviewerMs);
  await warm.send("submit_adjudication", { verdict: "APPROVE" });

  const { send, estimate } = await progressRun(srv, 5, 60000);
  assert.deepEqual(estimate.runMs, { low: 30000, high: 150000 });
  const wrong = "unexpected-action-for-status";
  const blind = await send("record_blind", { blindVerdict: "APPROVE" });
  assert.deepEqual(blind.progress.leftMs, { low: 30000, high: 60000 });
  await send("record_blind", { blindVerdict: "REJECT" }, wrong);
  const panel = await send("dispatch_peers");
  assert.equal(panel.round, 1);
  assert.equal(panel.progress.blockers.pending, 3);
  await send("submit_revision", { revisedPlan: "too soon", closing: true }, wrong);
  const decisions = panel.opinions[0].criticalIssues.map(({ id }, i) => ({
    id, action: ["accept", "dismiss", "defer"][i], reason: ["needed", "already covered", "later"][i],
  }));
  const adj = await send("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions });
  assert.equal(adj.round, 1);
  assert.equal(adj.progress.reviewerMs, panel.progress.reviewerMs);
  assert.match(adj.progressLine, /Claude agreed with 1, rejected 1, postponed 1 and is fixing the plan/);
  const revision = await send("submit_revision", { revisedPlan: "covered first", closing: true });
  assert.equal(revision.round, 2);
  const closing = await send("record_blind", { blindVerdict: "APPROVE" });
  assert.equal(closing.progress.leftMs.high, 30000);
  assert.equal(closing.progress.closing, true);
  const last = await send("dispatch_peers");
  assert.equal(last.spent.rounds, 2);
  assert.equal(last.progress.leftMs, null);
  const id = last.opinions[0].criticalIssues[0].id;
  const end = await send("submit_adjudication", { verdict: "APPROVE", decisions: [{ id, action: "condition" }] });
  assert.equal(end.status, "converged");
  assert.match(end.progressLine, /Done: GPT and Claude agree after 2 rounds with 1 condition/);
});

test("progress: a slow first review cannot inflate the initial estimate", async () => {
  const reviewer = metered("codex", "gpt-x", [{ ms: 2000 }, { ms: 12000 }]);
  const srv = buildServer({ providers: [reviewer], getConfig: () => configCap(5) });
  const warm = await progressRun(srv, 5, null);
  await warm.send("record_blind", { blindVerdict: "APPROVE" });
  await warm.send("dispatch_peers");
  await warm.send("submit_adjudication", { verdict: "APPROVE" });

  const { send, estimate } = await progressRun(srv, 5, null);
  const blind = await send("record_blind", { blindVerdict: "APPROVE" });
  assert.deepEqual(blind.progress.leftMs, estimate.runMs);
  const panel = await send("dispatch_peers");
  assert.deepEqual(panel.progress.leftMs, { low: 2000, high: 8000 });
  await send("submit_adjudication", { verdict: "APPROVE" });
});

test("init advertises the optional host and stores a bounded one-line display name", async () => {
  const srv = buildServer({ providers: [approve("codex")], getConfig: () => config });
  const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const schema = res.result.tools.find(t => t.name === "consensus-step").inputSchema;
  assert.equal(schema.properties.host.type, "string");
  assert.equal(schema.properties.host.maxLength, 40);
  assert.ok(!schema.required.includes("host"));
  let id = 2;
  for (const host of [undefined, "", "   ", 3, "a".repeat(41), "Claude\nOpus", "bad\x00name", "bad\u2028line", "  Claude Fable 5.2  "]) {
    const expected = host === "  Claude Fable 5.2  " ? "Claude Fable 5.2" : "Claude";
    const init = await step(srv, { action: "init", prompt: "plan", host }, id++);
    assert.deepEqual(init.estimateLines, [
      `Consensus review: GPT checks the plan; ${expected} fixes what it finds.`,
      "No timing data for GPT yet. Up to 5 rounds.",
    ]);
    assert.equal(init.estimateLine, init.estimateLines.join(" "));
    assert.equal(init.progressLines, undefined);
    const blind = await step(srv, { action: "record_blind", sessionId: init.sessionId, blindVerdict: "APPROVE" }, id++);
    assert.equal(blind.progress.host, expected);
    assert.equal(blind.progressLines[0], "Round 1 of 5 ■□□□□  Sending the plan to GPT for review (no timing data yet)…");
  }
});

test("the printed lines follow a two-round review from estimate through revision to agreement", async t => {
  const host = "Claude Opus 5.5";
  const model = "gpt-6.3-astra";
  let now = Date.now();
  const real = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = real; });
  const reviewer = metered("codex", model, [
    { ms: 32000 }, { ms: 180000 }, { ms: 125000, text: "VERDICT: REQUEST_CHANGES\n- [ops] add rollback" }, { ms: 105000 },
  ]);
  const ask = reviewer.ask;
  reviewer.ask = async () => {
    const reply = await ask();
    now += reply.ms;
    return reply;
  };
  const srv = buildServer({ providers: [reviewer, approve("gemini")], getConfig: () => priced({ consensus: { maxRounds: 5, maxWallMs: 1800000 } }) });
  let id = 1;
  const init = () => step(srv, { action: "init", prompt: "plan", voices: ["codex"], host }, id++);
  for (let i = 0; i < 2; i++) {
    const { sessionId } = await init();
    await step(srv, { action: "record_blind", sessionId, blindVerdict: "APPROVE" }, id++);
    await step(srv, { action: "dispatch_peers", sessionId }, id++);
    await step(srv, { action: "submit_adjudication", sessionId, verdict: "APPROVE" }, id++);
  }
  const first = await init();
  assert.deepEqual(first.estimateLines, [
    "Consensus review: GPT (gpt-6.3-astra) checks the plan; Claude Opus 5.5 fixes what it finds.",
    "Expect 1 to 5 rounds of 32s–3m each, at most 15 minutes. Hard stop at 30 minutes. Cost: not priced (no price set for gpt-6.3-astra).",
  ]);
  assert.equal(first.estimateLine, first.estimateLines.join(" "));
  const send = async (action, args = {}) => {
    const reply = await step(srv, { action, sessionId: first.sessionId, ...args }, id++);
    assert.equal(reply.estimateLines, undefined);
    if (action === "submit_revision") assert.equal(reply.progressLines, undefined);
    else {
      assert.equal(reply.progressLine, reply.progressLines.join(" "));
      assert.equal(reply.progressLines.length, 2);
      assert.match(reply.say, /^\*\*[⚐⚑][→✓] [^*]+\*\*/);
      assert.equal(reply.card, undefined);
      assert.equal(reply.progressLines[1].indexOf("Time:"), 20);
    }
    return reply;
  };
  const blind = () => send("record_blind", { blindVerdict: "APPROVE" });
  const r1 = "Round 1 of 5 ■□□□□  ", r2 = "Round 2 of 5 ■■□□□  ";
  now += 25000;
  assert.equal((await blind()).progressLines[0], r1 + "Sending the plan to GPT for review (usually 32s–3m)…");
  const changes = await send("dispatch_peers");
  assert.equal(changes.progressLines[0], r1 + "GPT asked for changes: 1 problem that must be fixed before it says yes. Claude Opus 5.5 is deciding on it.");
  const decisions = [{ id: changes.opinions[0].criticalIssues[0].id, action: "accept" }];
  const adj = await send("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions });
  assert.equal(adj.progressLines[0], r1 + "Claude Opus 5.5 agreed with 1 and is fixing the plan. Next: GPT checks the fix.");
  assert.equal(adj.progressLines[1].trim(), "Time: GPT 2m 05s, Claude Opus 5.5 25s. At most 12 minutes more if it goes all 5 rounds; hard stop at 30 minutes.");
  now += 35000;
  await send("submit_revision", { revisedPlan: "plan with rollback" });
  assert.equal((await blind()).progressLines[0], r2 + "Sending the plan to GPT for review (usually 32s–3m)…");
  assert.equal((await send("dispatch_peers")).progressLines[0], r2 + "GPT approved.");
  const end = await send("submit_adjudication", { verdict: "APPROVE" });
  assert.equal(end.progressLines[0], r2 + "Done: GPT and Claude Opus 5.5 agree after 2 rounds.");
  assert.equal(end.progressLines[1].trim(), "Time: GPT 3m 50s, Claude Opus 5.5 1m in total.");
  assert.match(end.say, /^\*\*⚐✓ GPT and I agree\.\*\*\n[^]*\n- GPT raised 1 point in 2 rounds\. I fixed it\.\n- This review is for guidance only\.$/);
});

test("terminal dispatch and closing adjudication print the actual stop reason and open count", async () => {
  const empty = buildServer({ providers: [], getConfig: () => config });
  const init = await step(empty, { action: "init", prompt: "plan" }, 1);
  const stopped = await runRound(empty, init.sessionId, 2);
  assert.equal(stopped.progress.stopReason, "no-providers");
  assert.equal(stopped.progressLines[0], "Round 1 of 5 ■□□□□  Stopped: no reviewer could answer.");
  assert.equal(stopped.progressLine, stopped.progressLines.join(" "));

  const srv = buildServer({ providers: [reject("codex")], getConfig: () => configCap(1) });
  const { sessionId } = await step(srv, { action: "init", prompt: "plan" }, 4);
  await step(srv, { action: "record_blind", sessionId, blindVerdict: "APPROVE" }, 5);
  const panel = await step(srv, { action: "dispatch_peers", sessionId }, 6);
  const end = await step(srv, { action: "submit_adjudication", sessionId, verdict: "REQUEST_CHANGES", decisions: [
    { id: panel.opinions[0].criticalIssues[0].id, action: "accept" },
    { source: "host", description: "extra check", action: "dismiss", reason: "already covered" },
  ] }, 7);
  assert.equal(end.progress.openProblems, end.openBlockers.length);
  assert.equal(end.progressLines[0], "Round 1 of 1 (last round) ■  Done without agreement after 1 round: 1 problem still open.");
  assert.match(end.say, /^\*\*⚑! 1 point is still open\.\*\*\n\n- [^\n]+ {2}\n {2}I agree, and it is not fixed yet\.\n- This review is for guidance only\.$/);
  assert.match(stopped.say, /^\*\*⚐× No reply from the reviewer in two rounds\.\*\*/);
});

/** @param {{why:string}} state */
function configServer(state) {
  let calls = 0;
  const codex = peer("codex", () => { calls++; return "**Verdict**: APPROVE"; });
  const srv = buildServer({ providers: [codex], getConfig: () => (state.why ? { providers: {} } : config), getConfigError: () => state.why || null });
  return { srv, calls: () => calls };
}

test("CS-CONFIG: while the settings file cannot be read, no reviewer is called and a started run survives", async () => {
  const state = { why: "" };
  const { srv, calls } = configServer(state);
  const { sessionId } = await step(srv, { action: "init", prompt: "ship it" }, 1);
  await step(srv, { action: "record_blind", sessionId, blindVerdict: "APPROVE" }, 2);

  state.why = "JSON parse failed: Unexpected token }";
  const refused = await step(srv, { action: "init", prompt: "ship it" }, 3);
  assert.equal(refused.error, "config-invalid");
  assert.match(refused.note, /Unexpected token/);
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId }, 4)).error, "config-invalid");
  assert.equal(calls(), 0);

  state.why = "";
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId }, 6)).status, "await_adjudication");
  assert.equal(calls(), 1);
  state.why = "broken again";
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId }, 7)).repeated, true);
});

test("CS-CONFIG-2: a file repaired after a broken start needs a reconnect, because models are read once", async () => {
  const state = { why: "JSON parse failed: Unexpected token }" };
  const { srv, calls } = configServer(state);
  assert.match((await step(srv, { action: "init", prompt: "ship it" }, 1)).note, /Unexpected token.*reconnected/);
  state.why = "";
  const repaired = await step(srv, { action: "init", prompt: "ship it" }, 2);
  assert.equal(repaired.error, "config-invalid");
  assert.match(repaired.note, /reconnect the server/);
  assert.equal(calls(), 0);
});
