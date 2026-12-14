// test/core-run-cost.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const cost = require("../core/run-cost.js");

const PRICE = { inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.5 };

test("RC1: priceOf returns the entry of a model, and null for anything it cannot price", () => {
  assert.deepEqual(cost.priceOf({ m: PRICE }, "m"), PRICE);
  assert.deepEqual(cost.priceOf({ m: { inputPerMTok: 0, outputPerMTok: 4 } }, "m"), { inputPerMTok: 0, outputPerMTok: 4 });
  assert.equal(cost.priceOf(undefined, "m"), null);
  assert.equal(cost.priceOf("m", "m"), null);
  assert.equal(cost.priceOf({ m: PRICE }, "other"), null);
  assert.equal(cost.priceOf({ m: PRICE }, null), null);
  assert.equal(cost.priceOf({ "": PRICE }, ""), null);
  // An inherited key is not an entry.
  assert.equal(cost.priceOf({}, "constructor"), null);
  assert.equal(cost.priceOf(Object.create({ m: PRICE }), "m"), null);
  assert.equal(cost.priceOf({ m: null }, "m"), null);
  assert.equal(cost.priceOf({ m: 3 }, "m"), null);
  assert.equal(cost.priceOf({ m: { inputPerMTok: 2 } }, "m"), null);
  assert.equal(cost.priceOf({ m: { outputPerMTok: 2 } }, "m"), null);
  assert.equal(cost.priceOf({ m: { inputPerMTok: -1, outputPerMTok: 2 } }, "m"), null);
  assert.equal(cost.priceOf({ m: { inputPerMTok: 1, outputPerMTok: Infinity } }, "m"), null);
  assert.equal(cost.priceOf({ m: { inputPerMTok: "1", outputPerMTok: 2 } }, "m"), null);
  // Like the loader: a malformed cached price drops the entry.
  assert.equal(cost.priceOf({ m: { inputPerMTok: 1, outputPerMTok: 2, cachedInputPerMTok: -3 } }, "m"), null);
});

test("RC2: tokensOf counts everything that is not input as output", () => {
  // OpenAI style: the total is input plus output.
  assert.deepEqual(cost.tokensOf({ promptTokens: 1000, completionTokens: 200, totalTokens: 1200 }), { input: 1000, cachedInput: null, output: 200, total: 1200 });
  // Thinking left out of completionTokens is still in the total.
  assert.deepEqual(cost.tokensOf({ promptTokens: 1000, completionTokens: 200, totalTokens: 1500, cachedTokens: 400 }), { input: 1000, cachedInput: 400, output: 500, total: 1500 });
  // A total below input plus output does not shrink the output.
  assert.deepEqual(cost.tokensOf({ promptTokens: 1000, completionTokens: 300, totalTokens: 1100 }), { input: 1000, cachedInput: null, output: 300, total: 1300 });
  assert.deepEqual(cost.tokensOf({ promptTokens: 1000, totalTokens: 1400 }), { input: 1000, cachedInput: null, output: 400, total: 1400 });
  assert.deepEqual(cost.tokensOf({ promptTokens: 10, completionTokens: 5 }), { input: 10, cachedInput: null, output: 5, total: 15 });
  // The Codex CLI reports a total only.
  assert.deepEqual(cost.tokensOf({ totalTokens: 900 }), { input: null, cachedInput: null, output: null, total: 900 });
  assert.deepEqual(cost.tokensOf({ completionTokens: 7 }), { input: null, cachedInput: null, output: 7, total: null });
  // Cached tokens are part of the input, never more than it, and mean nothing without it.
  assert.equal(cost.tokensOf({ promptTokens: 100, completionTokens: 1, cachedTokens: 250 }).cachedInput, 100);
  assert.equal(cost.tokensOf({ cachedTokens: 250, totalTokens: 300 }).cachedInput, null);
  // A total below the input contradicts itself: it invents no output of 0.
  assert.deepEqual(cost.tokensOf({ promptTokens: 1000, totalTokens: 900 }), { input: 1000, cachedInput: null, output: null, total: null });
  assert.deepEqual(cost.tokensOf({ promptTokens: 1000, completionTokens: 200, totalTokens: 900 }), { input: 1000, cachedInput: null, output: 200, total: 1200 });
  // The same for a total below the output, with no input to go by.
  assert.deepEqual(cost.tokensOf({ completionTokens: 1000, totalTokens: 900 }), { input: null, cachedInput: null, output: 1000, total: null });
  assert.deepEqual(cost.tokensOf({ completionTokens: 900, totalTokens: 900 }), { input: null, cachedInput: null, output: 900, total: 900 });
  assert.deepEqual(cost.tokensOf({ promptTokens: 100, completionTokens: 1000, totalTokens: 900 }), { input: 100, cachedInput: null, output: 1000, total: 1100 });
  assert.deepEqual(cost.tokensOf({ totalTokens: 900 }), { input: null, cachedInput: null, output: null, total: 900 });
  // A count is a whole number from 0 to 10^9; anything else is taken as not reported.
  assert.deepEqual(cost.tokensOf({ promptTokens: 1e9, completionTokens: 1e9 + 1, totalTokens: 1.5, cachedTokens: -1 }), { input: 1e9, cachedInput: null, output: null, total: null });
  assert.deepEqual(cost.tokensOf(/** @type {any} */ ({ promptTokens: Infinity, completionTokens: "5", totalTokens: 1e308 })), { input: null, cachedInput: null, output: null, total: null });
  assert.deepEqual(cost.tokensOf({ promptTokens: 10.5, completionTokens: 2.5, totalTokens: 13 }), { input: null, cachedInput: null, output: null, total: 13 });
  assert.deepEqual(cost.tokensOf({ promptTokens: 1000, totalTokens: 1000 }), { input: 1000, cachedInput: null, output: 0, total: 1000 });
  assert.deepEqual(cost.tokensOf(undefined), { input: null, cachedInput: null, output: null, total: null });
  assert.deepEqual(cost.tokensOf(null), { input: null, cachedInput: null, output: null, total: null });
  assert.deepEqual(cost.tokensOf({ promptTokens: -5, completionTokens: NaN, totalTokens: Infinity }), { input: null, cachedInput: null, output: null, total: null });
});

test("RC3: costOf prices input, cached input and output, and needs both sides", () => {
  const t = cost.tokensOf({ promptTokens: 1000, completionTokens: 200, totalTokens: 1500, cachedTokens: 400 });
  // (600 x 2 + 400 x 0.5 + 500 x 10) / 1e6
  assert.equal(cost.costOf(t, PRICE), 0.0064);
  // Without a cached price the cached input is priced as input: (1000 x 2 + 500 x 10) / 1e6
  assert.equal(cost.costOf(t, { inputPerMTok: 2, outputPerMTok: 10 }), 0.007);
  assert.equal(cost.costOf(t, { inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0 }), 0.0062);
  assert.equal(cost.costOf(t, null), null);
  assert.equal(cost.costOf(cost.tokensOf({ totalTokens: 900 }), PRICE), null);
  assert.equal(cost.costOf(cost.tokensOf({ completionTokens: 900 }), PRICE), null);
  assert.equal(cost.costOf(cost.tokensOf({ promptTokens: 900 }), PRICE), null);
  assert.equal(cost.costOf(cost.tokensOf({ promptTokens: 0, completionTokens: 0 }), PRICE), 0);
  // Rounded to a hundredth of a cent.
  assert.equal(cost.costOf(cost.tokensOf({ promptTokens: 1, completionTokens: 1 }), { inputPerMTok: 3, outputPerMTok: 15 }), 0);
  assert.equal(cost.costOf(cost.tokensOf({ promptTokens: 12345, completionTokens: 6789 }), { inputPerMTok: 3, outputPerMTok: 15 }), 0.1389);
});

