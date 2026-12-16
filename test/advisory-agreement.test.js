// test/advisory-agreement.test.js - an advisory run agrees only when every reviewer's last answer approves.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const loop = require("../core/consensus-loop.js");
const { buildServer } = require("../server/mcp/index.js");

/** Deterministic generator (mulberry32). @param {number} seed */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const issue = (/** @type {string} */ category) => [{ category, description: category + " point" }];
/** Each kind of answer, and whether it approves. null: the call failed, so the earlier answer stands. @type {Record<string, [any, boolean|null]>} */
const REPLIES = {
  approve: [{ verdict: "APPROVE" }, true],
  approveWithBlocker: [{ verdict: "APPROVE", criticalIssues: issue("ops") }, false],
  changes: [{ verdict: "REQUEST_CHANGES", criticalIssues: issue("correctness") }, false],
  changesOps: [{ verdict: "REQUEST_CHANGES", criticalIssues: issue("ops") }, false],
  changesBare: [{ verdict: "REQUEST_CHANGES" }, false],
  reject: [{ verdict: "REJECT" }, false],
  unreadable: [{ verdict: null, criticalIssues: issue("security") }, false],
  invalid: [{ verdict: null, invalidReply: true }, false],
  textApprove: [{ verdict: "APPROVE", structured: false }, false],
  truncated: [{ verdict: null, isError: true, errorKind: "truncated" }, false],
  timeout: [{ verdict: null, isError: true, errorKind: "timeout" }, null],
};

test("no generated run agrees while a reviewer's last answer is not an approval", () => {
  const kinds = Object.keys(REPLIES);
  let agreed = 0, other = 0;
  for (let seed = 1; seed <= 4000; seed++) {
    const next = random(seed);
    const pick = (/** @type {any[]} */ list) => list[Math.floor(next() * list.length)];
    const voices = ["codex", "gemini", "grok"].slice(0, 1 + Math.floor(next() * 3));
    /** @type {Map<string, boolean>} */ const last = new Map();
    /** @type {any} */ let s = loop.initConsensusLoop({ plan: "v1", quorumFloor: 1, maxRounds: 5, frame: {}, strictFrom: pick([undefined, 2, 3]) });
    const trace = [];
    while (s.status === "await_blind") {
      const round = voices.map((source) => [source, next() < 0.5 ? "approve" : pick(kinds)]);
      trace.push(round);
      for (const [source, kind] of round) if (REPLIES[kind][1] !== null) last.set(source, /** @type {boolean} */ (REPLIES[kind][1]));
      s = loop.recordBlindVerdict(s, pick(["VERDICT: APPROVE", "VERDICT: REQUEST_CHANGES\n- [scope] own point"]));
      s = loop.addOpinions(s, round.map(([source, kind]) => ({ source, structured: true, isError: false, criticalIssues: [], ...REPLIES[kind][0] })));
      if (s.status !== "await_adjudication") break;
      const decisions = s.ledger.filter((/** @type {any} */ e) => e.round === s.round).map((/** @type {any} */ e) => ({ id: e.id, action: pick(["accept", "dismiss", "defer"]), reason: "r" }));
      const accepted = decisions.some((/** @type {any} */ d) => d.action === "accept");
      s = loop.submitAdjudication(s, { verdict: accepted ? "REQUEST_CHANGES" : "APPROVE", decisions });
      if (s.status === "await_revision") s = loop.submitRevision(s, "v" + (s.round + 1), "x");
    }
    const out = /** @type {any} */ (loop.finalize(s));
    const info = JSON.stringify({ seed, trace, status: s.status, stop: s.stopReason });
    if (s.status === "converged") {
      agreed++;
      assert.ok([...last.values()].every(Boolean) && last.size > 0, info);
      assert.ok(trace[trace.length - 1].every(([, kind]) => REPLIES[kind][1] !== false), info);
      assert.deepEqual(out.openBlockers, [], info);
    } else {
      other++;
      assert.equal(out.confidence, "none", info);
      assert.doesNotMatch(out.finalReport, /CONVERGED/, info);
      const open = new Set(out.openBlockers.map((/** @type {any} */ e) => e.id));
      for (const line of out.carry ? out.carry.split("\n") : []) {
        const id = /^- (R\d+-\d+)/.exec(line);
        if (id) assert.equal(/-> open when the run ended/.test(line), open.has(id[1]), info + line);
      }
    }
  }
  assert.ok(agreed > 400 && other > 400, `${agreed} agreed, ${other} did not`);
});

