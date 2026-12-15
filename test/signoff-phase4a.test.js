"use strict";
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const attest = require("../core/attest.js");
const { receiptPayload, writeReceipt } = require("../core/signing.js");
const { canonical } = require("../core/config-history.js");
const { qualify } = require("../core/qualify.js");
const { readSession } = require("../core/sessions.js");
const { CHECKLIST } = require("../core/review-schema.js");
const { buildServer } = require("../server/mcp/index.js");
const { validateConfig } = require("../server/openrouter/config.js");

const principal = "owner@example.org";
const script = path.resolve(__dirname, "../scripts/attest.js");
const signers = ".github/consensus/allowed_signers";
const hash = text => createHash("sha256").update(text).digest("hex");
const digest = value => hash(JSON.stringify(canonical(value)));
const frame = { mode: "signoff", userRequest: "Review deployment", decision: "Deploy?", bar: "No data loss",
  prompt: "Deploy the change", requiredChecks: ["restore test"] };
const approval = { verdict: "APPROVE", blockers: [], notes: [], needs: [], assumptions: [], residualRisks: [], settled: [],
  challenge: "None after checking rollback.", frame: { ok: true, reason: "complete" },
  coverage: Object.fromEntries(CHECKLIST.map(key => [key, { status: "checked", detail: "checked " + key }])) };
let cwd, key, other, base, head;
const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
  "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const entry = file => principal + " " + fs.readFileSync(file + ".pub", "utf8");

beforeEach(t => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "phase4a-"));
  for (const name of ["XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) {
    const old = process.env[name];
    process.env[name] = path.join(cwd, name);
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
  }
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  key = path.join(cwd, "key");
  other = path.join(cwd, "other");
  for (const file of [key, other]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(cwd, ".github/consensus"), { recursive: true });
  fs.writeFileSync(path.join(cwd, signers), entry(key));
  git("add", signers);
  git("commit", "-qm", "enrol");
  base = git("rev-parse", "HEAD").trim();
  git("remote", "add", "origin", "git@example.org:owner/project.git");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("switch", "-qc", "topic");
  fs.writeFileSync(path.join(cwd, "app"), "new material\n");
  git("add", "app");
  git("commit", "-qm", "feature");
  head = git("rev-parse", "HEAD").trim();
  fs.writeFileSync(path.join(cwd, signers), entry(other));
});

function sign(payloadPath, file = key) {
  const signaturePath = payloadPath + ".sig";
  fs.rmSync(signaturePath, { force: true });
  execFileSync("ssh-keygen", ["-Y", "sign", "-n", "deliberation-signoff@v1", "-f", file, payloadPath], { stdio: "ignore" });
  return { signaturePath, principal };
}

function payload(request) {
  const text = fs.readFileSync(request.payloadPath, "utf8");
  const data = JSON.parse(text);
  assert.equal(text, attest.canonical(data));
  assert.equal(request.digest, attest.digest(data));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(request.payloadPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(request.payloadPath)).mode & 0o777, 0o700);
  }
  return data;
}

async function start(init = {}, consensus = {}, software = true, persist = false) {
  let calls = 0;
  const provider = { name: "codex", structuredReplies: true, health: async () => ({ ok: true }),
    capabilities: { walksFilesystem: true }, async ask() {
      calls++;
      return { provider: "codex", ms: 1, identity: "known", isError: false, text: JSON.stringify(approval) };
    } };
  const sessionsDir = path.join(cwd, "sessions");
  const srv = buildServer({ providers: [provider], sessionsDir,
    attest: software ? { allowSoftwareKeysForTest: true, sshKeygen: "ssh-keygen" } : undefined,
    getConfig: () => ({ providers: {}, orientation: { enabled: false }, sessions: { persist },
      consensus: { quorumFloor: 1, qualifyQuorum: 1, ...consensus } }) });
  let sessionId;
  async function step(action, args) {
    const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "consensus-step", arguments: { action, sessionId, ...args } } });
    return JSON.parse(res.result.content[0].text);
  }
  const initial = await step("init", { ...frame, cwd, ...init });
  assert.equal(initial.status, "await_blind", JSON.stringify(initial));
  sessionId = initial.sessionId;
  async function converge() {
    assert.equal((await step("record_blind", { blindVerdict: "VERDICT: APPROVE" })).status, "await_peers");
    assert.equal((await step("dispatch_peers")).status, "await_adjudication");
    assert.equal((await step("submit_adjudication", { verdict: "APPROVE", decisions: [] })).status, "await_fresh");
    const end = await step("dispatch_fresh");
    assert.equal(end.status, "converged", JSON.stringify(end));
    return end;
  }
  return { initial, step, converge, sessionsDir, calls: () => calls };
}

