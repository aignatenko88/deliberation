"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (/** @type {string} */ file) => fs.readFileSync(file, "utf8");
const bundled = read(path.join(root, "extras/aliases/consensus.md"));
const posix = { skip: process.platform === "win32" && "POSIX shell scripts" };
const locked = { skip: posix.skip || (process.getuid?.() === 0 && "root ignores file modes") };

/** @param {import("node:test").TestContext} t @param {"consensus"|"all"} [surface] @param {Record<string, string>} [more] */
function home(t, surface = "consensus", more = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-setup-"));
  const at = (/** @type {string[]} */ ...parts) => path.join(dir, ".claude", ...parts);
  t.after(() => {
    for (const sub of [at("rules/deliberation"), at("commands"), at("deliberation-off")]) {
      if (fs.existsSync(sub)) fs.chmodSync(sub, 0o700);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, "bin"));
  for (const cli of ["claude", "codex", "agy"]) {
    fs.writeFileSync(path.join(dir, "bin", cli), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  fs.mkdirSync(at("commands"), { recursive: true });
  fs.mkdirSync(at("rules/deliberation"), { recursive: true });
  const config = path.join(dir, "config.json");
  fs.writeFileSync(config, JSON.stringify({ surface }));
  const env = { HOME: dir, PATH: path.join(dir, "bin") + path.delimiter + process.env.PATH, CLAUDE_PLUGIN_ROOT: root, DELIBERATION_CONFIG: config, ...more };
  const run = (/** @type {string} */ script, /** @type {string[]} */ ...args) => {
    const r = spawnSync("bash", [path.join(root, "scripts/commands", script), ...args], { env, cwd: dir, encoding: "utf8", timeout: 60000 });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const start = (/** @type {string} */ script, /** @type {string[]} */ ...args) => new Promise((resolve) => {
    spawn("bash", [path.join(root, "scripts/commands", script), ...args], { env, cwd: dir, stdio: "ignore" }).on("close", resolve);
  });
  return { dir, at, run, start };
}

/** @param {string} dir @returns {string[]} */
const texts = (dir) => fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => read(path.join(dir, name))) : [];

test("overwrite keeps every different earlier file and installs the bundled command", posix, (t) => {
  const { at, run } = home(t);
  const dest = at("commands/consensus.md");
  for (const text of ["mine 1", "mine 2", "mine 1"]) {
    fs.writeFileSync(dest, text);
    const r = run("setup-overwrite-commands.sh", "consensus");
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /overwrote \/consensus \(the previous file is in /);
    assert.equal(read(dest), bundled);
  }
  const off = at("deliberation-off/commands");
  assert.deepEqual(fs.readdirSync(off).sort(), ["consensus.1.md", "consensus.md"]);
  assert.equal(read(path.join(off, "consensus.md")), "mine 1");
  assert.equal(read(path.join(off, "consensus.1.md")), "mine 2");
  assert.deepEqual(fs.readdirSync(at("commands")), ["consensus.md"]);
});

test("overwrite of an identical file makes no copy", posix, (t) => {
  const { at, run } = home(t);
  fs.writeFileSync(at("commands/consensus.md"), bundled);
  assert.equal(run("setup-overwrite-commands.sh", "consensus").status, 0);
  assert.equal(fs.existsSync(at("deliberation-off")), false);
});

test("overwrite replaces a symlink and leaves the file it points to alone", posix, (t) => {
  const { dir, at, run } = home(t);
  const own = path.join(dir, "dotfiles.md");
  fs.writeFileSync(own, "mine");
  fs.symlinkSync(own, at("commands/consensus.md"));
  assert.equal(run("setup-overwrite-commands.sh", "consensus").status, 0);
  assert.equal(read(own), "mine");
  assert.equal(fs.lstatSync(at("commands/consensus.md")).isSymbolicLink(), false);
  assert.equal(read(at("commands/consensus.md")), bundled);
});

test("overwrite leaves the file alone and fails when no copy can be kept", locked, (t) => {
  const { at, run } = home(t);
  fs.writeFileSync(at("commands/consensus.md"), "mine");
  fs.mkdirSync(at("deliberation-off"), { mode: 0o500 });
  const r = run("setup-overwrite-commands.sh", "consensus");
  assert.equal(r.status, 1);
  assert.match(r.out, /could not overwrite .*consensus\.md/);
  assert.equal(read(at("commands/consensus.md")), "mine");
});

test("overwrite refuses a name that is not a bundled command and still does the rest", posix, (t) => {
  const { dir, at, run } = home(t);
  const r = run("setup-overwrite-commands.sh", "../README", "nope", "consensus");
  assert.equal(r.status, 1);
  assert.match(r.out, /no bundled command named \.\.\/README/);
  assert.match(r.out, /no bundled command named nope/);
  assert.equal(fs.existsSync(path.join(dir, ".claude/README.md")), false);
  assert.equal(read(at("commands/consensus.md")), bundled);
});

test("overwrite never replaces the plugin's own command through a linked commands folder", posix, (t) => {
  const plugin = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-plugin-"));
  t.after(() => fs.rmSync(plugin, { recursive: true }));
  for (const rel of ["server/mcp/index.js", "commands/consensus.md", "extras/aliases/consensus.md"]) {
    fs.mkdirSync(path.dirname(path.join(plugin, rel)), { recursive: true });
    fs.writeFileSync(path.join(plugin, rel), "bundled " + rel);
  }
  fs.mkdirSync(path.join(plugin, ".claude-plugin"));
  fs.copyFileSync(path.join(root, ".claude-plugin/plugin.json"), path.join(plugin, ".claude-plugin/plugin.json"));
  // The same folder is linked while the installed plugin runs from it, and from another copy, as in the move from a clone.
  const other = home(t);
  fs.rmdirSync(other.at("commands"));
  fs.symlinkSync(path.join(plugin, "commands"), other.at("commands"));
  assert.equal(other.run("setup-overwrite-commands.sh", "consensus").status, 1);
  assert.equal(read(path.join(plugin, "commands/consensus.md")), "bundled commands/consensus.md");
  const { at, run } = home(t, "consensus", { CLAUDE_PLUGIN_ROOT: plugin });
  fs.rmdirSync(at("commands"));
  fs.symlinkSync(path.join(plugin, "commands"), at("commands"));
  const r = run("setup-overwrite-commands.sh", "consensus");
  assert.equal(r.status, 1);
  assert.match(r.out, /is a link into a copy of the plugin/);
  assert.equal(read(path.join(plugin, "commands/consensus.md")), "bundled commands/consensus.md");
  fs.rmSync(at("commands"));
  fs.mkdirSync(at("commands"));
  fs.linkSync(path.join(plugin, "commands/consensus.md"), at("commands/consensus.md"));
  assert.equal(run("setup-overwrite-commands.sh", "consensus").status, 0);
  assert.equal(read(at("commands/consensus.md")), "bundled extras/aliases/consensus.md");
  assert.equal(read(path.join(plugin, "commands/consensus.md")), "bundled commands/consensus.md");
});

test("install reports an existing file or broken link, installs a missing one, and exits 0", posix, (t) => {
  const { dir, at, run } = home(t);
  const dest = at("commands/consensus.md");
  let r = run("setup-install-commands.sh");
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /installed \/consensus\nCOLLISIONS: none/);
  fs.writeFileSync(dest, "mine");
  r = run("setup-install-commands.sh");
  assert.match(r.out, /COLLISIONS: consensus/);
  assert.equal(read(dest), "mine");
  fs.rmSync(dest);
  fs.symlinkSync(path.join(dir, "gone.md"), dest);
  assert.match(run("setup-install-commands.sh").out, /COLLISIONS: consensus/);
  assert.equal(fs.existsSync(path.join(dir, "gone.md")), false);
});

test("install fails loudly when the folder cannot be written", locked, (t) => {
  const { at, run } = home(t);
  fs.chmodSync(at("commands"), 0o500);
  const r = run("setup-install-commands.sh");
  assert.equal(r.status, 1);
  assert.match(r.out, /FAILED: consensus/);
});

test("setup keeps edited rules of both surfaces, drops unedited old ones and leaves other files", posix, (t) => {
  const { at, run } = home(t);
  const rules = at("rules/deliberation");
  fs.writeFileSync(path.join(rules, "consensus.md"), "my rule");
  fs.writeFileSync(path.join(rules, "triggers.md"), "my triggers");
  fs.copyFileSync(path.join(root, "extras/rules/orchestration.md"), path.join(rules, "orchestration.md"));
  fs.writeFileSync(path.join(rules, "own.md"), "own");
  const r = run("setup.sh");
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(fs.readdirSync(rules), ["own.md"]);
  const off = at("deliberation-off/rules");
  assert.deepEqual(fs.readdirSync(off).sort(), ["consensus.md", "triggers.md"]);
  assert.equal(read(path.join(off, "consensus.md")), "my rule");
  assert.equal(read(path.join(off, "triggers.md")), "my triggers");
  assert.match(r.out, /older or edited copies kept in .*: consensus\.md triggers\.md/);
  assert.match(r.out, /Rules: +loaded by the plugin at every session start; other files in .*: 1\n/);
  const again = run("setup.sh");
  assert.equal(again.status, 0);
  assert.doesNotMatch(again.out, /copies kept in/);
});

test("setup leaves no rule behind on the consensus surface, and never deletes through a linked folder", posix, (t) => {
  const { dir, at, run } = home(t);
  const rules = at("rules/deliberation");
  fs.copyFileSync(path.join(root, "rules/consensus.md"), path.join(rules, "consensus.md"));
  let r = run("setup.sh");
  assert.equal(r.status, 0, r.out);
  assert.equal(fs.existsSync(rules), false);
  assert.equal(fs.existsSync(at("deliberation-off")), false);
  assert.match(r.out, /Rules: +loaded by the plugin at every session start\n/);
  const clone = path.join(dir, "clone-rules");
  fs.mkdirSync(clone);
  fs.writeFileSync(path.join(clone, "consensus.md"), "tracked in a clone");
  fs.symlinkSync(clone, rules);
  r = run("setup.sh");
  assert.equal(r.status, 0, r.out);
  assert.equal(read(path.join(clone, "consensus.md")), "tracked in a clone");
  assert.match(r.out, /is a link, so setup left these old files behind it: consensus\.md/);
});

test("setup installs every rule of the full surface", posix, (t) => {
  const { at, run } = home(t, "all");
  assert.equal(run("setup.sh").status, 0);
  assert.deepEqual(fs.readdirSync(at("rules/deliberation")).sort(), fs.readdirSync(path.join(root, "extras/rules")).sort());
});

test("setup reports rules it could not install and exits 1", locked, (t) => {
  const { at, run } = home(t);
  const rule = at("rules/deliberation/consensus.md");
  fs.writeFileSync(rule, "my rule");
  fs.chmodSync(at("rules/deliberation"), 0o500);
  const r = run("setup.sh");
  assert.equal(r.status, 1);
  assert.match(r.out, /CRITICAL - could not install or remove: consensus\.md/);
  assert.doesNotMatch(r.out, /copies kept in/);
  assert.equal(read(rule), "my rule");
});

test("setup moves an edited short name without replacing an earlier copy", posix, (t) => {
  const { at, run } = home(t);
  const off = at("deliberation-off/commands");
  fs.mkdirSync(off, { recursive: true });
  fs.writeFileSync(path.join(off, "ask-gpt.md"), "first copy");
  const edited = "---\nname: ask-gpt\n---\nmcp__deliberation edited";
  fs.writeFileSync(at("commands/ask-gpt.md"), edited);
  fs.writeFileSync(at("commands/ask-all.md"), "unrelated");
  const r = run("setup.sh");
  assert.equal(r.status, 0, r.out);
  assert.equal(read(path.join(off, "ask-gpt.md")), "first copy");
  assert.equal(read(path.join(off, "ask-gpt.1.md")), edited);
  assert.deepEqual(fs.readdirSync(at("commands")), ["ask-all.md"]);
  assert.match(r.out, /moved \/ask-gpt to /);
});

test("runs at the same time never lose the earlier file", posix, async (t) => {
  const { at, start } = home(t);
  const off = at("deliberation-off/commands");
  for (let i = 0; i < 20; i++) {
    fs.rmSync(off, { recursive: true, force: true });
    fs.writeFileSync(at("commands/consensus.md"), "mine " + i);
    const codes = await Promise.all(Array.from({ length: 4 }, () => start("setup-overwrite-commands.sh", "consensus")));
    assert.ok(texts(off).includes("mine " + i), `attempt ${i} lost the file`);
    assert.deepEqual(codes, [0, 0, 0, 0]);
    assert.equal(read(at("commands/consensus.md")), bundled);
  }
});

test("a kept copy that is really the file itself does not count", posix, (t) => {
  const { at, run } = home(t);
  const dest = at("commands/consensus.md");
  fs.mkdirSync(at("deliberation-off/commands"), { recursive: true });
  fs.symlinkSync(dest, at("deliberation-off/commands/consensus.md"));
  fs.writeFileSync(dest, "mine");
  assert.equal(run("setup-overwrite-commands.sh", "consensus").status, 0);
  assert.equal(read(at("deliberation-off/commands/consensus.1.md")), "mine");

  fs.writeFileSync(at("rules/deliberation/triggers.md"), "my triggers");
  fs.symlinkSync("../rules/deliberation", at("deliberation-off/rules"));
  assert.equal(run("setup.sh").status, 0);
  assert.ok(texts(at("rules/deliberation")).includes("my triggers"));
});

test("a kept copy never goes into a device or pipe of that name", posix, (t) => {
  const { at, run } = home(t);
  const off = at("deliberation-off/commands");
  fs.mkdirSync(off, { recursive: true });
  fs.symlinkSync("/dev/null", path.join(off, "consensus.md"));
  spawnSync("mkfifo", [path.join(off, "consensus.1.md")]);
  fs.writeFileSync(at("commands/consensus.md"), "mine");
  assert.equal(run("setup-overwrite-commands.sh", "consensus").status, 0);
  assert.equal(read(path.join(off, "consensus.2.md")), "mine");
});

test("kept copies are readable by the owner only", posix, (t) => {
  const { at, run } = home(t);
  fs.writeFileSync(at("commands/consensus.md"), "mine", { mode: 0o600 });
  run("setup-overwrite-commands.sh", "consensus");
  assert.equal(fs.statSync(at("deliberation-off/commands/consensus.md")).mode & 0o777, 0o600);
});

test("setup exits 1 when an old MCP registration stays", posix, (t) => {
  const { dir, run } = home(t);
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ mcpServers: { "deliberation-gemini": {} } }));
  const r = run("setup.sh");
  assert.match(r.out, /CRITICAL - user-scope entries shadow the manifest:deliberation-gemini/);
  assert.equal(r.status, 1);
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ mcpServers: { "deliberation-dev": {} } }));
  const own = run("setup.sh");
  assert.doesNotMatch(own.out, /shadow the manifest/);
  assert.equal(own.status, 0, own.out);
});

test("overlapping setup runs keep every edited file and report no failure", posix, async (t) => {
  const { at, start } = home(t);
  for (let i = 0; i < 5; i++) {
    fs.rmSync(at("deliberation-off"), { recursive: true, force: true });
    fs.mkdirSync(at("rules/deliberation"), { recursive: true });
    fs.writeFileSync(at("rules/deliberation/consensus.md"), "rule " + i);
    fs.writeFileSync(at("rules/deliberation/triggers.md"), "triggers " + i);
    const alias = `---\nname: ask-gpt\n---\nmcp__deliberation ${i}`;
    fs.writeFileSync(at("commands/ask-gpt.md"), alias);
    assert.deepEqual(await Promise.all([start("setup.sh"), start("setup.sh"), start("setup.sh")]), [0, 0, 0]);
    const rules = texts(at("deliberation-off/rules"));
    assert.ok(rules.includes("rule " + i) && rules.includes("triggers " + i));
    assert.ok(texts(at("deliberation-off/commands")).includes(alias));
  }
});