const json = (/** @type {string} */ verdict, /** @type {[string,string][]} */ blockers = []) => JSON.stringify({ verdict, notes: [], needs: [], blockers: blockers.map(([category, text]) => ({ category, text, condition: false })) });

/** @param {any} t @param {Record<string, (string|null)[]>} script  null: the call fails @param {any} [consensus] */
async function run(t, script, consensus = {}) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dlb-agree-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, "app.js"), "v1");
  /** @type {any[]} */ const prompts = [];
  const providers = Object.entries(script).map(([name, replies]) => ({ name, structuredReplies: true, capabilities: { walksFilesystem: true }, async health() { return { ok: true }; },
    async ask(/** @type {any} */ req) {
      prompts.push(req.prompt);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const text = replies.length > 1 ? replies.shift() : replies[0];
      return text === null ? { provider: name, model: "m", isError: true, errorKind: "timeout", retryable: false, message: "slow", ms: 1 } : { provider: name, model: "m", isError: false, text, ms: 1 };
    } }));
  const srv = buildServer({ providers: /** @type {any} */ (providers), getConfig: () => /** @type {any} */ ({ providers: {}, openrouter: { models: [] }, orientation: { enabled: false }, consensus: { strictFromRound: 3, ...consensus } }) });
  /** @param {string} action @param {any} [args] */
  const call = async (action, args = {}) => {
    const r = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: { action, sessionId, ...args } } });
    return JSON.parse(r.result.content[0].text);
  };
  let sessionId;
  const init = await call("init", { prompt: "PLAN", decision: "Merge?", bar: "bugs", cwd, files: [{ path: "app.js" }] });
  sessionId = init.sessionId;
  return { init, prompts, call, write: (/** @type {string} */ text, file = "app.js") => fs.writeFileSync(path.join(cwd, file), text), remove: (/** @type {string} */ file) => fs.rmSync(path.join(cwd, file)),
    round: async (blind = "VERDICT: APPROVE") => { await call("record_blind", { blindVerdict: blind }); return call("dispatch_peers", { cwd }); },
    accept: (/** @type {any} */ d) => call("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: d.opinions.flatMap((/** @type {any} */ o) => o.criticalIssues).map((/** @type {any} */ c) => ({ id: c.id, action: "accept", reason: "real" })) }) };
}
const bug = json("REQUEST_CHANGES", [["correctness", "deletes the wrong table"]]);

test("after an accepted blocker the plan or a reviewed file must change, also when the fix is undone before the dispatch", async (t) => {
  const s = await run(t, { codex: [bug, json("APPROVE")] });
  await s.accept(await s.round());
  const same = await s.call("submit_revision", { revisedPlan: " PLAN\n", diffSummary: "no changes" });
  assert.equal(same.error, "revision-unchanged");
  assert.match(same.detail, /end: true/);
  s.write("v2");
  assert.equal((await s.call("submit_revision", { revisedPlan: "PLAN" })).status, "await_blind");
  s.write("v1");
  assert.equal((await s.round()).error, "blind-outdated");
  assert.equal((await s.round()).error, "revision-unchanged");
  assert.equal(s.prompts.length, 1, "nothing was sent");
  s.write("v2");
  await s.call("record_blind", { blindVerdict: "VERDICT: APPROVE" });
  assert.equal((await s.call("dispatch_peers")).error, "blind-outdated");
  await s.round();
  assert.equal((await s.call("submit_adjudication", { verdict: "APPROVE", decisions: [] })).converged, true);
});

test("a host can take back an acceptance before it revises, with a reason", async (t) => {
  const s = await run(t, { codex: [bug, json("APPROVE")] });
  await s.accept(await s.round());
  assert.equal((await s.call("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", action: "dismiss" }] })).error, "step-failed");
  assert.equal((await s.call("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", action: "dismiss", reason: "app.js:1 names the right table" }] })).status, "await_revision");
  assert.equal((await s.call("submit_revision", { revisedPlan: "PLAN" })).status, "await_blind");
});

