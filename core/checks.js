"use strict";

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { defaultBranch, repository, planBinding } = require("./signing.js");
const { binding, SignoffError } = require("./signoff.js");
const { snapshot } = require("./review-material.js");
const { scrubSecrets } = require("./sessions.js");

const CHECKS_PATH = ".github/consensus/checks.json";
const SECRET = /(_KEY|_TOKEN|_SECRET|PASSWORD|CREDENTIAL)S?$|^(AWS_|GH_|GITHUB_|OPENAI|ANTHROPIC|GEMINI|GOOGLE|XAI|OPENROUTER)/i;

/** @typedef {{id:string, argv:string[], timeoutSec:number, passPatterns:RegExp[], failPatterns:RegExp[], minMatches:number, checksSource:string}} Check */
/** @typedef {{reviewRoot:string, reviewFiles:string[], diff?:import("./review-material.js").DiffRefs}} Workspace */
/** @typedef {Awaited<ReturnType<typeof run>>} CheckRun */

/** @param {unknown} value @param {string} name @param {string[]} [allowed] @returns {Record<string, unknown>} */
function object(value, name, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(name + " must be an object");
  const extra = allowed && Object.keys(value).find(key => !allowed.includes(key));
  if (extra !== undefined) throw new Error("unknown key " + name + "." + extra);
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {unknown} list @param {string} name @param {boolean} required */
function patterns(list, name, required) {
  if (!Array.isArray(list) || (required && !list.length)) throw new Error(name + " must be " + (required ? "a non-empty" : "an") + " array");
  return list.map((source, i) => {
    if (typeof source !== "string") throw new Error(name + "[" + i + "] must be a string");
    try { return new RegExp(source, "m"); }
    catch { throw new Error(name + "[" + i + "] is not a valid regular expression"); }
  });
}

/** @param {unknown} input @param {string} checksSource */
function parse(input, checksSource) {
  const file = object(input, CHECKS_PATH, ["version", "checks"]);
  if (file.version !== 1) throw new Error("expected version 1");
  /** @type {Map<string, Check>} */
  const checks = new Map();
  for (const [id, value] of Object.entries(object(file.checks, "checks"))) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new Error("invalid check id " + id);
    const { description, argv, timeoutSec = 600, passPatterns, failPatterns = [], minMatches = 1 } =
      object(value, id, ["description", "argv", "timeoutSec", "passPatterns", "failPatterns", "minMatches"]);
    if (description !== undefined && typeof description !== "string") throw new Error(id + ".description must be a string");
    if (!Array.isArray(argv) || !argv.length || argv.length > 32
      || argv.some(arg => typeof arg !== "string" || !arg || arg.includes("\0") || [...arg].length > 512)) {
      throw new Error(id + ".argv must have 1..32 non-empty strings of up to 512 characters without NUL");
    }
    if (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
      throw new Error(id + ".timeoutSec must be an integer in 1..3600");
    }
    if (typeof minMatches !== "number" || !Number.isSafeInteger(minMatches) || minMatches < 1) {
      throw new Error(id + ".minMatches must be a positive integer");
    }
    checks.set(id, { id, argv, timeoutSec, minMatches, checksSource,
      passPatterns: patterns(passPatterns, id + ".passPatterns", true), failPatterns: patterns(failPatterns, id + ".failPatterns", false) });
  }
  return checks;
}

/** @param {string} root */
function load(root) {
  const source = defaultBranch(root);
  if (!source) return;
  let blob;
  try {
    blob = execFileSync("git", ["-C", root, "cat-file", "blob", source.commit + ":" + CHECKS_PATH],
      { stdio: ["ignore", "pipe", "ignore"], timeout: 10000, maxBuffer: 64 * 1024, windowsHide: true });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOBUFS") throw new Error("exceeds 64 KiB");
    return;
  }
  const input = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(blob));
  return parse(input, repository(root) + "@" + source.ref + " " + source.commit);
}

