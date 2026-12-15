"use strict";
const { frameReply } = require("./_helpers.js");
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHmac } = require("node:crypto");
const { buildServer } = require("../server/mcp/index.js");
const { validateConfig } = require("../server/openrouter/config.js");
const { CHECKLIST, parseStructuredReview } = require("../core/review-schema.js");
const { readSession } = require("../core/sessions.js");
const { readCarry } = require("../core/carry.js");
const { canonical } = require("../core/config-history.js");
const { askOne, peerOpinion } = require("../core/orchestrate.js");
const { makeCodexProvider } = require("../core/providers/codex.js");
const { makeGeminiApiProvider } = require("../core/providers/gemini.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const { makeGrokProvider } = require("../core/providers/grok.js");
const bridge = require("../server/openrouter/index.js");
const grok = require("../server/grok/index.js");

const approve = { verdict: "APPROVE", blockers: [], notes: [], needs: [], assumptions: [], residualRisks: [], settled: [],
  challenge: "None found after checking rollback.", frame: { ok: true, reason: "concrete bar" },
  coverage: Object.fromEntries(CHECKLIST.map(k => [k, { status: "checked", detail: "checked " + k }])) };
const impact = { security: false, dataLoss: true, irreversible: true };
const issue = { category: "ops", condition: false, text: "Cannot restore backup", impact };
const dissent = { verdict: "REQUEST_CHANGES", blockers: [issue] };
const dismiss = id => ({ id, action: "dismiss", reason: "snapshot available", evidence: "checked app:1" });
const reviseVote = { verdict: "REQUEST_CHANGES" };
const frame = { decision: "Deploy?", bar: "No data loss", userRequest: "Review deployment", requiredChecks: ["restore test"] };
const reference = { path: "app", quote: "snapshot\n\t available" };
const claim = { text: "Rollback works", critical: true, evidence: [reference] };
const files = (...names) => names.map(path => ({ path }));

let cwd;
beforeEach(t => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "phase3a-"));
  for (const key of ["XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) {
    const old = process.env[key];
    process.env[key] = path.join(cwd, key);
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  fs.writeFileSync(path.join(cwd, "app"), "restore if snapshot\n\t available today");
  fs.writeFileSync(path.join(cwd, "other"), "snapshot available");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
});

async function start(scripts, init = {}, consensus = {}, sessionsDir) {
  const calls = {};
  const providers = Object.entries(scripts).map(([name, replies]) => {
    calls[name] = [];
    return { name, structuredReplies: true, health: async () => ({ ok: true }), capabilities: { walksFilesystem: true },
      async ask(req) {
        if (req.framePass) return frameReply(name, replies[0]?.identity);
        const reply = replies[calls[name].length] || {};
        const { identity, ...patch } = typeof reply === "function" ? reply() : reply;
        calls[name].push(req);
        const base = init.mode === "advisory" ? { verdict: "APPROVE", blockers: [], notes: [], needs: [] } : approve;
        return { provider: name, identity, model: "requested-alias", isError: false, ms: 1, text: JSON.stringify({ ...base, ...patch }) };
      } };
  });
  const server = buildServer({ providers, sessionsDir, getConfig: () => ({
    providers: {}, orientation: { enabled: false }, sessions: { persist: !!sessionsDir },
    consensus: { quorumFloor: 1, maxRounds: 3, strictFromRound: 2, ...consensus },
  }) });
  let sessionId;
  async function step(action, args) {
    const res = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "consensus-step", arguments: { action, sessionId, ...args } } });
    return JSON.parse(res.result.content[0].text);
  }
  const initial = await step("init", { mode: "signoff", prompt: "plan", cwd, ...frame, ...init });
  sessionId = initial.sessionId;
  async function dispatch() {
    assert.equal((await step("record_blind", { blindVerdict: "VERDICT: APPROVE" })).status, "await_peers");
    return step("dispatch_peers");
  }
  const rule = async args => {
    const out = await step("submit_adjudication", { verdict: "APPROVE", decisions: [], ...args });
    return out.status === "await_fresh" ? step("dispatch_fresh") : out;
  };
  const revise = args => step("submit_revision", { revisedPlan: "plan", ...args });
  return { initial, calls, dispatch, rule, revise };
}

