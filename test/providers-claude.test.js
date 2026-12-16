"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { peerOpinion } = require("../core/orchestrate.js");
const { makeClaudeProvider } = require("../core/providers/claude.js");
const { CHECKLIST, REVIEW_SCHEMA, SIGNOFF_REVIEW_SCHEMA } = require("../core/review-schema.js");
const { buildServer, makeRuntime } = require("../server/mcp/index.js");
const { validateConfig } = require("../server/openrouter/config.js");

const approve = { verdict: "APPROVE", blockers: [], notes: [], needs: [] };
const signoff = { ...approve, assumptions: [], residualRisks: [], settled: [], challenge: "No further failure found after checking rollback.",
  coverage: Object.fromEntries(CHECKLIST.map(key => [key, { status: "checked", detail: "checked " + key }])),
  frame: { ok: true, reason: "The checks cover deployment." } };
const success = {
  is_error: false, subtype: "success", result: "ignore this text", structured_output: approve,
  modelUsage: { "served-model": { outputTokens: 8 } }, total_cost_usd: 0.125,
  usage: { input_tokens: 10, cache_creation_input_tokens: 3, cache_read_input_tokens: 4, output_tokens: 8 },
};

function environment(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
}

function fixture(t, response = success) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-review-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "stub reviewer");
  const record = path.join(root, "call.json");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  stdin, argv: process.argv.slice(2), cwd: process.cwd(), entries: fs.readdirSync("."),
  removed: Object.keys(process.env).filter(k => k.startsWith("DELIBERATION_")),
  kept: process.env.TEST_DELIBERATION_KEEP
}));
fs.writeFileSync("scratch", "cleanup");
if (stdin.endsWith("hang")) setInterval(() => {}, 1000);
else fs.writeFileSync(1, ${JSON.stringify(typeof response === "string" ? response : JSON.stringify(response))});
`, { mode: 0o700 });
  return { root, bin, record, call: () => JSON.parse(fs.readFileSync(record, "utf8")) };
}

function runtime(t, root, claude) {
  const config = path.join(root, "config.json");
  fs.writeFileSync(config, JSON.stringify({ version: 1, orientation: { enabled: false },
    providers: { claude, codex: { enabled: false }, gemini: { enabled: false }, grok: { enabled: false }, openrouter: { enabled: false } } }));
  environment(t, { DELIBERATION_CONFIG: config, XDG_CACHE_HOME: root });
  const rt = makeRuntime();
  const srv = buildServer({ ...rt, providers: rt.providers.filter(p => p.name === "claude") });
  return async (name, args = {}) => {
    const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return JSON.parse(res.result.content[0].text);
  };
}

test("Claude uses the read-only argv, stdin, filtered environment and a disposable empty cwd per call", async t => {
  const { bin, root, call } = fixture(t);
  environment(t, { DELIBERATION_CONFIG: "hidden", DELIBERATION_TEST: "also hidden", TEST_DELIBERATION_KEEP: "keep" });
  const provider = makeClaudeProvider({ bin });
  assert.equal(provider.resolveSettings({}).timeoutMs, 900000);
  assert.equal(provider.structuredReplies, true);
  assert.equal(provider.capabilities.walksFilesystem, false);
  assert.equal(provider.capabilities.canImplement, false);
  const prompt = "Review this\n– with unicode and \"quotes\"";
  const result = await provider.ask({ prompt, cwd: root });
  assert.equal(result.isError, false, result.message);
  const first = call();
  assert.deepEqual(first.argv, ["-p", "--model", "claude-fable-5-2", "--effort", "high", "--output-format", "json",
    "--json-schema", JSON.stringify(REVIEW_SCHEMA), "--no-session-persistence", "--tools", "", "--strict-mcp-config"]);
  assert.ok(first.stdin.endsWith(prompt));
  assert.deepEqual(first.removed, []);
  assert.equal(first.kept, "keep");
  assert.equal(process.env.DELIBERATION_TEST, "also hidden");
  assert.equal(result.text, JSON.stringify(approve));
  assert.equal(result.model, "served-model");
  assert.equal(result.servedModel, "served-model");
  assert.deepEqual(result.usage, { promptTokens: 17, cachedTokens: 4, completionTokens: 8, totalTokens: 25 });
  assert.equal(result.costUsd, 0.125);
  await provider.ask({ prompt, cwd: root });
  const next = call();
  assert.notEqual(first.cwd, next.cwd);
  for (const run of [first, next]) {
    assert.notEqual(run.cwd, root);
    assert.deepEqual(run.entries, []);
    assert.equal(fs.existsSync(run.cwd), false);
  }
});

test("Claude picks the model with most output and leaves an absent identity unknown", async t => {
  const models = { small: { outputTokens: 1 }, large: { outputTokens: 20 }, last: { outputTokens: 3 } };
  for (const [modelUsage, expected] of [[models, "large"], [{}, null], [undefined, null]]) {
    const { bin } = fixture(t, { ...success, modelUsage, total_cost_usd: "0.50" });
    const reply = await makeClaudeProvider({ bin }).ask({ prompt: "review" });
    assert.equal(reply.servedModel, expected);
    assert.equal(reply.costUsd, undefined);
  }
});

for (const [reason, response] of [
  ["is_error", { ...success, is_error: true }],
  ["unsuccessful subtype", { ...success, subtype: "error_max_turns" }],
  ["missing structured_output", { ...success, structured_output: undefined }],
  ["non-JSON stdout", "VERDICT: APPROVE"],
  ["multiple objects", "{}\n{}"],
]) {
  test("Claude rejects " + reason, async t => {
    const { bin, call } = fixture(t, response);
    const result = await makeClaudeProvider({ bin }).ask({ prompt: "review" });
    assert.equal(result.isError, true);
    assert.equal(result.text, undefined);
    assert.equal(fs.existsSync(call().cwd), false);
  });
}

test("Claude leaves malformed review content to the engine and preserves zero cost", async t => {
  const { bin } = fixture(t, { ...success, total_cost_usd: 0, usage: { input_tokens: 6, output_tokens: 1 } });
  const provider = makeClaudeProvider({ bin });
  const result = await provider.ask({ prompt: "review", reviewMode: "signoff" });
  assert.equal(result.isError, false);
  assert.equal(result.costUsd, 0);
  assert.deepEqual(result.usage, { promptTokens: 6, completionTokens: 1, totalTokens: 7, cachedTokens: 0 });
  assert.equal(peerOpinion(result, provider, "signoff").invalidReply, true);
  assert.equal(peerOpinion(result, provider, "advisory").verdict, "APPROVE");
});

test("Claude refuses workspace-write before spawning", async t => {
  const { bin, record } = fixture(t);
  for (const mode of ["implement", "workspace-write"]) {
    const result = await makeClaudeProvider({ bin }).ask({ mode, prompt: "change" });
    assert.equal(result.isError, true);
    assert.match(result.message, /read-only/);
  }
  assert.equal(fs.existsSync(record), false);
});

test("Claude times out a hung process and cleans its cwd", { timeout: 10000 }, async t => {
  const { bin, call } = fixture(t);
  const result = await makeClaudeProvider({ bin, timeoutMs: 1200 }).ask({ prompt: "hang" });
  assert.equal(result.isError, true);
  assert.equal(result.errorKind, "timeout");
  assert.equal(fs.existsSync(call().cwd), false);
});

test("Claude requires explicit opt-in even with a working binary", async t => {
  const { root, bin } = fixture(t);
  const defaults = require("../config/config.default.json").providers.claude;
  assert.equal(defaults.enabled, false);
  assert.deepEqual(validateConfig({ version: 1 }).resolved.providers.claude, defaults);
  const call = runtime(t, root, { bin });
  const { result } = await call("ask-one", { provider: "claude", prompt: "review" });
  assert.equal(result.errorKind, "disabled");
  assert.match(result.message, /providers.claude.enabled/);
  for (const panel of ["ask-all", "consensus"]) {
    const out = await call("panel", { for: panel });
    assert.deepEqual(out.providers, []);
    assert.deepEqual(out.unavailable, []);
  }
});

test("a missing Claude executable is unavailable in panel and doctor", async t => {
  const { root, bin } = fixture(t);
  const missing = bin + "-missing";
  const failed = await makeClaudeProvider({ bin: missing }).ask({ prompt: "review" });
  assert.equal(failed.errorKind, "not-found");
  const call = runtime(t, root, { enabled: true, bin: missing });
  const panel = await call("panel", { for: "consensus" });
  assert.deepEqual(panel.providers, []);
  assert.equal(panel.unavailable[0].name, "claude");
  assert.match(panel.unavailable[0].reason, /not found/);
  const finding = (await call("doctor")).findings.find(f => f.check === "provider:claude");
  assert.equal(finding.status, "warn");
  assert.match(finding.message, /not found/);
});

test("Claude reports skipped inline files separately from the structured reply", async t => {
  const { root, bin, call } = fixture(t);
  const tool = runtime(t, root, { enabled: true, bin });
  fs.writeFileSync(path.join(root, "app"), "real content");
  const { result } = await tool("ask-one", { provider: "claude", prompt: "review", cwd: root,
    files: [{ path: "app" }, { path: "missing" }] });
  assert.equal(result.isError, false, result.message);
  assert.deepEqual(result.fileDelivery.map(f => f.delivered), [true, false]);
  assert.deepEqual(result.fileNotes, [result.fileDelivery[1]]);
  assert.equal(result.text, JSON.stringify(approve));
  assert.match(call().stdin, /real content/);
});

test("Claude receives an absolute attachment outside cwd, as the other voices do", async t => {
  const { root, bin, call } = fixture(t);
  const tool = runtime(t, root, { enabled: true, bin });
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "claude-other-"));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "cwd"));
  fs.writeFileSync(path.join(other, "notes.md"), "outside content");
  const { result } = await tool("ask-one", { provider: "claude", prompt: "review", cwd: path.join(root, "cwd"),
    files: [{ path: path.join(other, "notes.md") }] });
  assert.deepEqual(result.fileDelivery.map(f => f.delivered), [true], result.message);
  assert.match(call().stdin, /outside content/);
});

test("the configured Claude voice reviews inline files with the signoff schema in consensus-step", async t => {
  const { root, bin, record, call } = fixture(t, { ...success, structured_output: signoff });
  const tool = runtime(t, root, { enabled: true, bin, model: "custom-reviewer", effort: "medium", timeoutMs: 5000 });
  for (const panel of ["ask-all", "consensus"]) {
    const out = await tool("panel", { for: panel });
    assert.deepEqual(out.providers, ["claude"]);
    assert.equal(out.models.claude, "custom-reviewer");
  }
  const finding = (await tool("doctor")).findings.find(f => f.check === "provider:claude");
  assert.equal(finding.status, "ok");
  assert.match(finding.message, /custom-reviewer/);
  assert.equal(fs.existsSync(record), false);
  fs.writeFileSync(path.join(root, "plan.txt"), "inline deployment evidence");
  let sessionId;
  const step = (action, args) => tool("consensus-step", { action, sessionId, ...args });
  const init = await step("init", { mode: "signoff", voices: ["claude"], prompt: "Deploy the planned version.",
    decision: "Deploy?", bar: "No outages", requiredChecks: ["smoke test"], userRequest: "Review deployment",
    cwd: root, files: [{ path: "plan.txt" }] });
  assert.equal(init.status, "await_blind");
  sessionId = init.sessionId;
  assert.equal((await step("record_blind", { blindVerdict: "VERDICT: APPROVE" })).status, "await_peers");
  const round = await step("dispatch_peers");
  assert.equal(round.status, "await_adjudication");
  const [voice] = round.opinions;
  assert.equal(voice.source, "claude");
  assert.equal(voice.structured, true);
  assert.equal(voice.verdict, "APPROVE", voice.message);
  assert.deepEqual(voice.coverage, signoff.coverage);
  assert.equal(voice.sawFiles, true);
  assert.equal(voice.model, "served-model");
  assert.equal(voice.servedModel, "served-model");
  assert.equal(voice.identity, "served-model");
  assert.equal(voice.reasoningEffort, "medium");
  assert.deepEqual(round.spent.voices[0].tokens, { input: 34, cachedInput: 8, output: 16, total: 50 });
  assert.equal(round.spent.costUsd, 0.25);
  const { argv, stdin } = call();
  assert.deepEqual(argv.slice(1, 5), ["--model", "custom-reviewer", "--effort", "medium"]);
  assert.equal(argv[argv.indexOf("--json-schema") + 1], JSON.stringify(SIGNOFF_REVIEW_SCHEMA));
  assert.match(stdin, /=== plan.txt ===\ninline deployment evidence/);
  assert.match(stdin, /You cannot open files/);
  assert.match(stdin, /Review deployment/);
  assert.ok(stdin.includes(require("../core/prompts/index.js").PROMPTS["signoff-reviewer"]));
  const ruled = await step("submit_adjudication", { verdict: "APPROVE", decisions: [] });
  assert.equal(ruled.status, "await_fresh");
  assert.equal(ruled.freshVoice, "claude");
  const end = await step("dispatch_fresh", { cwd: root });
  assert.equal(end.converged, true);
  assert.equal(end.signedOff, false);
});

test("Claude rejects repeated keys before reserializing structured_output", async t => {
  for (const [reviewMode, review] of [["signoff", signoff], ["advisory", approve]]) {
    const raw = '{"verdict":"REJECT","blockers":[{"text":"loss"}],' + JSON.stringify(review).slice(1);
    const { bin } = fixture(t, '{"subtype":"success","structured_output":' + raw + '}');
    const p = makeClaudeProvider({ bin });
    const reply = await p.ask({ prompt: "review", reviewMode, structuredReview: true });
    const opinion = peerOpinion(reply, p, reviewMode);
    assert.equal(opinion.verdict, null);
    assert.ok(opinion.invalidReply || opinion.errorKind === "parse");
  }
});

test("R1-9: Claude approvals require a successful completion without refusal", async t => {
  for (const patch of [{ refusal: "refused" }, { stop_reason: "refusal" }, { stop_reason: "max_tokens" },
    { stop_reason: "model_context_window_exceeded" }, { stop_reason: "pause_turn" }, { terminal_reason: "max_turns" },
    { stop_reason: "end_turn" }, { stop_reason: "tool_use", terminal_reason: "completed" }]) {
    const { bin } = fixture(t, { ...success, structured_output: signoff, ...patch });
    const provider = makeClaudeProvider({ bin });
    const result = await provider.ask({ prompt: "review", reviewMode: "signoff" });
    const opinion = peerOpinion(result, provider, "signoff");
    if (["end_turn", "tool_use"].includes(patch.stop_reason)) assert.equal(opinion.verdict, "APPROVE");
    else assert.deepEqual([opinion.invalidReply, opinion.verdict], [true, null]);
    const advisory = makeClaudeProvider({ bin: fixture(t, { ...success, structured_output: { verdict: "APPROVE", blockers: [], notes: [], needs: [] }, ...patch }).bin });
    const given = peerOpinion(await advisory.ask({ prompt: "review", context: "consensus" }), advisory, "advisory");
    assert.deepEqual([given.invalidReply, given.verdict], [opinion.invalidReply, opinion.verdict], "advisory follows the same rule");
  }
});