test("RC4: addSample keeps the last calls per voice and model", () => {
  const s = cost.newSamples();
  for (let i = 1; i <= cost.SAMPLE_CAP + 3; i++) cost.addSample(s, "codex", "a", { ms: i });
  const kept = /** @type {{ms:number}[]} */ (s.byKey.get("codex\u0000a"));
  assert.equal(kept.length, cost.SAMPLE_CAP);
  assert.equal(kept[0].ms, 4);
  assert.equal(kept[kept.length - 1].ms, cost.SAMPLE_CAP + 3);
  cost.addSample(s, "codex", "b", { ms: 5, usage: { totalTokens: 9 } });
  assert.equal(s.lastModel.get("codex"), "b");
  assert.deepEqual(s.byKey.get("codex\u0000b"), [{ ms: 5, usage: { totalTokens: 9 } }]);
  // A model that is not named is filed under "".
  cost.addSample(s, "gemini", null, { ms: 8 });
  assert.equal(s.lastModel.get("gemini"), "");
  assert.equal(/** @type {any[]} */ (s.byKey.get("gemini\u0000")).length, 1);
  // Not a call: no voice name, or no duration.
  const before = s.byKey.size;
  cost.addSample(s, "", "a", { ms: 1 });
  cost.addSample(s, "grok", "a", /** @type {any} */ ({}));
  cost.addSample(s, "grok", "a", { ms: -1 });
  cost.addSample(s, "grok", "a", /** @type {any} */ (null));
  assert.equal(s.byKey.size, before);
  assert.equal(s.lastModel.has("grok"), false);
});

test("RC4b: addSamples keeps the calls of a fan-out that answered", () => {
  const s = cost.newSamples();
  cost.addSamples(s, [
    { provider: "codex", model: "a", ms: 40, usage: { totalTokens: 9 } },
    { provider: "gemini", model: "g", ms: 15, isError: true },
    { provider: "grok", model: "x", ms: 0, cached: true },
    /** @type {any} */ (null),
  ]);
  assert.deepEqual([...s.byKey.keys()], ["codex\u0000a"]);
  assert.deepEqual(s.byKey.get("codex\u0000a"), [{ ms: 40, usage: { totalTokens: 9 } }]);
  cost.addSamples(s, /** @type {any} */ (undefined));
  assert.equal(s.byKey.size, 1);
});

test("RC5: estimateRun has no figures before a voice has answered once", () => {
  const e = cost.estimateRun({ voices: [{ source: "codex", model: "a" }], samples: cost.newSamples(), pricing: { a: PRICE }, maxRounds: 5 });
  assert.deepEqual(e, { rounds: 5, roundMs: null, runMs: null, costUsd: null, costCents: null, voices: [{ source: "codex", model: "a", calls: 0, ms: null, tokens: null, costUsd: null, unpriced: "no-calls" }] });
  assert.equal(cost.estimateRun({ voices: [], samples: cost.newSamples(), maxRounds: 5 }).roundMs, null);
});

test("RC6: estimateRun spans the fastest and slowest call; a round is its slowest voice, a run is 1 to maxRounds rounds", () => {
  const s = cost.newSamples();
  cost.addSample(s, "codex", "a", { ms: 40000, usage: { totalTokens: 900 } });
  cost.addSample(s, "codex", "a", { ms: 20000, usage: { totalTokens: 500 } });
  cost.addSample(s, "codex", "old", { ms: 999000 });
  cost.addSample(s, "gemini", "g", { ms: 30000, usage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1500, cachedTokens: 400 } });
  cost.addSample(s, "gemini", "g", { ms: 70000, usage: { promptTokens: 2000, completionTokens: 400, totalTokens: 3000, cachedTokens: 800 } });
  cost.addSample(s, "gemini", "g", { ms: 50000 });
  const e = cost.estimateRun({ voices: [{ source: "codex", model: "a" }, { source: "gemini", model: "g" }], samples: s, pricing: { g: PRICE }, maxRounds: 3 });
  assert.deepEqual(e.voices, [
    { source: "codex", model: "a", calls: 2, ms: { low: 20000, high: 40000 }, tokens: { low: 500, high: 900 }, costUsd: null, unpriced: "no-price" },
    { source: "gemini", model: "g", calls: 3, ms: { low: 30000, high: 70000 }, tokens: { low: 1500, high: 3000 }, costUsd: { low: 0.0064, high: 0.0128 } },
  ]);
  assert.deepEqual(e.roundMs, { low: 30000, high: 70000 });
  assert.deepEqual(e.runMs, { low: 30000, high: 210000 });
  assert.deepEqual(e.costUsd, { low: 0.0064, high: 0.0384 });
  assert.equal(e.rounds, 3);
});

test("RC7: estimateRun says why a voice has no price, and sums the voices that have one", () => {
  const s = cost.newSamples();
  cost.addSample(s, "codex", "a", { ms: 10, usage: { totalTokens: 900 } });
  cost.addSample(s, "gemini", "g", { ms: 30, usage: { promptTokens: 1000, completionTokens: 500 } });
  cost.addSample(s, "grok", "x", { ms: 20, usage: { promptTokens: 1000, completionTokens: 500 } });
  const pricing = { a: PRICE, g: PRICE, x: { inputPerMTok: 1, outputPerMTok: 1 } };
  const e = cost.estimateRun({ voices: [{ source: "codex", model: "a" }, { source: "gemini", model: "g" }, { source: "grok", model: "x" }, { source: "new", model: "n" }], samples: s, pricing, maxRounds: 2 });
  assert.deepEqual(e.voices.map((v) => v.unpriced), ["no-split", undefined, undefined, "no-calls"]);
  // (1000 x 2 + 500 x 10) / 1e6 = 0.007 and (1000 + 500) / 1e6 = 0.0015
  assert.deepEqual(e.costUsd, { low: 0.0085, high: 0.017 });
  // One voice without a call: no time for the round.
  assert.equal(e.roundMs, null);
  assert.equal(e.runMs, null);
  assert.equal(cost.estimateRun({ voices: [{ source: "gemini", model: "g" }], samples: s, maxRounds: 2 }).voices[0].unpriced, "no-price");
});

test("RC8: estimateRun matches a voice without a configured model to the model of its last call", () => {
  const s = cost.newSamples();
  cost.addSample(s, "codex", "a", { ms: 10 });
  cost.addSample(s, "codex", "b", { ms: 20 });
  const e = cost.estimateRun({ voices: [{ source: "codex", model: null }, { source: "gemini", model: null }], samples: s, maxRounds: 0 });
  assert.deepEqual(e.voices[0], { source: "codex", model: "b", calls: 1, ms: { low: 20, high: 20 }, tokens: null, costUsd: null, unpriced: "no-price" });
  assert.equal(e.voices[1].model, null);
  // A round limit that is not a positive number counts as one round.
  assert.equal(e.rounds, 1);
  assert.equal(cost.estimateRun({ voices: [], samples: s, maxRounds: 4.9 }).rounds, 4);
});

test("formatEstimate gives review time and cost rounded to cents", () => {
  const samples = cost.newSamples();
  cost.addSample(samples, "gemini", "g", { ms: 76000, usage: { promptTokens: 100000, completionTokens: 500 } });
  for (let i = 1; i < 12; i++) {
    cost.addSample(samples, "gemini", "g", { ms: 220000, usage: { promptTokens: 100000, completionTokens: 35000 } });
  }
  const estimate = cost.estimateRun({ voices: [{ source: "gemini", model: "g" }], samples, pricing: { g: PRICE }, maxRounds: 5 });
  assert.equal(cost.formatEstimate({ ...estimate, budgetMs: 1800000 }),
    "Consensus review: Gemini (g) checks the plan; Claude fixes what it finds. Expect 1 to 5 rounds of 1m 16s–3m 40s each, at most 18m 20s. Hard stop at 30 minutes. Cost: about $0.21–$2.75.");
});

test("formatEstimate explains why a missing token split prevents pricing", () => {
  const samples = cost.newSamples();
  cost.addSample(samples, "codex", "a", { ms: 20000, usage: { totalTokens: 40000 } });
  cost.addSample(samples, "codex", "a", { ms: 40000, usage: { totalTokens: 70000 } });
  const estimate = cost.estimateRun({ voices: [{ source: "codex", model: "a" }], samples, pricing: { a: PRICE }, maxRounds: 3 });
  assert.equal(cost.formatEstimate({ ...estimate, budgetMs: null }),
    "Consensus review: GPT (a) checks the plan; Claude fixes what it finds. Expect 1 to 3 rounds of 20s–40s each, at most 2 minutes. Cost: not priced (GPT reports no token split).");
});