test("scope uses initial material and the user's key, and confirmation survives later material changes", async () => {
  const s = await start({ files: [{ path: "app" }] });
  const { scope, material, lineageId, sessionId } = s.initial;
  const file = path.join(process.env.XDG_CACHE_HOME, "deliberation", "signoff", sessionId, "scope.json");
  assert.equal(scope.payloadPath, file);
  const defaultKey = path.join(os.homedir(), ".ssh", "id_ed25519_sk");
  assert.equal(scope.command, `node ${script} sign --kind scope --payload ${file} --key ${defaultKey} --out ${file}.sig`);
  assert.deepEqual(payload(scope), { kind: "scope", version: 1, sessionId, decision: frame.decision, bar: frame.bar,
    requiredChecks: frame.requiredChecks, premises: [], materialHash: hash(JSON.stringify(material)), lineageId });
  const confirmed = await s.step("confirm_scope", sign(file));
  assert.equal(confirmed.status, "await_blind");
  assert.equal(confirmed.scopeSignature.principal, principal);
  assert.match(confirmed.scopeSignature.keyFingerprint, /^SHA256:/);
  assert.equal(confirmed.scopeSignature.digest, scope.digest);
  assert.ok(!confirmed.missing.includes("scope-signature"));
  fs.writeFileSync(path.join(cwd, "app"), "updated");
  const end = await s.converge();
  assert.notEqual(end.materialHash, hash(JSON.stringify(material)));
  assert.deepEqual(end.missing, ["inline-delivery", "checks-evidence"]);
  assert.deepEqual(end.scopeSignature, confirmed.scopeSignature);
  assert.match(end.finalReport, /Unverified acceptance: not needed/);
  assert.ok(!end.unverifiedAcceptance && !end.receipt && !end.finalReport.includes(scope.command));
  const state = { ...end, initialMaterialHash: hash(JSON.stringify(material)) };
  assert.ok(!qualify(state).missing.includes("scope-signature"));
  assert.ok(qualify({ ...state, frame: { ...end.frame, bar: "weaker" } }).missing.includes("scope-signature"));
});

test("scope rejects unsigned, wrong principal, edited payload, another session and working-tree-only key", async () => {
  const s = await start({ signersFile: path.join(cwd, signers), signingKey: other });
  const file = s.initial.scope.payloadPath;
  assert.equal((await s.step("confirm_scope", { signaturePath: file + ".sig", principal })).error, "signature-invalid");
  assert.equal((await s.step("confirm_scope", { ...sign(file), principal: "stranger" })).error, "signature-invalid");
  assert.equal((await s.step("confirm_scope", sign(file, other))).error, "signature-invalid");
  const another = await start();
  assert.equal((await s.step("confirm_scope", sign(another.initial.scope.payloadPath))).error, "signature-invalid");
  const original = payload(s.initial.scope);
  fs.writeFileSync(file, attest.canonical({ ...original, decision: "Different?" }));
  assert.equal((await s.step("confirm_scope", sign(file))).error, "signature-invalid");
  const end = await s.converge();
  assert.ok(end.missing.includes("scope-signature"));
  assert.ok(end.finalReport.includes(s.initial.scope.command));
  assert.match(end.finalReport, /Scope: not signed/);
});

test("the remote default branch outranks a proposal that changes the committed signer list", async () => {
  git("commit", "-qam", "replace signer");
  const s = await start({ signersRef: "HEAD", frameConfirmed: true });
  const file = s.initial.scope.payloadPath;
  assert.equal((await s.step("confirm_scope", sign(file, other))).error, "signature-invalid");
  assert.equal((await s.step("record_blind", { blindVerdict: "VERDICT: APPROVE" })).status, "await_peers");
  const result = await s.step("confirm_scope", sign(file));
  assert.equal(result.status, "await_peers");
  assert.ok(!result.missing.includes("scope-signature"));
});

