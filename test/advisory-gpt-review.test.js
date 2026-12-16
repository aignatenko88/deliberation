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

test("G4: the same plan with space around it does not stand in for a fix that was undone", async (t) => {
  const cwd = folder(t, ["a.js"]);
  const s = server([voice("codex", (n) => n === 1 ? bug : APPROVE)]);
  await s.init({ cwd, prompt: "Review this", files: [{ path: "a.js" }] });
  await s.round();
  await s.rule("REQUEST_CHANGES", [accept]);
  fs.writeFileSync(path.join(cwd, "a.js"), "fixed");
  assert.equal((await s.call("submit_revision", { revisedPlan: "Review this\n" })).status, "await_blind");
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
  const d = await again.round("VERDICT: REQUEST_CHANGES\n- [correctness] off by one\n- [correctness] off by  one\n- [ops] no log");
  assert.deepEqual(d.hostFindings.map((/** @type {any} */ f) => f.description), ["off by one", "off by  one", "no log"], "inner space can be what the finding is about");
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

test("G11: carried findings keep their status and text whatever characters they hold", () => {
  for (const text of ["first\u2028second", "the log says -> open when the run ended; arbiter: x", "a -> accepted b", '"quoted" first', "parses '-> accepted' instead of '=> accepted'"]) {
    const s = answered(begin(), [blockers(text)]);
    const { carry } = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
    const silent = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry }), [{ isError: true, errorKind: "timeout", verdict: null }]), status: "unresolved" }));
    assert.equal(silent.openBlockers.length, 1, text);
    const settled = /** @type {any} */ (loop.finalize(loop.submitAdjudication(answered(begin({ carry }), [{ verdict: "APPROVE" }]), { verdict: "APPROVE", decisions: [] })));
    assert.match(settled.carry, /^- R1-1 \[correctness\] .* -> not raised again in a later run; arbiter: no decision recorded$/, text);
    assert.equal(silent.openBlockers[0].description, text.replace("\u2028", " "), "the text comes back as it was");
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

test("G13: an answer that arrived and cannot be parsed objects, also when only its last event is cut", async () => {
  const body = "data: " + JSON.stringify({ choices: [{ delta: { content: bug }, finish_reason: null }] }) + "\n\ndata: {\"choices\":[{\"finish_rea";
  const grok = makeOpenAICompatibleProvider(/** @type {any} */ ({ name: "grok", stream: true, structuredReplies: true, apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
    bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, apiKey: "test", fetchImpl: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }) }) } }));
  const s = server([voice("codex", APPROVE), voice("gemini", APPROVE), { ...grok, async health() { return { ok: true }; } }]);
  await s.init();
  await s.round();
  assert.equal((await s.rule("APPROVE")).status, "await_revision");
});