test("formatEstimate caps the total at the reviewer budget and agrees with the first progress line", () => {
  const samples = cost.newSamples();
  cost.addSample(samples, "codex", "a", { ms: 45000, usage: { totalTokens: 40000 } });
  const estimate = { ...cost.estimateRun({ voices: [{ source: "codex", model: "a" }], samples, maxRounds: 5 }), budgetMs: 60000 };
  assert.equal(cost.formatEstimate(estimate),
    "Consensus review: GPT (a) checks the plan; Claude fixes what it finds. Expect 1 to 5 rounds of 45s each, at most 1 minute (the time limit). Cost: not priced (no price set for a).");
  const progress = cost.progressOf({ round: 1, maxRounds: 5, status: "await_peers", spent: { rounds: 0, reviewerMs: 0, hostMs: 1000 }, budgetMs: 60000, roundMs: estimate.roundMs, ledger: [] });
  assert.equal(progress.leftMs?.high, 60000);
  const slow = cost.newSamples();
  cost.addSample(slow, "codex", "a", { ms: 90000, usage: { totalTokens: 40000 } });
  cost.addSample(slow, "codex", "a", { ms: 120000, usage: { totalTokens: 40000 } });
  const short = { ...cost.estimateRun({ voices: [{ source: "codex", model: "a" }], samples: slow, maxRounds: 1 }), budgetMs: 60000 };
  assert.match(cost.formatEstimate(short), /Expect 1 round of 1m, at most 1 minute \(the time limit\)\./);
  const roomy = { ...estimate, budgetMs: 1800000 };
  assert.match(cost.formatEstimate(roomy), /at most 3m 45s\. Hard stop at 30 minutes\./);
});

test("formatEstimate gives the time budget and names every voice without earlier calls", () => {
  const voices = [{ source: "codex", model: null }, { source: "gemini", model: "g" }];
  const estimate = cost.estimateRun({ voices, samples: cost.newSamples(), maxRounds: 5 });
  assert.equal(cost.formatEstimate({ ...estimate, budgetMs: 1800000 }),
    "Consensus review: GPT and Gemini (g) check the plan; Claude fixes what they find. No timing data for GPT and Gemini yet. Up to 5 rounds; hard stop at 30 minutes.");
});

test("formatEstimate omits a null budget and keeps the price of a voice that has answered", () => {
  const samples = cost.newSamples();
  const voices = [{ source: "codex", model: null }, { source: "gemini", model: "g" }];
  cost.addSample(samples, "gemini", "g", { ms: 2000, usage: { promptTokens: 50000, completionTokens: 0 } });
  const estimate = cost.estimateRun({ voices, samples, pricing: { g: PRICE }, maxRounds: 3 });
  assert.equal(cost.formatEstimate({ ...estimate, budgetMs: null }),
    "Consensus review: GPT and Gemini (g) check the plan; Claude fixes what they find. No timing data for GPT yet. Up to 3 rounds. Cost: about $0.10–$0.30 for Gemini; GPT not priced.");
});

test("formatEstimate names the voices covered by partial pricing", () => {
  const samples = cost.newSamples();
  const voices = [{ source: "codex", model: "a" }, { source: "gemini", model: "g" }];
  cost.addSample(samples, "codex", "a", { ms: 1000, usage: { totalTokens: 2000 } });
  cost.addSample(samples, "gemini", "g", { ms: 2000, usage: { promptTokens: 50000, completionTokens: 0 } });
  cost.addSample(samples, "gemini", "g", { ms: 3000, usage: { promptTokens: 50000, completionTokens: 0 } });
  const estimate = cost.estimateRun({ voices, samples, pricing: { g: PRICE }, maxRounds: 2 });
  assert.equal(cost.formatEstimate({ ...estimate, budgetMs: null }),
    "Consensus review: GPT (a) and Gemini (g) check the plan; Claude fixes what they find. Expect 1 to 2 rounds of 2s–3s each, at most 6s. Cost: about $0.10–$0.20 for Gemini; GPT not priced.");
});

test("formatEstimate falls back to one line on missing or malformed input", () => {
  const estimate = { ...cost.estimateRun({ voices: [{ source: "codex", model: null }], samples: cost.newSamples(), maxRounds: 5 }), budgetMs: null };
  for (const bad of [undefined, null, {}, { ...estimate, voices: [] }, { ...estimate, voices: [null] },
    { ...estimate, voices: [{ ...estimate.voices[0], source: "two\nlines" }] },
    { ...estimate, costUsd: { low: 0, high: NaN } }, { ...estimate, rounds: -1 }]) {
    assert.equal(cost.formatEstimate(/** @type {any} */ (bad)), "Consensus review: estimate not available.");
  }
});

test("formatEstimate matches the call history and names a large panel", () => {
  const samples = cost.newSamples();
  const voices = [{ source: "codex", model: "a" }];
  for (let i = 0; i < 20; i++) cost.addSample(samples, "codex", "a", { ms: i ? 182000 : 41000 });
  const estimate = cost.estimateRun({ voices, samples, pricing: { a: PRICE }, maxRounds: 5 });
  assert.equal(cost.formatEstimate({ ...estimate, budgetMs: 1800000 }),
    "Consensus review: GPT (a) checks the plan; Claude fixes what it finds. Expect 1 to 5 rounds of 41s–3m 02s each, at most 15m 10s. Hard stop at 30 minutes. Cost: not priced (GPT reports no token split).");
  const many = Array.from({ length: 20 }, (_, i) => ({ source: `reviewer-${i}`, model: null }));
  const cold = cost.estimateRun({ voices: many, samples, maxRounds: 5 });
  const panel = `20 models (${many.map(v => v.source).join(", ")})`;
  assert.equal(cost.formatEstimate({ ...cold, budgetMs: 1800000 }),
    `Consensus review: ${panel} check the plan; Claude fixes what they find. No timing data for ${panel} yet. Up to 5 rounds; hard stop at 30 minutes.`);
});

const start = {
  voices: ["codex"], round: 1, maxRounds: 5, closing: false, status: "await_peers", ledger: [],
  spent: { rounds: 0, reviewerMs: 0, hostMs: null }, budgetMs: null, roundMs: null,
};

test("formatProgress starts at the first filled cell without guessing a duration", () => {
  const progress = cost.progressOf(start);
  assert.equal(progress.leftMs, null);
  assert.equal(cost.formatProgress(progress), "Round 1 of 5 ■□□□□  Sending the plan to GPT for review (no timing data yet)…");
});

test("formatProgress shows no reviewer time yet as whole seconds, never in milliseconds", () => {
  const line = cost.formatProgress(cost.progressOf({ ...start, spent: { rounds: 0, reviewerMs: 0, hostMs: 19998 }, budgetMs: 1800000 }));
  assert.equal(line, "Round 1 of 5 ■□□□□  Sending the plan to GPT for review (no timing data yet)…" + " ".repeat(21) + "Time: GPT 0s, Claude 20s.");
  assert.match(cost.formatProgress(cost.progressOf({ ...start, spent: { rounds: 0, reviewerMs: 0, hostMs: 700 } })), /Claude 1s/);
});

test("a positive budget under one second never shows as 0s", () => {
  const samples = cost.newSamples();
  cost.addSample(samples, "codex", "a", { ms: 2000, usage: { totalTokens: 1000 } });
  const warm = { ...cost.estimateRun({ voices: [{ source: "codex", model: "a" }], samples, maxRounds: 1 }), budgetMs: 249 };
  assert.match(cost.formatEstimate(warm), /1 round of 1s, at most 1s \(the time limit\)\./);
  const cold = { ...cost.estimateRun({ voices: [{ source: "codex", model: "b" }], samples, maxRounds: 1 }), budgetMs: 249 };
  assert.match(cost.formatEstimate(cold), /hard stop at 1s/);
  const progress = cost.progressOf({ round: 1, maxRounds: 1, closing: true, status: "await_peers", spent: { rounds: 0, reviewerMs: 0, hostMs: 0 }, budgetMs: 249, roundMs: warm.roundMs, ledger: [] });
  assert.equal(progress.leftMs?.high, 249);
  assert.match(cost.formatProgress(progress), /Time: the reviewer 0s\. At most 1s more; hard stop at 1s\.$/);
});

test("formatProgress counts the ledger across rounds and includes only the remaining fan-outs", () => {
  const progress = cost.progressOf({
    ...start, round: 2, status: "await_adjudication", budgetMs: 1800000, roundMs: { low: 41000, high: 190000 },
    results: [{ source: "codex", verdict: "REQUEST_CHANGES", isError: false,
      criticalIssues: [{ category: "scope", description: "one" }, { category: "scope", description: "two" }] }],
    spent: { rounds: 2, reviewerMs: 190000, hostMs: 242000 },
    ledger: [{ action: "accept" }, { action: "accept" }, { action: "accept" }, { action: "dismiss" },
      { action: "defer" }, { action: null }, { action: null }],
  });
  assert.deepEqual(progress.leftMs, { low: 41000, high: 570000 });
  assert.equal(cost.formatProgress(progress),
    "Round 2 of 5 ■■□□□  GPT asked for changes: 2 problems that must be fixed before it says yes. Claude is deciding on them." +
    " ".repeat(21) + "Time: GPT 3m 10s, Claude 4m 02s. At most 9m 30s more if it goes all 5 rounds; hard stop at 30 minutes.");
});

