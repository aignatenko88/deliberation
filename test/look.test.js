"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { main } = require("../server/mcp/look.js");
const { lookFile, lookOf } = require("../core/look.js");

function setup(/** @type {import("node:test").TestContext} */ t, /** @type {string|null} */ content = null, config = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "look-")), file = lookFile({ home }), own = path.join(home, "config.json");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(own, JSON.stringify({ version: 1, ...config }));
  if (content !== null) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
  const run = (/** @type {string[]} */ ...args) => { /** @type {string[]} */ const lines = []; return { code: main(args, { env: { DELIBERATION_CONFIG: own }, home, print: (l) => lines.push(l) }), out: lines.join("\n") }; };
  return { home, file, own, run, fields: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}

test("LOOK1: it writes the shared file, keeps the fields of others, and answers in one line", (t) => {
  const s = setup(t, '{"mode":"auto","theirs":1}');
  assert.deepEqual(s.run(), { code: 0, out: "Look: full · text only: /deliberation:change-look minimal" });
  assert.deepEqual(s.run("minimal"), { code: 0, out: "Look: minimal · with icons: /deliberation:change-look full" });
  assert.deepEqual(s.fields(), { mode: "auto", theirs: 1, look: "minimal", isKnown: true });
  assert.equal(fs.readFileSync(s.own, "utf8"), '{"version":1}', "our own config is never written");
});

test("LOOK2: a missing or broken file is no choice, and a wrong word changes nothing", (t) => {
  for (const content of [null, "{oops", "[]", "null", "7"]) {
    const s = setup(t, content, { look: "minimal" });
    assert.match(s.run().out, /^Look: minimal/, "the key of our config is the start");
    for (const args of [["tiny"], ["minimal", "full"], ["--help"]]) assert.equal(s.run(...args).code, 1);
    assert.equal(content === null ? fs.existsSync(s.file) : fs.readFileSync(s.file, "utf8"), content === null ? false : content);
    s.run("full");
    assert.equal(lookOf(s.file, { look: "minimal" }), "full", "the choice wins over the key");
    assert.equal(lookOf(path.join(s.home, "nothing"), undefined), "full", "without any choice the full look");
  }
});

test("LOOK3: as a command of the server it answers and ends", (t) => {
  const s = setup(t);
  const r = spawnSync(process.execPath, [path.join(__dirname, "../server/mcp/index.js"), "look", "minimal"], { env: { ...process.env, HOME: s.home, USERPROFILE: s.home, DELIBERATION_CONFIG: s.own }, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Look: minimal/);
  assert.equal(s.fields().look, "minimal");
});