test("G14: a cut or refused Claude answer objects whatever the exit code", { skip: process.platform === "win32" }, async (t) => {
  const bin = path.join(folder(t), "claude");
  for (const [stop, kind] of [["max_tokens", "truncated"], ["refusal", "refused"], [undefined, "unknown"]]) {
    const envelope = JSON.stringify({ subtype: "error", is_error: true, stop_reason: stop });
    fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(envelope)}, () => process.exit(1)));`, { mode: 0o755 });
    const r = /** @type {any} */ (await makeClaudeProvider({ bin }).ask({ prompt: "p", context: "consensus" }));
    assert.deepEqual([r.isError, r.errorKind], [true, kind]);
  }
});

test("G15: letter case tells two findings, and two plans, apart", async (t) => {
  const cwd = folder(t, ["a.js"]);
  const s = server([voice("codex", (n) => n === 1 ? bug : APPROVE)]);
  await s.init({ cwd, prompt: "copy src/Key.js", files: [{ path: "a.js" }] });
  await s.call("record_blind", { blindVerdict: "VERDICT: REQUEST_CHANGES\n- [correctness] fails to copy src/Key.js" });
  fs.writeFileSync(path.join(cwd, "a.js"), "v2");
  await s.call("dispatch_peers");
  const d = await s.round("VERDICT: REQUEST_CHANGES\n- [correctness] fails to copy src/key.js");
  assert.deepEqual(d.hostFindings.map((/** @type {any} */ f) => f.description), ["fails to copy src/Key.js", "fails to copy src/key.js"]);
  await s.rule("REQUEST_CHANGES", [accept, ...d.hostFindings.map((/** @type {any} */ f) => ({ id: f.id, action: "accept", reason: "real" }))]);
  assert.equal((await s.call("submit_revision", { revisedPlan: "copy src/key.js" })).status, "await_blind");
});

test("G16: a blocker stays open through a chain of blockers that name each other, also over a carry", () => {
  const next = (/** @type {any} */ s, /** @type {string} */ id, /** @type {number} */ n) => loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id, action: "accept", reason: "r" }]) }), "v" + n, "x");
  let s = next(answered(begin(), [blockers("pays twice")]), "R1-1", 2);
  s = next(answered(s, [blockers("R1-1: still open")]), "R2-1", 3);
  s = answered(s, [blockers("R2-1: still open", ...Array.from({ length: 10 }, (_, i) => `item ${i} ` + "x".repeat(720)))]);
  const cut = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
  assert.match(cut.carry, /pays twice -> open when the run ended/);
  const follow = answered(begin({ carry: cut.carry }), [blockers("R2-1: still open")]);
  const out = /** @type {any} */ (loop.finalize({ ...follow, status: "unresolved" }));
  assert.match(out.carry, /pays twice -> open when the run ended/);
  assert.doesNotMatch(out.carry, /item 3 x+ -> open/);
});

test("G17: free-text answers are in the reply when the dispatch itself ends the run", async () => {
  const many = json("REQUEST_CHANGES", Array.from({ length: 20 }, (_, i) => /** @type {[string,string]} */ (["correctness", `item ${i} ` + "x".repeat(1900)])));
  const s = server([voice("codex", many), voice("gemini", many), voice("grok", "VERDICT: REJECT\nPayouts repeated twice in retry.", { provider: { structuredReplies: false } })]);
  await s.init();
  const end = await s.round();
  assert.equal(end.stopReason, "ledger-too-large");
  assert.match(end.finalReport, /\*\*Answers that are no valid review\*\* \(not counted as approval\):\ngrok:\nVERDICT: REJECT\nPayouts repeated twice in retry\./);
});

test("G20: an agreement leaves no carried blocker open, also one that a kept condition names", () => {
  const s = answered(begin({ maxRounds: 1, carry: "- R1-1 [ops] payouts run twice -> open when the run ended; arbiter: accepted" }), [{ verdict: "APPROVE", criticalIssues: [{ category: "ops", description: "CONDITION: R1-1: disable payouts before step 2" }] }]);
  const out = /** @type {any} */ (loop.finalize(loop.submitAdjudication(s, { verdict: "APPROVE", decisions: /** @type {any} */ ([{ id: "R2-1", action: "condition", reason: "agreed" }]) })));
  assert.match(out.carry, /payouts run twice -> not raised again in a later run/);
  assert.doesNotMatch(out.carry + out.finalReport, /open when the run ended/);
});

test("G21: an open condition whose text holds an arrow stays open in the carry text", () => {
  const s = answered(begin({ maxRounds: 1 }), [{ verdict: "APPROVE", criticalIssues: [{ category: "ops", description: "CONDITION: write -> accepted to the log first" }] }]);
  const { carry } = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
  const next = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry }), [{ isError: true, errorKind: "timeout", verdict: null }]), status: "unresolved" }));
  assert.equal(next.openBlockers.length, 1, carry);
  assert.match(next.openBlockers[0].description, /write -> accepted to the log first$/);
});

test("G22: a failed call of any kind prevents agreement until that reviewer approves, and two in a row end the run", async () => {
  for (const errorKind of ["timeout", "network", "empty", "upstream", "auth", "unknown", "parse"]) {
    const failing = (/** @type {number} */ times) => {
      let n = 0;
      return voice("gemini", "", { provider: { async ask() { return ++n <= times ? { provider: "gemini", model: "m", isError: true, errorKind, retryable: false, message: bug, ms: 1 } : { provider: "gemini", model: "m", isError: false, text: APPROVE, ms: 1 }; } } });
    };
    for (const [times, end] of /** @type {[number, string][]} */ ([[1, "converged"], [99, "objector-dropped"]])) {
      const s = server([voice("codex", APPROVE), voice("grok", APPROVE), failing(times)], { consensus: { quorumFloor: 2 } });
      await s.init();
      await s.round();
      assert.equal((await s.rule("APPROVE")).status, "await_revision", errorKind);
      await s.call("submit_revision", { revisedPlan: "PLAN" });
      await s.round();
      const second = await s.rule("APPROVE");
      if (end === "converged") { assert.equal(second.status, end, errorKind); continue; }
      await s.call("submit_revision", { revisedPlan: "PLAN" });
      const last = await s.round();
      assert.deepEqual([last.status, last.stopReason, last.droppedProviders], ["unresolved", end, ["gemini"]], errorKind);
      assert.match(last.finalReport, /a reviewer that had not approved failed two rounds in a row/);
    }
  }
});

test("G24: a ruling without an id fits only a finding with the same letter case", async () => {
  const s = server([voice("codex", APPROVE)]);
  await s.init();
  await s.round("VERDICT: REQUEST_CHANGES\n- [correctness] fails to copy src/Key.js");
  await s.rule("REQUEST_CHANGES", [{ id: "R1-1", action: "accept", reason: "real" }]);
  const r = await s.rule("APPROVE", [{ source: "host", category: "correctness", description: "fails to copy src/key.js", action: "dismiss", reason: "the installer covers it" }]);
  assert.notEqual(r.status, "converged");
});

const failed = { isError: true, errorKind: "timeout", verdict: null };
const gemini = { source: "gemini" };
/** Accept a blocker and go on. @param {any} s @param {string} id @param {number} n */
const next = (s, id, n) => loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ (id ? [{ id, action: "accept", reason: "r" }] : []) }), "v" + n, "x");
/** @param {any} s @returns {any} */
const cut = (s) => loop.finalize({ ...s, status: "unresolved" });
const ids = (/** @type {any} */ out) => out.openBlockers.map((/** @type {any} */ b) => b.id);
const six = Array.from({ length: 6 }, (_, i) => `item ${i} ` + "x".repeat(1100));

test("G25: a finding is open as long as an open one names it, whoever raised it, over a chain and over a follow-up", () => {
  let s = next(answered(begin(), [blockers("pays twice"), { ...gemini, verdict: "APPROVE" }]), "R1-1", 2);
  s = next(answered(s, [{ verdict: "APPROVE" }, { ...gemini, ...blockers("_R1-1_ still open") }]), "R2-1", 3);
  const end = cut(answered(s, [blockers(...six), { ...gemini, ...failed }]));
  assert.deepEqual(ids(end).slice(0, 2), ["R1-1", "R2-1"]);
  assert.match(end.carry, /^- R1-1 \[correctness\] pays twice -> open when the run ended/m);
  // The follow-up raises only the last link, beside enough text to push settled lines out.
  const later = cut(answered(begin({ carry: end.carry }), [blockers("R2-1: again", ...six)]));
  assert.deepEqual(ids(later).slice(0, 3), ["R1-1", "R2-1", "R4-1"]);
  assert.match(later.carry, /^- R1-1 \[correctness\] pays twice -> open when the run ended; a later finding names it/m);
  // One reviewer settles what was carried in, the other one names it a round later.
  let f = begin({ carry: "- R1-1 [correctness] pays twice -> open when the run ended; arbiter: accepted", quorumFloor: 2 });
  f = next(answered(f, [{ verdict: "APPROVE" }, { ...gemini, ...failed }]), "", 2);
  assert.deepEqual(ids(cut(answered(f, [{ verdict: "APPROVE" }, { ...gemini, ...blockers("R1-1: still open", ...six) }]))).slice(0, 2), ["R1-1", "R3-1"]);
});

test("G26: a finding keeps every character, settled or open, and a line that names one that is gone goes with it", () => {
  const refund = `drops "refund" [R9-9: "x"] -> step ${"4".repeat(700)} end`;
  const s = next(answered(begin(), [blockers(refund)]), "R1-1", 2);
  const { carry } = cut(answered(s, [{ verdict: "APPROVE" }]));
  const again = cut(answered(begin({ carry }), [blockers("R1-1: again")]));
  assert.deepEqual(again.openBlockers.map((/** @type {any} */ b) => b.description), [refund, "R1-1: again"]);
  const open = " -> open when the run ended; arbiter: accepted";
  const long = ["- R1-1 [ops] first " + "f".repeat(30000) + " -> accepted", "- R2-1 [ops] R1-1: again -> accepted", ...six.map((t, i) => `- R3-${i + 1} [ops] ${t}${open}`)].join("\n");
  assert.doesNotMatch(cut(answered(begin({ carry: long }), [{ ...failed }])).carry, /R1-1|R2-1/);
  assert.match(cut(answered(begin({ carry: long + "\n- R4-1 [ops] R2-1: again" + open }), [{ ...failed }])).carry, /first[^]*R1-1: again/, "both stay when an open line leads to them");
});

test("G27: every reviewer chosen at init is asked, also when its health check fails later", async () => {
  let up = true, asked = 0;
  const flaky = voice("gemini", null, { provider: { async health() { return { ok: up }; } } });
  const ask = flaky.ask;
  flaky.ask = async (req) => { asked++; return ask(req); };
  const s = server([voice("codex", APPROVE), voice("grok", APPROVE), flaky], { consensus: { quorumFloor: 2 } });
  await s.init();
  up = false;
  await s.round();
  assert.equal((await s.rule("APPROVE")).status, "await_revision");
  assert.equal(asked, 1);
});

test("G28: a completion that reports an error is no approval", async () => {
  const choice = { index: 0, finish_reason: "stop", message: { content: APPROVE } };
  const event = (/** @type {any} */ c) => "data: " + JSON.stringify({ choices: [c] }) + "\n\n";
  const bodies = [[JSON.stringify({ choices: [choice] }), "json", "converged"], [JSON.stringify({ error: { code: 500, message: "x" }, choices: [choice] }), "json", "await_revision"], [JSON.stringify({ choices: [{ ...choice, error: { code: 500 } }] }), "json", "await_revision"],
    [event({ index: 0, delta: { content: APPROVE }, finish_reason: "stop", error: { code: 500 } }) + "data: [DONE]\n\n", "event-stream", "await_revision"]];
  for (const [body, type, status] of bodies) {
    const p = makeOpenAICompatibleProvider(/** @type {any} */ ({ name: "grok", stream: true, structuredReplies: true, apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
      bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, apiKey: "test", fetchImpl: async () => new Response(body, { headers: { "Content-Type": type === "json" ? "application/json" : "text/event-stream" } }) }) } }));
    const s = server([{ ...p, async health() { return { ok: true }; } }], { consensus: { quorumFloor: 1 } });
    await s.init();
    await s.round();
    assert.equal((await s.rule("APPROVE")).status, status, body);
  }
});

test("G29: a failed call is not repeated inside the round, and its message holds what the reviewer wrote", { skip: process.platform === "win32" }, async (t) => {
  const { makeCodexProvider } = require("../core/providers/codex.js");
  let calls = 0;
  const codex = { ...makeCodexProvider(/** @type {any} */ ({ deviceLogin: false, run: async () => ++calls === 1 ? { code: 1, stdout: bug, stderr: "rate limit", timedOut: false } : { code: 0, stdout: APPROVE, stderr: "", timedOut: false } })), structuredReplies: true, async health() { return { ok: true }; } };
  const s = server([/** @type {any} */ (codex)], { consensus: { quorumFloor: 1 } });
  await s.init();
  const d = await s.round();
  assert.equal(calls, 1);
  assert.match(d.opinions[0].message, /pays twice/);
  assert.equal((await s.rule("APPROVE")).status, "await_revision");
  const late = makeCodexProvider(/** @type {any} */ ({ deviceLogin: false, run: async () => ({ code: null, stdout: bug, stderr: "", timedOut: true }) }));
  assert.match(/** @type {any} */ (await late.ask({ prompt: "p" })).message, /timed out[^]*pays twice/);
  const bin = path.join(folder(t), "claude");
  fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(JSON.stringify({ subtype: "success", is_error: false, result: "VERDICT: REJECT\n- [correctness] pays twice" }))}, () => process.exit(1)));`, { mode: 0o755 });
  assert.match(/** @type {any} */ (await makeClaudeProvider({ bin }).ask({ prompt: "p", context: "consensus" })).message, /code 1[^]*pays twice/);
});