test("sign-off validates exact impact and assumption shapes, bounds and evidence keys", async () => {
  const parse = patch => parseStructuredReview(JSON.stringify({ ...approve, ...patch }), "signoff");
  for (const bad of [undefined, null, {}, { ...impact, extra: false }, { ...impact, security: 0 }]) {
    assert.equal(parse({ blockers: [{ ...issue, impact: bad }] }), null);
  }
  for (const assumptions of [undefined, null, [null], Array(21).fill(claim), [{ ...claim, critical: "yes" }],
    [{ ...claim, text: "a".repeat(501) }], [{ ...claim, extra: 1 }], [{ ...claim, evidence: Array(6).fill(reference) }],
    ...[null, { path: 1, quote: "x" }, { ...reference, quote: "a".repeat(501) }, { ...reference, matched: true }]
      .map(ref => [{ ...claim, evidence: [ref] }])]) assert.equal(parse({ assumptions }), null);
  assert.ok(parse({ assumptions: Array(20).fill({ ...claim, text: "😀".repeat(500), evidence: Array(5).fill(reference) }) }));
  const s = await start({ codex: [{ blockers: [{ ...issue, impact: undefined }] }] });
  assert.equal((await s.dispatch()).opinions[0].invalidReply, true);
});

test("impact survives rulings and stops but never changes either outcome", async () => {
  const outcomes = [];
  for (const flags of [impact, { security: true, dataLoss: false, irreversible: false }, { security: false, dataLoss: false, irreversible: false }]) {
    process.env.XDG_CACHE_HOME = fs.mkdtempSync(path.join(cwd, "attempt-"));
    const reply = { ...dissent, blockers: [{ ...issue, impact: flags }] };
    const settled = [{ id: "R1-1", agree: true, reason: "verified" }];
    const s = await start({ codex: [reply, { settled }] });
    assert.deepEqual((await s.dispatch()).ledger[0].impact, flags);
    await s.rule({ decisions: [dismiss("R1-1")] });
    await s.revise();
    await s.dispatch();
    const end = await s.rule();
    assert.equal(end.converged, true);
    assert.equal(end.ledger[0].action, "dismiss");
    assert.ok(end.finalReport.includes("impact: " + (flags.dataLoss ? "data loss, irreversible" : flags.security ? "security" : "none")));
    const stop = await start({ codex: [{}, reply] });
    await stop.dispatch();
    await stop.rule(reviseVote);
    await stop.revise();
    const stopped = await stop.dispatch();
    assert.equal(stopped.status, "stopped");
    assert.deepEqual(stopped.openBlockers[0].impact, flags);
    outcomes.push([end.missing, stopped.missing]);
  }
  assert.deepEqual(outcomes[0], outcomes[1]);
  assert.deepEqual(outcomes[1], outcomes[2]);
});

test("API bridges use response metadata across JSON and streams, Gemini falls back to the requested model", async () => {
  const text = JSON.stringify(approve);
  const req = { prompt: "review", structuredPrompt: "json", context: "consensus", reviewMode: "signoff", apiKey: "test" };
  for (const stream of [false, true]) {
    for (const reported of [true, false]) {
      const metadata = reported ? { model: "served", modelVersion: "version" } : {};
      const fetchImpl = async () => {
        const data = { ...metadata, choices: [{ [stream ? "delta" : "message"]: { content: text } }] };
        return stream ? new Response("data: " + JSON.stringify(data) + "\n\ndata: {\"choices\":[]}\n\ndata: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } }) : new Response(JSON.stringify(data));
      };
      const opts = { stream, bridge: { ...bridge, callOpenRouter: args => bridge.callOpenRouter({ ...args, fetchImpl }) } };
      const router = makeOpenAICompatibleProvider({ ...opts, structuredReplies: true, apiBase: "https://example.invalid",
        apiKeyEnv: "", resolveModel: () => "requested" });
      const gemini = makeGeminiApiProvider({ ...opts, model: "requested" });
      for (const [p, expected] of [[router, reported ? "served" : null], [gemini, reported ? "version" : "requested"]]) {
        const result = await askOne(p, req);
        assert.equal(result.isError, false, result.message);
        assert.equal(peerOpinion(result, p, "signoff").identity, expected);
        assert.equal(result.model, "requested");
      }
    }
  }
  const p = makeGrokProvider({ structuredReplies: true, bridge: { ...grok, runGrok: args => grok.runGrok({ ...args,
    fetchImpl: async () => new Response(JSON.stringify({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }], model: "reported" })) }) } });
  assert.equal((await askOne(p, req)).identity, "reported");
});