test("trusted config selects a signer file or ref, with no fallback for an empty or absent source", async () => {
  const signersFile = path.join(cwd, "trusted");
  fs.writeFileSync(signersFile, entry(other));
  const settings = { signersFile, signingKey: other, signersRef: "absent" };
  const { resolved } = validateConfig({ version: 1, consensus: settings });
  for (const name of Object.keys(settings)) assert.equal(resolved.consensus[name], settings[name]);
  const s = await start({}, resolved.consensus);
  assert.ok(s.initial.scope.command.includes(" --key " + other + " --out "));
  assert.equal((await s.step("confirm_scope", sign(s.initial.scope.payloadPath, other))).scopeSignature.principal, principal);
  fs.writeFileSync(signersFile, "# no keys\n");
  for (const config of [{ signersFile }, { signersRef: "absent" }, { signersFile: "relative" }]) {
    const run = await start({ premises: ["unverified"] }, config);
    const fail = { error: "no-signers", detail: "enroll a key: docs/dev/signing.md" };
    assert.deepEqual(await run.step("confirm_scope", sign(run.initial.scope.payloadPath)), fail);
    const end = await run.converge();
    assert.deepEqual(await run.step("accept_unverified", sign(end.unverifiedAcceptance.payloadPath)), fail);
  }
  git("symbolic-ref", "-d", "refs/remotes/origin/HEAD");
  const empty = await start();
  assert.equal((await empty.step("confirm_scope", sign(empty.initial.scope.payloadPath))).error, "no-signers");
  async function confirm(config) {
    const run = await start({}, config);
    assert.equal((await run.step("confirm_scope", sign(run.initial.scope.payloadPath))).scopeSignature.principal, principal);
  }
  await confirm({ signersRef: "main" });
  git("update-ref", "refs/remotes/origin/master", base);
  await confirm();
  git("update-ref", "-d", "refs/remotes/origin/master");
  git("branch", "master", base);
  await confirm();
});

test("both signatures after convergence update one terminal record without repeating the fresh pass or lineage", async () => {
  const premises = ["Backups available", "Service drains"];
  const s = await start({ premises, diff: { target: "main", head: "HEAD" } }, { signingKey: key }, true, true);
  assert.equal((await s.step("accept_unverified")).error, "unexpected-action-for-status");
  const end = await s.converge();
  const { unverifiedAcceptance, loopSessionId, unverified } = end;
  assert.equal(end.freshPass.approved, true);
  assert.equal(end.voiceStates[0].identity, "known");
  assert.deepEqual(end.missing, ["scope-signature", "inline-delivery", "checks-evidence", "unverified-claims"]);
  assert.match(end.finalReport, /Signatures[\s\S]*Unverified acceptance: not signed/);
  const file = unverifiedAcceptance.payloadPath;
  assert.equal(unverifiedAcceptance.command, `node ${script} sign --kind unverified-acceptance --payload ${file} --key ${key} --out ${file}.sig`);
  assert.ok(end.finalReport.includes(unverifiedAcceptance.command));
  const current = payload(unverifiedAcceptance);
  assert.deepEqual(current, { kind: "unverified-acceptance", version: 1, sessionId: loopSessionId,
    unverifiedDigest: digest(unverified), items: premises });
  const older = path.join(cwd, "older.json");
  fs.writeFileSync(older, attest.canonical({ ...current, unverifiedDigest: digest(unverified.slice(1)), items: premises.slice(1) }));
  assert.equal((await s.step("accept_unverified", sign(older))).error, "signature-invalid");
  const confirmed = await s.step("confirm_scope", sign(s.initial.scope.payloadPath));
  assert.deepEqual(confirmed.missing, ["inline-delivery", "checks-evidence", "unverified-claims"]);
  assert.deepEqual(confirmed.unverifiedAcceptance, unverifiedAcceptance);
  assert.ok(confirmed.finalReport.includes("Scope: signed by " + principal + " " + confirmed.scopeSignature.keyFingerprint));
  const accepted = await s.step("accept_unverified", sign(file));
  assert.deepEqual(accepted.unverifiedAccepted, { ...confirmed.scopeSignature, digest: unverifiedAcceptance.digest });
  assert.ok(accepted.finalReport.includes("Unverified acceptance: signed by " + principal));
  assert.ok(!accepted.finalReport.includes(unverifiedAcceptance.command));
  assert.deepEqual(accepted.unverifiedAcceptance, unverifiedAcceptance);
  assert.deepEqual(accepted.missing, ["inline-delivery", "checks-evidence"]);
  assert.equal(accepted.signedOff, false);
  assert.match(accepted.finalReport, /not yet published or checked by CI/);
  assert.ok(!accepted.receipt && !fs.existsSync(path.join(path.dirname(file), "receipt.json")));
  for (const field of ["carry", "loopSessionId", "sessionId", "spent", "reviewFiles", "fileBlind", "workspaceMutated", "freshPass"]) {
    assert.deepEqual(accepted[field], end[field]);
  }
  assert.equal(s.calls(), 2);
  assert.equal(fs.readdirSync(s.sessionsDir).length, 1);
  const saved = readSession(end.sessionId, { dir: s.sessionsDir });
  assert.deepEqual(saved.missing, accepted.missing);
  assert.equal(saved.resumedFromDisk, true);
  assert.ok(qualify(saved).missing.includes("resumed-from-disk"));
  assert.ok(qualify({ ...accepted, unverified: [{ ...unverified[0], source: "other" }, unverified[1]] }).missing.includes("unverified-claims"));
  const attempts = path.join(process.env.XDG_CACHE_HOME, "deliberation", "lineage", end.lineageId, "attempts.jsonl");
  assert.equal(fs.readFileSync(attempts, "utf8").trim().split("\n").length, 2);
});

