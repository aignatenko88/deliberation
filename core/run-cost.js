// core/run-cost.js
"use strict";
/**
 * core/run-cost.js - time, tokens and price of the reviewer calls of a consensus run:
 * an estimate for the next run from earlier calls, and the totals of a run. Pure: no I/O,
 * no clock. Zero deps.
 *
 * Only the reviewers are counted. The host model's own tokens never reach the server.
 */
const { effectiveVerdict, trippedProviders, VERDICTS } = require("./consensus-loop.js");
const { formatDuration } = require("./display.js");

/** Calls kept per voice and model: an estimate spans the fastest and the slowest of them. */
const SAMPLE_CAP = 20;

/**
 * A price in USD per million tokens, as the user wrote it under `pricing` in the config.
 * @typedef {{inputPerMTok:number, outputPerMTok:number, cachedInputPerMTok?:number}} Price
 */
/** @typedef {{low:number, high:number}} Range */
/** @typedef {{input:(number|null), cachedInput:(number|null), output:(number|null), total:(number|null)}} Tokens */
/** @typedef {{ms:number, usage?:(import("./types.js").Usage|undefined)}} Sample */
/**
 * `lastModel` is the model a voice's last call reported; `lastConfig` is what the config asked
 * of the voice at that call, absent when the call was read from the debug log.
 * @typedef {{byKey:Map<string, Sample[]>, lastModel:Map<string, string>, lastConfig:Map<string, string>}} Samples
 */
/**
 * Why a voice has no price figure: `no-price` (its model has no `pricing` entry), `no-split`
 * (its calls did not all report input and output),
 * `no-calls` (nothing to go by yet).
 * @typedef {("no-price"|"no-split"|"no-calls")} Unpriced
 */
/**
 * One voice's calls under one model. A voice whose calls report two models has two of these.
 * @typedef {Object} VoiceSpent
 * @property {string} source  the voice name
 * @property {string} model  as the calls report it; "" when they name none
 * @property {number} calls
 * @property {number} errors
 * @property {number} ms  sum of the calls' own time, failed first attempts included
 * @property {{input:number, cachedInput:number, output:number, total:number}} seen  answered calls that reported each count
 * @property {number} input
 * @property {number} cachedInput
 * @property {number} output
 * @property {number} total
 * @property {number[]} [reportedCosts]
 */
/**
 * `voices` is keyed by voice and model; `last` names, per voice, the entry of its last answer.
 * @typedef {{rounds:number, reviewerMs:number, voices:Record<string, VoiceSpent>, last:Record<string, string>}} Spent
 */
/**
 * An exact decimal: the integer `d` at `p` decimal places. Costs are computed in these, from
 * the shortest decimal that names each price, so no product or sum picks up binary float noise.
 * @typedef {{d:bigint, p:number}} Dec
 */

/** @param {unknown} v @returns {(number|null)} */
const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
/**
 * The highest price `pricing` takes, in USD per million tokens, and the highest token count
 * taken from one call. A call then costs 2e7 USD at most, and 25,000 of them stay below 2^39,
 * where a number still tells two hundredths of a cent apart.
 */
const PRICE_MAX = 1e4;
const TOKENS_MAX = 1e9;
/** @param {unknown} v @returns {(number|null)} */
const tokenCount = (v) => (Number.isInteger(v) && /** @type {number} */ (v) >= 0 && /** @type {number} */ (v) <= TOKENS_MAX ? /** @type {number} */ (v) : null);
/** @param {unknown} v @returns {(number|null)} */
const priceCount = (v) => { const n = count(v); return n !== null && n <= PRICE_MAX ? n : null; };
const TEN = BigInt(10);
/** @param {number} n  a finite number of 0 or more @returns {Dec} */
function dec(n) {
  const [mantissa, exp = "0"] = String(n).split("e");
  const [int, frac = ""] = mantissa.split(".");
  const p = frac.length - Number(exp);
  return p >= 0 ? { d: BigInt(int + frac), p } : { d: BigInt(int + frac) * TEN ** BigInt(-p), p: 0 };
}
/** @param {Dec} a @param {Dec} b @returns {Dec} */
const mul = (a, b) => ({ d: a.d * b.d, p: a.p + b.p });
/** @param {Dec} a @param {Dec} b @param {bigint} [sign] @returns {Dec} */
function add(a, b, sign = BigInt(1)) {
  const p = Math.max(a.p, b.p);
  return { d: a.d * TEN ** BigInt(p - a.p) + sign * b.d * TEN ** BigInt(p - b.p), p };
}
/** @param {Dec} a @param {Dec} b @returns {number} */
const cmp = (a, b) => { const d = add(a, b, BigInt(-1)).d; return d < 0 ? -1 : d > 0 ? 1 : 0; };
/**
 * An exact cost of 0 or more as USD, rounded half up to a hundredth of a cent. A cost has
 * 6 places or more: it is tokens times a price per million.
 * @param {Dec} a
 * @returns {number}
 */
