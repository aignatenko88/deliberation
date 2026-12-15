"use strict";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { frameReply } = require("./_helpers.js");
const { buildServer } = require("../server/mcp/index.js");
const { CHECKLIST } = require("../core/review-schema.js");
const { qualify } = require("../core/qualify.js");
const { readSession } = require("../core/sessions.js");
const { canonical, digest, NAMESPACE } = require("../core/attest.js");

const principal = "owner@example.org";
const checksPath = ".github/consensus/checks.json";
const engine = "check:test";
const manual = "Rehearse rollback";
const hash = text => createHash("sha256").update(text).digest("hex");
const command = (code, opts = {}) => ({ description: "Test", argv: [process.execPath, "-e",
  "const print=(s,fd=1)=>require('fs').writeSync(fd,s+'\\n');" + code],
  passPatterns: ["^DONE$"], failPatterns: ["^FAIL"], ...opts });
const good = command("print('DONE')");
const config = (test = good) => ({ version: 1, checks: { test } });
const approval = { verdict: "APPROVE", blockers: [], notes: [], needs: [], assumptions: [], residualRisks: [], settled: [],
  challenge: "None after checking rollback.", frame: { ok: true, reason: "complete" },
  coverage: Object.fromEntries(CHECKLIST.map(key => [key, { status: "checked", detail: "checked " + key }])) };

let root, cwd, key, sessionsDir;
const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
  "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (file, content) => fs.writeFileSync(path.join(cwd, file), content);
function publish(file = config()) {
  if (file !== null) write(checksPath, typeof file === "string" ? file : JSON.stringify(file));
  git("add", "-f", ".");
  git("commit", "-qm", "fixture");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return git("rev-parse", "HEAD");
}
function env(t, name, value) {
  const old = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}
beforeEach(t => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "signoff-checks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ["XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) env(t, name, root);
  cwd = path.join(root, "repo");
  sessionsDir = path.join(root, "sessions");
  key = path.join(root, "key");
  fs.mkdirSync(path.join(cwd, ".github/consensus"), { recursive: true });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@example.org:owner/project.git");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  write("app", "first");
});
function enroll() {
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { stdio: "ignore" });
  write(".github/consensus/allowed_signers", principal + " " + fs.readFileSync(key + ".pub", "utf8"));
}
function sign({ payloadPath }) {
  execFileSync("ssh-keygen", ["-Y", "sign", "-n", NAMESPACE, "-f", key, payloadPath], { stdio: "ignore" });
  return { principal, signaturePath: payloadPath + ".sig" };
}
async function start(requiredChecks = [engine], init = {}, inspect = async () => {}) {
  const provider = { name: "codex", structuredReplies: true, health: async () => ({ ok: true }),
    capabilities: { walksFilesystem: true }, async ask(req) {
      if (req.framePass) return frameReply("codex", "known");
      await inspect();
      return { provider: "codex", ms: 1, identity: "known", isError: false, text: JSON.stringify(approval) };
    } };
  const srv = buildServer({ providers: [provider], sessionsDir,
    getConfig: () => ({ providers: {}, orientation: { enabled: false }, sessions: { persist: true },
      consensus: { quorumFloor: 1, qualifyQuorum: 1 } }) });
  let sessionId;
  async function step(action, args) {
    const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "consensus-step", arguments: { action, sessionId, ...args } } });
    return JSON.parse(res.result.content[0].text);
  }
  const initial = await step("init", { mode: "signoff", userRequest: "Review deployment", decision: "Deploy?",
    bar: "No data loss", prompt: "Deploy the change", requiredChecks, cwd, files: [{ path: "app" }], ...init });
  sessionId = initial.sessionId;
  async function dispatch() {
    assert.equal((await step("record_blind", { blindVerdict: "VERDICT: APPROVE" })).status, "await_peers");
    assert.equal((await step("dispatch_peers")).status, "await_adjudication");
  }
  async function converge() {
    await dispatch();
    assert.equal((await step("submit_adjudication", { verdict: "APPROVE", decisions: [] })).status, "await_fresh");
    const end = await step("dispatch_fresh");
    assert.equal(end.status, "converged");
    return end;
  }
  return { initial, step, dispatch, converge };
}