test("end: true keeps the accepted findings open", async (t) => {
  const s = await run(t, { codex: [bug] });
  await s.accept(await s.round());
  const end = await s.call("submit_revision", { end: true });
  assert.deepEqual([end.status, end.stopReason, end.converged, end.openBlockers.map((/** @type {any} */ b) => b.id)], ["unresolved", "ended-by-host", false, ["R1-1"]]);
  assert.match(end.finalReport, /UNRESOLVED after 1 round\(s\): the host ended the run and left the findings open/);
  assert.match(end.progressLines[0], /Ended by Claude with 1 finding open/);
  assert.match(end.carry, /deletes the wrong table -> open when the run ended/);
});

test("a file that changes after the approval ends the run without agreement, and an unchanged one is named with its hash", async (t) => {
  const changed = await run(t, { codex: [json("APPROVE")] });
  await changed.round();
  changed.write("v2 never reviewed");
  const end = await changed.call("submit_adjudication", { verdict: "APPROVE", decisions: [] });
  assert.deepEqual([end.status, end.stopReason, end.confidence, end.changedPaths], ["unresolved", "material-changed", "none", ["app.js"]]);

  const kept = await run(t, { codex: [json("APPROVE")] });
  await kept.round();
  const good = await kept.call("submit_adjudication", { verdict: "APPROVE", decisions: [] });
  assert.equal(good.converged, true);
  assert.ok(good.finalReport.includes("- app.js " + require("node:crypto").createHash("sha256").update("v1").digest("hex")), good.finalReport);
});

test("a file that changes after the host's blind verdict asks for a new one before anything is sent", async (t) => {
  const s = await run(t, { codex: [json("APPROVE")] });
  await s.call("record_blind", { blindVerdict: "VERDICT: APPROVE" });
  s.write("v2");
  const again = await s.call("dispatch_peers");
  assert.deepEqual([again.error, again.status, again.changedPaths, s.prompts.length], ["blind-outdated", "await_blind", ["app.js"], 0]);
  assert.match(again.blindPrompt, /app\.js/);
  await s.round();
  assert.equal((await s.call("submit_adjudication", { verdict: "APPROVE", decisions: [] })).converged, true);
});

test("a reviewer that objected and then stops answering ends the run, whatever the others say", async (t) => {
  const s = await run(t, { codex: [json("REJECT"), null], gemini: [json("APPROVE")], grok: [json("APPROVE")] });
  let d = await s.round();
  for (let n = 2; n <= 3; n++) {
    assert.equal((await s.call("submit_adjudication", { verdict: "APPROVE", decisions: [] })).status, "await_revision");
    await s.call("submit_revision", { revisedPlan: "PLAN " + n });
    d = await s.round();
  }
  assert.equal((await s.call("submit_adjudication", { verdict: "APPROVE", decisions: [] })).status, "await_revision");
  await s.call("submit_revision", { revisedPlan: "PLAN 4" });
  d = await s.round();
  assert.deepEqual([d.status, d.stopReason, d.converged], ["unresolved", "objector-dropped", false]);
  assert.match(d.finalReport, /\*\*Calls that gave no readable review\*\*:\n- R2 codex: timeout\n- R3 codex: timeout/);
});

