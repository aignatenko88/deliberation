// test/plugin-updates.test.js
// A release reaches a user who does nothing only when no text of the plugin is copied out of it.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (/** @type {string} */ rel) => fs.readFileSync(path.join(root, rel), "utf8");
const manifest = JSON.parse(read(".claude-plugin/plugin.json"));
const HOOK_OUTPUT_MAX = 10000;

/** Run the hook as Claude Code does: the manifest's own command, with no surface in the environment. */
function sessionStart(/** @type {any} */ config, /** @type {string} */ plugin = root) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-hook-"));
  try {
    const file = path.join(dir, "config.json");
    if (config !== undefined) fs.writeFileSync(file, typeof config === "string" ? config : JSON.stringify(config));
    const { DELIBERATION_SURFACE, ...env } = process.env;
    const [{ hooks: [hook] }] = manifest.hooks[1].SessionStart;
    const args = hook.args.map((/** @type {string} */ a) => a.replace("${CLAUDE_PLUGIN_ROOT}", plugin));
    const r = spawnSync(hook.command, args, { cwd: dir, env: { ...env, DELIBERATION_CONFIG: file }, encoding: "utf8", timeout: 20000 });
    return { status: r.status, out: r.stdout };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("PU1: a session start prints the installed version's consensus rule, whole and under the hook limit", () => {
  const rule = read("rules/consensus.md");
  for (const config of [undefined, {}, { surface: "consensus" }, "not json"]) {
    assert.deepEqual(sessionStart(config), { status: 0, out: rule }, JSON.stringify(config));
  }
  assert.ok(rule.length > 0 && rule.length < HOOK_OUTPUT_MAX, `${rule.length} characters`);
});

test("PU2: the full surface prints nothing, because setup installs its longer rules", () => {
  assert.deepEqual(sessionStart({ surface: "all" }), { status: 0, out: "" });
  const longer = fs.readdirSync(path.join(root, "extras/rules")).reduce((n, f) => n + read("extras/rules/" + f).length, 0);
  assert.ok(longer > HOOK_OUTPUT_MAX, "a hook could print these too, so setup would not have to copy them");
});

test("PU3: a plugin without its rule file fails the hook with a code that does not block the session", () => {
  const plugin = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-plugin-"));
  try {
    for (const rel of ["scripts/session-rule.js", "core/surface.js", "core/paths.js", ".claude-plugin/plugin.json"]) {
      fs.mkdirSync(path.dirname(path.join(plugin, rel)), { recursive: true });
      fs.copyFileSync(path.join(root, rel), path.join(plugin, rel));
    }
    assert.deepEqual(sessionStart({}, plugin), { status: 1, out: "" });
  } finally { fs.rmSync(plugin, { recursive: true, force: true }); }
});

test("PU4: only the Claude Code manifest declares the hooks and the band; hooks/hooks.json would load in other hosts too", () => {
  assert.equal(JSON.parse(read(".claude-plugin/plugin.json")).hooks[0], "./band/hooks.json");
  assert.deepEqual(JSON.parse(read("band/hooks.json")), { hooks: {}, modules: ["./band.js"] });
  assert.equal(fs.existsSync(path.join(root, "hooks")), false);
  for (const rel of ["gemini-extension.json", "plugin.json", "plugins/deliberation/.codex-plugin/plugin.json"]) {
    assert.equal("hooks" in JSON.parse(read(rel)), false, rel);
  }
});

test("PU5: the short /consensus only calls the plugin's command and passes the arguments on", () => {
  const stub = read("extras/aliases/consensus.md");
  assert.match(stub, /`skill: "deliberation:consensus"`/);
  assert.match(stub, /\n\$ARGUMENTS\n$/);
  assert.doesNotMatch(stub, /mcp__|consensus-step|CLAUDE_PLUGIN_ROOT/);
  assert.ok(stub.length < 800, "a stub that grows holds text that a release can change");
});

test("PU6: release:version moves every version field together and refuses a number that is not newer", async () => {
  const { setVersion } = require("../scripts/set-version.js");
  const files = ["version.json", ".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", "package.json", "plugins/deliberation/.codex-plugin/plugin.json",
    "gemini-extension.json", "plugin.json", "server/mcp/package.json", "server.json", "server/mcp/index.js"];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-release-"));
  const { GITHUB_WORKSPACE } = process.env;
  const git = (/** @type {string[]} */ ...args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).stdout;
  try {
    for (const rel of files) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.copyFileSync(path.join(root, rel), path.join(dir, rel));
    }
    const now = JSON.parse(read("version.json")).version;
    const [major, minor, patch] = now.split(".").map(Number);
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const before = git("diff", "--name-only");
    for (const bad of [undefined, "", "next", now, `${major}.${minor}`, `v${major + 1}.0.0`, `${major + 1}.0.0-rc.1`, "0.99.99", `${major - 1}.${minor + 1}.${patch + 1}`]) {
      await assert.rejects(setVersion(dir, bad), /usage|is not newer/, String(bad));
    }
    assert.equal(git("diff", "--name-only"), before, "a refused number changed a file");
    const next = `${major}.${minor + 1}.0`;
    assert.equal(await setVersion(dir, next), `${now} -> ${next}`);
    for (const rel of files) {
      const text = fs.readFileSync(path.join(dir, rel), "utf8");
      assert.ok(text.includes(`"${next}"`) && !text.includes(`version": "${now}"`), rel);
    }
    assert.equal(git("diff", "--name-only"), "", "a changed file is not staged");
    // A release that stopped half way: some fields at the new number, one file gone, nothing committed.
    fs.renameSync(path.join(dir, "server.json"), path.join(dir, "away"));
    await assert.rejects(setVersion(dir, next), /server\.json not found/);
    fs.renameSync(path.join(dir, "away"), path.join(dir, "server.json"));
    git("reset", "-q");
    assert.equal(await setVersion(dir, next), `${now} -> ${next}`, "the same command finishes the release");
    assert.deepEqual(git("diff", "--cached", "--name-only").trim().split("\n").sort(), [...files].sort());
  } finally {
    if (GITHUB_WORKSPACE === undefined) delete process.env.GITHUB_WORKSPACE; else process.env.GITHUB_WORKSPACE = GITHUB_WORKSPACE;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PU7: no command file is called look, because it would take the quick /look from the band and from other plugins", () => {
  assert.equal(fs.existsSync(path.join(root, "commands/look.md")), false);
  assert.match(read("commands/change-look.md"), /^name: change-look$/m);
});
