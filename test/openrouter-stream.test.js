"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { callOpenRouter, classifyError } = require("../server/openrouter/index.js");
const { validateConfig } = require("../server/openrouter/config.js");
const { resolveSettings } = require("../core/settings.js");
const { pinAlias } = require("../core/registry.js");
const { makeRuntime } = require("../server/mcp/index.js");
const { askOne } = require("../core/orchestrate.js");

delete process.env.MCP_TOOL_TIMEOUT;

const line = (chunk) => `data: ${JSON.stringify(chunk)}\r\n`;
const delta = (content, finish_reason = null) => line({ choices: [{ delta: { content }, finish_reason }] });
const completion = (content, finish_reason = "stop") => ({ choices: [{ message: { content }, finish_reason }] });
const json = (data) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json; charset=utf-8" } });
function sse(...parts) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(Buffer.from(part));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}
function request(response, options = {}) {
  return callOpenRouter({ messages: [], stream: true, fetchImpl: async () => response, ...options });
}

test("chat transport follows the clamped timeout unless fetchImpl is injected", async t => {
  const stub = name => async () => json(completion(name));
  t.mock.method(globalThis, "fetch", stub("global"));
  t.mock.method(require("../core/long-fetch.js"), "longFetch", stub("long"));
  const call = async (timeoutMs, options) => (await callOpenRouter({ messages: [], timeoutMs, ...options })).text;
  assert.equal(await call(120_000), "global");
  assert.equal(await call(290_000), "global");
  assert.equal(await call(290_001), "long");
  assert.equal(await call(900_000, { stream: true }), "long");
  for (const timeoutMs of [120_000, 900_000]) {
    assert.equal(await call(timeoutMs, { fetchImpl: stub("injected") }), "injected");
  }
  process.env.MCP_TOOL_TIMEOUT = "295000";
  t.after(() => { delete process.env.MCP_TOOL_TIMEOUT; });
  assert.equal(await call(900_000), "global");
});

test("chat stream joins split lines and UTF-8, skips comments and stops at DONE after usage", async () => {
  const bytes = Buffer.from(": keepalive\r\n\r\n" + delta("café ") + ": ping\n" +
    delta([{ text: "a" }, { type: "image" }, { text: "b" }], "stop") +
    line({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, prompt_tokens_details: { cached_tokens: 3 } } }) +
    "data: [DONE]\n\n" + delta("ignored"));
  const split = bytes.indexOf("é") + 1;
  const response = sse(bytes.subarray(0, 21), bytes.subarray(21, split), bytes.subarray(split));
  let payload;
  const out = await request(response, { fetchImpl: async (_, opts) => { payload = JSON.parse(opts.body); return response; } });
  assert.equal(payload.stream, true);
  assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.deepEqual(out, { text: "café ab", usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7, cachedTokens: 3 } });
});

test("chat stream keeps earlier usage and flushes an unterminated last line", async () => {
  const out = await request(sse(line({ usage: { prompt_tokens: 6 } }), delta("ok").trimEnd()));
  assert.deepEqual(out, { text: "ok", usage: { promptTokens: 6 } });
});

test("structured chat replies match JSON including empty content", async () => {
  const response_format = { type: "json_object" };
  for (const text of ['{"ok":true}', ""]) {
    let payload;
    const streamed = await callOpenRouter({ messages: [], stream: true, response_format, fetchImpl: async (_, opts) => {
      payload = JSON.parse(opts.body);
      return sse(delta(text.slice(0, 4)), delta(text.slice(4)), delta("", "stop"));
    } });
    assert.deepEqual(payload.response_format, response_format);
    const plain = await callOpenRouter({ messages: [], response_format, fetchImpl: async (_, opts) => {
      payload = JSON.parse(opts.body);
      return json(completion(text));
    } });
    assert.equal(payload.stream, false);
    assert.equal(payload.stream_options, undefined);
    assert.equal(streamed.text, text);
    assert.deepEqual(streamed, plain);
  }
});

test("empty chat stream keeps the last non-null finish reason and the JSON length hint", async () => {
  const expected = await request(json(completion("", "length")), { stream: false }).catch(e => e);
  assert.equal(expected.code, "parse");
  assert.match(expected.message, /finish_reason: length.*maxTokens/);
  await assert.rejects(request(sse(delta("", "stop"), delta("", "length"), delta(null))), {
    code: "parse", message: expected.message,
  });
});

test("chat stream API errors discard partial text and classify the numeric status", async () => {
  for (const [code, kind] of [[429, "rate-limit"], [503, "upstream"], ["unavailable", "unknown"]]) {
    const response = sse(delta("partial"), line({ error: { code, message: "failed" } }));
    await assert.rejects(request(response, { label: "Gemini" }), e => {
      assert.match(e.message, /^Gemini API error.*failed/);
      assert.equal(e.status, typeof code === "number" ? code : undefined);
      assert.equal(classifyError(e.status, e.code).errorKind, kind);
      return true;
    });
  }
});

