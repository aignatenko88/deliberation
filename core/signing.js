"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { homedir } = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const attest = require("./attest.js");
const { canonical } = require("./config-history.js");
const { resolveSignoffDir } = require("./paths.js");

/** @typedef {import("./consensus-loop.js").ReportState} State */
/** @typedef {{armor:string, payload:unknown, principal:string, keyFingerprint:string, digest:string, keyType:string, hardware:boolean, signersSource:string, policyCommit:string}} Signature */
/** @typedef {{signingKey?:string}} Config */

const DEFAULT_KEY = "~/.deliberation-signing/deliberation_sk";
const SIGNERS_PATH = ".github/consensus/allowed_signers";
/** @typedef {{repository:string, remote:string, ref:string, commit:string}} Policy */

/** @param {unknown} value */
const hash = value => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");

/** @param {State} state */
function scopePayload(state) {
  const { decision, decisionClass, bar, requiredChecks, premises = [], outOfScope } = /** @type {import("./consensus-loop.js").Frame} */ (state.frame);
  const paths = (state.material?.files || []).map(f => f.path).sort();
  return { kind: "scope", version: 1, sessionId: state.loopSessionId, userRequest: state.userRequest, decision, decisionClass,
    paths, bar, requiredChecks, premises,
    ...(outOfScope ? { outOfScope } : {}), materialHash: state.initialMaterialHash, lineageId: state.lineageId };
}

/** @param {Pick<State,"currentPlan"|"planVersion">} state */
function planBinding(state) {
  return { planVersion: state.planVersion ?? 1, planHash: createHash("sha256").update(state.currentPlan).digest("hex") };
}

/** @param {State} state @param {string} check @param {string} evidence @param {string} materialHash @param {string} tree */
function checkPayload(state, check, evidence, materialHash, tree) {
  return { kind: "check-evidence", version: 1, sessionId: state.loopSessionId, policyCommit: state.policy?.commit, check, tree, evidence, ...planBinding(state), materialHash, lineageId: state.lineageId };
}

/** @param {State} state */
function acceptancePayload(state) {
  const list = state.unverified || [];
  return { kind: "unverified-acceptance", version: 1, sessionId: state.loopSessionId,
    unverifiedDigest: hash(list), items: list.map(u => u.text) };
}

/** @param {string} cwd @param {string[]} args */
function git(cwd, ...args) {
  try {
    return execFileSync("git", ["--no-replace-objects", "-C", cwd, ...args], { env: localGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000, windowsHide: true });
  } catch { return null; }
}

/** @param {string} file */
function readText(file) {
  if (typeof file !== "string" || !file) return "";
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      return stat.isFile() && stat.size <= 1024 * 1024 ? fs.readFileSync(fd, "utf8") : "";
    } finally { fs.closeSync(fd); }
  } catch { return ""; }
}

/** @param {string} cwd @param {string|string[]|null} [configured] @returns {{error:string, detail:string, remotes?:string[], policy?:undefined, policyUrlHash?:undefined}|{policy:Policy, policyUrlHash:string, error?:undefined}} */
function defaultBranch(cwd, configured) {
  const remotes = git(cwd, "remote")?.trim().split(/\r?\n/).filter(Boolean) || [];
  const names = configured == null ? [] : Array.isArray(configured) ? configured : [configured];
  if (configured != null && (!names.length || names.some(name => typeof name !== "string" || !name.trim() || /[\0\r\n]/.test(name)))) {
    return { error: "policy-remote-missing", detail: "Invalid consensus.policyRemote" };
  }
  const selected = names.find(name => remotes.includes(name));
  if (!selected && remotes.length > 1) {
    return { error: "policy-remote-ambiguous", remotes, detail: "Remotes: " + remotes.join(", ") + ". Configured consensus.policyRemote: " + (names.join(", ") || "none") + ". Choose a trusted remote in config" };
  }
  return remoteHead(cwd, selected ?? remotes[0]);
}

/** @param {string} cwd @param {string} remote */
function remoteHead(cwd, remote) {
  if (!remote || remote.startsWith("-")) return { error: "policy-remote-missing", detail: "No matching Git remote. Set consensus.policyRemote" };
  const prefix = "refs/remotes/" + remote + "/";
  const target = git(cwd, "symbolic-ref", "--quiet", "--no-recurse", prefix + "HEAD")?.trim();
  const commit = target?.startsWith(prefix) && !git(cwd, "symbolic-ref", "--quiet", target)
    && git(cwd, "show-ref", "--verify", "--hash", target)?.trim();
  if (!target || !commit || git(cwd, "cat-file", "-t", commit)?.trim() !== "commit") {
    return { error: "policy-ref-missing", detail: "Cannot resolve " + prefix + "HEAD. Run git remote set-head " + remote + " -a" };
  }
  const url = git(cwd, "remote", "get-url", remote)?.trim();
  if (!url) return { error: "policy-remote-missing", detail: "No fetch URL for " + remote };
  return { policyUrlHash: hash(url), policy: { repository: repository(url), remote, ref: target.slice("refs/remotes/".length), commit } };
}