test("Codex identity follows the pin passed to the CLI, inherited settings remain unknown", async () => {
  for (const model of [undefined, "gpt-6.3-astra"]) {
    const p = makeCodexProvider({ model, execHelp: () => "--output-schema <FILE>", run: async ({ pin }) => {
      assert.equal(pin.model, model);
      return { code: 0, stdout: JSON.stringify(approve), stderr: "" };
    } });
    const result = await askOne(p, { prompt: "review", context: "consensus", reviewMode: "signoff", structuredPrompt: "json" });
    assert.equal(result.isError, false, result.message);
    assert.equal(result.identity, model ?? null);
  }
});

test("only config sets the independence threshold and normalized aliases count once", async () => {
  for (const [value, expected] of [[-1, 1], [0, 1], [2, 2]]) {
    const config = validateConfig({ version: 1, consensus: { qualifyQuorum: value } });
    assert.equal(config.resolved.consensus.qualifyQuorum, expected);
  }
  for (const [alias, independent] of [["openai.GPT-X-20260418", false], ["models/gpt-x", false], ["google/GPT-Y", true], [null, false]]) {
    const s = await start({ codex: [{ identity: "OpenAI/GPT-X-2026-04-18" }], gemini: [{ identity: alias }] },
      { qualifyQuorum: 1 }, { qualifyQuorum: 2 });
    const d = await s.dispatch();
    assert.deepEqual(d.opinions.map(r => r.identity), ["gpt-x", independent ? "gpt-y" : alias ? "gpt-x" : null]);
    const end = await s.rule();
    assert.equal(end.converged, true);
    assert.equal(end.missing.includes("independence"), !independent);
    assert.match(end.finalReport, /Reviewers: codex \(gpt-x\)/);
    if (!alias) assert.match(end.finalReport, /gemini \(identity unknown\)/);
  }
  const s = await start({ codex: [{ identity: "one" }] }, { qualifyQuorum: 2 });
  await s.dispatch();
  assert.deepEqual((await s.rule()).missing, ["scope-signature", "checks-evidence"]);
});

test("a normalized identity keeps its voice across aliases and survives session storage", async () => {
  const dir = path.join(cwd, "sessions");
  const s = await start({ codex: [{ ...reviseVote, identity: "OpenAI/A-2025-06-01" }, { identity: "a" }] }, {}, {}, dir);
  await s.dispatch();
  await s.rule();
  await s.revise();
  const d = await s.dispatch();
  assert.equal(d.voiceStates.length, 1);
  assert.equal(d.voiceStates[0].openObjection, false);
  const end = await s.rule();
  assert.equal(end.converged, true);
  const saved = readSession(end.sessionId, { dir });
  assert.equal(saved.voiceStates[0].identity, "a");
  assert.equal(saved.opinions[0].identity, "a");
  assert.equal(saved.opinions[0].model, "requested-alias");
});

test("a new identity cannot clear its predecessor's objection or inherit its stop rule", async () => {
  for (const reply of [{}, dissent]) {
    const s = await start({ codex: [{ ...reviseVote, identity: "first" }, { ...reply, identity: "second" }] }, {}, { maxRounds: 2 });
    await s.dispatch();
    await s.rule();
    await s.revise();
    const second = await s.dispatch();
    assert.equal(second.status, "await_adjudication");
    assert.equal(second.opinions[0].firstLook, true);
    assert.deepEqual(second.voiceStates.map(v => [v.identity, v.openObjection]), [["first", true], ["second", reply === dissent]]);
    if (reply === dissent) continue;
    const end = await s.rule();
    assert.equal(end.converged, false);
    assert.ok(end.missing.includes("dissent"));
  }
});