test("the host's own blind findings need a ruling and survive an early end", async (t) => {
  const s = await run(t, { codex: [json("APPROVE")] });
  const d = await s.round("VERDICT: REQUEST_CHANGES\n- [correctness] off by one in the loop");
  assert.deepEqual(d.hostFindings, [{ id: "R1-1", category: "correctness", description: "off by one in the loop" }]);
  const missing = await s.call("submit_adjudication", { verdict: "APPROVE", decisions: [] });
  assert.match(missing.detail, /R1-1 \(off by one in the loop\)/);
  assert.equal((await s.call("submit_adjudication", { verdict: "APPROVE", decisions: [{ id: "R1-1", action: "dismiss", reason: "the bound is exclusive" }] })).converged, true);

  const cut = await run(t, { codex: [json("APPROVE")] }, { maxWallMs: 1 });
  assert.equal((await cut.round()).status, "await_adjudication", "the budget gates the next round");
  await cut.call("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [] });
  await cut.call("submit_revision", { revisedPlan: "PLAN 2" });
  const end = await cut.round("VERDICT: REQUEST_CHANGES\n- [correctness] lost finding");
  assert.equal(end.stopReason, "budget-exhausted");
  assert.match(end.finalReport, /\*\*Open blockers\*\* \(1\):\n- R\d-\d \[correctness\] host: lost finding/);
  assert.match(end.carry, /lost finding -> open when the run ended/);
});

test("open blockers reach the next round whole, however many there are; past the limit the run ends", async (t) => {
  const many = (/** @type {number} */ n, /** @type {number} */ size) => json("REQUEST_CHANGES", Array.from({ length: n }, (_, i) => /** @type {[string,string]} */ (["correctness", `item-${i}-${"x".repeat(size)}-end${i}.`])));
  const s = await run(t, { codex: [many(20, 700), json("APPROVE")] });
  await s.accept(await s.round());
  await s.call("submit_revision", { revisedPlan: "PLAN 2" });
  await s.round();
  for (let i = 0; i < 20; i++) assert.ok(s.prompts[1].includes(`-end${i}.`), "item " + i);

  const big = await run(t, { codex: [many(20, 1900)], gemini: [many(20, 1900)] });
  const end = await big.round();
  assert.deepEqual([end.status, end.stopReason], ["unresolved", "ledger-too-large"]);
  assert.equal(end.openBlockers.length, 40);
  assert.equal((end.carry.match(/-end\d+\. -> open when the run ended/g) || []).length, 40);
});

test("init names the reviewers that answer in free text", async (t) => {
  const s = await run(t, { codex: [json("APPROVE")] });
  assert.equal(s.init.textOnly, undefined);
  const voice = { name: "grok", capabilities: {}, async health() { return { ok: true }; }, async ask() { return { provider: "grok", model: "m", isError: false, text: "VERDICT: APPROVE", ms: 1 }; } };
  const srv = buildServer({ providers: /** @type {any} */ ([voice]), getConfig: () => /** @type {any} */ ({ providers: {}, openrouter: { models: [] } }) });
  const init = JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: { action: "init", prompt: "p" } } })).result.content[0].text);
  assert.deepEqual(init.textOnly, ["grok"]);
  assert.match(init.note, /grok answers in free text, so it can report findings but cannot approve/);
});

test("with sessions.persist on, the open findings of an interrupted run come back on the same decision; with it off nothing is written", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-open-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, "interrupted");
  /** A new server each time, as after a restart. @param {string[]} replies @param {boolean} persist */
  const server = (replies, persist = true) => {
    const srv = buildServer({ sessionsDir: dir, providers: /** @type {any} */ ([{ name: "codex", structuredReplies: true, capabilities: {}, async health() { return { ok: true }; }, async ask() { return { provider: "codex", model: "m", isError: false, text: replies.length > 1 ? replies.shift() : replies[0], ms: 1 }; } }]),
      getConfig: () => /** @type {any} */ ({ providers: {}, openrouter: { models: [] }, orientation: { enabled: false }, sessions: { persist } }) });
    return async (/** @type {any} */ args) => JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } })).result.content[0].text);
  };
  const init = { action: "init", prompt: "PLAN", decision: "Merge  it?", bar: "bugs", cwd: dir };
  const secret = "AKIA" + "A1B2C3D4E5F6G7H8";
  const leak = json("REQUEST_CHANGES", [["security", `prints ${secret}`]]);
  for (const persist of [false, true]) {
    const call = server([leak], persist);
    const { sessionId } = await call(init);
    await call({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
    await call({ action: "dispatch_peers", sessionId });
    assert.equal((await call(init)).interrupted, undefined, "this server still holds the run");
    assert.equal(fs.existsSync(folder), persist);
  }
  const [file] = fs.readdirSync(folder).map((name) => path.join(folder, name));
  assert.ok(!fs.readFileSync(file, "utf8").includes(secret));
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // The other server process is gone.
  const row = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...row, pid: 2 ** 30 }));
  const call = server([json("APPROVE")]);
  assert.equal((await call({ ...init, decision: "Something else?" })).interrupted, undefined);
  const offered = await call({ ...init, decision: "merge it?" });
  assert.deepEqual([offered.interrupted.round, offered.interrupted.open], [1, 1]);
  assert.match(offered.note, /stopped in round 1 with 1 finding\(s\) open/);
  const next = await call({ ...init, carry: offered.interrupted.carry });
  assert.equal(next.interrupted, undefined);
  assert.match(next.blindPrompt, /\[security\] prints .* -> open when the run ended/);
  assert.equal(fs.readdirSync(folder).length, 1, "the new run carries them on");
  await call({ action: "record_blind", sessionId: next.sessionId, blindVerdict: "VERDICT: APPROVE" });
  await call({ action: "dispatch_peers", sessionId: next.sessionId });
  const end = await call({ action: "submit_adjudication", sessionId: next.sessionId, verdict: "APPROVE", decisions: [] });
  assert.equal(end.converged, true);
  assert.deepEqual(fs.readdirSync(folder), []);
});

