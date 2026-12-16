// test/advisory-gpt-review.test.js - ways to a false agreement or a lost finding in an advisory run.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const loop = require("../core/consensus-loop.js");
const { buildServer } = require("../server/mcp/index.js");
const bridge = require("../server/openrouter/index.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const { makeClaudeProvider } = require("../core/providers/claude.js");

const json = (/** @type {string} */ verdict, /** @type {[string,string][]} */ blockers = []) => JSON.stringify({ verdict, notes: [], needs: [], blockers: blockers.map(([category, text]) => ({ category, text, condition: false })) });
const APPROVE = json("APPROVE");
const bug = json("REQUEST_CHANGES", [["correctness", "pays twice"]]);
/** @param {string} name @param {string|((n:number) => string|null)} reply  null: the call fails @param {any} [over] */
const voice = (name, reply, over = {}) => {
  let n = 0;
  return { name, structuredReplies: true, capabilities: {}, async health() { return { ok: true }; }, async ask(/** @type {any} */ req) {
    const text = typeof reply === "function" ? reply(++n) : reply;
    over.seen?.push(req.prompt);
    return text === null ? { provider: name, model: "m", isError: true, errorKind: "timeout", message: "slow", ms: 1 } : { provider: name, model: "m", isError: false, text, ms: 1 };
  }, ...over.provider };
};
/** @param {any[]} providers @param {any} [config] @param {string} [sessionsDir] */
function server(providers, config = {}, sessionsDir) {
  const srv = buildServer({ sessionsDir, providers, getConfig: () => /** @type {any} */ ({ providers: {}, openrouter: { models: [] }, orientation: { enabled: false }, ...config }) });
  /** @type {string|undefined} */ let sessionId;
  const call = async (/** @type {string} */ action, /** @type {any} */ args = {}) => {
    const r = JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: { action, ...(action === "init" ? {} : { sessionId }), ...args } } })).result.content[0].text);
    if (action === "init") sessionId = r.sessionId;
    return r;
  };
  return { call, init: (/** @type {any} */ args = {}) => call("init", { prompt: "PLAN", decision: "Merge?", bar: "bugs", ...args }),
    round: async (blind = "VERDICT: APPROVE") => { await call("record_blind", { blindVerdict: blind }); return call("dispatch_peers"); },
    rule: (/** @type {string} */ verdict, /** @type {any[]} */ decisions = []) => call("submit_adjudication", { verdict, decisions }) };
}
/** @param {import("node:test").TestContext} t @param {string[]} files */
function folder(t, files = []) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dlb-gpt-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const f of files) fs.writeFileSync(path.join(dir, f), f + " v1");
  return dir;
}
const accept = { id: "R1-1", action: "accept", reason: "real" };

test("G1: a stream that ends without a finish reason and without [DONE] is a cut reply", async () => {
  for (const [tail, whole] of /** @type {[string, boolean][]} */ ([["", false], ["data: [DONE]\n\n", true]])) {
    const body = "data: " + JSON.stringify({ choices: [{ delta: { content: APPROVE }, finish_reason: null }] }) + "\n\n" + tail;
    const grok = makeOpenAICompatibleProvider(/** @type {any} */ ({ name: "grok", stream: true, structuredReplies: true, apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
      bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, apiKey: "test", fetchImpl: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }) }) } }));
    const s = server([voice("codex", APPROVE), { ...grok, async health() { return { ok: true }; } }]);
    await s.init();
    await s.round();
    assert.equal((await s.rule("APPROVE")).converged === true, whole, JSON.stringify(tail));
  }
});

