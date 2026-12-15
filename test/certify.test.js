"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const attest = require("../core/attest.js");
const { gitDiff } = require("../core/review-material.js");
const { defaultBranch, receiptPayload, writeReceipt, SIGNERS_PATH } = require("../core/signing.js");
const { main, prepare, publish } = require("../scripts/certify.js");
const { verifyCerts } = require("../scripts/verify-certs.js");
const { commentBody } = require("../scripts/certification.js");

const repo = "owner/project", pr = 7, baseRef = "main";
const root = "repos/" + repo;
const commentsPath = `${root}/issues/${pr}/comments`;
const hash = value => createHash("sha256").update(value).digest("hex");
const cwd = fs.mkdtempSync(join(tmpdir(), "certify-"));
const key = join(cwd, "owner"), other = join(cwd, "other"), added = join(cwd, "added");
const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
  "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
let state, report, head, baseSha, mergeBase, receipt, inputs;
const env = { XDG_CACHE_HOME: cwd, SSH_ASKPASS: join(cwd, "askpass"), SSH_ASKPASS_REQUIRE: "force" };
const saved = { ...process.env };

before(() => {
  fs.writeFileSync(env.SSH_ASKPASS, "#!/bin/sh\necho secret\n", { mode: 0o700 });
  Object.assign(process.env, env);
  for (const file of [key, other, added]) {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-a", "1", "-N", "secret", "-f", file], { stdio: "ignore" });
  }
  const entry = file => fs.readFileSync(file + ".pub", "utf8");
  git("init", "-q", "-b", baseRef);
  git("remote", "add", "origin", "git@example.org:" + repo + ".git");
  fs.mkdirSync(join(cwd, ".github/consensus"), { recursive: true });
  fs.writeFileSync(join(cwd, SIGNERS_PATH), "other " + entry(other) + "owner " + entry(key));
  git("add", SIGNERS_PATH);
  git("commit", "-qm", "enrol");
  mergeBase = git("rev-parse", "HEAD").trim();
  git("switch", "-qc", "topic");
  fs.appendFileSync(join(cwd, SIGNERS_PATH), "added " + entry(added));
  git("commit", "-qam", "add signer");
  head = git("rev-parse", "HEAD").trim();
  git("switch", "-q", baseRef);
  fs.writeFileSync(join(cwd, "unrelated"), "base only\n");
  git("add", "unrelated");
  git("commit", "-qm", "advance base");
  baseSha = git("rev-parse", "HEAD").trim();
  const remoteRef = "refs/remotes/origin/" + baseRef;
  git("update-ref", remoteRef, baseSha);
  git("symbolic-ref", "refs/remotes/origin/HEAD", remoteRef);
  const { policy } = defaultBranch(cwd);
  assert.equal(policy?.commit, baseSha);
  const diff = gitDiff(cwd, { target: baseRef, head }).refs;
  assert.equal(diff.sha256, hash(git("diff", mergeBase, head)));
  state = { policy, loopSessionId: "48e328c7-ca9e-471d-8fe8-83af79966908", material: { diff }, status: "converged", lineageId: "lineage",
    frameConfirmation: { frameHash: hash("frame") } };
  report = { signedOff: true, missing: [], record: { recordVersion: 1 }, verifier: { signedOff: true, violations: [] } };
  receipt = receiptPayload(state, report);
  writeReceipt(state, report);
  inputs = { repo, pr, head, baseSha, baseRef, mergeBase, cwd };
});

