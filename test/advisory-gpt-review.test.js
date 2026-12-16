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
  const d = await again.round("VERDICT: REQUEST_CHANGES\n- [correctness] off by  one\n- [ops] no log");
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
  assert.match(cut.carry, /the duplicate payout defect\] -> open when the run ended/);
  assert.equal(cut.openBlockers[0].description, "R1-1: still open [R1-1: the duplicate payout defect]");
  s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id: "R2-1", action: "accept", reason: "r" }]) }), "v3", "x");
  assert.match(loop.prepareRound(s).structuredPrompt, /the duplicate payout defect/);
  const follow = answered(begin({ carry: cut.carry }), [blockers("R2-1: still open")]);
  assert.match(/** @type {any} */ (loop.finalize({ ...follow, status: "unresolved" })).carry, /the duplicate payout defect\]\] -> open when the run ended/);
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
  assert.match(cut.carry, /pays twice\]\] -> open when the run ended/);
  const follow = answered(begin({ carry: cut.carry }), [blockers("R3-1: still open")]);
  const out = /** @type {any} */ (loop.finalize({ ...follow, status: "unresolved" }));
  assert.match(out.carry, /pays twice\]+ -> open when the run ended/);
  assert.doesNotMatch(out.carry, /item 3 x+ -> open/);
});

test("G17: free-text answers are in the reply when the dispatch itself ends the run", async () => {
  const many = json("REQUEST_CHANGES", Array.from({ length: 20 }, (_, i) => /** @type {[string,string]} */ (["correctness", `item ${i} ` + "x".repeat(1900)])));
  const s = server([voice("codex", many), voice("gemini", many), voice("grok", "VERDICT: REJECT\nPayouts repeated twice in retry.", { provider: { structuredReplies: false } })]);
  await s.init();
  const end = await s.round();
  assert.equal(end.stopReason, "ledger-too-large");
  assert.match(end.finalReport, /\*\*Free-text answers\*\* \(not counted as approval\):\ngrok:\nVERDICT: REJECT\nPayouts repeated twice in retry\./);
});

test("G18: joined carries keep the references of each, and one finding in both appears once", () => {
  const open = " -> open when the run ended; arbiter: accepted";
  const own = "- R1-1 [correctness] overcharges" + open;
  const merged = loop.mergeCarry(own, `- R1-1 [ops] no timeout${open}\n- R2-1 [ops] R1-1: still open${open}`);
  assert.deepEqual(merged.split("\n"), [own, `- R3-1 [ops] no timeout${open}`, `- R2-1 [ops] R3-1: still open${open}`]);
  const later = "- R1-1 [correctness] overcharges -> not raised again in a later run; arbiter: accepted\n- R2-1 [ops] new" + open;
  assert.equal(loop.mergeCarry(own, later), later);
  assert.equal(loop.coversCarry(merged, `- R1-1 [ops] no timeout${open}\n- R2-1 [ops] R1-1: still open${open}`), true);
  assert.equal(loop.coversCarry(own, later), false);
});

test("G19: a run that continues one without any reviewer answer still asks for every blocker", async (t) => {
  const dir = folder(t);
  const interrupted = require("../core/interrupted.js");
  for (const heard of [false, true]) {
    interrupted.save(path.join(dir, "interrupted"), { session: "00000000-0000-4000-8000-000000000001", key: interrupted.keyOf(dir, "Merge?"), round: 1, open: 1, carry: "- R1-1 [ops] no timeout -> open when the run ended; arbiter: no decision recorded", answered: heard, pid: 2 ** 30 }, { maxRecords: 10, maxAgeDays: 30 });
    /** @type {string[]} */ const seen = [];
    const s = server([voice("codex", APPROVE, { seen })], { sessions: { persist: true } }, dir);
    const { interrupted: lost } = await s.init({ cwd: dir });
    await s.init({ cwd: dir, carry: lost.carry });
    await s.round();
    assert.equal(/List every blocker you can find in this round/.test(seen[0]), !heard);
    assert.match(seen[0], /no timeout/);
  }
});

test("G20: an agreement leaves no carried blocker open, also one that a kept condition names", () => {
  const s = answered(begin({ maxRounds: 1, carry: "- R1-1 [ops] payouts run twice -> open when the run ended; arbiter: accepted" }), [{ verdict: "APPROVE", criticalIssues: [{ category: "ops", description: "CONDITION: R1-1: disable payouts before step 2" }] }]);
  const out = /** @type {any} */ (loop.finalize(loop.submitAdjudication(s, { verdict: "APPROVE", decisions: /** @type {any} */ ([{ id: "R2-1", action: "condition", reason: "agreed" }]) })));
  assert.match(out.carry, /^- R1-1 \[ops\] payouts run twice -> named again in R2-1/);
  assert.equal(out.conditions[0].description, "R1-1: disable payouts before step 2 [R1-1: payouts run twice]");
  assert.doesNotMatch(out.carry + out.finalReport, /open when the run ended/);
});

