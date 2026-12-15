"use strict";
const { frameReply } = require("./_helpers.js");
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { buildServer } = require("../server/mcp/index.js");
const { PROMPTS } = require("../core/prompts/index.js");
const { parseStructuredReview } = require("../core/review-schema.js");
const { readSession } = require("../core/sessions.js");

const hash = s => createHash("sha256").update(s).digest("hex");
const keys = ["correctness", "security", "dataLoss", "rollback", "failureModes", "operability"];
const coverage = Object.fromEntries(keys.map(key => [key, { status: "checked", detail: "inspected " + key }]));
const v1 = { verdict: "APPROVE", blockers: [], notes: [], needs: [] };
const approve = { ...v1, assumptions: [], residualRisks: [], challenge: "None found after checking the plan.", coverage, settled: [], frame: { ok: true, reason: "sufficient" } };
const frame = { decision: "Deploy?", bar: "No downtime", outOfScope: "cost", requiredChecks: ["dry run", "smoke test"] };
const answer = (id, agree = true) => ({ id, agree, reason: agree ? "verified" : "still fails on retry" });
const agree = (...ids) => ({ settled: ids.map(id => answer(id)) });
const dismiss = id => ({ id, action: "dismiss", reason: "guard exists", evidence: "checked app:7" });
const risk = { id: "R1-k1", action: "noted", reason: "confined to staging" };
const issue = { category: "ops", text: "bad restart", condition: false, impact: { security: false, dataLoss: false, irreversible: false } };

function directory(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "review-"));
  const prev = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cwd;
  fs.writeFileSync(path.join(cwd, "app"), "before");
  t.after(() => {
    if (prev === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prev;
    fs.rmSync(cwd, { force: true, recursive: true });
  });
  return { cwd, files: [{ path: "app" }] };
}

beforeEach(t => { directory(t); });

async function start(scripts, init = {}, maxRounds = 4, sessionsDir) {
  const calls = {};
  const providers = Object.entries(scripts).map(([name, replies]) => {
    calls[name] = [];
    return {
      name, structuredReplies: true, health: async () => ({ ok: true }), capabilities: { walksFilesystem: true },
      async ask(req) {
        if (req.framePass) return frameReply(name);
        const reply = replies[calls[name].length];
        calls[name].push(req);
        return { provider: name, ms: 1, model: "stub", isError: false,
          text: JSON.stringify(init.mode === "advisory" ? v1 : { ...approve, ...reply }) };
      },
    };
  });
  const server = buildServer({ providers, sessionsDir, getConfig: () => ({
    providers: {}, orientation: { enabled: false }, sessions: { persist: !!sessionsDir },
    consensus: { quorumFloor: 1, maxRounds, strictFromRound: 2 },
  }) });
  let sessionId;
  async function step(action, args) {
    const res = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "consensus-step", arguments: { action, sessionId, ...args } } });
    return JSON.parse(res.result.content[0].text);
  }
  const initial = await step("init", { cwd: process.env.XDG_CACHE_HOME, mode: "signoff", userRequest: "Review v1", prompt: "v1", ...frame, ...init });
  sessionId = initial.sessionId;
  async function dispatch(blindVerdict = "VERDICT: APPROVE") {
    assert.equal((await step("record_blind", { blindVerdict })).status, "await_peers");
    const out = await step("dispatch_peers");
    assert.equal(out.status, "await_adjudication", JSON.stringify(out));
    return out;
  }
  const rule = async (decisions = [], riskDecisions = [], verdict = "APPROVE") => {
    const out = await step("submit_adjudication", { decisions, riskDecisions, verdict });
    return out.status === "await_fresh" ? step("dispatch_fresh") : out;
  };
  async function revise(revisedPlan = "v1", extra = {}) {
    const out = await step("submit_revision", { revisedPlan, ...extra });
    assert.equal(out.status, "await_blind", JSON.stringify(out));
  }
  return { initial, calls, step, dispatch, rule, revise };
}

