// core/run-cost.js
"use strict";
/**
 * core/run-cost.js - time, tokens and price of the reviewer calls of a consensus run:
 * an estimate for the next run from earlier calls, and the totals of a run. Pure: no I/O,
 * no clock. Zero deps.
 *
 * Only the reviewers are counted. The host model's own tokens never reach the server.
 */

/** Calls kept per voice and model: an estimate spans the fastest and the slowest of them. */
const SAMPLE_CAP = 20;

/**
 * A price in USD per million tokens, as the user wrote it under `pricing` in the config.
 * @typedef {{inputPerMTok:number, outputPerMTok:number, cachedInputPerMTok?:number}} Price
 */
/** @typedef {{low:number, high:number}} Range */
/** @typedef {{input:(number|null), cachedInput:(number|null), output:(number|null), total:(number|null)}} Tokens */
/** @typedef {{ms:number, usage?:(import("./types.js").Usage|undefined)}} Sample */
/** @typedef {{byKey:Map<string, Sample[]>, lastModel:Map<string, string>}} Samples */
/**
 * Why a voice has no price figure: `no-price` (its model has no `pricing` entry), `no-split`
 * (it reports a token total at most, not input and output), `no-calls` (nothing to go by yet).
 * @typedef {("no-price"|"no-split"|"no-calls")} Unpriced
 */
/**
 * @typedef {Object} VoiceSpent
 * @property {string} model  "" until a call names it
 * @property {number} calls
 * @property {number} errors
 * @property {number} ms  sum of the calls' own time
 * @property {number} counted  successful calls that reported any token count
 * @property {number} split  successful calls that reported input and output
 * @property {number} input
 * @property {number} cachedInput
 * @property {number} output
 * @property {number} total
 */
/** @typedef {{rounds:number, reviewerMs:number, voices:Record<string, VoiceSpent>}} Spent */

/** @param {unknown} v @returns {(number|null)} */
const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
/** @param {number} usd @returns {number} */
const roundUsd = (usd) => Math.round(usd * 1e4) / 1e4;
const key = (/** @type {string} */ source, /** @type {string} */ model) => `${source}\u0000${model}`;

/**
 * The entry of `pricing` for a model id, or null when there is none or it is malformed.
 * @param {unknown} pricing  the config's `pricing` map
 * @param {(string|null|undefined)} model
 * @returns {(Price|null)}
 */
function priceOf(pricing, model) {
  if (!pricing || typeof pricing !== "object" || typeof model !== "string" || !model) return null;
  if (!Object.prototype.hasOwnProperty.call(pricing, model)) return null;
  const p = /** @type {Record<string, any>} */ (pricing)[model];
  if (!p || typeof p !== "object") return null;
  const input = count(p.inputPerMTok), output = count(p.outputPerMTok);
  if (input === null || output === null) return null;
  const cached = count(p.cachedInputPerMTok);
  return { inputPerMTok: input, outputPerMTok: output, ...(cached === null ? {} : { cachedInputPerMTok: cached }) };
}

/**
 * Token counts of one call as they are billed. Output is everything that is not input:
 * a provider that leaves thinking out of `completionTokens` still has it in the total.
 * @param {(import("./types.js").Usage|null|undefined)} usage
 * @returns {Tokens}
 */
function tokensOf(usage) {
  const u = usage && typeof usage === "object" ? usage : {};
  const input = count(u.promptTokens), completion = count(u.completionTokens), sum = count(u.totalTokens), cached = count(u.cachedTokens);
  const output = input !== null && sum !== null ? Math.max(completion ?? 0, sum - input) : completion;
  return {
    input,
    cachedInput: input !== null && cached !== null ? Math.min(cached, input) : null,
    output,
    total: input !== null && output !== null ? input + output : sum,
  };
}

/**
 * USD for token counts at a price, or null when input and output are not both known.
 * Cached input is billed at `cachedInputPerMTok` when the price has one, else as input.
 * @param {Tokens} t
 * @param {(Price|null)} price
 * @returns {(number|null)}
 */
function costOf(t, price) {
  if (!price || t.input === null || t.output === null) return null;
  const cached = t.cachedInput ?? 0;
  const cachedRate = price.cachedInputPerMTok ?? price.inputPerMTok;
  return roundUsd(((t.input - cached) * price.inputPerMTok + cached * cachedRate + t.output * price.outputPerMTok) / 1e6);
}