test("G30: the host's own closing condition must be kept or dismissed", () => {
  const closing = () => loop.addOpinions(loop.recordBlindVerdict(begin({ maxRounds: 1 }), "VERDICT: APPROVE\n- [ops] CONDITION: back up first"), /** @type {any} */ ([{ source: "codex", structured: true, isError: false, verdict: "APPROVE", criticalIssues: [] }]));
  for (const [action, status] of [["condition", "converged"], ["dismiss", "converged"], ["defer", "unresolved"]]) {
    assert.equal(loop.submitAdjudication(closing(), { verdict: "APPROVE", decisions: /** @type {any} */ ([{ id: "R1-1", action, reason: "r" }]) }).status, status, action);
  }
});

test("G31: the limit for open findings also holds for what the host adds in its rulings", () => {
  const s = loop.submitAdjudication(answered(begin(), [{ verdict: "APPROVE" }]), { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ source: "claude", category: "ops", description: "y".repeat(60100), action: "accept" }]) });
  assert.deepEqual([s.status, s.stopReason], ["unresolved", "ledger-too-large"]);
});

test("G32: the report lists the files of the last call, not of a round that asked nobody", async (t) => {
  const cwd = folder(t, ["a.js"]);
  const s = server([voice("codex", APPROVE), voice("grok", APPROVE), voice("gemini", null)], { consensus: { quorumFloor: 2 } });
  await s.init({ cwd, files: [{ path: "a.js" }] });
  for (let i = 0; i < 2; i++) { await s.round(); await s.rule("APPROVE"); await s.call("submit_revision", { revisedPlan: "PLAN" }); }
  const sent = require("node:crypto").createHash("sha256").update("a.js v1").digest("hex");
  fs.writeFileSync(path.join(cwd, "a.js"), "never sent");
  assert.equal((await s.round()).error, "blind-outdated");
  const end = await s.round();
  assert.equal(end.stopReason, "objector-dropped");
  assert.ok(end.finalReport.includes(sent), end.finalReport);
});

