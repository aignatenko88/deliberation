"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { main } = require("../server/mcp/look.js");

function setup(/** @type {import("node:test").TestContext} */ t, /** @type {string|null} */ content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "look-")), file = path.join(dir, "config.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (content !== null) fs.writeFileSync(file, content);
  const run = (/** @type {string[]} */ ...args) => { /** @type {string[]} */ const lines = []; return { code: main(args, { env: { DELIBERATION_CONFIG: file }, print: (l) => lines.push(l) }), out: lines.join("\n") }; };
  return { file, run, read: () => fs.readFileSync(file, "utf8") };
}

test("LOOK1: it shows the look, changes only that key, and says how to go back", (t) => {
  const config = { $schema: "x", version: 1, providers: { codex: { enabled: true } }, sessions: { persist: false } };
  const s = setup(t, JSON.stringify(config));
  assert.match(s.run().out, /^Reviews use the full look:[^]*Change it with \/deliberation:look minimal$/);
  const { code, out } = s.run("minimal");
  assert.equal(code, 0);
  assert.match(out, /now use the minimal look[^]*Back with \/deliberation:look full$/);
  assert.deepEqual(JSON.parse(s.read()), { ...config, look: "minimal" });
  assert.match(s.run().out, /^Reviews use the minimal look:/);
  s.run("full");
  assert.deepEqual(JSON.parse(s.read()), { ...config, look: "full" });
});

test("LOOK2: a wrong word, a broken file and a missing file change nothing", (t) => {
  const s = setup(t, '{"version":1}');
  for (const args of [["tiny"], ["minimal", "full"], ["--help"]]) assert.equal(s.run(...args).code, 1);
  assert.equal(s.read(), '{"version":1}');
  const broken = setup(t, "{oops");
  assert.equal(broken.run("minimal").code, 1);
  assert.equal(broken.read(), "{oops");
  const none = setup(t, null);
  assert.match(none.run("minimal").out, /setup first/);
  assert.equal(fs.existsSync(none.file), false);
});

test("LOOK3: as a command of the server it answers and ends", (t) => {
  const s = setup(t, '{"version":1}');
  const r = spawnSync(process.execPath, [path.join(__dirname, "../server/mcp/index.js"), "look", "minimal"], { env: { ...process.env, DELIBERATION_CONFIG: s.file }, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /minimal look/);
});
