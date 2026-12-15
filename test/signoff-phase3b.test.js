"use strict";
const { frameReply } = require("./_helpers.js");
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildServer } = require("../server/mcp/index.js");
const { validateConfig } = require("../server/openrouter/config.js");
const { CHECKLIST } = require("../core/review-schema.js");
const { selectFresh } = require("../core/signoff.js");

const hash = text => createHash("sha256").update(text).digest("hex");
const approve = { verdict: "APPROVE", blockers: [], notes: [], needs: [], assumptions: [], residualRisks: [], settled: [],
  challenge: "None after checking retries.", frame: { ok: true, reason: "complete" },
  coverage: Object.fromEntries(CHECKLIST.map(key => [key, { status: "checked", detail: "checked " + key }])) };
const blocker = text => ({ category: "correctness", text, condition: false, impact: { security: false, dataLoss: true, irreversible: false } });
const dissent = { verdict: "REQUEST_CHANGES", blockers: [blocker("Missing rollback")] };
const agree = (...ids) => ({ settled: ids.map(id => ({ id, agree: true, reason: "verified" })) });
const dismiss = id => ({ id, action: "dismiss", reason: "verified", evidence: "checked app:1" });
const frame = { mode: "signoff", prompt: "plan", userRequest: "Check the rollout", decision: "Deploy now?",
  bar: "No data loss", requiredChecks: ["restore test"], voices: ["codex"] };
let cwd;
const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
  "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
beforeEach(t => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "phase3b-"));
  for (const key of ["XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) {
    const old = process.env[key];
    process.env[key] = path.join(cwd, key);
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  fs.writeFileSync(path.join(cwd, "app"), "content");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
});

async function start(scripts = { codex: [], claude: [] }, init = {}, config = {}) {
  const calls = {};
  const providers = Object.entries(scripts).map(([name, replies]) => {
    calls[name] = [];
    return { name, structuredReplies: true, health: async () => ({ ok: true }), capabilities: { walksFilesystem: false },
      async ask(req) {
        const reply = replies[calls[name].filter(call => !call.framePass).length] || {};
        calls[name].push(req);
        if (req.framePass) return frameReply(name, name + "-model");
        const patch = typeof reply === "function" ? await reply() : reply;
        const base = { provider: name, model: "stub", ms: 1, identity: name + "-model" };
        if (patch.isError) return { ...base, ...patch };
        return { ...base, isError: false, text: JSON.stringify({ ...approve, ...patch }),
          fileDelivery: req.files?.map(f => ({ id: f.id, channel: f.channel, path: f.path, sha256: hash(f.text), delivered: true })) };
      } };
  });
  const srv = buildServer({ providers, getConfig: () => ({ providers: { claude: { enabled: true } }, sessions: { persist: false },
    consensus: { quorumFloor: 1, maxRounds: 1, ...config }, orientation: { enabled: true } }) });
  let sessionId;
  async function step(action, args) {
    const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "consensus-step", arguments: { action, sessionId, ...args } } });
    return JSON.parse(res.result.content[0].text);
  }
  const initial = await step("init", { cwd, ...frame, ...init });
  sessionId = initial.sessionId;
  assert.equal(initial.status, "await_blind", JSON.stringify(initial));
  const dir = path.join(process.env.XDG_CACHE_HOME, "deliberation", "lineage", initial.lineageId);
  const rows = () => fs.readFileSync(path.join(dir, "attempts.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  async function dispatch() {
    assert.equal((await step("record_blind", { blindVerdict: "VERDICT: APPROVE" })).status, "await_peers");
    return step("dispatch_peers");
  }
  const rule = (decisions = [], riskDecisions = []) => step("submit_adjudication", { verdict: "APPROVE", decisions, riskDecisions });
  const revise = (revisedPlan = "fixed", answers = []) => step("submit_revision", { revisedPlan, needsAnswered: answers });
  const fresh = () => step("dispatch_fresh", { cwd });
  async function ready() {
    await dispatch();
    const out = await rule();
    assert.equal(out.status, "await_fresh", JSON.stringify(out));
    return out;
  }
  return { calls, initial, step, dir, rows, dispatch, rule, revise, fresh, ready };
}

test("vendor order considers every main voice, supports aliases and respects an explicit voice", async () => {
  const list = ["codex", "gemini", "claude"];
  assert.equal(selectFresh(["codex", "gemini"], list).freshVoice, "claude");
  assert.equal(selectFresh(["claude:a", "openai"], list).freshVoice, "gemini");
  assert.equal(selectFresh(["claude", "gemini:pro"], list).freshVoice, "codex");
  assert.deepEqual(selectFresh(["openai:x"], ["codex"]), { freshVoice: "codex", freshSameVendor: true });
  assert.equal(selectFresh(["codex"], []).freshVoice, undefined);
  const { resolved } = validateConfig({ version: 1, consensus: { freshVoice: "gemini" } });
  assert.equal(resolved.consensus.freshVoice, "gemini");
  const s = await start({ codex: [], claude: [], gemini: [] }, {}, resolved.consensus);
  assert.equal((await s.ready()).freshVoice, "gemini");
  assert.equal(s.calls.claude.length, 0);
});

