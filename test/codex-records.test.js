// test/codex-records.test.js - `provider: "codex"` model records: more GPT voices on one codex login.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { validateConfig, makeConfigReader } = require("../server/openrouter/config.js");
const { makeRegistry } = require("../core/registry.js");
const { makeCodexProvider } = require("../core/providers/codex.js");
const { askAll } = require("../core/orchestrate.js");
const { resolveSettings } = require("../core/settings.js");
const { leverFor } = require("../core/analyze.js");
const { codexPanel } = require("../core/codex-panel.js");
const { schemaRef, SCHEMA_URL } = require("../core/schema-ref.js");
const { buildServer, probeHealth } = require("../server/mcp/index.js");
const { runDoctor, codexCatalog } = require("../server/mcp/doctor.js");
const { runInit, planConfig, installRows, INSTALL } = require("../server/mcp/init.js");
const { STARTER_CONFIG, serverCommand } = require("../server/mcp/setup.js");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "codex-records-"));

/** The panel config: built-in codex pinned, one record. */
const panelConfig = () => ({
  version: 1,
  providers: { codex: { enabled: true, model: "gpt-a", reasoningEffort: "high", consensusReasoningEffort: "xhigh" } },
  models: { sol: { provider: "codex", model: "gpt-b", reasoningEffort: "medium", consensus: true } },
});

/** A real codex provider over a fake `codex exec`, always healthy. `runs` collects every spawn. */
function codexWithFakeCli(pin = {}) {
  /** @type {any[]} */ const runs = [];
  const base = makeCodexProvider({
    ...pin,
    run: async (a) => { runs.push(a); return { code: 0, stdout: "**Verdict**: APPROVE\nFine.", stderr: "tokens used\n1,000\n" }; },
  });
  return { provider: { ...base, health: async () => ({ ok: true }) }, runs };
}

test("CR1: a codex record validates and resolves like any other record", () => {
  const { ok, resolved } = validateConfig(panelConfig());
  assert.equal(ok, true);
  assert.deepEqual(resolved.openrouter.invalidModels, []);
  assert.deepEqual(resolved.consensusWarnings, []);
  const [sol] = resolved.openrouter.models;
  assert.equal(sol.alias, "sol");
  assert.equal(sol.provider, "codex");
  assert.equal(sol.model, "gpt-b");
  assert.equal(sol.reasoning_effort, "medium");
  assert.equal(sol.consensus, true);
  assert.equal(sol.askAll, true);
});

test("CR2: a codex record whose model or effort could not go into codex argv is dropped with a reason", () => {
  const c = panelConfig();
  Object.assign(c.models, {
    flag: { provider: "codex", model: "--oss" },
    spaced: { provider: "codex", model: "gpt b" },
    effort: { provider: "codex", model: "gpt-b", reasoningEffort: "turbo" },
    ceffort: { provider: "codex", model: "gpt-b", consensusReasoningEffort: "HIGH" },
    preset: { provider: "codex", preset: "cheapest-first" },
  });
  const { ok, resolved } = validateConfig(c);
  assert.equal(ok, true, "a bad record never rejects the whole config");
  assert.deepEqual(resolved.openrouter.models.map((m) => m.alias), ["sol"]);
  const reasons = Object.fromEntries(resolved.openrouter.invalidModels.map((m) => [m.alias, m.reason]));
  assert.match(reasons.flag, /not a Codex model id/);
  assert.match(reasons.spaced, /not a Codex model id/);
  assert.match(reasons.effort, /reasoningEffort "turbo" is not a Codex effort/);
  assert.match(reasons.ceffort, /consensusReasoningEffort "HIGH" is not a Codex effort/);
  assert.match(reasons.preset, /preset is OpenRouter-only/);
});