test("G21: an open condition whose text holds an arrow stays open in the carry text", () => {
  const s = answered(begin({ maxRounds: 1 }), [{ verdict: "APPROVE", criticalIssues: [{ category: "ops", description: "CONDITION: write -> accepted to the log first" }] }]);
  const { carry } = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
  const next = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry }), [{ isError: true, errorKind: "timeout", verdict: null }]), status: "unresolved" }));
  assert.equal(next.openBlockers.length, 1, carry);
  assert.match(next.openBlockers[0].description, /write -> accepted to the log first$/);
});

/** A streaming voice whose HTTP body is `body`; `broken` ends it with a network failure. @param {string} body @param {boolean} [broken] @param {boolean} [structured] */
const streaming = (body, broken = false, structured = true) => {
  const p = makeOpenAICompatibleProvider(/** @type {any} */ ({ name: "gemini", stream: true, structuredReplies: structured, apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
    bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, apiKey: "test", fetchImpl: async () => new Response(new ReadableStream({
      start(c) { if (body) c.enqueue(new TextEncoder().encode(body)); if (!broken) c.close(); },
      pull(c) { c.error(new TypeError("terminated")); },
    }, { highWaterMark: 0 }), { headers: { "Content-Type": "text/event-stream" } }) }) } }));
  return { ...p, async health() { return { ok: true }; } };
};
const delta = (/** @type {string} */ content) => "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + "\n\n";
/** @param {any} third */
const besideTwoApprovals = async (third) => {
  const s = server([voice("codex", APPROVE), voice(third.name === "grok" ? "gemini" : "grok", APPROVE), third], { consensus: { quorumFloor: 2 } });
  await s.init();
  await s.round();
  return (await s.rule("APPROVE")).status;
};

test("G22: an answer that had started and then broke off objects; a call that brought nothing does not", async () => {
  assert.equal(await besideTwoApprovals(streaming(delta(bug) + "data: {\"choices\":[null]}\n\n")), "await_revision", "malformed event");
  assert.equal(await besideTwoApprovals(streaming(delta(bug), true)), "await_revision", "connection lost");
  assert.equal(await besideTwoApprovals(streaming("data: {\"choices\":[null]}\n\n")), "await_revision", "only a malformed event");
  assert.equal(await besideTwoApprovals(voice("gemini", null, { provider: { async ask() { return { provider: "gemini", model: "m", isError: true, errorKind: "parse", message: "bad body", ms: 1 }; } } })), "await_revision", "unreadable body");
  assert.equal(await besideTwoApprovals(streaming("", true)), "converged", "nothing arrived");
});

test("G23: a Grok stream that only refuses, or fails after a part of the answer, objects", async () => {
  const grok = require("../server/grok/index.js");
  const { makeGrokProvider } = require("../core/providers/grok.js");
  const event = (/** @type {any} */ e) => "data: " + JSON.stringify(e) + "\n\n";
  const of = (/** @type {BodyInit} */ body) => ({ ...makeGrokProvider({ structuredReplies: false, bridge: { ...grok, runGrok: (/** @type {any} */ a) => grok.runGrok({ ...a, apiKey: "test", fetchImpl: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }) }) } }), async health() { return { ok: true }; } });
  assert.equal(await besideTwoApprovals(of(event({ type: "response.refusal.delta", delta: "I cannot comply" }))), "await_revision", "refusal");
  assert.equal(await besideTwoApprovals(of(event({ type: "response.output_text.delta", delta: "VERDICT: REJECT" }) + event({ type: "response.failed", response: { error: "x" } }))), "await_revision", "failed after text");
  assert.equal(await besideTwoApprovals(of(event({ type: "response.failed", response: { error: "x" } }))), "converged", "failed with nothing");
  let sent = false;
  const broken = new ReadableStream({ pull(c) { if (sent) return c.error(new TypeError("terminated")); sent = true; c.enqueue(new TextEncoder().encode(event({ type: "response.output_text.delta", delta: "VERDICT: REJECT" }))); } }, { highWaterMark: 0 });
  assert.equal(await besideTwoApprovals(of(broken)), "await_revision", "connection lost");
});