test("fresh approval is independent, bound to final material and recorded once", async () => {
  fs.writeFileSync(path.join(cwd, "README.md"), "orientation secret");
  const s = await start({ codex: [dissent, agree("R1-1")], claude: [] }, { files: [{ path: "app" }] }, { maxRounds: 2 });
  const { sessionId, lineageId, material } = s.initial;
  const [registration] = s.rows();
  assert.deepEqual(registration, { session: sessionId, startedAt: registration.startedAt, materialHash: hash(JSON.stringify(material)) });
  assert.ok(registration.startedAt);
  assert.equal((await s.fresh()).error, "unexpected-action-for-status");
  await s.dispatch();
  await s.rule([dismiss("R1-1")]);
  await s.revise("new version");
  const ready = await s.ready();
  assert.equal(ready.freshVoice, "claude");
  assert.match(ready.progressLine, /fresh pass/i);
  assert.equal(s.calls.claude.length, 0);
  assert.equal(s.rows().length, 1);
  assert.equal((await s.step("dispatch_fresh", { cwd: os.tmpdir() })).error, "cwd-mismatch");
  const end = await s.fresh();
  const [req] = s.calls.claude;
  assert.equal(req.structuredReview, true);
  assert.equal(req.retain, false);
  assert.deepEqual(req.files.map(f => f.text), ["content"]);
  for (const part of [frame.userRequest, frame.decision, frame.bar, "restore test", "new version", "List every blocker"]) assert.ok(req.prompt.includes(part));
  assert.doesNotMatch(req.prompt, /Missing rollback|R1-1|Earlier rounds|host assertion|Engine .* diff|acknowledgement in settled|Raised in earlier/);
  assert.equal(end.status, "converged");
  assert.ok(!end.missing.includes("fresh-pass") && !end.missing.includes("lineage"));
  assert.match(end.finalReport, /Fresh pass[\s\S]*claude-model[\s\S]*APPROVE/);
  assert.ok(end.finalReport.includes("Lineage " + lineageId.slice(0, 12) + ": 1 attempts"));
  assert.equal((await s.fresh()).error, "session-expired");
  const rows = s.rows();
  assert.equal(rows.length, 2);
  assert.ok(rows[1].endedAt >= registration.startedAt);
  assert.deepEqual(rows[1], { session: sessionId, endedAt: rows[1].endedAt, status: "converged", open: [], carry: end.carry });
  const next = await start(undefined, { files: [{ path: "app" }] });
  assert.equal(next.initial.followUpOf.openFindings, 0);
  assert.equal(next.initial.followUpOf.carry, end.carry);
});

test("same vendor uses a new call, an unavailable configured voice leaves fresh-pass missing", async () => {
  const s = await start({ codex: [] });
  assert.equal((await s.ready()).freshSameVendor, true);
  const end = await s.fresh();
  assert.equal(s.calls.codex.length, 3);
  assert.equal(end.freshSameVendor, true);
  assert.match(end.finalReport, /same vendor/);
  const other = await start({ codex: [] }, {}, { freshVoice: "claude" });
  await other.dispatch();
  const skipped = await other.rule();
  assert.equal(skipped.status, "converged");
  assert.ok(skipped.missing.includes("fresh-pass"));
});

test("fresh blockers reopen even at the cap, require rulings and join the deciding panel", async () => {
  const ack = agree("R1-1");
  const s = await start({ codex: [{}, ack], claude: [dissent, ack] });
  await s.ready();
  const out = await s.fresh();
  assert.equal(out.status, "await_adjudication");
  assert.equal(out.maxRounds, 3);
  assert.deepEqual(out.ledger.map(e => [e.id, e.source]), [["R1-1", "fresh:claude"]]);
  for (const action of ["condition", "defer"]) assert.equal((await s.rule([{ id: "R1-1", action }])).error, "fresh-not-deferrable");
  assert.equal((await s.rule([{ id: "R1-1", action: "accept" }])).status, "await_revision");
  assert.equal((await s.revise("plan")).error, "revision-unchanged");
  await s.revise();
  const d = await s.dispatch();
  assert.deepEqual(d.opinions.map(r => r.source), ["codex", "claude"]);
  assert.equal((await s.rule()).status, "await_fresh");
  const end = await s.fresh();
  assert.equal(end.status, "converged");
  assert.ok(!end.missing.includes("fresh-pass"));
  assert.match(end.finalReport, /Fresh pass[\s\S]*Missing rollback/);
  for (const v of end.voiceStates) assert.deepEqual(v.lastApproval, { planVersion: 2, materialHash: end.materialHash, round: 2 });
});

test("alternating approvals cannot close a fresh objection across two extra rounds", async () => {
  const ack = agree("R1-1"), reject = { ...ack, verdict: "REJECT" };
  const s = await start({ codex: [{}, ack, reject], claude: [dissent, reject, ack] });
  await s.ready();
  await s.fresh();
  await s.rule([dismiss("R1-1")]);
  for (const closing of [false, true]) {
    assert.equal((await s.revise()).closing, closing);
    await s.dispatch();
    const out = await s.rule();
    if (!closing) assert.equal(out.status, "await_revision");
    else {
      assert.equal(out.status, "unresolved");
      assert.equal(out.openBlockers[0].source, "fresh:claude");
      assert.equal(out.ledger[0].action, null);
      assert.ok(out.missing.includes("fresh-pass"));
      assert.equal(s.rows()[1].open[0].text, "Missing rollback");
    }
  }
});

test("a fresh error is visible and cannot qualify", async () => {
  const s = await start({ codex: [], claude: [{ isError: true, errorKind: "timeout", message: "review timed out" }] });
  await s.ready();
  const end = await s.fresh();
  assert.equal(end.status, "unresolved");
  assert.equal(end.stopReason, "fresh-invalid");
  assert.equal(end.freshPass.excerpt, "review timed out");
  assert.ok(end.missing.includes("fresh-pass"));
  assert.match(end.finalReport, /review timed out/);
  assert.equal(end.failures[0].reason, "timeout");
});