test("CR3: providers.codex.enabled false turns every codex record off; keys codex cannot use are reported", () => {
  const off = panelConfig();
  off.providers.codex.enabled = false;
  assert.deepEqual(validateConfig(off).resolved.openrouter.models, []);

  const extra = panelConfig();
  Object.assign(extra.models.sol, { temperature: 0.2, maxTokens: 100 });
  const { resolved } = validateConfig(extra);
  assert.equal(resolved.openrouter.models.length, 1);
  assert.match(resolved.consensusWarnings.join("\n"), /models\["sol"\] sets temperature\/maxTokens; `codex exec` has no such option/);
});

test("CR4: a codex record does not count as an OpenRouter record (the built-in OpenRouter panel stays)", () => {
  const { resolved } = validateConfig({ version: 1, models: panelConfig().models }, { OPENROUTER_API_KEY: "k" });
  assert.equal(resolved.openrouter.models.filter((m) => m.builtin).length, 3);
  assert.equal(resolved.openrouter.models[0].alias, "sol");
});

test("CR5: the panel is the built-in voice plus codex:<id>, and each voice runs its own model and effort", async () => {
  const config = validateConfig(panelConfig()).resolved;
  const { provider, runs } = codexWithFakeCli(config.providers.codex);
  const registry = makeRegistry([provider]);

  const consensus = registry.selectForConsensus({ config, expert: "code-reviewer" }).providers;
  assert.deepEqual(consensus.map((p) => p.name), ["codex", "codex:sol"]);
  const votes = await askAll(consensus, { prompt: "review" }, { tool: "consensus" });
  assert.deepEqual(votes.map((r) => [r.provider, r.model, r.reasoningEffort, r.isError]), [
    ["codex", "gpt-a", "xhigh", false],
    // The record sets no consensus effort, so providers.codex.consensusReasoningEffort applies.
    ["codex:sol", "gpt-b", "xhigh", false],
  ]);
  assert.deepEqual(runs.map((r) => r.pin), [
    { model: "gpt-a", reasoningEffort: "xhigh" },
    { model: "gpt-b", reasoningEffort: "xhigh" },
  ]);
  assert.deepEqual(votes[1].usage, { totalTokens: 1000 });

  runs.length = 0;
  const asked = await askAll(registry.selectForAskAll({ config, expert: "" }).providers, { prompt: "review" }, { tool: "ask-all" });
  assert.deepEqual(asked.map((r) => [r.provider, r.model, r.reasoningEffort]), [
    ["codex", "gpt-a", "high"],
    ["codex:sol", "gpt-b", "medium"],
  ]);
});

test("CR6: a record with no effort of its own inherits both efforts from providers.codex", async () => {
  const c = panelConfig();
  delete c.models.sol.reasoningEffort;
  const config = validateConfig(c).resolved;
  const { provider, runs } = codexWithFakeCli(config.providers.codex);
  const [, sol] = makeRegistry([provider]).selectForConsensus({ config, expert: "" }).providers;
  const settings = /** @type {any} */ (sol).resolveSettings({ prompt: "x" });
  assert.equal(settings.model, "gpt-b");
  assert.equal(settings.askEffort, "high");
  assert.equal(settings.consensusEffort, "xhigh");
  assert.equal(settings.timeoutMs, 600000);
  await askAll([sol], { prompt: "x" }, { tool: "ask-all" });
  await askAll([sol], { prompt: "x" }, { tool: "consensus" });
  assert.deepEqual(runs.map((r) => r.pin.reasoningEffort), ["high", "xhigh"]);
});

