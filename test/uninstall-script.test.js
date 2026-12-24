"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (/** @type {string} */ file) => fs.readFileSync(file, "utf8");
const posix = { skip: process.platform === "win32" && "POSIX shell scripts" };
const locked = { skip: posix.skip || (process.getuid?.() === 0 && "root ignores file modes") };

/** @param {import("node:test").TestContext} t @param {NodeJS.ProcessEnv} [extra] */
function home(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-uninstall-"));
  const at = (/** @type {string[]} */ ...parts) => path.join(dir, ...parts);
  const rules = at(".claude/rules/deliberation"), cache = at(".cache/deliberation"), off = at(".claude/deliberation-off");
  t.after(() => {
    for (const folder of [at(".claude"), at(".claude/rules"), rules, at(".claude/commands"), off, cache]) if (fs.existsSync(folder)) fs.chmodSync(folder, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(at("bin"));
  fs.writeFileSync(at("bin/claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const folder of [rules, cache, at(".claude/commands")]) fs.mkdirSync(folder, { recursive: true });
  const env = { HOME: dir, PATH: at("bin") + path.delimiter + process.env.PATH, CLAUDE_PLUGIN_ROOT: root, ...extra };
  const run = () => {
    const r = spawnSync("bash", [path.join(root, "scripts/commands/uninstall.sh")], { env, cwd: dir, encoding: "utf8", timeout: 60000 });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const start = () => new Promise((resolve) => {
    spawn("bash", [path.join(root, "scripts/commands/uninstall.sh")], { env, cwd: dir, stdio: "ignore" }).on("close", resolve);
  });
  return { dir, at, rules, cache, off, run, start };
}

test("uninstall deletes only the Grok file cache and says where the records are", posix, (t) => {
  const { cache, run } = home(t);
  fs.mkdirSync(path.join(cache, "signoff/run"), { recursive: true });
  fs.writeFileSync(path.join(cache, "signoff/run/record.json"), "record");
  fs.writeFileSync(path.join(cache, "grok-files.json"), "{}");
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(fs.readdirSync(cache), ["signoff"]);
  assert.equal(read(path.join(cache, "signoff/run/record.json")), "record");
  assert.ok(r.out.includes(`Kept the rest of ${cache}: by default it holds sign-off records`));
  assert.match(r.out, /Uninstall complete/);
});

test("uninstall removes an empty cache folder and unedited rules, and works twice", posix, (t) => {
  const { rules, cache, off, run } = home(t);
  fs.writeFileSync(path.join(cache, "grok-files.json"), "{}");
  fs.copyFileSync(path.join(root, "rules/consensus.md"), path.join(rules, "consensus.md"));
  fs.copyFileSync(path.join(root, "extras/rules/triggers.md"), path.join(rules, "triggers.md"));
  for (let i = 0; i < 2; i++) {
    const r = run();
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Removed the installed rules/);
    assert.doesNotMatch(r.out, /Kept the rest/);
    for (const gone of [rules, cache, off]) assert.equal(fs.existsSync(gone), false);
  }
});

test("uninstall keeps a copy of edited rules and leaves other files", posix, (t) => {
  const { rules, off, run } = home(t);
  fs.writeFileSync(path.join(rules, "consensus.md"), "my rule");
  fs.writeFileSync(path.join(rules, "own.md"), "own");
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(fs.readdirSync(rules), ["own.md"]);
  assert.equal(read(path.join(off, "rules/consensus.md")), "my rule");
  assert.match(r.out, /may still load them:\n.*own\.md/);
  assert.match(r.out, /Copies of files that may hold your edits:.*deliberation-off\/rules\/consensus\.md/);
});

test("uninstall covers every rule file that setup can install", () => {
  const names = ["rules", "extras/rules"].flatMap((dir) => fs.readdirSync(path.join(root, dir))).map((name) => name.replace(/\.md$/, "")).sort();
  const listed = /for r in ([a-z -]+); do/.exec(read(path.join(root, "scripts/commands/uninstall.sh")));
  assert.deepEqual(listed?.[1].split(" ").sort(), names);
});

test("uninstall ignores a relative XDG_CACHE_HOME", posix, (t) => {
  const { at, cache, run } = home(t, { XDG_CACHE_HOME: "rel" });
  fs.mkdirSync(at("rel/deliberation"), { recursive: true });
  fs.writeFileSync(at("rel/deliberation/grok-files.json"), "{}");
  fs.writeFileSync(path.join(cache, "grok-files.json"), "{}");
  assert.equal(run().status, 0);
  assert.equal(fs.existsSync(at("rel/deliberation/grok-files.json")), true);
  assert.equal(fs.existsSync(cache), false);
});

test("uninstall reports what it could not remove and exits 1", locked, (t) => {
  const { rules, run } = home(t);
  fs.writeFileSync(path.join(rules, "consensus.md"), "my rule");
  fs.chmodSync(rules, 0o500);
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.out, /CRITICAL: could not remove: .*consensus\.md/);
  assert.doesNotMatch(r.out, /Uninstall complete/);
  assert.equal(read(path.join(rules, "consensus.md")), "my rule");
});

test("uninstall exits 1 when an MCP registration stays", posix, (t) => {
  const { at, run } = home(t);
  fs.writeFileSync(at(".claude.json"), JSON.stringify({ mcpServers: { deliberation: {} } }));
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.out, /CRITICAL: these MCP entries still remain: deliberation/);
});

test("uninstall leaves the user's own server with a similar name and does not call it a failure", posix, (t) => {
  const { at, run } = home(t);
  fs.writeFileSync(at(".claude.json"), JSON.stringify({ mcpServers: { "deliberation-dev": {}, other: {} } }));
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /CRITICAL|sandbox/);
  assert.match(r.out, /MCP entries that are not from this plugin, left in place: deliberation-dev\n/);
  fs.writeFileSync(at(".claude.json"), JSON.stringify({ mcpServers: { "deliberation-dev": {}, "deliberation-gemini": {} } }));
  const both = run();
  assert.equal(both.status, 1);
  assert.match(both.out, /CRITICAL: these MCP entries still remain: deliberation-gemini\n/);
  assert.match(both.out, /left in place: deliberation-dev\n/);
});

test("uninstall names a short name that is a broken link", posix, (t) => {
  const { at, run } = home(t);
  for (const name of ["ask-gpt", "ask-both"]) fs.symlinkSync(at(`gone/${name}.md`), at(`.claude/commands/${name}.md`));
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Broken links left in .*\.claude\/commands: \/ask-gpt \/ask-both\n/);
  assert.deepEqual(fs.readdirSync(at(".claude/commands")).sort(), ["ask-both.md", "ask-gpt.md"]);
});

test("uninstall removes bundled short names, copies an old /ask-both and leaves edited ones", posix, (t) => {
  const { at, off, run } = home(t);
  fs.copyFileSync(path.join(root, "extras/commands/ask-gpt.md"), at(".claude/commands/ask-gpt.md"));
  fs.writeFileSync(at(".claude/commands/consensus.md"), "mine");
  const both = "name: ask-both\ndeliberation, edited";
  fs.writeFileSync(at(".claude/commands/ask-both.md"), both);
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(fs.readdirSync(at(".claude/commands")), ["consensus.md"]);
  assert.equal(read(path.join(off, "commands/ask-both.md")), both);
});

test("uninstall removes the short name in both forms that setup has installed", posix, (t) => {
  for (const form of ["extras/aliases/consensus.md", "commands/consensus.md"]) {
    const { at, run } = home(t);
    fs.copyFileSync(path.join(root, form), at(".claude/commands/consensus.md"));
    const r = run();
    assert.match(r.out, /Aliases removed: \/consensus/, form);
    assert.equal(fs.existsSync(at(".claude/commands/consensus.md")), false, form);
  }
});

test("uninstall names the new copy when an older one exists", posix, (t) => {
  const { rules, off, run } = home(t);
  fs.mkdirSync(path.join(off, "rules"), { recursive: true });
  fs.writeFileSync(path.join(off, "rules/consensus.md"), "older");
  fs.writeFileSync(path.join(rules, "consensus.md"), "my rule");
  assert.match(run().out, /edits:.*rules\/consensus\.1\.md/);
  assert.equal(read(path.join(off, "rules/consensus.1.md")), "my rule");
});

test("uninstall leaves an edited rule alone when no copy can be kept", locked, (t) => {
  const { rules, off, run } = home(t);
  fs.writeFileSync(path.join(rules, "consensus.md"), "my rule");
  fs.mkdirSync(off, { mode: 0o500 });
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.out, /CRITICAL: could not remove: .*consensus\.md/);
  assert.equal(read(path.join(rules, "consensus.md")), "my rule");
});

