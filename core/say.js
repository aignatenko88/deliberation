"use strict";

const { panelLabel, quantity: many } = require("./run-cost.js");
const { samePlan, trippedProviders } = require("./consensus-loop.js");
const { CUT_SHORT, voiceLabels } = require("./display.js");

const LISTED = 5;
/** A reviewer failed in two rounds running. */
const DROPPED = ["all-providers-circuit-broken", "quorum-lost", "objector-dropped"];
const GUIDANCE = "This review is for guidance only.";
const FLAG = { running: "⚑→", yourTurn: "⚑!", agreed: "⚐✓", failed: "⚐×", unclear: "⚐?" };
/** @typedef {{state:keyof typeof FLAG, sentence:string, more?:string}} Step */
/** The minimal look has the sign without the flag. */
const SIGN = { running: "→", yourTurn: "!", agreed: "✓", failed: "×", unclear: "?" };

/** @typedef {{id?:string, description:string, action?:string|null, reason?:string, change?:string, closedRound?:number, round?:number, source?:string, fromPeer?:boolean}} Point */
/** @typedef {import("./run-cost.js").Progress} Progress */
/** What a reviewer said in the last round: nothing, free text, an answer that does not count, a yes (with conditions when count is not 0) or a no. */
/** `verdict` is what its words come to, also when they do not count. */
/** @typedef {{name:string, said:"silent"|"text"|"invalid"|"agrees"|"objects", count:number, verdict:string|null}} Voice */
/** @typedef {{outcome:"agreed"|"yourTurn"|"failed"|"unclear", sentence:string, points:string[]}} Ending */

const minutes = (/** @type {number} */ ms) => Math.max(1, Math.ceil(ms / 60_000));
const start = (/** @type {string} */ text) => text.charAt(0).toUpperCase() + text.slice(1);
/** Names for a sentence. @param {string[]} list */
const names = (list) => (list.length > 2 ? `${list.length} reviewers` : panelLabel(list));
/** The same names together with me. @param {string[]} list */
const andI = (list) => (list.length === 2 ? `${list[0]}, ${list[1]} and I` : `${start(names(list))} and I`);
/** All of n things: it, both, all 3. */
const allOf = (/** @type {number} */ n) => (n === 1 ? "it" : n === 2 ? "both" : `all ${n}`);
/** The names of voices as the user reads them everywhere in this run. @param {any} state @param {string[]} sources */
function labelled(state, sources) {
  const labels = voiceLabels([...(state.pinnedProviders || []).map((/** @type {any} */ p) => p.name), ...(state.results || []).map((/** @type {any} */ v) => v.source), ...sources]);
  return [...new Set(sources.map((source) => /** @type {string} */ (labels.get(source))))];
}
/** The reviewers behind some points. @param {any} state @param {Point[]} points @param {string[]} otherwise */
function raisedBy(state, points, otherwise) {
  const list = labelled(state, points.flatMap((e) => (e.source && e.source !== "host" && e.fromPeer !== false ? [e.source] : [])));
  return list.length ? list : otherwise;
}