/** @returns {Samples} */
function newSamples() {
  return { byKey: new Map(), lastModel: new Map() };
}

/**
 * Remember one successful reviewer call. Keeps the last SAMPLE_CAP per voice and model.
 * @param {Samples} samples
 * @param {string} source  the voice name
 * @param {(string|null|undefined)} model
 * @param {Sample} sample
 */
function addSample(samples, source, model, sample) {
  if (typeof source !== "string" || !source || count(sample && sample.ms) === null) return;
  const m = typeof model === "string" ? model : "";
  const k = key(source, m);
  const list = samples.byKey.get(k) || [];
  list.push({ ms: sample.ms, usage: sample.usage });
  if (list.length > SAMPLE_CAP) list.splice(0, list.length - SAMPLE_CAP);
  samples.byKey.set(k, list);
  samples.lastModel.set(source, m);
}

/**
 * Remember the calls of one fan-out that answered. An errored call says nothing about how
 * long an answer takes, and a reply from the result cache was not a call.
 * @param {Samples} samples
 * @param {{provider:string, model?:(string|null), ms?:number, isError?:boolean, cached?:boolean, usage?:(import("./types.js").Usage|undefined)}[]} results
 */
function addSamples(samples, results) {
  for (const r of Array.isArray(results) ? results : []) {
    if (r && !r.isError && !r.cached) addSample(samples, r.provider, r.model, { ms: /** @type {number} */ (r.ms), usage: r.usage });
  }
}

/** @param {number[]} xs @returns {(Range|null)} */
const span = (xs) => (xs.length ? { low: Math.min(...xs), high: Math.max(...xs) } : null);

/**
 * What a run of these voices is likely to take and cost, from their earlier calls: one
 * round spans the fastest and the slowest call on record, a run spans one round and
 * `maxRounds` rounds. Reviewer time only: the host's own turns are not predictable.
 * @param {{voices:{source:string, model:(string|null)}[], samples:Samples, pricing?:unknown, maxRounds:number}} o
 * @returns {{rounds:number, roundMs:(Range|null), runMs:(Range|null), costUsd:(Range|null), voices:{source:string, model:(string|null), calls:number, ms:(Range|null), tokens:(Range|null), costUsd:(Range|null), unpriced?:Unpriced}[]}}
 */
function estimateRun(o) {
  const rounds = Math.max(1, Math.floor(o.maxRounds) || 1);
  const voices = o.voices.map((v) => {
    // A voice whose model the config does not name is matched to the model of its last call.
    const model = v.model ?? o.samples.lastModel.get(v.source) ?? null;
    const list = o.samples.byKey.get(key(v.source, model ?? "")) || [];
    const price = priceOf(o.pricing, model);
    const tokens = list.map((s) => tokensOf(s.usage));
    const costs = /** @type {number[]} */ (tokens.map((t) => costOf(t, price)).filter((c) => c !== null));
    /** @type {(Unpriced|undefined)} */
    const unpriced = costs.length ? undefined : !list.length ? "no-calls" : !price ? "no-price" : "no-split";
    return {
      source: v.source, model, calls: list.length,
      ms: span(list.map((s) => s.ms)),
      tokens: span(/** @type {number[]} */ (tokens.map((t) => t.total).filter((n) => n !== null))),
      costUsd: span(costs),
      ...(unpriced ? { unpriced } : {}),
    };
  });
  // The voices of a round run in parallel: the round takes as long as its slowest voice.
  const timed = voices.every((v) => v.ms) && voices.length > 0;
  const roundMs = timed ? { low: Math.max(...voices.map((v) => /** @type {Range} */ (v.ms).low)), high: Math.max(...voices.map((v) => /** @type {Range} */ (v.ms).high)) } : null;
  const priced = voices.filter((v) => v.costUsd);
  const sum = (/** @type {("low"|"high")} */ side) => priced.reduce((a, v) => a + /** @type {Range} */ (v.costUsd)[side], 0);
  return {
    rounds,
    roundMs,
    runMs: roundMs ? { low: roundMs.low, high: roundMs.high * rounds } : null,
    costUsd: priced.length ? { low: roundUsd(sum("low")), high: roundUsd(sum("high") * rounds) } : null,
    voices,
  };
}