test("a saved advisory record holds the plan that was approved, and says when the stored text differs", async (t) => {
  const { readSession } = require("../core/sessions.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-plan-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [plan, altered] of /** @type {[string, boolean|undefined][]} */ ([["PLAN B", undefined], ["PLAN B " + "x".repeat(110 * 1024), true]])) {
    const replies = [bug, json("APPROVE")];
    const srv = buildServer({ sessionsDir: dir, providers: /** @type {any} */ ([{ name: "codex", structuredReplies: true, capabilities: {}, async health() { return { ok: true }; }, async ask() { return { provider: "codex", model: "m", isError: false, text: replies.shift(), ms: 1 }; } }]),
      getConfig: () => /** @type {any} */ ({ providers: {}, openrouter: { models: [] }, orientation: { enabled: false }, sessions: { persist: true } }) });
    const call = async (/** @type {any} */ args) => JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } })).result.content[0].text);
    const { sessionId } = await call({ action: "init", prompt: "PLAN A", decision: "d", bar: "b" });
    const round = async () => { await call({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" }); return call({ action: "dispatch_peers", sessionId }); };
    await round();
    await call({ action: "submit_adjudication", sessionId, verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", action: "accept", reason: "real" }] });
    await call({ action: "submit_revision", sessionId, revisedPlan: plan });
    await round();
    const end = await call({ action: "submit_adjudication", sessionId, verdict: "APPROVE", decisions: [] });
    const saved = /** @type {any} */ (readSession(end.sessionId, { dir }));
    assert.deepEqual([saved.question, saved.converged, saved.finalPlan.startsWith("PLAN B"), saved.finalPlanAltered], ["PLAN A", true, true, altered]);
    assert.equal(saved.finalPlanHash, require("node:crypto").createHash("sha256").update(plan).digest("hex"));
  }
});

test("exclude keeps a whole family of voices out of the run", async () => {
  /** @type {string[]} */ const called = [];
  const voice = (/** @type {string} */ name) => ({ name, structuredReplies: true, capabilities: {}, async health() { return { ok: true }; }, async ask() { called.push(name); return { provider: name, model: "m", isError: false, text: json("APPROVE"), ms: 1 }; } });
  const record = { alias: "sol", provider: "codex", model: "gpt-b", consensus: true };
  const start = (/** @type {string[]} */ names, /** @type {any} */ args) => {
    const srv = buildServer({ providers: /** @type {any} */ (names.map(voice)), getConfig: () => /** @type {any} */ ({ providers: {}, openrouter: { models: [record] } }) });
    const call = async (/** @type {any} */ a) => JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: a } })).result.content[0].text);
    return { call, init: call({ action: "init", prompt: "p", ...args }) };
  };
  assert.deepEqual((await start(["codex", "gemini"], { voices: ["codex:sol"] }).init).voices, ["codex:sol"], "the second GPT voice is on the panel");
  const { call, init } = start(["codex", "gemini"], { exclude: ["codex"] });
  const { sessionId } = await init;
  await call({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  await call({ action: "dispatch_peers", sessionId });
  assert.deepEqual(called, ["gemini"]);
  assert.equal((await start(["codex"], { exclude: ["codex"] }).init).error, "no-reviewer-left");
  assert.equal((await start(["codex"], { exclude: [] }).init).error, "exclude-invalid");
  assert.deepEqual((await start(["codex"], { exclude: ["gpt"] }).init).unknown, ["gpt"]);
  assert.equal((await start(["codex", "gemini"], { exclude: ["codex"], voices: ["codex"] }).init).error, "voices-unavailable");
});