test("lineage normalizes decision and sorted paths and separates different material", async () => {
  fs.writeFileSync(path.join(cwd, "b"), "b");
  const files = [{ path: "b" }, { path: "app" }];
  const first = await start(undefined, { files });
  const second = await start(undefined, { decision: "  DEPLOY\n now? ", files: files.slice().reverse() });
  assert.equal(first.initial.lineageId, hash(JSON.stringify([["root", fs.realpathSync.native(cwd)], "deploy now?", ["app", "b"]])));
  assert.equal(second.initial.lineageId, first.initial.lineageId);
  assert.notEqual((await start(undefined, { files: files.slice(1) })).initial.lineageId, first.initial.lineageId);
  assert.notEqual((await start(undefined, { files, decision: "Remove?" })).initial.lineageId, first.initial.lineageId);
});

test("Git lineage binds the real root, merge base and head tree independently of commit message", async () => {
  git("init", "-q", "-b", "main");
  git("add", "app");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", "topic");
  fs.writeFileSync(path.join(cwd, "app"), "changed");
  git("commit", "-qam", "changed");
  const tree = git("rev-parse", "HEAD^{tree}");
  const init = { diff: { target: "main", head: "HEAD" } };
  const expected = hash([fs.realpathSync(cwd), base, tree].join("\n"));
  assert.equal((await start(undefined, init)).initial.lineageId, expected);
  git("commit", "--amend", "-qm", "renamed");
  assert.equal((await start(undefined, { ...init, decision: "Different?" })).initial.lineageId, expected);
});

test("reconciliation imports once per session, checks again and lists unfinished attempts", async () => {
  const stillRunning = await start();
  const s = await start({ codex: [{}, agree("R1-1"), agree("R1-1", "R2-1")], claude: [] });
  await s.ready();
  async function leaveOpen(text) {
    const other = await start({ codex: [{ blockers: [blocker(text)] }] });
    await other.dispatch();
    const out = await other.rule([{ id: "R1-1", action: "defer", reason: "later", evidence: "unchecked: unavailable" }]);
    assert.equal(out.status, "unresolved");
    assert.equal(other.rows().at(-1).open[0].text, text);
    return other.initial.sessionId;
  }
  const text = "x".repeat(1800) + " last word";
  const first = await leaveOpen(text);
  const imported = await s.fresh();
  assert.equal(imported.status, "await_adjudication");
  assert.equal(imported.ledger[0].source, "codex");
  assert.equal(imported.ledger[0].origin, first + "/R1-1");
  assert.equal(imported.ledger[0].description, text);
  assert.equal((await s.rule()).error, "adjudication-incomplete");
  assert.equal((await s.rule([dismiss("R1-1")])).status, "await_revision");
  assert.equal(s.rows().filter(r => r.session === s.initial.sessionId).length, 1);
  const second = await leaveOpen("new risk");
  await s.revise("plan");
  await s.dispatch();
  const more = await s.rule();
  assert.equal(more.status, "await_adjudication");
  assert.deepEqual(more.ledger.map(e => [e.id, e.source]), [["R1-1", "codex"], ["R2-1", "codex"]]);
  assert.deepEqual(more.ledger.map(e => e.origin), [first + "/R1-1", second + "/R1-1"]);
  await s.rule([dismiss("R2-1")]);
  await s.revise("plan");
  await s.dispatch();
  const end = await s.rule();
  assert.equal(end.status, "converged");
  assert.ok(!end.missing.includes("lineage"));
  assert.ok(end.finalReport.includes(first + ": unresolved"));
  assert.ok(end.finalReport.includes(stillRunning.initial.sessionId + ": abandoned or running"));
  assert.match(end.finalReport, /Lineage [a-f0-9]{12}: 4 attempts/);
});

test("open needs and undisposed residual risks survive a stop and require answers", async () => {
  const other = await start({ codex: [{ needs: ["trace"], residualRisks: ["rollback unavailable"] }] }, { files: [{ path: "app" }] });
  await other.dispatch();
  fs.writeFileSync(path.join(cwd, "app"), "edited");
  assert.equal((await other.rule()).stopReason, "material-changed");
  assert.deepEqual(other.rows()[1].open.map(f => f.text), ["trace", "rollback unavailable"]);
  const s = await start({ codex: [{}, agree("R1-k1")], claude: [] }, { files: [{ path: "app" }] });
  await s.ready();
  const out = await s.fresh();
  assert.equal(out.status, "await_adjudication");
  assert.equal(out.needs[0].text, "trace");
  assert.equal(out.risks[0].text, "rollback unavailable");
  await s.rule([], [{ id: "R1-k1", action: "noted", reason: "bounded" }]);
  await s.revise("plan", [{ id: "R1-n1", how: "supplied", reason: "attached" }]);
  await s.dispatch();
  assert.equal((await s.rule()).status, "converged");
});

test("a held lineage lock delays convergence and an expired lock is broken", async () => {
  for (const stale of [false, true]) {
    const s = await start();
    await s.ready();
    const lock = path.join(s.dir, "lock");
    fs.writeFileSync(lock, "held", { flag: "wx" });
    const old = new Date(Date.now() - 61000);
    if (stale) fs.utimesSync(lock, old, old);
    const before = Date.now();
    const pending = s.fresh();
    if (!stale) {
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(fs.readFileSync(lock, "utf8"), "held");
      assert.equal(s.rows().length, 1);
      assert.equal((await s.fresh()).error, "dispatch-in-flight");
      fs.unlinkSync(lock);
    }
    assert.equal((await pending).status, "converged");
    if (!stale) assert.ok(Date.now() - before >= 140);
    assert.equal(fs.existsSync(lock), false);
  }
});