test("the report counts approving models and asks for more only when the panel is too small", async () => {
  const opening = { maxRounds: 1 };
  const enough = "0 of 1 needed model approved the final work. Next: Get the final version approved in a follow-up run. The panel has enough models.";
  const short = "1 of 2 needed models approved the final work. Next: Only 1 known model answered. Restart with more reviewers or lower consensus.qualifyQuorum.";
  for (const [replies, consensus, text, decisions] of [
    [{ codex: [{ ...dissent, identity: "one" }] }, opening, enough, [dismiss("R1-1")]],
    [{ codex: [{ identity: "one" }], gemini: [{ identity: "openai/one" }] }, { ...opening, qualifyQuorum: 2 }, short, []],
    [{ codex: [{ ...dissent, identity: "one" }], gemini: [{ identity: "two" }] }, { ...opening, qualifyQuorum: 2 },
      "1 of 2 needed models approved the final work. Next: Get the final version approved", [dismiss("R1-1")]],
  ]) {
    process.env.XDG_CACHE_HOME = fs.mkdtempSync(path.join(cwd, "attempt-"));
    const s = await start(replies, {}, consensus);
    await s.dispatch();
    const end = await s.rule({ decisions });
    assert.ok(end.finalReport.includes("- " + text), end.finalReport);
    assert.ok(fs.readFileSync(end.summaryPath, "utf8").includes("- " + text));
  }
});

test("sign-off replies that ask for rulings say not to change the reviewed files", async () => {
  for (const [init, maxRounds, warns] of [[{}, 3, true], [{}, 1, true], [{ mode: "advisory" }, 3, false]]) {
    process.env.XDG_CACHE_HOME = fs.mkdtempSync(path.join(cwd, "attempt-"));
    const s = await start({ codex: [dissent] }, { ...init, files: files("app") }, { maxRounds });
    assert.equal(/do not change the reviewed files: a change ends the run/.test((await s.dispatch()).note), warns);
  }
});

test("only approvals on current material contribute to independence", async () => {
  const s = await start({ codex: [{ identity: "first" }] }, { files: files("app") });
  await s.dispatch();
  fs.writeFileSync(path.join(cwd, "app"), "changed");
  const end = await s.rule();
  assert.equal(end.stopReason, "material-changed");
  assert.ok(end.missing.includes("independence"));
});

test("premises persist, deduplicate and cannot be removed by host assertions", async () => {
  for (const premises of [Array(11).fill("x"), ["x".repeat(301)]]) {
    assert.equal((await start({}, { premises })).initial.error, "frame-too-long");
  }
  assert.equal((await start({}, { premises: [1] })).initial.error, "frame-incomplete");
  const premises = ["Backup is safe", " BACKUP   is safe "];
  const s = await start({ codex: [{ assumptions: [{ ...claim, evidence: [] }] }, {}] }, { premises, unverified: [] });
  assert.deepEqual(s.initial.frame.premises, premises);
  const d = await s.dispatch();
  assert.deepEqual(d.unverified.map(u => u.text), [...premises, claim.text]);
  assert.match(s.calls.codex[0].prompt, /Backup is safe/);
  await s.rule(reviseVote);
  await s.revise();
  const next = await s.dispatch();
  assert.deepEqual(next.unverified, premises.map(text => ({ text, source: "frame", reason: "premise" })));
  const end = await s.rule({ unverified: [] });
  assert.deepEqual(end.unverified, next.unverified);
  assert.ok(end.missing.includes("unverified-claims"));
  assert.match(end.finalReport, /Unverified[\s\S]*Backup is safe/);
});

test("evidence checks snapshot text, whitespace, exact paths and every unmatched quote", async () => {
  const assumptions = [
    { ...claim, evidence: [reference, { path: "app", quote: "missing" }] },
    { ...claim, text: "other claim", evidence: [{ ...reference, path: "other" }] },
    { ...claim, text: " OTHER  CLAIM", evidence: [] },
    { text: "optional", critical: false, evidence: [{ path: "unreviewed", quote: "x" }] },
  ];
  const s = await start({ codex: [{ assumptions }, { assumptions: [claim] }] }, { files: files("app") });
  const d = await s.dispatch();
  assert.deepEqual(d.opinions[0].assumptions.flatMap(a => a.evidence.map(e => e.matched)), [true, false, false, false]);
  assert.deepEqual(d.unverified.map(x => x.text), ["quote not found in app", "other claim", "quote not found in other", " OTHER  CLAIM", "quote not found in unreviewed"]);
  assert.ok(d.unverified.every(x => x.source === "codex" && x.reason));
  await s.rule(reviseVote);
  await s.revise();
  assert.deepEqual((await s.dispatch()).unverified, []);
  const end = await s.rule();
  assert.deepEqual(end.unverified, []);
  assert.ok(!end.missing.includes("unverified-claims"));
});