after(() => {
  fs.rmSync(cwd, { force: true, recursive: true });
  for (const name of Object.keys(env)) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

function github(number = pr, statuses = []) {
  const commentsPath = `${root}/issues/${number}/comments`;
  const comments = [], reviews = [], writes = [], reads = [];
  const pull = { head: { sha: head }, base: { sha: baseSha, ref: baseRef } };
  function gh(endpoint, data) {
    if (data) {
      writes.push({ endpoint, data });
      if (endpoint === `${root}/pulls/${number}/reviews`) reviews.push({ ...data, state: "COMMENTED" });
      else if (endpoint === commentsPath) comments.push({ author_association: "MEMBER", ...data });
      else if (endpoint === `${root}/statuses/${head}`) statuses.unshift({ id: statuses.length + 1, ...data });
      else assert.fail(endpoint);
      return {};
    }
    reads.push(endpoint);
    if (endpoint === `${root}/pulls/${number}`) return structuredClone(pull);
    if (endpoint.startsWith(`${root}/contents/${SIGNERS_PATH}?ref=`)) {
      const sha = endpoint.split("?ref=")[1];
      return { encoding: "base64", content: Buffer.from(git("show", sha + ":" + SIGNERS_PATH)).toString("base64") };
    }
    const [path, query] = endpoint.split("?");
    const start = (Number(new URLSearchParams(query).get("page")) - 1) * 100;
    if (path === `${root}/pulls/${number}/reviews`) return reviews.slice(start, start + 100);
    if (path === commentsPath) return comments.slice(start, start + 100);
    if (path.startsWith(`${root}/commits/`)) return path === `${root}/commits/${head}/statuses` ? statuses.slice(start, start + 100) : [];
    assert.fail(endpoint);
  }
  return { gh, reviews, comments, statuses, writes, reads, pull };
}

function signed(api, changes = {}, data = receipt, keyPath = key) {
  const attestation = { ...prepare({ receipt: data, pr }, api.gh), ...changes };
  return { receipt: data, pr, attestation, signature: attest.sign({ payload: attestation, keyPath }) };
}

function record(api, args = signed(api)) {
  const { receipt, attestation, signature } = args;
  const body = commentBody(receipt, attestation, signature);
  api.reviews.push({ state: "COMMENTED", commit_id: attestation.head });
  api.comments.push({ author_association: "OWNER", body });
  api.statuses.push({ id: api.statuses.length + 1, context: "consensus-cert-pr-7-" + attestation.seq, description: hash(body) });
  return args;
}

function fails(api, reason, options = {}) {
  const result = verifyCerts({ ...inputs, ...options }, api.gh);
  assert.equal(result.ok, false);
  assert.equal(result.state, "failure", result.description);
  assert.match(result.description, reason);
}

test("prepare requires sign-off, no missing evidence, matching repo and the pushed head", () => {
  const api = github();
  for (const change of [{ signedOff: false }, { missing: ["scope-signature"] }, { missing: "" }]) {
    assert.throws(() => prepare({ pr, receipt: { ...receipt, ...change } }, api.gh), /not signed off/);
  }
  assert.throws(() => prepare({ pr, receipt, repo: "wrong/project" }, api.gh), /repository/);
  assert.equal(api.reads.length, 0);
  api.pull.head.sha = mergeBase;
  assert.throws(() => prepare({ pr, receipt }, api.gh), /head/);
});

test("CLI prepares canonical bytes, publishes in order and verifies with the second base principal", () => {
  const api = github();
  const file = join(cwd, "receipt.json"), payload = join(cwd, "attestation.json"), sig = join(cwd, "attestation.sig");
  fs.writeFileSync(file, JSON.stringify(receipt, null, 2));
  const args = ["--receipt", file, "--pr", String(pr)];
  const command = main(["prepare", ...args, "--repo", repo], api.gh);
  assert.ok(command.endsWith(`node scripts/attest.js sign --kind attestation --payload ${payload} --key "$HOME/.deliberation-signing/deliberation_sk" --out ${sig}`));
  const attestation = { kind: "attestation", version: 1, repo, pr, head, seq: 1, prev: "", receiptDigest: attest.digest(receipt) };
  assert.equal(fs.readFileSync(payload, "utf8"), attest.canonical(attestation));
  execFileSync(process.execPath, [join(__dirname, "../scripts/attest.js"), "sign", "--kind", "attestation",
    "--payload", payload, "--key", key, "--out", sig], { stdio: ["ignore", "pipe", "pipe"] });
  assert.match(main(["publish", ...args, "--attestation", payload, "--sig", sig], api.gh), /Verified owner/);
  const body = api.comments[0].body;
  const b64 = value => Buffer.from(attest.canonical(value)).toString("base64");
  assert.equal(body, `consensus-cert: v1 seq=1 head=${head}\nreceipt: ${b64(receipt)}\nattestation: ${b64(attestation)}\nsignature:\n${fs.readFileSync(sig, "utf8").trimEnd()}`);
  const endpoint = `${root}/statuses/${head}`;
  assert.deepEqual(api.writes, [
    { endpoint: `${root}/pulls/7/reviews`, data: { event: "COMMENT", commit_id: head, body: `Tracking certifications for ${head}` } },
    { endpoint, data: { context: "consensus-cert-pr-7-1", state: "success", description: hash(body) } },
    { endpoint, data: { context: "consensus-cert-pr-7", state: "pending", description: "certification 1 registered, verifying" } },
    { endpoint: commentsPath, data: { body } },
  ]);
  assert.equal(verifyCerts(inputs, api.gh).state, "success");
  assert.equal(git("rev-parse", "HEAD").trim(), baseSha);
});

test("prepare chains across pushes and pages, ignoring non-maintainers and quoted markers", () => {
  const api = github();
  const first = record(api);
  api.statuses.length = 0;
  api.comments.unshift(...Array(100).fill({ author_association: "OWNER", body: "quote\n" + api.comments[0].body }));
  api.comments.unshift({ ...api.comments.at(-1), author_association: "CONTRIBUTOR" });
  const moved = { ...receipt, head: baseSha };
  api.pull.head.sha = baseSha;
  writeReceipt({ ...state, material: { diff: { ...state.material.diff, head: baseSha } } }, report);
  const next = prepare({ receipt: moved, pr }, api.gh);
  writeReceipt(state, report);
  assert.equal(next.seq, 2);
  assert.equal(next.prev, attest.digest(first.attestation));
  api.pull.head.sha = head;
  const second = signed(api);
  publish(second, api.gh);
  api.statuses.unshift(...Array(100).fill({ context: "consensus-cert-pr-7", state: "pending" }));
  assert.equal(verifyCerts(inputs, api.gh).ok, true);
  assert.throws(() => publish(second, api.gh), /Stale/);
});

test("publish rejects a changed head, receipt or signature before any write", () => {
  const api = github();
  const args = signed(api);
  assert.throws(() => publish({ ...args, receipt: { ...receipt, frameHash: "changed" } }, api.gh), /mismatched/);
  assert.throws(() => publish({ ...args, signature: "invalid" }, api.gh), /signature/);
  api.pull.head.sha = baseSha;
  assert.throws(() => publish(args, api.gh), /head/);
  assert.deepEqual(api.writes, []);
});

test("publish rechecks the GitHub head after local verification and before registration", () => {
  const api = github(), args = signed(api);
  assert.throws(() => publish(args, (endpoint, data) => {
    const result = api.gh(endpoint, data);
    if (endpoint.includes("/statuses?")) api.pull.head.sha = baseSha;
    return result;
  }), /head/);
  assert.deepEqual(api.writes, []);
});

test("a failed pending write leaves a registration, no comment and no success, and can be retried", () => {
  const api = github(), args = signed(api);
  assert.throws(() => publish(args, (path, data) => {
    if (data?.context === "consensus-cert-pr-7") throw new Error("pending failed");
    return api.gh(path, data);
  }), /pending failed/);
  assert.equal(api.comments.length, 0);
  fails(api, /certification 1 registered but missing or changed/);
  publish(args, api.gh);
  assert.equal(verifyCerts(inputs, api.gh).ok, true);
});

test("deletion, editing or a non-maintainer copy cannot restore an older approval", () => {
  const api = github();
  record(api);
  record(api);
  const last = api.comments.pop();
  const missing = /certification 2 registered but missing or changed/;
  fails(api, missing);
  api.comments.push({ ...last, body: last.body + "\n" });
  fails(api, missing);
  api.comments[1] = { ...last, author_association: "NONE" };
  fails(api, missing);
  api.statuses.pop();
  assert.equal(verifyCerts(inputs, api.gh).ok, true);
});

test("sequence gaps, duplicate numbers and incorrect prev fail even with valid signatures", () => {
  const api = github();
  record(api);
  for (const changes of [{ seq: 3 }, { seq: 1 }, { prev: "f".repeat(64) }]) {
    record(api, signed(api, changes));
    fails(api, changes.prev ? /prev/ : /gap or duplicate/);
    api.comments.pop();
    api.statuses.pop();
  }
});

test("the live pull, marker, attestation and signed receipt must agree", () => {
  const api = github();
  record(api);
  api.pull.head.sha = baseSha;
  fails(api, /head/);
  api.statuses.length = 0;
  fails(api, /different head/, { head: baseSha });
  api.pull.head.sha = head;
  fails(api, /not registered/);
  for (const [change, reason] of [[{ receiptDigest: hash("wrong") }, /digest/], [{ pr: 99 }, /PR/], [{ repo: "other/r" }, /repository/]]) {
    const bad = github();
    record(bad, signed(bad, change));
    fails(bad, reason);
  }
});

test("even a signed receipt must have no missing evidence and bind the repository, merge base and engine diff", () => {
  for (const [change, reason] of [
    [{ signedOff: false }, /signed off/], [{ missing: ["scope"] }, /signed off/], [{ repo: "other/r" }, /repository/],
    [{ head: baseSha }, /head/], [{ base: baseSha }, /merge base/], [{ diffHash: hash("wrong") }, /diffHash/],
  ]) {
    const api = github(), data = { ...receipt, ...change };
    record(api, { ...signed(api, { receiptDigest: attest.digest(data) }), receipt: data });
    fails(api, reason);
  }
});

test("neither publisher nor verifier trusts a signer added by the head", () => {
  const api = github();
  const args = record(api, signed(api, {}, receipt, added));
  fails(api, /signature/);
  api.comments.length = api.statuses.length = 0;
  assert.throws(() => publish(args, api.gh), /signature/);
  assert.deepEqual(api.writes, []);
  const path = `${root}/contents/${SIGNERS_PATH}?ref=${baseSha}`;
  assert.deepEqual(api.reads.filter(s => s.includes("/contents/")), [path, path]);
});

test("a stale base ref, incorrect merge base or failed API read cannot grant success", () => {
  const api = github();
  record(api);
  fails(api, /base changed/, { baseRef: "topic" });
  fails(api, /base changed/, { baseSha: head });
  fails(api, /merge base/, { mergeBase: baseSha });
  const result = verifyCerts(inputs, () => { throw new Error("API unavailable"); });
  assert.equal(result.state, "error");
  assert.equal(result.ok, false);
});

test("a new or replaced registration during verification prevents success", () => {
  for (const replace of [false, true]) {
    const api = github();
    record(api);
    let reads = 0;
    const result = verifyCerts(inputs, (endpoint, data) => {
      if (endpoint.includes("/statuses?") && ++reads === 2) {
        if (replace) api.statuses[0].description = hash("changed");
        else api.statuses.push({ id: 2, context: "consensus-cert-pr-7-2", description: hash("new") });
      }
      return api.gh(endpoint, data);
    });
    assert.equal(result.ok, false);
    assert.match(result.description, /registrations changed/);
  }
});

test("verifier CLI emits one JSON line and exits unsuccessfully on invalid input", () => {
  const run = spawnSync(process.execPath, [join(__dirname, "../scripts/verify-certs.js"), "--pr", "0"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { REPO: repo, HEAD_SHA: head } });
  assert.equal(run.status, 1);
  assert.equal(run.stdout.trim().split("\n").length, 1);
  assert.equal(JSON.parse(run.stdout).ok, false);
});

test("prepare and publish reject unresolved receipts before signature checks", () => {
  const api = github();
  const data = { ...receipt, outcome: "unresolved" };
  const args = { ...signed(api, { receiptDigest: attest.digest(data) }), receipt: data };
  assert.throws(() => prepare(args, api.gh), /not signed off/);
  assert.throws(() => publish(args, api.gh), /not signed off/);
  assert.ok(!api.reads.some(path => path.includes("/contents/")));
  assert.deepEqual(api.writes, []);
});

test("verification rejects a correctly signed unresolved receipt", () => {
  const api = github();
  const data = { ...receipt, outcome: "unresolved" };
  record(api, { ...signed(api, { receiptDigest: attest.digest(data) }), receipt: data });
  fails(api, /not signed off/);
  assert.ok(!api.reads.some(path => path.includes("/contents/")));
});

test("R2-8: copied receipts and signed proposals expire when the session loses qualification", () => {
  const api = github(), args = signed(api);
  const { payloadPath } = writeReceipt(state, report);
  writeReceipt(state, { signedOff: false, missing: ["checks-evidence"] });
  fs.writeFileSync(payloadPath, attest.canonical(receipt));
  try {
    assert.throws(() => publish(args, api.gh), /qualification/);
    assert.throws(() => prepare(args, api.gh), /qualification/);
    assert.deepEqual(api.writes, []);
  } finally { writeReceipt(state, report); }
});

test("R1-18: two PRs on one head each publish and verify sequence one independently", () => {
  const first = github(), second = github(8, first.statuses);
  publish(signed(first), first.gh);
  const attestation = prepare({ receipt, pr: 8 }, second.gh);
  assert.equal(attestation.seq, 1);
  publish({ receipt, pr: 8, attestation, signature: attest.sign({ payload: attestation, keyPath: key }) }, second.gh);
  assert.equal(verifyCerts(inputs, first.gh).ok, true);
  assert.equal(verifyCerts({ ...inputs, pr: 8 }, second.gh).ok, true);
  assert.equal(new Set(first.statuses.map(s => s.context)).size, 4);
});

test("R2-9: a deleted registration comment on a previous head prevents sequence reuse", () => {
  const api = github();
  publish(signed(api), api.gh);
  api.comments.length = 0;
  api.pull.head.sha = baseSha;
  const moved = { ...state, material: { diff: { ...state.material.diff, head: baseSha } } };
  writeReceipt(moved, report);
  try {
    assert.throws(() => prepare({ receipt: receiptPayload(moved, report), pr }, api.gh), /registered but missing/);
    fails(api, /registered but missing/, { head: baseSha });
  } finally { writeReceipt(state, report); }
});

test("R1-19: verification rereads the live base after checking registrations", () => {
  const api = github();
  publish(signed(api), api.gh);
  const result = verifyCerts(inputs, endpoint => {
    if (endpoint.includes("/contents/")) api.pull.base.sha = mergeBase;
    return api.gh(endpoint);
  });
  assert.equal(result.state, "failure");
  assert.match(result.description, /base changed/);
});

test("R2-10: the signed target ref must match even with the same merge base and signers", () => {
  const api = github();
  publish(signed(api), api.gh);
  api.pull.base.ref = "release";
  fails(api, /target/, { baseRef: "release" });
  assert.throws(() => prepare({ receipt, pr }, api.gh), /target/);
});

test("R2-10: a moved base on the same branch keeps the certification while the merge base and diff are unchanged", () => {
  const api = github();
  publish(signed(api), api.gh);
  api.pull.base = { ref: baseRef, sha: mergeBase };
  assert.equal(verifyCerts({ ...inputs, baseSha: mergeBase }, api.gh).ok, true);
});

test("R2-8: a failed rerun during publication prevents the certification comment", () => {
  const api = github(), args = signed(api);
  try {
    assert.throws(() => publish(args, (endpoint, data) => {
      if (data?.state === "pending") writeReceipt(state, { signedOff: false, missing: ["checks-evidence"] });
      return api.gh(endpoint, data);
    }), /qualification/);
    assert.equal(api.comments.length, 0);
    fails(api, /registered but missing/);
  } finally { writeReceipt(state, report); }
});

test("R2-8: local verification detects superseded evidence after publication", () => {
  const api = github();
  publish(signed(api), api.gh);
  writeReceipt(state, { signedOff: false, missing: ["checks-evidence"] });
  try {
    fails(api, /qualification/);
    process.env.XDG_CACHE_HOME = join(cwd, "ci");
    assert.equal(verifyCerts(inputs, api.gh).ok, true);
  } finally {
    process.env.XDG_CACHE_HOME = cwd;
    writeReceipt(state, report);
  }
});

test("R1-19: retargeting and pushes to the base trigger PR-specific verification", () => {
  const workflow = fs.readFileSync(join(__dirname, "../.github/workflows/consensus-cert.yml"), "utf8");
  assert.match(workflow, /pull_request_target:\s+types: \[.*\bedited\b/);
  assert.match(workflow, /push:\s+branches:/);
  assert.match(workflow, /-f base="\$GITHUB_REF_NAME"/);
  assert.equal(workflow.match(/-f context="consensus-cert-pr-\$PR"/g)?.length, 3);
});
