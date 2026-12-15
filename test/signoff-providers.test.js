"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { parseStructuredReview, REVIEW_SCHEMA, SIGNOFF_REVIEW_SCHEMA, reviewResponseFormat } = require("../core/review-schema.js");
const { makeCodexProvider, codexExecArgs } = require("../core/providers/codex.js");
const { makeGeminiApiProvider } = require("../core/providers/gemini.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const { askOne } = require("../core/orchestrate.js");
const bridge = require("../server/openrouter/index.js");
const coverage = Object.fromEntries(["correctness", "security", "dataLoss", "rollback", "failureModes", "operability"]
  .map(key => [key, { status: "checked", detail: "examined " + key }]));
const valid = { assumptions: [], verdict: "APPROVE", notes: [], needs: [], residualRisks: [], challenge: "None found after checking the plan.", blockers: [],
  coverage, settled: [], frame: { ok: true, reason: "checks sufficient" } };

test("strict signoff schema rejects hidden blockers, malformed notes and missing fields", () => {
  const parse = patch => parseStructuredReview(JSON.stringify({ ...valid, ...patch }), "signoff");
  for (const obj of [SIGNOFF_REVIEW_SCHEMA, ...["notes","blockers"].map(k => SIGNOFF_REVIEW_SCHEMA.properties[k].items)]) {
    assert.equal(obj.additionalProperties, false);
    assert.deepEqual(obj.required, Object.keys(obj.properties));
  }
  for (const kind of ["risk", "suggestion"]) {
    for (const word of ["BLOCKER", "blocking", "CRITICAL", "MUST FIX", "REQUEST_CHANGES"]) {
      assert.equal(parse({ notes: [{ kind, text: " " + word + ": fix this" }] }), null);
    }
  }
  for (const n of ["a", { kind: "x", text: "a" }, { kind: "risk" }, { kind: "suggestion", text: "a", extra: true }]) {
    assert.equal(parse({ notes: [n] }), null);
  }
  for (const residualRisks of [undefined, null, "risk", [false], [""]]) assert.equal(parse({ residualRisks }), null);
  assert.ok(parse({ notes: [{ kind: "suggestion", text: "Document this." }] }));
  assert.equal(parseStructuredReview(JSON.stringify(valid)), null);
});

test("Codex and Gemini select the schema for each request without changing execution permissions", async () => {
  const schemas = [];
  const codex = makeCodexProvider({
    execHelp: () => "--output-schema <FILE>",
    async run({ mode, pin }) {
      const args = codexExecArgs(mode, pin);
      assert.ok(args.includes("read-only"));
      schemas.push(JSON.parse(fs.readFileSync(args[args.indexOf("--output-schema") + 1], "utf8")));
      return { code: 0, stdout: JSON.stringify(valid), stderr: "" };
    },
  });
  const gemini = makeGeminiApiProvider({ bridge: { ...bridge, async callOpenRouter(req) {
    schemas.push(req.response_format.json_schema.schema);
    return { text: JSON.stringify(valid) };
  } } });
  for (const p of [codex, gemini]) {
    for (const reviewMode of ["signoff", "advisory"]) {
      const reply = await askOne(p, { context: "consensus", apiKey: "test", prompt: "p", structuredPrompt: "json", reviewMode });
      assert.equal(reply.isError, false, reply.message);
      const expected = reviewMode === "signoff" ? SIGNOFF_REVIEW_SCHEMA : REVIEW_SCHEMA;
      const sent = p === gemini ? reviewResponseFormat({ reviewMode }, { lean: true }).json_schema.schema : expected;
      assert.deepEqual(schemas.at(-1), sent);
    }
  }
});

test("finish_reason length discards even valid JSON in streamed and non-streamed responses", async () => {
  for (const stream of [true, false]) {
    for (const content of ["", JSON.stringify(valid), "VERDICT: APPROVE"]) {
      const fetchImpl = async () => {
        const data = { choices: [{ [stream ? "delta" : "message"]: { content }, finish_reason: "length" }] };
        return stream ? new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } }) : new Response(JSON.stringify(data));
      };
      const provider = makeOpenAICompatibleProvider({ apiBase: "https://example.invalid", apiKeyEnv: "", resolveModel: () => "m",
        stream, structuredReplies: true, bridge: { ...bridge, callOpenRouter: opts => bridge.callOpenRouter({ ...opts, fetchImpl }) } });
      for (const reviewMode of ["signoff", "advisory", undefined]) {
        const r = await askOne(provider, { prompt: "plan", context: "consensus", reviewMode, structuredPrompt: reviewMode && "json" });
        assert.deepEqual([r.isError, r.errorKind, r.text], [true, "truncated", undefined]);
      }
    }
  }
});

test("reordered chat choices cannot splice two objections into an approval", async () => {
  const reviews = [{ ...valid, frame: { ok: false, reason: "missing restore check" } }, { ...valid, verdict: "REJECT" }];
  const pieces = reviews.map(review => {
    const text = JSON.stringify(review), cut = text.indexOf(',"notes"');
    return [text.slice(0, cut), text.slice(cut)];
  });
  const wire = [[0, 1], [1, 0]].map((order, part) => "data: " + JSON.stringify({ choices: order.map(index =>
    ({ index, delta: { content: pieces[index][part] }, finish_reason: part ? "stop" : null })) }) + "\n\n").join("");
  const fetchImpl = async () => new Response(wire + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  const args = { messages: [], stream: true, fetchImpl };
  const structured = await bridge.callOpenRouter({ ...args, response_format: reviewResponseFormat({ reviewMode: "signoff" }) });
  assert.equal(parseStructuredReview(structured.text, "signoff"), null);
  assert.equal((await bridge.callOpenRouter(args)).text, JSON.stringify(reviews[0]));
});

test("Grok reviews take only assistant output_text even when reasoning comes last", async () => {
  const grok = require("../server/grok/index.js");
  const reject = JSON.stringify({ ...valid, verdict: "REQUEST_CHANGES", blockers: [{ category: "correctness",
    text: "Restore loses data", condition: false, impact: { security: false, dataLoss: true, irreversible: false } }] });
  const approval = JSON.stringify(valid);
  const assistant = { type: "message", role: "assistant", content: [{ type: "output_text", text: reject }] };
  const reasoning = { type: "reasoning", content: [{ type: "text", text: approval }] };
  const request = async data => {
    const fetchImpl = async () => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
    return grok.runGrok({ turns: [], apiKey: "test", response_format: reviewResponseFormat({ reviewMode: "signoff" }), fetchImpl });
  };
  const reply = await request({ output: [assistant, reasoning] });
  assert.equal(parseStructuredReview(reply.text, "signoff").verdict, "REQUEST_CHANGES");
  assert.equal((await request({ output_text: approval, output: [assistant, { ...assistant, role: "user",
    content: [{ type: "output_text", text: approval }] }] })).text, reject);
  for (const output of [[reasoning], [{ ...assistant, content: reasoning.content }], []]) {
    assert.equal(parseStructuredReview((await request({ output, output_text: approval })).text, "signoff"), null);
  }
});