test("unknown engine check fails init and lists available ids", async () => {
  publish();
  const { initial } = await start(["check:missing"]);
  assert.equal(initial.error, "unknown-check");
  assert.match(initial.detail, /missing.*available ids: test/);
});

test("invalid checks.json disables the whole file and identifies the problem", async () => {
  const invalid = [
    ["{", /invalid .*checks.json/], [" ".repeat(65537), /64 KiB/],
    [{ ...config(), version: 2 }, /version/], [{ ...config(), extra: 1 }, /extra/],
    [{ version: 1, checks: { test: good, "Bad-id": good } }, /Bad-id/],
    ...Object.entries({ argv: [[], [""], ["x".repeat(513)], Array(33).fill("x"), [1]],
      timeoutSec: [0, 1.5, 3601], minMatches: [0, 1.5], description: [42], extra: [1],
      passPatterns: [[], ["["], [1]], failPatterns: [null, ["("]] }).flatMap(([field, values]) =>
      values.map(value => [{ version: 1, checks: { test: good, bad: { ...good, [field]: value } } }, new RegExp("bad\\." + field)])),
  ];
  for (const [file, message] of invalid) {
    publish(file);
    const { initial } = await start();
    assert.equal(initial.error, "unknown-check");
    assert.match(initial.detail, message);
  }
});

test("a working-tree checks.json cannot supply a missing remote check", async () => {
  publish(null);
  write(checksPath, JSON.stringify(config()));
  const { initial } = await start();
  assert.equal(initial.error, "unknown-check");
  assert.match(initial.detail, /test.*no checks file/);
});

test("a passing engine check binds the origin command, output digest and reviewed material", async () => {
  const definition = command("print(require('fs').readFileSync('app','utf8')); print('DONE',2)",
    { passPatterns: ["^first$", "^DONE$"] });
  const commit = publish(config(definition));
  write(checksPath, JSON.stringify(config(command("process.exit(1)"))));
  const { initial, step } = await start();
  const result = await step("run_checks", { cwd: root, argv: ["false"] });
  assert.ok(!result.missing.includes("checks-evidence"));
  assert.equal(result.checks[0].status, "passed");
  const [run] = result.results;
  assert.deepEqual(run.argv, definition.argv);
  assert.equal(run.id, "test");
  assert.equal(run.tail, "first\nDONE\n");
  assert.equal(run.outputDigest, hash(run.tail));
  assert.equal(run.checksSource, "owner/project@origin/main " + commit);
  assert.equal(run.materialHash, hash(JSON.stringify(initial.material)));
  assert.deepEqual([run.passed, run.exitCode, run.timedOut, run.signal], [true, 0, false, null]);
  assert.ok(run.durationMs >= 0 && Date.parse(run.ranAt));
});

for (const [name, definition, reason] of [
  ["exit zero without the pass pattern fails", command("print('skipped')"), "pass-pattern-missing"],
  ["every pass pattern must reach minMatches", command("print('DONE\\nDONE\\nOK')",
    { passPatterns: ["^DONE$", "^OK$"], minMatches: 2 }), "pass-pattern-missing"],
  ["a fail pattern on stderr overrides a pass", command("print('DONE');print('FAIL',2)"), "fail-pattern"],
  ["a nonzero exit overrides a pass", command("print('DONE');process.exitCode=7"), "exit-code-7"],
  ["a timed out check fails even after printing success", command("print('DONE');setTimeout(()=>{},10000)", { timeoutSec: 1 }), "timeout"],
  ["a check changing reviewed material fails", command("require('fs').writeFileSync('app','other');print('DONE')"), "material-changed"],
]) {
  test(name, async () => {
    publish(config(definition));
    const { step } = await start();
    const result = await step("run_checks");
    const [run] = result.results;
    assert.equal(run.passed, false);
    assert.equal(run.reason, reason);
    assert.equal(run.timedOut, reason === "timeout");
    assert.equal(result.checks[0].status, "failed");
    assert.ok(result.missing.includes("checks-evidence"));
  });
}