test("formatProgress marks the closing round, counts conditions and omits a missing budget", () => {
  const progress = cost.progressOf({
    ...start, round: 5, closing: true, status: "converged", roundMs: { low: 4000, high: 9000 },
    spent: { rounds: 5, reviewerMs: 23000, hostMs: 0 }, ledger: [{ action: "condition" }, { action: "condition" }],
  });
  assert.equal(progress.leftMs, null);
  assert.equal(cost.formatProgress(progress), "Round 5 of 5 (last round) ■■■■■  Done: GPT and Claude agree after 5 rounds with 2 conditions." +
    " ".repeat(34) + "Time: GPT 23s in total.");
});

test("progressOf includes the upcoming dispatch, respects early closing and caps both ends at the remaining budget", () => {
  const state = { ...start, round: 2, spent: { rounds: 1, reviewerMs: 54000, hostMs: 30000 }, roundMs: { low: 10000, high: 15000 } };
  assert.deepEqual(cost.progressOf(state).leftMs, { low: 10000, high: 60000 });
  assert.deepEqual(cost.progressOf({ ...state, closing: true }).leftMs, { low: 10000, high: 15000 });
  const progress = cost.progressOf({ ...state, budgetMs: 60000 });
  assert.deepEqual(progress.leftMs, { low: 6000, high: 6000 });
  assert.match(cost.formatProgress(progress), /Time: GPT 54s, Claude 30s\. At most 6s more if it goes all 5 rounds; hard stop at 1 minute\.$/);
  assert.deepEqual(cost.progressOf({ ...state, budgetMs: 50000 }).leftMs, { low: 0, high: 0 });
  assert.equal(cost.progressOf({ ...state, status: "converged" }).leftMs, null);
});

test("formatProgress falls back to a single line for bad input", () => {
  const p = cost.progressOf(start);
  for (const bad of [undefined, null, {}, { ...p, round: 0 }, { ...p, round: 6 }, { ...p, maxRounds: Infinity },
    { ...p, reviewerMs: NaN }, { ...p, hostMs: -1 }, { ...p, budgetMs: -1 }, { ...p, leftMs: { low: 8, high: 2 } },
    { ...p, blockers: null }, { ...p, blockers: { ...p.blockers, raised: 1 } }]) {
    assert.equal(cost.formatProgress(/** @type {any} */ (bad)), "Consensus review: progress not available.");
  }
});

test("RC9: addRound sums a round into new totals and leaves the old ones alone", () => {
  const r1 = cost.addRound(undefined, 70, [
    { source: "codex", model: "a", ms: 40, usage: { totalTokens: 900 } },
    { source: "gemini", model: "g", ms: 70, usage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1500, cachedTokens: 400 } },
  ]);
  assert.deepEqual(r1, {
    rounds: 1, reviewerMs: 70,
    voices: {
      "codex\u0000a": { source: "codex", model: "a", calls: 1, errors: 0, ms: 40, seen: { input: 0, cachedInput: 0, output: 0, total: 1 }, input: 0, cachedInput: 0, output: 0, total: 900 },
      "gemini\u0000g": { source: "gemini", model: "g", calls: 1, errors: 0, ms: 70, seen: { input: 1, cachedInput: 1, output: 1, total: 1 }, input: 1000, cachedInput: 400, output: 500, total: 1500 },
    },
    last: { codex: "codex\u0000a", gemini: "gemini\u0000g" },
  });
  const snapshot = JSON.stringify(r1);
  const r2 = cost.addRound(r1, 30, [
    { source: "codex", model: "a", ms: 25, isError: true, usage: { totalTokens: 5 } },
    { source: "gemini", model: "g2", ms: 30, usage: { promptTokens: 10, completionTokens: 5 } },
    { source: "grok", ms: 9, cached: true, usage: { totalTokens: 77 } },
    { source: "or:x", model: null },
  ]);
  assert.equal(JSON.stringify(r1), snapshot);
  assert.deepEqual(r2, {
    rounds: 2, reviewerMs: 100,
    voices: {
      // An errored call counts its time, not its tokens.
      "codex\u0000a": { source: "codex", model: "a", calls: 2, errors: 1, ms: 65, seen: { input: 0, cachedInput: 0, output: 0, total: 1 }, input: 0, cachedInput: 0, output: 0, total: 900 },
      "gemini\u0000g": { source: "gemini", model: "g", calls: 1, errors: 0, ms: 70, seen: { input: 1, cachedInput: 1, output: 1, total: 1 }, input: 1000, cachedInput: 400, output: 500, total: 1500 },
      // An answer under another model is kept apart, so each is priced at its own rate.
      "gemini\u0000g2": { source: "gemini", model: "g2", calls: 1, errors: 0, ms: 30, seen: { input: 1, cachedInput: 0, output: 1, total: 1 }, input: 10, cachedInput: 0, output: 5, total: 15 },
      // A reply from the result cache is not a call; a call without counts is one.
      "or:x\u0000": { source: "or:x", model: "", calls: 1, errors: 0, ms: 0, seen: { input: 0, cachedInput: 0, output: 0, total: 0 }, input: 0, cachedInput: 0, output: 0, total: 0 },
    },
    last: { codex: "codex\u0000a", gemini: "gemini\u0000g2", "or:x": "or:x\u0000" },
  });
  assert.deepEqual(cost.addRound(null, -4, /** @type {any} */ (null)), { rounds: 1, reviewerMs: 0, voices: {}, last: {} });
  assert.deepEqual(cost.addRound(cost.newSpent(), 5, [/** @type {any} */ (null), /** @type {any} */ ({ ms: 3 })]), { rounds: 1, reviewerMs: 5, voices: {}, last: {} });
});

test("RC10: summarizeSpent reports time, tokens and price per voice", () => {
  let spent = cost.addRound(undefined, 70, [
    { source: "codex", model: "a", ms: 40, usage: { totalTokens: 900 } },
    { source: "gemini", model: "g", ms: 70, usage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1500, cachedTokens: 400 } },
    { source: "grok", model: "x", ms: 5, isError: true },
    { source: "quiet", model: "q", ms: 6 },
    { source: "down", ms: 7, isError: true },
  ]);
  spent = cost.addRound(spent, 50, [
    { source: "codex", model: "a", ms: 50, usage: { totalTokens: 100 } },
    { source: "gemini", model: "g", ms: 30, usage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1500, cachedTokens: 400 } },
  ]);
  const out = cost.summarizeSpent(spent, { startedAt: 1000, now: 1500, pricing: { a: PRICE, g: PRICE, x: PRICE } });
  assert.deepEqual(out, {
    wallMs: 500, reviewerMs: 120, hostMs: 380, rounds: 2, costUsd: 0.0128,
    voices: [
      { source: "codex", model: "a", calls: 2, errors: 0, ms: 90, tokens: { input: null, cachedInput: null, output: null, total: 1000 }, costUsd: null, unpriced: "no-split" },
      { source: "gemini", model: "g", calls: 2, errors: 0, ms: 100, tokens: { input: 2000, cachedInput: 800, output: 1000, total: 3000 }, costUsd: 0.0128 },
      { source: "grok", model: "x", calls: 1, errors: 1, ms: 5, tokens: null, costUsd: null, unpriced: "no-calls" },
      { source: "quiet", model: "q", calls: 1, errors: 0, ms: 6, tokens: null, costUsd: null, unpriced: "no-price" },
      // No answer and no model name: there is nothing to price yet, whatever the config says.
      { source: "down", model: null, calls: 1, errors: 1, ms: 7, tokens: null, costUsd: null, unpriced: "no-calls" },
    ],
  });
});

