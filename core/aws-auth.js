"use strict";
// AWS credentials and Signature Version 4 without the AWS SDK. Credentials come from the
// environment or `aws configure export-credentials`, stay in memory and are never logged.

const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { resolveCommand, commandOnPath } = require("./resolve-bin.js");

const REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
const PROFILE_RE = /^[A-Za-z0-9_.@:+=,/][A-Za-z0-9_.@:+=,/-]*$/;
const DEFAULT_REGION = "us-east-1";
const REFRESH_BEFORE_MS = 5 * 60 * 1000;
// Static keys carry no expiry; re-read them now and then so a rotated key is picked up.
const STATIC_TTL_MS = 15 * 60 * 1000;
const CLI_TIMEOUT_MS = 30000;

/**
 * @typedef {Object} AwsCredentials
 * @property {string} accessKeyId
 * @property {string} secretAccessKey
 * @property {string} [sessionToken]
 */

/** @param {unknown} v @returns {string|undefined} */
const validRegion = (v) => (typeof v === "string" && REGION_RE.test(v.trim()) ? v.trim() : undefined);
/** @param {unknown} v @returns {string|undefined} */
const validProfile = (v) => (typeof v === "string" && PROFILE_RE.test(v.trim()) ? v.trim() : undefined);

/**
 * The region to call. A value not shaped like a region is skipped: it ends up in a host name.
 * @param {unknown} configured
 * @param {Record<string,string|undefined>} [env]
 * @returns {string}
 */
function awsRegion(configured, env = process.env) {
  return validRegion(configured) || validRegion(env.AWS_REGION) || validRegion(env.AWS_DEFAULT_REGION) || DEFAULT_REGION;
}

/**
 * The region an AWS endpoint URL names, or undefined for any other host.
 * @param {string} url
 * @returns {string|undefined}
 */
function regionOfUrl(url) {
  try {
    const m = /\.([a-z]{2}(?:-[a-z]+)+-\d+)\.(?:amazonaws\.com|api\.aws)$/.exec(new URL(url).hostname);
    return m ? m[1] : undefined;
  } catch {
    return undefined;
  }
}

/** @param {string} s */
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** @param {string} data */
const sha256 = (data) => crypto.createHash("sha256").update(data, "utf8").digest("hex");
/** @param {string|Buffer} key @param {string} data */
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data, "utf8").digest();

/**
 * Sign one request (header form). `host`, `x-amz-date` and the session token are always signed.
 * @param {Object} o
 * @param {string} o.method
 * @param {string} o.url
 * @param {string} [o.body]
 * @param {Record<string,string>} [o.headers]
 * @param {string} o.service  the signing name, e.g. "bedrock"
 * @param {string} o.region
 * @param {AwsCredentials} o.credentials
 * @param {Date} [o.now]
 * @returns {Record<string,string>} the headers to send (everything signed except `host`, plus `authorization`)
 */
function signRequest(o) {
  const u = new URL(o.url);
  const amzDate = (o.now || new Date()).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  /** @type {Record<string,string>} */ const signed = {};
  for (const [k, v] of Object.entries(o.headers || {})) signed[k.toLowerCase()] = String(v);
  signed.host = u.host;
  signed["x-amz-date"] = amzDate;
  if (o.credentials.sessionToken) signed["x-amz-security-token"] = o.credentials.sessionToken;
  const names = Object.keys(signed).sort();
  const canonicalHeaders = names.map((n) => `${n}:${signed[n].trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  // The path is encoded once more than it is on the wire (every service but S3).
  const canonicalUri = u.pathname.split("/").map(rfc3986).join("/") || "/";
  const canonicalQuery = [...u.searchParams].map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join("&");
  const canonicalRequest = [o.method.toUpperCase(), canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, sha256(o.body || "")].join("\n");
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${o.credentials.secretAccessKey}`, day), o.region), o.service), "aws4_request");
  const signature = hmac(key, stringToSign).toString("hex");
  const { host: _host, ...send } = signed;
  return { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${o.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

/**
 * An error the bridges classify as `auth`.
 * @param {string} message
 * @returns {Error & {code: string}}
 */
function authError(message) {
  return Object.assign(new Error(message), { code: "missing-auth" });
}

/**
 * One line of a failed credential helper's stderr, safe to show: key ids and any long
 * token-like run are masked, since a broken helper may print what it was fetching.
 * @param {string} stderr
 * @returns {string}
 */
function safeCliReason(stderr) {
  const line = String(stderr || "").trim().split("\n").filter(Boolean).pop() || "";
  return line
    .replace(/\b(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{12,}\b/g, "[redacted]")
    .replace(/[A-Za-z0-9+/=_-]{40,}/g, "[redacted]")
    .slice(0, 200);
}

/**
 * Credentials as they must look to become header values and HMAC keys.
 * @param {AwsCredentials} c
 * @returns {AwsCredentials}
 */
function checkedCredentials(c) {
  const printable = /^[\x21-\x7e]+$/;
  if (!/^[A-Za-z0-9]{1,128}$/.test(c.accessKeyId) || !printable.test(c.secretAccessKey) || (c.sessionToken !== undefined && !printable.test(c.sessionToken))) {
    throw authError("AWS credentials: the access key, secret key or session token is not in the expected format");
  }
  return c;
}

/**
 * Run the AWS CLI and collect its output. Never uses a shell.
 * @param {string[]} args
 * @param {{env?: Record<string,string|undefined>, timeoutMs?: number}} [o]
 * @returns {Promise<{code: (number|null), stdout: string, stderr: string, error?: string}>}
 */
function runAwsCli(args, o = {}) {
  const env = o.env || process.env;
  const target = resolveCommand("aws", { env });
  return new Promise((resolve) => {
    let stdout = "", stderr = "", done = false;
    /** @param {{code: (number|null), error?: string}} r */
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ stdout, stderr, ...r }); };
    /** @type {import("node:child_process").ChildProcess} */ let child;
    try {
      child = spawn(target.cmd, [...target.prefixArgs, ...args], { env: /** @type {NodeJS.ProcessEnv} */ (env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      resolve({ code: null, stdout, stderr, error: String(/** @type {any} */ (e).message || e) });
      return;
    }
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ code: null, error: `aws ${args.slice(0, 2).join(" ")} timed out` }); }, o.timeoutMs || CLI_TIMEOUT_MS);
    child.stdout?.setEncoding("utf8").on("data", (c) => { stdout += c; });
    child.stderr?.setEncoding("utf8").on("data", (c) => { stderr += c; });
    child.on("error", (e) => finish({ code: null, error: /** @type {any} */ (e).code === "ENOENT" ? "the AWS CLI (aws) is not on PATH" : String(e.message || e) }));
    child.on("close", (code) => finish({ code }));
  });
}

