"use strict";

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { exportTree } = require("./walker-snapshot.js");
const { readReviewFile, PER_FILE_CAP } = require("./review-files.js");
const { planBinding, localGitEnv } = require("./signing.js");
const { binding, SignoffError } = require("./signoff.js");
const { snapshot } = require("./review-material.js");
const { scrubSecrets } = require("./sessions.js");

const CHECKS_PATH = ".github/consensus/checks.json";
/** @typedef {import("./signing.js").Policy} Policy */
/** @typedef {{id:string, argv:string[], timeoutSec:number, passPatterns:RegExp[], failPatterns:RegExp[], minMatches:number, checksSource:string}} Check */
/** @typedef {{reviewRoot:string, reviewFiles:string[], material:import("./review-material.js").Material, dispatchMaterial?:import("./review-material.js").Material, planVersion?:number, diff?:import("./review-material.js").DiffRefs}} Workspace */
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

/** @param {string} root @param {Policy} source */
function load(root, source) {
  let blob;
  try {
    blob = execFileSync("git", ["--no-replace-objects", "-C", root, "cat-file", "blob", source.commit + ":" + CHECKS_PATH],
      { env: localGitEnv(), stdio: ["ignore", "pipe", "ignore"], timeout: 10000, maxBuffer: 64 * 1024, windowsHide: true });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOBUFS") throw new Error("exceeds 64 KiB");
    return;
  }
  const input = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(blob));
  return parse(input, source.repository + "@" + source.ref + " " + source.commit);
}

/** @param {string} root @param {string[]} required @param {Policy} source */
function resolveChecks(root, required, source) {
  const ids = required.filter(check => check.startsWith("check:")).map(check => check.slice(6));
  if (!ids.length) return [];
  let checks;
  try { checks = load(root, source); }
  catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    throw new SignoffError("unknown-check", ids.join(", ") + ": invalid " + CHECKS_PATH + " at " + source.ref + ": " + problem + ". No checks available", ids);
  }
  if (!checks) throw new SignoffError("unknown-check", ids.join(", ") + ": no checks file at " + source.ref, ids);
  const selected = [], missing = [];
  for (const id of ids) {
    const check = checks.get(id);
    if (check) selected.push(check);
    else missing.push(id);
  }
  if (missing.length) {
    const available = [...checks.keys()].join(", ") || "none";
    throw new SignoffError("unknown-check", missing.join(", ") + " at " + source.ref + ": available ids: " + available, missing);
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
function countMatches(pattern, text, min) {
  if (min === 1) return Number(pattern.test(text));
  let count = 0;
  for (const match of text.matchAll(new RegExp(pattern.source, "gm"))) {
    if (++count >= min) break;
  }
  return count;
}

/** @param {Workspace} state @param {string} dir */
function overlayTree(state, dir) {
  const { reviewRoot, material } = state;
  const head = material.diff?.head ?? material.gitHead;
  if (binding({ material: state.dispatchMaterial }).materialHash !== binding(state).materialHash) throw new Error("Material differs from agreement");
  if (!head) throw new Error("No reviewed commit");
  const snap = snapshot(reviewRoot, state.reviewFiles, state.diff);
  if ("error" in snap || binding(snap).materialHash !== binding(state).materialHash) throw new Error("Reviewed material changed");
  const root = path.join(dir, "tree");
  fs.mkdirSync(root);
  const objects = path.join(dir, "objects");
  fs.mkdirSync(objects);
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index"), GIT_NO_REPLACE_OBJECTS: "1" };
  /** @param {string[]} args */
  const git = args => execFileSync("git", ["-c", "core.hooksPath=" + dir, "-c", "core.fsmonitor=false", ...args],
    { cwd: reviewRoot, env, encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trimEnd();
  const prefix = git(["rev-parse", "--show-prefix"]);
  if (prefix && !path.resolve(root, prefix).startsWith(root + path.sep)) throw new Error("Invalid review root");
  const alternate = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  Object.assign(env, { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(alternate) });
  git(["read-tree", head]);
  for (const file of snap.files) {
    const name = prefix + file.path.split(path.sep).join("/");
    const mode = git(["--literal-pathspecs", "ls-files", "-s", "--", file.path]).startsWith("100755 ") ? "100755" : "100644";
    const overlay = path.join(dir, "overlay");
    fs.writeFileSync(overlay, file.text);
    const blob = git(["hash-object", "--no-filters", "-w", overlay]);
    git(["update-index", "--add", "--cacheinfo", mode, blob, name]);
  }
  const tree = git(["write-tree"]);
  return { tree, prefix, root, env };
}

/** @param {Workspace} state */
function evidenceTree(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deliberation-evidence-"));
  try { return overlayTree({ ...state, dispatchMaterial: state.material }, dir).tree; }
  catch { throw new SignoffError("checks-tree-mismatch", "Cannot identify the reviewed tree"); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** @param {Workspace} state @param {string} dir */
function prepare(state, dir) {
  const { reviewRoot, material } = state;
  const { tree, prefix, root, env } = overlayTree(state, dir);
  exportTree(reviewRoot, tree, root, env);
  const cwd = path.resolve(root, prefix);
  if (fs.realpathSync.native(cwd) !== cwd) throw new Error("Invalid execution directory");
  const modules = path.join(reviewRoot, "node_modules");
  const dependencies = fs.existsSync(modules) ? fs.realpathSync.native(modules) : null;
  if (dependencies) fs.symlinkSync(dependencies, path.join(cwd, "node_modules"), "junction");
  const matches = () => material.files.every(file => {
    try {
      const { text } = readReviewFile(cwd, file.path, PER_FILE_CAP);
      return createHash("sha256").update(text).digest("hex") === file.sha256;
    } catch { return false; }
  });
  if (!matches()) throw new Error("Reviewed file hash mismatch");
  return { cwd, tree, prefix, dependencies, matches };
}

/** @param {Workspace} state */
function prepareCheck(state) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "deliberation-check-"));
  const remove = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  try { return { ...prepare(state, dir), home: path.join(dir, "home"), remove }; }
  catch (error) {
    remove();
    throw new SignoffError("checks-tree-mismatch", error instanceof Error ? error.message : "Cannot export reviewed tree");
  }
}

/** @param {Pick<Workspace,"material"> & Parameters<typeof planBinding>[0] & {loopSessionId:string, policy:Policy}} state @param {Pick<Check,"id"|"argv">} check @param {{tree:string, prefix:string, dependencies:string|null}} context @param {string} [nonce] */
function runPayload(state, check, { tree, prefix, dependencies }, nonce = randomUUID()) {
  return { kind: "check-run", version: 1, sessionId: state.loopSessionId, policyCommit: state.policy.commit,
    check: check.id, argv: check.argv, tree, prefix, dependencies, head: state.material.diff?.head ?? state.material.gitHead,
    policy: state.policy, materialHash: binding(state).materialHash, ...planBinding(state), nonce };
}

/** @typedef {{exitCode:number|null, signal:string|null, timedOut:boolean, output:Buffer, failure:string|null}} Execution */
/** @param {string} cwd @param {string} home @param {Check} check @returns {Promise<Execution>} */
function execute(cwd, home, { argv, timeoutSec }) {
  const env = { HOME: home,
    ...Object.fromEntries(["PATH", "LANG", "LC_ALL", "TERM", "TZ"].map(name => [name, process.env[name]])),
    ...Object.fromEntries(["CONFIG", "CACHE", "DATA", "STATE"].map(kind => ["XDG_" + kind + "_HOME", path.join(home, kind.toLowerCase())])) };
  for (const kind of ["config", "cache", "data", "state"]) fs.mkdirSync(path.join(home, kind), { recursive: true, mode: 0o700 });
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
      const failure = timedOut ? "timeout" : overflow ? "output-limit" : error
        ? error : exitCode === 0 ? null : exitCode !== null ? "exit-code-" + exitCode : signal || "execution-error";
      resolve({ exitCode, signal, timedOut, failure, output: Buffer.concat(chunks) });
    };
    child.on("error", error => finish(null, null, String(/** @type {NodeJS.ErrnoException} */ (error).code || "execution-error")));
    child.on("close", (code, signal) => finish(code, signal, null));
  });
}

