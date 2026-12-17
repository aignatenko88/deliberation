// test/gemini-init.test.js - `init --gemini`: Gemini 4 Carbon over a Gemini API key as one more
// voice, next to the GPT panel or on its own.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { geminiVoice, GEMINI_VOICE } = require("../core/gemini-panel.js");
const { codexPanel } = require("../core/codex-panel.js");
const { resolveSettings } = require("../core/settings.js");
const { makeGeminiProvider, makeGeminiApiProvider } = require("../core/providers/gemini.js");
const { validateConfig, makeConfigReader } = require("../server/openrouter/config.js");
const bridge = require("../server/openrouter/index.js");
const { buildServer, probeHealth } = require("../server/mcp/index.js");
const { runInit, planConfig, parseArgs } = require("../server/mcp/init.js");
const { runDoctor, AGY_TERMS_WARNING } = require("../server/mcp/doctor.js");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gemini-init-"));
const KEY = "gem-test-key-value";
const VOICE = { enabled: true, transport: "api", apiModel: "gemini-4-carbon", consensusReasoningEffort: "high" };

/** A chat/completions endpoint that records every request. */
async function mock(reply = "**Verdict**: APPROVE\nFine.") {
  /** @type {{headers: any, body: any}[]} */ const seen = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw);
      seen.push({ headers: req.headers, body });
      // A request with the review schema gets the JSON reply a structured reviewer returns.
      const content = body.response_format ? JSON.stringify({ verdict: "APPROVE", blockers: [], notes: ["Fine."], needs: [] }) : reply;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  return { server, seen, base: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}/v1beta/openai` };
}

const fakeVoice = (/** @type {string} */ name, /** @type {any} */ health = { ok: true }, /** @type {any} */ result = null) => {
  /** @type {any[]} */ const calls = [];
  return { name, calls, capabilities: {}, health: async () => health, ask: async (/** @type {any} */ req) => { calls.push(req); return result || { provider: name, model: "m", text: "**Verdict**: APPROVE\nFine.", isError: false, ms: 1 }; } };
};

/** Run `fn` with GEMINI_API_KEY in the process environment, where the API provider reads it. */
async function withKey(/** @type {() => Promise<void>} */ fn) {
  const before = { k: process.env.GEMINI_API_KEY, g: process.env.GOOGLE_API_KEY };
  process.env.GEMINI_API_KEY = KEY;
  delete process.env.GOOGLE_API_KEY;
  try { await fn(); } finally {
    if (before.k === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = before.k;
    if (before.g !== undefined) process.env.GOOGLE_API_KEY = before.g;
  }
}

test("GI1: the Gemini voice is Gemini 4 Carbon over the API key only, and a valid providers.gemini block", () => {
  assert.deepEqual(geminiVoice(), VOICE);
  assert.notEqual(geminiVoice(), geminiVoice());
  assert.ok(Object.isFrozen(GEMINI_VOICE));
  const { ok, resolved } = validateConfig({ version: 1, providers: { gemini: geminiVoice() } });
  assert.equal(ok, true);
  assert.deepEqual([resolved.providers.gemini.enabled, resolved.providers.gemini.transport, resolved.providers.gemini.apiModel], [true, "api", "gemini-4-carbon"]);
  assert.equal(resolveSettings("gemini", resolved, { context: "consensus" }, { GEMINI_API_KEY: KEY }).reasoningEffort, "high");
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, "../config/config.schema.json"), "utf8")).$defs.geminiProvider.properties;
  for (const [key, value] of Object.entries(geminiVoice())) {
    assert.equal(schema[key]?.type, typeof value, key);
    if (schema[key].enum) assert.ok(schema[key].enum.includes(value), key);
  }
});

test("GI2: parseArgs takes --gemini on its own and next to the Bedrock flags", () => {
  assert.equal(parseArgs(["--gemini"]).gemini, true);
  assert.equal(parseArgs([]).gemini, undefined);
  const both = parseArgs(["--gemini", "--aws-profile", "work", "--yes"]);
  assert.deepEqual([both.gemini, both.bedrock, both.awsProfile, both.yes, both.error], [true, true, "work", true, undefined]);
  assert.match(String(parseArgs(["--gemini=carbon"]).error), /unknown option/);
});

test("GI3: a new config seats Gemini next to the GPT panel, or on its own without codex", () => {
  const panel = codexPanel();
  const withCodex = planConfig(null, ["codex", "gemini"], undefined, true);
  assert.deepEqual(withCodex.next.providers, { codex: panel.provider, gemini: VOICE, grok: { enabled: false }, openrouter: { enabled: false } });
  assert.deepEqual(withCodex.next.models, panel.models);
  assert.ok(withCodex.changes.includes("providers.gemini: gemini-4-carbon over the Gemini API key (reviews at effort high)"));
  assert.ok(!withCodex.changes.some((c) => c.startsWith("providers.gemini.enabled")));

  // Without the flag a key on the machine still seats nothing.
  assert.deepEqual(planConfig(null, ["codex", "gemini"]).next.providers.gemini, { enabled: false });

  const alone = planConfig(null, ["gemini"], undefined, true);
  assert.deepEqual(alone.next.providers, { gemini: VOICE });
  assert.equal(alone.next.models, undefined);
  assert.deepEqual(alone.changes, ["providers.gemini: gemini-4-carbon over the Gemini API key (reviews at effort high)"]);

  const withOther = planConfig(null, ["gemini", "openrouter"], undefined, true);
  assert.deepEqual(withOther.next.providers, { openrouter: { enabled: true }, gemini: VOICE });
});

test("GI4: on an existing config --gemini turns the voice on, keeps a pinned apiModel, touches nothing else, and is idempotent", () => {
  const panel = codexPanel();
  const existing = { version: 1, providers: { codex: panel.provider, gemini: { enabled: false }, grok: { enabled: false } }, models: panel.models, consensus: { arbiter: "auto" } };
  const snapshot = JSON.stringify(existing);
  const first = planConfig(existing, ["codex", "gemini"], undefined, true);
  assert.equal(JSON.stringify(existing), snapshot);
  assert.deepEqual(first.next.providers.gemini, VOICE);
  assert.deepEqual(first.changes, ["providers.gemini.enabled: false -> true", "providers.gemini.transport: api", "providers.gemini.apiModel: gemini-4-carbon", "providers.gemini.consensusReasoningEffort: high"]);
  assert.deepEqual(first.kept, []);
  assert.deepEqual({ ...first.next, providers: { ...first.next.providers, gemini: existing.providers.gemini } }, existing);
  assert.deepEqual(planConfig(first.next, ["codex", "gemini"], undefined, true).changes, []);

  const pinned = planConfig({ version: 1, providers: { gemini: { transport: "agy", apiModel: "gemini-3.8-flash", timeout: 600000 } } }, ["gemini"], undefined, true);
  assert.deepEqual(pinned.next.providers.gemini, { transport: "api", apiModel: "gemini-3.8-flash", timeout: 600000, enabled: true });
  assert.deepEqual(pinned.changes, ["providers.gemini.enabled: true", "providers.gemini.transport: agy -> api"]);
  assert.deepEqual(pinned.kept, ["providers.gemini.apiModel: gemini-3.8-flash"]);

  // A setup from before keeps its model without a thinking level, and a level the user chose stays.
  const gemini = (/** @type {any} */ block, /** @type {any} */ defaults) => planConfig({ version: 1, providers: { ...(defaults ? { defaults } : {}), gemini: block } }, ["gemini"], undefined, true).next.providers.gemini;
  const older = { enabled: true, transport: "api", apiModel: "gemini-4-neon" };
  assert.deepEqual(gemini(older), older);
  assert.deepEqual(gemini({ ...older, apiModel: "gemini-4-carbon" }), VOICE);
  const carbon = { ...older, apiModel: "gemini-4-carbon" };
  // init keeps and names the level that reviews will use.
  for (const [own, defaults, used] of /** @type {[any, any, string][]} */ ([
    [{ consensusReasoningEffort: "low" }, { consensusReasoningEffort: "high" }, "gemini.consensusReasoningEffort: low"],
    [{ reasoningEffort: "medium" }, undefined, "gemini.reasoningEffort: medium"],
    [{ reasoningEffort: "medium" }, { consensusReasoningEffort: "low" }, "defaults.consensusReasoningEffort: low"],
    [{}, { reasoningEffort: "low" }, "defaults.reasoningEffort: low"],
  ])) {
    const config = { version: 1, providers: { ...(defaults ? { defaults } : {}), gemini: { ...carbon, ...own } } };
    const plan = planConfig(config, ["gemini"], undefined, true);
    assert.deepEqual([plan.next, plan.changes, plan.kept], [config, [], ["providers." + used]]);
    const { resolved } = validateConfig(config);
    assert.equal(resolveSettings("gemini", resolved, { context: "consensus" }, { GEMINI_API_KEY: KEY }).reasoningEffort, used.split(": ")[1]);
  }

  // Without the flag an `enabled: false` stays the user's choice.
  const plain = planConfig(existing, ["codex", "gemini"]);
  assert.deepEqual(plain.next.providers.gemini, { enabled: false });
  assert.ok(plain.kept.includes("providers.gemini.enabled: false"));
});

test("GI5: init --gemini without a key writes nothing, calls nothing and says how to get a key", async () => {
  const home = tmp();
  const file = path.join(home, ".config", "deliberation", "config.json");
  const codex = fakeVoice("codex");
  // An installed agy makes the saved transport healthy; the flag still needs the key.
  const gemini = fakeVoice("gemini");
  /** @type {string[]} */ const lines = [];
  const code = await runInit(["--gemini", "--yes"], {
    env: { HOME: home }, home, isTTY: false, root: home, out: (/** @type {string} */ l) => lines.push(l),
    makeRuntime: () => ({ providers: [codex, gemini], getConfig: () => ({}) }),
    buildServer, probeHealth,
  });
  assert.equal(code, 1);
  assert.match(lines.join("\n"), /found: GPT \(codex\)\n/);
  assert.match(lines.join("\n"), /Gemini was asked for and GEMINI_API_KEY is not set, so nothing was written\.\n.*aistudio\.google\.com\/apikey/);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual([codex.calls, gemini.calls], [[], []]);
});

test("GI6: init --gemini with a key adds the voice to the GPT panel, pings Gemini 4 Carbon over the API and runs the demo on it", async () => {
  const { server, seen, base } = await mock();
  const home = tmp();
  const env = { HOME: home, GEMINI_API_KEY: KEY };
  const file = path.join(home, ".config", "deliberation", "config.json");
  const reader = makeConfigReader(file, env);
  const agy = fakeVoice("gemini");
  const codex = fakeVoice("codex");
  /** @type {string[]} */ const lines = [];
  const deps = {
    env, home, isTTY: false, root: home, out: (/** @type {string} */ l) => lines.push(l),
    // Like the real composition root: the transport and the API model are read when the runtime is built.
    makeRuntime: () => {
      const g = ((reader.get().resolved || {}).providers || {}).gemini || {};
      const api = makeGeminiApiProvider({ bridge, model: g.apiModel, apiBase: base });
      return { providers: [codex, makeGeminiProvider({ agy, api, transport: g.transport, env })], getConfig: () => reader.get().resolved };
    },
    buildServer, probeHealth,
  };
  try {
    await withKey(async () => {
      assert.equal(await runInit(["--gemini"], deps), 0);
      const text = lines.join("\n");
      const panel = codexPanel();
      const written = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.deepEqual(written.providers, { codex: panel.provider, grok: { enabled: false }, openrouter: { enabled: false }, gemini: VOICE });
      assert.deepEqual(written.models, panel.models);
      assert.match(text, /found: GPT \(codex\), Gemini/);
      assert.match(text, /\+ providers\.gemini: gemini-4-carbon over the Gemini API key \(reviews at effort high\)/);
      assert.match(text, /ping Gemini gemini-4-carbon: OK/);
      assert.match(text, /demo verdict: APPROVE/);
      assert.match(text, /gemini APPROVE/);
      assert.ok(!text.includes(KEY));
      // The ping comes first: the pinned model, a low effort, the key as a Bearer token.
      assert.equal(seen[0].body.model, "gemini-4-carbon");
      assert.equal(seen[0].body.reasoning_effort, "low");
      assert.equal(seen[0].headers.authorization, `Bearer ${KEY}`);
      for (const r of seen) assert.equal(r.body.model, "gemini-4-carbon");
      assert.deepEqual(agy.calls, []);

      // A later run needs no flag and changes nothing.
      const bytes = fs.readFileSync(file, "utf8");
      lines.length = 0;
      assert.equal(await runInit(["--no-demo"], deps), 0);
      assert.match(lines.join("\n"), /config: no changes/);
      assert.match(lines.join("\n"), /ping Gemini gemini-4-carbon: OK/);
      assert.equal(fs.readFileSync(file, "utf8"), bytes);
    });
  } finally {
    server.close();
  }
});

test("GI7: on a config that has Gemini turned off, --gemini turns it on and pings it; a refused ping prints the provider's reason", async () => {
  const home = tmp();
  const env = { HOME: home, GEMINI_API_KEY: KEY };
  const file = path.join(home, ".config", "deliberation", "config.json");
  const panel = codexPanel();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, providers: { codex: panel.provider, gemini: { enabled: false }, grok: { enabled: false }, openrouter: { enabled: false } }, models: panel.models }));
  const reader = makeConfigReader(file, env);
  const codex = fakeVoice("codex");
  // The saved config reaches Gemini through nothing that works; the flag still counts the key.
  const refused = fakeVoice("gemini", { ok: false, reason: "agy not found" }, { provider: "gemini", model: "gemini-4-carbon", isError: true, errorKind: "rate-limit", retryable: false, ms: 2, message: "Gemini API error 429: Gemini 4 Carbon is not available on the Free tier." });
  /** @type {string[]} */ const lines = [];
  const deps = {
    env, home, isTTY: false, root: home, out: (/** @type {string} */ l) => lines.push(l),
    makeRuntime: () => ({ providers: [codex, refused], getConfig: () => reader.get().resolved }),
    buildServer, probeHealth,
  };
  assert.equal(await runInit(["--gemini", "--yes", "--no-demo"], deps), 0);
  const text = lines.join("\n");
  assert.match(text, /found: GPT \(codex\), Gemini/);
  assert.match(text, /\+ providers\.gemini\.enabled: false -> true\n\s+\+ providers\.gemini\.transport: api\n\s+\+ providers\.gemini\.apiModel: gemini-4-carbon/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).providers.gemini, VOICE);
  assert.match(text, /ping Gemini gemini-4-carbon: FAIL rate-limit 0\.0s\n\s+Gemini API error 429: Gemini 4 Carbon is not available on the Free tier\./);
  assert.equal(refused.calls.length, 1);
  assert.equal(refused.calls[0].model, undefined);

  // Asked without --yes and without a terminal, the file stays as it is and Gemini stays off.
  fs.writeFileSync(file, JSON.stringify({ version: 1, providers: { codex: panel.provider, gemini: { enabled: false } }, models: panel.models }));
  // The reader re-reads on a changed mtime, and two writes can share one.
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  const bytes = fs.readFileSync(file, "utf8");
  refused.calls.length = 0;
  lines.length = 0;
  assert.equal(await runInit(["--gemini", "--no-demo"], deps), 0);
  assert.match(lines.join("\n"), /config: not changed \(rerun with --yes to apply\)/);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
  assert.deepEqual(refused.calls, []);
});

test("GI8: doctor names the path Gemini runs on, and warns when the saved transport is not the one this server started with", async () => {
  const home = tmp();
  const configPath = path.join(home, "config.json");
  const sessionsDir = path.join(home, "sessions");
  const agy = fakeVoice("gemini");
  const api = makeGeminiApiProvider({ bridge, model: "gemini-4-carbon", apiBase: "http://127.0.0.1:9/v1beta/openai" });
  /** @param {any} config @param {any} provider @param {Record<string,string>} env */
  const gemini = async (config, provider, env) => {
    fs.writeFileSync(configPath, JSON.stringify(config));
    const out = await runDoctor({ providers: [provider], configPath, sessionsDir, env, home });
    return out.findings.filter((/** @type {any} */ f) => f.check === "provider:gemini" || f.check === "gemini-agy-terms");
  };
  await withKey(async () => {
    const env = { GEMINI_API_KEY: KEY };
    const onApi = makeGeminiProvider({ agy, api, transport: "api", env });
    assert.equal(/** @type {any} */ (onApi).transport, "api");
    assert.deepEqual(await gemini({ version: 1, providers: { gemini: VOICE } }, onApi, env), [
      { check: "provider:gemini", status: "ok", message: "Gemini API key set (advisory calls go to the Gemini API)" },
    ]);

    // The file says the API key; this server started before that and still runs agy.
    const stale = makeGeminiProvider({ agy, api, transport: undefined, env: {} });
    assert.equal(/** @type {any} */ (stale).transport, "agy");
    const found = await gemini({ version: 1, providers: { gemini: VOICE } }, stale, {});
    assert.deepEqual(found.map((/** @type {any} */ f) => [f.check, f.status]), [["provider:gemini", "ok"], ["provider:gemini", "warn"], ["gemini-agy-terms", "warn"]]);
    assert.equal(found[0].message, "agy CLI on PATH (Gemini)");
    assert.match(found[1].message, /providers\.gemini\.transport in the config file \(api\) puts Gemini on the API key, but this server started on the agy CLI/);
    assert.match(found[1].fix, /restart the MCP server/);
    assert.equal(found[2].message, AGY_TERMS_WARNING);

    // Turned off in the file: nothing to restart for.
    assert.deepEqual((await gemini({ version: 1, providers: { gemini: { ...VOICE, enabled: false } } }, stale, {})).map((/** @type {any} */ f) => f.status), ["info"]);
  });

  // transport "api" without a key: the fix names the key, not the agy CLI.
  const before = { k: process.env.GEMINI_API_KEY, g: process.env.GOOGLE_API_KEY };
  delete process.env.GEMINI_API_KEY; delete process.env.GOOGLE_API_KEY;
  try {
    const noKey = makeGeminiProvider({ agy, api, transport: "api", env: {} });
    const found = await gemini({ version: 1, providers: { gemini: VOICE } }, noKey, {});
    assert.deepEqual(found.map((/** @type {any} */ f) => f.status), ["warn"]);
    assert.match(found[0].message, /^Gemini unavailable: GEMINI_API_KEY/);
    assert.match(found[0].fix, /set GEMINI_API_KEY in the server env, then restart the host/);
  } finally {
    if (before.k !== undefined) process.env.GEMINI_API_KEY = before.k;
    if (before.g !== undefined) process.env.GOOGLE_API_KEY = before.g;
  }
});

test("GI9: with Gemini as the only model init skips the demo instead of reporting a failure", async () => {
  const { server, seen, base } = await mock();
  const home = tmp();
  const env = { HOME: home, GEMINI_API_KEY: KEY };
  const file = path.join(home, ".config", "deliberation", "config.json");
  const reader = makeConfigReader(file, env);
  /** @type {string[]} */ const lines = [];
  try {
    await withKey(async () => {
      assert.equal(await runInit(["--gemini", "--yes", "--demo"], {
        env, home, isTTY: false, root: home, out: (/** @type {string} */ l) => lines.push(l),
        makeRuntime: () => ({ providers: [makeGeminiApiProvider({ bridge, model: "gemini-4-carbon", apiBase: base })], getConfig: () => reader.get().resolved || {} }),
        buildServer, probeHealth,
      }), 0);
    });
  } finally { server.close(); }
  assert.match(lines.join("\n"), /ping Gemini gemini-4-carbon: OK[^]*demo: skipped, it needs two models/);
  assert.doesNotMatch(lines.join("\n"), /FAIL/);
  assert.equal(seen.length, 1, "only the ping is sent");
});
