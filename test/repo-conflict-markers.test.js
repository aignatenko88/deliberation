// test/repo-conflict-markers.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const repo = path.join(__dirname, "..");
const TEXT_RE = /\.(md|js|mjs|cjs|ts|tsx|astro|json|ya?ml|toml|sh|css|html|txt)$/;
// A marker inside a template literal or a Markdown page parses, builds and ships.
const MARKER_RE = new RegExp(`^(${"<".repeat(7)}|${">".repeat(7)}) `, "m");

test("RCM1: no tracked text file holds a merge conflict marker", (t) => {
  let files;
  try {
    files = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\0");
  } catch {
    t.skip("not a git checkout");
    return;
  }
  const hit = files.filter((f) => TEXT_RE.test(f) && fs.existsSync(path.join(repo, f)) && MARKER_RE.test(fs.readFileSync(path.join(repo, f), "utf8")));
  assert.deepEqual(hit, []);
});