test("G33: init says per reviewer how it can answer in JSON", async () => {
  const text = { provider: { structuredReplies: false } };
  const { note } = await server([voice("codex", APPROVE, text), voice("gemini", APPROVE, text), voice("grok", APPROVE, text)]).init();
  assert.match(note, /codex \(update the Codex CLI[^)]*\); gemini \(set providers\.gemini\.transport to "api"[^)]*\); grok \(set structuredReplies: true/);
});

test("G34: an objection stands over a round that did not ask its reviewer", () => {
  let s = next(answered(begin(), [{ verdict: "APPROVE" }, { ...gemini, verdict: "REJECT" }]), "", 2);
  s = loop.submitAdjudication(answered(s, [{ verdict: "APPROVE" }]), { verdict: "APPROVE", decisions: [] });
  assert.deepEqual([s.status, s.objecting], ["await_revision", ["gemini"]]);
});

test("G35: a stream error is no approval in any form, and an advisory Grok round makes one request", async () => {
  const event = (/** @type {any} */ e) => "data: " + JSON.stringify(e) + "\n\n";
  const reply = (/** @type {string} */ body, type = "text/event-stream") => new Response(body, { headers: { "Content-Type": type } });
  const p = makeOpenAICompatibleProvider(/** @type {any} */ ({ name: "grok", stream: true, structuredReplies: true, apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
    bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, apiKey: "test", fetchImpl: async () => reply(event({ choices: [{ delta: { content: APPROVE }, finish_reason: null }] }) + event({ error: "generation failed" }) + "data: [DONE]\n\n") }) } }));
  const status = async (/** @type {any} */ provider) => { const s = server([{ ...provider, async health() { return { ok: true }; } }], { consensus: { quorumFloor: 1 } }); await s.init(); await s.round(); return (await s.rule("APPROVE")).status; };
  assert.equal(await status(p), "await_revision");
  const grok = require("../server/grok/index.js");
  const { makeGrokProvider } = require("../core/providers/grok.js");
  const good = JSON.stringify({ status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: APPROVE }] }] });
  for (const first of ["", event({ error: { code: 500, message: "aborted" } })]) {
    let calls = 0;
    const g = makeGrokProvider({ structuredReplies: true, bridge: { ...grok, runGrok: (/** @type {any} */ a) => grok.runGrok({ ...a, apiKey: "test", fetchImpl: async () => ++calls === 1 ? reply(first) : reply(good, "application/json") }) } });
    assert.deepEqual([await status(g), calls], ["await_revision", 1], first);
  }
});

test("G36: a timed-out Codex run is a timeout whatever its exit code, and a login neither repeats nor hides a review", async () => {
  const { makeCodexProvider } = require("../core/providers/codex.js");
  const timed = makeCodexProvider(/** @type {any} */ ({ deviceLogin: false, run: async () => ({ code: 0, stdout: APPROVE, stderr: "", timedOut: true }) }));
  assert.equal(/** @type {any} */ (await timed.ask({ prompt: "p" })).errorKind, "timeout");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-codex-"));
  fs.writeFileSync(path.join(home, "auth.json"), "{}");
  let runs = 0, logins = 0;
  const spent = makeCodexProvider(/** @type {any} */ ({ env: { CODEX_HOME: home }, deviceLogin: true, login: { start: async () => { logins++; return { ended: true, done: Promise.resolve(true) }; }, cancel() {} },
    run: async () => ({ code: runs++ ? 0 : 1, stdout: runs === 1 ? bug : APPROVE, stderr: runs === 1 ? "ERROR: Your access token could not be refreshed. Please log out and sign in again." : "", timedOut: false }) }));
  const s = server([{ .../** @type {any} */ (spent), structuredReplies: true, async health() { return { ok: true }; } }], { consensus: { quorumFloor: 1 } });
  await s.init();
  assert.match((await s.round()).opinions[0].message, /pays twice/);
  assert.deepEqual([runs, logins, (await s.rule("APPROVE")).status], [1, 0, "await_revision"]);
  fs.rmSync(home, { recursive: true, force: true });
});

test("G37: an unreadable file does not stand in for a fix, a deleted one does", async (t) => {
  for (const [broken, want] of /** @type {[boolean, string][]} */ ([[true, "revision-unchanged"], [false, "await_blind"]])) {
    const cwd = folder(t, ["a.js", "b.js"]);
    const s = server([voice("codex", (n) => n === 1 ? bug : APPROVE)]);
    await s.init({ cwd, files: [{ path: "a.js" }, { path: "b.js" }] });
    await s.round();
    await s.rule("REQUEST_CHANGES", [accept]);
    fs.rmSync(path.join(cwd, "a.js"));
    if (broken) fs.mkdirSync(path.join(cwd, "a.js"));
    const r = await s.call("submit_revision", { revisedPlan: "PLAN", files: [{ path: "b.js" }] });
    assert.equal(r.error ?? r.status, want);
  }
});