function roundUsd(a) {
  const unit = TEN ** BigInt(a.p - 4);
  return Number(`${(a.d + unit / BigInt(2)) / unit}e-4`);
}
/** @param {Dec} a @returns {number} the exact cost in whole cents, rounded half up once */
function roundCents(a) {
  const unit = TEN ** BigInt(a.p - 2);
  return Number((a.d + unit / BigInt(2)) / unit);
}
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
  const input = priceCount(p.inputPerMTok), output = priceCount(p.outputPerMTok);
  if (input === null || output === null) return null;
  const cached = priceCount(p.cachedInputPerMTok);
  if (cached === null && p.cachedInputPerMTok !== undefined) return null;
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
  const input = tokenCount(u.promptTokens), completion = tokenCount(u.completionTokens), cached = tokenCount(u.cachedTokens);
  // A total below one of its parts contradicts itself: it is taken as not reported.
  const reported = tokenCount(u.totalTokens);
  const sum = reported !== null && reported < Math.max(input ?? 0, completion ?? 0) ? null : reported;
  const rest = input !== null && sum !== null ? sum - input : null;
  const output = rest !== null ? Math.max(completion ?? 0, rest) : completion;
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
  const usd = exactCost(t, price);
  return usd === null ? null : roundUsd(usd);
}

/**
 * costOf before rounding, as an exact amount in USD: sums are taken over these, and each
 * returned figure is rounded once.
 * @param {Tokens} t
 * @param {(Price|null)} price
 * @returns {(Dec|null)}
 */
function exactCost(t, price) {
  if (!price || t.input === null || t.output === null) return null;
  const input = dec(t.input), cached = dec(Math.min(t.cachedInput ?? 0, t.input));
  const cachedRate = price.cachedInputPerMTok ?? price.inputPerMTok;
  const perMTok = add(add(mul(add(input, cached, BigInt(-1)), dec(price.inputPerMTok)), mul(cached, dec(cachedRate))), mul(dec(t.output), dec(price.outputPerMTok)));
  return { d: perMTok.d, p: perMTok.p + 6 };
}

/** @returns {Samples} */
function newSamples() {
  return { byKey: new Map(), lastModel: new Map(), lastConfig: new Map() };
}

/**
 * Remember one successful reviewer call. Keeps the last SAMPLE_CAP per voice and model.
 * @param {Samples} samples
 * @param {string} source  the voice name
 * @param {(string|null|undefined)} model
 * @param {Sample} sample
 * @param {string} [config]  what the config asked of the voice at this call, as one string
 */
function addSample(samples, source, model, sample, config) {
  if (typeof source !== "string" || !source || count(sample && sample.ms) === null) return;
  const m = typeof model === "string" ? model : "";
  const k = key(source, m);
  const list = samples.byKey.get(k) || [];
  list.push({ ms: sample.ms, usage: sample.usage });
  if (list.length > SAMPLE_CAP) list.splice(0, list.length - SAMPLE_CAP);
  samples.byKey.set(k, list);
  samples.lastModel.set(source, m);
  if (typeof config === "string") samples.lastConfig.set(source, config);
  else samples.lastConfig.delete(source);
}

/**
 * Remember the calls of one fan-out that answered. An errored call says nothing about how
 * long an answer takes, and a reply from the result cache was not a call.
 * @param {Samples} samples
 * @param {{provider:string, model?:(string|null), ms?:number, isError?:boolean, cached?:boolean, usage?:(import("./types.js").Usage|undefined)}[]} results
 * @param {Map<string, string>} [configs]  per voice, what the config asked of it at this fan-out
 */
function addSamples(samples, results, configs) {
  for (const r of Array.isArray(results) ? results : []) {
    if (r && !r.isError && !r.cached) addSample(samples, r.provider, r.model, { ms: /** @type {number} */ (r.ms), usage: r.usage }, configs && configs.get(r.provider));
  }
}

/** @param {number[]} xs @returns {(Range|null)} */
const span = (xs) => (xs.length ? { low: Math.min(...xs), high: Math.max(...xs) } : null);
/** @param {Dec[]} xs @returns {({low:Dec, high:Dec}|null)} */
const decSpan = (xs) => (xs.length ? { low: xs.reduce((a, b) => (cmp(b, a) < 0 ? b : a)), high: xs.reduce((a, b) => (cmp(b, a) > 0 ? b : a)) } : null);
/** @type {Dec} */
const NOTHING = { d: BigInt(0), p: 6 };

/** @typedef {{source:string, model:(string|null), config?:string}} EstimateVoice */
/**
 * What a run of these voices is likely to take and cost, from their earlier calls: one
 * round takes as long as its slowest voice, from that voice's fastest to its slowest call on record, a run spans one round and
 * `maxRounds` rounds. Reviewer time only: the host's own turns are not predictable.
 * @param {{voices:EstimateVoice[], fresh?:EstimateVoice, samples:Samples, pricing?:unknown, maxRounds:number, framePass?:boolean}} o
 * @returns {{rounds:number, framePass?:boolean, freshVoice?:string, roundMs:(Range|null), runMs:(Range|null), costUsd:(Range|null), costCents?:(Range|null), voices:{source:string, model:(string|null), calls:number, ms:(Range|null), tokens:(Range|null), costUsd:(Range|null), unpriced?:Unpriced}[]}}
 */
