"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { makeCodexProvider, codexExecArgs } = require("../core/providers/codex.js");
const { makeGeminiProvider, makeGeminiApiProvider } = require("../core/providers/gemini.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const { makeGrokProvider } = require("../core/providers/grok.js");
const { askOne, peerOpinion } = require("../core/orchestrate.js");
const { REVIEW_RESPONSE_FORMAT, REVIEW_SCHEMA } = require("../core/review-schema.js");
const { makeRegistry } = require("../core/registry.js");
const { runDoctor } = require("../server/mcp/doctor.js");
const { validateConfig } = require("../server/openrouter/config.js");
const chat = require("../server/openrouter/index.js");
const grok = require("../server/grok/index.js");

const approval = JSON.stringify({ verdict: "APPROVE", blockers: [], notes: [], needs: [] });
const review = { prompt: "text review", structuredPrompt: "structured review", context: "consensus", apiKey: "test" };
const plain = { prompt: "plain", apiKey: "test" };

test("Codex probes the runner once and reuses a read-only review schema only for peer reviews", async () => {
  let probes = 0;
  const calls = [];
  const p = makeCodexProvider({
    execHelp() { probes++; return "  --output-schema <FILE>\n"; },
    async run(req) { calls.push(req); return { code: 0, stdout: approval, stderr: "" }; },
  });
  await askOne(p, plain);
  await askOne(p, { ...plain, context: "consensus" });
  await askOne(p, { ...review, mode: "implement" });
  await askOne(p, review);
  await askOne(p, review);
  assert.equal(probes, 1);
  assert.equal(p.structuredReplies, true);
  const args = calls.map(c => codexExecArgs(c.mode, c.pin));
  for (const a of args.slice(0, 3)) assert.ok(!a.includes("--output-schema"));
  assert.ok(!codexExecArgs("implement", { structuredReview: true }).includes("--output-schema"));
  const files = args.slice(3).map(a => {
    assert.ok(a.includes("read-only"));
    assert.ok(a.includes("--output-schema"));
    return a[a.indexOf("--output-schema") + 1];
  });
  assert.equal(files[0], files[1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(files[0], "utf8")), REVIEW_SCHEMA);
});

test("without the Codex flag, the prompt, parser and doctor all report text", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-doctor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = makeCodexProvider({
    execHelp: () => "  --output-schema-other <file>",
    async run(req) {
      assert.equal(req.pin.structuredReview, undefined);
      assert.match(req.prompt, /text review/);
      return { code: 0, stderr: "", stdout: "VERDICT: APPROVE" };
    },
  });
  const opinion = peerOpinion(await askOne(p, review), p);
  assert.deepEqual([opinion.structured, opinion.verdict], [false, "APPROVE"]);
  const { findings } = await runDoctor({ providers: [{ ...p, health: async () => ({ ok: true }) }],
    env: { CODEX_BIN: path.join(dir, "unavailable") }, home: dir, configPath: path.join(dir, "config.json"), sessionsDir: dir });
  assert.ok(findings.some(f => f.check === "codex-output-schema" && f.message.includes("free text")));
});

