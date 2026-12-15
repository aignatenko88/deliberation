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
/** @typedef {{principal:string, keyFingerprint:string, digest:string}} Signature */
/** @typedef {Pick<import("./attest.js").Verification,"allowSoftwareKeysForTest"|"sshKeygen">} TestOptions */
/** @typedef {{signersRef?:string|null, signersFile?:string|null, signingKey?:string}} Config */

/** @param {unknown} value */
const hash = value => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");

/** @param {State} state */
function scopePayload(state) {
  const { decision, bar, requiredChecks, premises = [], outOfScope } = /** @type {import("./consensus-loop.js").Frame} */ (state.frame);
  return { kind: "scope", version: 1, sessionId: state.loopSessionId, decision, bar, requiredChecks, premises,
    ...(outOfScope ? { outOfScope } : {}), materialHash: state.initialMaterialHash, lineageId: state.lineageId };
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
  } catch { return ""; }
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

/** @param {string} cwd */
function defaultRef(cwd) {
  const remote = git(cwd, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD").trim();
  for (const ref of [remote, "refs/remotes/origin/master"]) {
    if (ref && git(cwd, "show-ref", "--verify", ref)) return ref;
  }
  return "refs/heads/master";
}

/** @param {string} cwd @param {Config} config */
function signers(cwd, { signersFile, signersRef }) {
  if (signersFile != null) return path.isAbsolute(signersFile) ? readText(signersFile) : "";
  const ref = signersRef ?? defaultRef(cwd);
  if (!ref || /^-|[:\s\0]/.test(ref)) return "";
  return git(cwd, "show", ref + ":.github/consensus/allowed_signers");
}

/** @param {{reviewRoot:string,config:{consensus?:Config}}} state @param {unknown} payload @param {{signaturePath:string,principal:string}} args @param {TestOptions} [options] */
function verify(state, payload, { signaturePath, principal }, options) {
  const allowedSignersText = signers(state.reviewRoot, state.config.consensus || {});
  const result = attest.verify({ ...options, payload, allowedSignersText, signature: readText(signaturePath),
    principal: typeof principal === "string" ? principal : "" });
  if (result.error === "No allowed signers") return { error: "no-signers", detail: "enroll a key: docs/dev/signing.md" };
  if (!result.ok || !result.keyFingerprint) return { error: "signature-invalid", detail: result.error || "Missing key fingerprint" };
  return { signature: { principal, keyFingerprint: result.keyFingerprint, digest: attest.digest(payload) } };
}

/** @param {string} sessionId @param {{kind:string}} payload */
function writePayload(sessionId, payload) {
  const dir = path.join(resolveSignoffDir(), sessionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payloadPath = path.join(dir, payload.kind + ".json");
  const tmp = payloadPath + "." + randomUUID();
  fs.writeFileSync(tmp, attest.canonical(payload), { flag: "wx", mode: 0o600 });
  try { fs.renameSync(tmp, payloadPath); }
  catch (error) { fs.unlinkSync(tmp); throw error; }
  return { payloadPath, digest: attest.digest(payload) };
}

/** @param {string} value */
function quote(value) {
  if (/[\r\n\0]/.test(value)) throw new Error("Invalid signing path");
  return /^[\w./:@+-]+$/.test(value) ? value : "'" + value.replace(/'/g, "'\\''") + "'";
}

/** @param {string} sessionId @param {{kind:string}} payload @param {Config} config */
function request(sessionId, payload, { signingKey = "~/.ssh/id_ed25519_sk" }) {
  const key = signingKey.startsWith("~/") ? path.join(homedir(), signingKey.slice(2)) : signingKey;
  const script = path.resolve(__dirname, "../scripts/attest.js");
  const { payloadPath, digest } = writePayload(sessionId, payload);
  const command = ["node", script, "sign", "--kind", payload.kind, "--payload", payloadPath, "--key", key, "--out", payloadPath + ".sig"];
  return { payloadPath, digest, command: command.map(quote).join(" ") };
}

/** @param {string} root */
function repository(root) {
  const origin = git(root, "remote", "get-url", "origin").trim();
  const match = /^(?:\w+:\/\/[^/]+\/|(?:[^@/]+@)?[\w.-]+:)([\w.-]+\/[\w.-]+?)\/?$/.exec(origin);
  return match ? match[1].replace(/\.git$/, "") : path.basename(root);
}

/** @param {State} state @param {ReturnType<typeof import("./consensus-loop.js").finalize>} report */
function receiptPayload(state, report) {
  const diff = state.material?.diff;
  if (!diff || state.status !== "converged" || report.signedOff !== true || report.missing?.length !== 0) return;
  const record = {
    ledger: [...(state.carriedLedger || []), ...(state.ledger || [])], risks: state.risks || [], needs: state.needs || [],
    unverified: state.unverified || [], voiceStates: report.voiceStates || state.voiceStates || [], freshPass: state.freshPass ?? null, attempts: state.attempts || [],
  };
  return { kind: "receipt", version: 1, repo: repository(diff.repoRoot), base: diff.base, head: diff.head, diffHash: diff.sha256,
    frameHash: state.frameConfirmation?.frameHash, outcome: state.status, signedOff: true, missing: [],
    conditions: (report.conditions || []).map(c => c.id), recordDigest: hash(record), lineageId: state.lineageId };
}

/** @param {State} state @param {ReturnType<typeof import("./consensus-loop.js").finalize>} report */
function writeReceipt(state, report) {
  const payload = receiptPayload(state, report);
  if (payload && state.loopSessionId) return writePayload(state.loopSessionId, payload);
}

module.exports = { scopePayload, acceptancePayload, verify, request, receiptPayload, writeReceipt };
