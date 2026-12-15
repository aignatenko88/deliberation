"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const cp = require("node:child_process");
const { createHash } = require("node:crypto");
const { frameReply } = require("./_helpers.js");
const { CHECKLIST } = require("../core/review-schema.js");
const { buildRecord, verifyRecord } = require("../core/verify-record.js");
const { makeLoopStore } = require("../core/loop-store.js");
const attest = require("../core/attest.js");

const seed = Number(process.env.SIGNOFF_MODEL_SEED ?? 935671);
const runs = Number(process.env.SIGNOFF_MODEL_RUNS ?? 200);
const hash = text => createHash("sha256").update(text).digest("hex");
const read = file => fs.readFileSync(file, "utf8");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "signoff-model-"));
const cwd = path.join(root, "repo"), key = path.join(root, "key");
const sessionsDir = path.join(root, "sessions");
const signers = path.join(cwd, ".github/consensus/allowed_signers");
const env = { XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
const exec = cp.execFileSync;
const git = (...args) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const restore = [];
const ref = "refs/remotes/origin/main";
const cache = new Map();
let head, moved, fingerprint, buildServer, qualify, signatureVerifier, real = false;

function move(commit) {
  git("update-ref", ref, commit);
  for (const k of cache.keys()) if (k.includes("show-ref")) cache.delete(k);
}

before(() => {
  process.env.XDG_CACHE_HOME = process.env.XDG_CONFIG_HOME = root;
  fs.mkdirSync(path.dirname(signers), { recursive: true });
  exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { stdio: "ignore" });
  fs.writeFileSync(signers, "owner " + read(key + ".pub"));
  fingerprint = exec("ssh-keygen", ["-lf", key + ".pub"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).split(" ")[1];
  fs.writeFileSync(path.join(cwd, ".github/consensus/checks.json"), JSON.stringify({ version: 1,
    checks: { smoke: { argv: [process.execPath, "-e", "require('fs').writeSync(1,'OK')"], passPatterns: ["OK"] } } }));
  fs.writeFileSync(path.join(cwd, "app"), "initial");
  fs.writeFileSync(path.join(cwd, "extra"), "extra");
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@example.org:owner/model.git");
  git("add", ".");
  const tree = git("write-tree");
  head = git("commit-tree", tree, "-m", "base");
  moved = git("commit-tree", tree, "-p", head, "-m", "rotation");
  git("update-ref", "HEAD", head);
  git("symbolic-ref", "refs/remotes/origin/HEAD", ref);
  move(head);

  // Only the remote ref moves in this fixture. Never cache temporary index operations.
  cp.execFileSync = (cmd, args, opts) => {
    if (cmd !== "git" || opts?.env?.GIT_INDEX_FILE || !args.some(a => ["rev-parse", "remote", "cat-file", "show-ref", "symbolic-ref"].includes(a))) return exec(cmd, args, opts);
    const k = JSON.stringify([args, opts?.cwd, opts?.encoding]);
    if (!cache.has(k)) {
      try { cache.set(k, exec(cmd, args, opts)); } catch (e) { cache.set(k, e); }
    }
    const value = cache.get(k);
    if (value instanceof Error) throw value;
    return value;
  };
  try {
    ({ buildServer } = require("../server/mcp/index.js"));
    ({ qualify } = require("../core/qualify.js"));
    ({ signatureVerifier } = require("../core/signing.js"));
  } finally { cp.execFileSync = exec; }
  const signing = require("../core/signing.js");
  const writePrivate = signing.writePrivate;
  restore.push(() => { signing.writePrivate = writePrivate; });
  signing.writePrivate = (file, text) => {
    if (path.basename(file) !== "progress.json") writePrivate(file, text);
  };
  const verify = attest.verify;
  restore.push(() => { attest.verify = verify; });
  attest.verify = args => real ? verify(args) : {
    ok: args.principal === "owner" && args.signature === attest.digest(args.payload) && args.allowedSignersText === read(signers),
    keyType: "ssh-ed25519", keyFingerprint: fingerprint, hardware: false,
  };
  const checks = require("../core/checks.js");
  const trees = new Map(), evidenceTree = checks.evidenceTree;
  restore.push(() => { checks.evidenceTree = evidenceTree; });
  checks.evidenceTree = state => {
    const k = JSON.stringify(state.material);
    if (!trees.has(k)) trees.set(k, evidenceTree(state));
    return trees.get(k);
  };
});

after(() => {
  for (const reset of restore) reset();
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function random(n) {
  return (...items) => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    return items[Math.floor(n / 4294967296 * items.length)];
  };
}

const base = { verdict: "APPROVE", blockers: [], notes: [], needs: [], residualRisks: [], settled: [], assumptions: [],
  challenge: "Tested rollback", frame: { ok: true, reason: "complete" },
  coverage: Object.fromEntries(CHECKLIST.map(k => [k, { status: "checked", detail: k }])) };
const impact = { security: false, dataLoss: true, irreversible: false };
const panel = ["codex", "gemini"];
const files = names => names.map(path => ({ path }));
const verify = record => verifyRecord(record, { verifySignature: signatureVerifier(read(signers)) });

function signed(request, wrong = false) {
  const file = request.payloadPath, signaturePath = file + ".sig";
  const payload = JSON.parse(read(file));
  if (real) {
    fs.rmSync(signaturePath, { force: true });
    exec("ssh-keygen", ["-Y", "sign", "-f", key, "-n", attest.NAMESPACE, file], { stdio: "ignore" });
  } else fs.writeFileSync(signaturePath, attest.digest(payload));
  return { signaturePath, principal: wrong ? "stranger" : "owner" };
}

function harness(id, engine = false, claims = false) {
  let plan = "Deploy", version = 1, paths = ["app"], turn = 0, rotated = false, restored = false, dropped = false;
  let sid, scope, original, acceptance, outcome, record, variant, fresh, policy, manual, executed, confirmed, accepted;
  const store = makeLoopStore();
  const state = () => store.get(sid);
  const last = new Map(), frames = new Set(), findings = [], actions = [], attempts = new Map();
  const initial = { mode: "signoff", prompt: plan, cwd, userRequest: "Ship safely", decision: "Deploy " + id + "?",
    bar: "No outages", outOfScope: "Pricing", requiredChecks: engine ? ["check:smoke", "rollback"] : ["rollback"],
    premises: claims ? ["Backup available"] : [], files: files(paths),
    ...(real ? { diff: { target: "origin/main", head: "HEAD" } } : {}) };
  const disk = () => [...paths.map(name => [name, hash(read(path.join(cwd, name)))]), ...(real ? [["review.diff", hash("")]] : [])];
  function provider(name) {
    return { name, structuredReplies: true, capabilities: { walksFilesystem: false }, health: async () => ({ ok: true }),
      async ask(req) {
        const identity = name + "-model";
        if (req.framePass) {
          frames.add(identity);
          return frameReply(name, identity);
        }
        const source = fresh ? "fresh:" + name : name;
        const mode = name === "gemini" ? "approve" : variant;
        const model = mode === "switch" ? "other-model" : identity;
        const text = source + "-" + id + "-" + turn + ".";
        const settled = fresh || mode === "silent" ? [] : findings.filter(f => f.ruling && f.kind !== "need")
          .map(f => ({ id: f.id, agree: mode !== "disagree", reason: "checked" }));
        const reply = { ...base, settled };
        if (mode === "reject") reply.verdict = "REJECT";
        if (mode === "changes") reply.verdict = "REQUEST_CHANGES";
        if (["block", "changes", "condition"].includes(mode)) reply.blockers = [{ text, category: "correctness", condition: mode === "condition", impact }];
        if (mode === "risk") reply.notes = [{ kind: "risk", text }];
        if (mode === "residual") reply.residualRisks = [text];
        if (mode === "need") reply.needs = [text];
        if (mode === "invalid") delete reply.challenge;
        if (mode === "gap") reply.coverage = { ...base.coverage, [CHECKLIST[0]]: { status: "could-not-check", detail: "gap" } };
        if (["block", "changes", "condition", "risk", "residual", "need"].includes(mode)) findings.push({ source, model, text, kind: mode });
        const attached = (req.files || []).map(f => [f.path, hash(f.text)]);
        const planHash = req.prompt.match(/name="plan" sha256="([a-f0-9]+)"/)?.[1];
        last.set(source, { model, mode, reply, attached, planHash, version, history: /Rulings requiring acknowledgement|Round \d+:/.test(req.prompt) });
        const result = { provider: name, model, identity: model, ms: 1, isError: false, text: JSON.stringify(reply),
          fileDelivery: attached.map(([path, sha256]) => ({ channel: "review", id: "review:" + path, path, sha256, delivered: true })) };
        if (mode === "conflict" && result.fileDelivery.length) result.fileDelivery.push({ ...result.fileDelivery[0], sha256: hash("stale") });
        if (mode === "duplicate") result.text = '{"verdict":"REJECT",' + result.text.slice(1);
        if (["refusal", "truncated", "error", "timeout"].includes(mode)) return { ...result, isError: true, errorKind: mode, message: mode };
        return result;
      } };
  }

  const stores = require("../core/loop-store.js");
  stores.makeLoopStore = () => store;
  const server = buildServer({ providers: panel.map(provider), sessionsDir, getConfig: () => ({
    providers: {}, sessions: { persist: real || id % 10 === 1 }, orientation: { enabled: false },
    consensus: { maxRounds: 4, quorumFloor: 2, qualifyQuorum: 2, freshVoice: "codex" },
  }) });
  stores.makeLoopStore = makeLoopStore;

  function check(reply) {
    const s = state();
    assert.ok(s, "missing loop state");
    const all = [...s.ledger, ...(s.risks || []), ...(s.needs || [])];
    for (const [origin, originalFinding] of attempts) {
      const imported = s.ledger.find(e => e.origin === origin);
      if (imported && !findings.some(f => f.origin === origin)) {
        findings.push({ ...originalFinding, origin, id: imported.id });
      }
    }
    for (const f of findings) {
      const found = all.find(e => (!f.id || f.id === e.id) && e.source === f.source && (e.text || e.description).includes(f.text));
      assert.ok(found, "lost " + f.text);
      f.id ??= found.id;
      assert.equal(found.id, f.id);
      assert.equal(found.identity, f.model);
    }
    const q = qualify(s);
    record = buildRecord(s, q);
    const v = verify(record);
    assert.equal(v.signedOff, q.signedOff, JSON.stringify({ violations: v.violations, missing: q.missing }));
    if (reply.verifier) {
      assert.deepEqual(reply.verifier, v);
      assert.equal(reply.signedOff, q.signedOff);
      assert.ok(!reply.missing.includes("verifier-disagreement"));
    }
    if (!reply.converged && !reply.signedOff) return;
    for (const name of [...panel, "fresh:codex"]) {
      const vote = last.get(name);
      assert.ok(vote, name);
      assert.ok(["approve", "silent", "switch", "gap", "condition", "disagree", "conflict"].includes(vote.mode), vote.mode);
      assert.deepEqual(vote.attached, disk());
      assert.equal(vote.planHash, hash(plan));
      assert.equal(vote.version, version);
      if (name.startsWith("fresh:")) assert.equal(vote.history, false);
    }
    for (const f of findings) {
      assert.ok(f.ruling);
      if (f.ruling === "condition" || f.kind === "need") continue;
      assert.equal(last.get(f.source.replace(/^fresh:/, "")).model, f.model);
      for (const name of panel) {
        const vote = last.get(name);
        assert.deepEqual(f.ack?.get(name), [vote.model, version, disk()]);
      }
    }
    if (!reply.signedOff) return;
    assert.equal(reply.status, "converged");
    assert.equal(v.signedOff, true);
    assert.ok(!rotated && !restored && !dropped);
    assert.equal(new Set(panel.map(name => last.get(name).model)).size, 2);
    for (const name of panel) assert.ok(frames.has(last.get(name).model));
    assert.ok([...last.values()].every(v => v.mode !== "gap" && (v.mode !== "conflict" || !v.attached.length)));
    assert.ok(findings.every(f => !["condition", "defer"].includes(f.ruling)));
    for (const attempt of attempts.keys()) assert.ok(all.some(e => e.origin === attempt && e.action));
    assert.deepEqual(confirmed, { ...original, paths: disk().map(([name]) => name).sort(), lineageId: s.lineageId });
    assert.deepEqual(manual, { version, plan, material: disk(), policy });
    if (engine) assert.deepEqual(executed, manual);
    if (claims) assert.deepEqual(accepted, initial.premises);
    assert.ok(s.lineageScans.every(scan => scan.attempts.every(a => (a.open || []).every(f =>
      all.some(e => e.origin === a.session + "/" + f.id && (e.action || e.how))))));
  }

  async function step(action, args = {}, mode = "approve") {
    if (action === "init" && !actions.length) actions.push("init");
    variant = mode;
    fresh = action === "dispatch_fresh";
    turn++;
    const r = await call(action, args);
    assert.ok(r.status || r.error || r.payloadPath, "missing status or structured error");
    if (!r.error) {
      if (action === "init") {
        sid = r.sessionId;
        policy = r.policy.commit;
        original = JSON.parse(read(r.scope.payloadPath));
        assert.deepEqual(original, { kind: "scope", version: 1, sessionId: sid, userRequest: args.userRequest,
          decisionClass: "other", decision: args.decision, bar: args.bar, outOfScope: args.outOfScope,
          requiredChecks: args.requiredChecks, premises: args.premises, lineageId: r.lineageId,
          materialHash: hash(JSON.stringify(r.material)), paths: disk().map(([p]) => p).sort() });
      }
      if (r.scope) scope = r.scope;
      if (r.unverifiedAcceptance) acceptance = r.unverifiedAcceptance;
      if (action === "submit_revision") {
        if (args.revisedPlan !== plan) version++;
        plan = args.revisedPlan;
        if (args.files) {
          dropped ||= paths.some(p => !args.files.some(f => f.path === p));
          paths = args.files.map(f => f.path);
        }
        for (const f of findings) {
          if (args.needsAnswered?.some(n => n.id === f.id)) f.ruling = "supplied";
        }
      }
      if (action === "submit_adjudication") for (const d of [...args.decisions, ...args.riskDecisions]) {
        const f = findings.find(f => f.id === d.id);
        if (f) f.ruling = d.action;
      }
      if (action === "dispatch_peers") for (const f of findings) {
        for (const name of panel) {
          const vote = last.get(name);
          const answer = vote?.reply.settled.find(a => a.id === f.id);
          if (answer?.agree) (f.ack ??= new Map()).set(name, [vote.model, version, vote.attached]);
          if (answer?.agree === false) f.ack?.clear();
        }
      }
      if (action === "confirm_scope") {
        assert.equal(args.principal, "owner");
        confirmed = JSON.parse(read(args.signaturePath.slice(0, -4)));
      }
      if (action === "accept_unverified") accepted = JSON.parse(read(args.signaturePath.slice(0, -4))).items;
      if (action === "attest_check" && r.attestation) manual = { version, plan, material: disk(), policy };
      if (action === "run_checks" && r.results?.[0]?.passed) executed = { version, plan, material: disk(), policy };
    }
    if (r.verifier) outcome = r;
    check(r);
    return r;
  }
  async function act(a) {
    const [action, option] = a.split(":");
    actions.push(a);
    const s = state();
    const binding = () => ({ version, plan, material: disk(), policy });
    if (action === "init") {
      fs.writeFileSync(path.join(cwd, "app"), "initial");
      return step("init", initial);
    }
    if (action === "edit") {
      fs.writeFileSync(path.join(cwd, "app"), "edit" + turn);
      return check({});
    }
    if (action === "move") {
      move(moved);
      rotated = true;
      return check({});
    }
    if (action === "restore") {
      if (outcome?.persisted) {
        const saved = require("../core/sessions.js").readSession(outcome.sessionId, { dir: sessionsDir });
        assert.ok(saved.resumedFromDisk);
        assert.equal(qualify(saved).signedOff, false);
        assert.equal(verify({ ...saved.signoffRecord, resumedFromDisk: saved.resumedFromDisk }).signedOff, false);
        restored = true;
        store.put(sid, { ...s, resumedFromDisk: saved.resumedFromDisk });
      }
      return check({});
    }
    if (action === "attempt") {
      const other = harness(id + "other");
      try {
        await other.step("init", initial);
        await other.act("blind");
        await other.act("peers:block");
        const [finding] = other.findings;
        if (finding) attempts.set(other.state().loopSessionId + "/" + finding.id, finding);
      } finally { other.close(); }
      return check({});
    }
    if (action === "blind") return step("record_blind", { blindVerdict: "VERDICT: APPROVE" });
    if (action === "peers" || action === "fresh") return step(action === "peers" ? "dispatch_peers" : "dispatch_fresh", {}, option);
    if (action === "rule") {
      const decisions = s.ledger.filter(e => !e.action).map(e => ({ id: e.id, action: option || "accept", reason: "verified", evidence: "checked app:1" }));
      const riskDecisions = (s.risks || []).filter(e => !e.action).map(e => ({ id: e.id, action: "noted", reason: "verified" }));
      return step("submit_adjudication", { verdict: option === "revise" ? "REQUEST_CHANGES" : "APPROVE",
        decisions: option === "omit" ? [] : decisions, riskDecisions: option === "omit" ? [] : riskDecisions });
    }
    if (action === "revise") {
      if (option === "edit") await act("edit");
      return step("submit_revision", { revisedPlan: option === "edit" ? plan : plan + " again", closing: option === "closing",
        ...(option === "grow" ? { files: files(["app", "extra"]) } : option === "shrink" ? { files: [] } : {}),
        needsAnswered: (s.needs || []).filter(n => !n.how).map(n => ({ id: n.id, how: "supplied", reason: "in plan" })) });
    }
    if (action === "scope" || action === "claims") {
      let req = action === "scope" ? scope : acceptance;
      if (option === "stale" || option === "original") {
        req = { payloadPath: path.join(root, "stale") };
        fs.writeFileSync(req.payloadPath, attest.canonical(option === "original" ? original : action === "scope" ? { ...original, bar: "Earlier" } :
          { kind: "unverified-acceptance", version: 1, sessionId: sid, items: ["Earlier"], unverifiedDigest: hash("Earlier") }));
      }
      const r = await step(action === "scope" ? "confirm_scope" : "accept_unverified", req ? signed(req, option === "wrong") : {});
      if (option) assert.ok(r.error, "accepted " + a);
      return r;
    }
    if (action === "manual") {
      const req = await step("attest_check", { check: "rollback", evidence: JSON.stringify(binding()) });
      if (req.payloadPath) return step("attest_check", { check: "rollback", ...signed(req) });
      return req;
    }
    if (action === "run") {
      const req = await step("run_checks");
      if (req.payloadPath && option !== "pending") return step("run_checks", signed(req));
      return req;
    }
    assert.fail(action);
  }
  function close() {
    server.close();
    if (rotated) move(head);
  }
  async function call(action, args) {
    const response = await server.handle({ jsonrpc: "2.0", id: turn, method: "tools/call",
      params: { name: "consensus-step", arguments: { action, sessionId: sid, ...args } } });
    assert.ok(response.result?.content, JSON.stringify(response.error));
    return JSON.parse(response.result.content[0].text);
  }
  return { step, act, state, actions, findings, close, call, get record() { return record; }, get outcome() { return outcome; } };
}

async function sequence(id, engine, claims, run) {
  const h = harness(id, engine, claims);
  try {
    await h.act("init");
    await run(h);
  } catch (e) {
    e.message += "\nseed=" + seed + " sequence=" + id + " actions=" + JSON.stringify(h.actions);
    throw e;
  } finally { h.close(); }
}

const modes = ["conflict", "approve", "block", "condition", "changes", "reject", "refusal", "truncated", "invalid",
  "duplicate", "switch", "timeout", "error", "risk", "need", "residual", "gap", "silent", "disagree"];
const noise = ["edit", "scope", "scope:wrong", "scope:stale", "claims", "claims:stale", "manual", "run", "peers", "fresh",
  "blind", "rule:omit", "revise:grow", "move", "attempt", "restore"];
async function play(h, ...list) {
  for (const action of list) await h.act(action);
}

test("seeded sign-off actions preserve safety, evidence, agreement and liveness", async () => {
  for (let i = 0; i < runs; i++) {
    const pick = random(seed + Math.imul(i, 2654435761));
    const honest = i % 10 === 0, engine = i % 60 === 0 || i % 37 === 1, claims = pick(true, false);
    await sequence(i, engine, claims, async h => {
      if (honest) {
        await play(h, "scope", "blind");
        const mode = pick("approve", "block", "need", "risk", "residual");
        await play(h, "peers:" + mode, "rule");
        if (mode !== "approve") {
          const revision = pick("revise", "revise:edit", "revise:grow");
          await h.act(revision);
          if (revision === "revise:grow") await h.act("scope");
          await play(h, "blind", "peers", "rule");
        }
        if (i % 50 === 10) {
          await play(h, "attempt", "fresh", "rule", "revise", "blind", "peers", "rule");
        } else if (pick(false, true)) await play(h, "fresh:block", "rule", "revise", "blind", "peers", "rule");
        await play(h, "fresh", "manual");
        if (claims) await h.act("claims");
        if (engine) await h.act("run");
        assert.equal(h.outcome?.signedOff, true, JSON.stringify([h.outcome?.checks, h.record.checkRuns.map(r => r.tail)]));
        return;
      }
      if (i % 10 === 1) {
        await play(h, "scope", "blind", "peers", "rule", "fresh", "manual");
        if (claims) await h.act("claims");
        if (engine) await h.act("run");
        await play(h, pick("attempt", "restore", "move", "edit"), pick("scope", "run", "manual", "claims"), "fresh");
        return;
      }
      if (i % 10 === 2) {
        await play(h, "blind", "peers:block", "rule:accept", "revise", "blind", "peers:" + pick("silent", "switch", "approve", "disagree"), "rule", "fresh");
        return;
      }
      if (i % 10 === 3) {
        await play(h, "blind", "peers:need", "rule", "revise:grow", "scope:original", "blind", "peers", "rule", "fresh:" + pick("approve", "invalid", "error"));
        return;
      }
      if (i % 10 === 4) {
        await play(h, "blind", "peers", "rule", "fresh:block", "rule", "revise", "blind", "peers", "rule",
          "fresh:" + pick("invalid", "error", "approve", "block"));
        return;
      }
      if (i % 10 === 5) {
        await play(h, "blind", "peers:" + pick(...modes), "edit", pick("rule", "manual", "fresh", "run"));
        return;
      }
      if (i % 10 === 6) {
        await play(h, pick("scope:wrong", "scope:stale", "claims:stale", "run"), pick("fresh", "rule", "revise"), "move", pick("run", "manual"));
        return;
      }
      for (let j = 0; j < 11; j++) {
        const status = h.state().status;
        if (pick(0, 0, 0, 1)) await h.act(pick(...noise));
        const next = {
          await_blind: "blind", await_peers: "peers:" + pick(...modes, "approve", "approve", "approve", "approve"),
          await_adjudication: "rule:" + pick("dismiss", "accept", "defer", "condition", "omit", "accept"),
          await_revision: "revise:" + pick("plan", "edit", "grow", "shrink", "closing"),
          await_fresh: "fresh:" + pick("approve", "approve", "block", "invalid", "error"),
        }[status];
        if (next) await h.act(next);
        else {
          await play(h, pick("scope", "move", "edit", "restore", "attempt"), pick("run", "manual", "claims:stale", "claims"), "fresh", "rule");
          break;
        }
      }
    });
  }
});

test("conflicting hashes for one delivery cannot establish exact inline material", async () => {
  await sequence("conflict", false, false, async h => {
    await play(h, "scope", "blind", "peers:conflict", "rule", "fresh", "manual");
    assert.equal(h.outcome.signedOff, false);
    assert.ok(h.outcome.missing.includes("inline-delivery"));
  });
});

test("a second authorization request cannot reissue sign-off after new lineage findings", async () => {
  await sequence("pending", true, false, async h => {
    await play(h, "scope", "blind", "peers", "rule", "fresh", "manual", "run");
    assert.ok(h.outcome.signedOff);
    await h.act("attempt");
    assert.notEqual((await h.act("run:pending")).signedOff, true);
  });
});

test("single-fact mutations fail their own invariants and real signatures replay offline", async () => {
  real = true;
  try {
    await sequence("mutate", true, true, async h => {
      await play(h, "scope", "blind", "peers:block", "rule:dismiss", "revise", "blind", "peers", "rule", "fresh", "manual", "claims", "run");
      assert.equal(h.outcome.signedOff, true);
      const record = require("../core/sessions.js").readSession(h.outcome.sessionId, { dir: sessionsDir }).signoffRecord;
      const sibling = path.join(path.dirname(h.outcome.receipt.payloadPath), "record.json");
      assert.deepEqual(JSON.parse(read(sibling)), record);
      const receipt = JSON.parse(read(h.outcome.receipt.payloadPath));
      assert.equal(receipt.recordDigest, hash(JSON.stringify(require("../core/config-history.js").canonical(record))));
      assert.equal(verify({ ...record, claimed: { signedOff: false, missing: ["dissent"] } }).signedOff, true);
      const file = path.join(root, "record.json");
      fs.writeFileSync(file, JSON.stringify(record));
      const cli = () => cp.spawnSync(process.execPath, ["scripts/verify-record.js", file, "--signers", signers], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      assert.equal(cli().status, 0);
      const vote = r => r.replies.find(x => x.kind === "review" && x.round === r.round);
      for (const [code, mutate] of [
        ["I1", r => r.resumedFromDisk = true],
        ["I2", r => r.deliveries.at(-1).files[0].sha256 = hash("other")],
        ["I3", r => vote(r).planVersion--],
        ["I4", r => r.replies.splice(r.replies.indexOf(vote(r)), 1)],
        ["I4", r => vote(r).reply.challenge = ""],
        ["I5", r => r.ledger[0].action = "defer"],
        ["I6", r => r.acknowledgements.pop()],
        ["I6", r => r.acknowledgements[0].identity = "different-model"],
        ["I7", r => r.quorum++],
        ["I7", r => vote(r).reportedIdentity = "vendor/gemini-model-2026-01-01"],
        ["I8", r => r.replies.shift()],
        ["I9", r => r.replies.at(-1).history = true],
        ["I10", r => r.scopeSignature.payload.bar = "Other"],
        ["I11", r => r.checkRuns[0].tree = head],
        ["I11", r => r.checkRuns[0].executedTree = head],
        ["I11", r => r.checkRuns[0].matchCounts[0] = 0],
        ["I11", r => r.checkAttestations.rollback.tree = head],
        ["I12", r => r.unverified.pop()],
        ["I13", r => r.lineageScans.at(-1).registrations.pop()],
      ]) {
        const copy = structuredClone(record);
        mutate(copy);
        const result = verifyRecord(copy, { verifySignature: () => true });
        assert.equal(result.signedOff, false, code);
        assert.ok(result.violations.some(v => v.invariant === code), code);
      }
      record.scopeSignature.armor = "invalid";
      fs.writeFileSync(file, JSON.stringify(record));
      assert.equal(cli().status, 1);
      h.state().replies.at(-1).history = true;
      const veto = await h.call("confirm_scope", signed(h.state().scope));
      assert.equal(veto.signedOff, false);
      assert.deepEqual(veto.missing, ["verifier-disagreement"]);
      assert.match(veto.finalReport, /Verifier.*I9/);
      assert.equal(fs.existsSync(h.outcome.receipt.payloadPath), false);
      assert.equal(veto.notSignedOff[0].code, "verifier-disagreement");
      assert.equal(JSON.parse(fs.readFileSync(sibling, "utf8")).replies.at(-1).history, true);
    });
  } finally { real = false; }
});