test("the blockers of a reply without a readable verdict are recorded and stay open", () => {
  let s = loop.initConsensusLoop({ plan: "v1", quorumFloor: 1, frame: {} });
  s = loop.addOpinions(loop.recordBlindVerdict(s, "VERDICT: APPROVE"), [{ source: "grok", structured: false, isError: false, verdict: null, criticalIssues: [{ category: "correctness", description: "deletes all rows" }] }]);
  assert.deepEqual([s.results[0].criticalIssues[0].id, s.ledger?.map((e) => e.description)], ["R1-1", ["deletes all rows"]]);
  assert.match(/** @type {any} */ (loop.finalize({ ...s, status: "unresolved" })).finalReport, /\*\*Open blockers\*\* \(1\):\n- R1-1 \[correctness\] grok: deletes all rows/);
});

test("a refused free-text reply objects, so the others cannot agree without it", async () => {
  const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
  const bridge = require("../server/openrouter/index.js");
  const body = { choices: [{ message: { content: "VERDICT: REQUEST_CHANGES\n- [security] leaks the key" }, finish_reason: "content_filter" }] };
  const refused = makeOpenAICompatibleProvider(/** @type {any} */ ({ name: "grok", apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
    bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, apiKey: "test", fetchImpl: async () => new Response(JSON.stringify(body)) }) } }));
  const voice = (/** @type {string} */ name) => ({ name, structuredReplies: true, capabilities: {}, async health() { return { ok: true }; }, async ask() { return { provider: name, model: "m", isError: false, text: json("APPROVE"), ms: 1 }; } });
  const srv = buildServer({ providers: /** @type {any} */ ([voice("codex"), voice("gemini"), { ...refused, async health() { return { ok: true }; } }]), getConfig: () => /** @type {any} */ ({ providers: {}, openrouter: { models: [] }, orientation: { enabled: false } }) });
  const call = async (/** @type {any} */ args) => JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } })).result.content[0].text);
  const { sessionId } = await call({ action: "init", prompt: "p", decision: "d", bar: "b" });
  await call({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  const d = await call({ action: "dispatch_peers", sessionId });
  assert.equal(d.opinions[2].errorKind, "refused");
  assert.equal((await call({ action: "submit_adjudication", sessionId, verdict: "APPROVE", decisions: [] })).status, "await_revision");
});

/** A run up to the adjudication of one round, on the pure loop. @param {any} state @param {any[]} results @param {string} [blind] */
const answered = (state, results, blind = "VERDICT: APPROVE") => loop.addOpinions(loop.recordBlindVerdict(state, blind),
  results.map((r) => ({ source: "codex", structured: true, isError: false, criticalIssues: [], ...r })));
const begin = (/** @type {any} */ over = {}) => loop.initConsensusLoop({ plan: "v1", quorumFloor: 1, frame: {}, ...over });

test("carried blockers are open until a reviewer of the new run answers, and every view says the same", () => {
  const carry = "- R1-1 [correctness] deletes the wrong table -> open when the run ended; arbiter: accepted\n- R1-2 [ops] no rollback -> open when the run ended; arbiter: accepted";
  const silent = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry }), [{ isError: true, errorKind: "timeout", verdict: null }]), status: "unresolved" }));
  assert.deepEqual(silent.openBlockers.map((/** @type {any} */ b) => b.id), ["R1-1", "R1-2"]);
  assert.equal((silent.carry.match(/-> open when/g) || []).length, 2);

  const settled = /** @type {any} */ (loop.finalize(loop.submitAdjudication(answered(begin({ carry }), [{ verdict: "APPROVE" }]), { verdict: "APPROVE", decisions: [] })));
  assert.doesNotMatch(settled.carry + settled.finalReport, /open when the run ended/);

  const again = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry }), [{ verdict: "REQUEST_CHANGES", criticalIssues: [{ category: "ops", description: "R1-2: still no rollback" }] }]), status: "unresolved" }));
  assert.deepEqual(again.openBlockers.map((/** @type {any} */ b) => b.id), ["R2-1"]);
  assert.equal(again.openBlockers[0].description, "R1-2: still no rollback [R1-2: no rollback]", "a blocker holds the words of the one that it names");
  assert.match(again.carry, /R1-1 .* -> not raised again in a later run/);
  assert.match(again.carry, /R1-2 \[ops\] no rollback -> named again in R2-1/);
});