test("signoff rejects unknown and inherited experts and missing, invalid or oversized frames", async () => {
  for (const expert of ["bogus", "__proto__", "constructor", "arbiter", "", null]) {
    assert.equal((await start({}, { expert })).initial.error, "expert-unknown");
  }
  for (const patch of [{ decision: undefined }, { bar: " " }, { requiredChecks: undefined }, { requiredChecks: [] },
    { requiredChecks: ["x", "  "] }, { requiredChecks: [1] }, { decisionClass: "prod" }, { frameConfirmed: "yes" }]) {
    assert.equal((await start({}, patch)).initial.error, "frame-incomplete");
  }
  const long = "a".repeat(2001);
  for (const patch of [{ decision: long }, { bar: long }, { outOfScope: long }, { requiredChecks: [long] }]) {
    assert.equal((await start({}, patch)).initial.error, "frame-too-long");
  }
});

test("every persona gets the checklist and the report hashes the actual developer instructions", async t => {
  const files = directory(t);
  const dir = path.join(files.cwd, "sessions");
  for (const expert of [undefined, "code-reviewer"]) {
    const s = await start({ codex: [] }, { expert, ...files }, 1, dir);
    await s.dispatch();
    const req = s.calls.codex[0];
    const end = await s.rule();
    assert.equal(end.persona, expert ?? "signoff-reviewer");
    assert.equal(req.developerInstructions, PROMPTS[end.persona]);
    assert.equal(end.personaHash, hash(req.developerInstructions));
    assert.equal(end.frame.decisionClass, "other");
    assert.equal(end.confidence, "medium");
    assert.equal(end.signedOff, false);
    assert.equal(end.converged, true);
    assert.equal(end.coverage[0].source, "codex");
    assert.deepEqual(end.coverage[0].coverage, coverage);
    for (const key of keys) {
      assert.ok(req.prompt.includes(key));
      assert.ok(end.finalReport.includes("| codex | " + key + " | checked | inspected " + key));
    }
    for (const text of [end.persona, end.personaHash, "not reviewed", "cost", frame.decision, frame.bar, "host-reported", "engine-verified"]) {
      assert.ok(end.finalReport.includes(text), text);
    }
    assert.ok(end.finalReport.endsWith("A review is not an executed check. Still required before the step: dry run, smoke test"));
    const saved = readSession(end.sessionId, { dir });
    assert.equal(saved.personaHash, end.personaHash);
    assert.deepEqual(saved.frameConfirmation, end.frameConfirmation);
  }
});

test("strict v2 rejects missing, extra or malformed assessment fields before counting a vote", async () => {
  const { security, ...missing } = coverage;
  for (const patch of [{ coverage: undefined }, { coverage: missing }, { coverage: { ...coverage, extra: security } },
    { coverage: { ...coverage, security: { ...security, detail: " " } } },
    { coverage: { ...coverage, security: { ...security, status: "yes" } } },
    { coverage: { ...coverage, security: { ...security, extra: true } } }, { settled: undefined },
    { settled: [answer("a"), answer("a", false)] }, { settled: [{ ...answer("a"), agree: 1 }] },
    { frame: undefined }, { frame: { ok: "no", reason: "x" } }, { frame: { ok: false, reason: "" } }]) {
    assert.equal(parseStructuredReview(JSON.stringify({ ...approve, ...patch }), "signoff"), null);
  }
  const s = await start({ codex: [{ coverage: missing }] }, {}, 1);
  assert.equal((await s.dispatch()).opinions[0].invalidReply, true);
  assert.equal((await s.rule()).signedOff, false);
});

test("coverage and unknown checks independently cap confidence with files", async t => {
  const files = directory(t);
  const limited = { coverage: { ...coverage, rollback: { status: "could-not-check", detail: "no archive" },
    dataLoss: { status: "not-applicable", detail: "stateless" } } };
  for (const [reply, checks, label] of [[limited, ["run"], "low"], [{}, ["run", "unknown: pending"], "low"], [{}, ["run"], "high"]]) {
    const s = await start({ codex: [limited], gemini: [reply] }, { ...files, requiredChecks: checks });
    await s.dispatch();
    const end = await s.rule();
    assert.equal(end.confidence, label);
    assert.deepEqual(end.notChecked, reply === limited ? ["dataLoss", "rollback"] : []);
    if (reply === limited) assert.match(end.finalReport, /Not checked.*dataLoss, rollback/);
  }
});

