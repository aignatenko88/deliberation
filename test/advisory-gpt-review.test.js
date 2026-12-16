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
  assert.match(cut.carry, /the duplicate payout defect"\] -> open when the run ended/);
  assert.equal(cut.openBlockers[0].description, "R1-1: still open [R1-1: \"the duplicate payout defect\"]");
  s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id: "R2-1", action: "accept", reason: "r" }]) }), "v3", "x");
  assert.match(loop.prepareRound(s).structuredPrompt, /the duplicate payout defect/);
  const follow = answered(begin({ carry: cut.carry }), [blockers("R2-1: still open")]);
  assert.match(/** @type {any} */ (loop.finalize({ ...follow, status: "unresolved" })).carry, /the duplicate payout defect"\] -> open when the run ended/);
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
  assert.match(cut.carry, /pays twice"\] -> open when the run ended/);
  const follow = answered(begin({ carry: cut.carry }), [blockers("R3-1: still open")]);
  const out = /** @type {any} */ (loop.finalize({ ...follow, status: "unresolved" }));
  assert.match(out.carry, /pays twice"\] -> open when the run ended/);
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
  assert.equal(out.conditions[0].description, "R1-1: disable payouts before step 2 [R1-1: \"payouts run twice\"]");
  assert.doesNotMatch(out.carry + out.finalReport, /open when the run ended/);
});

test("G21: an open condition whose text holds an arrow stays open in the carry text", () => {
  const s = answered(begin({ maxRounds: 1 }), [{ verdict: "APPROVE", criticalIssues: [{ category: "ops", description: "CONDITION: write -> accepted to the log first" }] }]);
  const { carry } = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
  const next = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry }), [{ isError: true, errorKind: "timeout", verdict: null }]), status: "unresolved" }));
  assert.equal(next.openBlockers.length, 1, carry);
  assert.match(next.openBlockers[0].description, /write -> accepted to the log first$/);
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
  const [one, two] = ["R1-1 breaks R1-2", "R1-2 breaks R1-1"].map((t) => chain("A|B|R1-1 and R1-2 interact. Reverting " + t));
  assert.equal(loop.coversCarry(one, two), false);
  const joined = loop.mergeCarry(one, two);
  assert.equal(loop.coversCarry(joined, two), true);
  assert.equal(joined.split("\n").length, 6);
});

test("G30: the host's own findings hold the words that they name, and the host reads a reviewer's blocker with them", () => {
  let s = answered(begin(), [blockers("pays twice")]);
  s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([accept]) }), "v2", "x");
  s = loop.addOpinions(loop.recordBlindVerdict(s, "VERDICT: REQUEST_CHANGES\n- [correctness] R1-1 is not fixed"), /** @type {any} */ ([{ source: "codex", structured: true, isError: false, ...blockers("R1-1: still open") }]));
  assert.equal(s.results[0].criticalIssues[0].description, "R1-1: still open [R1-1: \"pays twice\"]");
  assert.equal(s.ledger?.[2].description, "R1-1 is not fixed [R1-1: \"pays twice\"]");
  s = loop.submitAdjudication(s, { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([{ id: "R2-1", action: "accept", reason: "r" }, { id: "R2-2", action: "accept", reason: "r" }, { source: "claude", category: "ops", description: "R1-1 needs a refund job", action: "accept" }]) });
  assert.equal(s.ledger?.[3].description, "R1-1 needs a refund job [R1-1: \"pays twice\"]");
});