/**
 * A credential source: the environment's access key, else the AWS CLI; a profile always uses the CLI.
 * @param {Object} [o]
 * @param {string} [o.profile]  AWS CLI profile name; absent means the CLI's own default chain
 * @param {Record<string,string|undefined>} [o.env]
 * @param {() => number} [o.now]
 * @param {typeof runAwsCli} [o.run]  injectable for tests
 * @returns {{get: () => Promise<AwsCredentials>, available: () => {ok: boolean, reason?: string}, source: () => string, region: () => Promise<string|undefined>}}
 */
function makeAwsCredentials(o = {}) {
  const env = o.env || process.env;
  const now = o.now || Date.now;
  const run = o.run || runAwsCli;
  const profile = validProfile(o.profile);
  const profileArgs = profile ? ["--profile", profile] : [];
  /** @returns {AwsCredentials|null} */
  const fromEnv = () => {
    if (profile || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) return null;
    return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) };
  };
  const inEnv = () => fromEnv() !== null;
  /** @type {{creds: AwsCredentials, until: number}|null} */ let cached = null;
  /** @type {Promise<AwsCredentials>|null} */ let pending = null;

  async function fromCli() {
    const r = await run(["configure", "export-credentials", "--format", "process", ...profileArgs], { env });
    if (r.error) throw authError(`AWS credentials: ${r.error}`);
    if (r.code !== 0) {
      throw authError(`AWS credentials${profile ? ` (profile ${profile})` : ""}: ${safeCliReason(r.stderr) || `aws exited with code ${r.code}`}`);
    }
    /** @type {any} */ let j;
    try { j = JSON.parse(r.stdout); } catch { j = null; }
    if (!j || typeof j.AccessKeyId !== "string" || typeof j.SecretAccessKey !== "string") {
      throw authError("AWS credentials: `aws configure export-credentials` returned no access key");
    }
    const expires = typeof j.Expiration === "string" ? Date.parse(j.Expiration) : NaN;
    const until = Number.isFinite(expires) ? expires - REFRESH_BEFORE_MS : now() + STATIC_TTL_MS;
    const creds = checkedCredentials({ accessKeyId: j.AccessKeyId, secretAccessKey: j.SecretAccessKey, ...(typeof j.SessionToken === "string" && j.SessionToken ? { sessionToken: j.SessionToken } : {}) });
    cached = { creds, until };
    return creds;
  }

  return {
    source: () => (inEnv() ? "environment" : profile ? `AWS CLI profile ${profile}` : "AWS CLI"),
    available() {
      if (inEnv() || commandOnPath("aws", { env })) return { ok: true };
      return { ok: false, reason: profile ? "the AWS CLI (aws) is not on PATH" : "no AWS credentials: AWS_ACCESS_KEY_ID is unset and the AWS CLI (aws) is not on PATH" };
    },
    async get() {
      const direct = fromEnv();
      if (direct) return checkedCredentials(direct);
      if (cached && now() < cached.until) return cached.creds;
      // One CLI run serves every call that arrives while it is in flight.
      if (!pending) pending = fromCli().finally(() => { pending = null; });
      return pending;
    },
    async region() {
      const r = await run(["configure", "get", "region", ...profileArgs], { env });
      return r.code === 0 ? validRegion(r.stdout) : undefined;
    },
  };
}

/**
 * Request signing shaped for the OpenAI-compatible provider's `auth` option.
 * @param {Object} o
 * @param {string} o.region
 * @param {string} [o.service]
 * @param {ReturnType<typeof makeAwsCredentials>} o.credentials
 * @param {() => number} [o.now]
 * @returns {{health: () => {ok: boolean, reason?: string}, sign: (r: {method: string, url: string, body?: string}) => Promise<Record<string,string>>}}
 */
function makeAwsSigner(o) {
  const now = o.now || Date.now;
  return {
    health: () => o.credentials.available(),
    async sign(r) {
      const u = new URL(r.url);
      // The session token travels in a header, so only TLS or the local machine may see it.
      if (u.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) {
        throw authError(`AWS-signed requests need an https endpoint (got ${u.protocol}//${u.host})`);
      }
      const credentials = await o.credentials.get();
      return signRequest({ ...r, service: o.service || "bedrock", region: o.region, credentials, now: new Date(now()) });
    },
  };
}

module.exports = { signRequest, makeAwsCredentials, makeAwsSigner, runAwsCli, awsRegion, regionOfUrl, validRegion, validProfile, DEFAULT_REGION };