test("RC11: summarizeSpent prices a voice only when every successful call reported input and output", () => {
  let spent = cost.addRound(undefined, 10, [{ source: "gemini", model: "g", ms: 10, usage: { promptTokens: 1000, completionTokens: 500 } }]);
  spent = cost.addRound(spent, 10, [{ source: "gemini", model: "g", ms: 10, usage: { totalTokens: 300 } }]);
  const partial = cost.summarizeSpent(spent, { startedAt: 0, now: 5, pricing: { g: PRICE } });
  assert.deepEqual(partial.voices[0], { source: "gemini", model: "g", calls: 2, errors: 0, ms: 20, tokens: { input: null, cachedInput: null, output: null, total: 1800 }, costUsd: null, unpriced: "no-split" });
  assert.equal(partial.costUsd, null);
  // More reviewer time than wall time on record does not give a negative host time.
  assert.equal(partial.hostMs, 0);
  // An errored call does not stand in the way: its tokens are unknown either way.
  let ok = cost.addRound(undefined, 10, [{ source: "gemini", model: "g", ms: 10, usage: { promptTokens: 1000, completionTokens: 500 } }]);
  ok = cost.addRound(ok, 10, [{ source: "gemini", model: "g", ms: 10, isError: true }]);
  assert.equal(cost.summarizeSpent(ok, { now: 5, pricing: { g: PRICE } }).voices[0].costUsd, 0.007);
  assert.equal(cost.summarizeSpent(ok, { now: 5 }).voices[0].unpriced, "no-price");
});

test("RC12: summarizeSpent of a run with no round, and without a start time", () => {
  assert.deepEqual(cost.summarizeSpent(undefined, { startedAt: 100, now: 400 }), { wallMs: 300, reviewerMs: 0, hostMs: 300, rounds: 0, costUsd: null, voices: [] });
  assert.deepEqual(cost.summarizeSpent(cost.newSpent(), { now: 400 }), { wallMs: null, reviewerMs: 0, hostMs: null, rounds: 0, costUsd: null, voices: [] });
  assert.equal(cost.summarizeSpent(null, { startedAt: 900, now: 400 }).wallMs, 0);
});

test("RC13: a failed call never replaces the model of an answer, so the cost stays", () => {
  const pricing = { "@preset/a": { inputPerMTok: 5, outputPerMTok: 10 } };
  const r1 = cost.addRound(undefined, 10, [{ source: "or:x", model: "@preset/a", ms: 10, usage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 } }]);
  const r2 = cost.addRound(r1, 10, [{ source: "or:x", model: "unknown", ms: 10, isError: true }]);
  const out = cost.summarizeSpent(r2, { now: 0, pricing });
  assert.equal(out.costUsd, 0.007);
  assert.deepEqual(out.voices, [{ source: "or:x", model: "@preset/a", calls: 2, errors: 1, ms: 20, tokens: { input: 1000, cachedInput: null, output: 200, total: 1200 }, costUsd: 0.007 }]);
  // A voice that has only failed so far is named by its failed call, until an answer names the model.
  const f1 = cost.addRound(undefined, 10, [{ source: "or:x", model: "unknown", ms: 10, isError: true }]);
  assert.equal(cost.summarizeSpent(f1, { now: 0, pricing }).voices[0].model, "unknown");
  const f2 = cost.addRound(f1, 10, [{ source: "or:x", model: "@preset/a", ms: 10, usage: { promptTokens: 1000, completionTokens: 200 } }]);
  const f3 = cost.addRound(f2, 10, [{ source: "or:x", model: "unknown", ms: 10, isError: true }]);
  assert.equal(cost.summarizeSpent(f3, { now: 0, pricing }).voices[0].model, "@preset/a");
  assert.equal(cost.summarizeSpent(f3, { now: 0, pricing }).costUsd, 0.007);
});

test("RC14: a retried call is two calls: the failed first attempt, then the result", () => {
  const ok = cost.addRound(undefined, 100, [{ source: "gemini", model: "g", ms: 25, usage: { totalTokens: 50 }, retried: { ms: 75 } }]);
  assert.deepEqual(cost.summarizeSpent(ok, { now: 0 }).voices, [{ source: "gemini", model: "g", calls: 2, errors: 1, ms: 100, tokens: { input: null, cachedInput: null, output: null, total: 50 }, costUsd: null, unpriced: "no-price" }]);
  // Both attempts failed: two errors. A first attempt without a time still counts as a call.
  const bad = cost.addRound(undefined, 100, [{ source: "gemini", model: "g", ms: 25, isError: true, retried: {} }]);
  assert.deepEqual(cost.summarizeSpent(bad, { now: 0 }).voices, [{ source: "gemini", model: "g", calls: 2, errors: 2, ms: 25, tokens: null, costUsd: null, unpriced: "no-calls" }]);
  const plain = cost.addRound(undefined, 100, [/** @type {any} */ ({ source: "gemini", model: "g", ms: 25, retried: "yes" })]);
  assert.equal(cost.summarizeSpent(plain, { now: 0 }).voices[0].calls, 1);
});

test("RC15: costs are summed before they are rounded", () => {
  const pricing = { g: { inputPerMTok: 0.02, outputPerMTok: 0.1 } };
  const usage = { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 };   // 0.00004 USD a call
  const samples = cost.newSamples();
  cost.addSample(samples, "gemini", "g", { ms: 10, usage });
  const est = cost.estimateRun({ voices: [{ source: "gemini", model: "g" }], samples, pricing, maxRounds: 5 });
  assert.deepEqual(est.costUsd, { low: 0, high: 0.0002 });
  assert.deepEqual(est.voices[0].costUsd, { low: 0, high: 0 });
  let spent = cost.newSpent();
  for (let i = 0; i < 5; i++) spent = cost.addRound(spent, 10, [{ source: "gemini", model: "g", ms: 10, usage }]);
  assert.equal(cost.summarizeSpent(spent, { now: 0, pricing }).costUsd, 0.0002);
  // Two voices of 0.00004 each: the run's total is their sum, not the sum of two rounded zeros.
  const two = cost.addRound(undefined, 10, [{ source: "a", model: "g", ms: 10, usage }, { source: "b", model: "g", ms: 10, usage }]);
  const out = cost.summarizeSpent(two, { now: 0, pricing });
  assert.deepEqual(out.voices.map((v) => v.costUsd), [0, 0]);
  assert.equal(out.costUsd, 0.0001);
});

test("RC16: each token count is given only when every answered call reported it", () => {
  const pricing = { g: { inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.5 } };
  const voice = (/** @type {any[]} */ usages) => cost.summarizeSpent(cost.addRound(undefined, 1, usages.map((usage) => ({ source: "gemini", model: "g", ms: 1, usage }))), { now: 0, pricing }).voices[0];
  // Input alone is kept; there is no cost without output.
  assert.deepEqual(voice([{ promptTokens: 1000 }]), { source: "gemini", model: "g", calls: 1, errors: 0, ms: 1, tokens: { input: 1000, cachedInput: null, output: null, total: null }, costUsd: null, unpriced: "no-split" });
  // No cache count reported: null, not 0, and the input is billed at the input price.
  const plain = voice([{ promptTokens: 1000, completionTokens: 200 }]);
  assert.deepEqual(plain.tokens, { input: 1000, cachedInput: null, output: 200, total: 1200 });
  assert.equal(plain.costUsd, 0.004);
  assert.deepEqual(voice([{ promptTokens: 1000, completionTokens: 200, cachedTokens: 0 }]).tokens, { input: 1000, cachedInput: 0, output: 200, total: 1200 });
  // One call of two reported cached input: the count is not given, the cached rate still applies to it.
  const mixed = voice([{ promptTokens: 1000, completionTokens: 200, cachedTokens: 400 }, { promptTokens: 1000, completionTokens: 200 }]);
  assert.deepEqual(mixed.tokens, { input: 2000, cachedInput: null, output: 400, total: 2400 });
  assert.equal(mixed.costUsd, 0.0074);
  // One call of two reported only a total: the total is known for both, input and output are not.
  const part = voice([{ promptTokens: 1000, completionTokens: 200 }, { totalTokens: 900 }]);
  assert.deepEqual(part.tokens, { input: null, cachedInput: null, output: null, total: 2100 });
  assert.equal(part.costUsd, null);
  assert.equal(voice([undefined]).tokens, null);
});