/** @param {Workspace} state @param {Check} check @param {ReturnType<typeof prepareCheck>} prepared @param {ReturnType<typeof runPayload>} payload @param {import("./signing.js").Signature} signature */
async function run(state, check, prepared, payload, signature) {
  const { id, argv, passPatterns, failPatterns, minMatches, checksSource } = check;
  const { materialHash, planVersion, planHash, tree, prefix, dependencies, nonce, policyCommit } = payload;
  const start = Date.now();
  const { exitCode, signal, timedOut, failure, output } = await execute(prepared.cwd, prepared.home, check);
  const durationMs = Date.now() - start;
  const exportMatches = prepared.matches();
  const afterHash = snapshotHash(state);
  const changed = !exportMatches || afterHash !== materialHash;
  const text = output.toString("utf8");
  let reason = changed ? "material-changed" : failure;
  const failHit = reason ? null : failPatterns.findIndex(pattern => pattern.test(text));
  if (failHit !== null && failHit >= 0) reason = "fail-pattern";
  const matchCounts = [];
  for (const pattern of passPatterns) {
    if (reason) break;
    const count = countMatches(pattern, text, minMatches);
    matchCounts.push(count);
    if (count < minMatches) reason = "pass-pattern-missing";
  }
  return { id, argv, tree, executedTree: prepared.tree, prefix, dependencies, nonce, planVersion, planHash, policyCommit, signature, exitCode, signal, timedOut, durationMs,
    failHit, matchCounts, exportMatches, afterHash, outputDigest: createHash("sha256").update(output).digest("hex"),
    tail: scrubSecrets(text).slice(-4000), passed: reason === null, reason, materialHash, checksSource, ranAt: new Date(start).toISOString() };
}

module.exports = { evidenceTree, load, resolveChecks, prepareCheck, runPayload, run, snapshotHash };