test("software verification is unavailable through arguments and config, and advisory has no signing actions", async () => {
  const options = { allowSoftwareKeysForTest: true, sshKeygen: "ssh-keygen" };
  const injected = { ...options, attest: options };
  const s = await start(injected, injected, false);
  const reply = await s.step("confirm_scope", { ...sign(s.initial.scope.payloadPath), ...injected });
  assert.equal(reply.error, "signature-invalid");
  assert.match(reply.detail, /unsupported key type/);
  const advisory = await start({ mode: "advisory" });
  assert.ok(!advisory.initial.scope);
  for (const action of ["confirm_scope", "accept_unverified"]) {
    assert.equal((await advisory.step(action)).error, "unknown action: " + action);
  }
});

test("receipt binds the engine diff and canonical final record only for signed-off diff reviews", async () => {
  const s = await start({ diff: { target: "main", head: "HEAD" }, premises: ["assumption"] });
  const end = await s.converge();
  const record = { ledger: [{ id: "R1-1", action: "dismiss" }], risks: [{ text: "slow" }], needs: [{ text: "trace" }],
    unverified: end.unverified, voiceStates: end.voiceStates, freshPass: end.freshPass, attempts: [{ session: "prior", status: "unresolved" }] };
  const state = { ...end, ...record };
  const report = { ...end, signedOff: true, missing: [], conditions: [{ id: "R2-1" }] };
  assert.equal(writeReceipt(state, end), undefined);
  assert.equal(writeReceipt({ ...state, material: { files: [] } }, report), undefined);
  assert.ok(!fs.existsSync(path.join(path.dirname(s.initial.scope.payloadPath), "receipt.json")));
  const receipt = receiptPayload(state, report);
  assert.deepEqual(receipt, { kind: "receipt", version: 1, repo: "owner/project", base, head, diffHash: hash(git("diff", base, head)),
    frameHash: end.frameConfirmation.frameHash, outcome: "converged", signedOff: true, missing: [], conditions: ["R2-1"],
    recordDigest: digest(record), lineageId: end.lineageId });
  const written = writeReceipt(state, report);
  assert.equal(written.payloadPath, path.join(path.dirname(s.initial.scope.payloadPath), "receipt.json"));
  assert.deepEqual(payload(written), receipt);
  git("remote", "set-url", "origin", "https://example.org/another/repo.git");
  assert.equal(receiptPayload(state, report).repo, "another/repo");
  git("remote", "remove", "origin");
  assert.equal(receiptPayload(state, report).repo, path.basename(cwd));
});