test("G22: a failed call of any kind prevents agreement until that reviewer approves, and two in a row end the run", async () => {
  for (const errorKind of ["timeout", "network", "empty", "upstream", "auth", "unknown", "parse"]) {
    const failing = (/** @type {number} */ times) => {
      let n = 0;
      return voice("gemini", "", { provider: { async ask() { return ++n <= times ? { provider: "gemini", model: "m", isError: true, errorKind, retryable: false, message: bug, ms: 1 } : { provider: "gemini", model: "m", isError: false, text: APPROVE, ms: 1 }; } } });
    };
    const retried = ["network", "empty", "upstream"].includes(errorKind) ? 2 : 1;
    for (const [times, end] of /** @type {[number, string][]} */ ([[retried, "converged"], [99, "objector-dropped"]])) {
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

test("G27: an id that a reader sees in an open finding can be looked up in the next run", () => {
  const six = Array.from({ length: 6 }, (_, i) => `item ${i} ` + "x".repeat(1100));
  const refund = "drops refund " + "r".repeat(700) + " in step 4";
  let s = loop.submitRevision(loop.submitAdjudication(answered(begin(), [blockers(refund)]), { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([accept]) }), "v2", "x");
  s = answered(s, [blockers("R1-1: still open", ...six)]);
  const { carry } = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
  const next = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry }), [blockers("R1-1: still open")]), status: "unresolved" }));
  assert.equal(next.openBlockers[0].description, `R1-1: still open [R1-1: "${refund}"]`);
  // Joined with another run's R1-1, the two do not mix.
  const other = /** @type {any} */ (loop.finalize({ ...answered(begin(), [blockers("pays twice")]), status: "unresolved" })).carry;
  const merged = loop.mergeCarry(other, carry);
  const id = /^- (R\d+-\d+) .*still open/m.exec(merged)?.[1];
  const out = /** @type {any} */ (loop.finalize({ ...answered(begin({ carry: merged }), [blockers(`${id}: still open`)]), status: "unresolved" }));
  assert.match(out.openBlockers[0].description, /drops refund/);
  assert.doesNotMatch(out.openBlockers[0].description, /pays twice/);
});

test("G28: the words of a named blocker are read back whole, from any text that still has them", () => {
  const refund = `drops "refund" \u0007\t[R9-9: "x"] \\ -> step ${"4".repeat(700)} end`;
  const clean = refund.replace("\u0007\t", " ");
  let s = loop.submitRevision(loop.submitAdjudication(answered(begin(), [blockers(refund)]), { verdict: "REQUEST_CHANGES", decisions: /** @type {any} */ ([accept]) }), "v2", "x");
  s = answered(s, [blockers("R1-1: still open")]);
  const { carry } = /** @type {any} */ (loop.finalize({ ...s, status: "unresolved" }));
  assert.match(carry, /^- R1-1 .*\.\.\./, "the settled line itself is cut");
  const again = (/** @type {string} */ from, /** @type {string} */ id) => /** @type {any} */ (loop.finalize({ ...answered(begin({ carry: from }), [blockers(`${id}: again`)]), status: "unresolved" })).openBlockers[0].description;
  const words = JSON.stringify(clean);
  assert.ok(again(carry, "R1-1").includes(`[R1-1: ${words}]`), again(carry, "R1-1"));
  assert.ok(again(carry.split("\n").slice(1).join("\n"), "R1-1").includes(`[R1-1: ${words}]`), "also without its own line");
  // A block that the text does not name is the writer's own, also at the end.
  const quoting = begin({ carry: "- R1-1 [ops] the report prints [R9-9: \"x\"] -> accepted" });
  assert.equal(/** @type {any} */ (loop.finalize({ ...answered(quoting, [blockers("R1-1: again")]), status: "unresolved" })).openBlockers[0].description, `R1-1: again [R1-1: ${JSON.stringify('the report prints [R9-9: "x"]')}]`);
});

test("G29: an objection stands over a round that did not ask its reviewer, and a finding holds the words of one from its own round", () => {
  const gemini = { source: "gemini" };
  let s = answered(begin(), [{ verdict: "APPROVE" }, { ...gemini, verdict: "REJECT" }]);
  s = loop.submitRevision(loop.submitAdjudication(s, { verdict: "APPROVE", decisions: [] }), "v2", "x");
  s = loop.submitAdjudication(answered(s, [{ verdict: "APPROVE" }]), { verdict: "APPROVE", decisions: [] });
  assert.deepEqual([s.status, s.objecting], ["await_revision", ["gemini"]]);
  const one = answered(begin(), [blockers("pays twice", "R1-1 also hits refunds")]);
  assert.equal(one.ledger?.[1].description, 'R1-1 also hits refunds [R1-1: "pays twice"]');
});
