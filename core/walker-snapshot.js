"use strict";

const fs = require("node:fs");
const { createHash } = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const instructions = new Set(["agents.md", "agents.override.md", "claude.md", "claude.local.md", "gemini.md",
  ".codex", ".claude", ".gemini", ".cursor", ".windsurfrules", ".cursorrules"]);

/** @param {string} rel */
function isInstruction(rel) {
  const parts = rel.split(/[\\/]/).map(p => p.toLowerCase());
  return parts.some(p => instructions.has(p)) || parts.join("/").endsWith(".github/copilot-instructions.md");
}

/** @param {string} cwd @param {string} head @param {string} root @param {NodeJS.ProcessEnv} [checkEnv] */
function exportTree(cwd, head, root, checkEnv) {
  const entries = checkEnv ? execFileSync("git", ["ls-tree", "-rz", "--full-tree", head],
    { cwd, env: checkEnv, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, timeout: 30000, windowsHide: true })
    : git(cwd, "ls-tree", "-rz", "--full-tree", head);
  const listing = typeof entries === "string" ? entries : new TextDecoder("utf8", { fatal: true }).decode(entries);
  const links = [];
  const files = [];
  for (const entry of listing.split("\0")) {
    if (checkEnv && entry.startsWith("120000 blob ")) {
      const [info, ...parts] = entry.split("\t");
      const target = path.resolve(root, parts.join("\t"));
      if (!target.startsWith(root + path.sep)) throw new Error("Invalid link path");
      const link = execFileSync("git", ["cat-file", "blob", info.split(" ")[2]], { cwd, env: checkEnv, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 10000 });
      links.push({ target, link });
      continue;
    }
    const match = /^(100644|100755) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (checkEnv && entry && !match) throw new Error("Unsupported Git tree entry");
    if (!match || (!checkEnv && isInstruction(match[3]))) continue;
    const target = path.resolve(root, match[3]);
    if (!target.startsWith(root + path.sep)) throw new Error("Invalid tree path");
    files.push({ target, hash: match[2], mode: match[1] === "100755" ? 0o700 : 0o600 });
  }
  if (!files.length && !links.length) return;
  const batch = path.join(path.dirname(root), "blobs");
  const ids = path.join(path.dirname(root), "ids");
  fs.writeFileSync(ids, files.map(f => f.hash + "\n").join(""), { mode: 0o600 });
  const fd = fs.openSync(batch, "wx+", 0o600);
  try {
    const input = fs.openSync(ids, "r");
    try {
      execFileSync("git", ["cat-file", "--batch=%(objectsize)"], {
        cwd, env: checkEnv, stdio: [input, fd, "ignore"], timeout: 30000, windowsHide: true,
      });
    } finally { fs.closeSync(input); }
    fs.unlinkSync(ids);
    const buffer = Buffer.allocUnsafe(65536);
    let offset = 0;
    for (const { target, mode } of files) {
      const header = buffer.subarray(0, fs.readSync(fd, buffer, 0, 32, offset));
      const end = header.indexOf(10);
      const size = Number(header.toString("ascii", 0, end));
      if (end < 1 || !Number.isSafeInteger(size) || size < 0) throw new Error("Invalid Git blob");
      offset += end + 1;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const out = fs.openSync(target, "wx", mode);
      try {
        for (let left = size; left > 0;) {
          const n = fs.readSync(fd, buffer, 0, Math.min(left, buffer.length), offset);
          if (!n) throw new Error("Incomplete Git blob");
          fs.writeFileSync(out, buffer.subarray(0, n));
          left -= n;
          offset += n;
        }
      } finally { fs.closeSync(out); }
      offset++;
    }
  } finally { fs.closeSync(fd); }
  fs.unlinkSync(batch);
  for (const { target, link } of links) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(link, target);
  }
}

/** @param {string} cwd @param {string[]} args */
function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], timeout: 30000, windowsHide: true });
}

/** @param {string} cwd */
function inRepository(cwd) {
  try { git(cwd, "rev-parse", "--git-dir"); return true; }
  catch (error) {
    const e = /** @type {{status?:number,code?:string}} */ (error);
    if (e.status === 128 || e.code === "ENOENT") return false;
    throw error;
  }
}

/** @param {string} cwd */
function workspaceState(cwd) {
  const root = git(cwd, "rev-parse", "--show-toplevel").trimEnd();
  const status = git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored");
  const hash = createHash("sha256").update(git(root, "rev-parse", "HEAD")).update(status);
  let count = 0;
  for (const row of status.split("\0", 5001)) {
    if (!row) break;
    if (++count > 5000) break;
    const name = row.slice(3);
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    hash.update(name + "\0");
    if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file));
    else if (stat.isFile() && stat.size <= 1024 * 1024) hash.update(createHash("sha256").update(fs.readFileSync(file)).digest());
    else hash.update(stat.size + ":" + stat.mtimeMs);
  }
  return { digest: hash.digest("hex"), capped: count > 5000 };
}

/** @param {string} cwd @param {string|null|undefined} head @param {import("./review-files.js").ReviewBlock[]} files */
function walkerSnapshot(cwd, head, files) {
  const temp = fs.realpathSync.native(os.tmpdir());
  if (inRepository(temp)) throw new Error("Temporary directory is inside a Git worktree");
  const dir = fs.mkdtempSync(path.join(temp, "deliberation-review-"));
  const root = path.join(dir, "tree");
  const remove = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  try {
    fs.mkdirSync(root, { mode: 0o700 });
    const repo = !!head || inRepository(cwd);
    if (repo) exportTree(cwd, head || "HEAD", root);
    // Reviewed instruction files reach the reviewer inline only; on disk they would be loaded as instructions.
    for (const file of files.filter(f => !isInstruction(f.path))) {
      const target = path.resolve(root, file.path);
      if (!target.startsWith(root + path.sep)) throw new Error("Invalid snapshot path");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.text, { mode: 0o600 });
    }
    const before = repo ? workspaceState(cwd) : null;
    return { root, remove, scanCapped: !!before?.capped, mutated() {
      if (!before) return false;
      const after = workspaceState(cwd);
      this.scanCapped ||= after.capped;
      return before.digest !== after.digest;
    } };
  } catch (error) {
    remove();
    throw error;
  }
}

module.exports = { walkerSnapshot, exportTree };