function estimateRun(o) {
  const rounds = Math.max(1, Math.floor(o.maxRounds) || 1) + (o.fresh ? 2 : 0);
  const extra = o.framePass ? 1 : 0;
  const panel = [...o.voices];
  if (o.fresh && !panel.some(v => v.source === o.fresh?.source)) panel.push(o.fresh);
  const voices = panel.map((v) => {
    const last = o.samples.lastModel.get(v.source) ?? null, lastConfig = o.samples.lastConfig.get(v.source);
    // Same config as at its last call: go by the model that call reported, whatever the config names.
    // Otherwise by the model its calls should report ("" for none). null leaves the model to the
    // voice: only a call whose config is unknown can then stand in.
    const model = lastConfig !== undefined && lastConfig === v.config ? last : v.model !== null ? v.model : lastConfig === undefined ? last : null;
    const list = (model !== null && o.samples.byKey.get(key(v.source, model))) || [];
    const price = priceOf(o.pricing, model);
    const tokens = list.map((s) => tokensOf(s.usage));
    const costs = /** @type {Dec[]} */ (tokens.map((t) => exactCost(t, price)).filter((c) => c !== null));
    /** @type {(Unpriced|undefined)} */
    const unpriced = costs.length ? undefined : !list.length ? "no-calls" : !price ? "no-price" : "no-split";
    return {
      source: v.source, model: model || null, calls: list.length,
      ms: span(list.map((s) => s.ms)),
      tokens: span(/** @type {number[]} */ (tokens.map((t) => t.total).filter((n) => n !== null))),
      exact: decSpan(costs),
      ...(unpriced ? { unpriced } : {}),
    };
  });
  // The voices of a round run in parallel: the round takes as long as its slowest voice.
  const main = voices.slice(0, o.voices.length);
  const fresh = voices.find(v => v.source === o.fresh?.source);
  const timed = voices.every(v => v.ms) && main.length > 0;
  const roundMs = timed ? { low: Math.max(...main.map(v => /** @type {Range} */ (v.ms).low)), high: Math.max(...main.map(v => /** @type {Range} */ (v.ms).high)) } : null;
  const joinedMs = Math.max(roundMs?.high ?? 0, fresh?.ms?.high ?? 0);
  // Discovery can reopen after round one, so every remaining round can include the fresh voice.
  const runMs = roundMs && {
    low: roundMs.low * (1 + extra) + (fresh?.ms?.low ?? 0),
    high: roundMs.high * (1 + extra) + 2 * (fresh?.ms?.high ?? 0) + joinedMs * (rounds - 1),
  };
  const priced = voices.some(v => v.exact);
  const total = (/** @type {"low"|"high"} */ side) => {
    const first = main.reduce((sum, v) => add(sum, v.exact?.[side] ?? NOTHING), NOTHING);
    const joined = voices.reduce((sum, v) => add(sum, v.exact?.[side] ?? NOTHING), NOTHING);
    const initial = add(mul(first, dec(1 + extra)), fresh?.exact?.[side] ?? NOTHING);
    return side === "low" ? initial : add(add(initial, fresh?.exact?.high ?? NOTHING), mul(joined, dec(rounds - 1)));
  };
  const low = total("low"), high = total("high");
  return {
    rounds, ...(o.framePass ? { framePass: true } : {}), ...(fresh ? { freshVoice: fresh.source } : {}),
    roundMs, runMs,
    costUsd: priced ? { low: roundUsd(low), high: roundUsd(high) } : null,
    costCents: priced ? { low: roundCents(low), high: roundCents(high) } : null,
    voices: voices.map(({ exact, unpriced, ...v }) => ({ ...v, costUsd: exact && { low: roundUsd(exact.low), high: roundUsd(exact.high) }, ...(unpriced ? { unpriced } : {}) })),
  };
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", useGrouping: false });
/** @param {Range|null} r */
const validRange = (r) => r === null || (count(r.low) !== null && count(r.high) !== null && r.low <= r.high);
/** @param {string} s */
const validLabel = (s) => typeof s === "string" && s.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(s);

/** @param {number} ms */
const duration = (ms) => (ms < 1000 ? (ms > 0 ? "1s" : "0s") : formatDuration(ms).replace(/ 00s$/, "").replace(/h 00m$/, "h"));

/** @param {unknown} value */
function hostLabel(value) {
  if (typeof value !== "string" || !validLabel(value)) return "Claude";
  const name = value.trim();
  return [...name].length <= 40 ? name : "Claude";
}

/** @param {string} source */
function voiceLabel(source) {
  if (source === "codex" || source.startsWith("codex:")) return "GPT";
  if (source === "claude") return "Claude reviewer";
  if (source === "gemini") return "Gemini";
  if (source === "grok") return "Grok";
  return source.replace(/^openrouter:/, "");
}

/** A label for each voice. Two voices with the same name keep the part of the id that tells them apart. @param {string[]} sources @returns {Map<string, string>} */
function voiceLabels(sources) {
  const all = [...new Set(sources)], labels = all.map(voiceLabel);
  return new Map(all.map((source, i) => {
    const id = source.split(":").slice(1).join(":");
    return [source, id && labels.filter((l) => l === labels[i]).length > 1 && !labels[i].includes(id) ? `${labels[i]} ${id}` : labels[i]];
  }));
}

/** @param {string[]} names @param {string} [group] */
function panelLabel(names, group = "models") {
  if (!names.length) return "the reviewer";
  return names.length > 2 ? `${names.length} ${group} (${names.join(", ")})` : names.join(" and ");
}

/** @param {number} n @param {string} word */
const quantity = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** @param {number} ms */
const timeSpan = ms => duration(ms).replace(/^(\d+)m$/, (_, n) => quantity(Number(n), "minute"));
/** @param {Range} range @param {number|null} budget */
function roundTime(range, budget) {
  const low = duration(Math.min(range.low, budget ?? Infinity));
  const high = duration(Math.min(range.high, budget ?? Infinity));
  return low === high ? low : low + "–" + high;
}

/** @typedef {ReturnType<typeof estimateRun> & {budgetMs:number|null}} Estimate */
/** @param {Estimate} estimate */
function priceText({ costUsd, costCents, voices }) {
  const names = (/** @type {boolean} */ priced) => panelLabel(voices.filter(v => !!v.costUsd === priced).map(v => voiceLabel(v.source)));
  if (costUsd) {
    // Formatting costUsd, already rounded to a hundredth of a cent, would round a second time.
    const cents = costCents && Number.isInteger(costCents.low) && Number.isInteger(costCents.high) ? costCents : null;
    const price = cents ? `about ${usd.format(cents.low / 100)}–${usd.format(cents.high / 100)}`
      : `about ${usd.format(costUsd.low)}–${usd.format(costUsd.high)}`;
    return voices.every(v => v.costUsd) ? price : `${price} for ${names(true)}; ${names(false)} not priced`;
  }
  const reasons = voices.map(v => v.unpriced === "no-split" ? `${voiceLabel(v.source)} reports no token split`
    : v.unpriced === "no-price" ? `no price set for ${v.model || voiceLabel(v.source)}` : "").filter(Boolean);
  return reasons.length ? `not priced (${reasons.join("; ")})` : "";
}

/** @param {Estimate} estimate @param {string} [host] */
function formatEstimateLines(estimate, host) {
  const unavailable = ["Consensus review: estimate not available."];
  try {
    const { rounds, roundMs, runMs, budgetMs, costUsd, voices } = estimate;
    if (!Number.isInteger(rounds) || rounds < 1 || !Array.isArray(voices) || !voices.length ||
        (budgetMs !== null && (!Number.isInteger(budgetMs) || budgetMs <= 0)) ||
        !validRange(roundMs) || !validRange(runMs) || !validRange(costUsd)) return unavailable;

    const missing = [];
    for (const { source, model, calls, ms, tokens, costUsd: price, unpriced } of voices) {
      if (!validLabel(source) || !validLabel(voiceLabel(source)) || (model !== null && !validLabel(model)) ||
          !Number.isInteger(calls) || calls < 0 || !validRange(ms) || !validRange(tokens) || !validRange(price)) return unavailable;
      if (calls === 0) {
        if (ms || tokens || price || unpriced !== "no-calls") return unavailable;
        missing.push(voiceLabel(source));
      } else if (!ms || (price ? unpriced !== undefined : unpriced !== "no-price" && unpriced !== "no-split")) return unavailable;
    }
    const timed = missing.length === 0;
    if (voices.some(v => v.costUsd) !== !!costUsd || timed !== !!roundMs || timed !== !!runMs) return unavailable;

    const panel = panelLabel(voices.map(v => voiceLabel(v.source) + (v.model ? ` (${v.model})` : "")));
    const check = voices.length === 1 ? "checks" : "check";
    const intro = `Consensus review: ${panel} ${check} the plan; ${hostLabel(host)} fixes what ${voices.length === 1 ? "it finds" : "they find"}.`;
    let timing;
    if (roundMs && runMs) {
      const capped = budgetMs !== null && budgetMs < runMs.high;
      const total = capped ? timeSpan(budgetMs) + " (the time limit)" : timeSpan(runMs.high);
      const span = rounds === 1 ? "1 round" : `1 to ${rounds} rounds`;
      timing = estimate.freshVoice ? `Expect ${span}, at most ${total} in total.`
        : `Expect ${span} of ${roundTime(roundMs, budgetMs)}${rounds === 1 ? "" : " each"}, at most ${total}.`;
      if (budgetMs !== null && !capped) timing += ` Hard stop at ${timeSpan(budgetMs)}.`;
    } else {
      const limit = budgetMs === null ? "" : `; hard stop at ${timeSpan(budgetMs)}`;
      timing = `No timing data for ${panelLabel(missing)} yet. Up to ${quantity(rounds, "round")}${limit}.`;
    }
    if (estimate.freshVoice) {
      timing = `Includes a fresh pass by ${voiceLabel(estimate.freshVoice)} and up to two extra rounds if review reopens. ` + timing;
    }
    if (estimate.framePass) timing = "Allow one extra call per initial reviewer for independent framing. " + timing;
    const price = priceText(estimate);
    return [intro, timing + (price ? ` Cost: ${price}.` : "")];
  } catch {
    return unavailable;
  }
}

/** @param {Estimate} estimate @param {string} [host] */
const formatEstimate = (estimate, host) => formatEstimateLines(estimate, host).join(" ");

/** @typedef {Pick<import("./consensus-loop.js").LedgerEntry, "action"> & {round?:number}} Ruling */
/** @param {Ruling[]} ledger */
function countRulings(ledger) {
  const counts = { raised: ledger.length, accepted: 0, dismissed: 0, deferred: 0, conditions: 0, pending: 0 };
  for (const { action } of ledger) {
    if (action === "accept") counts.accepted++;
    else if (action === "dismiss") counts.dismissed++;
    else if (action === "defer") counts.deferred++;
    else if (action === "condition") counts.conditions++;
    else counts.pending++;
  }
  return counts;
}

/**
 * @param {{round:number, maxRounds:number, closing?:boolean, status:string, mode?:string,
 *   spent:Pick<ReturnType<typeof summarizeSpent>, "rounds"|"reviewerMs"|"hostMs">,
 *   budgetMs:number|null, roundMs:Range|null, ledger:Ruling[], host?:string, stopReason?:string,
 *   pinnedProviders?:{name:string}[], voices?:string[], results?:import("./consensus-loop.js").ReviewResult[],
 *   freshVoice?:string, extraRounds?:boolean, hostVerdict?:unknown, errorStreak?:Record<string, number>, openProblems?:number}} state
 */
function progressOf(state) {
  const { round, maxRounds, closing = false, status, spent, budgetMs, roundMs, ledger, stopReason = null } = state;
  const { reviewerMs, hostMs } = spent;
  const blockers = countRulings(ledger);
  const rulings = countRulings(ledger.filter(e => e.round === undefined || e.round === round));
  const pinned = state.pinnedProviders?.map(p => p.name) ?? state.voices ?? [];
  const labels = voiceLabels([...pinned, ...(state.results || []).map(r => r.source)]);
  const labelOf = (/** @type {string} */ source) => labels.get(source) ?? voiceLabel(source);
  const opinions = (state.results || []).map(r => ({
    ...(r.disqualified ? { disqualified: true } : {}),
    ...(r.structured !== undefined && !r.isError ? { structured: r.structured } : {}),
    ...(r.invalidReply ? { invalidReply: true } : {}),
    ...(r.isError ? { isError: true } : {}),
    name: labelOf(r.source), verdict: r.isError ? null : effectiveVerdict(r), count: r.criticalIssues?.length ?? 0,
  }));
  const dropped = trippedProviders(state.errorStreak);
  const active = pinned.filter(name => !dropped.includes(name));
  const panel = opinions.length && !stopReason ? opinions.map(o => o.name) : (active.length ? active : pinned).map(labelOf);
  // A blind verdict starts a round, but its fan-out still lies ahead.
  const done = status === "converged" || status === "stopped" || status === "unresolved";
  const framing = state.mode === "signoff" && status === "await_peers" && round === 1;
  const remaining = done ? 0 : (closing ? round : maxRounds) - spent.rounds + Number(framing);
  let leftMs = null;
  if (roundMs && remaining > 0) {
    const budgetLeft = budgetMs === null ? Infinity : Math.max(0, budgetMs - reviewerMs);
    const high = Math.min(roundMs.high * remaining, budgetLeft);
    leftMs = { low: Math.min(roundMs.low * (framing ? 2 : 1), high), high };
  }
  return { round, maxRounds, closing, reviewerMs, hostMs, budgetMs, blockers, leftMs,
    ...(state.mode === "signoff" ? { activeConditions: blockers.conditions } : {}),
    ...(status === "await_adjudication" && state.extraRounds && state.hostVerdict ? { reopened: true } : {}),
    ...(status === "await_fresh" ? { freshVoice: state.freshVoice } : {}), ...(state.extraRounds ? { extraRounds: true } : {}),
    step: status, reviewer: panelLabel(panel, "reviewers"), panel, host: hostLabel(state.host),
    roundMs, opinions, rulings, openProblems: state.openProblems ?? (status === "unresolved" || status === "stopped" ? rulings.raised : 0), stopReason };
}

/** @typedef {ReturnType<typeof progressOf>} Progress */
/** @param {Progress} p @param {string} reviewer */
function opinionText({ opinions, host }, reviewer) {
  if (!opinions.length) return "";
  if (opinions.every(o => o.verdict === null && !o.invalidReply && !o.disqualified && o.structured !== false)) return `${reviewer} did not answer this round.`;
  if (opinions.every(o => o.verdict === "APPROVE" && !o.count && o.structured !== false)) return `${reviewer} approved.`;
  const mixed = opinions.length > 1;
  const reports = opinions.map(({ name, verdict, count, structured, invalidReply, disqualified }) => {
    if (disqualified) return `${name} cannot approve because the workspace changed during its run.`;
    if (invalidReply) return `${name} returned an invalid JSON review and blocks agreement.`;
    const suffix = structured === false ? " (text)" : "";
    if (structured === false && (!verdict || verdict === "APPROVE")) return `${name} answered in free text, which does not count as approval${count ? ": " + quantity(count, "point") : ""}.`;
    if (!verdict) return `${name} did not answer this round.`;
    if (verdict === "APPROVE") return count ? `${name} approves${suffix} if ${quantity(count, "condition")} ${count === 1 ? "is" : "are"} met.` : `${name} approved${suffix}.`;
    const request = verdict === "REJECT" ? "rejected the plan" : "asked for changes";
    const detail = !mixed && verdict === "REQUEST_CHANGES" ? " that must be fixed before it says yes" : "";
    return `${name} ${request}${suffix}${count ? ": " + quantity(count, "problem") + detail : ""}.`;
  });
  const points = opinions.reduce((sum, o) => sum + o.count, 0);
  if (points) reports.push(`${host} is deciding on ${points === 1 ? "it" : "them"}.`);
  else if (opinions.some(o => o.verdict === "REQUEST_CHANGES" || o.verdict === "REJECT")) reports.push(`${host} is considering the feedback.`);
  return reports.join(" ");
}

/** @param {Progress} p @param {string} reviewer */
function stepText(p, reviewer) {
  const { step, host, panel, round, roundMs, budgetMs, rulings, stopReason, openProblems } = p;
  const rounds = quantity(round, "round");
  switch (step) {
    case "await_peers": {
      const timing = roundMs ? "usually " + roundTime(roundMs, budgetMs) : "no timing data yet";
      return `Sending the plan to ${reviewer} for review (${timing})…`;
    }
    case "await_fresh": return "Sending the final plan to " + p.freshVoice + " for a fresh pass.";
    case "await_adjudication": return p.reopened ? "The review reopened for adjudication." : opinionText(p, reviewer);
    case "await_revision": {
      const { accepted, dismissed, deferred } = rulings;
      const choices = [accepted && `agreed with ${accepted}`, dismissed && `rejected ${dismissed}`, deferred && `postponed ${deferred}`].filter(Boolean);
      const result = choices.length ? choices.join(", ") + " and " : "";
      return `${host} ${result}is ${accepted ? "fixing" : "revising"} the plan. Next: ${reviewer} ${panel.length > 1 ? "check" : "checks"} the fix.`;
    }
    case "converged": {
      const count = p.activeConditions ?? rulings.conditions;
      const conditions = count ? " with " + quantity(count, "condition") : "";
      const approved = p.opinions.filter(o => o.verdict === "APPROVE" && o.structured !== false).map(o => o.name);
      const who = approved.length ? panelLabel(approved) : reviewer;
      return `Done: ${who} and ${host} agree after ${rounds}${conditions}.`;
    }
    case "stopped": return stopReason === "text-only-review"
      ? `Stopped: ${panelLabel(p.opinions.filter(o => o.structured === false).map(o => o.name), reviewer)} answered in free text, which cannot count as approval. Read the answer and decide.`
      : "The stop rule ended the review with open blockers.";
    case "unresolved":
      switch (stopReason) {
        case "material-changed": return "The material changed. A new review is needed.";
        case "fresh-reopened-twice": return "The second fresh pass raised objections. The review remains unresolved.";
        case "fresh-invalid": return "The fresh pass failed. The review remains unresolved.";
        case "unacknowledged": return "Stopped with unacknowledged rulings.";
        case "budget-exhausted": return budgetMs ? `Stopped: the ${timeSpan(budgetMs).replace(/ minutes?$/, "-minute")} review time limit was reached.` : "";
        case "all-providers-circuit-broken": return `Stopped: ${reviewer} failed two rounds in a row.`;
        case "ended-by-host": return `Ended by ${host} with ${quantity(openProblems, "finding")} open.`;
        case "idle-expired": return `Ended: the run sat idle too long, with ${quantity(openProblems, "finding")} open.`;
        case "objector-dropped": return "Stopped: a reviewer that had not approved failed two rounds in a row.";
        case "ledger-too-large": return "Stopped: the open findings no longer fit in one review.";
        case "no-providers": return "Stopped: no reviewer could answer.";
        case "quorum-lost": return "Stopped: too few models could answer.";
        case null:
        case "closing-round": return `Done without agreement after ${rounds}${openProblems ? ": " + quantity(openProblems, "problem") + " still open" : ""}.`;
      }
  }
  return "";
}

/** @param {ReturnType<typeof countRulings>} counts */
function validCounts({ raised, accepted, dismissed, deferred, conditions, pending }) {
  return [raised, accepted, dismissed, deferred, conditions, pending].every(n => Number.isInteger(n) && n >= 0) &&
    raised === accepted + dismissed + deferred + conditions + pending;
}

/** @param {Progress} progress */
function formatProgressLines(progress) {
  const unavailable = ["Consensus review: progress not available."];
  try {
    const { round, maxRounds, closing, reviewerMs, hostMs, budgetMs, blockers, leftMs, host, panel, step, openProblems } = progress;
    if (!Number.isInteger(round) || !Number.isInteger(maxRounds) || round < 1 || round > maxRounds || maxRounds > (progress.extraRounds ? 52 : 50) ||
        typeof closing !== "boolean" || count(reviewerMs) === null || (hostMs !== null && count(hostMs) === null) ||
        (budgetMs !== null && (!Number.isInteger(budgetMs) || budgetMs <= 0)) || !validRange(leftMs) ||
        !validRange(progress.roundMs) || !panel.every(validLabel) || !validLabel(progress.reviewer) || !validLabel(host) || hostLabel(host) !== host ||
        !validCounts(blockers) || !validCounts(progress.rulings) || !Number.isInteger(openProblems) || openProblems < 0 ||
        !progress.opinions.every(o => validLabel(o.name) && Number.isInteger(o.count) && o.count >= 0 &&
          (o.verdict === null || VERDICTS.includes(o.verdict)))) return unavailable;

    const reviewer = panelLabel(panel);
    const sentence = stepText(progress, reviewer);
    if (!sentence) return unavailable;
    const bar = "■".repeat(round) + "□".repeat(maxRounds - round);
    const prefix = `Round ${round} of ${maxRounds}${closing ? " (last round)" : ""} ${bar}  `;
    const conditions = step !== "converged" && progress.activeConditions ? " " + quantity(blockers.conditions, "condition") + " recorded." : "";
    const lines = [prefix + sentence + conditions];
    const done = step === "converged" || step === "stopped" || step === "unresolved";
    const times = [];
    if (reviewerMs || leftMs || hostMs) times.push(`${reviewer} ${duration(reviewerMs)}`);
    if (hostMs) times.push(`${host} ${duration(hostMs)}`);
    if (times.length) {
      let time = `Time: ${times.join(", ")}${done ? " in total" : ""}.`;
      if (!done && leftMs) {
        const full = closing ? "" : ` if it goes all ${quantity(maxRounds, "round")}`;
        const stop = budgetMs === null ? "" : `; hard stop at ${timeSpan(budgetMs)}`;
        time += ` At most ${timeSpan(leftMs.high)} more${full}${stop}.`;
      }
      lines.push(" ".repeat(prefix.length) + time);
    }
    return lines;
  } catch {
    return unavailable;
  }
}

/** @param {Progress} progress */
const formatProgress = progress => formatProgressLines(progress).join(" ");

/** @returns {Spent} */
function newSpent() {
  return { rounds: 0, reviewerMs: 0, voices: {}, last: {} };
}

/**
 * Add one dispatched round to the totals. Returns a new object; the input is not changed.
 * A reply served from the result cache cost nothing and adds no time or tokens.
 * @param {(Spent|null|undefined)} spent
 * @param {number} wallMs  how long the whole fan-out took
 * @param {{source:string, model?:(string|null), ms?:number, isError?:boolean, cached?:boolean, costUsd?:number, usage?:(import("./types.js").Usage|undefined), retried?:({ms?:number, model?:(string|null)}|undefined)}[]} results
 * @returns {Spent}
 */
function addRound(spent, wallMs, results) {
  const base = spent && typeof spent === "object" ? spent : newSpent();
  /** @type {Record<string, VoiceSpent>} */
  const voices = {};
  for (const [k, v] of Object.entries(base.voices || {})) voices[k] = { ...v, seen: { ...v.seen } };
  const last = { ...(base.last || {}) };
  const entry = (/** @type {string} */ source, /** @type {string} */ model) => {
    const k = key(source, model);
    if (!voices[k]) voices[k] = { source, model, calls: 0, errors: 0, ms: 0, seen: { input: 0, cachedInput: 0, output: 0, total: 0 }, input: 0, cachedInput: 0, output: 0, total: 0 };
    return k;
  };
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || typeof r.source !== "string" || r.cached) continue;
    const named = (/** @type {unknown} */ m) => (typeof m === "string" ? m : "");
    // A failed call goes to the voice's last answer. It often names no model ("unknown"), so
    // it stands under what it reports only while the voice has not answered.
    const fail = (/** @type {unknown} */ model, /** @type {unknown} */ ms) => {
      const f = voices[last[r.source] ?? entry(r.source, named(model))];
      f.calls += 1; f.errors += 1; f.ms += count(ms) ?? 0;
    };
    // A call that was retried is two calls: the failed first attempt, then this result.
    if (r.retried && typeof r.retried === "object") fail(r.retried.model ?? r.model, r.retried.ms);
    if (r.isError) { fail(r.model, r.ms); continue; }
    // An answer is counted under the model it reports, and priced at that model's rate.
    const k = last[r.source] = entry(r.source, named(r.model));
    // Calls that failed before the voice's first answer belong to the model that answered.
    for (const [pending, held] of Object.entries(voices)) {
      if (pending === k || held.source !== r.source || held.calls !== held.errors) continue;
      voices[k].calls += held.calls; voices[k].errors += held.errors; voices[k].ms += held.ms;
      delete voices[pending];
    }
    const v = voices[k];
    v.calls += 1;
    v.ms += count(r.ms) ?? 0;
    const cost = count(r.costUsd);
    if (cost !== null) v.reportedCosts = [...(v.reportedCosts || []), cost];
    const t = tokensOf(r.usage);
    for (const f of /** @type {("input"|"cachedInput"|"output"|"total")[]} */ (["input", "cachedInput", "output", "total"])) {
      if (t[f] !== null) { v.seen[f] += 1; v[f] += /** @type {number} */ (t[f]); }
    }
  }
  return { rounds: (base.rounds || 0) + 1, reviewerMs: (base.reviewerMs || 0) + (count(wallMs) ?? 0), voices, last };
}