test("material must remain stable before and during fresh dispatch", async () => {
  const file = path.join(cwd, "app");
  for (const when of ["before", "during"]) {
    fs.writeFileSync(file, "initial");
    const s = await start({ codex: [], claude: [() => { fs.writeFileSync(file, "changed"); return {}; }] },
      { files: [{ path: "app" }] });
    await s.ready();
    if (when === "before") fs.writeFileSync(file, "changed");
    const out = await s.fresh();
    assert.equal(out.status, "unresolved");
    assert.equal(out.stopReason, "material-changed");
    assert.equal(s.calls.claude.length, when === "before" ? 0 : 1);
    assert.deepEqual(out.changedPaths, ["app"]);
  }
});

test("fresh and inherited findings continue the current sequence without ruling twice", async () => {
  const condition = { ...blocker("Verify the target"), condition: true };
  const s = await start({ codex: [{ blockers: [condition] }], claude: [dissent] });
  await s.dispatch();
  assert.equal((await s.rule([{ id: "R1-1", action: "condition" }])).status, "await_fresh");
  const out = await s.fresh();
  assert.deepEqual(out.ledger.map(e => [e.id, e.action]), [["R1-1", "condition"], ["R1-2", null]]);
  assert.equal((await s.rule([dismiss("R1-1"), dismiss("R1-2")])).error, "adjudication-incomplete");
  assert.equal((await s.rule([dismiss("R1-2")])).status, "await_revision");
});

test("an imported finding that changes the plan requires another fresh approval", async () => {
  const condition = { ...blocker("Retain backups"), condition: true };
  const first = await start({ codex: [{ blockers: [condition] }], claude: [] });
  await first.dispatch();
  await first.rule([{ id: "R1-1", action: "condition" }]);
  const original = await first.fresh();
  assert.equal(original.status, "converged");
  assert.equal(first.rows()[1].open[0].text, condition.text);
  const carried = await start(undefined, { carry: original.carry });
  assert.deepEqual(carried.initial.ledger.map(e => [e.id, e.action]), [["R1-1", null]]);
  const next = await start({ codex: [{}, agree("R1-1")], claude: [] });
  await next.ready();
  const imported = await next.fresh();
  assert.equal(imported.ledger[0].id, "R1-1");
  await next.rule([{ id: "R1-1", action: "accept" }]);
  await next.revise();
  await next.ready();
  const end = await next.fresh();
  assert.equal(end.status, "converged");
  assert.deepEqual(end.missing, ["scope-signature", "checks-evidence"]);
  assert.equal(next.calls.claude.length, 2);
  for (const req of next.calls.claude) assert.doesNotMatch(req.prompt, /Retain backups|Raised in earlier runs|R1-1|R2-1/);
});

test("without a default candidate the run reports the missing pass and records the attempt", async () => {
  const s = await start({ grok: [] }, { voices: ["grok"] });
  await s.dispatch();
  const end = await s.rule();
  assert.equal(end.status, "converged");
  assert.ok(end.missing.includes("fresh-pass"));
  assert.ok(end.missing.includes("lineage"));
  assert.equal(s.rows().length, 2);
});

test("fresh assumptions, risk dispositions and needs cannot be lost on approval", async () => {
  const assumption = { text: "Tested", critical: true, evidence: [] };
  const s = await start({ codex: [], claude: [{ assumptions: [assumption] }] });
  await s.ready();
  const end = await s.fresh();
  assert.ok(end.missing.includes("unverified-claims"));
  assert.equal(end.unverified[0].source, "fresh:claude");
  const other = await start({ codex: [{}, agree("R1-k1")], claude: [{ residualRisks: ["delay"], needs: ["limits"] }, agree("R1-k1")] });
  await other.ready();
  const pending = await other.fresh();
  assert.equal(pending.status, "await_adjudication");
  assert.equal(pending.needs[0].source, "fresh:claude");
  assert.equal((await other.rule()).error, "adjudication-incomplete");
  await other.rule([], [{ id: "R1-k1", action: "noted", reason: "within SLA" }]);
  await other.revise("plan", [{ id: "R1-n1", how: "supplied", reason: "documented" }]);
  await other.dispatch();
  assert.equal((await other.rule()).status, "await_fresh");
  assert.equal((await other.fresh()).status, "converged");
});

test("fresh reviews cannot settle a main panel ruling", async () => {
  const settled = [{ id: "R1-1", agree: false, reason: "Data loss remains" }];
  const s = await start({ codex: [dissent, agree("R1-1")], claude: [{ settled }] }, {}, { maxRounds: 2 });
  await s.dispatch();
  await s.rule([dismiss("R1-1")]);
  await s.revise();
  await s.ready();
  const end = await s.fresh();
  assert.deepEqual([end.status, end.stopReason, end.converged], ["unresolved", "fresh-invalid", false]);
  assert.equal(end.freshPass.approved, false);
  assert.ok(end.missing.includes("fresh-pass"));
  assert.match(end.freshPass.excerpt, /Data loss remains/);
  assert.match(end.finalReport, /Fresh pass failed[\s\S]*Data loss remains/);
  assert.deepEqual(end.openBlockers, []);
});

test("a malformed fresh objection preserves both ends of the reply", async () => {
  const bad = { ...dissent, blockers: [{ ...blocker("DROP TABLE before backup"), severity: "critical" }],
    challenge: "a".repeat(900) + "omitted middle" + "b".repeat(900), extra: "unsafe rollout" };
  const text = JSON.stringify({ ...approve, ...bad });
  const s = await start({ codex: [], claude: [bad] });
  await s.ready();
  const end = await s.fresh();
  assert.deepEqual([end.status, end.stopReason, end.converged], ["unresolved", "fresh-invalid", false]);
  assert.equal(end.freshPass.excerpt, text.slice(0, 600) + "\n...[cut]...\n" + text.slice(-600));
  assert.ok(end.finalReport.includes(end.freshPass.excerpt));
  assert.match(end.finalReport, /Fresh pass failed[\s\S]*DROP TABLE[\s\S]*unsafe rollout/);
  assert.doesNotMatch(end.finalReport, /omitted middle/);
  assert.equal(s.rows()[1].status, "unresolved");
});