test("G24: a ruling without an id fits only a finding with the same letter case", async () => {
  const s = server([voice("codex", APPROVE)]);
  await s.init();
  await s.round("VERDICT: REQUEST_CHANGES\n- [correctness] fails to copy src/Key.js");
  await s.rule("REQUEST_CHANGES", [{ id: "R1-1", action: "accept", reason: "real" }]);
  const r = await s.rule("APPROVE", [{ source: "host", category: "correctness", description: "fails to copy src/key.js", action: "dismiss", reason: "the installer covers it" }]);
  assert.notEqual(r.status, "converged");
});

test("G25: a blocker that names another one holds its words, whoever raised it and however the other one ends", () => {
  const two = { source: "gemini" };
  const six = Array.from({ length: 6 }, (_, i) => `item ${i} ` + "x".repeat(1100));
  const next = (/** @type {any} */ s, /** @type {string} */ id, /** @type {number} */ n) => loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id, action: "accept", reason: "r" }]) }), "v" + n, "x");
  let s = next(answered(begin(), [blockers("pays twice"), { ...two, verdict: "APPROVE" }]), "R1-1", 2);
  s = next(answered(s, [{ verdict: "APPROVE" }, { ...two, ...blockers("R1-1: still open") }]), "R2-1", 3);
  s = answered(s, [blockers(...six), { ...two, isError: true, errorKind: "timeout", verdict: null }]);
  const end = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
  assert.equal(end.openBlockers.filter((/** @type {any} */ b) => /pays twice/.test(b.description)).length, 1);
  assert.match(end.carry, /R2-1 \[correctness\] R1-1: still open .*pays twice.* -> open when the run ended/);
  let f = begin({ carry: "- R1-1 [correctness] pays twice -> open when the run ended; arbiter: accepted", quorumFloor: 2 });
  f = next(answered(f, [{ verdict: "APPROVE", criticalIssues: [] }, { ...two, isError: true, errorKind: "timeout", verdict: null }]), "", 2);
  f = answered(f, [{ verdict: "APPROVE" }, { ...two, ...blockers("R1-1: still open", ...six) }]);
  const later = /** @type {any} */ (loop.finalize({ ...f, status: "unresolved" }));
  assert.match(later.carry, /R1-1: still open .*pays twice.* -> open when the run ended/);
  assert.ok(later.openBlockers.some((/** @type {any} */ b) => /pays twice/.test(b.description)));
});

test("G26: joined carries tell findings apart by what their references say", () => {
  const chain = (/** @type {string[]} */ ...rounds) => {
    let s = begin();
    rounds.forEach((text, i) => {
      if (i) s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id: `R${i}-1`, action: "accept", reason: "r" }]) }), "v" + (i + 1), "x");
      s = answered(s, [blockers(...text.split("|"))]);
    });
    return /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" })).carry;
  };
  const merged = loop.mergeCarry(chain("pays twice", "R1-1: still open", "R2-1: still open"), chain("drops refund", "R1-1: still open"));
  const out = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry: merged }), [blockers("R3-1: still open")]), status: "unresolved" }));
  assert.match(out.openBlockers[0].description, /pays twice/);
  assert.doesNotMatch(out.openBlockers[0].description, /drops refund/);
  assert.equal(loop.coversCarry(chain("A|B", "Reverting R1-1 breaks R1-2"), chain("A|B", "Reverting R1-2 breaks R1-1")), false);
  assert.equal(loop.coversCarry(chain("A|B|Reverting R1-1 breaks R1-2"), chain("A|B|Reverting R1-2 breaks R1-1")), false);
});