test("G38: what a failed or unusable answer said reaches the host, also when the dispatch ends the run", { skip: process.platform === "win32" }, async (t) => {
  const bin = path.join(folder(t), "claude");
  const said = "VERDICT: REJECT\n- [correctness] pays twice";
  for (const [envelope, code] of /** @type {[any, number][]} */ ([[{ subtype: "error_max_tokens", is_error: true, stop_reason: "max_tokens", result: said }, 1], [{ subtype: "success", is_error: false, stop_reason: "end_turn", result: said }, 1], [{ subtype: "success", is_error: false, result: said }, 0], [{ subtype: "success", is_error: false, result: APPROVE }, 0]])) {
    fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(JSON.stringify(envelope))}, () => process.exit(${code})));`, { mode: 0o755 });
    const s = server([{ ...makeClaudeProvider({ bin }), async health() { return { ok: true }; } }], { providers: { claude: { enabled: true } }, consensus: { quorumFloor: 1 } });
    await s.init();
    const [o] = (await s.round()).opinions;
    assert.ok(`${o.message}\n${o.answer}`.includes(envelope.result), JSON.stringify(o));
    assert.equal((await s.rule("APPROVE")).status, "await_revision");
  }
  const { askOne } = require("../core/orchestrate.js");
  const slow = /** @type {any} */ ({ name: "gemini", capabilities: {}, ask: (/** @type {any} */ req) => new Promise((resolve) => req.signal.addEventListener("abort", async () => { await null; await null; await null; resolve({ provider: "gemini", model: "m", isError: true, errorKind: "timeout", message: "partial: pays twice", ms: 1 }); })) });
  assert.match(/** @type {any} */ (await askOne(slow, { prompt: "p", deadlineAt: Date.now() + 40 }, {})).message, /deadline expired\npartial: pays twice/);
  const many = json("REQUEST_CHANGES", Array.from({ length: 17 }, (_, i) => /** @type {[string,string]} */ (["correctness", `item ${i} ` + "x".repeat(1850)])));
  const failing = voice("codex", null, { provider: { async ask() { return { provider: "codex", model: "m", isError: true, errorKind: "timeout", message: "Partial review: duplicate payout", ms: 1 }; } } });
  const s = server([voice("gemini", many), voice("grok", many), failing]);
  await s.init();
  const end = await s.round();
  assert.equal(end.stopReason, "ledger-too-large");
  assert.match(end.finalReport, /R1 codex: timeout: Partial review: duplicate payout/);
});

test("G39: the carried list loses no status, no words and no link", () => {
  const five = six.slice(0, 5);
  // Ids joined by a hyphen, and a tab that is what the finding is about.
  let s = next(answered(begin(), [blockers("pays twice", "drops\trefund")]), "R1-1", 2);
  s = answered(s, [blockers("R1-1-R1-2 both remain open", ...five)]);
  assert.deepEqual(ids(cut(s)).slice(0, 2), ["R1-1", "R1-2"]);
  assert.match(cut(s).carry, /drops\trefund/);
  // A kept condition that was named again, then settled again, stays a condition.
  const kept = "- R1-1 [ops] Back up before rollout -> kept as a condition of approval";
  const named = cut(answered(begin({ carry: kept }), [blockers("R1-1: again")])).carry;
  const settled = /** @type {any} */ (loop.finalize(loop.submitAdjudication(answered(begin({ carry: named }), [{ verdict: "APPROVE" }]), { verdict: "APPROVE", decisions: [] }))).carry;
  const long = Array.from({ length: 30 }, (_, i) => `item ${i} ` + "x".repeat(1100));
  assert.match(cut(answered(begin({ carry: settled }), [blockers(...long)])).carry, /^- R1-1 \[ops\] Back up before rollout/m);
  // A settled text that looks like an outcome, in the line of this version and in that of an older one, comes back whole.
  for (const text of ["a -> accepted x", "A -> B", '"q" -> accepted']) {
    const done = loop.submitAdjudication(answered(next(answered(begin(), [blockers(text)]), "R1-1", 2), [{ verdict: "APPROVE" }]), { verdict: "APPROVE", decisions: [] });
    const back = cut(answered(begin({ carry: /** @type {any} */ (loop.finalize(done)).carry }), [blockers("R1-1: again")]));
    assert.equal(back.openBlockers[0].description, text);
  }
  assert.equal(cut(answered(begin({ carry: "- R1-1 [ops] A -> B -> accepted; answered: c" }), [blockers("R1-1: again")])).openBlockers[0].description, "A -> B");
  // All settled lines go together.
  const chain = ["- R1-1 [ops] first " + "f".repeat(16000) + " -> accepted", "- R2-1 [ops] R1-1: again " + "g".repeat(16000) + " -> accepted"].join("\n");
  assert.doesNotMatch(loop.initConsensusLoop({ plan: "v1", quorumFloor: 1, frame: {}, carry: chain }).carry || "", /R1-1|R2-1/);
  // Lines of an older version, which did not quote a text with an arrow.
  for (const [text, outcome, isOpen] of /** @type {[string, string, boolean][]} */ ([["parser turns A -> B twice", "open when the run ended; arbiter: accepted", true], ["pending -> accepted twice pays twice", "open when the run ended; arbiter: accepted", true], ["a -> b", "accepted; answered: c", false], ['"pending" -> accepted twice pays twice', "open when the run ended; arbiter: accepted", true], ['"quoted" b', "open when the run ended; arbiter: accepted", true]])) {
    const out = cut(answered(begin({ carry: `- R1-1 [correctness] ${text} -> ${outcome}` }), [{ ...failed }]));
    assert.deepEqual(out.openBlockers.map((/** @type {any} */ b) => b.description), isOpen ? [text] : []);
  }
});

test("G40: a deferred host condition stays open, and two blind findings of one verdict stay two", async () => {
  const s = loop.addOpinions(loop.recordBlindVerdict(begin({ maxRounds: 1 }), "VERDICT: APPROVE\n- [ops] CONDITION: back up first"), /** @type {any} */ ([{ source: "codex", structured: true, isError: false, verdict: "APPROVE", criticalIssues: [] }]));
  const out = /** @type {any} */ (loop.finalize(loop.submitAdjudication(s, { verdict: "APPROVE", decisions: /** @type {any} */ ([{ id: "R1-1", action: "defer", reason: "after launch" }]) })));
  assert.deepEqual(ids(out), ["R1-1"]);
  assert.match(out.carry, /back up first -> open when the run ended/);
  const two = server([voice("codex", APPROVE)]);
  await two.init();
  assert.equal((await two.round("VERDICT: REQUEST_CHANGES\n- [correctness] _fee is missing from total_\n- [correctness] fee is missing from total")).hostFindings.length, 2);
});

test("G41: an expired run promises nothing, and advisory init takes no continue", async () => {
  const s = server([voice("codex", APPROVE)]);
  await s.init();
  const r = await s.call("record_blind", { sessionId: "00000000-0000-4000-8000-000000000009", blindVerdict: "x" });
  assert.equal(r.error, "session-expired");
  assert.doesNotMatch(r.note, /interrupted/);
  assert.equal((await s.call("init", { prompt: "p", continue: false })).error, "continue-invalid");
});

test("G42: an advisory Grok round with files makes one request, and an error in a completed event is a failure", async (t) => {
  const cwd = folder(t, ["small.js"]);
  const grok = require("../server/grok/index.js");
  const { makeGrokProvider } = require("../core/providers/grok.js");
  const good = { status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: APPROVE }] }] };
  const sse = (/** @type {any} */ e) => new Response(e ? "data: " + JSON.stringify(e) + "\n\n" : "", { headers: { "Content-Type": "text/event-stream" } });
  for (const first of [undefined, { type: "response.completed", error: { code: 500 }, response: good }]) {
    let calls = 0;
    const fetchImpl = async () => ++calls === 1 ? sse(first) : new Response(JSON.stringify(good), { headers: { "Content-Type": "application/json" } });
    const g = makeGrokProvider({ structuredReplies: true, bridge: { ...grok, runWithFiles: (/** @type {any} */ a) => grok.runWithFiles({ ...a, apiKey: "test", fetchImpl }) } });
    const r = /** @type {any} */ (await g.ask(/** @type {any} */ ({ prompt: "p", context: "consensus", noRetry: true, structuredReview: true, cwd, files: [{ path: "small.js", mode: "inline" }] })));
    assert.deepEqual([calls, r.isError || r.unusable === true || r.text === ""], [1, true], JSON.stringify(r));
    if (first) assert.match(r.message, /stream failed[^]*APPROVE/, "the text of the final response is there to read");
  }
});

test("G43: only a file that is gone counts as deleted", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const cwd = folder(t, ["b.js"]);
  fs.mkdirSync(path.join(cwd, "in"));
  fs.writeFileSync(path.join(cwd, "in", "a.js"), "v1");
  const s = server([voice("codex", (n) => n === 1 ? bug : APPROVE)]);
  await s.init({ cwd, files: [{ path: "in/a.js" }, { path: "b.js" }] });
  await s.round();
  await s.rule("REQUEST_CHANGES", [accept]);
  fs.chmodSync(path.join(cwd, "in"), 0);
  const r = await s.call("submit_revision", { revisedPlan: "PLAN", files: [{ path: "b.js" }] });
  fs.chmodSync(path.join(cwd, "in"), 0o755);
  assert.equal(r.error, "revision-unchanged");
  fs.rmSync(path.join(cwd, "in"), { recursive: true });
  fs.rmSync(path.join(cwd, "b.js"));
  assert.equal((await s.call("submit_revision", { revisedPlan: "PLAN", files: [] })).status, "await_blind", "deleting the files was the fix");
});

test("G44: excluding codex excludes every GPT model, whoever serves it", async () => {
  const of = (/** @type {string} */ name, /** @type {string} */ model) => voice(name, APPROVE, { provider: { resolveSettings: () => ({ model }) } });
  for (const [model, left] of [["openai/gpt-6.2-sol", false], ["us.openai.gpt-6", false], ["gpt-6.2", false], ["chatgpt-4o-latest", false], ["azure/gpt5", false], ["o4-mini", false], ["codex-mini-latest", false], ["x-ai/grok-4", true], ["llama-3-70b-gptq", true], ["gptq/llama-3-GPTQ", true], ["deepseek/deepseek-r1", true], ["gemini-4-neon", true], ["vendor/notgpt-like", true]]) {
    const r = await server([of("codex", "gpt-6.3-astra"), of("gemini", /** @type {string} */ (model))], { consensus: { quorumFloor: 1 } }).init({ exclude: ["codex"] });
    assert.equal(r.error ?? "started", left ? "started" : "no-reviewer-left", String(model));
  }
});

test("G45: text of a cut, broken or unusable answer reaches the host and the report, and never approves", { skip: process.platform === "win32" }, async (t) => {
  const event = (/** @type {any} */ e) => "data: " + JSON.stringify(e) + "\n\n";
  const stream = (/** @type {string} */ body, broken = false) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); if (!broken) c.close(); }, pull(c) { c.error(new TypeError("terminated")); } }, { highWaterMark: 0 }), { headers: { "Content-Type": "text/event-stream" } });
  const compatible = (/** @type {() => Response} */ reply) => ({ ...makeOpenAICompatibleProvider(/** @type {any} */ ({ name: "grok", stream: true, structuredReplies: true, apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
    bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, apiKey: "test", fetchImpl: async () => reply() }) } })), async health() { return { ok: true }; } });
  const grok = require("../server/grok/index.js");
  const { makeGrokProvider } = require("../core/providers/grok.js");
  const xai = (/** @type {() => Response} */ reply) => ({ ...makeGrokProvider({ structuredReplies: true, bridge: { ...grok, runGrok: (/** @type {any} */ a) => grok.runGrok({ ...a, apiKey: "test", fetchImpl: async () => reply() }) } }), async health() { return { ok: true }; } });
  const part = (/** @type {string} */ content, finish_reason = /** @type {string|null} */ (null)) => event({ choices: [{ index: 0, delta: { content }, finish_reason }] });
  const text = (/** @type {string} */ delta) => event({ type: "response.output_text.delta", delta });
  const bin = path.join(folder(t), "codex");
  fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume().on("end", () => { process.stdout.write(${JSON.stringify(bug)}); setTimeout(() => {}, 60000); });`, { mode: 0o755 });
  const { makeCodexProvider } = require("../core/providers/codex.js");
  const stalled = { ...makeCodexProvider(/** @type {any} */ ({ deviceLogin: false, env: { ...process.env, CODEX_BIN: bin }, timeoutMs: 1500 })), structuredReplies: true, async health() { return { ok: true }; } };
  const cases = /** @type {[string, any][]} */ ([
    ["stream cut", compatible(() => stream(part(bug)))], ["length", compatible(() => stream(part(bug, "length")))], ["filtered", compatible(() => stream(part(bug, "content_filter")))],
    ["stream broken", compatible(() => stream(part(bug), true))], ["malformed event", compatible(() => stream(part(bug) + "data: {\n\n"))],
    ["xai incomplete", xai(() => stream(text(bug) + event({ type: "response.incomplete", response: { status: "incomplete", output: [] } })))], ["xai failed", xai(() => stream(text(bug) + event({ type: "response.failed", response: { error: "x" } })))], ["xai broken", xai(() => stream(text(bug), true))],
    ["codex stalled", stalled], ["invalid", voice("codex", "VERDICT: REQUEST_CHANGES\n- [ops] pays twice")],
  ]);
  for (const [name, provider] of cases) {
    const s = server([provider], { consensus: { quorumFloor: 1 } });
    await s.init();
    const [o] = (await s.round()).opinions;
    assert.match(`${o.message} ${o.answer}`, /pays twice/, name);
    assert.equal((await s.rule("APPROVE")).status, "await_revision", name);
    assert.match((await s.call("submit_revision", { end: true })).finalReport, /pays twice/, name);
  }
});

