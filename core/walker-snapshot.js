"use strict";

const fs = require("node:fs");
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

/** @param {string} dir */
function strip(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const name = entry.name.toLowerCase();
    // An archived link could redirect the overlay or a reviewer outside the snapshot.
    if (entry.isSymbolicLink() || instructions.has(name) ||
        (name === "copilot-instructions.md" && path.basename(dir).toLowerCase() === ".github")) {
      fs.rmSync(file, { recursive: true, force: true });
    } else if (entry.isDirectory()) strip(file);
  }
}

/** @param {string} cwd @param {string[]} args */
function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30000, windowsHide: true });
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
  try { return git(cwd, "rev-parse", "HEAD") + git(cwd, "status", "--porcelain"); }
  catch { return null; }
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
    if (repo) {
      const archive = path.join(dir, "tree.tar");
      git(cwd, "archive", "--format=tar", "--output=" + archive, head || "HEAD");
      execFileSync("tar", ["-xf", archive, "-C", root], { stdio: "ignore", timeout: 30000, windowsHide: true });
      fs.unlinkSync(archive);
      strip(root);
    }
    // Reviewed instruction files reach the reviewer inline only; on disk they would be loaded as instructions.
    for (const file of files.filter(f => !isInstruction(f.path))) {
      const target = path.resolve(root, file.path);
      if (!target.startsWith(root + path.sep)) throw new Error("Invalid snapshot path");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.text, { mode: 0o600 });
    }
    const before = repo ? workspaceState(cwd) : null;
    return { root, remove, mutated: () => before !== null && workspaceState(cwd) !== before };
  } catch (error) {
    remove();
    throw error;
  }
}

module.exports = { walkerSnapshot };