test("CR6b: consensus effort order is the record's, then providers.codex's, then the ask effort - on a direct ask too", async () => {
  const c = panelConfig();
  const config = validateConfig(c).resolved;
  const { provider, runs } = codexWithFakeCli(config.providers.codex);
  const [, sol] = makeRegistry([provider]).selectForConsensus({ config, expert: "" }).providers;
  await sol.ask({ prompt: "x", context: "consensus" });
  await sol.ask({ prompt: "x" });
  await sol.ask({ prompt: "x", context: "consensus", reasoningEffort: "low" });
  assert.deepEqual(runs.map((r) => r.pin.reasoningEffort), ["xhigh", "medium", "low"]);

  delete c.providers.codex.consensusReasoningEffort;
  const plain = validateConfig(c).resolved;
  const second = codexWithFakeCli(plain.providers.codex);
  const [, sol2] = makeRegistry([second.provider]).selectForConsensus({ config: plain, expert: "" }).providers;
  await sol2.ask({ prompt: "x", context: "consensus" });
  assert.equal(second.runs[0].pin.reasoningEffort, "medium");
  assert.equal(/** @type {any} */ (sol2).resolveSettings({ prompt: "x", context: "consensus" }).reasoningEffort, "medium");
});

test("CR7: an unpinned setup inherits everything from the CLI except the record's model", async () => {
  const config = validateConfig({ version: 1, models: { sol: { provider: "codex", model: "gpt-b", consensus: true } } }).resolved;
  const { provider, runs } = codexWithFakeCli();
  const voices = makeRegistry([provider]).selectForConsensus({ config, expert: "" }).providers;
  const votes = await askAll(voices, { prompt: "x" }, { tool: "consensus" });
  assert.deepEqual(runs.map((r) => r.pin), [
    { model: undefined, reasoningEffort: undefined },
    { model: "gpt-b", reasoningEffort: undefined },
  ]);
  assert.deepEqual(votes.map((r) => r.model), ["default", "gpt-b"]);
});

test("CR8: a codex that cannot answer takes its records to `unavailable` with the same reason", () => {
  const config = validateConfig(panelConfig()).resolved;
  const { provider } = codexWithFakeCli();
  const unhealthy = new Map([["codex", "codex CLI not found"]]);
  const sel = makeRegistry([provider]).selectForConsensus({ config, expert: "", unhealthy });
  assert.deepEqual(sel.providers, []);
  assert.deepEqual(sel.unavailable, [{ name: "codex", reason: "codex CLI not found" }, { name: "codex:sol", reason: "codex CLI not found" }]);
});

test("CR9: record timeout, expert filter and the ask-all cap apply to codex records too", () => {
  const c = panelConfig();
  Object.assign(c.models.sol, { timeout: 900000, experts: ["security-analyst"] });
  const config = validateConfig(c).resolved;
  const registry = makeRegistry([codexWithFakeCli().provider]);
  assert.deepEqual(registry.selectForConsensus({ config, expert: "architect" }).providers.map((p) => p.name), ["codex"]);
  const [, sol] = registry.selectForConsensus({ config, expert: "security-analyst" }).providers;
  assert.equal(/** @type {any} */ (sol).resolveSettings({ prompt: "x" }).timeoutMs, 900000);
  assert.equal(sol.capabilities.walksFilesystem, true, "a codex voice reads review files itself");
});

test("CR10: resolveSettings names a codex record's model and falls back to providers.codex for efforts", () => {
  const cfg = { providers: { codex: { reasoningEffort: "high", timeout: 700000 } }, openrouter: { models: [{ alias: "sol", provider: "codex", model: "gpt-b" }] } };
  const s = resolveSettings("codex:sol", cfg, {}, {});
  assert.equal(s.model, "gpt-b");
  assert.equal(s.reasoningEffort, "high");
  assert.equal(s.timeoutMs, 700000);
  // Other record providers keep using only their own fields.
  const other = resolveSettings("ollama:x", { providers: { ollama: { reasoningEffort: "high" } }, openrouter: { models: [{ alias: "x", provider: "ollama", model: "q" }] } }, {}, {});
  assert.equal(other.reasoningEffort, undefined);
});

test("CR11: analyze reads codex:<id> as a record whose lever is models.<id>", () => {
  assert.deepEqual(leverFor("codex:sol"), { kind: "local", alias: "sol" });
  assert.deepEqual(leverFor("codex"), { kind: "codex" });
  assert.equal(leverFor("codex:").kind, "unknown");
});