test("owner confirmation binds the frame but cannot certify any decision class", async () => {
  for (const decisionClass of ["design", "other", "infrastructure", "security", "data"]) {
    for (const frameConfirmed of [false, true]) {
      const s = await start({ codex: [] }, { decisionClass, frameConfirmed });
      await s.dispatch();
      const end = await s.rule();
      assert.equal(end.status, "converged");
      assert.equal(end.converged, true);
      assert.equal(end.signedOff, false);
      assert.deepEqual(end.frameConfirmation, { confirmed: frameConfirmed, frameHash: hash(JSON.stringify(Object.values(frame))) });
      assert.ok(end.missing.includes("scope-signature"));
      assert.match(end.finalReport, /CONVERGED \(not signed off: .*scope-signature/);
      assert.equal((await s.rule()).error, "session-expired");
    }
  }
});

test("frame rejection remains an ambiguity blocker under the stop rule", async () => {
  const s = await start({ codex: [{}, { frame: { ok: false, reason: "no recovery test" } }] });
  await s.dispatch();
  await s.rule([], [], "REQUEST_CHANGES");
  await s.revise();
  const d = await s.dispatch();
  assert.deepEqual(d.opinions[0].criticalIssues, [{ id: "R2-1", category: "ambiguity", description: "Frame: no recovery test" }]);
  assert.equal(d.opinions[0].countsAs, "REQUEST_CHANGES");
  assert.equal((await s.rule()).error, "adjudication-incomplete");
});

test("every voice settles every ruling, including host blockers and noted risks, without pre-approving future ids", async () => {
  const ids = ["R1-1", "R1-2", "R1-3", risk.id];
  const s = await start({
    codex: [{ blockers: [issue, issue], residualRisks: ["slow"], ...agree(...ids) }, agree(...ids)],
    gemini: [{}, agree("R1-1", "R1-2"), agree("R1-3", risk.id, "unknown")],
  });
  await s.dispatch("VERDICT: REJECT\n- [ops] check later");
  const a = await s.rule([{ id: ids[0], action: "accept", reason: "real issue" }, dismiss(ids[1]),
    { id: ids[2], action: "defer", reason: "before rollout", evidence: "unchecked: offline" }], [risk]);
  assert.deepEqual(a.unacknowledged, ids);
  await s.revise("v2", { answers: [{ id: ids[0], change: "new retry" }], diffSummary: "changed retry" });
  const partial = await s.dispatch();
  assert.deepEqual(partial.opinions[1].missingSettlements, ["R1-3", risk.id]);
  assert.deepEqual((await s.rule()).unacknowledged, ["R1-3", risk.id]);
  await s.revise("v2");
  await s.dispatch();
  assert.match(s.calls.codex[2].prompt, /acknowledgement in settled: none/);
  assert.match(s.calls.gemini[2].prompt, /acknowledgement in settled: R1-3, R1-k1/);
  const end = await s.rule();
  assert.equal(end.converged, true);
  assert.ok(end.missing.includes("noDeferrals"));
  assert.ok(end.acknowledgements.some(a => a.ignored && a.id === "unknown"));
  for (const text of ["real issue", "guard exists", "checked app:7", "before rollout", "new retry", "changed retry", risk.reason]) {
    for (const output of [s.calls.codex[1].prompt, end.finalReport]) {
      assert.ok(output.split("\n").some(line => line.includes("host assertion") && line.includes(text)), text);
    }
  }
});

test("disagreement reopens a blocker or noted risk under its original id and resets all votes on that ruling", async () => {
  for (const id of ["R1-1", risk.id]) {
    const first = id === risk.id ? { residualRisks: ["restart"] } : { blockers: [issue] };
    const s = await start({ codex: [first, agree(id)], gemini: [{}, { settled: [answer(id, false)] }, agree(id)] }, {}, 3);
    await s.dispatch();
    await s.rule(id === risk.id ? [] : [dismiss(id)], id === risk.id ? [risk] : []);
    await s.revise();
    const d = await s.dispatch();
    assert.equal(d.ledger.length, 1);
    const [entry] = d.ledger;
    assert.deepEqual([entry.id, entry.round, entry.action], [id, 2, null]);
    assert.match(entry.description, /still fails on retry/);
    assert.equal(d.opinions[1].countsAs, "REQUEST_CHANGES");
    assert.deepEqual((await s.rule()).ids, [id]);
    await s.rule([dismiss(id)]);
    await s.revise();
    await s.dispatch();
    const end = await s.rule();
    assert.equal(end.stopReason, "unacknowledged");
    assert.deepEqual(end.unacknowledged, [id]);
  }
});

test("plan and dispatch-time material changes separately invalidate acknowledgements at closing", async t => {
  const files = directory(t);
  for (const change of ["plan", "material", "reverted"]) {
    const file = path.join(files.cwd, "app");
    fs.writeFileSync(file, "before");
    const s = await start({ codex: [{ blockers: [issue] }, agree("R1-1")] }, files, 3);
    await s.dispatch();
    await s.rule([dismiss("R1-1")]);
    await s.revise();
    const d = await s.dispatch();
    assert.deepEqual((await s.rule([], [], "REQUEST_CHANGES")).unacknowledged, []);
    if (change === "reverted") fs.writeFileSync(file, "intermediate");
    await s.revise(change === "plan" ? "v2" : "v1");
    if (change === "material") fs.writeFileSync(file, "after");
    if (change === "reverted") fs.writeFileSync(file, "before");
    await s.dispatch();
    assert.match(s.calls.codex[2].prompt, /acknowledgement in settled: R1-1/);
    const end = await s.rule();
    assert.deepEqual([end.status, end.signedOff, end.stopReason], ["unresolved", false, "unacknowledged"]);
    assert.deepEqual(end.unacknowledged, ["R1-1"]);
    assert.match(end.finalReport, /Unacknowledged.*R1-1/);
    assert.deepEqual(end.openBlockers.map(e => e.id), end.unacknowledged);
    const [ack] = end.acknowledgements;
    assert.equal(ack.planVersion, 1);
    assert.equal(ack.materialHash, d.materialHash);
    assert.equal(ack.materialHash === end.materialHash, change !== "material");
    assert.equal(end.planVersion, change === "plan" ? 2 : 1);
  }
});

test("a closing ruling cannot sign off without another review and early stops carry signedOff", async () => {
  const s = await start({ codex: [{ residualRisks: ["risk"] }] }, { decisionClass: "data" }, 1);
  await s.dispatch();
  const end = await s.rule([], [risk]);
  assert.equal(end.status, "unresolved");
  assert.equal(end.stopReason, "unacknowledged");
  assert.deepEqual(end.unacknowledged, [risk.id]);
  assert.equal(end.signedOff, false);
  const empty = await start({});
  await empty.step("record_blind", { blindVerdict: "VERDICT: APPROVE" });
  const early = await empty.step("dispatch_peers");
  assert.equal(early.stopReason, "no-providers");
  assert.equal(early.signedOff, false);
  assert.ok(early.finalReport.endsWith("dry run, smoke test"));
});

test("advisory still permits unknown experts, optional frames and v1 approvals", async () => {
  const s = await start({ codex: [] }, { mode: "advisory", expert: "unknown", decision: undefined, bar: undefined, requiredChecks: undefined });
  await s.dispatch("blind");
  const req = s.calls.codex[0];
  assert.equal(req.developerInstructions, undefined);
  assert.doesNotMatch(req.prompt, /coverage|settled:|Required checks|signoff/);
  const end = await s.rule();
  assert.equal(end.converged, true);
  for (const key of ["frameConfirmation", "coverage", "signedOff", "personaHash", "unacknowledged"]) assert.ok(!(key in end));
});

test("a restated risk ruled duplicate at closing still needs its own acknowledgement", async () => {
  const s = await start({ codex: [{ residualRisks: ["slow restart"] }, { residualRisks: ["slow restart, again"], ...agree(risk.id) }] }, {}, 2);
  await s.dispatch();
  assert.deepEqual((await s.rule([], [risk])).unacknowledged, [risk.id]);
  await s.revise();
  const d = await s.dispatch();
  assert.equal(d.closing, true);
  assert.deepEqual(d.risks.filter(r => !r.action).map(r => r.id), ["R2-k1"]);
  assert.match(s.calls.codex[1].prompt, /Do not repeat a risk that already has a ruling/);
  const end = await s.rule([], [{ id: "R2-k1", action: "duplicate", of: risk.id, reason: "same as the noted restart risk" }]);
  assert.equal(end.converged, false);
  assert.equal(end.stopReason, "unacknowledged");
  assert.deepEqual(end.unacknowledged, ["R2-k1"]);
  assert.match(end.finalReport, /R2-k1 codex \(residualRisk\): slow restart, again -> duplicate of R1-k1/);
});

test("a duplicate ruling must name another noted risk, possibly ruled in the same adjudication", async () => {
  for (const [of, ok] of [["R9-k9", false], ["R1-k2", false], [undefined, false], ["R1-k1", true]]) {
    const s = await start({ codex: [{ residualRisks: ["a", "b"] }] });
    await s.dispatch();
    const out = await s.rule([], [risk, { id: "R1-k2", action: "duplicate", of, reason: "same as a" }]);
    if (ok) assert.deepEqual(out.unacknowledged, [risk.id, "R1-k2"]);
    else assert.equal(out.error, "adjudication-incomplete", String(of));
  }
  const promoted = await start({ codex: [{ residualRisks: ["a", "b"] }] });
  await promoted.dispatch();
  const out = await promoted.rule([], [{ id: risk.id, action: "blocker", reason: "must fix" }, { id: "R1-k2", action: "duplicate", of: risk.id, reason: "same" }], "REQUEST_CHANGES");
  assert.equal(out.error, "adjudication-incomplete");
});

test("Gemini gets the review schema without length limits, and the reply is still held to them", async () => {
  const { reviewResponseFormat } = require("../core/review-schema.js");
  const { makeGeminiApiProvider } = require("../core/providers/gemini.js");
  const req = { reviewMode: "signoff" };
  assert.match(JSON.stringify(reviewResponseFormat(req)), /maxLength|maxItems/);
  assert.deepEqual(reviewResponseFormat({ reviewMode: "advisory" }, { lean: true }), reviewResponseFormat({ reviewMode: "advisory" }));
  const lean = JSON.stringify(reviewResponseFormat(req, { lean: true }));
  assert.doesNotMatch(lean, /maxLength|minLength|maxItems|minItems|"\$id"|"title"/);
  assert.match(lean, /"additionalProperties":false/);
  const sent = [];
  const real = require("../server/openrouter/index.js");
  const bridge = { ...real, callOpenRouter: async a => { sent.push(a.response_format); return { text: JSON.stringify(approve), usage: null, model: "g" }; } };
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test";
  try {
    await makeGeminiApiProvider({ bridge }).ask({ prompt: "x", context: "consensus", structuredReview: true, reviewMode: "signoff", retain: false });
  } finally {
    if (prev === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prev;
  }
  assert.equal(JSON.stringify(sent[0]), lean);
  assert.equal(parseStructuredReview(JSON.stringify({ ...approve, challenge: "x".repeat(2001) }), "signoff"), null);
});

test("only the duplicate risk's raiser can acknowledge its id", async t => {
  for (const acknowledged of [false, true]) {
    directory(t);
    const duplicate = { id: "R1-k2", action: "duplicate", of: risk.id, reason: "same risk" };
    const both = agree(risk.id, duplicate.id);
    const target = agree(risk.id);
    const s = await start({
      codex: [{ residualRisks: ["noisy logs"] }, acknowledged ? target : both],
      gemini: [{ residualRisks: ["rollback deletes data"] }, acknowledged ? both : target],
    }, {}, 2);
    await s.dispatch();
    await s.rule([], [risk, duplicate]);
    await s.revise();
    const d = await s.dispatch();
    assert.match(s.calls.gemini[1].prompt, /acknowledgement in settled: R1-k1, R1-k2/);
    const end = await s.rule();
    assert.equal(end.converged, acknowledged);
    if (!acknowledged) {
      assert.deepEqual(d.opinions[1].missingSettlements, [duplicate.id]);
      assert.equal(end.stopReason, "unacknowledged");
      assert.deepEqual(end.unacknowledged, [duplicate.id]);
      assert.deepEqual(end.openBlockers.map(e => e.id), [duplicate.id]);
    }
  }
});

test("a disputed duplicate reopens under its own id at closing", async () => {
  const id = "R1-k2";
  const s = await start({
    codex: [{ residualRisks: ["noisy logs"] }, agree(risk.id)],
    gemini: [{ residualRisks: ["rollback deletes data"] }, { settled: [answer(risk.id), answer(id, false)] }],
  }, {}, 2);
  await s.dispatch();
  await s.rule([], [risk, { id, action: "duplicate", of: risk.id, reason: "same risk" }]);
  await s.revise();
  const d = await s.dispatch();
  assert.deepEqual(d.ledger.map(e => [e.id, e.reopens, e.action]), [[id, id, null]]);
  assert.equal(d.opinions[1].countsAs, "REQUEST_CHANGES");
  assert.deepEqual((await s.rule()).ids, [id]);
  const end = await s.rule([dismiss(id)]);
  const vote = end.acknowledgements.find(a => a.id === id);
  assert.equal(vote.agree, false);
  assert.ok(!vote.ignored);
  assert.deepEqual([end.status, end.stopReason], ["unresolved", "unacknowledged"]);
  assert.deepEqual(end.unacknowledged, [id]);
  assert.deepEqual(end.openBlockers.map(e => e.id), [id]);
});

test("closing lists earlier unacknowledged rulings and excludes settled ones", async () => {
  const s = await start({ codex: [{ blockers: [issue, issue, issue, issue], residualRisks: ["slow rollback"] }, agree("R1-4")] }, {}, 2);
  await s.dispatch();
  await s.rule([{ id: "R1-1", action: "accept" }, dismiss("R1-2"),
    { ...dismiss("R1-3"), action: "defer" }, dismiss("R1-4")], [risk]);
  await s.revise("v2", { answers: [{ id: "R1-1", change: "fixed restart" }] });
  await s.dispatch();
  const end = await s.rule();
  assert.equal(end.stopReason, "unacknowledged");
  const ids = ["R1-1", "R1-2", "R1-3", risk.id];
  assert.deepEqual(end.unacknowledged, ids);
  assert.deepEqual(end.openBlockers.map(e => e.id), ids);
  assert.equal(end.openBlockers.at(-1).description, "slow rollback");
  assert.ok(end.finalReport.includes("**Unacknowledged**: " + ids.join(", ")));
});

test("material-changed returns unruled blockers before adjudication", async t => {
  const files = directory(t);
  const s = await start({ codex: [{ blockers: [issue] }] }, files);
  const d = await s.dispatch();
  fs.appendFileSync(path.join(files.cwd, "app"), "changed");
  const end = await s.rule();
  assert.equal(end.stopReason, "material-changed");
  assert.deepEqual(end.openBlockers, d.ledger);
});

test("repeatsKey stops at an unterminated string instead of looping", () => {
  const { repeatsKey } = require("../core/review-schema.js");
  assert.equal(repeatsKey('{"a":"x'), false);
  assert.equal(repeatsKey('{"a":1,"a":2}'), true);
  assert.equal(repeatsKey('{"a":{"b":1},"c":{"b":2}}'), false);
});