test("fresh provider errors preserve partial review text", async () => {
  const text = "Restore fails" + ".".repeat(1500) + "do not deploy";
  const s = await start({ codex: [], claude: [{ isError: true, errorKind: "parse", message: "broken stream", text }] });
  await s.ready();
  const end = await s.fresh();
  assert.deepEqual([end.status, end.stopReason], ["unresolved", "fresh-invalid"]);
  assert.equal(end.freshPass.excerpt, text.slice(0, 600) + "\n...[cut]...\n" + text.slice(-600));
  assert.ok(end.finalReport.includes(end.freshPass.excerpt));
  assert.match(end.progressLine, /fresh pass failed/i);
});

test("lineage reopens a dismissal that its raiser never acknowledged", async () => {
  const first = await start({ gemini: [dissent] }, { voices: ["gemini"] });
  await first.dispatch();
  const end = await first.rule([dismiss("R1-1")]);
  assert.equal(end.stopReason, "unacknowledged");
  const next = await start();
  await next.ready();
  const imported = await next.fresh();
  assert.equal(imported.status, "await_adjudication");
  assert.deepEqual(imported.ledger.map(e => [e.source, e.description, e.action]),
    [["gemini", "Missing rollback", null]]);
  assert.equal(imported.ledger[0].origin, first.initial.sessionId + "/R1-1");
});

