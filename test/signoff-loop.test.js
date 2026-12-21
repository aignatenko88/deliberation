"use strict";
const { frameReply } = require("./_helpers.js");
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readCarry } = require("../core/carry.js");
const { buildServer } = require("../server/mcp/index.js");

const coverage = Object.fromEntries(["correctness", "security", "dataLoss", "rollback", "failureModes", "operability"]
  .map(key => [key, { status: "checked", detail: "examined " + key }]));
const approve = { assumptions: [], verdict: "APPROVE", notes: [], blockers: [], needs: [], residualRisks: [], challenge: "None found after checking the plan.",
  coverage, settled: [], frame: { ok: true, reason: "checks sufficient" } };
const settled = (...ids) => ({ ...approve, settled: ids.map(id => ({ id, agree: true, reason: "verified" })) });
const blocker = (text, category = "correctness") => ({ text, category, condition: false, impact: { security: false, dataLoss: false, irreversible: false } });
const dissent = (...blockers) => ({ ...approve, verdict: "REQUEST_CHANGES", blockers });
const accept = id => ({ id, action: "accept" });
const dismiss = (id, evidence) => ({ id, action: "dismiss", reason: "covered", evidence });
const noted = id => ({ id, action: "noted", reason: "within the bar" });
const hash = text => createHash("sha256").update(text).digest("hex");
const file = path => ({ path });