/** @param {string} root @param {string[]} required */
function resolveChecks(root, required) {
  const ids = required.filter(check => check.startsWith("check:")).map(check => check.slice(6));
  if (!ids.length) return [];
  let checks;
  try { checks = load(root); }
  catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    throw new SignoffError("unknown-check", ids.join(", ") + ": invalid " + CHECKS_PATH + ": " + problem + ". No checks available", ids);
  }
  if (!checks) throw new SignoffError("unknown-check", ids.join(", ") + ": the repo has no checks file on the remote default branch", ids);
  const selected = [], missing = [];
  for (const id of ids) {
    const check = checks.get(id);
    if (check) selected.push(check);
    else missing.push(id);
  }
  if (missing.length) {
    const available = [...checks.keys()].join(", ") || "none";
    throw new SignoffError("unknown-check", missing.join(", ") + ": available ids: " + available, missing);
  }
  return selected;
}

/** @param {Workspace} state */
function snapshotHash(state) {
  const snap = snapshot(state.reviewRoot, state.reviewFiles, state.diff, true);
  if ("error" in snap) throw new SignoffError("material-changed", "Cannot verify check material");
  return binding(snap).materialHash;
}

/** @param {RegExp} pattern @param {string} text @param {number} min */
function enoughMatches(pattern, text, min) {
  if (min === 1) return pattern.test(text);
  for (const match of text.matchAll(new RegExp(pattern.source, "gm"))) {
    if (--min === 0) return true;
  }
  return false;
}

/** @typedef {{exitCode:number|null, signal:string|null, timedOut:boolean, output:Buffer, failure:string|null}} Execution */
/** @param {string} cwd @param {Check} check @returns {Promise<Execution>} */
function execute(cwd, { argv, timeoutSec }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "deliberation-check-"));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !SECRET.test(name))),
    ...Object.fromEntries(["CONFIG", "CACHE", "DATA", "STATE"].map(kind => ["XDG_" + kind + "_HOME", path.join(home, kind.toLowerCase())])) };
  const group = process.platform !== "win32";
  return new Promise(resolve => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0, overflow = false, timedOut = false, done = false;
    const child = spawn(argv[0], argv.slice(1), { cwd, env, detached: group, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const kill = () => {
      try { if (group && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutSec * 1000);
    /** @param {Buffer} chunk */
    const collect = chunk => {
      if (overflow) return;
      size += chunk.length;
      if (size > 16 * 1024 * 1024) { overflow = true; kill(); return; }
      chunks.push(chunk);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    /** @param {number|null} exitCode @param {string|null} signal @param {string|null} error */
    const finish = (exitCode, signal, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (group && child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* group already gone */ } }
      fs.rmSync(home, { recursive: true, force: true });
      const failure = timedOut ? "timeout" : overflow ? "output-limit" : error
        ? error : exitCode === 0 ? null : exitCode !== null ? "exit-code-" + exitCode : signal || "execution-error";
      resolve({ exitCode, signal, timedOut, failure, output: Buffer.concat(chunks) });
    };
    child.on("error", error => finish(null, null, String(/** @type {NodeJS.ErrnoException} */ (error).code || "execution-error")));
    child.on("close", (code, signal) => finish(code, signal, null));
  });
}

/** @param {Workspace & Parameters<typeof planBinding>[0]} state @param {Check} check */
async function run(state, check) {
  const { id, argv, passPatterns, failPatterns, minMatches, checksSource } = check;
  const plan = planBinding(state);
  const materialHash = snapshotHash(state);
  const start = Date.now();
  const { exitCode, signal, timedOut, failure, output } = await execute(state.reviewRoot, check);
  const durationMs = Date.now() - start;
  const changed = snapshotHash(state) !== materialHash;
  const text = output.toString("utf8");
  let reason = changed ? "material-changed" : failure;
  if (!reason && failPatterns.some(pattern => pattern.test(text))) reason = "fail-pattern";
  if (!reason && !passPatterns.every(pattern => enoughMatches(pattern, text, minMatches))) reason = "pass-pattern-missing";
  return { id, argv, exitCode, signal, timedOut, durationMs, outputDigest: createHash("sha256").update(output).digest("hex"),
    tail: scrubSecrets(text).slice(-4000), passed: reason === null, reason, ...plan, materialHash, checksSource, ranAt: new Date(start).toISOString() };
}

module.exports = { resolveChecks, run, snapshotHash };