test("quotes are checked against the dispatch bytes even when a file changes during review", async () => {
  const s = await start({ codex: [() => {
    fs.writeFileSync(path.join(cwd, "app"), "after");
    return { assumptions: [{ ...claim, evidence: [reference, { path: "app", quote: "after" }] }] };
  }] }, { files: files("app") });
  const d = await s.dispatch();
  assert.deepEqual(d.opinions[0].assumptions[0].evidence.map(ref => ref.matched), [true, false]);
  const end = await s.rule();
  assert.equal(end.stopReason, "material-changed");
  assert.deepEqual(end.unverified, d.unverified);
});

test("authenticated carry preserves ids, full entries and outcomes through multiple follow-ups", async () => {
  const s = await start({ codex: [dissent] }, {}, { maxRounds: 1 });
  await s.dispatch();
  const end = await s.rule({ decisions: [dismiss("R1-1")] });
  assert.match(end.carry, /^carry:[a-f0-9]{32}$/);
  const record = readCarry(end.carry);
  assert.deepEqual([record.sessionId, record.materialHash, record.planVersion, record.decision, record.lastRound],
    [s.initial.sessionId, end.materialHash, 1, frame.decision, 1]);
  assert.deepEqual(record.entries, [{ id: "R1-1", source: "codex", category: "ops", description: issue.text, impact,
    action: "dismiss", reason: "snapshot available" }]);
  const key = path.join(process.env.XDG_CONFIG_HOME, "deliberation", "carry.key");
  assert.equal(fs.statSync(key).size, 32);
  if (process.platform !== "win32") assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  const file = path.join(process.env.XDG_CACHE_HOME, "deliberation", "carry", record.id + ".json");
  const { mac, ...stored } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(mac, createHmac("sha256", fs.readFileSync(key)).update(JSON.stringify(canonical(stored))).digest("hex"));
  const follow = await start({ codex: [dissent] }, { carry: end.carry }, { maxRounds: 1 });
  assert.deepEqual(follow.initial.carriedLedger, record.entries);
  assert.deepEqual((await follow.dispatch()).ledger.map(e => e.id), ["R1-1", "R2-1"]);
  assert.match(follow.calls.codex[0].prompt, /R1-1.*dismissed.*snapshot available/);
  assert.match(follow.calls.codex[0].prompt, /For new blockers identify what changed/);
  const next = await follow.rule({ decisions: [dismiss("R1-1"), dismiss("R2-1")] });
  assert.deepEqual(readCarry(next.carry).entries.map(e => e.id), ["R1-1", "R2-1"]);
  const third = await start({ codex: [dissent] }, { carry: next.carry });
  assert.deepEqual((await third.dispatch()).ledger.map(e => e.id), ["R1-1", "R2-1", "R3-1"]);
});

test("sign-off rejects free text, unknown, malformed and tampered carry while advisory keeps text", async () => {
  const text = "R4-1 old issue";
  const advisory = await start({ codex: [] }, { mode: "advisory", carry: text });
  await advisory.dispatch();
  assert.equal((await advisory.rule()).carry, text);
  for (const carry of [text, "", null, "carry:" + "0".repeat(32), "carry:../bad"]) {
    assert.equal((await start({}, { carry })).initial.error, "carry-invalid");
  }
  const s = await start({});
  const { carry } = await s.dispatch();
  const record = readCarry(carry);
  const file = path.join(process.env.XDG_CACHE_HOME, "deliberation", "carry", record.id + ".json");
  const original = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const value of [JSON.stringify({ ...original, decision: "forged" }), "{"]) {
    fs.writeFileSync(file, value);
    assert.equal((await start({}, { carry })).initial.error, "carry-invalid");
  }
});

test("changed carry material starts discovery even in a closing round or after an edit before dispatch", async () => {
  const init = { files: files("app") };
  const s = await start({ codex: [] }, init);
  await s.dispatch();
  const { carry } = await s.rule();
  for (const when of ["dispatch", "init"]) {
    const follow = await start({ codex: [] }, { ...init, carry }, { maxRounds: 1 });
    if (when === "dispatch") fs.writeFileSync(path.join(cwd, "app"), "changed");
    else assert.equal(follow.initial.followUpOnChangedMaterial, true);
    const d = await follow.dispatch();
    assert.equal(d.followUpOnChangedMaterial, true);
    assert.match(follow.calls.codex[0].prompt, /List every blocker/);
    assert.doesNotMatch(follow.calls.codex[0].prompt, /For new blockers identify|earlier review of the same material/);
    const end = await follow.rule();
    assert.equal(end.followUpOnChangedMaterial, true);
    assert.match(end.finalReport, /follow-up on changed material/);
  }
});