function voice(name, replies = [], structuredReplies = true, walker = false) {
  const calls = [], frameCalls = [];
  return {
    name, calls, frameCalls, structuredReplies, health: async () => ({ ok: true }),
    capabilities: { walksFilesystem: walker },
    async ask(req) {
      if (req.framePass) { frameCalls.push(req); return frameReply(name); }
      const reply = replies[calls.length] ?? approve;
      calls.push(req);
      const base = { provider: name, model: "test", ms: 1 };
      if (reply.isError) return { ...base, ...reply };
      return { ...base, isError: false, text: typeof reply === "string" ? reply : JSON.stringify(reply),
        fileDelivery: req.files?.map(f => ({ id: f.id, channel: f.channel, path: f.path, sha256: hash(f.text), delivered: true })) };
    },
  };
}

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "signoff-"));
  const old = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = root;
  t.after(() => {
    if (old === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function gitIn(cwd) {
  return (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

let reviewRoot;
beforeEach(t => {
  reviewRoot = path.join(workspace(t), "repo");
  fs.mkdirSync(reviewRoot);
  const git = gitIn(reviewRoot);
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "initial");
  git("remote", "add", "origin", "https://example.invalid/owner/project.git");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
});

async function start(providers, init = {}, maxRounds = 4, sessionsDir, loopTtlMs) {
  const srv = buildServer({ providers, sessionsDir, loopTtlMs, getConfig: () => ({
    sessions: { persist: !!sessionsDir },
    consensus: { quorumFloor: 1, maxRounds, strictFromRound: 2 }, providers: {}, orientation: { enabled: false },
  }) });
  let sessionId;
  async function step(action, args = {}) {
    const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "consensus-step", arguments: { action, sessionId, ...args } } });
    return JSON.parse(res.result.content[0].text);
  }
  const initial = await step("init", { cwd: reviewRoot, prompt: "original", mode: "signoff",
    ...(!Object.hasOwn(init, "mode") ? { userRequest: "Check the plan", decision: "Proceed?", bar: "unsafe", requiredChecks: ["tests"] } : {}), ...init });
  sessionId = initial.sessionId;
  async function dispatch(blindVerdict = "VERDICT: APPROVE") {
    const b = await step("record_blind", { blindVerdict });
    assert.equal(b.status, "await_peers", JSON.stringify(b));
    return step("dispatch_peers");
  }
  const rule = async (decisions = [], riskDecisions = [], verdict = "APPROVE") => {
    const out = await step("submit_adjudication", { decisions, riskDecisions, verdict });
    return out.status === "await_fresh" ? step("dispatch_fresh") : out;
  };
  const revise = (args = {}) => step("submit_revision", { revisedPlan: "updated", ...args });
  return { initial, step, dispatch, rule, revise };
}

test("a sign-off idle past the loop TTL expires as before: no ending and no carry of its own", async () => {
  const s = await start([voice("codex", [dissent(blocker("first"))])], {}, 4, undefined, 200);
  assert.equal((await s.dispatch()).status, "await_adjudication");
  await new Promise(r => setTimeout(r, 300));
  const out = await s.rule([accept("R1-1")], [], "REQUEST_CHANGES");
  assert.equal(out.error, "session-expired");
  assert.equal(out.status, undefined);
  assert.equal(out.carry, undefined);
});

test("blind shape, exact host and peer rulings, evidence and revision checks are retryable", async () => {
  const peer = voice("codex", [dissent(blocker("first"), blocker("second")), settled("R1-1", "R1-2", "R1-3")]);
  const s = await start([peer]);
  for (const blindVerdict of ["", "garbage", "VERDICT: APPROVE\nVERDICT: REJECT", "VERDICT: APPROVE | REJECT",
    "VERDICT: APPROVE\n- [unknown] x", "VERDICT: APPROVE\n- missing tag", "VERDICT: APPROVE\n- [ops] "]) {
    assert.equal((await s.step("record_blind", { blindVerdict })).error, "blind-invalid");
  }
  const d = await s.dispatch("**Verdict**: REQUEST CHANGES\n- [security] host issue");
  assert.deepEqual(d.ledger.map(e => [e.id, e.source]), [["R1-1", "codex"], ["R1-2", "codex"], ["R1-3", "host"]]);
  const a = accept("R1-1"), b = dismiss("R1-2", "checked lib/a.js:20");
  const c = { id: "R1-3", action: "defer", reason: "before rollout", evidence: "unchecked: staging down" };
  for (const [list, id] of [[[a, b], c.id], [[a, c], b.id], [[a, a, b, c], a.id], [[a, b, c, accept("R9-1")], "R9-1"], [[a, b, c, accept()], "(missing id)"]]) {
    const out = await s.rule(list);
    assert.equal(out.error, "adjudication-incomplete");
    assert.ok(out.ids.includes(id));
  }
  for (const evidence of [undefined, "ran test", "checked a", "checked a:0", "unchecked: "]) {
    assert.equal((await s.rule([a, dismiss(b.id, evidence), c])).error, "evidence-invalid");
  }
  assert.equal((await s.rule([a, b, { ...c, evidence: undefined }])).error, "evidence-invalid");
  assert.equal((await s.rule([a, b, { ...c, action: "dismiss" }])).error, "dismiss-unchecked");
  assert.equal((await s.rule([a, b, c])).status, "await_revision");
  assert.equal((await s.revise({ revisedPlan: "original", diffSummary: "changed!" })).error, "revision-unchanged");
  await s.revise({ diffSummary: "my changes" });
  await s.dispatch();
  const prompt = peer.calls[1].prompt;
  for (const token of ["host assertion: checked lib/a.js:20", "host assertion: unchecked: staging down", "author's summary (claim): my changes", "@@", "-original", "+updated"]) assert.ok(prompt.includes(token), token);
  const final = await s.rule();
  assert.equal(final.mode, "signoff");
  assert.equal(final.converged, true);
  assert.equal(final.confidence, "low");
  assert.match(final.finalReport, /plan text only/);
  assert.ok(final.finalReport.includes(c.evidence));
});

/** A host reads each field a large sign-off reply moved to a file. @param {any} reply */
const unfile = reply => ({ ...reply, ...Object.fromEntries((reply.filed || []).map((/** @type {string} */ k) => {
  const text = fs.readFileSync(reply[k + "Path"], "utf8");
  return [k, reply[k + "Path"].endsWith(".json") ? JSON.parse(text) : text];
})) });

test("the entire ledger and more than forty suggestions survive later prompts and the final report", async () => {
  const entries = Array.from({ length: 40 }, (_, i) => "z".repeat(1300) + " end" + i + ".");
  const suggestions = Array.from({ length: 60 }, (_, i) => ({ kind: "suggestion", text: "s".repeat(700) + i + "." }));
  const reviewers = ["codex", "gemini", "grok"].map((name, i) => voice(name, [{
    ...approve, blockers: entries.slice(i * 20, i * 20 + 20).map(text => blocker(text)),
    notes: suggestions.slice(i * 20, i * 20 + 20),
  }, settled(...entries.map((_, j) => "R1-" + (j + 1)))]));
  const s = await start(reviewers);
  const round = unfile(await s.dispatch());
  assert.deepEqual(round.filed, ["opinions", "ledger"], "the dispatch reply passes 50 KB");
  assert.equal(round.ledger.length, 40);
  await s.rule(round.ledger.map(e => dismiss(e.id, "ran tests -> passed")));
  await s.revise();
  await s.dispatch();
  const result = unfile(await s.rule());
  for (const output of [reviewers[0].calls[1].prompt, result.finalReport, readCarry(result.carry).entries.map(e => e.description).join("\n")]) {
    assert.doesNotMatch(output, /earlier blockers are not shown/);
    for (const text of entries) assert.ok(output.includes(text));
  }
  for (const n of suggestions) assert.ok(result.finalReport.includes(n.text));
});

test("oversized ledger ends unresolved before a partial adjudication", async () => {
  const s = await start([voice("codex")]);
  const d = await s.dispatch("VERDICT: REJECT\n- [ops] " + "a".repeat(200001));
  assert.equal(d.stopReason, "ledger-too-large");
  assert.equal(d.status, "unresolved");
  assert.equal((await s.rule()).error, "session-expired");
});

test("risk notes and residual risks each need a disposition and promotion forces a real change", async () => {
  const risk = "a".repeat(900), residual = "b".repeat(1000);
  const peer = voice("codex", [{ ...approve, residualRisks: [residual], notes: [{ kind: "risk", text: risk }] }, settled("R1-k1", "R1-1")]);
  const s = await start([peer]);
  const { risks } = await s.dispatch();
  assert.deepEqual(risks.map(r => r.text), [risk, residual]);
  const [a,b] = risks.map(r => noted(r.id));
  assert.equal((await s.rule([], [a])).error, "adjudication-incomplete");
  assert.equal((await s.rule([], [a,b,b])).error, "adjudication-incomplete");
  const out = await s.rule([], [a, { ...b, action: "blocker" }]);
  assert.equal(out.status, "await_revision");
  assert.equal(out.ledger[0].action, "accept");
  assert.equal((await s.revise({ revisedPlan: "original" })).error, "revision-unchanged");
  await s.revise();
  await s.dispatch();
  const end = await s.rule();
  for (const text of [risk, residual]) assert.ok(end.finalReport.includes(text));
});

test("the stop rule preserves the full blocker in the report and carry", async () => {
  const text = "x".repeat(1000) + " last word";
  const s = await start([voice("codex", [approve, dissent(blocker(text, "ops"))])]);
  await s.dispatch();
  await s.rule([], [], "REQUEST_CHANGES");
  await s.revise();
  const end = await s.dispatch();
  assert.equal(end.status, "stopped");
  assert.deepEqual(end.risks, []);
  for (const output of [end.finalReport, readCarry(end.carry).entries.map(e => e.description).join("\n")]) assert.ok(output.includes(text));
});

test("an open need outlives its round and remains blocking until answered", async () => {
  const s = await start([voice("codex", [{ ...approve, needs: ["spec", "trace"] }])]);
  const { needs } = await s.dispatch();
  assert.equal((await s.rule()).status, "await_revision");
  await s.revise();
  assert.deepEqual((await s.dispatch()).needs, needs);
  assert.equal((await s.rule()).status, "await_revision");
  const answers = [{ id: needs[0].id, how: "supplied", reason: "in plan" }, { id: needs[1].id, how: "unnecessary", reason: "outside scope" }];
  assert.equal((await s.revise({ needsAnswered: [answers[0], answers[0]] })).error, "needs-invalid");
  await s.revise({ needsAnswered: answers });
  await s.dispatch();
  const end = await s.rule();
  assert.equal(end.converged, true);
  assert.equal(end.evidence.unmetNeeds, 0);
  for (const a of answers) assert.ok(end.finalReport.includes(a.how + " | " + a.reason));
});

test("every deciding voice must reply with valid JSON", async () => {
  for (const peer of [voice("grok", ["VERDICT: APPROVE"], false), voice("grok", ["{}"]), voice("grok", [{ isError: true, errorKind: "timeout" }])]) {
    const s = await start([voice("codex"), peer], {}, 1);
    const d = await s.dispatch();
    assert.ok(d.opinions.some(o => o.invalidReply || o.isError));
    const out = await s.rule();
    assert.equal(out.stopReason, "voice-failed");
    assert.equal(out.converged, false);
    assert.match(out.finalReport, /grok/);
  }
});

test("a failed voice may recover but a circuit drop ends the run", async () => {
  const failure = { isError: true, errorKind: "timeout" };
  for (const recover of [true, false]) {
    const s = await start([voice("codex"), voice("grok", recover ? [failure] : [failure, failure])]);
    for (let i = 0; i < (recover ? 1 : 2); i++) {
      await s.dispatch();
      assert.equal((await s.rule()).status, "await_revision");
      await s.revise();
    }
    const dispatch = await s.dispatch();
    const result = recover ? await s.rule() : dispatch;
    assert.equal(result.converged, recover);
    if (!recover) assert.equal(result.stopReason, "voice-dropped");
    assert.match(result.finalReport, /R1 grok: timeout/);
  }
});

test("advisory is the default, takes unstructured blind verdicts, leaves a text answer to the user and labels terminal replies", async () => {
  for (const mode of [undefined, "advisory"]) {
    const s = await start([voice("codex", ["VERDICT: APPROVE"], false)], { mode });
    await s.dispatch("my own reading");
    const end = await s.rule();
    assert.deepEqual([end.converged, end.status, end.stopReason], [false, "stopped", "text-only-review"]);
    assert.equal(end.mode, "advisory");
    assert.equal(end.notice, "Advisory run: not a sign-off.");
    assert.equal(end.finalReport.split("\n")[0], end.notice);
  }
});

test("snapshot hashes bind the dispatch and adjudication even when a file disappears", async t => {
  const cwd = workspace(t);
  const write = (name, value) => fs.writeFileSync(path.join(cwd, name), value);
  write("a", "first"); write("b", "second");
  const s = await start([voice("codex")], { cwd, files: [file("a"), file("b")] });
  const blob = path.join(cwd, "deliberation", "snapshots", hash("first"));
  assert.equal(fs.readFileSync(blob, "utf8"), "first");
  write("a", "dispatched");
  const d = await s.dispatch();
  assert.equal(d.material.files[0].sha256, hash("dispatched"));
  write("a", "third");
  fs.unlinkSync(path.join(cwd, "b"));
  const end = await s.rule();
  assert.equal(end.stopReason, "material-changed");
  assert.deepEqual(end.changedPaths.sort(), ["a", "b"]);
  assert.deepEqual(end.snapshots.map(x => x.action), ["init", "dispatch_peers", "submit_adjudication"]);
  assert.ok(end.finalReport.includes(hash("third")));
  assert.equal(end.material.files.find(f => f.path === "b").sha256, null);
});

test("revision may change files alone and the next prompt compares successive dispatches", async t => {
  const cwd = workspace(t);
  const write = (name, value) => fs.writeFileSync(path.join(cwd, name), value);
  write("a", "before\n"); write("b", "old\n"); write("c", "new\n"); write("d", "small");
  const peer = voice("codex", [dissent(blocker("problem")), settled("R1-1")]);
  const s = await start([peer], { cwd, files: ["a","b","d"].map(file) });
  await s.dispatch();
  await s.rule([accept("R1-1")]);
  write("a", "intermediate\n");
  assert.equal((await s.revise({ revisedPlan: "original", files: ["a","c","d"].map(file) })).status, "await_blind");
  write("a", "after\n"); write("d", "long".repeat(6000));
  await s.dispatch();
  const prompt = peer.calls[1].prompt;
  for (const token of ["Changed a", "-before\n+after", "Removed b", "-old", "Added c", "+new", "diff truncated"]) assert.ok(prompt.includes(token), token);
  assert.equal((await s.rule()).converged, true);
});

test("git merge base produces a virtual review.diff alongside files for both transports", async t => {
  const cwd = workspace(t);
  const git = gitIn(cwd);
  const commit = value => {
    fs.writeFileSync(path.join(cwd, "code"), value);
    git("add", "code"); git("commit", "-qm", "test");
    return git("rev-parse", "HEAD").trim();
  };
  git("init", "-q", "-b", "main");
  const base = commit("initial\n");
  git("switch", "-qc", "topic");
  const head = commit("feature\n");
  git("switch", "-q", "main");
  const gitHead = commit("different branch\n");
  const expected = git("diff", base, head);
  const walker = voice("codex", [], true, true), blind = voice("gemini");
  const init = { cwd, files: [file("code")], diff: { target: "main", head: "topic" } };
  const dir = path.join(cwd, "sessions");
  const s = await start([walker, blind], init, 4, dir);
  assert.ok(s.initial.blindPrompt.includes(expected));
  const round = await s.dispatch();
  assert.deepEqual(round.reviewFiles, ["code", "review.diff"]);
  assert.ok(walker.calls[0].prompt.includes(expected));
  assert.equal(blind.calls[0].files.find(f => f.path === "review.diff").text, expected);
  assert.ok(!fs.existsSync(path.join(cwd, "review.diff")));
  const end = await s.rule();
  assert.equal(end.converged, true);
  assert.equal(end.material.gitHead, gitHead);
  assert.deepEqual(end.material.diff, { base, head, headRef: "topic", target: "main", targetSha: gitHead, repoRoot: fs.realpathSync(cwd), sha256: hash(expected) });
  for (const token of [gitHead, base, head, hash(expected), hash("different branch\n")]) assert.ok(end.finalReport.includes(token));
  const saved = require("../core/sessions.js").readSession(end.sessionId, { dir });
  assert.deepEqual(saved.snapshots, end.snapshots);
  const moved = await start([walker], init);
  await moved.dispatch();
  git("branch", "-f", "topic", "main");
  const changed = await moved.rule();
  assert.equal(changed.stopReason, "material-changed");
  assert.deepEqual(changed.changedPaths, ["review.diff"]);
});

test("excluded voices appear in the report and the pinned panel remains fixed", async () => {
  const excluded = { ...voice("gemini"), health: async () => ({ ok: false, reason: "unavailable" }) };
  const s = await start([voice("codex"), excluded]);
  await s.dispatch();
  const end = await s.rule();
  assert.equal(end.converged, true);
  assert.match(end.finalReport, /gemini: excluded/);
  assert.equal(excluded.calls.length, 0);
  assert.equal(excluded.frameCalls.length, 0);
});

test("invalid modes and refs fail at init, and overflow after a ruling cannot converge", async () => {
  assert.equal((await start([], { mode: "other" })).initial.error, "mode-invalid");
  assert.equal((await start([], { diff: { target: "HEAD", head: "--help" } })).initial.error, "diff-invalid");
  const s = await start([voice("codex")]);
  await s.dispatch("VERDICT: REQUEST_CHANGES\n- [ops] staging check");
  const out = await s.rule([{ ...dismiss("R1-1", "ran tests -> passed"), reason: "r".repeat(200000) }]);
  assert.equal(out.stopReason, "ledger-too-large");
  assert.equal(out.status, "unresolved");
});