test("a bare rejection leaves the earlier blockers open", () => {
  let s = answered(begin(), [{ verdict: "REQUEST_CHANGES", criticalIssues: [{ category: "correctness", description: "deletes the wrong table" }] }]);
  s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "APPROVE", decisions: /** @type {any} */ ([{ id: "R1-1", action: "dismiss", reason: "false" }]) }), "v2", "x");
  const out = /** @type {any} */ (loop.finalize({ ...answered(s, [{ verdict: "REJECT" }]), status: "unresolved" }));
  assert.deepEqual(out.openBlockers.map((/** @type {any} */ b) => b.id), ["R1-1"]);
});

test("the host can keep its own closing condition or drop it", () => {
  const blind = "VERDICT: APPROVE\n- [ops] CONDITION: rotate the key before step 3";
  const closing = () => answered(begin({ maxRounds: 1 }), [{ verdict: "APPROVE" }], blind);
  const kept = loop.submitAdjudication(closing(), { verdict: "APPROVE", decisions: /** @type {any} */ ([{ id: "R1-1", action: "condition", reason: "agreed" }]) });
  assert.equal(kept.status, "converged");
  assert.deepEqual(/** @type {any} */ (loop.finalize(kept)).conditions.map((/** @type {any} */ c) => [c.source, c.description]), [["host", "rotate the key before step 3"]]);
  assert.equal(loop.submitAdjudication(closing(), { verdict: "APPROVE", decisions: /** @type {any} */ ([{ id: "R1-1", action: "dismiss", reason: "rotated already" }]) }).status, "converged");
});

test("a failed JSON reviewer gets its next round before a text reviewer ends the run", () => {
  const text = { source: "gemini", structured: false, verdict: "APPROVE" };
  let s = answered(begin(), [{ isError: true, errorKind: "timeout", verdict: null }, text]);
  s = loop.submitAdjudication(s, { verdict: "APPROVE", decisions: [] });
  assert.equal(s.status, "await_revision");
  s = loop.submitAdjudication(answered(loop.submitRevision(s, "v1", "none"), [{ verdict: "APPROVE" }, text]), { verdict: "APPROVE", decisions: [] });
  assert.deepEqual([s.status, s.stopReason], ["stopped", "text-only-review"]);
});

test("a changed ruling keeps no old reason, and a point without an id is found again by its text", () => {
  const own = { source: "arbiter", category: "ops", description: "my own point" };
  let s = answered(begin(), [{ verdict: "REQUEST_CHANGES", criticalIssues: [{ category: "ops", description: "x" }] }]);
  s = loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id: "R1-1", action: "dismiss", reason: "false" }, { ...own, action: "accept", reason: "real" }]) });
  s = loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id: "R1-1", action: "accept" }, { ...own, action: "dismiss", reason: "covered" }]) });
  assert.deepEqual(/** @type {any} */ (s.ledger).map((/** @type {any} */ e) => [e.id, e.action, e.reason]), [["R1-1", "accept", undefined], ["R1-2", "dismiss", "covered"]]);
});

test("a removed review file or an extra one in the list is no fix, and end: true always gives a way out", async (t) => {
  const s = await run(t, { codex: [bug] });
  const d = await s.round();
  const ruled = await s.accept(d);
  assert.deepEqual(ruled.rulings, [{ id: "R1-1", source: "codex", action: "accept" }]);
  s.write("v1", "other.js");
  assert.equal((await s.call("submit_revision", { revisedPlan: "PLAN", files: [{ path: "app.js" }, { path: "other.js" }] })).error, "revision-unchanged");
  s.remove("app.js");
  const gone = await s.call("submit_revision", { revisedPlan: "PLAN 2" });
  assert.equal(gone.error, "review-file-invalid");
  assert.match(gone.note, /send files without it/);
  assert.equal((await s.call("submit_revision", { revisedPlan: "PLAN 2", files: [{ path: "other.js" }] })).status, "await_blind");
  const end = await s.call("submit_revision", { end: true });
  assert.deepEqual([end.stopReason, end.openBlockers.map((/** @type {any} */ b) => b.id)], ["ended-by-host", ["R1-1"]]);
});