test("removing files is allowed and stays visible even after they return", async () => {
  const s = await start({ codex: [] }, { files: files("app", "other") });
  await s.dispatch();
  await s.rule(reviseVote);
  assert.deepEqual((await s.revise({ files: [] })).droppedPaths, ["app", "other"]);
  await s.dispatch();
  await s.rule(reviseVote);
  await s.revise({ files: files("app", "other") });
  await s.dispatch();
  const end = await s.rule();
  assert.equal(end.converged, true);
  assert.deepEqual(end.droppedPaths, ["app", "other"]);
  assert.ok(end.missing.includes("material-dropped"));
  for (const name of end.droppedPaths) assert.ok(end.finalReport.includes("Removed from review: " + name));
});

test("vendor, Bedrock, version and date aliases cannot satisfy independence", async () => {
  for (const [model, alias] of [
    ["claude-opus-4-1-20250805", "Anthropic/Claude-Opus-4-1"],
    ["claude-opus-4-1", "us.anthropic.claude-opus-4-1-20250805-v1:0"],
    ["claude-opus-4-1", "eu.anthropic.claude-opus-4-1-2025-08-05:2"],
    ["grok-4", "x-ai/GROK-4:1"],
  ]) {
    const s = await start({ codex: [{ identity: model }], gemini: [{ identity: alias }] }, {}, { qualifyQuorum: 2 });
    const d = await s.dispatch();
    const end = await s.rule();
    assert.equal(end.status, "converged");
    assert.ok(end.missing.includes("independence"), alias);
    assert.equal(d.opinions[0].identity, d.opinions[1].identity);
    assert.deepEqual(d.independentFrames.map(p => p.identity), d.opinions.map(p => p.identity));
  }
});

test("a reworded follow-up requires a ruling and the carried blocker's raiser", async () => {
  const first = await start({ gemini: [dissent] }, {}, { maxRounds: 1 });
  await first.dispatch();
  const prior = await first.rule({ decisions: [{ id: "R1-1", action: "defer", reason: "later", evidence: "unchecked: unavailable" }] });
  const follow = await start({ codex: [{}, { settled: [{ id: "R1-1", agree: true, reason: "checked" }] }] },
    { decision: "Deploy now?", carry: prior.carry }, { maxRounds: 2 });
  assert.notEqual(follow.initial.lineageId, prior.lineageId);
  const d = await follow.dispatch();
  assert.deepEqual(d.ledger.map(e => [e.id, e.source, e.action, e.carried]), [["R1-1", "gemini", null, true]]);
  assert.equal((await follow.rule()).error, "adjudication-incomplete");
  assert.equal((await follow.rule({ decisions: [dismiss("R1-1")] })).status, "await_revision");
  await follow.revise();
  await follow.dispatch();
  const end = await follow.rule();
  assert.equal(end.stopReason, "unacknowledged");
  assert.deepEqual(end.unacknowledged, ["R1-1"]);
  assert.ok(end.missing.includes("dissent"));
});

test("a carried dismissal reopens once and stays settled after acknowledgement", async () => {
  const first = await start({ codex: [dissent] }, {}, { maxRounds: 1 });
  await first.dispatch();
  const prior = await first.rule({ decisions: [dismiss("R1-1")] });
  const follow = await start({ codex: [{}, { settled: [{ id: "R1-1", agree: true, reason: "checked" }] }] }, { carry: prior.carry });
  const d = await follow.dispatch();
  assert.deepEqual(d.ledger.map(e => [e.id, e.action]), [["R1-1", null]]);
  await follow.rule({ decisions: [dismiss("R1-1")] });
  await follow.revise();
  await follow.dispatch();
  const end = await follow.rule();
  assert.equal(end.status, "converged");
  assert.deepEqual(readCarry(end.carry).entries.map(e => [e.id, e.action]), [["R1-1", "dismiss"]]);
  const third = await start({ codex: [] }, { carry: end.carry, decision: "Deploy tomorrow?" });
  assert.deepEqual((await third.dispatch()).ledger, []);
});

