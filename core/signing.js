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
/** @typedef {{principal:string, keyFingerprint:string, digest:string, keyType:string, hardware:boolean, signersSource:string}} Signature */
/** @typedef {{signingKey?:string}} Config */

const DEFAULT_KEY = "~/.deliberation-signing/deliberation_sk";
const SIGNERS_PATH = ".github/consensus/allowed_signers";
const PLUGIN_ROOT = path.resolve(__dirname, "..");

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

/** @param {State} state @param {string} check @param {string} evidence @param {string} materialHash */
function checkPayload(state, check, evidence, materialHash) {
  return { kind: "check-evidence", version: 1, sessionId: state.loopSessionId, check, evidence, ...planBinding(state), materialHash, lineageId: state.lineageId };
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
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000, windowsHide: true });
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

/** @param {string} root @param {string} ref */
function remoteCommit(root, ref) {
  if (!ref.startsWith("refs/remotes/")) return;
  const target = git(root, "symbolic-ref", "--quiet", ref)?.trim() || ref;
  if (!target.startsWith("refs/remotes/")) return;
  const commit = git(root, "show-ref", "--verify", "--hash", target)?.trim();
  if (commit) return { root, ref: target.slice("refs/remotes/".length), commit };
}

/** @param {string} cwd */
function defaultBranch(cwd) {
  return remoteCommit(cwd, "refs/remotes/origin/HEAD")
    || remoteCommit(cwd, "refs/remotes/origin/master")
    || remoteCommit(cwd, "refs/remotes/origin/main");
}

/** @param {string} cwd */
function signers(cwd) {
  const reviewed = defaultBranch(cwd);
  if (reviewed) {
    const entry = git(cwd, "ls-tree", "--full-tree", reviewed.commit, "--", SIGNERS_PATH);
    if (entry === null) return;
    if (entry) return reviewed;
  }
  if (!fs.existsSync(path.join(PLUGIN_ROOT, ".git"))) return;
  const upstream = git(PLUGIN_ROOT, "rev-parse", "--symbolic-full-name", "@{upstream}")?.trim();
  if (upstream) return remoteCommit(PLUGIN_ROOT, upstream);
}

/** @param {{reviewRoot:string}} state @param {unknown} payload @param {{signaturePath:string,principal:string}} args */
function verify(state, payload, { signaturePath, principal }) {
  const source = signers(state.reviewRoot);
  const text = source && git(source.root, "cat-file", "blob", source.commit + ":" + SIGNERS_PATH);
  const result = attest.verify({ payload, allowedSignersText: text || "", signature: readText(signaturePath),
    principal: typeof principal === "string" ? principal : "" });
  if (!source || result.error === "No allowed signers") return { error: "no-signers", detail: "enroll a key: docs/dev/signing.md" };
  if (!result.ok || !result.keyFingerprint) return { error: "signature-invalid", detail: result.error || "Missing key fingerprint" };
  const signersSource = repository(source.root, source.ref.split("/")[0]) + "@" + source.ref;
  return { signature: { principal, keyFingerprint: result.keyFingerprint, digest: attest.digest(payload),
    keyType: result.keyType, hardware: result.hardware, signersSource } };
}

/** @param {string} sessionId @param {{kind:string}} payload */
function writePayload(sessionId, payload) {
  const dir = path.join(resolveSignoffDir(), sessionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const digest = attest.digest(payload);
  const suffix = payload.kind === "check-evidence" ? "-" + digest : "";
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

/** @param {string} root @param {string} [remote] */
function repository(root, remote = "origin") {
  const origin = git(root, "remote", "get-url", remote)?.trim() || "";
  const match = /^(?:\w+:\/\/[^/]+\/|(?:[^@/]+@)?[\w.-]+:)([\w.-]+\/[\w.-]+?)\/?$/.exec(origin);
  return match ? match[1].replace(/\.git$/, "") : path.basename(root);
}

/** @param {Pick<State,"scopeSignature"|"unverifiedAccepted"|"checkAttestations">} state */
function signerHardware(state) {
  return state.scopeSignature?.hardware === true && (!state.unverifiedAccepted || state.unverifiedAccepted.hardware === true)
    && Object.values(state.checkAttestations || {}).every(a => a.signature.hardware === true);
}

/** @param {State} state @param {ReturnType<typeof import("./consensus-loop.js").finalize>} report */
function receiptPayload(state, report) {
  const diff = state.material?.diff;
  if (!diff || state.status !== "converged" || report.signedOff !== true || report.missing?.length !== 0) return;
  const record = {
    ledger: [...(state.carriedLedger || []), ...(state.ledger || [])], risks: state.risks || [], needs: state.needs || [],
    unverified: state.unverified || [], voiceStates: report.voiceStates || state.voiceStates || [], freshPass: state.freshPass ?? null,
    ...(state.checkRuns?.length ? { checkRuns: state.checkRuns } : {}),
    ...(state.checkAttestations ? { checkAttestations: state.checkAttestations } : {}),
    ...(state.freshApproval ? { freshApproval: state.freshApproval } : {}), attempts: state.attempts || [],
  };
  const targetRef = diff.target.replace(/^(?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)/, "");
  return { kind: "receipt", version: 1, sessionId: state.loopSessionId, targetRef, targetSha: diff.targetSha,
    repo: repository(diff.repoRoot), base: diff.base, head: diff.head, diffHash: diff.sha256,
    frameHash: state.frameConfirmation?.frameHash, outcome: state.status, signedOff: true, signerHardware: signerHardware(state), missing: [],
    conditions: (report.conditions || []).map(c => c.id), recordDigest: hash(record), lineageId: state.lineageId };
}

/** @param {string} sessionId */
function invalidateReceipt(sessionId) {
  const dir = path.join(resolveSignoffDir(), sessionId);
  fs.rmSync(path.join(dir, "qualification.sha256"), { force: true });
  fs.rmSync(path.join(dir, "receipt.json"), { force: true });
}

/** @param {State} state @param {ReturnType<typeof import("./consensus-loop.js").finalize>} report */
function writeReceipt(state, report) {
  const sessionId = state.loopSessionId;
  if (!sessionId) return;
  invalidateReceipt(sessionId);
  const payload = receiptPayload(state, report);
  if (!payload) return;
  const receipt = writePayload(sessionId, payload);
  fs.writeFileSync(path.join(resolveSignoffDir(), sessionId, "qualification.sha256"), receipt.digest, { flag: "wx", mode: 0o600 });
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

module.exports = { DEFAULT_KEY, writePrivate, SIGNERS_PATH, defaultBranch, repository, planBinding, checkPayload, quote, scopePayload, acceptancePayload, verify, request, signerHardware, receiptPayload, writeReceipt, invalidateReceipt, currentReceipt };