test("lineage preserves unacknowledged acceptances and noted risks on the final version", async () => {
  const reply = { ...dissent, notes: [{ kind: "risk", text: "rollback" }], residualRisks: ["lag"] };
  const s = await start({ codex: [reply, agree("R1-1", "R1-k1", "R1-k2"), {}] }, {}, { maxRounds: 3 });
  const d = await s.dispatch();
  await s.rule([{ id: "R1-1", action: "accept" }], d.risks.map(r => ({ id: r.id, action: "noted", reason: "bounded" })));
  await s.revise();
  await s.dispatch();
  const interim = await s.step("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [] });
  assert.deepEqual(interim.unacknowledged, []);
  await s.revise("another version");
  await s.dispatch();
  assert.equal((await s.rule()).stopReason, "unacknowledged");
  assert.deepEqual(s.rows().at(-1).open.map(f => [f.kind, f.text]),
    [["blocker", "Missing rollback"], ["risk", "rollback"], ["residualRisk", "lag"]]);
});

test("lineage imports unruled risk notes alongside residual risks after a material stop", async () => {
  const init = { files: [{ path: "app" }] };
  const first = await start({ codex: [{ ...dissent, notes: [{ kind: "risk", text: "rollback" }], residualRisks: ["lag"] }] }, init);
  await first.dispatch();
  fs.writeFileSync(path.join(cwd, "app"), "changed");
  const end = await first.rule();
  assert.equal(end.stopReason, "material-changed");
  const next = await start(undefined, { ...init, carry: end.carry });
  assert.equal(next.initial.ledger[0]?.carried, true);
  const d = await next.dispatch();
  assert.equal(d.ledger[0]?.carried, true);
  assert.equal(d.ledger[0].action, null);
  const direct = await start(undefined, init);
  await direct.ready();
  const imported = await direct.fresh();
  assert.equal(imported.status, "await_adjudication");
  assert.deepEqual(imported.risks.map(r => [r.kind, r.text]), [["risk", "rollback"], ["residualRisk", "lag"]]);
  assert.equal((await direct.rule([dismiss("R1-1")])).error, "adjudication-incomplete");
});

test("path revisions reconcile initial, intermediate and final lineages once per session", async () => {
  fs.writeFileSync(path.join(cwd, "other"), "content");
  const paths = [[], [{ path: "other" }], [{ path: "app" }]];
  const priors = [];
  for (const [i, files] of paths.entries()) {
    const prior = await start({ codex: [{ verdict: "REQUEST_CHANGES", needs: ["restore " + i] }] }, { files });
    await prior.dispatch();
    assert.equal((await prior.rule()).status, "unresolved");
    priors.push(prior);
  }
  const change = { verdict: "REQUEST_CHANGES" };
  const s = await start({ codex: [change, change, {}], claude: [] }, {}, { maxRounds: 3 });
  for (const files of paths.slice(1)) {
    await s.dispatch();
    assert.equal((await s.rule()).status, "await_revision");
    await s.step("submit_revision", { revisedPlan: "plan", files });
  }
  await s.ready();
  const imported = await s.fresh();
  assert.equal(imported.status, "await_adjudication");
  assert.deepEqual(imported.needs.map(n => n.text).sort(), ["restore 0", "restore 1", "restore 2"]);
  await s.rule();
  await s.revise("plan", imported.needs.map(n => ({ id: n.id, how: "supplied", reason: "attached" })));
  await s.dispatch();
  const end = await s.rule();
  assert.equal(end.status, "converged");
  assert.equal(end.lineageId, priors[2].initial.lineageId);
  assert.deepEqual(end.lineageIds, priors.map(p => p.initial.lineageId));
  assert.equal(end.attempts.length, 3);
  for (const prior of priors) {
    const rows = prior.rows().filter(r => r.session === s.initial.sessionId);
    assert.deepEqual(rows.map(r => r.status), [undefined, "converged"]);
    assert.deepEqual(rows[1].open, []);
  }
});

test("a revised Git head registers its new tree and imports that lineage", async () => {
  git("init", "-q", "-b", "main");
  git("add", "app");
  git("commit", "-qm", "base");
  git("switch", "-qc", "topic");
  const init = { diff: { target: "main", head: "HEAD" } };
  const s = await start({ codex: [{ verdict: "REQUEST_CHANGES" }], claude: [] }, init, { maxRounds: 2 });
  await s.dispatch();
  await s.rule();
  fs.writeFileSync(path.join(cwd, "app"), "changed");
  git("commit", "-qam", "change");
  const prior = await start({ codex: [{ needs: ["restore logs"] }] }, init);
  await prior.dispatch();
  await prior.rule();
  assert.notEqual(prior.initial.lineageId, s.initial.lineageId);
  const revision = await s.revise();
  assert.equal(revision.lineageId, prior.initial.lineageId);
  fs.writeFileSync(path.join(cwd, "app"), "next tree");
  git("commit", "-qam", "next");
  const moved = await start({ codex: [{ needs: ["next logs"] }] }, init);
  await moved.dispatch();
  await moved.rule();
  await s.ready();
  const imported = await s.fresh();
  assert.equal(imported.status, "await_adjudication");
  assert.deepEqual(imported.needs.map(n => n.text).sort(), ["next logs", "restore logs"]);
  assert.equal(prior.rows().at(-1).session, s.initial.sessionId);
  assert.equal(prior.rows().filter(r => r.session === s.initial.sessionId).length, 1);
});

test("dispatch refuses a reverted material-only fix and retries with the actual fix", async () => {
  const s = await start({ codex: [dissent, agree("R1-1")], claude: [] }, { files: [{ path: "app" }] }, { maxRounds: 2 });
  const first = await s.dispatch();
  await s.rule([{ id: "R1-1", action: "accept" }]);
  const write = text => fs.writeFileSync(path.join(cwd, "app"), text);
  write("restore enabled");
  assert.match((await s.revise("plan")).blindPrompt, /restore enabled/);
  write("content");
  assert.equal((await s.dispatch()).error, "revision-unchanged");
  assert.equal(s.calls.codex.length, 2);
  write("restore enabled");
  const next = await s.step("dispatch_peers");
  assert.notEqual(next.materialHash, first.materialHash);
  assert.equal(s.calls.codex.at(-1).files[0].text, "restore enabled");
  assert.equal((await s.rule()).status, "await_fresh");
  assert.equal((await s.fresh()).status, "converged");
});

test("fresh discovery and joined approval keep separate evidence and earlier conditions", async () => {
  const condition = { ...blocker("Back up before rollout"), condition: true };
  const answer = { ...agree("R1-2"), challenge: "Revised plan reviewed" };
  const discovery = { ...dissent, challenge: "No backup", assumptions: [{ text: "old claim", critical: true, evidence: [] }] };
  const s = await start({ codex: [{ blockers: [condition] }, answer], claude: [discovery, answer] });
  await s.dispatch();
  assert.equal((await s.rule([{ id: "R1-1", action: "condition" }])).status, "await_fresh");
  const opened = await s.fresh();
  await s.rule([{ id: "R1-2", action: "accept" }]);
  await s.revise();
  await s.dispatch();
  assert.equal((await s.rule()).status, "await_fresh");
  const end = await s.fresh();
  assert.equal(end.status, "converged");
  assert.deepEqual(end.freshPass, opened.freshPass);
  assert.equal(end.freshPass.approved, false);
  assert.equal(end.freshPass.planVersion, 1);
  assert.equal(end.freshApproval.source, "fresh:claude");
  assert.equal(end.freshApproval.approved, true);
  assert.equal(end.freshApproval.verdict, "APPROVE");
  assert.equal(end.freshApproval.round, 2);
  assert.equal(end.freshApproval.planVersion, 2);
  assert.equal(end.freshApproval.challenge, approve.challenge);
  assert.deepEqual(end.freshApproval.assumptions, []);
  assert.deepEqual(end.unverified, []);
  assert.deepEqual(end.conditions.map(c => c.id), ["R1-1"]);
  assert.equal(end.evidence.conditions, 1);
  assert.match(end.progressLine, /with 1 condition/);
  assert.match(end.finalReport, /No backup[\s\S]*Revised plan reviewed/);
  assert.ok(!end.missing.includes("fresh-pass"));
});

test("reopened rulings preserve original blocker and blind acceptance counts", async () => {
  const disagreement = { settled: [{ id: "R1-1", agree: false, reason: "still missing" }] };
  const s = await start({ codex: [dissent, disagreement, agree("R1-1")], claude: [] }, {}, { maxRounds: 3 });
  await s.dispatch();
  await s.rule([{ id: "R1-1", action: "accept" }]);
  await s.revise();
  await s.dispatch();
  assert.deepEqual((await s.rule([dismiss("R1-1")])).blockersPerRound, [1, 0]);
  await s.revise();
  await s.ready();
  const end = await s.fresh();
  assert.equal(end.status, "converged");
  assert.deepEqual([end.ledger[0].raisedRound, end.ledger[0].round], [1, 2]);
  assert.deepEqual(end.evidence.blockersPerRound, [1, 0, 0]);
  assert.deepEqual(end.evidence.blind.map(b => b.accepted), [1, 0, 0]);
  assert.equal(end.evidence.blockers.dismissed, 1);
});

test("R1-12: interrupted peer, adjudication and fresh replies survive a restart", async () => {
  const a = await start({ codex: [{ ...dissent, needs: ["trace"], residualRisks: ["lag"] }] }, {}, { maxRounds: 2 });
  await a.dispatch();
  const b = await start();
  await b.ready();
  const first = await b.fresh();
  assert.equal(first.status, "await_adjudication");
  assert.equal(first.ledger[0].description, "Missing rollback");
  assert.equal(first.needs[0].text, "trace");
  assert.equal(first.risks[0].text, "lag");
  await a.rule([dismiss("R1-1")], [{ id: "R1-k1", action: "blocker", reason: "too slow" }]);
  const c = await start({ codex: [], claude: [dissent] });
  await c.ready();
  assert.equal((await c.fresh()).status, "await_adjudication");
  const d = await start();
  await d.ready();
  const imported = await d.fresh();
  assert.ok(imported.ledger.some(e => e.description === "lag"));
  assert.ok(imported.ledger.some(e => e.source === "fresh:claude"));
  assert.equal((await d.rule()).error, "adjudication-incomplete");
});

test("R1-14: unrelated roots never exchange findings automatically", async () => {
  const a = await start({ codex: [dissent] });
  await a.dispatch();
  const prior = await a.rule([dismiss("R1-1")]);
  const root = path.join(cwd, "other");
  fs.mkdirSync(root);
  const b = await start(undefined, { cwd: root });
  assert.notEqual(b.initial.lineageId, a.initial.lineageId);
  assert.equal(b.initial.followUpOf, undefined);
  await b.ready();
  const end = await b.step("dispatch_fresh");
  assert.deepEqual(end.attempts, []);
  assert.deepEqual(end.ledger, []);
  const explicit = await start(undefined, { cwd: root, carry: prior.carry });
  assert.equal(explicit.initial.ledger[0].description, "Missing rollback");
});

test("R1-14: equivalent SSH and HTTPS remotes share project identity", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "policy");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("remote", "add", "origin", "git@EXAMPLE.org:owner/repo.git");
  const a = await start();
  const root = path.join(cwd, "clone");
  git("clone", "-q", ".", root);
  git("-C", root, "remote", "set-url", "origin", "https://user:secret@example.org/owner/repo/");
  assert.equal((await start(undefined, { cwd: root })).initial.lineageId, a.initial.lineageId);
  git("-C", root, "remote", "set-url", "origin", "https://example.org/owner/another");
  assert.notEqual((await start(undefined, { cwd: root })).initial.lineageId, a.initial.lineageId);
});