test("even an acknowledged deferral needs a new ruling on a follow-up", async () => {
  const first = await start({ codex: [dissent, { settled: [{ id: "R1-1", agree: true, reason: "later" }] }] });
  await first.dispatch();
  await first.rule({ decisions: [{ id: "R1-1", action: "defer", reason: "next release", evidence: "unchecked: pending" }] });
  await first.revise();
  await first.dispatch();
  const end = await first.rule();
  assert.equal(end.status, "converged");
  assert.deepEqual(end.unacknowledged, []);
  const follow = await start({ codex: [] }, { carry: end.carry, decision: "Deploy next release?" });
  const d = await follow.dispatch();
  assert.deepEqual(d.ledger.map(e => [e.id, e.action]), [["R1-1", null]]);
  assert.equal((await follow.rule()).error, "adjudication-incomplete");
});

test("only exact, substantial quotes or whole nonblank lines discharge claims", async () => {
  fs.writeFileSync(path.join(cwd, "app"), "return\ntrue;\nrestore   backup now\n");
  const quotes = ["return true;", "restore backup now", "e", "restore   back", "restore   backu", "true;", "return\ntrue;"];
  const assumptions = quotes.map(quote => ({ ...claim, text: "claim " + quote, evidence: [{ path: "app", quote }] }));
  const s = await start({ codex: [{ assumptions }] }, { files: files("app") });
  const d = await s.dispatch();
  assert.deepEqual(d.opinions[0].assumptions.map(a => a.evidence[0].matched), [false, false, false, false, true, true, true]);
  const end = await s.rule();
  assert.deepEqual(end.unverified.filter(u => u.text.startsWith("claim ")).map(u => u.text), assumptions.slice(0, 4).map(a => a.text));
  assert.ok(end.missing.includes("unverified-claims"));
});

test("diff evidence excludes removed lines and headers without joining across gaps", async () => {
  const diff = "diff --git a/app b/app\n--- a/app\n+++ b/app\n@@ -1,3 +1,3 @@\n beforeBackup()\n-backupDatabase();\n+save();\n afterBackup()\n";
  for (const name of ["review.diff", "changes.patch"]) {
    fs.writeFileSync(path.join(cwd, name), diff);
    const quotes = ["backupDatabase();", "diff --git a/app b/app", "beforeBackup()\n+save();", "save();", "afterBackup()", "+save();\n afterBackup()"];
    const assumptions = quotes.map(quote => ({ ...claim, text: quote, evidence: [{ path: name, quote }] }));
    const s = await start({ codex: [{ assumptions }] }, { files: files(name) });
    const d = await s.dispatch();
    assert.deepEqual(d.opinions[0].assumptions.map(a => a.evidence[0].matched), [false, false, false, true, true, true]);
    assert.ok(d.unverified.some(u => u.text === quotes[0]));
  }
});

for (const transfer of ["carry", "lineage"]) {
  test("R1-15: " + transfer + " rejects a different model on the same provider", async () => {
    const first = await start({ codex: [{ ...dissent, identity: "alpha" }] }, {}, { maxRounds: 1 });
    await first.dispatch();
    const prior = await first.rule({ decisions: [dismiss("R1-1")] });
    const beta = { identity: "beta" };
    const ack = { ...beta, settled: [{ id: "R1-1", agree: true, reason: "verified" }] };
    const follow = await start({ codex: transfer === "carry" ? [beta, ack] : [beta, beta, ack] },
      transfer === "carry" ? { carry: prior.carry, decision: "Deploy again?" } : {});
    const d = await follow.dispatch();
    const opened = transfer === "carry" ? d : await follow.rule();
    assert.deepEqual(opened.ledger.map(e => [e.source, e.identity]), [["codex", "alpha"]]);
    await follow.rule({ decisions: [dismiss("R1-1")] });
    await follow.revise({ closing: true });
    await follow.dispatch();
    const end = await follow.rule();
    assert.equal(end.acknowledgements.at(-1).identity, "beta");
    assert.deepEqual(end.unacknowledged, ["R1-1"]);
    assert.equal(end.status, "unresolved");
  });
}