test("CR12: the recommended panel validates, and init, setup and config.default.json all write it", () => {
  const panel = codexPanel();
  const config = { version: 1, providers: { codex: panel.provider }, models: panel.models };
  const { ok, resolved } = validateConfig(config);
  assert.equal(ok, true);
  assert.deepEqual(resolved.openrouter.invalidModels, []);
  assert.deepEqual(resolved.consensusWarnings, []);
  assert.ok(Object.values(panel.models).every((m) => m.provider === "codex" && m.consensus === true));
  assert.notEqual(Object.values(panel.models)[0].model, panel.provider.model, "the voices are different models");
  codexPanel().provider.model = "mutated";
  assert.equal(codexPanel().provider.model, panel.provider.model, "each call returns a fresh copy");

  const planned = planConfig(null, ["codex"]).next;
  assert.deepEqual(planned.providers.codex, panel.provider);
  assert.deepEqual(Object.keys(planned.providers), ["codex", "gemini", "grok", "openrouter"]);
  assert.deepEqual(planned.models, panel.models);
  assert.deepEqual(STARTER_CONFIG.providers.codex, panel.provider);
  assert.deepEqual(STARTER_CONFIG.models, panel.models);
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "config.default.json"), "utf8"));
  assert.deepEqual(shipped.providers.codex, panel.provider);
  for (const [id, m] of Object.entries(panel.models)) assert.deepEqual(shipped.models[id], m);
});

test("CR13: the schema accepts a codex record and holds it to codex's own model and effort shapes", () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "config.schema.json"), "utf8"));
  const record = schema.$defs.modelRecord;
  assert.ok(record.properties.provider.enum.includes("codex"));
  const rule = record.allOf.find((/** @type {any} */ r) => r.if.properties.provider.const === "codex").then;
  assert.deepEqual(rule.required, ["model"]);
  assert.equal(rule.properties.model.pattern, schema.$defs.codexProvider.properties.model.pattern);
  assert.deepEqual(rule.properties.reasoningEffort.enum, schema.$defs.codexProvider.properties.reasoningEffort.enum);
  assert.deepEqual(rule.properties.consensusReasoningEffort.enum, schema.$defs.codexProvider.properties.reasoningEffort.enum);
});

test("CR14: schemaRef is this checkout's schema file, and the published URL where none ships", () => {
  const ref = schemaRef();
  assert.match(ref, /^file:\/\/.*\/config\/config\.schema\.json$/);
  assert.equal(schemaRef(tmp()), SCHEMA_URL);
  assert.equal(planConfig(null, ["codex"]).next.$schema, ref);
});

/** A CODEX_HOME holding only a model catalog cache. */
function codexHomeWith(models) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "models_cache.json"), JSON.stringify({ models }));
  return dir;
}
const CATALOG = [
  { slug: "gpt-a", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "xhigh" }] },
  { slug: "gpt-b", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] },
  { slug: "gpt-hidden", visibility: "hide", supported_reasoning_levels: [] },
];

/** @param {any} config @param {string} codexHome @param {any} [startedWith] the pins the running server holds; the config's by default */
async function doctorFor(config, codexHome, startedWith) {
  const dir = tmp();
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  // PATH holds a file named codex, so the version probe finds something to run and fails fast.
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\necho codex-cli 0.0.0-test\n", { mode: 0o755 });
  const out = await runDoctor({
    providers: [codexWithFakeCli(startedWith || (config.providers || {}).codex || {}).provider], configPath, sessionsDir: path.join(dir, "sessions"),
    env: { PATH: bin, CODEX_HOME: codexHome, CODEX_API_KEY: "k" }, home: dir, serverDir: dir,
  });
  return out.findings.filter((f) => f.check === "codex-voices");
}