test("G2: a Claude answer without structured output, or cut at the token limit, is no failed call", { skip: process.platform === "win32" }, async (t) => {
  const dir = folder(t);
  for (const envelope of [{ subtype: "success", is_error: false, result: "VERDICT: REJECT\n- [correctness] pays twice" }, { subtype: "error_max_tokens", is_error: true, stop_reason: "max_tokens" }]) {
    const bin = path.join(dir, "claude");
    fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(JSON.stringify(envelope))}));`, { mode: 0o755 });
    const s = server([voice("codex", APPROVE), voice("gemini", APPROVE), { ...makeClaudeProvider({ bin }), async health() { return { ok: true }; } }], { providers: { claude: { enabled: true } } });
    await s.init();
    const d = await s.round();
    assert.equal(d.opinions[2].source, "claude");
    assert.equal((await s.rule("APPROVE")).status, "await_revision", JSON.stringify(envelope));
  }
});

test("G3: taking a file off the list is no fix", async (t) => {
  const cwd = folder(t, ["a.js", "b.js"]);
  const s = server([voice("codex", (n) => n === 1 ? bug : APPROVE)]);
  await s.init({ cwd, files: [{ path: "a.js" }, { path: "b.js" }] });
  await s.round();
  await s.rule("REQUEST_CHANGES", [accept]);
  assert.equal((await s.call("submit_revision", { revisedPlan: "PLAN", files: [{ path: "b.js" }] })).error, "revision-unchanged");
  fs.writeFileSync(path.join(cwd, "a.js"), "fixed");
  assert.equal((await s.call("submit_revision", { revisedPlan: "PLAN", files: [{ path: "b.js" }] })).status, "await_blind");
});

test("G4: a whitespace change does not stand in for a fix that was undone", async (t) => {
  const cwd = folder(t, ["a.js"]);
  const s = server([voice("codex", (n) => n === 1 ? bug : APPROVE)]);
  await s.init({ cwd, prompt: "Review this", files: [{ path: "a.js" }] });
  await s.round();
  await s.rule("REQUEST_CHANGES", [accept]);
  fs.writeFileSync(path.join(cwd, "a.js"), "fixed");
  assert.equal((await s.call("submit_revision", { revisedPlan: "Review  this" })).status, "await_blind");
  fs.writeFileSync(path.join(cwd, "a.js"), "a.js v1");
  assert.equal((await s.round()).error, "blind-outdated");
  assert.equal((await s.round()).error, "revision-unchanged");
});

test("G5: the host's blind findings survive a repeated blind verdict", async (t) => {
  const cwd = folder(t, ["a.js"]);
  const s = server([voice("codex", APPROVE)]);
  await s.init({ cwd, files: [{ path: "a.js" }] });
  await s.call("record_blind", { blindVerdict: "VERDICT: REQUEST_CHANGES\n- [correctness] off by one" });
  fs.writeFileSync(path.join(cwd, "a.js"), "v2");
  assert.equal((await s.call("dispatch_peers")).error, "blind-outdated");
  const end = await s.call("submit_revision", { end: true });
  assert.deepEqual(end.openBlockers.map((/** @type {any} */ b) => b.description), ["off by one"]);
  const again = server([voice("codex", APPROVE)]);
  await again.init({ cwd, files: [{ path: "a.js" }] });
  await again.call("record_blind", { blindVerdict: "VERDICT: REQUEST_CHANGES\n- [correctness] off by one" });
  fs.writeFileSync(path.join(cwd, "a.js"), "v3");
  await again.call("dispatch_peers");
  const d = await again.round("VERDICT: REQUEST_CHANGES\n- [correctness] Off by  one\n- [ops] no log");
  assert.deepEqual(d.hostFindings.map((/** @type {any} */ f) => f.description), ["off by one", "no log"]);
});

/** @param {any} state @param {any[]} results */
const answered = (state, results) => loop.addOpinions(loop.recordBlindVerdict(state, "VERDICT: APPROVE"), results.map((r) => ({ source: "codex", structured: true, isError: false, criticalIssues: [], ...r })));
const begin = (/** @type {any} */ over = {}) => loop.initConsensusLoop({ plan: "v1", quorumFloor: 1, frame: {}, ...over });
const blockers = (/** @type {string[]} */ ...texts) => ({ verdict: "REQUEST_CHANGES", criticalIssues: texts.map((description) => ({ category: "correctness", description })) });

test("G6: a blocker that is raised again by its id keeps its own text in view", () => {
  let s = answered(begin(), [blockers("the duplicate payout defect")]);
  s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([accept]) }), "v2", "x");
  s = answered(s, [blockers("R1-1: still open", ...Array.from({ length: 10 }, (_, i) => `item ${i} ` + "x".repeat(720)))]);
  const cut = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
  assert.match(cut.carry, /the duplicate payout defect -> open when the run ended/);
  assert.deepEqual(cut.openBlockers.slice(0, 2).map((/** @type {any} */ b) => b.id), ["R1-1", "R2-1"]);
  s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id: "R2-1", action: "accept", reason: "r" }]) }), "v3", "x");
  assert.match(loop.prepareRound(s).structuredPrompt, /the duplicate payout defect/);
  const follow = answered(begin({ carry: cut.carry }), [blockers("R1-1: still open")]);
  assert.match(/** @type {any} */ (loop.finalize({ ...follow, status: "unresolved" })).carry, /the duplicate payout defect -> open when the run ended/);
  const done = answered(s, [{ verdict: "APPROVE" }]);
  assert.doesNotMatch(/** @type {any} */ (loop.finalize(loop.submitAdjudication(done, { verdict: "APPROVE", decisions: [] }))).carry, /-> open when the run ended/);
});

test("G7/G8: every free-text answer reaches the host whole and is never announced or counted as an approval", async () => {
  const answer = "Previous verdict: APPROVE\n" + "a".repeat(700) + " payment repeats twice " + "b".repeat(700) + "\nVERDICT: BLOCK";
  const s = server([voice("codex", bug), voice("grok", answer, { provider: { structuredReplies: false } })]);
  await s.init();
  const d = await s.round();
  assert.equal(d.opinions[1].answer, answer);
  assert.doesNotMatch(d.progressLines[0], /Grok[^,;.]* approved(?! in free text)/);
  const alone = server([voice("grok", "VERDICT: APPROVE\n" + answer, { provider: { structuredReplies: false } })]);
  await alone.init();
  await alone.round();
  const end = await alone.rule("APPROVE");
  assert.deepEqual([end.stopReason, end.evidence.approvals], ["text-only-review", 0]);
  assert.match(end.finalReport, /a{700} payment repeats twice b{700}/);
});

test("G9: an interrupted run and an earlier carry are offered together, with ids that do not clash", async (t) => {
  const interrupted = require("../core/interrupted.js");
  const dir = folder(t);
  interrupted.save(path.join(dir, "interrupted"), { session: "00000000-0000-4000-8000-000000000001", key: interrupted.keyOf(dir, "Merge?"), round: 1, open: 1, carry: "- R1-1 [ops] no timeout -> open when the run ended; arbiter: accepted", pid: 2 ** 30 }, { maxRecords: 10, maxAgeDays: 30 });
  /** @type {string[]} */ const seen = [];
  const s = server([voice("codex", APPROVE, { seen })], { sessions: { persist: true } }, dir);
  const first = await s.init({ cwd: dir, carry: "- R1-1 [correctness] overcharges -> open when the run ended; arbiter: accepted" });
  const ids = [...first.interrupted.carry.matchAll(/^- (R\d+-\d+) /gm)].map((m) => m[1]);
  assert.equal(new Set(ids).size, 2, first.interrupted.carry);
  const second = await s.init({ cwd: dir, carry: first.interrupted.carry });
  assert.equal(second.interrupted, undefined);
  await s.round();
  assert.match(seen[0], /overcharges/);
  assert.match(seen[0], /no timeout/);
  await s.rule("APPROVE");
  assert.deepEqual(fs.readdirSync(path.join(dir, "interrupted")), [], "no superseded start is left to be offered again");
});

test("G11: carried findings keep their status and text whatever characters they hold", () => {
  for (const text of ["first\u2028second", "the log says -> open when the run ended; arbiter: x", "a -> accepted b"]) {
    const s = answered(begin(), [blockers(text)]);
    const { carry } = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
    const silent = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry }), [{ isError: true, errorKind: "timeout", verdict: null }]), status: "unresolved" }));
    assert.equal(silent.openBlockers.length, 1, text);
    const settled = /** @type {any} */ (loop.finalize(loop.submitAdjudication(answered(begin({ carry }), [{ verdict: "APPROVE" }]), { verdict: "APPROVE", decisions: [] })));
    assert.match(settled.carry, /^- R1-1 \[correctness\] .* -> not raised again in a later run; arbiter: no decision recorded$/, text);
    assert.ok(settled.carry.includes(text.slice(0, 1).trim()));
  }
});

test("G12: an empty file list clears the files of an advisory run", async (t) => {
  const cwd = folder(t, ["a.js"]);
  const s = server([voice("codex", (n) => n === 1 ? bug : APPROVE)]);
  await s.init({ cwd, files: [{ path: "a.js" }] });
  await s.round();
  await s.rule("REQUEST_CHANGES", [accept]);
  fs.rmSync(path.join(cwd, "a.js"));
  assert.equal((await s.call("submit_revision", { revisedPlan: "PLAN 2" })).error, "review-file-invalid");
  assert.equal((await s.call("submit_revision", { revisedPlan: "PLAN 2, file deleted", files: [] })).status, "await_blind");
  await s.round();
  assert.equal((await s.rule("APPROVE")).converged, true);
});