test("malformed chat data fails as parse even after a valid delta", async () => {
  await assert.rejects(request(sse(delta("partial"), "data: {broken\n")), { code: "parse" });
});

test("DONE and the deadline both release a stream that stays open", async () => {
  for (const done of [true, false]) {
    let cancelled = false;
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(delta("ok") + (done ? "data: [DONE]\n" : ""))); },
      cancel() { cancelled = true; },
    }), { headers: { "Content-Type": "text/event-stream" } });
    const call = request(response, { timeoutMs: done ? 1000 : 40 });
    if (done) assert.equal((await call).text, "ok");
    else await assert.rejects(call, { code: "timeout" });
    assert.equal(cancelled, true);
  }
});

test("a caller abort during a pending stream read follows the timeout path", async () => {
  const abort = new AbortController();
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(delta("partial"))); },
    pull() { setImmediate(() => abort.abort()); },
  }), { headers: { "Content-Type": "text/event-stream" } });
  await assert.rejects(request(response, { signal: abort.signal, timeoutMs: 1000 }), { code: "timeout" });
  assert.equal(abort.signal.aborted, true);
});

test("a mid-stream socket failure on HTTP 200 is retryable", async () => {
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(delta("partial"))); },
    pull(controller) { controller.error(new TypeError("terminated")); },
  }), { headers: { "Content-Type": "text/event-stream" } });
  await assert.rejects(request(response), e => {
    assert.deepEqual(classifyError(e.status, e.code), { errorKind: "network", retryable: true });
    return true;
  });
});

test("a streaming request still accepts JSON and reads HTTP errors as text", async () => {
  assert.equal((await request(json(completion("ordinary")))).text, "ordinary");
  const error = () => new Response("slow down", { status: 429, headers: { "Content-Type": "text/event-stream", "Retry-After": "2" } });
  for (const stream of [false, true]) {
    await assert.rejects(request(error(), { stream }), {
      message: "OpenRouter API error 429: slow down", status: 429, retryAfterMs: 2000,
    });
  }
});

test("provider stream defaults, config overrides and model pins reach the request", async t => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_, opts) => {
    sent.push(JSON.parse(opts.body));
    return json(completion("ok"));
  });
  let cfg;
  t.mock.method(require("../server/openrouter/config.js"), "makeConfigReader", () => ({ get: () => ({ ok: true, resolved: cfg }) }));
  const defaults = { gemini: true, openrouter: true, bedrock: false, ollama: false, lmstudio: false };
  for (const [name, expected] of Object.entries(defaults)) {
    assert.equal(require("../config/config.default.json").providers[name].stream, expected);
    assert.equal(require("../config/config.schema.json").$defs[name + "Provider"].properties.stream.default, expected);
    for (const stream of [undefined, !expected]) {
      cfg = validateConfig({
        providers: { [name]: { stream, ...(name === "gemini" ? { transport: "api" } : {}) } },
        models: name === "gemini" ? {} : { pinned: { provider: name, model: "m", stream: expected } },
      }).resolved;
      const provider = makeRuntime().providers.find(p => p.name === name);
      assert.equal(provider.resolveSettings({ prompt: "test" }).stream, stream ?? expected);
      const result = await provider.ask({ prompt: "test", apiKey: "mock" });
      assert.equal(result.isError, false, result.message);
      assert.equal(sent.at(-1).stream, stream ?? expected, name);
      assert.deepEqual(sent.at(-1).stream_options, sent.at(-1).stream ? { include_usage: true } : undefined);
      if (name === "gemini") continue;
      const pinned = pinAlias(provider, cfg.openrouter.models[0], {}, cfg);
      assert.equal(pinned.resolveSettings({ prompt: "test" }).stream, expected);
      const reply = await askOne(pinned, { prompt: "test", apiKey: "mock" });
      assert.equal(reply.isError, false, reply.message);
      assert.equal(sent.at(-1).stream, expected, pinned.name);
    }
  }
  assert.equal(resolveSettings("gemini", { providers: { gemini: { transport: "agy", stream: true } } }).stream, undefined);
});

test("invalid stream values are dropped with a warning or rejected per model", () => {
  const { resolved } = validateConfig({
    providers: { openrouter: { stream: "false" }, bedrock: { stream: 1 } },
    models: { bad: { provider: "ollama", model: "m", stream: null } },
  });
  assert.equal(resolved.providers.openrouter.stream, undefined);
  assert.equal(resolveSettings("openrouter", resolved).stream, true);
  assert.equal(resolveSettings("bedrock", resolved).stream, false);
  assert.equal(resolved.consensusWarnings.filter(w => w.includes("stream must be a boolean")).length, 2);
  assert.equal(resolved.openrouter.models.length, 0);
  assert.match(resolved.openrouter.invalidModels[0].reason, /stream must be a boolean/);
});