test("CR15: doctor lists the GPT voices and accepts models and efforts the CLI's catalog lists", async () => {
  const c = panelConfig();
  c.models.sol.consensusReasoningEffort = "low";
  const found = await doctorFor(c, codexHomeWith(CATALOG));
  assert.equal(found.length, 1);
  assert.equal(found[0].status, "info");
  assert.match(found[0].message, /codex = gpt-a \(ask high, consensus xhigh\); codex:sol = gpt-b \(ask medium, consensus low\)/);
});

test("CR16: doctor warns about a model the catalog does not list and an effort the model does not list", async () => {
  const c = panelConfig();
  c.providers.codex.model = "gpt-retired";
  const found = await doctorFor(c, codexHomeWith(CATALOG));
  const warns = found.filter((f) => f.status === "warn");
  assert.equal(warns.length, 2);
  assert.match(warns[0].message, /providers\.codex\.model "gpt-retired" is not in the Codex CLI's model catalog/);
  assert.equal(warns[0].fix, "use one of: gpt-a, gpt-b", "hidden models are not suggested");
  // codex:sol inherits consensus effort xhigh from providers.codex; gpt-b lists only low and medium.
  assert.match(warns[1].message, /models\.sol: gpt-b does not list reasoning effort xhigh/);
});

test("CR17: doctor warns when the built-in voice is not pinned, and skips the catalog check without a cache", async () => {
  const found = await doctorFor({ version: 1, models: panelConfig().models }, tmp());
  assert.deepEqual(found.map((f) => f.status), ["info", "warn"]);
  assert.match(found[0].message, /codex = the CLI default model \(ask CLI default, consensus CLI default\)/);
  assert.match(found[1].message, /providers\.codex\.model is not set/);

  assert.equal(codexCatalog({}, tmp()), null);
  const junk = tmp();
  fs.writeFileSync(path.join(junk, "models_cache.json"), "{ not json");
  assert.equal(codexCatalog({ CODEX_HOME: junk }, "/nonexistent"), null);
  assert.deepEqual(codexCatalog({ CODEX_HOME: codexHomeWith(CATALOG) }, "/nonexistent").get("gpt-hidden"), { efforts: [], listed: false });
});

test("CR17b: doctor says when the saved providers.codex pins are not the ones the server started with", async () => {
  const c = panelConfig();
  const found = await doctorFor(c, tmp(), { model: "gpt-old", reasoningEffort: "low" });
  const warn = found.find((f) => f.status === "warn");
  assert.ok(warn);
  assert.match(warn.message, /config file \(model gpt-a, ask high, consensus xhigh\) is not what this server started with \(model gpt-old, ask low, consensus low\)/);
  assert.match(String(warn.fix), /restart/);
  // A malformed saved value is dropped by the adapter too, so it is no difference.
  c.providers.codex.consensusReasoningEffort = "typo";
  const same = await doctorFor(c, tmp(), { model: "gpt-a", reasoningEffort: "high" });
  assert.deepEqual(same.filter((f) => /started with/.test(f.message)), []);
});

test("CR18: init on a codex-only machine writes the panel, pings every GPT voice and runs the demo on them", async () => {
  const home = tmp();
  const env = { HOME: home };
  const file = path.join(home, ".config", "deliberation", "config.json");
  const reader = makeConfigReader(file, env);
  /** @type {any[][]} */ const runtimes = [];
  /** @type {string[]} */ const lines = [];
  /** @type {string[]} */ const otherAsks = [];
  const other = (/** @type {string} */ name) => ({
    name, capabilities: {}, health: async () => ({ ok: true }),
    ask: async () => { otherAsks.push(name); return { provider: name, model: "m", text: "**Verdict**: APPROVE", isError: false, ms: 1 }; },
  });
  const deps = {
    env, home, isTTY: false, root: home,
    out: (/** @type {string} */ l) => lines.push(l),
    // Like the real composition root: provider pins are read when the runtime is built.
    makeRuntime: () => {
      const pin = ((reader.get().resolved || {}).providers || {}).codex || {};
      const { provider, runs } = codexWithFakeCli(pin);
      runtimes.push(runs);
      return { providers: [provider, other("gemini"), other("openrouter")], getConfig: () => reader.get().resolved };
    },
    buildServer, probeHealth,
  };
  assert.equal(await runInit([], deps), 0);
  const text = lines.join("\n");
  const panel = codexPanel();
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  // Gemini and OpenRouter can answer on this machine, and still only GPT is seated.
  assert.deepEqual(written.providers, { codex: panel.provider, gemini: { enabled: false }, grok: { enabled: false }, openrouter: { enabled: false } });
  assert.deepEqual(written.models, panel.models);
  assert.match(text, /found: GPT \(codex\), Gemini, OpenRouter/);
  assert.match(text, /\+ providers\.gemini\.enabled: false \(Gemini found; set it to true to seat it\)/);
  assert.match(text, /\+ providers\.grok\.enabled: false\n/);
  assert.deepEqual(otherAsks, [], "a provider that is off gets no ping and no demo call");
  assert.match(text, new RegExp(`\\+ providers\\.codex\\.model: ${panel.provider.model.replace(/\./g, "\\.")}`));
  assert.match(text, /\+ models\.sol: /);
  assert.match(text, new RegExp(`ping GPT \\(codex\\) ${panel.provider.model.replace(/\./g, "\\.")}: OK`));
  assert.match(text, new RegExp(`ping GPT \\(codex:sol\\) ${panel.models.sol.model.replace(/\./g, "\\.")}: OK`));
  assert.match(text, /demo verdict: APPROVE/);
  // With no host model in init, one GPT voice arbitrates and the other reviews.
  assert.match(text, /arbiter: codex\n\s+voices: codex:sol APPROVE/);
  // The runtime built before the config existed is not the one that pinged.
  assert.equal(runtimes.length, 2);
  assert.deepEqual(runtimes[0], []);
  const models = runtimes[1].map((r) => r.pin.model);
  assert.ok(models.includes(panel.provider.model) && models.includes(panel.models.sol.model));
  // The two pings come first, and each runs at the voice's own ask effort, not a cheaper one.
  assert.deepEqual(runtimes[1].slice(0, 2).map((r) => r.pin.reasoningEffort).sort(), [panel.models.sol.reasoningEffort, panel.provider.reasoningEffort].sort());

  const bytes = fs.readFileSync(file, "utf8");
  lines.length = 0;
  assert.equal(await runInit(["--no-demo"], deps), 0);
  assert.match(lines.join("\n"), /config: keeping your providers\.gemini\.enabled: false/);
  assert.match(lines.join("\n"), /config: no changes/);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

test("CR18b: the install lines name the copy that runs: a checkout its path, a plugin folder nothing, the bundle the published ones", async () => {
  assert.equal(installRows(tmp()), INSTALL);

  const plugin = tmp();
  fs.mkdirSync(path.join(plugin, ".claude-plugin"));
  fs.writeFileSync(path.join(plugin, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "my-market" }));
  assert.equal(installRows(plugin), null);

  fs.mkdirSync(path.join(plugin, ".git"));
  const rows = /** @type {string[][]} */ (installRows(plugin));
  assert.deepEqual(rows, [
    ["Claude Code", `claude plugin marketplace add ${plugin} && claude plugin install deliberation@my-market`],
    ["Any MCP host", `register the server command: node ${path.join(plugin, "server", "mcp", "index.js")}`],
  ]);
  assert.ok(rows.every((r) => !r[1].includes("antonbabenko")), "a checkout never points at another copy");

  /** @type {string[]} */ const lines = [];
  const { provider } = codexWithFakeCli();
  const home = tmp();
  const reader = makeConfigReader(path.join(home, ".config", "deliberation", "config.json"), { HOME: home });
  const deps = {
    env: { HOME: home, CLAUDECODE: "1" }, home, isTTY: false, root: plugin,
    out: (/** @type {string} */ l) => lines.push(l),
    makeRuntime: () => ({ providers: [provider], getConfig: () => reader.get().resolved }),
    buildServer, probeHealth,
  };
  assert.equal(await runInit(["--no-demo"], deps), 0);
  assert.ok(lines.includes(`install (Claude Code): ${rows[0][1]}`));
  fs.rmSync(path.join(plugin, ".git"), { recursive: true });
  lines.length = 0;
  assert.equal(await runInit(["--no-demo"], deps), 0);
  assert.ok(lines.includes(`install: nothing to do, this is an installed plugin (${plugin})`));

  assert.equal(serverCommand(tmp()), "npx -y @antonbabenko/deliberation-mcp");
  assert.equal(serverCommand(), `node ${path.join(__dirname, "..", "server", "mcp", "index.js")}`);
});

test("CR19: the server lists codex records in the panel and answers ask-one for them", async () => {
  const config = validateConfig(panelConfig()).resolved;
  const { provider, runs } = codexWithFakeCli(config.providers.codex);
  const srv = buildServer({ providers: [provider], getConfig: () => config });
  const call = async (/** @type {string} */ name, /** @type {any} */ args) =>
    JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result.content[0].text);
  assert.deepEqual((await call("panel", { prompt: "x" })).providers, ["codex", "codex:sol"]);
  assert.deepEqual((await call("panel", { prompt: "x", for: "consensus" })).providers, ["codex", "codex:sol"]);
  assert.deepEqual((await call("panel", { prompt: "x", for: "consensus" })).models, { codex: "gpt-a", "codex:sol": "gpt-b" });
  const { result } = await call("ask-one", { provider: "codex:sol", prompt: "review this" });
  assert.equal(result.provider, "codex:sol");
  assert.equal(result.model, "gpt-b");
  assert.equal(result.reasoningEffort, "medium");
  assert.equal(runs.at(-1).pin.model, "gpt-b");
  if (srv.close) srv.close();
});

test("CR20: a codex record can be the consensus arbiter; the built-in voice then reviews", async () => {
  const c = panelConfig();
  /** @type {any} */ (c).consensus = { arbiter: { model: "sol" } };
  const validated = validateConfig(c);
  assert.deepEqual(validated.resolved.consensusWarnings, []);
  const config = validated.resolved;
  const { provider, runs } = codexWithFakeCli(config.providers.codex);
  const srv = buildServer({ providers: [provider], getConfig: () => config });
  const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus", arguments: { prompt: "ship it?", maxRounds: 1 } } });
  const out = JSON.parse(res.result.content[0].text);
  assert.deepEqual(out.arbiter, { mode: "server", provider: "codex:sol" });
  assert.deepEqual(out.opinions.map((/** @type {any} */ o) => o.source), ["codex"]);
  assert.equal(out.verdict, "APPROVE");
  assert.ok(runs.some((r) => r.pin.model === "gpt-b") && runs.some((r) => r.pin.model === "gpt-a"));
  if (srv.close) srv.close();
});

test("CR21: a codex record cannot become the OpenRouter default, by flag or by a built-in record's name", async () => {
  const flagged = validateConfig({ version: 1, models: {
    sol: { provider: "codex", model: "gpt-b", default: true },
    or: { provider: "openrouter", model: "vendor/model" },
  } }, { OPENROUTER_API_KEY: "k" }).resolved;
  assert.equal(flagged.openrouter.defaultModel, null);
  assert.equal(flagged.openrouter.models.find((m) => m.alias === "sol").default, false);
  assert.match(flagged.consensusWarnings.join("\n"), /default: true applies to OpenRouter records only; ignored on "sol" \(codex\)/);

  // A codex record named like a built-in OpenRouter record leaves the built-in default in place.
  const shadow = validateConfig({ version: 1, models: { "glm-5-3-flashx": { provider: "codex", model: "gpt-b" } } }, { OPENROUTER_API_KEY: "k" }).resolved;
  assert.equal(shadow.openrouter.defaultModel, "glm-5-3-flashx");
  /** @type {any[]} */ const sent = [];
  const openrouter = {
    name: "openrouter", capabilities: {}, health: async () => ({ ok: true }),
    ask: async (/** @type {any} */ req) => { sent.push(req.model); return { provider: "openrouter", model: req.model, text: "ok", isError: false, ms: 1 }; },
  };
  const srv = buildServer({ providers: [codexWithFakeCli().provider, openrouter], getConfig: () => shadow });
  await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask-openrouter", arguments: { prompt: "x" } } });
  assert.deepEqual(sent, ["z-ai/glm-5.3-flashx"]);
  assert.equal(resolveSettings("openrouter:glm-5-3-flashx", shadow, {}, {}).model, "z-ai/glm-5.3-flashx");
  assert.equal(resolveSettings("codex:glm-5-3-flashx", shadow, {}, {}).model, "gpt-b");
  if (srv.close) srv.close();
});

test("CR22: a malformed providers.codex effort never hides the record's own, and settings match what runs", async () => {
  const c = panelConfig();
  c.providers.codex.consensusReasoningEffort = "typo";
  const config = validateConfig(c).resolved;
  const { provider, runs } = codexWithFakeCli(config.providers.codex);
  const [, sol] = makeRegistry([provider]).selectForConsensus({ config, expert: "" }).providers;
  assert.equal(/** @type {any} */ (sol).resolveSettings({ prompt: "x", context: "consensus" }).reasoningEffort, "medium");
  assert.equal(resolveSettings("codex:sol", config, { context: "consensus" }, {}).reasoningEffort, "medium");
  const [vote] = await askAll([sol], { prompt: "x" }, { tool: "consensus" });
  assert.equal(vote.reasoningEffort, "medium");
  await sol.ask({ prompt: "x", context: "consensus" });
  assert.deepEqual(runs.map((r) => r.pin.reasoningEffort), ["medium", "medium"]);
});

test("CR23: a pinned record's model is the one in its settings, whatever model the caller names", async () => {
  const config = validateConfig(panelConfig()).resolved;
  const { provider, runs } = codexWithFakeCli(config.providers.codex);
  const [, sol] = makeRegistry([provider]).selectForConsensus({ config, expert: "" }).providers;
  assert.equal(/** @type {any} */ (sol).resolveSettings({ prompt: "x", model: "gpt-other" }).model, "gpt-b");
  const [r] = await askAll([sol], { prompt: "x", model: "gpt-other" }, { tool: "ask-all" });
  assert.equal(r.model, "gpt-b");
  assert.equal(runs[0].pin.model, "gpt-b");
});

test("CR24: the dashboard names a codex record as the panel does and points its advice at models.<id>", async () => {
  const { healthReport } = require("../server/dashboard/index.js");
  const { timeoutKey, dropKey } = require("../server/dashboard/analyzer.js");
  const config = validateConfig(panelConfig()).resolved;
  const { provider } = codexWithFakeCli(config.providers.codex);
  const report = await healthReport({ providers: [provider], getConfig: () => config });
  const row = report.models.find((/** @type {any} */ m) => m.name === "codex:sol");
  assert.ok(row, "the record is listed under its panel name");
  assert.equal(row.askAll, true);
  assert.equal(row.consensus, true);
  assert.equal(row.model, "gpt-b");
  assert.equal(row.timeoutMs, 600000);
  assert.equal(timeoutKey("codex:sol"), "models.sol.timeout");
  assert.equal(dropKey("codex:sol"), "models.sol.consensus");
  assert.equal(timeoutKey("openrouter:x"), "models.x.timeout");
  assert.equal(timeoutKey("codex"), "providers.codex.timeout");
  assert.equal(dropKey("grok"), "providers.grok.enabled");
});