/** @param {string} root @param {Policy} policy @param {{repo:string,remote:string}} fallback */
function pinSigners(root, policy, fallback) {
  const entry = git(root, "ls-tree", "--full-tree", policy.commit, "--", SIGNERS_PATH);
  if (entry === null) return { error: "policy-ref-missing", detail: "Cannot inspect signers at " + policy.ref };
  if (entry) return {};
  const { repo, remote } = fallback;
  if (typeof repo !== "string" || !path.isAbsolute(repo) ||
      git(repo, "rev-parse", "--is-inside-work-tree", "--show-prefix")?.trimEnd() !== "true") {
    return { error: "policy-remote-missing", detail: "consensus.signersFallback.repo must be an absolute Git checkout root" };
  }
  if (!remote || !git(repo, "remote")?.split(/\r?\n/).includes(remote)) {
    return { error: "policy-remote-missing", detail: "Missing consensus.signersFallback remote " + remote };
  }
  const resolved = remoteHead(repo, remote);
  if (!resolved.policy) return { error: resolved.error, detail: "consensus.signersFallback: " + resolved.detail };
  return { signersRoot: repo, signersPolicy: resolved.policy, signersPolicyUrlHash: resolved.policyUrlHash };
}

/** @typedef {Pick<State,"reviewRoot"|"policy"|"policyRemote"|"policyUrlHash"|"signersRoot"|"signersPolicy"|"signersPolicyUrlHash">} PolicyState */

/** @param {PolicyState} state */
function currentPolicy(state) {
  if (!state.reviewRoot || !state.policy) return;
  const resolved = defaultBranch(state.reviewRoot, state.policyRemote);
  if (!resolved.policy || state.policyUrlHash !== resolved.policyUrlHash || hash(state.policy) !== hash(resolved.policy)) return;
  if (state.signersPolicy) {
    if (!state.signersRoot) return;
    const current = pinSigners(state.reviewRoot, resolved.policy, { repo: state.signersRoot, remote: state.signersPolicy.remote });
    if (!current.signersPolicy || current.signersPolicyUrlHash !== state.signersPolicyUrlHash || hash(current.signersPolicy) !== hash(state.signersPolicy)) return;
  }
  return resolved.policy;
}

/** @param {string} root @param {Policy} policy */
function signerList(root, policy) {
  return git(root, "cat-file", "blob", policy.commit + ":" + SIGNERS_PATH) || "";
}

/** @param {PolicyState & {reviewRoot:string}} state @param {unknown} payload @param {{signaturePath:string,principal:string}} args */
function verify(state, payload, { signaturePath, principal }) {
  const resolved = state.policy ? { policy: currentPolicy(state), error: "stale-policy", detail: "Policy changed. Restart sign-off" }
    : defaultBranch(state.reviewRoot, state.policyRemote);
  if (!resolved.policy) return { error: resolved.error, detail: resolved.detail };
  const source = state.signersPolicy ?? resolved.policy;
  const text = signerList(state.signersRoot ?? state.reviewRoot, source);
  const armor = readText(signaturePath);
  const result = attest.verify({ payload, allowedSignersText: text || "", signature: armor,
    principal: typeof principal === "string" ? principal : "" });
  if (result.error === "No allowed signers") return { error: "no-signers", detail: source.ref + ": enroll a key: docs/dev/signing.md" };
  if (!result.ok || !result.keyFingerprint) return { error: "signature-invalid", detail: source.ref + ": " + (result.error || "Missing key fingerprint") };
  const signersSource = source.repository + "@" + source.ref + (state.signersPolicy ? " (configured fallback for " + resolved.policy.repository + ")" : "");
  return { signature: { armor, payload, principal, keyFingerprint: result.keyFingerprint, digest: attest.digest(payload),
    keyType: result.keyType, hardware: result.hardware, policyCommit: source.commit, signersSource } };
}

/** @param {string} sessionId @param {{kind:string}} payload */
function writePayload(sessionId, payload) {
  const dir = path.join(resolveSignoffDir(), sessionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const digest = attest.digest(payload);
  const suffix = payload.kind === "check-evidence" || payload.kind === "check-run" ? "-" + digest : "";
  const payloadPath = path.join(dir, payload.kind + suffix + ".json");
  const text = attest.canonical(payload);
  const signature = payloadPath + ".sig";
  const stale = (payload.kind === "scope" || payload.kind === "unverified-acceptance")
    && fs.lstatSync(signature, { throwIfNoEntry: false })?.isFile() && readText(payloadPath) !== text;
  writePrivate(payloadPath, text);
  if (stale) fs.renameSync(signature, signature + "." + randomUUID());
  return { payloadPath, digest };
}

/** @param {string} file @param {string} text */
function writePrivate(file, text) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  try { fs.renameSync(tmp, file); }
  catch (error) { fs.unlinkSync(tmp); throw error; }
}

