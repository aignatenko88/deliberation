"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { resolveSnapshotsDir } = require("./paths.js");
const { snapshotReviewFiles, PER_FILE_CAP, TOTAL_CAP } = require("./review-files.js");
const { parseRemote } = require("./project.js");
const { unifiedDiff } = require("./review-diff.js");

/** @typedef {{target:string,head:string}} DiffRefs */
/** @typedef {{files:{path:string,sha256:string|null}[],gitHead:string|null,diff?:ReturnType<typeof gitDiff>["refs"]}} Material */
/** @param {string} text */
const digest = text => createHash("sha256").update(text).digest("hex");

const tooLarge = Object.freeze({ error: "material-too-large", message: "Review material exceeds the inline limits. Split the decision into smaller reviews." });

/** @param {{error:string,reason?:string}} failure */
function inputError(failure) {
  return failure.reason?.startsWith("over the ") ? tooLarge : failure;
}

/** @param {import("./review-files.js").ReviewBlock[]} files @param {string[]} voices */
function fitsInline(files, voices) {
  const cap = (/** @type {string} */ key) => Number(process.env[key]) > 0 ? Math.floor(Number(process.env[key])) : Infinity;
  const grok = voices.some(v => v.split(":")[0] === "grok");
  const other = voices.some(v => v.split(":")[0] !== "grok");
  const each = Math.min(grok ? cap("GROK_INLINE_MAX_BYTES") : Infinity, other ? cap("OPENROUTER_INLINE_MAX_BYTES") : Infinity);
  return files.every(f => f.bytes <= each) && (!other || files.reduce((n, f) => n + f.bytes, 0) <= cap("OPENROUTER_INLINE_MAX_TOTAL_BYTES"));
}

/** @param {string} hash */
function readBlob(hash) {
  const file = path.join(resolveSnapshotsDir(), hash);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > PER_FILE_CAP) throw new Error("Invalid review snapshot");
  const text = fs.readFileSync(file, "utf8");
  if (digest(text) !== hash) throw new Error("Snapshot hash mismatch");
  return text;
}

/** @param {string} text */
function store(text) {
  const dir = resolveSnapshotsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = digest(text);
  try { fs.writeFileSync(path.join(dir, hash), text, { flag: "wx", mode: 0o600 }); }
  catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw e;
    readBlob(hash);
  }
  return hash;
}

/** @param {string} cwd @param {string[]} args */
function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 10000, maxBuffer: PER_FILE_CAP, windowsHide: true });
}

/** @param {string} cwd @param {DiffRefs} diff */
function gitDiff(cwd, diff) {
  /** @param {string} ref */
  const commit = ref => git(cwd, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}").toString().trim();
  const repoRoot = git(cwd, "rev-parse", "--show-toplevel").toString().trimEnd();
  const targetSha = commit(diff.target), head = commit(diff.head);
  const base = git(cwd, "merge-base", targetSha, head).toString().trim();
  const bytes = git(repoRoot, "diff", "--no-relative", "--no-ext-diff", "--no-textconv", "--no-color", base, head, "--");
  const text = bytes.toString("utf8");
  if (bytes.includes(0) || !Buffer.from(text).equals(bytes)) throw new Error("Invalid diff text");
  return {
    refs: { repoRoot, target: diff.target, targetSha, base, head, headRef: diff.head, sha256: digest(text) },
    block: { path: "review.diff", id: "review:review.diff", real: "", text, bytes: bytes.length },
  };
}

/**
 * At adjudication missing or unreadable paths must end the run, including when another
 * path changed too. Keep the good hashes and record null for each unreadable path.
 * @param {string} root
 * @param {string[]} paths
 * @param {DiffRefs|undefined} diff
 * @param {boolean} [adjudicating]
 */
