"use strict";

const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const NAMESPACE = "deliberation-signoff@v1";
const SK_TYPES = ["sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com"];
const FIRST_KEY = "first key must be enrolled by a pull request the maintainer merges";

/** @type {Record<string, string[]>} */
const FIELDS = {
  scope: ["userRequest", "decisionClass", "paths", "decision", "bar", "requiredChecks", "premises", "materialHash", "lineageId"],
  "check-run": ["sessionId", "policyCommit", "check", "argv", "tree", "materialHash", "planVersion", "planHash", "nonce"],
  "check-evidence": ["sessionId", "policyCommit", "check", "evidence", "planVersion", "planHash", "materialHash", "lineageId"],
  "unverified-acceptance": ["sessionId", "unverifiedDigest", "items"],
  receipt: ["repo", "base", "head", "diffHash", "frameHash", "outcome", "signedOff", "missing", "conditions", "recordDigest", "lineageId"],
  attestation: ["repo", "pr", "head", "receiptDigest"],
  "signers-change": ["oldSignersDigest", "newSignersDigest"],
};
const ARRAYS = new Set(["paths", "requiredChecks", "premises", "items", "missing", "conditions"]);

/** @param {string} text */
const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function plain(value) {
  return typeof value === "object" && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/** @param {unknown} value @returns {string} */
function encode(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + Array.from(value, encode).join(",") + "]";
  if (!plain(value)) throw new TypeError("Expected plain JSON values");
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + encode(value[key])).join(",") + "}";
}

/** @param {unknown} input */
function canonical(input) {
  if (!plain(input)) throw new TypeError("Expected a plain payload object");
  const payload = { ...input };
  const { kind, version } = payload;
  if (!Object.hasOwn(payload, "kind") || typeof kind !== "string" || !Object.hasOwn(FIELDS, kind)) throw new TypeError("Unknown payload kind");
  if (!Object.hasOwn(payload, "version") || version !== 1) throw new TypeError("Expected payload version 1");
  for (const field of FIELDS[kind]) {
    const value = payload[field];
    const valid = field === "argv" ? Array.isArray(value) && value.length > 0 && value.every(arg => typeof arg === "string" && arg && !arg.includes("\0"))
      : ARRAYS.has(field) ? Array.isArray(value)
      : field === "signedOff" ? typeof value === "boolean"
      : field === "planHash" ? typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
      : field === "pr" || field === "planVersion" ? typeof value === "number" && Number.isSafeInteger(value) && value > 0
      : typeof value === "string" && value.trim();
    if (!valid || !Object.hasOwn(payload, field)) throw new TypeError(`Missing or invalid ${kind} field: ${field}`);
  }
  return encode(payload);
}

/** @param {unknown} payload */
const digest = payload => sha256(canonical(payload));

