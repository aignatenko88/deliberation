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
const statsFile = () => path.join(root, "stats", "runs.jsonl");

async function start(requiredChecks = [engine], init = {}, inspect = async () => {}, consensus = {}, journal = undefined) {
  const provider = { name: "codex", structuredReplies: true, health: async () => ({ ok: true }),
    capabilities: { walksFilesystem: true }, async ask(req) {
      if (req.framePass) return frameReply("codex", "known");
      const review = await inspect();
      return { provider: "codex", ms: 1, identity: "known", isError: false, text: JSON.stringify(review ?? approval) };
    } };
  const srv = buildServer({ providers: [provider], sessionsDir, journal, statsFile: statsFile(),
    getConfig: () => ({ providers: {}, orientation: { enabled: false }, sessions: { persist: true }, stats: { enabled: true, askRating: true },
      consensus: { quorumFloor: 1, qualifyQuorum: 1, ...consensus } }) });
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
  enroll();
  const definition = command("print(require('fs').readFileSync('app','utf8')); print('DONE',2)",
    { passPatterns: ["^first$", "^DONE$"] });
  const commit = publish(config(definition));
  write(checksPath, JSON.stringify(config(command("process.exit(1)"))));
  const { initial, step, converge } = await start();
  await converge();
  const result = await authorized(step, { cwd: root, argv: ["false"] });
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
    enroll();
    publish(config(definition));
    const { step, converge } = await start();
    await converge();
    const result = await authorized(step);
    const [run] = result.results;
    assert.equal(run.passed, false);
    assert.equal(run.reason, reason);
    assert.equal(run.timedOut, reason === "timeout");
    assert.equal(result.checks[0].status, "failed");
    assert.ok(result.missing.includes("checks-evidence"));
  });
}