test("an interrupted run stays on offer until its own carry is used or the user drops it", async (t) => {
  const interrupted = require("../core/interrupted.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-offer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, "interrupted");
  const carry = "- R1-1 [correctness] finding A -> open when the run ended; arbiter: accepted\n- R2-1 [correctness] finding B -> open when the run ended; arbiter: accepted";
  const lose = () => interrupted.save(folder, { session: "00000000-0000-4000-8000-000000000001", key: interrupted.keyOf(dir, "Merge?"), round: 1, open: 2, carry, plan: "PR 1", pid: 2 ** 30 }, { maxRecords: 10, maxAgeDays: 30 });
  const srv = buildServer({ sessionsDir: dir, providers: /** @type {any} */ ([{ name: "codex", structuredReplies: true, capabilities: {}, async health() { return { ok: true }; }, async ask() { return { provider: "codex", model: "m", isError: false, text: json("APPROVE"), ms: 1 }; } }]),
    getConfig: () => /** @type {any} */ ({ providers: {}, openrouter: { models: [] }, orientation: { enabled: false }, sessions: { persist: true } }) });
  const call = async (/** @type {any} */ args) => JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } })).result.content[0].text);
  const init = { action: "init", prompt: "PR 2", decision: "Merge?", bar: "b", cwd: dir };
  lose();
  const older = await call({ ...init, carry: carry.split("\n")[0] });
  assert.deepEqual([older.interrupted.open, older.interrupted.plan], [2, "PR 1"], "an older carry does not settle the newer finding");
  const { sessionId } = await call(init);
  await call({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  await call({ action: "dispatch_peers", sessionId });
  assert.equal((await call({ action: "submit_adjudication", sessionId, verdict: "APPROVE", decisions: [] })).converged, true);
  assert.equal((await call(init)).interrupted.open, 2, "another review with the same question does not settle them");
  assert.equal((await call({ ...init, continue: true })).error, "continue-invalid");
  assert.equal((await call({ ...init, continue: false })).interrupted, undefined);
  const fresh = await call(init);
  assert.equal(fresh.interrupted, undefined);
  await call({ action: "record_blind", sessionId: fresh.sessionId, blindVerdict: "VERDICT: REQUEST_CHANGES\n- [correctness] my own finding" });
  assert.match(JSON.parse(fs.readFileSync(path.join(folder, fresh.sessionId + ".json"), "utf8")).carry, /my own finding -> open when the run ended/, "kept before any reviewer answers");
});

test("only its own reviewer closes a blocker", () => {
  let s = answered(begin(), [{ verdict: "REQUEST_CHANGES", criticalIssues: [{ category: "correctness", description: "deletes the wrong table" }] }, { source: "gemini", verdict: "APPROVE" }]);
  s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id: "R1-1", action: "accept", reason: "real" }]) }), "v2", "x");
  const out = /** @type {any} */ (loop.finalize({ ...answered(s, [{ isError: true, errorKind: "timeout", verdict: null }, { source: "gemini", verdict: "APPROVE" }]), status: "unresolved" }));
  assert.deepEqual(out.openBlockers.map((/** @type {any} */ b) => b.id), ["R1-1"]);
});

test("a text reviewer's blocker needs a ruling before the run can end on its text", () => {
  const s = answered(begin(), [{ source: "gemini", structured: false, verdict: "REQUEST_CHANGES", criticalIssues: [{ category: "security", description: "leaks the key" }] }]);
  assert.equal(loop.submitAdjudication(s, { verdict: "APPROVE", decisions: [] }).status, "await_revision");
  assert.equal(loop.submitAdjudication(s, { verdict: "APPROVE", decisions: /** @type {any} */ ([{ id: "R1-1", action: "dismiss", reason: "the key is public" }]) }).stopReason, "text-only-review");
});