/** @param {string} text */
function parseAllowedSigners(text) {
  const entries = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (/^[ \t]*(?:#|$)/.test(line)) continue;
    const prefix = `allowed_signers line ${index + 1}: `;
    const match = /^[ \t]*([^\s]+)[ \t]+(.+)$/.exec(line);
    if (!match || line.includes("\0")) throw new Error(prefix + "invalid entry");
    const [, principal, rest] = match;
    const options = [];
    let fields = rest;
    if (/^(?:no-touch-required|cert-authority|[\w-]+=)/i.test(rest)) {
      const list = /^((?:[^" \t]|"[^"]*")+)[ \t]+(.+)$/.exec(rest);
      if (!list) throw new Error(prefix + "invalid options");
      fields = list[2];
      for (const option of list[1].match(/(?:[^",]|"[^"]*")+/g) || []) {
        if (/^no-touch-required(?:=|$)/i.test(option)) throw new Error(prefix + "no-touch-required is forbidden");
        if (/^cert-authority(?:=|$)/i.test(option)) throw new Error(prefix + "cert-authority is forbidden");
        options.push(option);
      }
    }
    const [keyType, key] = fields.split(/[ \t]+/, 2);
    const hardware = SK_TYPES.includes(keyType);
    if (!hardware && keyType !== "ssh-ed25519") {
      throw new Error(prefix + "unsupported key type " + keyType);
    }
    if (!key || !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) throw new Error(prefix + "invalid public key");
    entries.push({ principal, keyType, hardware, key, options });
  }
  return entries;
}

/** @template T @param {(directory: string) => T} run */
function withTempDir(run) {
  const directory = fs.mkdtempSync(join(tmpdir(), "deliberation-attest-"));
  try {
    return run(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** @param {string} keyPath @param {string} [sshKeygen] */
function probeKey(keyPath, sshKeygen = "ssh-keygen") {
  /** @type {NodeJS.ProcessEnv} */ const env = { ...process.env, SSH_ASKPASS_REQUIRE: "never", LC_ALL: "C" };
  delete env.SSH_AUTH_SOCK;
  const info = spawnSync(sshKeygen, ["-lf", keyPath], { env, timeout: 5000, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  if (info.error) throw info.error;
  if (info.status !== 0) throw new Error(info.stderr.trim() || "Cannot identify signing key");
  const hardware = /^.*\((?:ED25519|ECDSA)-SK\)$/.test(info.stdout.trim());
  if (!hardware) {
    const probe = spawnSync(sshKeygen, ["-y", "-P", "", "-f", keyPath], { env, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", timeout: 5000 });
    if (probe.error) throw probe.error;
    if (probe.signal) throw new Error("Signing key passphrase check interrupted");
    if (probe.status === 0) throw new Error("the signing key has no passphrase; set one with ssh-keygen -p -f " + keyPath);
    if (probe.stderr && !/incorrect passphrase/i.test(probe.stderr)) throw new Error("Cannot verify key protection");
  }
  return { hardware, fingerprint: info.stdout.split(/\s+/)[1] };
}

const STDIN_ASKPASS = join(__dirname, "..", "scripts", "askpass-stdin.sh");

/**
 * `passphrase` reaches ssh-keygen over a pipe. It is never in an argument, a variable or a file,
 * where another process could read it. A wrong one throws an error with `wrongPassphrase`.
 * @param {{payload:unknown, keyPath:string, askpass?:string|null, passphrase?:string, sshKeygen?:string}} args
 */
function sign({ payload, keyPath, askpass, passphrase, sshKeygen = "ssh-keygen" }) {
  return withTempDir(directory => {
    const file = join(directory, "payload");
    fs.writeFileSync(file, canonical(payload));
    const env = { ...process.env };
    delete env.SSH_AUTH_SOCK;
    const piped = passphrase !== undefined;
    if (piped) askpass = STDIN_ASKPASS;
    if (askpass !== undefined) {
      env.SSH_ASKPASS_REQUIRE = askpass ? "force" : "never";
      if (askpass) env.SSH_ASKPASS = askpass;
      else delete env.SSH_ASKPASS;
    }
    probeKey(keyPath, sshKeygen);
    const result = spawnSync(sshKeygen, ["-Y", "sign", "-f", keyPath, "-n", NAMESPACE, file],
      piped ? { env: { ...env, LC_ALL: "C" }, input: passphrase + "\n", stdio: ["pipe", "ignore", "pipe"], encoding: "utf8" } : { env, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw Object.assign(new Error("ssh-keygen signing failed"), piped && /incorrect passphrase/i.test(String(result.stderr)) ? { wrongPassphrase: true } : {});
    }
    return fs.readFileSync(file + ".sig", "utf8");
  });
}

// OpenSSH 9.6 verifies the signed FIDO flags but does not require user presence for -Y verify.
/** @param {string} signature */
function signatureKey(signature) {
  const armor = /^-----BEGIN SSH SIGNATURE-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END SSH SIGNATURE-----\r?\n?$/.exec(signature);
  if (!armor) throw new Error("Invalid SSH signature armor");
  let data = Buffer.from(armor[1], "base64").subarray(10); // SSHSIG magic and uint32 version
  function readString() {
    const end = 4 + data.readUInt32BE();
    if (end > data.length) throw new Error("Truncated SSH signature");
    const field = data.subarray(4, end);
    data = data.subarray(end);
    return field;
  }
  for (let i = 0; i < 4; i++) readString(); // public key, namespace, reserved, hash algorithm
  data = readString();
  const type = readString().toString("utf8");
  if (type === "ssh-ed25519") return { keyType: type, hardware: false };
  readString();
  if (!SK_TYPES.includes(type) || data.length !== 5 || !(data[0] & 1)) {
    throw new Error("Expected a security key signature with user presence");
  }
  return { keyType: type, hardware: true };
}

/** @typedef {{principal:string, signature:string, sshKeygen?:string}} Verification */
/** @typedef {{ok:true, principal:string, keyFingerprint?:string, keyType:string, hardware:boolean, error?:never} | {ok:false, principal:string, error:string}} Result */
/** @param {string} principal @param {unknown} error @returns {Result} */
function failure(principal, error) {
  return { ok: false, principal, error: error instanceof Error ? error.message : String(error) };
}

/** @param {Verification & {payload:unknown, allowedSignersText:string}} args @returns {Result} */
function verify({ payload, signature, allowedSignersText, principal, sshKeygen = "ssh-keygen" }) {
  try {
    const entries = parseAllowedSigners(allowedSignersText);
    if (!entries.length) return failure(principal, "No allowed signers");
    if (!principal.trim()) return failure(principal, "Missing principal");
    const input = canonical(payload);
    return withTempDir(directory => {
      const signers = join(directory, "allowed_signers");
      const sig = join(directory, "payload.sig");
      fs.writeFileSync(signers, allowedSignersText);
      fs.writeFileSync(sig, signature);
      const file = join(directory, "payload");
      fs.writeFileSync(file, input);
      const stdin = fs.openSync(file, "r");
      let result;
      try {
        result = spawnSync(sshKeygen, ["-Y", "verify", "-f", signers, "-I", principal, "-n", NAMESPACE, "-s", sig],
          { stdio: [stdin, "pipe", "pipe"], encoding: "utf8" });
      } finally {
        fs.closeSync(stdin);
      }
      if (result.error) throw result.error;
      if (result.status !== 0) return failure(principal, result.stderr.trim() || result.stdout.trim() || "ssh-keygen verification failed");
      const keyFingerprint = result.stdout.trim().match(/SHA256:[A-Za-z0-9+/]+$/)?.[0];
      return { ok: true, principal, keyFingerprint, ...signatureKey(signature) };
    });
  } catch (error) {
    return failure(principal, error);
  }
}

/** @param {Verification & {baseSignersText?:string | null, newSignersText:string}} args @returns {Result} */
function verifySignersChange({ baseSignersText, newSignersText, signature, principal, sshKeygen }) {
  try {
    if (!baseSignersText || !parseAllowedSigners(baseSignersText).length) return failure(principal, FIRST_KEY);
    parseAllowedSigners(newSignersText);
    const payload = { kind: "signers-change", version: 1, oldSignersDigest: sha256(baseSignersText), newSignersDigest: sha256(newSignersText) };
    return verify({ payload, signature, principal, allowedSignersText: baseSignersText, sshKeygen });
  } catch (error) {
    return failure(principal, error);
  }
}

module.exports = { NAMESPACE, canonical, digest, parseAllowedSigners, probeKey, sign, verify, verifySignersChange };