test("RC17: a sum on a rounding boundary rounds the same way in the estimate and in the totals", () => {
  const pricing = { g: { inputPerMTok: 1, outputPerMTok: 1 } };
  const usage = { promptTokens: 1090, completionTokens: 200, totalTokens: 1290 };   // 0.00129 USD a call, 0.00645 for five
  const samples = cost.newSamples();
  let spent = cost.newSpent();
  for (let i = 0; i < 5; i++) {
    cost.addSample(samples, "gemini", "g", { ms: 10, usage });
    spent = cost.addRound(spent, 10, [{ source: "gemini", model: "g", ms: 10, usage }]);
  }
  assert.equal(cost.summarizeSpent(spent, { now: 0, pricing }).costUsd, 0.0065);
  assert.equal(cost.estimateRun({ voices: [{ source: "gemini", model: "g" }], samples, pricing, maxRounds: 5 }).costUsd?.high, 0.0065);
  assert.equal(cost.costOf({ input: 5450, cachedInput: null, output: 1000, total: 6450 }, pricing.g), 0.0065);
  // A voice without usage is `no-split` with no tokens object.
  const silent = cost.summarizeSpent(cost.addRound(undefined, 1, [{ source: "gemini", model: "g", ms: 1 }]), { now: 0, pricing }).voices[0];
  assert.deepEqual([silent.tokens, silent.unpriced], [null, "no-split"]);
});

test("RC18: a cost just under a rounding boundary stays under it", () => {
  const pricing = { g: { inputPerMTok: 0.11111, outputPerMTok: 0.66667 } };
  const usage = { promptTokens: 456, completionTokens: 149, totalTokens: 605 };   // 0.00014999999 USD
  assert.equal(cost.costOf(cost.tokensOf(usage), pricing.g), 0.0001);
  const samples = cost.newSamples();
  cost.addSample(samples, "gemini", "g", { ms: 10, usage });
  const est = cost.estimateRun({ voices: [{ source: "gemini", model: "g" }], samples, pricing, maxRounds: 1 });
  assert.deepEqual(est.costUsd, { low: 0.0001, high: 0.0001 });
  assert.equal(cost.summarizeSpent(cost.addRound(undefined, 10, [{ source: "gemini", model: "g", ms: 10, usage }]), { now: 0, pricing }).costUsd, 0.0001);
  // A price is the number the JSON parser made of it: one written with more digits than a number holds is the nearest number.
  assert.equal(cost.costOf(cost.tokensOf({ promptTokens: 100, completionTokens: 0 }), JSON.parse('{"inputPerMTok":0.49999999999999999,"outputPerMTok":0}')), 0.0001);
  assert.equal(cost.costOf(cost.tokensOf({ promptTokens: 100, completionTokens: 0 }), JSON.parse('{"inputPerMTok":0.4999999999999999,"outputPerMTok":0}')), 0);
  // Prices in exponent form are read exactly too; half a unit rounds up.
  assert.equal(cost.costOf({ input: 1e9, cachedInput: null, output: 0, total: 1e9 }, { inputPerMTok: 1.5e-7, outputPerMTok: 0 }), 0.0002);
  assert.equal(cost.costOf({ input: 5e8, cachedInput: null, output: 0, total: 5e8 }, { inputPerMTok: 1e-7, outputPerMTok: 0 }), 0.0001);
  assert.equal(cost.costOf({ input: 4.99e8, cachedInput: null, output: 0, total: 4.99e8 }, { inputPerMTok: 1e-7, outputPerMTok: 0 }), 0);
  assert.equal(cost.costOf({ input: 3, cachedInput: null, output: 1, total: 4 }, { inputPerMTok: 0.1, outputPerMTok: 0.2 }), 0);
  assert.equal(cost.costOf({ input: 3e6, cachedInput: 1e6, output: 1e6, total: 4e6 }, { inputPerMTok: 0.1, outputPerMTok: 0.2, cachedInputPerMTok: 0.07 }), 0.47);
  assert.equal(cost.costOf({ input: 2e21, cachedInput: null, output: 0, total: 2e21 }, { inputPerMTok: 1, outputPerMTok: 0 }), 2e15);
  // Cached input beyond the input is cut to it.
  assert.equal(cost.costOf({ input: 1e6, cachedInput: 3e6, output: 0, total: 1e6 }, { inputPerMTok: 2, outputPerMTok: 0, cachedInputPerMTok: 0.5 }), 0.5);
  // In an estimate the fastest and the dearest call are found exactly, whatever their order.
  const two = cost.newSamples();
  cost.addSample(two, "gemini", "g", { ms: 10, usage: { promptTokens: 9000, completionTokens: 0 } });
  cost.addSample(two, "gemini", "g", { ms: 10, usage });
  cost.addSample(two, "gemini", "g", { ms: 10, usage: { promptTokens: 0, completionTokens: 300 } });
  assert.deepEqual(cost.estimateRun({ voices: [{ source: "gemini", model: "g" }], samples: two, pricing, maxRounds: 3 }).costUsd, { low: 0.0001, high: 0.003 });
});

test("RC19: answers under two models are priced each at its own rate", () => {
  const pricing = { g: { inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.5 }, g2: { inputPerMTok: 10, outputPerMTok: 20 } };
  const r1 = cost.addRound(undefined, 70, [{ source: "gemini", model: "g", ms: 70, usage: { promptTokens: 1000, completionTokens: 200, totalTokens: 1500, cachedTokens: 400 } }]);
  const r2 = cost.addRound(r1, 30, [{ source: "gemini", model: "g2", ms: 30, usage: { promptTokens: 10, completionTokens: 5 } }]);
  const out = cost.summarizeSpent(r2, { now: 0, pricing });
  assert.equal(out.costUsd, 0.0066);
  assert.deepEqual(out.voices, [
    { source: "gemini", model: "g", calls: 1, errors: 0, ms: 70, tokens: { input: 1000, cachedInput: 400, output: 500, total: 1500 }, costUsd: 0.0064 },
    { source: "gemini", model: "g2", calls: 1, errors: 0, ms: 30, tokens: { input: 10, cachedInput: null, output: 5, total: 15 }, costUsd: 0.0002 },
  ]);
  // A failure goes to the model that answered last; one of the two having no price leaves the other's cost in the total.
  const r3 = cost.addRound(r2, 5, [{ source: "gemini", model: "unknown", ms: 5, isError: true }]);
  const later = cost.summarizeSpent(r3, { now: 0, pricing: { g: pricing.g } });
  assert.deepEqual(later.voices.map((v) => [v.model, v.calls, v.errors, v.costUsd, v.unpriced]), [["g", 1, 0, 0.0064, undefined], ["g2", 2, 1, null, "no-price"]]);
  assert.equal(later.costUsd, 0.0064);
  // Back to the first model: its entry goes on.
  const r4 = cost.addRound(r3, 5, [{ source: "gemini", model: "g", ms: 5, usage: { promptTokens: 1000, completionTokens: 500, cachedTokens: 400 } }]);
  assert.deepEqual(cost.summarizeSpent(r4, { now: 0, pricing }).voices.map((v) => [v.model, v.calls, v.costUsd]), [["g", 2, 0.0128], ["g2", 2, 0.0002]]);
  assert.equal(JSON.stringify(r3), JSON.stringify(cost.addRound(r2, 5, [{ source: "gemini", model: "unknown", ms: 5, isError: true }])));
});

test("RC20: calls that failed before a voice's first answer join the model that answers", () => {
  const f1 = cost.addRound(undefined, 10, [{ source: "codex", model: "unknown", ms: 10, isError: true }, { source: "grok", model: "x", ms: 1, usage: { totalTokens: 5 } }]);
  const f2 = cost.addRound(f1, 10, [{ source: "codex", ms: 7, isError: true }]);
  assert.deepEqual(cost.summarizeSpent(f2, { now: 0 }).voices.filter((v) => v.source === "codex"), [
    { source: "codex", model: "unknown", calls: 1, errors: 1, ms: 10, tokens: null, costUsd: null, unpriced: "no-calls" },
    { source: "codex", model: null, calls: 1, errors: 1, ms: 7, tokens: null, costUsd: null, unpriced: "no-calls" },
  ]);
  const f3 = cost.addRound(f2, 10, [{ source: "codex", model: "gpt-x", ms: 40, usage: { totalTokens: 900 } }]);
  assert.deepEqual(cost.summarizeSpent(f3, { now: 0 }).voices, [
    { source: "grok", model: "x", calls: 1, errors: 0, ms: 1, tokens: { input: null, cachedInput: null, output: null, total: 5 }, costUsd: null, unpriced: "no-price" },
    { source: "codex", model: "gpt-x", calls: 3, errors: 2, ms: 57, tokens: { input: null, cachedInput: null, output: null, total: 900 }, costUsd: null, unpriced: "no-price" },
  ]);
  assert.equal(JSON.stringify(f2), JSON.stringify(cost.addRound(f1, 10, [{ source: "codex", ms: 7, isError: true }])));
});