/** Words of a model as one harmless line of Markdown, without the proof behind them. @param {unknown} text */
function line(text, max = 200) {
  const all = String(text ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
  const words = /^(.*?[\p{L}\p{N}].*?)\s*\bInput:\s.*\bResult:\s.*\bExpected:\s/u.exec(all)?.[1] ?? all, letters = Array.from(words);
  const cut = letters.length <= max ? words : letters.slice(0, max - 1).join("").replace(/\s+\S*$/, "") + "…";
  return cut.replace(/`/g, "'").replace(/[\\*_<>[\]~|]/g, "\\$&").replace(/^(\d+)([.)])/, "$1\\$2").replace(/^([#+\-=])(?=[#+\-=]*(?:\s|$))/, "\\$1");
}

/** @param {Progress["opinions"][number]} opinion @returns {Voice["said"]} */
function saidOf({ verdict, structured, isError, invalidReply, disqualified }) {
  if (disqualified || invalidReply) return "invalid";
  if (isError) return "silent";
  if (structured !== true) return "text";
  return verdict === "APPROVE" ? "agrees" : "objects";
}
/** @param {Progress} progress @returns {Voice[]} */
const voicesOf = ({ opinions }) => opinions.map((o) => ({ name: o.name, count: o.count, verdict: o.verdict, said: saidOf(o) }));
/** @param {Voice[]} voices @param {...Voice["said"]} said */
const who = (voices, ...said) => voices.filter((v) => said.includes(v.said)).map((v) => v.name);
const VERDICT = /** @type {Record<string, string>} */ ({ APPROVE: "approved", REQUEST_CHANGES: "asked for changes", REJECT: "rejected it" });
/** What these reviewers did, one sentence for each kind in one line, so that nobody is left out. @param {Voice[]} voices */
function told(voices) {
  /** @type {Map<string, string[]>} */ const did = new Map();
  for (const v of voices) {
    const text = v.said === "silent" ? "did not reply" : v.said === "agrees" ? "agreed" : v.said === "objects" ? "did not agree"
      : v.said === "text" ? `${VERDICT[v.verdict ?? ""] ?? "replied"} in free text, which does not count as agreement` : "sent a reply that does not count";
    did.set(text, [...(did.get(text) ?? []), v.name]);
  }
  return [...did].map(([text, list]) => `${start(names(list))} ${text}.`).join(" ");
}

/** What I ruled in this round on the points of the reviewers. My own points stand apart, so that nothing is counted twice. @param {any} state @param {Progress} p */
function ruledOf(state, p) {
  const round = /** @type {Point[]} */ (state.ledger || []).filter((e) => e.round === p.round), theirs = round.filter((e) => e.fromPeer);
  const count = (/** @type {string} */ action) => theirs.filter((e) => e.action === action).length;
  return { found: theirs.length, fixed: count("accept"), rejected: count("dismiss"), postponed: count("defer"), own: round.filter((e) => !e.fromPeer && e.action === "accept").length };
}

/** Who failed so often that the run ends. @param {any} state */
const absentOf = (state) => labelled(state, trippedProviders(state.errorStreak));

/** @typedef {{voices:Voice[], absent?:string[], isMute?:boolean, ruled?:ReturnType<typeof ruledOf>}} Facts */
/** One or two sentences for a step of a run that goes on. @param {any} state @param {Progress} p @param {Facts} facts @returns {Step|null} */
function running(state, p, { voices, absent = [], isMute, ruled }) {
  const panel = names(p.panel), isMany = p.panel.length > 1;
  const say = (/** @type {string} */ sentence, more = "", /** @type {keyof typeof FLAG} */ now = "running") => ({ state: now, sentence, more });
  if (absent.length && p.step !== "await_adjudication") return say(`I'm closing the review, because ${names(absent)} ${isMute ? "did not reply" : "gave no usable reply"} twice.`);
  if (p.step === "await_peers") {
    const range = p.roundMs && [minutes(p.roundMs.low), minutes(p.roundMs.high)];
    const time = range ? `This usually takes ${range[0] === range[1] ? many(range[0], "minute") : `${range[0]}–${range[1]} minutes`}.` : "";
    const isChanged = (state.ledger || []).some((/** @type {Point} */ e) => e.action === "accept" && e.round === p.round - 1);
    return say(`${start(panel)} ${isMany ? "are" : "is"} ${p.round === 1 ? "reviewing this now" : `${isChanged ? "checking my changes" : "reviewing this again"} in round ${p.round}`}.`, time);
  }
  if (p.step === "await_adjudication" && voices.length) {
    const silent = who(voices, "silent"), found = voices.filter((v) => v.count > 0), count = found.reduce((sum, v) => sum + v.count, 0);
    if (silent.length === voices.length) {
      return say(`${start(names(silent))} did not reply in round ${p.round}.`, absent.length ? "This was the second time in a row, so the review ends." : p.closing ? "" : "I ask again in the next round.", "failed");
    }
    const missing = silent.length ? `${start(names(silent))} did not reply.` : "";
    if (count) {
      const isConditional = found.every((v) => v.said === "agrees"), none = voices.filter((v) => v.said === "agrees" && !v.count).map((v) => v.name);
      return say(`${start(names(found.map((v) => v.name)))} ${isConditional ? `would agree on ${many(count, "condition")}` : `found ${many(count, "problem")}`}, and I'm checking ${count === 1 ? "it" : "each one"}.`,
        [none.length ? `${start(names(none))} found none.` : "", told(voices.filter((v) => !v.count && v.said !== "agrees"))].filter(Boolean).join(" "));
    }
    const unclear = who(voices, "text", "invalid", "objects");
    return unclear.length ? say(`${start(names(unclear))} replied, and I'm reading the reply.`, missing)
      : say(`${start(names(who(voices, "agrees")))} found no problems, and I'm finishing this round.`, missing);
  }
  if (ruled) {
    const { found, fixed, rejected, postponed, own } = ruled;
    const rest = [rejected && `rejected ${rejected}`, postponed && `postponed ${postponed}`].filter(Boolean);
    if (fixed) return say(`I agree with ${fixed === found ? found === 1 ? "the problem" : `${allOf(found)} problems` : `${fixed} of the ${many(found, "problem")}`}.`, rest.length ? `I ${rest.join(" and ")}.` : "");
    return say(own ? `I'm working on ${many(own, "point")} of my own.` : `I'm preparing round ${p.round + 1} with ${panel}.`);
  }
  return null;
}

/** Did those who failed say nothing at all? Otherwise they sent answers without a verdict. @param {any} state */
function isMuteOf(state) {
  const sources = trippedProviders(state.errorStreak), rounds = new Map((state.history || []).map((/** @type {any} */ h) => [h.round, h.results]));
  if (state.results?.length) rounds.set(state.round, state.results);
  return [...rounds.values()].slice(-2).flat().every((v) => !sources.includes(v.source) || (v.isError && !v.invalidReply));
}

/** The rounds in which somebody replied. @param {any} state @param {Progress} p @returns {Set<number>} */
function answeredRounds(state, p) {
  const isAnswered = (/** @type {any[]} */ results) => (results || []).some((r) => !r.isError);
  const answered = new Set((state.history || []).filter((/** @type {any} */ h) => isAnswered(h.results)).map((/** @type {any} */ h) => h.round));
  if (isAnswered(state.results)) answered.add(p.round);
  return answered;
}

/** Did I change something that no reviewer has replied to since? @param {any} state @param {Progress} p */
function hasUnchecked(state, p) {
  const last = Math.max(0, ...answeredRounds(state, p)), seen = (state.history || []).find((/** @type {any} */ h) => h.round === last)?.plan;
  if (!state.isRevisedSince || !last) return false;
  // Without another plan an accepted point means that a reviewed file changed.
  return (typeof seen === "string" && !samePlan(seen, state.currentPlan)) || (state.ledger || []).some((/** @type {any} */ e) => e.action === "accept" && e.round >= last);
}

/** What was found and what happened to it. Only rounds with a reply are counted. @param {any} state @param {Progress} p @param {Point[]} ledger */
function settled(state, p, ledger) {
  const answered = answeredRounds(state, p);
  const found = ledger.filter((e) => e.fromPeer), rounds = answered.size > 1 ? ` in ${answered.size} rounds` : "";
  if (!found.length) return `${start(names(p.panel))} ${answered.size > 1 ? `agreed in round ${p.round}` : "found no problems"}.`;
  const did = [["accept", "fixed"], ["dismiss", "rejected"], ["defer", "postponed"]].flatMap(([action, word]) => {
    const n = found.filter((e) => e.action === action).length;
    return n ? [`${word} ${n === found.length ? allOf(n) : n}`] : [];
  });
  const list = did.length > 1 ? `${did.slice(0, -1).join(", ")} and ${did.at(-1)}` : did[0];
  return `${start(names(raisedBy(state, found, p.panel)))} raised ${many(found.length, "point")}${rounds}.${list ? ` I ${list}.` : ""}`;
}

/** My reason as a sentence of its own. A first word that is a name in the code keeps its small letter. @param {unknown} reason */
function sentenceOf(reason) {
  const text = line(reason).replace(/^\p{Ll}[\p{Ll}'’-]*(?=[\s,;:]|$)/u, start);
  return !text ? "" : /[.!?…。]["'”»)]*$/.test(text) ? ` ${text}` : ` ${text}.`;
}

/** Where I stand on an open point, and why, or on several with the same answer. @param {Point} point @param {number} [n] */
function position({ action, change, source, closedRound, reason }, n = 1) {
  const one = n === 1, why = sentenceOf(reason);
  if (action === "accept" && change) {
    if (closedRound) return one ? "I changed this, but it was raised again." : `I changed ${allOf(n)}, but they were raised again.`;
    return one ? "I changed this, but it is not confirmed yet." : `I changed ${allOf(n)}, but they are not confirmed yet.`;
  }
  if (action === "accept" && source === "host") return (one ? "I found this myself, and it is not fixed yet." : `I found ${allOf(n)} myself, and nothing is fixed yet.`) + why;
  if (action === "accept") return (one ? "I agree, and it is not fixed yet." : `I agree with ${allOf(n)}, and nothing is fixed yet.`) + why;
  if (action === "condition") return (one ? "I'd keep this as a condition." : `I'd keep ${allOf(n)} as conditions.`) + why;
  if (action === "dismiss") return (one ? "I'd leave this as it is." : `I'd leave ${allOf(n)} as they are.`) + why;
  return action === "defer" ? (one ? "I'd do this later." : `I'd do ${allOf(n)} later.`) + why : "";
}

/** Open points as a list, each with my position. The same position on all of them stands once, at the end. @param {Point[]} points */
function listed(points) {
  const isSame = points.length > 1 && new Set(points.map((e) => position(e))).size === 1;
  return [...points.slice(0, LISTED).map((e) => [line(e.description), isSame ? "" : position(e)].filter(Boolean).join("  \n  ")),
    points.length > LISTED ? `Ask me for the other ${points.length - LISTED}.` : "", isSame ? position(points[0], points.length) : ""];
}

/** How a run ended. @param {any} state @param {Progress} p @param {Facts} facts @param {Point[]} open @returns {Ending} */
function ending(state, p, { voices, absent: dropped = [], isMute = true }, open) {
  const ledger = /** @type {Point[]} */ (state.ledger || []), reason = p.stopReason ?? "";
  const asked = state.frame?.decision ? `The question was, “${line(state.frame.decision)}”` : "";
  if (p.step === "converged") {
    const conditions = ledger.filter((e) => e.action === "condition" && e.round === p.round);
    return { outcome: "agreed", sentence: `${andI(p.panel)} agree${conditions.length ? `, with ${many(conditions.length, "condition")}` : ""}.`,
      points: conditions.length ? conditions.map((e) => line(e.description)) : [asked, settled(state, p, ledger)] };
  }
  const isDropped = DROPPED.includes(reason), isCut = isDropped || reason === "no-providers", silent = who(voices, "silent"), text = who(voices, "text", "invalid");
  const absent = !isCut ? [] : dropped.length ? dropped : silent.length ? silent : p.panel;
  const cause = isDropped ? `No ${isMute ? "" : "usable "}reply from ${names(absent)} in two rounds.` : isCut ? `${start(names(absent))} could not be asked.` : CUT_SHORT[reason]?.[0] ?? "";
  const others = voices.filter((v) => !absent.includes(v.name));
  if (open.length || p.openProblems) {
    const n = open.length || p.openProblems, isDispute = open.length > 0 && open.every((e) => e.action === "dismiss" || e.action === "defer");
    const raisers = raisedBy(state, open, []), rest = others.filter((v) => !raisers.includes(v.name) || ["silent", "text", "invalid"].includes(v.said));
    return { outcome: "yourTurn", sentence: isDispute ? `${andI(raisers.length ? raisers : p.panel)} disagree on ${many(n, "point")}.` : `${many(n, "point")} ${n === 1 ? "is" : "are"} still open.`,
      points: [[cause, told(rest)].filter(Boolean).join(" "), ...listed(open)] };
  }
  if (CUT_SHORT[reason]) return { outcome: "failed", sentence: CUT_SHORT[reason][0], points: [CUT_SHORT[reason][1]] };
  if (reason === "ended-by-host") return { outcome: "unclear", sentence: "I ended the review early.", points: [asked, told(voices)] };
  if (isCut) return { outcome: "failed", sentence: cause, points: ["The review stopped. Try again later, or name another reviewer.", told(others)] };
  if (!voices.length) return { outcome: "failed", sentence: "The review ended without a result.", points: [asked] };
  const objects = who(voices, "objects");
  if (text.length) return { outcome: "yourTurn", sentence: `${text.length === 1 ? `${text[0]}'s reply does` : `The replies of ${names(text)} do`} not count, so the decision is yours.`, points: [asked, told(voices), "Ask me for the whole reply."] };
  if (objects.length) return { outcome: "unclear", sentence: `${start(names(objects))} did not agree.`, points: [asked, "No single point is left open.", told(voices.filter((v) => v.said !== "objects"))] };
  if (silent.length) return { outcome: "failed", sentence: `${start(names(silent))} did not reply in the last round.`, points: [asked, told(voices.filter((v) => v.said !== "silent"))] };
  return { outcome: "unclear", sentence: "I do not agree yet.", points: [asked, told(voices)] };
}

/**
 * What the user reads about an advisory run, and the facts behind it for the band. `say` is a sentence
 * while the run goes on, and a sentence with a few points at its end. Empty for a sign-off, whose
 * signatures and checks need the full report, and when the progress cannot be shown.
 * @param {any} state @param {Progress} progress @param {Point[]} [open] @param {boolean} [isMinimal]
 * @returns {{say?:string, outcome?:Ending["outcome"], sentence?:string, voices?:Voice[], absent?:string[], isMute?:boolean, ruled?:ReturnType<typeof ruledOf>}}
 */
function describe(state, progress, open = [], isMinimal = false) {
  if (state.mode === "signoff") return {};
  try {
    const voices = voicesOf(progress), mark = isMinimal ? SIGN : FLAG, absent = absentOf(state);
    const facts = { voices, ...(progress.step === "await_revision" ? { ruled: ruledOf(state, progress) } : {}), ...(absent.length ? { absent, isMute: isMuteOf(state) } : {}) };
    if (!["converged", "stopped", "unresolved"].includes(progress.step)) {
      const step = running(state, progress, facts);
      return { ...facts,
        ...(step ? { say: `**${mark[step.state]} ${step.sentence}**${step.more ? " " + step.more : ""}` } : {}) };
    }
    const { outcome, sentence, points } = ending(state, progress, facts, open);
    if (hasUnchecked(state, progress)) points.unshift("Nobody has checked my last change. Ask for a new review before you rely on it.");
    if (outcome !== "failed") points.push(GUIDANCE);
    return { ...facts, outcome, sentence, say: [`**${mark[outcome]} ${sentence}**`, "", ...points.filter(Boolean).map((text) => `- ${text}`)].join("\n").trimEnd() };
  } catch {
    return {};
  }
}

module.exports = { describe };