test("uninstall removes a linked rules folder but not the files behind it", posix, (t) => {
  const { at, rules, run } = home(t);
  fs.rmdirSync(rules);
  fs.mkdirSync(at("checkout"));
  fs.writeFileSync(at("checkout/consensus.md"), "mine");
  fs.symlinkSync(at("checkout"), rules);
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.equal(fs.existsSync(rules), false);
  assert.equal(read(at("checkout/consensus.md")), "mine");
});

test("uninstall does not claim rules are loaded when only other files are left", posix, (t) => {
  const { rules, run } = home(t);
  fs.writeFileSync(path.join(rules, ".DS_Store"), "");
  const r = run();
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.out, /still load them/);
});

test("uninstall fails when it cannot look into a folder", locked, (t) => {
  for (const folder of [".claude", ".claude/rules", ".claude/rules/deliberation", ".claude/commands"]) {
    const { at, run } = home(t);
    fs.chmodSync(at(folder), 0o600);
    const r = run();
    assert.equal(r.status, 1, folder);
    assert.ok(r.out.includes(`CRITICAL: could not remove: ${at(folder)}`), r.out);
    assert.doesNotMatch(r.out, /Removed the installed rules|Uninstall complete/);
  }
});

test("uninstall uses an absolute XDG_CACHE_HOME and reports a cache it cannot delete", locked, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dlb cache-"));
  const cache = path.join(base, "deliberation");
  t.after(() => { fs.chmodSync(cache, 0o700); fs.rmSync(base, { recursive: true }); });
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, "grok-files.json"), "{}");
  fs.writeFileSync(path.join(cache, "debug.jsonl"), "");
  const { run } = home(t, { XDG_CACHE_HOME: base });
  fs.chmodSync(cache, 0o500);
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.out, /CRITICAL: could not remove: .*grok-files\.json/);
  fs.chmodSync(cache, 0o700);
  assert.equal(run().status, 0);
  assert.deepEqual(fs.readdirSync(cache), ["debug.jsonl"]);
});