test("R1-16: a reworded follow-up reopens conditions, needs and unacknowledged risks", async () => {
  const first = await start({ codex: [{ identity: "alpha", blockers: [{ ...issue, condition: true }],
    needs: ["logs"], notes: [{ kind: "risk", text: "lag" }], residualRisks: ["delay"] }] }, {}, { maxRounds: 1 });
  const d = await first.dispatch();
  const end = await first.rule({ decisions: [{ id: "R1-1", action: "condition" }],
    riskDecisions: d.risks.map(r => ({ id: r.id, action: "noted", reason: "bounded" })) });
  const record = readCarry(end.carry);
  assert.equal(record.entries[0].acknowledged, false);
  const follow = await start({ codex: [{ identity: "alpha" }] }, { decision: "Deploy now?", carry: end.carry });
  const opened = await follow.dispatch();
  assert.deepEqual(opened.ledger.map(e => [e.id, e.action]), [["R1-1", null]]);
  assert.deepEqual(opened.needs.map(n => [n.text, n.identity]), [["logs", "alpha"]]);
  assert.deepEqual(opened.risks.map(r => [r.text, r.identity, r.action]), [["lag", "alpha", undefined], ["delay", "alpha", undefined]]);
  assert.equal((await follow.rule()).error, "adjudication-incomplete");
});

test("R2-5: an authenticated legacy token cannot silently drop five needs", async () => {
  const needs = Array.from({ length: 5 }, (_, i) => "trace " + i);
  const first = await start({ codex: [{ ...dissent, identity: "alpha", needs, residualRisks: ["lag"] }] }, {}, { maxRounds: 1 });
  await first.dispatch();
  const end = await first.rule({ decisions: [dismiss("R1-1")], riskDecisions: [{ id: "R1-k1", action: "noted", reason: "bounded" }] });
  const { id, sessionId, materialHash, planVersion, decision, entries, lastRound } = readCarry(end.carry);
  const legacy = { id, sessionId, materialHash, planVersion, decision, entries, lastRound };
  for (const e of entries) delete e.identity;
  const key = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, "deliberation", "carry.key"));
  const mac = createHmac("sha256", key).update(JSON.stringify(canonical(legacy))).digest("hex");
  fs.writeFileSync(path.join(process.env.XDG_CACHE_HOME, "deliberation", "carry", id + ".json"), JSON.stringify({ ...legacy, mac }));
  const follow = await start({}, { carry: end.carry, decision: "Deploy now?" });
  assert.equal(follow.initial.error, "carry-migration-required");
  const { migrateCarry } = require("../core/carry.js");
  for (const item of [...end.ledger, ...end.needs, ...end.risks]) delete item.identity;
  assert.throws(() => migrateCarry(end.carry, { ...end, needs: end.needs.slice(1) }), /carry-migration-required/);
  assert.throws(() => migrateCarry(end.carry, { ...end, deliveries: [] }), /carry-migration-required/);
  const carry = migrateCarry(end.carry, end);
  const migrated = await start({ codex: [] }, { carry, decision: "Deploy now?" });
  assert.deepEqual(migrated.initial.needs.map(n => n.text), needs);
  assert.equal(migrated.initial.risks[0].text, "lag");
  assert.equal(migrated.initial.ledger[0].identity, "alpha");
});

test("R1-15: the original model must confirm transferred needs and risks", async () => {
  const first = await start({ codex: [{ identity: "alpha", needs: ["logs"], residualRisks: ["lag"] }] }, {}, { maxRounds: 1 });
  await first.dispatch();
  const risk = { id: "R1-k1", action: "noted", reason: "bounded" };
  const end = await first.rule({ riskDecisions: [risk] });
  const follow = await start({ codex: [{ identity: "beta" },
    { identity: "beta", settled: [{ id: risk.id, agree: true, reason: "verified" }] }] },
    { carry: end.carry, decision: "Deploy now?" }, { maxRounds: 2 });
  await follow.dispatch();
  await follow.rule({ riskDecisions: [risk] });
  await follow.revise({ needsAnswered: [{ id: "R1-n1", how: "supplied", reason: "attached" }] });
  await follow.dispatch();
  const refused = await follow.rule();
  assert.deepEqual(refused.unacknowledged.sort(), ["R1-k1", "R1-n1"]);
  assert.equal(readCarry(refused.carry).needs.length, 1);
});

test("R1-10: only identical claims from the same source and reason collapse", async () => {
  const texts = ["Deploy to TenantA", "Deploy to tenanta", "Deploy  to TenantA"];
  const assumptions = [...texts, texts[0]].map(text => ({ text, critical: true, evidence: [] }));
  const s = await start({ codex: [{ assumptions }], gemini: [{ assumptions: assumptions.slice(0, 1) }] });
  const result = await s.dispatch();
  assert.deepEqual(result.unverified.map(u => [u.source, u.text]), [
    ...texts.map(text => ["codex", text]), ["gemini", texts[0]],
  ]);
});