/** @returns {Spent} */
function newSpent() {
  return { rounds: 0, reviewerMs: 0, voices: {} };
}

/**
 * Add one dispatched round to the totals. Returns a new object; the input is not changed.
 * A reply served from the result cache cost nothing and adds no time or tokens.
 * @param {(Spent|null|undefined)} spent
 * @param {number} wallMs  how long the whole fan-out took
 * @param {{source:string, model?:(string|null), ms?:number, isError?:boolean, cached?:boolean, usage?:(import("./types.js").Usage|undefined)}[]} results
 * @returns {Spent}
 */
function addRound(spent, wallMs, results) {
  const base = spent && typeof spent === "object" ? spent : newSpent();
  /** @type {Record<string, VoiceSpent>} */
  const voices = {};
  for (const [name, v] of Object.entries(base.voices || {})) voices[name] = { ...v };
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || typeof r.source !== "string" || r.cached) continue;
    const v = voices[r.source] || (voices[r.source] = { model: "", calls: 0, errors: 0, ms: 0, counted: 0, split: 0, input: 0, cachedInput: 0, output: 0, total: 0 });
    if (typeof r.model === "string" && r.model) v.model = r.model;
    v.calls += 1;
    v.ms += count(r.ms) ?? 0;
    if (r.isError) { v.errors += 1; continue; }
    const t = tokensOf(r.usage);
    if (t.total !== null) { v.counted += 1; v.total += t.total; }
    if (t.input !== null && t.output !== null) { v.split += 1; v.input += t.input; v.cachedInput += t.cachedInput ?? 0; v.output += t.output; }
  }
  return { rounds: (base.rounds || 0) + 1, reviewerMs: (base.reviewerMs || 0) + (count(wallMs) ?? 0), voices };
}

/**
 * The totals of a run so far, for a reply. A voice's tokens are null when it reported
 * none; its cost is null unless every successful call reported input and output and its
 * model has a price. An errored call reports no tokens, so its cost is not in the figures.
 * @param {(Spent|null|undefined)} spent
 * @param {{startedAt?:number, now:number, pricing?:unknown}} o
 * @returns {{wallMs:(number|null), reviewerMs:number, hostMs:(number|null), rounds:number, costUsd:(number|null), voices:{source:string, model:(string|null), calls:number, errors:number, ms:number, tokens:(Tokens|null), costUsd:(number|null), unpriced?:Unpriced}[]}}
 */
function summarizeSpent(spent, o) {
  const s = spent && typeof spent === "object" ? spent : newSpent();
  const wallMs = typeof o.startedAt === "number" ? Math.max(0, o.now - o.startedAt) : null;
  const voices = Object.entries(s.voices || {}).map(([source, v]) => {
    const ok = v.calls - v.errors;
    const whole = ok > 0 && v.split === ok;
    /** @type {(Tokens|null)} */
    const tokens = v.counted ? { input: whole ? v.input : null, cachedInput: whole ? v.cachedInput : null, output: whole ? v.output : null, total: v.total } : null;
    const price = priceOf(o.pricing, v.model);
    const costUsd = whole ? costOf(/** @type {Tokens} */ (tokens), price) : null;
    /** @type {(Unpriced|undefined)} */
    const unpriced = costUsd !== null ? undefined : ok === 0 ? "no-calls" : !price ? "no-price" : "no-split";
    return { source, model: v.model || null, calls: v.calls, errors: v.errors, ms: v.ms, tokens, costUsd, ...(unpriced ? { unpriced } : {}) };
  });
  const priced = voices.filter((v) => v.costUsd !== null);
  return {
    wallMs,
    reviewerMs: s.reviewerMs || 0,
    hostMs: wallMs === null ? null : Math.max(0, wallMs - (s.reviewerMs || 0)),
    rounds: s.rounds || 0,
    costUsd: priced.length ? roundUsd(priced.reduce((a, v) => a + /** @type {number} */ (v.costUsd), 0)) : null,
    voices,
  };
}

module.exports = { SAMPLE_CAP, priceOf, tokensOf, costOf, newSamples, addSample, addSamples, estimateRun, newSpent, addRound, summarizeSpent };