test("uninstall leaves a Grok cache that DELIBERATION_CACHE moved and says so", posix, (t) => {
  const own = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dlb-own-")), "g.json");
  t.after(() => fs.rmSync(path.dirname(own), { recursive: true }));
  fs.writeFileSync(own, "{}");
  const { cache, run } = home(t, { DELIBERATION_CACHE: own });
  fs.writeFileSync(path.join(cache, "grok-files.json"), "{}");
  const r = run();
  assert.equal(fs.existsSync(cache), false);
  assert.ok(r.out.includes("Left the Grok file cache set by DELIBERATION_CACHE: " + own));
  assert.equal(fs.existsSync(own), true);
  fs.rmSync(own);
  assert.doesNotMatch(run().out, /Left the Grok file cache/);
});

test("uninstall reports a short name it cannot delete", locked, (t) => {
  const { at, run } = home(t);
  fs.copyFileSync(path.join(root, "commands/consensus.md"), at(".claude/commands/consensus.md"));
  fs.chmodSync(at(".claude/commands"), 0o500);
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.out, /CRITICAL: could not remove: .*commands\/consensus\.md/);
});

test("overlapping uninstalls keep every edited file and report no failure", posix, async (t) => {
  const { at, rules, off, start } = home(t);
  for (let i = 0; i < 10; i++) {
    fs.rmSync(off, { recursive: true, force: true });
    fs.mkdirSync(rules, { recursive: true });
    for (const name of ["consensus", "triggers"]) fs.writeFileSync(path.join(rules, name + ".md"), name + i);
    fs.writeFileSync(at(".claude/commands/ask-both.md"), "name: ask-both\ndeliberation " + i);
    assert.deepEqual(await Promise.all([start(), start(), start()]), [0, 0, 0]);
    const kept = fs.readdirSync(path.join(off, "rules")).map((name) => read(path.join(off, "rules", name)));
    assert.ok(kept.includes("consensus" + i) && kept.includes("triggers" + i));
  }
});