test("RC21: a failed first attempt goes to the model that answered last, not to the one the retry reports", () => {
  const a = cost.addRound(undefined, 10, [{ source: "gemini", model: "A", ms: 10, usage: { promptTokens: 1, completionTokens: 1 } }]);
  const b = cost.addRound(a, 100, [{ source: "gemini", model: "B", ms: 25, retried: { ms: 75 }, usage: { promptTokens: 1, completionTokens: 1 } }]);
  assert.deepEqual(cost.summarizeSpent(b, { now: 0 }).voices.map((v) => [v.model, v.calls, v.errors, v.ms]), [["A", 2, 1, 85], ["B", 1, 0, 25]]);
  // Before any answer the failed attempt has no entry to go to: it joins the model that answers.
  const first = cost.addRound(undefined, 100, [{ source: "gemini", model: "B", ms: 25, retried: { ms: 75 }, usage: { totalTokens: 9 } }]);
  assert.deepEqual(cost.summarizeSpent(first, { now: 0 }).voices.map((v) => [v.model, v.calls, v.errors, v.ms]), [["B", 2, 1, 100]]);
  // No answer yet: each failed attempt stands under the model it reports, and both join the model that answers.
  const p1 = cost.addRound(undefined, 119, [{ source: "or", model: "unknown", ms: 77, isError: true, retried: { ms: 42, model: "@preset/a" } }]);
  assert.deepEqual(cost.summarizeSpent(p1, { now: 0 }).voices.map((v) => [v.model, v.calls, v.errors, v.ms]), [["@preset/a", 1, 1, 42], ["unknown", 1, 1, 77]]);
  // A first attempt that names no model stands under no model, not under the retry's.
  const p0 = cost.addRound(undefined, 100, [{ source: "ol", model: "unknown", ms: 78, isError: true, retried: { ms: 22, model: "" } }]);
  assert.deepEqual(cost.summarizeSpent(p0, { now: 0 }).voices.map((v) => [v.model, v.calls, v.errors, v.ms]), [[null, 1, 1, 22], ["unknown", 1, 1, 78]]);
  assert.deepEqual(p1.last, {});
  const p2 = cost.addRound(p1, 5, [{ source: "or", model: "@preset/b", ms: 5, usage: { totalTokens: 3 } }, { source: "other", model: "unknown", ms: 1, isError: true }]);
  assert.deepEqual(cost.summarizeSpent(p2, { now: 0 }).voices.map((v) => [v.source, v.model, v.calls, v.errors, v.ms]), [["or", "@preset/b", 3, 2, 124], ["other", "unknown", 1, 1, 1]]);
  // An answer takes over the failed calls of its own voice only.
  const p3 = cost.addRound(p2, 5, [{ source: "or", model: "@preset/c", ms: 5, usage: { totalTokens: 3 } }]);
  assert.deepEqual(cost.summarizeSpent(p3, { now: 0 }).voices.map((v) => [v.source, v.model, v.calls, v.errors]), [["or", "@preset/b", 3, 2], ["other", "unknown", 1, 1], ["or", "@preset/c", 1, 0]]);
  // A retried call that fails again is two failures on the last answer's entry.
  const c = cost.addRound(a, 100, [{ source: "gemini", model: "unknown", ms: 25, isError: true, retried: { ms: 75 } }]);
  assert.deepEqual(cost.summarizeSpent(c, { now: 0 }).voices.map((v) => [v.model, v.calls, v.errors, v.ms]), [["A", 3, 2, 110]]);
});

test("RC22: a price above the limit is no price, and the largest run keeps its hundredths of a cent", () => {
  assert.equal(cost.priceOf({ m: { inputPerMTok: 1e308, outputPerMTok: 1 } }, "m"), null);
  assert.equal(cost.priceOf({ m: { inputPerMTok: 1, outputPerMTok: 10001 } }, "m"), null);
  // Like the loader: a bad cached price drops the entry, it is not read as "no cached price".
  assert.equal(cost.priceOf({ m: { inputPerMTok: 1, outputPerMTok: 1, cachedInputPerMTok: 1e7 } }, "m"), null);
  assert.deepEqual(cost.priceOf({ m: { inputPerMTok: cost.PRICE_MAX, outputPerMTok: 0 } }, "m"), { inputPerMTok: 1e4, outputPerMTok: 0 });
  const pricing = { m: { inputPerMTok: 1e4, outputPerMTok: 1e4, cachedInputPerMTok: 100 } };
  const full = { promptTokens: 1e9, completionTokens: 1e9 };
  // The dearest call the code takes, with one cached token: 9999999.99 + 0.0001 + 10000000.
  assert.equal(cost.costOf(cost.tokensOf({ ...full, cachedTokens: 1 }), pricing.m), 19999999.9901);
  // 25,000 of them in one run: the total still shows its last place.
  let s = cost.addRound(undefined, 1, [{ source: "x", model: "m", ms: 1, usage: { ...full, cachedTokens: 1 } }]);
  for (let i = 1; i < 25000; i++) s = cost.addRound(s, 1, [{ source: "x", model: "m", ms: 1, usage: full }]);
  const out = cost.summarizeSpent(s, { now: 0, pricing });
  assert.deepEqual(out.voices[0].tokens, { input: 2.5e13, cachedInput: null, output: 2.5e13, total: 5e13 });
  assert.equal(JSON.stringify(out.costUsd), "499999999999.9901");
  assert.equal(JSON.stringify(out.voices[0].costUsd), "499999999999.9901");
});

test("RC23: a voice with the same config as at its last call goes by the model that call reported", () => {
  const usage = { promptTokens: 1000, completionTokens: 100 };
  const pricing = { "agy-settings-default": { inputPerMTok: 2, outputPerMTok: 10 }, alias: { inputPerMTok: 20, outputPerMTok: 100 } };
  const samples = cost.newSamples();
  // The config names "alias"; the voice answers under another id.
  cost.addSamples(samples, [{ provider: "gemini", model: "agy-settings-default", ms: 30, usage }], new Map([["gemini", "cfg-1"]]));
  const est = (/** @type {{model:(string|null), config?:string}} */ v) => cost.estimateRun({ voices: [{ source: "gemini", ...v }], samples, pricing, maxRounds: 2 });
  const same = est({ model: "alias", config: "cfg-1" });
  assert.deepEqual(same.voices, [{ source: "gemini", model: "agy-settings-default", calls: 1, ms: { low: 30, high: 30 }, tokens: { low: 1100, high: 1100 }, costUsd: { low: 0.003, high: 0.003 } }]);
  assert.deepEqual(same.roundMs, { low: 30, high: 30 });
  // The config has changed since: the old model's figures are not this voice's any more.
  assert.deepEqual(est({ model: "alias", config: "cfg-2" }).voices, [{ source: "gemini", model: "alias", calls: 0, ms: null, tokens: null, costUsd: null, unpriced: "no-calls" }]);
  assert.deepEqual(est({ model: "", config: "cfg-2" }).voices[0].model, null);
  assert.deepEqual(est({ model: null, config: "cfg-2" }).voices, [{ source: "gemini", model: null, calls: 0, ms: null, tokens: null, costUsd: null, unpriced: "no-calls" }]);
  // A call read from the debug log has no config on record: the configured model decides, and a voice that names none goes by that call.
  cost.addSample(samples, "gemini", "agy-settings-default", { ms: 50, usage });
  assert.equal(samples.lastConfig.has("gemini"), false);
  assert.equal(est({ model: "alias", config: "cfg-1" }).voices[0].calls, 0);
  assert.deepEqual(est({ model: null, config: "cfg-1" }).voices[0].ms, { low: 30, high: 50 });
  // A failed or cached result is no call to go by.
  cost.addSamples(samples, [{ provider: "gemini", model: "x", ms: 1, isError: true }, { provider: "gemini", model: "y", ms: 1, cached: true }], new Map([["gemini", "cfg-9"]]));
  assert.equal(samples.lastConfig.has("gemini"), false);
});

