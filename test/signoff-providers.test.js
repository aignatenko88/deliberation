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