function snapshot(root, paths, diff, adjudicating = false) {
  /** @type {Material} */
  const material = { files: [], gitHead: null };
  try { material.gitHead = git(root, "rev-parse", "--verify", "HEAD").toString().trim(); } catch { /* non-repository or unborn branch */ }
  /** @type {import("./review-files.js").ReviewBlock[]} */
  const files = [];
  let left = TOTAL_CAP;
  for (const name of paths) {
    const snap = snapshotReviewFiles(root, [name]);
    if ("error" in snap || snap.files[0].bytes > left) {
      if (!adjudicating) return "error" in snap ? inputError(snap) : tooLarge;
      material.files.push({ path: name, sha256: null });
      continue;
    }
    files.push(snap.files[0]);
    left -= snap.files[0].bytes;
  }
  if (diff !== undefined) {
    if (paths.includes("review.diff") || !diff || ![diff.head, diff.target].every(ref => typeof ref === "string" && ref && !/^[-]|[\0\r\n]/.test(ref))) {
      return { error: "diff-invalid", detail: "Provide target and head refs and reserve review.diff for the generated diff" };
    }
    try {
      const { refs, block } = gitDiff(root, diff);
      if (block.bytes > left) {
        if (!adjudicating) return tooLarge;
        throw new Error("over total byte limit");
      }
      material.diff = refs;
      files.push(block);
    } catch (error) {
      if (!adjudicating && /** @type {NodeJS.ErrnoException} */ (error).code === "ENOBUFS") return tooLarge;
      if (!adjudicating) return { error: "diff-invalid", detail: "Cannot resolve Git refs or generate a UTF-8 diff within the review file limits" };
      material.files.push({ path: "review.diff", sha256: null });
    }
  }
  for (const file of files) material.files.push({ path: file.path, sha256: store(file.text) });
  return { material, files };
}

/** @param {Material} before @param {Material} after */
function changes(before, after) {
  const old = new Map(before.files.map(f => [f.path, f.sha256]));
  const current = new Map(after.files.map(f => [f.path, f.sha256]));
  return [...new Set([...old.keys(), ...current.keys()])].filter(name => old.get(name) !== current.get(name))
    .map(path => ({ path, from: old.get(path), to: current.get(path) }));
}

/** @param {Material} before @param {Material} after */
function materialDiff(before, after) {
  const diffs = changes(before, after).map(({ path, from, to }) =>
    `${!from ? "Added" : !to ? "Removed" : "Changed"} ${path}\n${unifiedDiff(from ? readBlob(from) : null, to ? readBlob(to) : null, path)}`);
  return "## Engine material diff (engine-verified)\n" + (diffs.join("\n") || "(unchanged)");
}

/** @param {string} root */
function projectIdentity(root) {
  try {
    const names = git(root, "remote").toString().trim().split("\n");
    const name = names.includes("origin") ? "origin" : names[0];
    if (name) {
      const url = git(root, "remote", "get-url", "--", name).toString().trim();
      const remote = parseRemote(url);
      if (remote) {
        const port = /^[a-z]+:\/\/(?:[^@/]*@)?[^/:]+:(\d+)\//i.exec(url)?.[1];
        return ["remote", remote.host, port, remote.path];
      }
    }
  } catch {}
  return ["root", fs.realpathSync.native(root)];
}

/** @param {Material} material @param {string} decision @param {ReturnType<typeof projectIdentity>|undefined} project */
function lineageId({ diff, files }, decision, project) {
  if (diff) {
    const tree = git(diff.repoRoot, "rev-parse", "--verify", diff.head + "^{tree}").toString().trim();
    return digest([fs.realpathSync.native(diff.repoRoot), diff.base, tree].join("\n"));
  }
  if (!project) throw new Error("Missing project identity for sign-off lineage");
  return digest(JSON.stringify([project, decision.toLowerCase().trim().replace(/\s+/g, " "), files.map(f => f.path).sort()]));
}

module.exports = { tooLarge, inputError, fitsInline, gitDiff, snapshot, changes, materialDiff, projectIdentity, lineageId };