test("checks filter secret environment variables and scrub the output tail", async t => {
  const names = ["A_KEY", "a_tokens", "A_SECRET", "PASSWORD", "MYCREDENTIALS", "AWS_REGION", "GH_USER", "GITHUB_ACTOR",
    "OPENAI_HOST", "ANTHROPIC", "GEMINI_BIN", "GOOGLE_REGION", "XAI_ENDPOINT", "OPENROUTER_MODEL"];
  for (const name of names) env(t, name, "forbidden");
  const secret = "sk-" + "A".repeat(30);
  publish(config(command(`print('a'.repeat(4010));print(JSON.stringify(Object.fromEntries(${JSON.stringify([...names, "XDG_CACHE_HOME"])}.map(k=>[k,process.env[k]]))));print('${secret}');print('DONE')`)));
  const { step } = await start();
  const { results: [run] } = await step("run_checks");
  assert.equal(run.passed, true);
  assert.equal(run.tail.length, 4000);
  const seen = JSON.parse(run.tail.split("\n")[1]);
  assert.deepEqual(Object.keys(seen), ["XDG_CACHE_HOME"]);
  assert.notEqual(seen.XDG_CACHE_HOME, root);
  assert.ok(seen.XDG_CACHE_HOME.startsWith(path.join(require("node:os").tmpdir(), "deliberation-check-")));
  assert.ok(!fs.existsSync(seen.XDG_CACHE_HOME));
  assert.ok(!run.tail.includes(secret));
  assert.match(run.tail, /REDACTED/);
});