test("G46: two final Grok answers cancel each other, and both can be read", async () => {
  const grok = require("../server/grok/index.js");
  const { makeGrokProvider } = require("../core/providers/grok.js");
  const final = (/** @type {string} */ text, extra = {}) => "data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] }], ...extra } }) + "\n\n";
  for (const [body, status] of [[final(APPROVE), "converged"], [final(bug, { error: { code: 500 } }) + final(APPROVE), "await_revision"], [final(bug) + final(APPROVE), "await_revision"]]) {
    const g = { ...makeGrokProvider({ structuredReplies: true, bridge: { ...grok, runGrok: (/** @type {any} */ a) => grok.runGrok({ ...a, apiKey: "test", fetchImpl: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }) }) } }), async health() { return { ok: true }; } };
    const s = server([g], { consensus: { quorumFloor: 1 } });
    await s.init();
    const [o] = (await s.round()).opinions;
    if (status !== "converged") assert.match(o.answer, /pays twice/);
    assert.equal((await s.rule("APPROVE")).status, status);
  }
});

test("G47: the report keeps the whole text of an unusable answer of an earlier round", async () => {
  const long = JSON.stringify({ verdict: "REQUEST_CHANGES", notes: [], needs: [], blockers: ["x".repeat(2001), "y".repeat(1900), "duplicate payout"].map((text) => ({ category: "correctness", text, condition: false })) });
  const s = server([voice("codex", (n) => n === 1 ? long : APPROVE)]);
  await s.init();
  await s.round();
  await s.rule("APPROVE");
  await s.call("submit_revision", { revisedPlan: "PLAN" });
  await s.round();
  const end = await s.rule("APPROVE");
  assert.equal(end.converged, true);
  assert.match(end.finalReport, /R1 codex: invalidReply: [^]*duplicate payout/);
});