test("G27: Claude and Codex runs that fail after their answer object, runs that fail without one do not", { skip: process.platform === "win32" }, async (t) => {
  const { makeCodexProvider } = require("../core/providers/codex.js");
  const dir = folder(t);
  const cli = (/** @type {string} */ name, /** @type {string} */ out) => {
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(out)}, () => process.exit(1)));`, { mode: 0o755 });
    return bin;
  };
  const review = { verdict: "REQUEST_CHANGES" };
  for (const [out, want] of /** @type {[string, boolean][]} */ ([
    [JSON.stringify({ subtype: "success", is_error: false, structured_output: review }), true], ["{\"subtype\":\"succ", true],
    [JSON.stringify({ subtype: "error_during_execution", is_error: true }), false], ["Invalid API key", false], ["", false]])) {
    const r = /** @type {any} */ (await makeClaudeProvider({ bin: cli("claude", out) }).ask({ prompt: "p", context: "consensus" }));
    assert.deepEqual([r.isError, r.partial === true], [true, want], out);
  }
  for (const [stdout, stderr, want] of /** @type {[string, string, boolean][]} */ ([[bug, "stream closed", true], ["", "stream closed", false], ["please log in", "auth error", false]])) {
    const codex = makeCodexProvider(/** @type {any} */ ({ deviceLogin: false, run: async () => ({ code: 1, stdout, stderr, timedOut: false }) }));
    const r = /** @type {any} */ (await codex.ask({ prompt: "p", context: "consensus" }));
    assert.deepEqual([r.isError, r.partial === true], [true, want], stderr);
  }
});

test("G28: a retry that fails too keeps the mark of the first answer", async () => {
  const { askOne } = require("../core/orchestrate.js");
  let n = 0;
  const flaky = /** @type {any} */ ({ name: "gemini", capabilities: {}, async ask() { return { provider: "gemini", model: "m", isError: true, errorKind: "network", retryable: true, ms: 1, ...(++n === 1 ? { partial: true } : {}) }; } });
  const r = /** @type {any} */ (await askOne(flaky, { prompt: "p" }, {}));
  assert.deepEqual([n, r.partial], [2, true]);
});

test("G29: an agy run that fails after its verdict objects, one that fails after a preamble does not", { skip: process.platform === "win32" }, (t) => {
  const bin = path.join(folder(t), "agy");
  for (const [out, want, then] of /** @type {[string, boolean, string][]} */ ([["VERDICT: REJECT\n- [correctness] pays twice", true, "process.exit(1)"], ["I will read the files first.", false, "process.exit(1)"], ["VERDICT: REJECT", true, "setTimeout(() => {}, 60000)"]])) {
    fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(out)}, () => ${then});`, { mode: 0o755 });
    const script = `const b=require(${JSON.stringify(path.join(__dirname, "../server/gemini/index.js"))});const {makeAntigravityProvider:m}=require(${JSON.stringify(path.join(__dirname, "../core/providers/antigravity.js"))});m({bridge:b}).ask({prompt:"p",cwd:${JSON.stringify(path.dirname(bin))},context:"consensus",timeoutMs:1500,deadlineAt:Date.now()+9000}).then(r=>process.stdout.write(JSON.stringify([r.isError,r.partial===true]),()=>process.exit(0)))`;
    const r = require("node:child_process").spawnSync(process.execPath, ["-e", script], { env: { ...process.env, AGY_BIN: bin, DELIBERATION_DISABLE_OS_SANDBOX: "1" }, encoding: "utf8" });
    assert.equal(r.stdout, JSON.stringify([true, want]), r.stderr);
  }
});

test("G30: the host's own findings hold the words that they name, and the host reads a reviewer's blocker with them", () => {
  let s = answered(begin(), [blockers("pays twice")]);
  s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([accept]) }), "v2", "x");
  s = loop.addOpinions(loop.recordBlindVerdict(s, "VERDICT: REQUEST_CHANGES\n- [correctness] R1-1 is not fixed"), /** @type {any} */ ([{ source: "codex", structured: true, isError: false, ...blockers("R1-1: still open") }]));
  assert.equal(s.results[0].criticalIssues[0].description, "R1-1: still open [R1-1: pays twice]");
  assert.equal(s.ledger?.[2].description, "R1-1 is not fixed [R1-1: pays twice]");
  s = loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id: "R2-1", action: "accept", reason: "r" }, { id: "R2-2", action: "accept", reason: "r" }, { source: "claude", category: "ops", description: "R1-1 needs a refund job", action: "accept" }]) });
  assert.equal(s.ledger?.[3].description, "R1-1 needs a refund job [R1-1: pays twice]");
});

test("G31: a deadline that cuts an answer which had started keeps the mark", async () => {
  const { askOne } = require("../core/orchestrate.js");
  const slow = (/** @type {boolean} */ partial) => /** @type {any} */ ({ name: "gemini", capabilities: {}, ask: (/** @type {any} */ req) => new Promise((resolve) => {
    req.signal.addEventListener("abort", async () => {
      for (let i = 0; i < 5; i++) await null;
      resolve({ provider: "gemini", model: "m", isError: true, errorKind: "timeout", retryable: false, ms: 1, ...(partial ? { partial } : {}) });
    });
  }) });
  for (const partial of [true, false]) {
    const r = /** @type {any} */ (await askOne(slow(partial), { prompt: "p", deadlineAt: Date.now() + 50 }, {}));
    assert.deepEqual([r.errorKind, r.partial === true], ["timeout", partial]);
  }
});