/**
 * The totals of a run so far, for a reply: one entry per voice and model. Each token count
 * of an entry is null unless every call that answered reported it; its cost is null unless
 * that holds for input and output and its model has a price. An errored call reports no
 * tokens, so its cost is not in the figures.
 * @param {(Spent|null|undefined)} spent
 * @param {{startedAt?:number, now:number, pricing?:unknown}} o
 * @returns {{wallMs:(number|null), reviewerMs:number, hostMs:(number|null), rounds:number, costUsd:(number|null), voices:{source:string, model:(string|null), calls:number, errors:number, ms:number, tokens:(Tokens|null), costUsd:(number|null), unpriced?:Unpriced}[]}}
 */
function summarizeSpent(spent, o) {
  const s = spent && typeof spent === "object" ? spent : newSpent();
  const wallMs = typeof o.startedAt === "number" ? Math.max(0, o.now - o.startedAt) : null;
  const voices = Object.values(s.voices || {}).map((v) => {
    const ok = v.calls - v.errors;
    // A count is given only when every answered call reported it: a partial sum would understate it.
    const all = (/** @type {("input"|"cachedInput"|"output"|"total")} */ f) => (ok > 0 && v.seen[f] === ok ? v[f] : null);
    /** @type {Tokens} */
    const sums = { input: all("input"), cachedInput: all("cachedInput"), output: all("output"), total: all("total") };
    const tokens = Object.values(sums).some((n) => n !== null) ? sums : null;
    const price = priceOf(o.pricing, v.model);
    // Cached input that only some calls reported still gets the cached rate; the rest is billed as input.
    const exact = v.reportedCosts?.length === ok
      ? v.reportedCosts.reduce((sum, cost) => add(sum, dec(cost)), NOTHING)
      : exactCost({ ...sums, cachedInput: v.seen.cachedInput ? v.cachedInput : null }, price);
    /** @type {(Unpriced|undefined)} */
    const unpriced = exact !== null ? undefined : ok === 0 ? "no-calls" : !price ? "no-price" : "no-split";
    return { source: v.source, model: v.model || null, calls: v.calls, errors: v.errors, ms: v.ms, tokens, exact, ...(unpriced ? { unpriced } : {}) };
  });
  const priced = voices.filter((v) => v.exact !== null);
  return {
    wallMs,
    reviewerMs: s.reviewerMs || 0,
    hostMs: wallMs === null ? null : Math.max(0, wallMs - (s.reviewerMs || 0)),
    rounds: s.rounds || 0,
    costUsd: priced.length ? roundUsd(priced.reduce((a, v) => add(a, /** @type {Dec} */ (v.exact)), NOTHING)) : null,
    voices: voices.map(({ exact, unpriced, ...v }) => ({ ...v, costUsd: exact === null ? null : roundUsd(exact), ...(unpriced ? { unpriced } : {}) })),
  };
}

module.exports = { SAMPLE_CAP, priceOf, tokensOf, costOf, newSamples, addSample, addSamples, estimateRun, hostLabel, formatEstimateLines, formatEstimate, progressOf, formatProgressLines, formatProgress, stepText, panelLabel, voiceLabel, voiceLabels, quantity, duration, timeSpan, newSpent, addRound, summarizeSpent, PRICE_MAX, TOKENS_MAX };