test("G48: what a stalled Claude, a failing agy and an early Codex exit wrote reaches the host", { skip: process.platform === "win32" }, async (t) => {
  const dir = folder(t);
  const script = (/** @type {string} */ name, /** @type {string} */ body) => { const bin = path.join(dir, name); fs.writeFileSync(bin, `#!${process.execPath}\n${body}`, { mode: 0o755 }); return bin; };
  const { askOne } = require("../core/orchestrate.js");
  const envelope = JSON.stringify({ subtype: "error_max_tokens", is_error: true, stop_reason: "max_tokens", result: "pays twice" });
  const claude = makeClaudeProvider({ bin: script("claude", `process.stdin.resume().on("end", () => { process.stdout.write(${JSON.stringify(envelope)}); setTimeout(() => {}, 60000); });`) });
  const r = /** @type {any} */ (await askOne(claude, { prompt: "p", context: "consensus", deadlineAt: Date.now() + 2500 }, {}));
  assert.deepEqual([r.errorKind, /pays twice/.test(r.message)], ["timeout", true], r.message);
  const { makeCodexProvider } = require("../core/providers/codex.js");
  const early = script("codex", `process.stdin.destroy(); process.stdout.write(${JSON.stringify(bug)}, () => process.exit(0));`);
  const c = /** @type {any} */ (await makeCodexProvider(/** @type {any} */ ({ deviceLogin: false, env: { ...process.env, CODEX_BIN: early } })).ask({ prompt: "p".repeat(4_000_000) }));
  assert.deepEqual([c.isError, /pays twice[^]*exited before it read the whole prompt/.test(c.message)], [true, true], c.message);
  const agy = script("agy", `process.stdout.write("VERDICT: REQUEST_CHANGES\\n- [correctness] duplicate payout", () => { process.stderr.write("connection lost", () => process.exit(1)); });`);
  const probe = `const b=require(${JSON.stringify(path.join(__dirname, "../server/gemini/index.js"))});const {makeAntigravityProvider:m}=require(${JSON.stringify(path.join(__dirname, "../core/providers/antigravity.js"))});m({bridge:b}).ask({prompt:"p",cwd:${JSON.stringify(dir)},context:"consensus"}).then(r=>process.stdout.write(JSON.stringify([r.isError,r.message]),()=>process.exit(0)))`;
  const out = require("node:child_process").spawnSync(process.execPath, ["-e", probe], { env: { ...process.env, AGY_BIN: agy, DELIBERATION_DISABLE_OS_SANDBOX: "1" }, encoding: "utf8" });
  assert.match(out.stdout, /^\[true,"[^]*duplicate payout[^]*connection lost/, out.stderr);
});

test("G49: a delegate whose model cannot be told is no reviewer after codex is excluded", async () => {
  for (const [model, left] of /** @type {[any, boolean][]} */ ([[{ model: "google/gemini-4" }, true], [{ preset: "fast" }, false], [{ model: "openrouter/auto" }, false], [{ model: "openrouter/auto:online" }, false], [{ model: "arn:aws:bedrock:us-east-1:1:application-inference-profile/abc" }, false]])) {
    const record = { alias: "fast", consensus: true, ...model };
    const base = { ...voice("openrouter", APPROVE), resolveSettings: () => ({ model: "" }) };
    const srv = server([voice("codex", APPROVE), base], { openrouter: { models: [record] }, consensus: { quorumFloor: 1 } });
    const r = await srv.init({ exclude: ["codex"] });
    assert.equal(r.error ?? "started", left ? "started" : "no-reviewer-left", JSON.stringify(model));
  }
});

test("G50: a carried finding stays open while a reviewer of the run has not answered", () => {
  const carry = "- R1-1 [security] token leaks in the log -> open when the run ended; arbiter: accepted";
  let s = next(answered(begin({ carry, quorumFloor: 2 }), [{ verdict: "APPROVE" }, { ...gemini, ...failed }]), "", 2);
  s = answered(s, [{ verdict: "APPROVE" }, { ...gemini, ...failed }]);
  assert.deepEqual(ids(cut(s)), ["R1-1"]);
  assert.match(cut(s).carry, /token leaks in the log -> open when the run ended/);
  s = next(s, "", 3);
  assert.deepEqual(ids(cut(answered(s, [{ verdict: "APPROVE" }, { ...gemini, verdict: "APPROVE" }]))), []);
});

test("G51: cut free text can object and cannot approve, also in the consensus tool", async () => {
  const { peerOpinion } = require("../core/orchestrate.js");
  const grok = require("../server/grok/index.js");
  const { makeGrokProvider } = require("../core/providers/grok.js");
  const sse = (/** @type {any[]} */ events) => new Response(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""), { headers: { "Content-Type": "text/event-stream" } });
  for (const [text, verdict] of [["VERDICT: REQUEST_CHANGES\n- [security] token leaks into the log", "REQUEST_CHANGES"], ["VERDICT: APPROVE\n- [security] token leaks into the log", "REQUEST_CHANGES"], ["VERDICT: APPROVE", null]]) {
    const g = makeGrokProvider({ structuredReplies: false, bridge: { ...grok, runGrok: (/** @type {any} */ a) => grok.runGrok({ ...a, apiKey: "test", fetchImpl: async () => sse([{ type: "response.output_text.delta", delta: text }, { type: "response.incomplete", response: { status: "incomplete", output: [{ type: "message", role: "assistant", status: "incomplete", content: [{ type: "output_text", text }] }] } }]) }) } });
    const p = makeOpenAICompatibleProvider(/** @type {any} */ ({ name: "openrouter", structuredReplies: false, apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
      bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, apiKey: "test", fetchImpl: async () => new Response(JSON.stringify({ choices: [{ finish_reason: "content_filter", message: { content: text } }] }), { headers: { "Content-Type": "application/json" } }) }) } }));
    for (const provider of [g, p]) {
      const o = /** @type {any} */ (peerOpinion(/** @type {any} */ (await provider.ask({ prompt: "p", context: "consensus" })), /** @type {any} */ (provider), undefined));
      assert.deepEqual([o.isError, o.verdict, o.criticalIssues.length], [false, verdict, verdict ? 1 : 0], provider.name);
      assert.match(o.message, /cut, filtered or refused/);
    }
  }
  for (const reason of ["stop", "eos", "end_turn"]) {
    const p = makeOpenAICompatibleProvider(/** @type {any} */ ({ name: "grok", structuredReplies: true, apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
      bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, apiKey: "test", fetchImpl: async () => new Response(JSON.stringify({ choices: [{ finish_reason: reason, message: { content: APPROVE } }] }), { headers: { "Content-Type": "application/json" } }) }) } }));
    const s = server([{ ...p, async health() { return { ok: true }; } }], { consensus: { quorumFloor: 1 } });
    await s.init();
    await s.round();
    assert.equal((await s.rule("APPROVE")).status, "converged", reason);
  }
});