/** @param {string} value */
function quote(value) {
  if (/[\r\n\0]/.test(value)) throw new Error("Invalid signing path");
  return /^[\w./:@+-]+$/.test(value) ? value : "'" + value.replace(/'/g, "'\\''") + "'";
}

/** @param {string} sessionId @param {{kind:string}} payload @param {Config} config */
function request(sessionId, payload, { signingKey = DEFAULT_KEY }) {
  const key = signingKey.startsWith("~/") ? path.join(homedir(), signingKey.slice(2)) : signingKey;
  const script = path.resolve(__dirname, "../scripts/attest.js");
  const { payloadPath, digest } = writePayload(sessionId, payload);
  const command = ["node", script, "sign", "--kind", payload.kind, "--payload", payloadPath, "--key", key, "--out", payloadPath + ".sig"];
  return { payloadPath, digest, command: command.map(quote).join(" ") };
}

/** @param {string} url */
function repository(url) {
  const match = /^(?:\w+:\/\/[^/]+\/|(?:[^@/]+@)?[\w.-]+:)([\w.-]+\/[\w.-]+?)\/?$/.exec(url);
  return match ? match[1].replace(/\.git$/, "") : "remote-" + hash(url);
}

/** @param {Pick<State,"scopeSignature"|"unverifiedAccepted"|"checkAttestations"|"checkRuns">} state */
function signerHardware(state) {
  return state.scopeSignature?.hardware === true && (!state.unverifiedAccepted || state.unverifiedAccepted.hardware === true)
    && (state.checkRuns || []).every(run => run.signature?.hardware === true)
    && Object.values(state.checkAttestations || {}).every(a => a.signature.hardware === true);
}

/** @param {State} state @param {ReturnType<typeof import("./consensus-loop.js").finalize>} report */
function receiptPayload(state, report) {
  const diff = state.material?.diff;
  if (!diff || !state.policy || state.status !== "converged" || report.signedOff !== true || report.missing?.length !== 0) return;
  if (!report.record || report.verifier?.signedOff !== true) return;
  const targetRef = diff.target.replace(/^(?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)/, "");
  return { kind: "receipt", version: 1, sessionId: state.loopSessionId, targetRef, targetSha: diff.targetSha,
    repo: state.policy.repository, base: diff.base, head: diff.head, diffHash: diff.sha256,
    frameHash: state.frameConfirmation?.frameHash, outcome: state.status, signedOff: true, signerHardware: signerHardware(state), missing: [],
    conditions: (report.conditions || []).map(c => c.id), recordDigest: hash(report.record), lineageId: state.lineageId };
}

/** @param {string} sessionId */
function invalidateReceipt(sessionId) {
  const dir = path.join(resolveSignoffDir(), sessionId);
  fs.rmSync(path.join(dir, "qualification.sha256"), { force: true });
  fs.rmSync(path.join(dir, "receipt.json"), { force: true });
  fs.rmSync(path.join(dir, "record.json"), { force: true });
}

/** @param {State} state @param {ReturnType<typeof import("./consensus-loop.js").finalize>} report */
function writeReceipt(state, report) {
  const sessionId = state.loopSessionId;
  if (!sessionId) return;
  invalidateReceipt(sessionId);
  const dir = path.join(resolveSignoffDir(), sessionId);
  if (report.record) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivate(path.join(dir, "record.json"), JSON.stringify(report.record));
  }
  const payload = receiptPayload(state, report);
  if (!payload) return;
  const receipt = writePayload(sessionId, payload);
  fs.writeFileSync(path.join(dir, "qualification.sha256"), receipt.digest, { flag: "wx", mode: 0o600 });
  return receipt;
}

/** @param {{sessionId:string}} receipt */
function currentReceipt(receipt) {
  const { sessionId } = receipt;
  if (typeof sessionId !== "string" || !/^[a-f0-9-]{36}$/.test(sessionId)) return false;
  const dir = path.join(resolveSignoffDir(), sessionId);
  if (!fs.existsSync(dir)) return undefined;
  return readText(path.join(dir, "qualification.sha256")) === attest.digest(receipt)
    && readText(path.join(dir, "receipt.json")) === attest.canonical(receipt);
}

/** @param {string} allowedSignersText */
function signatureVerifier(allowedSignersText) {
  return (/** @type {unknown} */ payload, /** @type {Signature} */ signature) => {
    const result = attest.verify({ payload, allowedSignersText, signature: signature.armor, principal: signature.principal });
    return result.ok && result.keyFingerprint === signature.keyFingerprint && result.hardware === signature.hardware && result.keyType === signature.keyType;
  };
}

/** @param {Signature|undefined} signature */
function metadata(signature) {
  if (!signature) return;
  const { armor, payload, ...fields } = signature;
  return fields;
}

function localGitEnv() {
  return { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" };
}

module.exports = { localGitEnv, metadata, signatureVerifier, DEFAULT_KEY, writePrivate, SIGNERS_PATH, defaultBranch, pinSigners, currentPolicy, signerList, repository, planBinding, checkPayload, quote, scopePayload, acceptancePayload, verify, request, signerHardware, receiptPayload, writeReceipt, invalidateReceipt, currentReceipt };
