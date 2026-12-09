// test/commands-lib.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const repo = fs.realpathSync(path.join(__dirname, ".."));
const lib = path.join(repo, "scripts", "commands", "lib.sh");

/** A HOME whose plugin cache holds a copy of the plugin, as a first install leaves it. */
function homeWithCachedCopy() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "delib-lib-"));
  const cached = path.join(home, ".claude", "plugins", "cache", "market", "deliberation", "9.9.9");
  fs.mkdirSync(path.join(cached, "server", "mcp"), { recursive: true });
  fs.writeFileSync(path.join(cached, "server", "mcp", "index.js"), "");
  return { home, cached };
}

/** @param {Record<string, string>} env */
const resolve = (env) => execFileSync("bash", ["-c", '. "$1"; resolve_plugin_root', "bash", lib], { env: { PATH: process.env.PATH || "", ...env }, cwd: os.tmpdir(), encoding: "utf8" });

test("LIB1: command scripts use the checkout they run from, not the copy in the plugin cache", () => {
  const { home } = homeWithCachedCopy();
  assert.equal(fs.realpathSync(resolve({ HOME: home })), repo);
});

test("LIB2: the host's CLAUDE_PLUGIN_ROOT still wins when it names a plugin tree", () => {
  const { home, cached } = homeWithCachedCopy();
  assert.equal(resolve({ HOME: home, CLAUDE_PLUGIN_ROOT: cached }), cached);
  assert.equal(fs.realpathSync(resolve({ HOME: home, CLAUDE_PLUGIN_ROOT: path.join(home, "missing") })), repo);
});
