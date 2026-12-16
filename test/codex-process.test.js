// test/codex-process.test.js - the codex provider against a real child process.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { makeCodexProvider } = require("../core/providers/codex.js");

const posix = { skip: process.platform === "win32" };
const long = "x".repeat(2_000_000);

/** @param {import("node:test").TestContext} t @param {string} script */
function codex(t, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-codex-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "codex");
  fs.writeFileSync(bin, `#!${process.execPath}\n${script}`, { mode: 0o755 });
  return makeCodexProvider(/** @type {any} */ ({ env: { ...process.env, CODEX_BIN: bin, CODEX_API_KEY: "test" } }));
}

test("a codex that exits before it reads the prompt is a provider error, not a crash", posix, async (t) => {
  const r = /** @type {any} */ (await codex(t, 'process.stderr.write("config.toml: bad value"); process.exit(1);').ask({ prompt: long }));
  assert.equal(r.isError, true);
  assert.match(r.message, /bad value/);
});

test("an answer from a codex that did not read the whole prompt does not count", posix, async (t) => {
  const r = /** @type {any} */ (await codex(t, 'process.stdin.destroy(); process.stdout.write("VERDICT: APPROVE"); setTimeout(() => process.exit(0), 200);').ask({ prompt: long }));
  assert.equal(r.isError, true);
  assert.match(r.message, /before it read the whole prompt/);
});

test("a character split between two output chunks survives", posix, async (t) => {
  const script = `process.stdin.resume().on("end", () => {
  const text = Buffer.from("\\u041a\\u0438\\u0457\\u0432.sql");
  process.stdout.write(text.subarray(0, 1));
  setTimeout(() => process.stdout.end(text.subarray(1)), 100);
});`;
  const r = /** @type {any} */ (await codex(t, script).ask({ prompt: "short" }));
  assert.equal(r.text, "Київ.sql");
});