test("R1-12: a second finding from the same unfinished attempt still reopens review", async () => {
  const a = await start({ codex: [dissent, { ...agree("R1-1"), ...dissent, blockers: [blocker("Missing timeout")] }] }, {}, { maxRounds: 3 });
  await a.dispatch();
  const b = await start({ codex: [{}, agree("R1-1")], claude: [] });
  await b.ready();
  assert.equal((await b.fresh()).status, "await_adjudication");
  await b.rule([dismiss("R1-1")]);
  await a.rule([dismiss("R1-1")]);
  await a.revise("plan");
  await a.dispatch();
  await b.revise("plan");
  await b.dispatch();
  const more = await b.rule();
  assert.equal(more.status, "await_adjudication");
  assert.deepEqual(more.ledger.map(e => e.description), ["Missing rollback", "Missing timeout"]);
});

test("R1-8: joined approval requires clean discovery and a second objection ends review", async () => {
  const ack = agree("R1-1");
  const s = await start({ codex: [{}, ack], claude: [dissent, ack, dissent] });
  await s.ready();
  await s.fresh();
  await s.rule([{ id: "R1-1", action: "accept" }]);
  await s.revise("final proposal");
  const waiting = await s.ready();
  assert.equal(waiting.freshApproval, undefined);
  const end = await s.fresh();
  assert.match(s.calls.claude[1].prompt, /Missing rollback/);
  assert.match(s.calls.claude[2].prompt, /final proposal/);
  assert.doesNotMatch(s.calls.claude[2].prompt, /R1-1|Missing rollback|Earlier rounds|Engine .* diff/);
  assert.equal(end.status, "unresolved");
  assert.equal(end.stopReason, "fresh-reopened-twice");
  assert.equal(end.freshApproval, undefined);
  assert.equal(end.freshFailure.planVersion, 2);
  assert.ok(end.missing.includes("fresh-pass"));
  assert.ok(end.openBlockers.some(e => e.id === "R2-1"));
  assert.equal((await s.fresh()).error, "session-expired");
});

test("R1-8: a clean second fresh pass after a reopen converges without demanding a round-1 frame from the fresh reviewer", async () => {
  const ack = agree("R1-1");
  const s = await start({ codex: [{}, ack], claude: [dissent, ack, {}] });
  await s.ready();
  await s.fresh();
  await s.rule([{ id: "R1-1", action: "accept" }]);
  await s.revise("final proposal");
  await s.ready();
  const end = await s.fresh();
  assert.equal(end.status, "converged");
  assert.equal(end.freshApproval.planVersion, 2);
  assert.ok(!end.missing.includes("fresh-pass"));
  assert.ok(!end.missing.includes("independent-frame"), end.missing.join(","));
});

test("R1-11: a timeout before a known identity approves leaves no phantom dissent", async () => {
  const s = await start({ codex: [{ isError: true, errorKind: "timeout", message: "timeout" }, {}] }, {}, { maxRounds: 2 });
  await s.dispatch();
  assert.equal((await s.rule()).status, "await_revision");
  await s.revise();
  await s.ready();
  const end = await s.fresh();
  assert.deepEqual(end.voiceStates.map(v => v.identity), ["codex-model"]);
  assert.ok(end.failures.some(f => f.reason === "timeout"));
  assert.ok(!end.missing.includes("dissent"));
});