test("G52: Claude without structured output is a failed call, and the progress line names only the text reviewers", { skip: process.platform === "win32" }, async (t) => {
  const bin = path.join(folder(t), "claude");
  fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(JSON.stringify({ subtype: "success", is_error: false, result: "I could not finish" }))}));`, { mode: 0o755 });
  const r = /** @type {any} */ (await makeClaudeProvider({ bin }).ask({ prompt: "p", context: "consensus", reviewMode: "signoff" }));
  assert.deepEqual([r.errorKind, r.message], ["parse", "Claude returned no structured_output.\nI could not finish"]);
  const s = server([voice("codex", APPROVE), voice("grok", "VERDICT: APPROVE", { provider: { structuredReplies: false } })]);
  await s.init();
  await s.round();
  const end = await s.rule("APPROVE");
  assert.equal(end.stopReason, "text-only-review");
  assert.match(end.progressLines[0], /Stopped: Grok answered in free text/);
});

test("G53: a cut free-text answer is asked again and named in the report, and a failed text reviewer did not answer", async () => {
  const cutText = voice("grok", "VERDICT: REQUEST_CHANGES\n- [ops] no alert", { provider: { structuredReplies: false } });
  const ask = cutText.ask;
  cutText.ask = async (req) => ({ .../** @type {any} */ (await ask(req)), unusable: true });
  const s = server([voice("codex", APPROVE), cutText]);
  await s.init();
  assert.match((await s.round()).opinions[1].message, /cut, filtered or refused/);
  assert.equal((await s.rule("APPROVE", [{ id: "R1-1", action: "dismiss", reason: "false" }])).status, "await_revision");
  assert.match((await s.call("submit_revision", { end: true })).finalReport, /R1 grok: cut: VERDICT: REQUEST_CHANGES/);
  for (const others of [[], [voice("codex", APPROVE)]]) {
    const down = server([...others, voice("grok", null, { provider: { structuredReplies: false } })], { consensus: { quorumFloor: 1 } });
    await down.init();
    assert.match((await down.round()).progressLines[0], /Grok did not answer this round/);
  }
});

test("G54: a cut Claude answer that reads as an approval is none, and a stream error in sign-off is no review", { skip: process.platform === "win32" }, async (t) => {
  const bin = path.join(folder(t), "claude");
  for (const [stop, status] of [["end_turn", "converged"], ["max_tokens", "await_revision"]]) {
    fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(JSON.stringify({ subtype: "success", is_error: false, stop_reason: stop, structured_output: JSON.parse(APPROVE) }))}));`, { mode: 0o755 });
    const s = server([{ ...makeClaudeProvider({ bin }), async health() { return { ok: true }; } }], { providers: { claude: { enabled: true } }, consensus: { quorumFloor: 1 } });
    await s.init();
    await s.round();
    assert.equal((await s.rule("APPROVE")).status, status, stop);
  }
  const ask = (/** @type {any} */ extra) => bridge.callOpenRouter({ model: "m", messages: [], apiKey: "test", stream: true, response_format: { type: "json_schema", json_schema: { name: "review_v2" } },
    fetchImpl: async () => new Response("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "{}" }, finish_reason: "stop", ...extra }] }) + "\n\ndata: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } }) });
  assert.deepEqual([(await ask({})).text, (await ask({ error: { code: 500 } })).text], ["{}", ""]);
});
