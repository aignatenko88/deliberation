"use strict";
// The `surface` switch: which tools the unified server and the three bridges list and
// answer, and which rule and command files the Claude Code plugin ships for it.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const repo = path.join(__dirname, "..");
const { buildServer, toolList } = require("../server/mcp/index.js");
const { validateConfig } = require("../server/openrouter/config.js");
const surface = require("../core/surface.js");

const baseConfig = { providers: {}, openrouter: { maxFanout: 3, models: [] } };
const CONSENSUS_NAMES = [...surface.CONSENSUS_TOOLS].sort();

function tmpConfig(/** @type {any} */ body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deliberation-surface-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(body));
  return file;
}

test("SF1: resolveSurface - config key wins over the env var, and the default is all", () => {
  assert.equal(surface.resolveSurface({}, {}), "all");
  assert.equal(surface.resolveSurface(null, { DELIBERATION_SURFACE: "consensus" }), "consensus");
  assert.equal(surface.resolveSurface({ surface: "all" }, { DELIBERATION_SURFACE: "consensus" }), "all");
  assert.equal(surface.resolveSurface({ surface: "consensus" }, {}), "consensus");
  assert.equal(surface.resolveSurface({ surface: "nope" }, { DELIBERATION_SURFACE: "nope" }), "all");
});

test("SF2: the consensus surface lists the consensus tools only", () => {
  assert.deepEqual(toolList("consensus").map((t) => t.name).sort(), CONSENSUS_NAMES);
  const all = toolList().map((t) => t.name);
  for (const name of ["ask-all", "ask-one", "ask-gpt", "ask-gemini", "architect", "writing-editor"]) {
    assert.ok(all.includes(name), `${name} missing from the full surface`);
  }
  const panel = toolList("consensus").find((t) => t.name === "panel");
  assert.doesNotMatch(panel.description, /ask-all|ask-one/);
});

test("SF3: the server hides and refuses the other tools under the consensus surface", async () => {
  const srv = buildServer({ providers: [], getConfig: () => baseConfig, env: { DELIBERATION_SURFACE: "consensus" } });
  try {
    const list = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.deepEqual(list.result.tools.map((/** @type {any} */ t) => t.name).sort(), CONSENSUS_NAMES);
    for (const name of ["ask-gpt", "ask-all", "ask-one", "architect"]) {
      const res = await srv.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { prompt: "hi" } } });
      assert.match(res.error.message, /turned off/, name);
      assert.match(res.error.message, /"surface": "all"/, name);
    }
    const panel = await srv.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "panel", arguments: {} } });
    assert.ok(Array.isArray(JSON.parse(panel.result.content[0].text).providers));
  } finally {
    srv.close();
  }
});

test("SF4: `surface: all` in the config brings every tool back over the env default", async () => {
  const srv = buildServer({ providers: [], getConfig: () => ({ ...baseConfig, surface: "all" }), env: { DELIBERATION_SURFACE: "consensus" } });
  try {
    const list = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(list.result.tools.length, toolList().length);
  } finally {
    srv.close();
  }
});

test("SF5: validateConfig keeps a valid surface and warns about an invalid one", () => {
  assert.equal(validateConfig({ version: 1, surface: "consensus" }).resolved.surface, "consensus");
  assert.equal("surface" in validateConfig({ version: 1 }).resolved, false);
  const bad = validateConfig({ version: 1, surface: "everything" });
  assert.equal(bad.ok, true);
  assert.equal("surface" in bad.resolved, false);
  assert.ok(bad.resolved.consensusWarnings.some((/** @type {string} */ w) => /surface must be/.test(w)));
  const schema = JSON.parse(fs.readFileSync(path.join(repo, "config/config.schema.json"), "utf8"));
  assert.deepEqual(schema.properties.surface.enum, surface.SURFACES);
});

/**
 * @param {string} rel
 * @param {Record<string, string>} env
 * @param {any[]} requests
 * @returns {Promise<any[]>}
 */