test("replies around the fresh review say that a file change ends the run", async () => {
  const warning = /do not change the reviewed files or commit: either ends the run/;
  for (const stage of ["await_fresh", "await_adjudication"]) {
    process.env.XDG_CACHE_HOME = fs.mkdtempSync(path.join(cwd, "attempt-"));
    const s = await start({ codex: [], claude: [dissent] }, { files: [{ path: "app" }], voices: ["codex"] }, { maxRounds: 3 });
    const out = stage === "await_fresh" ? await s.ready() : (await s.ready(), await s.fresh());
    assert.equal(out.status, stage);
    assert.match(out.note, warning);
    fs.appendFileSync(path.join(cwd, "app"), " changed");
    const end = stage === "await_fresh" ? await s.fresh() : await s.rule([dismiss(out.ledger[0].id)]);
    assert.equal(end.stopReason, "material-changed");
  }
});

test("sign-off explains every qualification code in action order", () => {
  const { reasons, explain } = require("../core/signoff-explain.js");
  const source = ["qualify", "consensus-loop"].map(f => fs.readFileSync(require.resolve("../core/" + f + ".js"), "utf8")).join("\n");
  const codes = [...source.matchAll(/missing\.push\(["']([^"']+)["']\)/g)].map(m => m[1]);
  assert.deepEqual(Object.keys(reasons).sort(), codes.sort());
  const owners = ["you", "host", "reviewer", "restart"];
  const order = explain(codes.reverse()).map(e => {
    assert.ok(e.what && e.next && owners.includes(e.who));
    return owners.indexOf(e.who);
  });
  assert.deepEqual(order, [...order].sort());
});

test("init offers a follow-up and only imports when requested", async () => {
  const a = await start({ codex: [dissent] });
  assert.equal(a.initial.followUpOf, undefined);
  await a.dispatch();
  const end = await a.rule([dismiss("R1-1")]);
  const summary = fs.readFileSync(end.summaryPath, "utf8");
  assert.match(summary, /UNRESOLVED[\s\S]*Missing rollback -> dismissed.*verified/);
  assert.match(end.finalReport, /\*\*Verifier\*\*: agrees, not signed off/);
  const record = summary.match(/^Verifier record: (.+)$/m)[1];
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).recordVersion, 1);
  const b = await start();
  assert.deepEqual(b.initial.followUpOf, { sessionId: a.initial.sessionId, endedAt: a.rows()[1].endedAt,
    outcome: "unresolved", openFindings: 1, carry: end.carry });
  assert.match(b.initial.followUpNotice, /continue: true/);
  assert.deepEqual(b.initial.ledger, []);
  const explicit = await start(undefined, { carry: b.initial.followUpOf.carry });
  const automatic = await start(undefined, { continue: true });
  assert.deepEqual(automatic.initial.ledger, explicit.initial.ledger);
  assert.deepEqual(automatic.initial.carriedLedger, explicit.initial.carriedLedger);
  assert.equal(automatic.initial.ledger[0].description, "Missing rollback");
  const fresh = await start(undefined, { continue: false });
  assert.equal(fresh.rows().at(-1).continue, false);
  assert.deepEqual(fresh.initial.ledger, []);
  assert.equal((await start(undefined, { decision: "Different?" })).initial.followUpOf, undefined);
  assert.equal((await start(undefined, { files: [{ path: "app" }] })).initial.followUpOf, undefined);
});

test("old registry rows give a notice and summary write failure leaves the result intact", async () => {
  const a = await start();
  fs.appendFileSync(path.join(a.dir, "attempts.jsonl"), JSON.stringify({ session: "old", endedAt: 1, status: "unresolved", open: [{ text: "legacy" }] }) + "\n");
  const b = await start({ codex: [dissent] }, { continue: true });
  assert.match(b.initial.followUpNotice, /original report/);
  assert.equal(b.initial.followUpOf, undefined);
  fs.mkdirSync(path.join(path.dirname(b.initial.scope.payloadPath), "summary.md"));
  await b.dispatch();
  const end = await b.rule([dismiss("R1-1")]);
  assert.equal(end.status, "unresolved");
  assert.equal(end.summaryPath, undefined);
  assert.match(end.finalReport, /Not signed off because/);
});

test("follow-up selection uses the latest end time and refuses ties", async () => {
  const a = await start({ codex: [dissent] });
  await a.dispatch();
  await a.rule([dismiss("R1-1")]);
  const b = await start({ codex: [dissent] });
  await b.dispatch();
  const latest = await b.rule([dismiss("R1-1")]);
  assert.equal((await start()).initial.followUpOf.carry, latest.carry);
  const [first, second] = b.rows().filter(r => r.status);
  fs.appendFileSync(path.join(b.dir, "attempts.jsonl"), JSON.stringify({ ...first, endedAt: second.endedAt }) + "\n");
  const tied = await start(undefined, { continue: true });
  assert.equal(tied.initial.followUpOf, undefined);
  assert.match(tied.initial.followUpNotice, /ended together/);
  assert.deepEqual(tied.initial.ledger, []);
});

test("a clean run has no offer, but an old empty list cannot rule out earlier rulings", async () => {
  const clean = await start();
  await clean.ready();
  await clean.fresh();
  const next = await start();
  assert.equal(next.initial.followUpOf, undefined);
  assert.equal(next.initial.followUpNotice, undefined);
  const old = { session: "legacy", endedAt: 1, status: "converged", open: [] };
  fs.appendFileSync(path.join(clean.dir, "attempts.jsonl"), JSON.stringify(old) + "\n");
  const after = await start();
  assert.equal(after.initial.followUpOf, undefined);
  assert.match(after.initial.followUpNotice, /original report/);
});