test("checks filter secret environment variables and scrub the output tail", async t => {
  enroll();
  const names = ["A_KEY", "a_tokens", "A_SECRET", "PASSWORD", "MYCREDENTIALS", "AWS_REGION", "GH_USER", "GITHUB_ACTOR",
    "OPENAI_HOST", "ANTHROPIC", "GEMINI_BIN", "GOOGLE_REGION", "XAI_ENDPOINT", "OPENROUTER_MODEL"];
  for (const name of names) env(t, name, "forbidden");
  const secret = "sk-" + "A".repeat(30);
  publish(config(command(`print('a'.repeat(4010));print(JSON.stringify(Object.fromEntries(${JSON.stringify([...names, "XDG_CACHE_HOME"])}.map(k=>[k,process.env[k]]))));print('${secret}');print('DONE')`)));
  const { step, converge } = await start();
  await converge();
  const { results: [run] } = await authorized(step);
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
  assert.equal((await s.step("run_checks")).error, "checks-before-agreement");
  await s.dispatch();
  assert.equal((await s.step("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [] })).status, "await_revision");
  write("app", "updated");
  assert.equal((await s.step("submit_revision", { revisedPlan: "Deploy updated app" })).status, "await_blind");
  await s.converge();
  assert.deepEqual((await authorized(s.step)).checks.map(c => c.status), ["passed", "stale"]);
  const revised = await s.step("attest_check", { check: manual, evidence: "Rolled back again" });
  await s.step("attest_check", { check: manual, ...sign(revised) });
  assert.ok(!(await authorized(s.step)).missing.includes("checks-evidence"));
  write("app", "changed again");
  const end = await s.step("confirm_scope", sign(s.initial.scope));
  assert.deepEqual(end.checks.map(c => c.status), ["stale", "stale"]);
  assert.ok(end.missing.includes("checks-evidence"));
  assert.match(end.finalReport, /out of date: the material changed after it ran/);
  assert.equal((await s.step("run_checks")).error, "checks-tree-mismatch");
});

test("manual evidence verifies the pending payload with the enrolled origin key", async () => {
  enroll();
  publish();
  write(".github/consensus/allowed_signers", "");
  const { initial, step } = await start([manual, "__proto__"]);
  const { sessionId, lineageId, material } = initial;
  const evidence = "Restored backup in 3 minutes.";
  const request = await step("attest_check", { check: manual, evidence });
  const payload = { kind: "check-evidence", version: 1, sessionId, check: manual, evidence, tree: git("rev-parse", "HEAD^{tree}"),
    planVersion: 1, planHash: hash("Deploy the change"), materialHash: hash(JSON.stringify(material)), policyCommit: initial.policy.commit, lineageId };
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
  const { step, converge } = await start([manual]);
  await converge();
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

test("a sign-off whose reviewer framed the question but never reviewed is not rated", async () => {
  enroll();
  publish();
  const s = await start([manual], {}, async () => { throw new Error("no answer"); }, { maxRounds: 1 });
  await s.step("record_blind", { blindVerdict: "VERDICT: APPROVE" });
  let end = await s.step("dispatch_peers");
  if (!end.finalReport) end = await s.step("submit_adjudication", { verdict: "APPROVE", decisions: [] });
  assert.ok(end.finalReport, JSON.stringify(end).slice(0, 300));
  assert.equal(end.askRating, undefined);
});

test("R1-17: a converged review signs off only with current checks and a failed rerun revokes it", async () => {
  enroll();
  const target = publish(config(command(`print(require('fs').existsSync(${JSON.stringify(path.join(cwd, "fail"))}) ? 'FAIL' : 'DONE')`)));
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
  const summary = () => fs.readFileSync(end.summaryPath, "utf8");
  assert.equal(fs.statSync(end.summaryPath).mode & 0o777, 0o600);
  assert.match(summary(), /^Time: \d+(ms|s|m \d\ds)\. Reviewer cost/m);
  assert.equal(path.dirname(end.summaryPath), path.dirname(s.initial.scope.payloadPath));
  assert.deepEqual(end.notSignedOff.map(x => x.code), ["checks-evidence"]);
  assert.match(summary(), /Deploy\?[\s\S]*CONVERGED[\s\S]*Not signed off because[\s\S]*Next: .*\n  - check:test: not run/);
  assert.ok(summary().split("\n").length < 60);
  const partial = await authorized(s.step);
  assert.deepEqual([typeof end.askRating, partial.askRating], ["string", undefined], "the user is asked once, also when the run goes on");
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
  assert.deepEqual(complete.notSignedOff, []);
  assert.equal(complete.summaryPath, end.summaryPath);
  assert.doesNotMatch(summary(), /Not signed off because/);
  for (const value of ["CONVERGED (signed off)", "Time:", "Reviewer cost:", s.initial.scope.payloadPath, complete.receipt.payloadPath, path.join(sessionsDir, end.sessionId + ".json")]) assert.ok(summary().includes(value), value);
  const saved = () => readSession(end.sessionId, { dir: sessionsDir });
  assert.equal(saved().signedOff, true);
  assert.deepEqual(saved().checks, complete.checks);
  write("fail", "yes");
  const rerun = await authorized(s.step);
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
  enroll();
  const literal = "$(echo shell)";
  const first = command("print(process.argv[1]);print(process.argv[1])", { minMatches: 2, passPatterns: ["^\\$\\(echo shell\\)$"] });
  first.argv.push(literal);
  publish({ version: 1, checks: { first, missing: { ...good, argv: [path.join(root, "no-such-program")] }, test: good } });
  const { step, converge } = await start(["check:missing", "check:first", engine]);
  await converge();
  const result = await authorized(step);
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
  assert.deepEqual((await authorized(s.step)).missing, ["scope-signature"]);
  write("app", "changed");
  const late = await s.step("confirm_scope", sign(s.initial.scope));
  assert.equal(late.signedOff, false);
  assert.equal(late.checks[0].status, "stale");
  assert.ok(late.missing.includes("material") && late.missing.includes("checks-evidence"));
});

test("only manual checks remain available on an unresolved review without reopening it", async () => {
  publish();
  const s = await start([engine, manual]);
  await s.dispatch();
  write("app", "changed");
  const end = await s.step("submit_adjudication", { verdict: "APPROVE", decisions: [] });
  assert.equal(end.status, "unresolved");
  const runs = await s.step("run_checks");
  assert.equal(runs.error, "checks-before-agreement");
  assert.equal(runs.status, "unresolved");
  assert.equal(runs.signedOff, false);
  assert.ok((await s.step("attest_check", { check: manual, evidence: "Done" })).command);
  assert.equal((await s.step("dispatch_peers")).error, "session-expired");
});

test("a timeout kills the check's child processes too", { skip: process.platform === "win32" }, async () => {
  enroll();
  const marker = path.join(root, "orphan-ran");
  const orphan = `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'x'),2500)`;
  const child = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(orphan)}],{stdio:'ignore'});`;
  publish(config(command(child + "print('DONE');setTimeout(()=>{},10000)", { timeoutSec: 1 })));
  const { step, converge } = await start();
  await converge();
  const { results: [run] } = await authorized(step);
  assert.equal(run.reason, "timeout");
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.ok(!fs.existsSync(marker));
});

async function authorized(step, args) {
  let reply = await step("run_checks", args);
  assert.match(reply.command, /sign --kind check-run /, reply.detail);
  while (reply.command) reply = await step("run_checks", { ...args, ...sign(reply) });
  return reply;
}

test("R1-2: a missing remote HEAD never selects an obsolete master", async () => {
  publish();
  git("update-ref", "refs/remotes/origin/master", "HEAD");
  git("symbolic-ref", "-d", "refs/remotes/origin/HEAD");
  const { initial } = await start();
  assert.equal(initial.error, "policy-ref-missing");
  assert.match(initial.detail, /git remote set-head origin -a/);
});

test("R2-3: two remotes require an owner choice even with valid origin policy", async () => {
  enroll();
  publish();
  git("remote", "add", "fork", "git@example.org:fork/project.git");
  for (const check of [engine, manual]) {
    const { initial } = await start([check], { policyRemote: "origin" });
    assert.equal(initial.error, "policy-remote-ambiguous");
    assert.match(initial.detail, /fork.*origin.*consensus.policyRemote/);
  }
});

test("R1-22: fork checks and signers share the configured commit", async () => {
  const upstream = publish(null);
  enroll();
  const commit = publish();
  git("update-ref", "refs/remotes/origin/main", upstream);
  git("remote", "add", "fork", "git@example.org:fork/project.git");
  git("update-ref", "refs/remotes/fork/release", commit);
  git("symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/release");
  const { resolved } = require("../server/openrouter/config.js").validateConfig({ version: 1, consensus: { policyRemote: "fork" } });
  const s = await start([engine], { diff: { target: upstream, head: commit } }, undefined, resolved.consensus);
  assert.deepEqual(s.initial.policy, { repository: "fork/project", remote: "fork", ref: "fork/release", commit });
  const confirmed = await s.step("confirm_scope", sign(s.initial.scope));
  assert.equal(confirmed.scopeSignature.signersSource, "fork/project@fork/release");
  await s.converge();
  const result = await authorized(s.step);
  assert.equal(result.results[0].checksSource, "fork/project@fork/release " + commit);
  assert.equal(JSON.parse(fs.readFileSync(result.receipt.payloadPath)).repo, "fork/project");
  const { initial } = await start([engine], {}, undefined, { policyRemote: "origin" });
  assert.match(initial.detail, /no checks file.*origin\/main/);
});

test("R1-3: execution requires convergence and a clean environment", async t => {
  enroll();
  for (const name of ["SSH_AUTH_SOCK", "GPG_AGENT_INFO", "PRIVATE_VALUE"]) env(t, name, "forbidden");
  publish(config(command("print(JSON.stringify(process.env));print('DONE')")));
  const s = await start();
  assert.equal((await s.step("run_checks")).error, "checks-before-agreement");
  await s.converge();
  const { results: [run] } = await authorized(s.step);
  const child = JSON.parse(run.tail.split("\n")[0]);
  assert.notEqual(child.HOME, os.homedir());
  assert.ok(child.XDG_CONFIG_HOME.startsWith(child.HOME));
  assert.doesNotMatch(run.tail, /forbidden/);
});

test("R2-4: execution needs a fresh signature over the exact command and tree", async () => {
  enroll();
  const marker = path.join(root, "ran");
  const check = command(`require('fs').appendFileSync(${JSON.stringify(marker)},'x');print('DONE')`);
  const commit = publish(config(check));
  const s = await start();
  await s.converge();
  const request = await s.step("run_checks");
  assert.equal(fs.existsSync(marker), false);
  const payload = JSON.parse(fs.readFileSync(request.payloadPath));
  assert.deepEqual(payload.argv, check.argv);
  assert.equal(payload.kind, "check-run");
  assert.equal(payload.policyCommit, commit);
  assert.equal(payload.sessionId, s.initial.sessionId);
  assert.equal(payload.check, "test");
  assert.equal(payload.planVersion, 1);
  assert.equal(payload.planHash, hash("Deploy the change"));
  assert.equal(payload.materialHash, hash(JSON.stringify(s.initial.material)));
  assert.ok(payload.tree);
  const wrong = path.join(root, "wrong");
  fs.writeFileSync(wrong, canonical({ ...payload, tree: "other" }));
  assert.equal((await s.step("run_checks", sign({ payloadPath: wrong }))).error, "signature-invalid");
  assert.equal(fs.existsSync(marker), false);
  const args = sign(request);
  assert.equal((await s.step("run_checks", args)).results[0].passed, true);
  assert.ok((await s.step("run_checks", args)).error);
  assert.equal(fs.readFileSync(marker, "utf8"), "x");
});

test("R1-4: export uses diff head plus reviewed bytes and linked dependencies", async () => {
  enroll();
  write("version", "A");
  const target = publish(config(command("const fs=require('fs'); for(const f of ['version','app','node_modules/dep'])print(fs.readFileSync(f,'utf8')); print(process.cwd());print('DONE')")));
  write("version", "B");
  git("commit", "-qam", "B");
  const head = git("rev-parse", "HEAD");
  git("switch", "--detach", target);
  write("app", "overlay");
  fs.mkdirSync(path.join(cwd, "node_modules"));
  write("node_modules/dep", "linked");
  const s = await start([engine], { diff: { target, head } });
  await s.converge();
  const { results: [run] } = await authorized(s.step);
  assert.match(run.tail, /^B\noverlay\nlinked\n/);
  assert.notEqual(run.tail.split("\n")[3], cwd);
  assert.equal(fs.existsSync(run.tail.split("\n")[3]), false);
});

test("R1-5: policy rotation invalidates engine and manual evidence on late confirmation", async () => {
  enroll();
  const commit = publish();
  const s = await start([engine, manual]);
  await s.converge();
  const request = await s.step("attest_check", { check: manual, evidence: "Restored" });
  const accepted = await s.step("attest_check", { check: manual, ...sign(request) });
  const ran = await authorized(s.step);
  assert.equal(accepted.attestation.policyCommit, commit);
  assert.equal(ran.results[0].policyCommit, commit);
  write(".github/consensus/allowed_signers", "");
  const next = publish(config(command("print('FAIL')")));
  git("switch", "--detach", commit);
  assert.notEqual(next, commit);
  const late = await s.step("confirm_scope", sign(s.initial.scope));
  assert.equal(late.signedOff, false);
  assert.deepEqual(late.checks.map(c => c.status), ["stale-policy", "stale-policy"]);
  assert.ok(late.missing.includes("checks-evidence"));
});

test("R1-2: a remote HEAD cannot delegate trust to another remote", async () => {
  publish();
  git("remote", "add", "fork", "git@example.org:fork/project.git");
  git("symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/origin/main");
  const { initial } = await start([engine], {}, undefined, { policyRemote: "fork" });
  assert.equal(initial.error, "policy-ref-missing");
  assert.match(initial.detail, /refs\/remotes\/fork\/HEAD/);
});

test("R1-5: changing only the remote host invalidates a pending execution", async () => {
  enroll();
  publish();
  const s = await start();
  await s.converge();
  const request = await s.step("run_checks");
  git("remote", "set-url", "origin", "git@other.example:owner/project.git");
  assert.equal((await s.step("run_checks", sign(request))).error, "stale-policy");
});

test("R1-4: changing an overlay after authorization prevents execution", async () => {
  enroll();
  publish();
  const s = await start();
  await s.converge();
  const args = sign(await s.step("run_checks"));
  write("app", "different");
  assert.equal((await s.step("run_checks", args)).error, "checks-tree-mismatch");
});

test("R1-4: a subdirectory overlay lands in the signed Git tree", async () => {
  enroll();
  fs.mkdirSync(path.join(cwd, "pkg"));
  write("pkg/app", "before");
  publish(config(command("print(require('fs').readFileSync('app','utf8'));print('DONE')")));
  write("pkg/app", "after");
  const s = await start([engine], { cwd: path.join(cwd, "pkg") });
  await s.converge();
  const request = await s.step("run_checks");
  assert.ok(request.command, request.detail);
  git("add", "pkg/app");
  assert.equal(request.payload.tree, git("write-tree"));
  assert.equal((await s.step("run_checks", sign(request))).results[0].tail, "after\nDONE\n");
});

test("policy preferences select the first present remote or the sole remote", async () => {
  publish();
  const select = async policyRemote => {
    const { resolved } = require("../server/openrouter/config.js").validateConfig({ version: 1, consensus: { policyRemote } });
    return (await start([engine], {}, undefined, resolved.consensus)).initial;
  };
  assert.equal((await select("fork")).policy.remote, "origin");
  assert.equal((await select(["fork", "other"])).policy.remote, "origin");
  git("remote", "add", "fork", "git@example.org:fork/project.git");
  const ambiguous = await select(["other", "upstream"]);
  assert.equal(ambiguous.error, "policy-remote-ambiguous");
  assert.match(ambiguous.detail, /fork.*origin.*other.*upstream/);
  assert.equal((await select(["fork", "origin"])).error, "policy-ref-missing");
  git("update-ref", "refs/remotes/fork/main", "HEAD");
  git("symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/main");
  assert.equal((await select(["other", "origin", "fork"])).policy.remote, "origin");
  assert.equal((await select(["fork", "origin"])).policy.remote, "fork");
});

function signerCheckout() {
  enroll();
  const commit = publish(config(command("print('FAIL')")));
  const repo = path.join(root, "keys");
  git("clone", "-q", "-o", "trusted", ".", repo);
  git("-C", repo, "remote", "set-url", "trusted", "git@example.org:owner/keys.git");
  git("rm", "-q", ".github/consensus/allowed_signers");
  publish();
  return { commit, signersFallback: { repo, remote: "trusted" } };
}

test("configured fallback pins signer keys separately from commands and invalidates evidence on rotation", async () => {
  const { commit, signersFallback } = signerCheckout();
  const { resolved } = require("../server/openrouter/config.js").validateConfig({ version: 1, consensus: { signersFallback } });
  const s = await start([engine, manual], {}, undefined, resolved.consensus);
  assert.deepEqual(s.initial.signersPolicy, { repository: "owner/keys", remote: "trusted", ref: "trusted/main", commit });
  const confirmed = await s.step("confirm_scope", sign(s.initial.scope));
  assert.equal(confirmed.scopeSignature.signersSource, "owner/keys@trusted/main (configured fallback for owner/project)");
  const end = await s.converge();
  assert.ok(end.finalReport.includes("signers from " + confirmed.scopeSignature.signersSource));
  const request = await s.step("attest_check", { check: manual, evidence: "Restored" });
  const accepted = await s.step("attest_check", { check: manual, ...sign(request) });
  assert.equal(accepted.attestation.policyCommit, s.initial.policy.commit);
  assert.equal(accepted.attestation.signature.policyCommit, commit);
  const ran = await authorized(s.step);
  assert.deepEqual(ran.checks.map(c => c.status), ["passed", "attested"]);
  assert.equal(ran.results[0].policyCommit, s.initial.policy.commit);
  const change = (...args) => git("-C", signersFallback.repo, ...args);
  change("remote", "set-url", "trusted", "git@other.example:owner/keys.git");
  assert.equal((await s.step("run_checks")).error, "stale-policy");
  change("remote", "set-url", "trusted", "git@example.org:owner/keys.git");
  change("commit", "--allow-empty", "-qm", "rotation");
  change("update-ref", "refs/remotes/trusted/main", "HEAD");
  const late = await s.step("run_checks");
  assert.equal(late.error, "stale-policy");
  assert.deepEqual(late.checks.map(c => c.status), ["stale-policy", "stale-policy"]);
  assert.ok(late.missing.includes("scope-signature"));
  assert.match(late.finalReport, /Not signed off because[\s\S]*check:test: policy changed or unavailable, restart sign-off/);
});

test("fallback requires config and the named remote HEAD", async () => {
  const { signersFallback } = signerCheckout();
  const s = await start([manual], { signersFallback });
  const denied = await s.step("confirm_scope", { ...sign(s.initial.scope), signersFallback });
  assert.equal(denied.error, "no-signers");
  assert.match(denied.detail, /origin\/main/);
  const configured = async remote => (await start([manual], {}, undefined, { signersFallback: { ...signersFallback, remote } })).initial;
  assert.equal((await configured("missing")).error, "policy-remote-missing");
  git("-C", signersFallback.repo, "symbolic-ref", "-d", "refs/remotes/trusted/HEAD");
  assert.equal((await configured("trusted")).error, "policy-ref-missing");
});

test("primary signer file takes precedence even when empty", async () => {
  enroll();
  publish();
  const setup = () => start([manual], {}, undefined, { signersFallback: { repo: root, remote: "missing" } });
  const s = await setup();
  assert.equal(s.initial.signersPolicy, undefined);
  assert.equal((await s.step("confirm_scope", sign(s.initial.scope))).scopeSignature.signersSource, "owner/project@origin/main");
  write(".github/consensus/allowed_signers", "");
  publish();
  const empty = await setup();
  assert.equal((await empty.step("confirm_scope", sign(empty.initial.scope))).error, "no-signers");
});

test("a signer fallback cannot provide a missing checks file", async () => {
  const { signersFallback } = signerCheckout();
  git("rm", "-q", checksPath);
  publish(null);
  const { initial } = await start([engine], {}, undefined, { signersFallback });
  assert.equal(initial.error, "unknown-check");
  assert.match(initial.detail, /no checks file.*origin\/main/);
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
  const late = await authorized(a.step);
  assert.equal(late.signedOff, false);
  assert.equal(late.status, "await_adjudication");
  assert.equal(late.ledger[0].description, "Missing rollback");
  assert.ok(late.attempts.some(row => row.session === b.initial.sessionId));
  assert.ok(!late.receipt);
  assert.equal(readSession(end.sessionId, { dir: sessionsDir }).signedOff, false);
  assert.equal((await a.step("submit_adjudication", { verdict: "APPROVE" })).error, "adjudication-incomplete");
});

test("the late-findings reply warns that a file change or a commit ends the run", async () => {
  enroll();
  publish();
  const s = await start();
  await s.step("confirm_scope", sign(s.initial.scope));
  await s.converge();
  const other = await start();
  await other.step("record_blind", { blindVerdict: "VERDICT: REQUEST_CHANGES\n- [ops] Missing rollback" });
  await other.step("dispatch_peers");
  const reply = await authorized(s.step);
  assert.equal(reply.status, "await_adjudication");
  assert.match(reply.note, /do not change the reviewed files or commit: either ends the run/);
  git("commit", "-q", "--allow-empty", "-m", "unrelated");
  const end = await s.step("submit_adjudication", { verdict: "REQUEST_CHANGES",
    decisions: [{ id: reply.ledger[0].id, action: "accept", reason: "real" }] });
  assert.equal(end.stopReason, "material-changed");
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
  assert.equal((await authorized(s.step)).signedOff, true);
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
  let revisionReview;
  const s = await start([engine, manual], {}, async () => {
    const review = revisionReview;
    revisionReview = undefined;
    return review;
  });
  await s.step("confirm_scope", sign(s.initial.scope));
  const request = await s.step("attest_check", { check: manual, evidence: "Rolled back" });
  const { attestation } = await s.step("attest_check", { check: manual, ...sign(request) });
  await s.converge();
  const { readRecords } = require("../core/run-record.js");
  const recorded = readRecords(statsFile()).length;
  const before = await authorized(s.step);
  assert.deepEqual(before.checks.map(c => c.status), ["passed", "attested"]);
  const state = { ...s.initial, reviewRoot: cwd, policyUrlHash: before.policyUrlHash, currentPlan: "Deploy the change", planVersion: 1, loopSessionId: s.initial.sessionId,
    checkRuns: before.results, checkAttestations: { [manual]: attestation } };
  assert.deepEqual(qualify(state).checks, before.checks);
  for (const patch of [{ planVersion: 2 }, { currentPlan: "Deploy  the change" }]) {
    assert.deepEqual(qualify({ ...state, ...patch }).checks.map(c => c.status), ["stale-plan", "stale-plan"]);
  }
  const other = await start([engine, manual]);
  await other.step("record_blind", { blindVerdict: "VERDICT: REQUEST_CHANGES\n- [ops] Missing rollback" });
  await other.step("dispatch_peers");
  const reopened = await authorized(s.step);
  assert.equal(reopened.status, "await_adjudication");
  await s.step("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [{ id: reopened.ledger[0].id, action: "accept" }] });
  await s.step("submit_revision", { revisedPlan: "Deploy to TenantA" });
  revisionReview = { ...approval, settled: [{ id: reopened.ledger[0].id, agree: true, reason: "Verified rollback" }] };
  const end = await s.converge();
  assert.deepEqual(end.checks.map(c => c.status), ["stale-plan", "stale-plan"]);
  assert.equal(end.signedOff, false);
  assert.ok(end.missing.includes("checks-evidence"));
  assert.equal(readRecords(statsFile()).length, recorded, "a sign-off that reopens and ends again keeps its one run record");
  const rerun = await authorized(s.step);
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

async function doctor(consensus = {}, health = { ok: true }, home = root, env = {}) {
  const { runDoctor } = require("../server/mcp/doctor.js");
  const providers = [{ name: "codex", structuredReplies: true, health: async () => health }];
  const out = await runDoctor({ providers, home, env, cwd, sessionsDir, configPath: path.join(root, "config.json"),
    liveConfig: { consensus: { signingKey: key, ...consensus } } });
  for (const row of out.signoff) {
    assert.ok(["ok", "warn", "fail"].includes(row.status));
    assert.ok(row.message);
    if (row.status !== "ok") assert.ok(row.fix);
  }
  return Object.fromEntries(out.signoff.map(row => [row.check, row]));
}

test("doctor reads the pinned policy, protected key and default panel without changing the checkout", async () => {
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "fixture", "-f", key], { stdio: "ignore" });
  write(".github/consensus/allowed_signers", principal + " " + fs.readFileSync(key + ".pub", "utf8"));
  const commit = publish();
  write(checksPath, "broken local edit");
  const before = git("status", "--porcelain");
  const rows = await doctor();
  assert.equal(git("status", "--porcelain"), before);
  for (const check of ["policy", "signers", "checks", "signing-key", "reviewers"]) assert.equal(rows[check].status, "ok", JSON.stringify(rows));
  assert.ok(rows.policy.message.includes(commit));
  assert.match(rows.policy.message, /origin\/main/);
  assert.match(rows.signers.message, /policy .*1 key/);
  assert.match(rows.checks.message, /test/);
  assert.match(rows["signing-key"].message, /passphrase-protected/);
  assert.match(rows.reviewers.message, /Main and fresh reviewer codex.*credential/);
  const fingerprint = execFileSync("ssh-keygen", ["-lf", key], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const stub = path.join(root, "ssh-add");
  fs.writeFileSync(stub, '#!/bin/sh\n[ "$1" = -l ] && echo "$LISTING"\n', { mode: 0o700 });
  const agent = await doctor({}, undefined, root, { PATH: root, SSH_AUTH_SOCK: "test", LISTING: fingerprint });
  assert.equal(agent["signing-key"].status, "warn");
  assert.match(agent["signing-key"].message, /agent/);
});

test("doctor gives remote fixes and reports missing key and reviewer", async () => {
  const missing = await doctor({ freshVoice: "claude" });
  assert.equal(missing.policy.status, "fail");
  assert.match(missing.policy.message, /policy-ref-missing/);
  assert.match(missing.policy.fix, /git remote set-head origin -a/);
  assert.equal(missing.signers.status, "warn");
  assert.equal(missing.checks.status, "warn");
  assert.equal(missing["signing-key"].status, "fail");
  assert.equal(missing.reviewers.status, "fail");
  publish(null);
  git("remote", "add", "second", "git@example.org:owner/second.git");
  const ambiguous = await doctor();
  assert.match(ambiguous.policy.message, /policy-remote-ambiguous.*origin, second/);
  assert.match(ambiguous.policy.fix, /"policyRemote": "origin"/);
  assert.equal((await doctor({ policyRemote: "origin" })).policy.status, "ok");
});

test("doctor distinguishes manual checks, fallback keys, login and key location", async () => {
  publish(null);
  const missing = await doctor({}, { ok: true, needsLogin: true });
  assert.equal(missing.signers.status, "warn");
  assert.match(missing.signers.message, /none: sign-off will stay advisory/);
  assert.equal(missing.checks.status, "ok");
  assert.match(missing.checks.message, /manual checks/);
  assert.equal(missing.reviewers.status, "warn");
  assert.match(missing.reviewers.fix, /login/);
  const { signersFallback } = signerCheckout();
  const fallback = await doctor({ signersFallback });
  assert.equal(fallback.signers.status, "ok");
  assert.match(fallback.signers.message, /signersFallback.*1 key/);
  assert.equal(fallback["signing-key"].status, "fail");
  assert.match(fallback["signing-key"].message, /no passphrase/);
  fs.mkdirSync(path.join(root, ".ssh"));
  const unsafe = path.join(root, ".ssh", "key");
  fs.copyFileSync(key, unsafe);
  assert.equal((await doctor({ signingKey: unsafe }))["signing-key"].status, "warn");
});

test("doctor fails on invalid signers and check definitions", async () => {
  write(".github/consensus/allowed_signers", "invalid");
  publish("broken");
  const rows = await doctor();
  assert.equal(rows.signers.status, "fail");
  assert.equal(rows.checks.status, "fail");
});

/** A run whose dashboard journal can be read back. */
async function journaled(requiredChecks, init, inspect, consensus) {
  const dir = path.join(root, "runs");
  const { createJournal } = require("../core/journal.js");
  const settings = { enabled: true, capture: "metadata", showPII: false, port: 0, maxRuns: -1, maxAgeDays: -1 };
  const s = await start(requiredChecks, init, inspect, consensus, createJournal({ dir, getSettings: () => settings }));
  const events = () => fs.readFileSync(path.join(dir, s.initial.sessionId + ".jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const steps = () => events().filter(e => e.kind === "progress");
  const last = () => steps().at(-1);
  return { ...s, events, steps, last, owed: () => last().waiting.map(w => w.kind) };
}

test("the dashboard journal shows each owed signature until it is given, also after the run ended", async () => {
  enroll();
  publish();
  const second = "Read the log";
  const s = await journaled([engine, manual, second]);
  assert.deepEqual(s.owed(), ["scope"]);
  const home = os.homedir() + "/", shown = s.last().waiting[0].signCommand;
  // A checkout under a folder that redaction masks (a 12-digit name) shows no command at all.
  const maskable = /\[/.test(require("../core/redact.js").redactString(__dirname));
  assert.equal(maskable ? undefined : shown.replaceAll("~/", home), maskable ? shown : s.initial.scope.command);
  if (!maskable) assert.ok(!shown.includes(home));
  await s.converge();
  assert.ok(s.steps().some(e => e.step === "framing") && s.steps().some(e => e.step === "fresh"));
  assert.ok(s.last().reasons.some(r => /scope lacks a valid signature/.test(r.what)));
  const first = await s.step("attest_check", { check: manual, evidence: "done" });
  const other = await s.step("attest_check", { check: second, evidence: "done" });
  assert.deepEqual(s.owed(), ["scope", "check-evidence", "check-evidence"], "both manual checks are owed");
  await s.step("attest_check", { check: second, ...sign(other) });
  assert.deepEqual([s.owed(), s.last().waiting[1].signCommand?.split(" ")[6]], [["scope", "check-evidence"], maskable ? undefined : first.payloadPath], "the signed one is gone, the other stays");
  assert.ok((await s.step("confirm_scope", { principal, signaturePath: other.payloadPath + ".sig" })).error);
  assert.deepEqual(s.owed(), ["scope", "check-evidence"], "a refused signature changes nothing");
  await s.step("confirm_scope", sign(s.initial.scope));
  await s.step("attest_check", { check: manual, ...sign(first) });
  assert.deepEqual(s.owed(), []);
  const run = await s.step("run_checks");
  assert.deepEqual(s.owed(), ["check-run"]);
  assert.equal((await s.step("run_checks", sign(run))).signedOff, true);
  assert.deepEqual(s.steps().slice(-2).map(e => [e.step, e.waiting.length, e.reasons.length]), [["checking", 0, 1], ["converged", 0, 0]], "a running check asks for nothing");
  const all = s.events();
  assert.deepEqual(all.map(e => e.seq), all.map((_, i) => i));
  assert.ok(all.findIndex(e => e.kind === "run_end") < all.length - 1);
});

test("the dashboard journal drops an accepted signature wherever its file is, and every request once the policy moved", async () => {
  enroll();
  publish();
  const s = await journaled([manual], { premises: ["Backups available"] });
  const end = await s.converge();
  assert.deepEqual(s.owed(), ["scope", "unverified-acceptance"]);
  await s.step("accept_unverified", sign(end.unverifiedAcceptance));
  assert.deepEqual(s.owed(), ["scope"], "the reply still carries the accepted request");
  const request = await s.step("attest_check", { check: manual, evidence: "done" });
  assert.deepEqual(s.owed(), ["scope", "check-evidence"]);
  const { signaturePath } = sign(request), copy = path.join(root, "copy.sig");
  fs.copyFileSync(signaturePath, copy);
  await s.step("attest_check", { check: manual, principal, signaturePath: copy });
  assert.deepEqual(s.owed(), ["scope"]);
  write("policy-change", "x");
  publish();
  assert.equal((await s.step("confirm_scope", sign(s.initial.scope))).error, "stale-policy");
  assert.deepEqual(s.owed(), []);
});

test("the dashboard journal repeats unchanged facts after a minute, so a renewed loop does not look expired", async (t) => {
  enroll();
  publish();
  const s = await journaled([manual]);
  await s.converge();
  const refused = () => s.step("confirm_scope", { principal, signaturePath: path.join(root, "none") });
  await refused();
  const before = s.steps().length, start = Date.now();
  t.mock.method(Date, "now", () => start + 30_000);
  await refused();
  assert.equal(s.steps().length, before);
  t.mock.method(Date, "now", () => start + 25 * 60_000);
  await refused();
  assert.equal(s.steps().length, before + 1);
});

test("the dashboard journal keeps showing a running check when another call is refused", async () => {
  enroll();
  publish();
  const s = await journaled([engine]);
  await s.converge();
  const request = await s.step("run_checks");
  const running = s.step("run_checks", sign(request));
  while (s.last().step !== "checking") await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await s.step("run_checks")).error, "dispatch-in-flight");
  assert.equal(s.last().step, "checking");
  await running;
  assert.equal(s.last().step, "converged");
});

test("the dashboard journal drops a signing request that the plan has outgrown", async () => {
  enroll();
  publish();
  let n = 0;
  const s = await journaled([manual], {}, async () => n++ ? undefined
    : { ...approval, verdict: "REQUEST_CHANGES", blockers: [{ category: "ops", condition: false, text: "Missing rollback", impact: { security: false, dataLoss: false, irreversible: false } }] });
  await s.dispatch();
  const stale = await s.step("attest_check", { check: manual, evidence: "done" });
  assert.deepEqual(s.owed(), ["scope", "check-evidence"]);
  await s.step("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", action: "accept", reason: "real" }] });
  await s.step("submit_revision", { revisedPlan: "with a rollback" });
  assert.deepEqual(s.owed(), ["scope"]);
  assert.deepEqual(s.last().findings.map(f => [f.action, f.unconfirmed, f.open]), [["accept", true, true]]);
  assert.ok((await s.step("attest_check", { check: manual, ...sign(stale) })).error, "the engine refuses the old request too");
});

test("the dashboard journal asks for no signature once a sign-off ended without agreement", async () => {
  enroll();
  publish();
  const s = await journaled([manual], {}, async () => ({ ...approval, verdict: "REQUEST_CHANGES",
    blockers: [{ category: "ops", condition: false, text: "Missing rollback", impact: { security: false, dataLoss: false, irreversible: false } }] }), { maxRounds: 1 });
  await s.dispatch();
  assert.deepEqual(s.owed(), ["scope"]);
  assert.equal((await s.step("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [{ id: "R1-1", action: "accept", reason: "real" }] })).status, "unresolved");
  assert.deepEqual([s.last().step, s.owed(), s.last().findings[0].open], ["unresolved", [], true]);
});

test("the dashboard journal leaves out a command it cannot show exactly, and asks for none without a policy", async t => {
  enroll();
  publish();
  const odd = path.join(root, "it's here");
  fs.mkdirSync(odd);
  process.env.XDG_CACHE_HOME = odd;
  assert.deepEqual((await journaled()).last().waiting, [{ kind: "scope" }], "a quoted path");
  // A home path that is not the current HOME, as when HOME is a symlink.
  process.env.XDG_CACHE_HOME = path.join(root, os.homedir(), "cache");
  env(t, "HOME", path.join(root, "elsewhere"));
  const home = (await journaled()).last().waiting[0];
  assert.deepEqual(home, { kind: "scope" }, "a path that redaction would still change");
  process.env.XDG_CACHE_HOME = root;
  git("remote", "remove", "origin");
  assert.deepEqual((await journaled([manual])).last().waiting, [], "no policy, so no signature can count");
});

test("the dashboard journal follows a review that a late finding reopened", async () => {
  enroll();
  publish();
  const s = await journaled([engine]);
  await s.converge();
  const other = await start([engine]);
  await other.step("record_blind", { blindVerdict: "VERDICT: REQUEST_CHANGES\n- [ops] Missing rollback" });
  await other.step("dispatch_peers");
  assert.equal((await s.step("confirm_scope", sign(s.initial.scope))).status, "await_adjudication");
  const { createRunIndex } = require("../server/dashboard/runs.js");
  const index = alive => createRunIndex({ runsDir: path.join(root, "runs"), isAlive: () => alive });
  assert.deepEqual([s.last().step, s.last().findings.map(f => f.open)], ["await_adjudication", [true]]);
  const [summary] = index(true).list();
  assert.deepEqual([summary.status, summary.live, summary.progressAt], ["converged", true, s.last().at]);
  assert.equal(index(false).list()[0].live, false);
});