test("formatProgress keeps a full 50-round bar and aligns the time below the sentence", () => {
  const progress = cost.progressOf({
    ...start, round: 33, maxRounds: 50, spent: { rounds: 32, reviewerMs: 210000, hostMs: 151000 },
    budgetMs: 1800000, roundMs: { low: 20000, high: 30000 },
    ledger: [{ action: "accept" }, { action: "dismiss" }, { action: "defer" }, { action: null }],
  });
  const line = cost.formatProgress(progress);
  assert.match(line, /^Round 33 of 50 ■{33}□{17}  Sending the plan .*At most 9 minutes more if it goes all 50 rounds; hard stop at 30 minutes\.$/);
  const [sentence, time] = cost.formatProgressLines(progress);
  assert.equal(time.indexOf("Time:"), sentence.indexOf("Sending"));
});

test("estimate lines name the models and cap both ends of a slow round", () => {
  const samples = cost.newSamples();
  const voices = [{ source: "codex:sol", model: "fast" }];
  const estimate = () => ({ ...cost.estimateRun({ voices, samples, maxRounds: 1 }), budgetMs: 60000 });
  assert.deepEqual(cost.formatEstimateLines(estimate()), [
    "Consensus review: GPT (fast) checks the plan; Claude fixes what it finds.",
    "No timing data for GPT yet. Up to 1 round; hard stop at 1 minute.",
  ]);
  for (const ms of [90000, 180000]) cost.addSample(samples, "codex:sol", "fast", { ms });
  assert.deepEqual(cost.formatEstimateLines(estimate(), "Claude Fable 5.2"), [
    "Consensus review: GPT (fast) checks the plan; Claude Fable 5.2 fixes what it finds.",
    "Expect 1 round of 1m, at most 1 minute (the time limit). Cost: not priced (no price set for fast).",
  ]);
});

test("sending names the pinned voices, even before any answers", () => {
  for (const [names, label] of /** @type {[string[], string][]} */ ([
    [["codex"], "GPT"], [["codex:sol"], "GPT"], [["gemini"], "Gemini"], [["openrouter:fast"], "fast"],
    [["bedrock:primary"], "bedrock:primary"], [["local"], "local"], [["codex", "gemini"], "GPT and Gemini"],
    [["codex", "gemini", "grok"], "3 reviewers (GPT, Gemini, Grok)"],
  ])) {
    const p = cost.progressOf({ ...start, pinnedProviders: names.map(name => ({ name })), roundMs: { low: 32000, high: 180000 } });
    assert.equal(p.reviewer, label);
    const printed = names.length > 2 ? "3 models (GPT, Gemini, Grok)" : label;
    assert.equal(cost.formatProgressLines(p)[0], `Round 1 of 5 ■□□□□  Sending the plan to ${printed} for review (usually 32s–3m)…`);
  }
  const next = cost.progressOf({ ...start, voices: ["codex", "gemini"], errorStreak: { codex: 2 } });
  assert.equal(next.reviewer, "Gemini");
});

/** @param {import("../core/consensus-loop.js").ReviewResult["verdict"]} verdict */
function review(verdict, n = 0, condition = false, source = "codex") {
  return { source, verdict, isError: verdict === null,
    criticalIssues: Array.from({ length: n }, () => ({ category: /** @type {const} */ ("scope"), description: "example", condition })) };
}

test("dispatch describes this round's effective opinions and who decides next", () => {
  /** @param {ReturnType<typeof review>[]} results */
  function report(results, closing = false) {
    const p = cost.progressOf({ ...start, status: "await_adjudication", closing, results });
    return cost.formatProgressLines(p)[0];
  }
  const first = "Round 1 of 5 ■□□□□  ";
  const last = "Round 1 of 5 (last round) ■□□□□  ";
  assert.equal(report([review("APPROVE")]), first + "GPT approved.");
  assert.equal(report([review("REQUEST_CHANGES", 1)]), first + "GPT asked for changes: 1 problem that must be fixed before it says yes. Claude is deciding on it.");
  assert.equal(report([review("REQUEST_CHANGES", 3)]), first + "GPT asked for changes: 3 problems that must be fixed before it says yes. Claude is deciding on them.");
  assert.equal(report([review("APPROVE", 1)]), report([review("REQUEST_CHANGES", 1)]));
  assert.equal(report([review("REQUEST_CHANGES")]), first + "GPT asked for changes. Claude is considering the feedback.");
  assert.equal(report([review("REJECT", 2)]), first + "GPT rejected the plan: 2 problems. Claude is deciding on them.");
  assert.equal(report([review("APPROVE", 1, true)], true), last + "GPT approves if 1 condition is met. Claude is deciding on it.");
  assert.equal(report([review("APPROVE", 2, true)], true), last + "GPT approves if 2 conditions are met. Claude is deciding on them.");
  assert.equal(report([review(null)]), first + "GPT did not answer this round.");
  assert.equal(report([review("APPROVE"), review("REQUEST_CHANGES", 1, false, "gemini")]),
    first + "GPT approved. Gemini asked for changes: 1 problem. Claude is deciding on it.");
});

test("revision reports only this round's choices, agreement uses the responding voices", () => {
  const ledger = /** @type {const} */ ([{ round: 1, action: "accept" }, { round: 2, action: "dismiss" },
    { round: 2, action: "defer" }, { round: 2, action: "accept" }]);
  const state = { ...start, status: "await_revision", round: 2, host: "Claude Opus 5.5", ledger: [...ledger] };
  const prefix = "Round 2 of 5 ■■□□□  Claude Opus 5.5 ";
  assert.equal(cost.formatProgress(cost.progressOf(state)), prefix + "agreed with 1, rejected 1, postponed 1 and is fixing the plan. Next: GPT checks the fix.");
  assert.equal(cost.formatProgress(cost.progressOf({ ...state, ledger: ledger.slice(0, 2) })),
    prefix + "rejected 1 and is revising the plan. Next: GPT checks the fix.");
  const results = [review("APPROVE"), review(null, 0, false, "gemini")];
  assert.equal(cost.formatProgress(cost.progressOf({ ...start, status: "converged", results })),
    "Round 1 of 5 ■□□□□  Done: GPT and Claude agree after 1 round.");
  assert.equal(cost.formatProgress(cost.progressOf({ ...start, status: "converged", closing: true, ledger: [{ action: "condition" }] })),
    "Round 1 of 5 (last round) ■□□□□  Done: GPT and Claude agree after 1 round with 1 condition.");
});

test("unresolved runs distinguish open problems from early stops", () => {
  const state = { ...start, round: 2, status: "unresolved", budgetMs: 1800000 };
  assert.equal(cost.formatProgress(cost.progressOf({ ...state, closing: true, openProblems: 1, stopReason: "closing-round" })),
    "Round 2 of 5 (last round) ■■□□□  Done without agreement after 2 rounds: 1 problem still open.");
  for (const [stopReason, reason] of Object.entries({
    "budget-exhausted": "the 30-minute review time limit was reached.",
    "all-providers-circuit-broken": "GPT failed two rounds in a row.",
    "no-providers": "no reviewer could answer.",
    "quorum-lost": "too few models could answer.",
  })) {
    assert.equal(cost.formatProgress(cost.progressOf({ ...state, stopReason })), "Round 2 of 5 ■■□□□  Stopped: " + reason);
  }
});

test("malformed inputs return a single safe line", () => {
  const p = cost.progressOf(start);
  for (const bad of [null, {}, { ...p, host: "a\nb" }, { ...p, step: "other" }, { ...p, reviewer: "\u009b" },
    { ...p, opinions: [{ name: "GPT", count: -1, verdict: "REJECT" }] }]) {
    assert.deepEqual(cost.formatProgressLines(/** @type {any} */ (bad)), ["Consensus review: progress not available."]);
  }
  assert.deepEqual(cost.formatEstimateLines(/** @type {any} */ (null)), ["Consensus review: estimate not available."]);
});

test("RC24: the estimate line rounds the exact cost to cents once, not the cost already rounded to a hundredth of a cent", () => {
  for (const [promptTokens, line] of /** @type {[number, string][]} */ ([[1004960, "$1.00–$1.00"], [4950, "$0.00–$0.00"], [1005000, "$1.01–$1.01"]])) {
    const samples = cost.newSamples();
    cost.addSample(samples, "codex", "gpt-x", { ms: 1000, usage: { promptTokens, completionTokens: 0 } });
    const estimate = cost.estimateRun({ voices: [{ source: "codex", model: "gpt-x" }], samples, pricing: { "gpt-x": { inputPerMTok: 1, outputPerMTok: 4 } }, maxRounds: 1 });
    assert.ok(cost.formatEstimate({ ...estimate, budgetMs: null }).endsWith(`Cost: about ${line}.`), `${promptTokens} tokens`);
  }
});