test("uninstall never deletes the plugin's own commands through a link", posix, (t) => {
  const plugin = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-plugin-"));
  t.after(() => fs.rmSync(plugin, { recursive: true }));
  for (const dir of ["server/mcp", "commands"]) fs.mkdirSync(path.join(plugin, dir), { recursive: true });
  fs.writeFileSync(path.join(plugin, "server/mcp/index.js"), "");
  fs.writeFileSync(path.join(plugin, "commands/consensus.md"), "bundled");
  const { at, run } = home(t, { CLAUDE_PLUGIN_ROOT: plugin });
  fs.rmdirSync(at(".claude/commands"));
  fs.symlinkSync(path.join(plugin, "commands"), at(".claude/commands"));
  let r = run();
  assert.equal(r.status, 0, r.out);
  assert.equal(read(path.join(plugin, "commands/consensus.md")), "bundled");
  assert.match(r.out, /plugin's own files .*commands\/consensus\.md/);
  assert.doesNotMatch(r.out, /user-authored/);
  fs.rmSync(at(".claude/commands"));
  fs.mkdirSync(at(".claude/commands"));
  fs.symlinkSync(path.join(plugin, "commands/consensus.md"), at(".claude/commands/consensus.md"));
  r = run();
  assert.match(r.out, /Aliases removed: \/consensus/);
  assert.equal(read(path.join(plugin, "commands/consensus.md")), "bundled");
});

test("uninstall names rules in subfolders, and removes a link to a folder it cannot read", locked, (t) => {
  const { at, rules, run } = home(t);
  fs.mkdirSync(path.join(rules, "sub"));
  fs.writeFileSync(path.join(rules, "sub/own.md"), "own");
  assert.match(run().out, /may still load them:\n.*sub\/own\.md/);
  fs.rmSync(rules, { recursive: true });
  fs.mkdirSync(at("closed"), { mode: 0 });
  fs.symlinkSync(at("closed"), rules);
  const r = run();
  fs.chmodSync(at("closed"), 0o700);
  assert.equal(r.status, 0, r.out);
  assert.equal(fs.lstatSync(rules, { throwIfNoEntry: false }), undefined);
});

test("uninstall reports an unedited rule and a link that it cannot delete", locked, (t) => {
  const { at, rules, run } = home(t);
  fs.copyFileSync(path.join(root, "rules/consensus.md"), path.join(rules, "consensus.md"));
  fs.chmodSync(rules, 0o500);
  assert.equal(run().status, 1);
  fs.chmodSync(rules, 0o700);
  fs.rmSync(rules, { recursive: true });
  fs.mkdirSync(at("target"));
  fs.symlinkSync(at("target"), rules);
  fs.chmodSync(at(".claude/rules"), 0o500);
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.out, /CRITICAL: could not remove: .*rules\/deliberation/);
});