function bridgeSession(rel, env, requests) {
  return new Promise((resolve, reject) => {
    const clean = { ...process.env };
    delete clean.DELIBERATION_SURFACE;
    const child = spawn(process.execPath, [path.join(repo, rel)], { env: { ...clean, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    /** @type {any[]} */
    const replies = [];
    let buf = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${rel}: no reply`)); }, 15000);
    child.stdout.on("data", (d) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try { replies.push(JSON.parse(line)); } catch { continue; }
      }
      if (replies.length >= requests.length) { clearTimeout(timer); child.kill(); resolve(replies); }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
  });
}

const BRIDGES = [
  ["server/gemini/index.js", "gemini"],
  ["server/grok/index.js", "grok"],
  ["server/openrouter/index.js", "openrouter"],
];

for (const [rel, tool] of BRIDGES) {
  test(`SF6: ${tool} bridge lists nothing and refuses calls under the consensus surface`, async () => {
    const env = { DELIBERATION_CONFIG: tmpConfig({ version: 1 }), DELIBERATION_SURFACE: "consensus",
      PATH: path.dirname(process.execPath), GEMINI_API_KEY: "", GOOGLE_API_KEY: "" };
    const replies = await bridgeSession(rel, env, [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: { prompt: "hi" } } },
    ]);
    const byId = new Map(replies.map((r) => [r.id, r]));
    assert.deepEqual(byId.get(1).result.tools, []);
    assert.match(byId.get(2).error.message, /turned off/);
  });

  test(`SF7: ${tool} bridge lists its tools when the config says surface all`, async () => {
    const env = { DELIBERATION_CONFIG: tmpConfig({ version: 1, surface: "all" }), DELIBERATION_SURFACE: "consensus",
      PATH: path.dirname(process.execPath), GEMINI_API_KEY: "test" };
    const replies = await bridgeSession(rel, env, [{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }]);
    assert.ok(replies[0].result.tools.some((/** @type {any} */ t) => t.name === tool));
  });
}

test("SF8: the Claude Code plugin ships the consensus surface", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, ".claude-plugin/plugin.json"), "utf8"));
  for (const [name, server] of Object.entries(manifest.mcpServers)) {
    assert.equal(/** @type {any} */ (server).env.DELIBERATION_SURFACE, "consensus", name);
  }
  assert.equal(surface.pluginSurface(repo, { DELIBERATION_CONFIG: tmpConfig({ version: 1 }) }), "consensus");
  assert.equal(surface.pluginSurface(repo, { DELIBERATION_CONFIG: tmpConfig({ version: 1, surface: "all" }) }), "all");
  const commands = fs.readdirSync(path.join(repo, "commands"));
  assert.ok(commands.includes("consensus.md"));
  assert.deepEqual(commands.filter((f) => /^ask-|^grok-files/.test(f)), []);
  for (const f of ["ask-all.md", "ask-gpt.md", "ask-gemini.md", "ask-grok.md", "ask-openrouter.md", "grok-files.md"]) {
    assert.ok(fs.existsSync(path.join(repo, "extras/commands", f)), f);
  }
});

test("SF9: doctor reports the surface in use", async () => {
  const { runDoctor } = require("../server/mcp/doctor.js");
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "deliberation-surface-sessions-"));
  /** @param {any} config @param {Record<string, string>} env */
  const surfaceFinding = async (config, env) => {
    const out = await runDoctor({ providers: [], configPath: tmpConfig(config), sessionsDir, env });
    return out.findings.find((/** @type {any} */ f) => f.check === "surface");
  };
  assert.match((await surfaceFinding({ version: 1 }, { DELIBERATION_SURFACE: "consensus" })).message, /surface: consensus/);
  assert.match((await surfaceFinding({ version: 1, surface: "all" }, { DELIBERATION_SURFACE: "consensus" })).message, /surface: all/);
  assert.match((await surfaceFinding({ version: 1 }, {})).message, /surface: all/);
});