test("a material revision makes engine and manual evidence stale", async () => {
  enroll();
  publish();
  const s = await start([engine, manual]);
  const request = await s.step("attest_check", { check: manual, evidence: "Rolled back" });
  await s.step("attest_check", { check: manual, ...sign(request) });
  assert.ok(!(await s.step("run_checks")).missing.includes("checks-evidence"));
  await s.dispatch();
  assert.equal((await s.step("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [] })).status, "await_revision");
  write("app", "updated");
  assert.equal((await s.step("submit_revision", { revisedPlan: "Deploy updated app" })).status, "await_blind");
  const end = await s.converge();
  assert.deepEqual(end.checks.map(c => c.status), ["stale", "stale"]);
  assert.ok(end.missing.includes("checks-evidence"));
  assert.match(end.finalReport, /out of date: the material changed after it ran/);
  assert.deepEqual((await s.step("run_checks")).checks.map(c => c.status), ["passed", "stale"]);
});

test("manual evidence verifies the pending payload with the enrolled origin key", async () => {
  enroll();
  publish();
  write(".github/consensus/allowed_signers", "");
  const { initial, step } = await start([manual, "__proto__"]);
  const { sessionId, lineageId, material } = initial;
  const evidence = "Restored backup in 3 minutes.";
  const request = await step("attest_check", { check: manual, evidence });
  const payload = { kind: "check-evidence", version: 1, sessionId, check: manual, evidence,
    planVersion: 1, planHash: hash("Deploy the change"), materialHash: hash(JSON.stringify(material)), lineageId };
  assert.equal(fs.readFileSync(request.payloadPath, "utf8"), canonical(payload));
  assert.equal(request.digest, digest(payload));
  assert.match(request.command, /sign --kind check-evidence --payload/);
  const other = await step("attest_check", { check: "__proto__", evidence });
  assert.notEqual(other.payloadPath, request.payloadPath);
  const signed = sign(request);
  assert.equal((await step("attest_check", { check: "__proto__", ...signed })).error, "signature-invalid");
  const verified = await step("attest_check", { check: manual, evidence: "altered", ...signed });
  assert.equal(verified.attestation.evidence, evidence);
  assert.equal(verified.attestation.signature.digest, request.digest);
  assert.equal(verified.attestation.signature.signersSource, "owner/project@origin/main");
  assert.deepEqual(verified.checks.map(c => c.status), ["attested", "needs-attestation"]);
  assert.ok(!(await step("attest_check", { check: "__proto__", ...sign(other) })).missing.includes("checks-evidence"));
});

test("manual signing requires an exact frame entry and bounded evidence", async () => {
  publish(null);
  const { step } = await start([manual]);
  assert.equal((await step("attest_check", { check: manual + " ", evidence: "ok" })).error, "unknown-check");
  for (const evidence of [undefined, "", "  ", "x".repeat(8001)]) {
    assert.equal((await step("attest_check", { check: manual, evidence })).error, "evidence-invalid");
  }
  assert.ok((await step("attest_check", { check: manual, evidence: "x".repeat(8000) })).command);
});

test("engine checks cannot be attested", async () => {
  publish();
  const { step } = await start();
  assert.equal((await step("attest_check", { check: engine, evidence: "Done" })).error, "engine-check");
});

test("run_checks skips manual entries and requests attestation", async () => {
  publish(null);
  const { step } = await start([manual]);
  const reply = await step("run_checks");
  assert.deepEqual(reply.results, []);
  assert.deepEqual(reply.needsAttestation, [manual]);
  assert.ok(reply.missing.includes("checks-evidence"));
});

test("check actions refuse advisory mode and in-flight dispatch", async () => {
  publish();
  const advisory = await start([], { mode: "advisory" });
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const s = await start([engine, manual], {}, async () => { entered(); await blocked; });
  const dispatch = s.dispatch();
  await waiting;
  try {
    for (const action of ["run_checks", "attest_check"]) {
      assert.equal((await advisory.step(action)).error, "unknown action: " + action);
      assert.equal((await s.step(action)).error, "dispatch-in-flight");
    }
  } finally { release(); await dispatch; }
});

test("R1-17: a converged review signs off only with current checks and a failed rerun revokes it", async () => {
  enroll();
  const target = publish(config(command("print(require('fs').existsSync('fail') ? 'FAIL' : 'DONE')")));
  write("app", "updated");
  git("add", "app");
  git("commit", "-qm", "change");
  const s = await start([engine, manual], { diff: { target, head: "HEAD" } });
  await s.step("confirm_scope", sign(s.initial.scope));
  const end = await s.converge();
  assert.deepEqual(end.missing, ["checks-evidence"]);
  assert.equal(end.signedOff, false);
  assert.match(end.finalReport, /check:test: not run/);
  assert.match(end.finalReport, /Rehearse rollback: needs signed evidence/);
  const partial = await s.step("run_checks");
  assert.equal(partial.signedOff, false);
  assert.match(partial.finalReport, /passed \(run by the engine, \d+ ms, owner\/project@origin\/main /);
  assert.ok(partial.finalReport.endsWith("Still required before the step: " + manual));
  const request = await s.step("attest_check", { check: manual, evidence: "Restored the backup" });
  const complete = await s.step("attest_check", { check: manual, ...sign(request) });
  assert.equal(complete.signedOff, true);
  assert.deepEqual(complete.missing, []);
  assert.match(complete.finalReport, /attested by owner@example.org, software key — evidence supplied by the user, not run by the engine/);
  assert.doesNotMatch(complete.finalReport, /Still required before the step/);
  assert.ok(fs.existsSync(complete.receipt.payloadPath));
  const saved = () => readSession(end.sessionId, { dir: sessionsDir });
  assert.equal(saved().signedOff, true);
  assert.deepEqual(saved().checks, complete.checks);
  write("fail", "yes");
  const rerun = await s.step("run_checks");
  assert.equal(rerun.signedOff, false);
  assert.deepEqual(rerun.missing, ["checks-evidence"]);
  assert.match(rerun.finalReport, /failed: fail-pattern/);
  assert.ok(!rerun.receipt);
  assert.equal(fs.existsSync(complete.receipt.payloadPath), false);
  assert.equal(saved().signedOff, false);
  assert.equal(fs.readdirSync(sessionsDir).length, 1);
});

test("R1-17: stale manual evidence removes the receipt and updates the saved qualification", async () => {
  enroll();
  publish();
  const s = await start([manual], { diff: { target: "origin/main", head: "HEAD" } });
  await s.step("confirm_scope", sign(s.initial.scope));
  await s.converge();
  const request = await s.step("attest_check", { check: manual, evidence: "Restored backup" });
  const complete = await s.step("attest_check", { check: manual, ...sign(request) });
  assert.ok(fs.existsSync(complete.receipt.payloadPath));
  write("app", "changed");
  const stale = await s.step("attest_check", { check: manual, evidence: "Retry" });
  assert.equal(stale.error, "material-changed");
  assert.equal(fs.existsSync(complete.receipt.payloadPath), false);
  assert.equal(readSession(complete.sessionId, { dir: sessionsDir }).signedOff, false);
});

test("run_checks uses literal arguments in order and continues after a launch failure", async () => {
  const literal = "$(echo shell)";
  const first = command("print(process.argv[1]);print(process.argv[1])", { minMatches: 2, passPatterns: ["^\\$\\(echo shell\\)$"] });
  first.argv.push(literal);
  publish({ version: 1, checks: { first, missing: { ...good, argv: [path.join(root, "no-such-program")] }, test: good } });
  const { step } = await start(["check:missing", "check:first", engine]);
  const result = await step("run_checks");
  assert.deepEqual(result.results.map(r => r.id), ["missing", "first", "test"]);
  assert.deepEqual(result.checks.map(c => c.status), ["failed", "passed", "passed"]);
  assert.equal(result.results[0].reason, "ENOENT");
  assert.equal(result.results[1].tail, literal + "\n" + literal + "\n");
  assert.ok(result.missing.includes("checks-evidence"));
});

test("a late scope signature cannot certify material changed after a passing check", async () => {
  enroll();
  publish();
  const s = await start();
  await s.converge();
  assert.deepEqual((await s.step("run_checks")).missing, ["scope-signature"]);
  write("app", "changed");
  const late = await s.step("confirm_scope", sign(s.initial.scope));
  assert.equal(late.signedOff, false);
  assert.equal(late.checks[0].status, "stale");
  assert.ok(late.missing.includes("material") && late.missing.includes("checks-evidence"));
});

test("check actions remain available on an unresolved review without reopening it", async () => {
  publish();
  const s = await start([engine, manual]);
  await s.dispatch();
  write("app", "changed");
  const end = await s.step("submit_adjudication", { verdict: "APPROVE", decisions: [] });
  assert.equal(end.status, "unresolved");
  const runs = await s.step("run_checks");
  assert.equal(runs.results[0].passed, true);
  assert.equal(runs.status, "unresolved");
  assert.equal(runs.signedOff, false);
  assert.ok((await s.step("attest_check", { check: manual, evidence: "Done" })).command);
  assert.equal((await s.step("dispatch_peers")).error, "session-expired");
});

test("a timeout kills the check's child processes too", { skip: process.platform === "win32" }, async t => {
  const marker = path.join(root, "orphan-ran");
  env(t, "ORPHAN_MARKER", marker);
  const child = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>require(\\'fs\\').writeFileSync(process.env.ORPHAN_MARKER,\\'x\\'),2500)'],{stdio:'ignore'});";
  publish(config(command(child + "print('DONE');setTimeout(()=>{},10000)", { timeoutSec: 1 })));
  const { step } = await start();
  const { results: [run] } = await step("run_checks");
  assert.equal(run.reason, "timeout");
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.ok(!fs.existsSync(marker));
});

test("R1-13: late evidence reconciles a newer attempt before issuing a receipt", async () => {
  enroll();
  const target = publish();
  const init = { diff: { target, head: "HEAD" } };
  const a = await start([engine], init);
  await a.step("confirm_scope", sign(a.initial.scope));
  const end = await a.converge();
  const b = await start([engine], init);
  await b.step("record_blind", { blindVerdict: "VERDICT: REQUEST_CHANGES\n- [ops] Missing rollback" });
  await b.step("dispatch_peers");
  write("app", "edited");
  assert.equal((await b.step("submit_adjudication", { verdict: "APPROVE" })).status, "unresolved");
  write("app", "first");
  const late = await a.step("run_checks");
  assert.equal(late.signedOff, false);
  assert.equal(late.status, "await_adjudication");
  assert.equal(late.ledger[0].description, "Missing rollback");
  assert.ok(late.attempts.some(row => row.session === b.initial.sessionId));
  assert.ok(!late.receipt);
  assert.equal(readSession(end.sessionId, { dir: sessionsDir }).signedOff, false);
  assert.equal((await a.step("submit_adjudication", { verdict: "APPROVE" })).error, "adjudication-incomplete");
});

test("R2-7: session-get binds sign-off to the revised plan and version", async () => {
  enroll();
  publish();
  const s = await start();
  await s.dispatch();
  await s.step("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [] });
  const revisedPlan = "Deploy with rollback";
  await s.step("submit_revision", { revisedPlan });
  const end = await s.converge();
  await s.step("confirm_scope", sign(s.initial.scope));
  assert.equal((await s.step("run_checks")).signedOff, true);
  const srv = buildServer({ providers: [], sessionsDir, getConfig: () => ({ sessions: { persist: true } }) });
  const result = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "session-get", arguments: { sessionId: end.sessionId } } });
  const { session } = JSON.parse(result.result.content[0].text);
  assert.equal(session.signedOff, true);
  assert.equal(session.question, "Deploy the change");
  assert.equal(session.finalPlan, revisedPlan);
  assert.equal(session.planVersion, 2);
  assert.equal(session.finalPlanHash, hash(revisedPlan));
});

test("R1-6: plan-only revisions invalidate manual and engine evidence", async () => {
  enroll();
  publish();
  const s = await start([engine, manual]);
  await s.step("confirm_scope", sign(s.initial.scope));
  const request = await s.step("attest_check", { check: manual, evidence: "Rolled back" });
  const { attestation } = await s.step("attest_check", { check: manual, ...sign(request) });
  const before = await s.step("run_checks");
  assert.deepEqual(before.checks.map(c => c.status), ["passed", "attested"]);
  const state = { ...s.initial, currentPlan: "Deploy the change", planVersion: 1, loopSessionId: s.initial.sessionId,
    checkRuns: before.results, checkAttestations: { [manual]: attestation } };
  assert.deepEqual(qualify(state).checks, before.checks);
  for (const patch of [{ planVersion: 2 }, { currentPlan: "Deploy  the change" }]) {
    assert.deepEqual(qualify({ ...state, ...patch }).checks.map(c => c.status), ["stale-plan", "stale-plan"]);
  }
  await s.dispatch();
  await s.step("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [] });
  await s.step("submit_revision", { revisedPlan: "Deploy to TenantA" });
  const end = await s.converge();
  assert.deepEqual(end.checks.map(c => c.status), ["stale-plan", "stale-plan"]);
  assert.equal(end.signedOff, false);
  assert.ok(end.missing.includes("checks-evidence"));
  const rerun = await s.step("run_checks");
  assert.equal(rerun.results[0].planVersion, 2);
  assert.equal(rerun.results[0].planHash, hash("Deploy to TenantA"));
  const next = await s.step("attest_check", { check: manual, evidence: "Rolled back" });
  assert.notEqual(next.digest, request.digest);
  assert.equal((await s.step("attest_check", { check: manual, ...sign(next) })).signedOff, true);
});

test("R2-6: rerunning checks on changed material revokes agreement", async () => {
  publish();
  const s = await start();
  const end = await s.converge();
  write("app", "changed");
  for (let i = 0; i < 2; i++) {
    const reply = await s.step("run_checks");
    assert.deepEqual(reply.changedPaths, ["app"]);
    assert.equal(reply.converged, false);
    assert.equal(reply.convergedOnEarlierMaterial, true);
    assert.equal(reply.signedOff, false);
    assert.equal(reply.status, "unresolved");
    assert.equal(reply.confidence, "none");
    assert.equal(reply.progress.step, "unresolved");
    assert.match(reply.progressLine, /material changed.*new review/i);
    assert.doesNotMatch(reply.progressLine, /agree/i);
    assert.match(reply.finalReport, /Outcome\*\*: UNRESOLVED/);
    assert.equal(readSession(end.sessionId, { dir: sessionsDir }).converged, false);
  }
});

test("R2-11: software signatures leave passphrase protection unverified", async () => {
  enroll();
  publish();
  const s = await start();
  await s.step("confirm_scope", sign(s.initial.scope));
  const end = await s.converge();
  assert.match(end.finalReport, /signed with a software key,/);
  assert.doesNotMatch(end.finalReport, /\(passphrase\)/);
  assert.match(end.finalReport, /passphrase protection.*unverified/i);
});