function capture(seen, reply) {
  return async (url, { headers, body }) => {
    const data = JSON.parse(body);
    seen.push({ url, headers, data });
    return { ok: true, text: async () => JSON.stringify(reply(data)) };
  };
}
function bridge(seen) {
  const fetchImpl = capture(seen, () => ({ choices: [{ message: { content: approval } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  return { ...chat, callOpenRouter: args => chat.callOpenRouter({ ...args, fetchImpl }) };
}

test("Gemini sends the schema as response_format on API peer reviews only and keeps agy in text mode", async () => {
  const seen = [];
  const api = makeGeminiApiProvider({ bridge: bridge(seen), model: "model" });
  const agy = { capabilities: {}, async ask(req) {
    assert.equal(req.structuredReview, undefined);
    assert.equal(req.prompt, review.prompt);
    return { provider: "gemini", isError: false, text: "VERDICT: APPROVE", ms: 1 };
  } };
  const p = makeGeminiProvider({ api, agy, env: { GEMINI_API_KEY: "test" } });
  await askOne(p, plain);
  const r = await askOne(p, { ...review, developerInstructions: "reviewer", reasoningEffort: "low" });
  assert.equal(r.text, approval);
  assert.match(seen[0].url, /chat\/completions$/);
  assert.equal(seen[0].data.response_format, undefined);
  const { url, data } = seen[1];
  assert.match(url, /chat\/completions$/);
  assert.equal(data.response_format.type, "json_schema");
  assert.equal(data.response_format.json_schema.strict, true);
  assert.deepEqual(data.response_format.json_schema.schema, REVIEW_SCHEMA);
  assert.equal(data.reasoning_effort, "low");
  const cli = makeGeminiProvider({ api, agy, transport: "agy" });
  assert.equal(cli.structuredReplies, false);
  await askOne(cli, review);
  assert.equal(seen.length, 2);
});

test("delegate configuration reaches Chat Completions, including Bedrock, with model overrides in both directions", async () => {
  for (const name of ["openrouter", "lmstudio", "ollama", "bedrock"]) {
    const seen = [];
    const p = makeOpenAICompatibleProvider({ name, apiBase: "https://test.invalid", apiKeyEnv: "", resolveModel: () => "model", bridge: bridge(seen) });
    const registry = makeRegistry([p]);
    for (const [providerFlag, modelFlag, enabled] of [[undefined, undefined, false], [true, undefined, true], [true, false, false], [false, true, true]]) {
      const { resolved } = validateConfig({ providers: { [name]: { enabled: true, structuredReplies: providerFlag } },
        models: { test: { provider: name, model: "model", consensus: true, structuredReplies: modelFlag } } });
      const [peer] = registry.selectForConsensus({ config: resolved, expert: "" }).providers;
      assert.equal(peer.structuredReplies, enabled);
      await askOne(peer, plain);
      assert.equal(seen.at(-1).data.response_format, undefined);
      await askOne(peer, review);
      const body = seen.at(-1).data;
      assert.deepEqual(body.response_format, enabled ? REVIEW_RESPONSE_FORMAT : undefined);
      assert.match(body.messages.at(-1).content, enabled ? /structured review/ : /text review/);
    }
  }
});

test("Grok forwards the opt-in schema with and without files and lets short replies reach validation", async () => {
  const seen = [];
  let refuse = false;
  const fetchImpl = capture(seen, data => {
    const content = data.text?.format && refuse ? [{ type: "refusal" }]
      : [{ type: "output_text", text: data.text?.format ? "{}" : "A regular response. ".repeat(12) }];
    return { output: [{ type: "message", role: "assistant", content }] };
  });
  const formats = [];
  const record = fn => args => {
    formats.push(args.response_format);
    return fn({ ...args, fetchImpl });
  };
  const p = makeGrokProvider({ bridge: { ...grok, runGrok: record(grok.runGrok), runWithFiles: record(grok.runWithFiles) } });
  for (const enabled of [true, false]) {
    const { resolved } = validateConfig({ providers: { grok: { enabled: true, structuredReplies: enabled } } });
    const [peer] = makeRegistry([p]).selectForConsensus({ config: resolved, expert: "" }).providers;
    await askOne(peer, plain);
    assert.equal(formats.at(-1), undefined);
    assert.equal(seen.at(-1).data.text, undefined);
    for (const files of [[], [{ path: "README.md", mode: "inline" }]]) {
      refuse = files.length > 0;
      const r = await askOne(peer, { ...review, files });
      assert.equal(r.isError, false, r.message);
      assert.deepEqual(formats.at(-1), enabled ? REVIEW_RESPONSE_FORMAT : undefined);
      assert.deepEqual(seen.at(-1).data.text?.format, enabled ? { type: "json_schema", ...REVIEW_RESPONSE_FORMAT.json_schema } : undefined);
      if (enabled) assert.equal(peerOpinion(r, peer).invalidReply, true);
    }
  }
});
