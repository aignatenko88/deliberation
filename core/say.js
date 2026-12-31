"use strict";

const { panelLabel } = require("./run-cost.js");

const LISTED = 3;
const NO_ANSWER = ["all-providers-circuit-broken", "no-providers", "quorum-lost", "objector-dropped", "voices-unavailable"];
/** @type {Record<string, string>} */ const FLAG = { running: "⚑→", yourTurn: "⚑!", agreed: "⚐✓", failed: "⚐×", unclear: "⚐?" };

/** @typedef {{id?:string, description:string, action?:string|null, change?:string, round?:number}} Point */
/** @typedef {import("./run-cost.js").Progress} Progress */

const many = (/** @type {number} */ n, /** @type {string} */ word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const minutes = (/** @type {number} */ ms) => Math.max(1, Math.ceil(ms / 60_000));

/** Text of a model as one harmless line of Markdown: its first sentence, not longer than `max`. @param {unknown} text @param {number} [max] */
function line(text, max = 160) {
  const all = String(text ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").replace(/^[\s#>*+\-|=]+/, "").trim();
  const first = all.split(/\s*\bInput:\s/)[0].split(/(?<=[.!?])\s+(?=[\p{Lu}\p{Nd}“"'(`])/u)[0] || all;
  const letters = Array.from(first);
  const cut = letters.length <= max ? first : letters.slice(0, max - 1).join("").trimEnd() + "…";
  return cut.replace(/`/g, "'").replace(/[\\*_<>[\]~|]/g, "\\$&").replace(/^(\d+)([.)])/, "$1\\$2");
}

/** Names for a sentence. @param {string[]} panel */
const names = (panel) => (panel.length > 2 ? `${panel.length} reviewers` : panel.length ? panelLabel(panel) : "the reviewer");
const start = (/** @type {string} */ text) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * How a run ended, in one word for the band and the text: null while it runs.
 * @param {Progress} progress @returns {"agreed"|"yourTurn"|"failed"|"unclear"|null}
 */
function outcomeOf({ step, stopReason, openProblems }) {
  if (step === "converged") return "agreed";
  if (step !== "stopped" && step !== "unresolved") return null;
  if (openProblems || stopReason === "text-only-review") return "yourTurn";
  return [null, "closing-round", "ended-by-host"].includes(stopReason) ? "unclear" : "failed";
}

/** One or two sentences for a step of a run that goes on. @param {Progress} p @returns {string} */
function running(p) {
  const who = names(p.panel), are = p.panel.length > 1 ? "are" : "is", check = p.panel.length > 1 ? "check" : "checks";
  const say = (/** @type {string} */ sentence, more = "", flag = FLAG.running) => `**${flag} ${sentence}**${more ? " " + more : ""}`;
  if (p.step === "await_peers") {
    const range = p.roundMs && [minutes(p.roundMs.low), minutes(p.roundMs.high)];
    const time = range ? `This usually takes ${range[0] === range[1] ? many(range[0], "minute") : `${range[0]}–${range[1]} minutes`}.` : "";
    return say(p.round > 1 ? `${start(who)} ${are} checking my changes in round ${p.round}.` : `${start(who)} ${are} reviewing this now.`, time);
  }
  if (p.step === "await_adjudication") {
    const silent = p.opinions.filter((o) => o.verdict === null && !o.invalidReply && !o.disqualified && o.structured !== false);
    if (p.opinions.length && silent.length === p.opinions.length) return say(`${start(who)} did not answer in round ${p.round}.`, p.closing ? "" : "I ask again in the next round.", FLAG.failed);
    const spoke = names(p.opinions.filter((o) => !silent.includes(o)).map((o) => o.name)), missing = silent.length ? `${start(names(silent.map((o) => o.name)))} did not answer.` : "";
    const found = p.opinions.reduce((sum, o) => sum + o.count, 0);
    const approves = p.opinions.every((o) => silent.includes(o) || (o.verdict === "APPROVE" && o.structured !== false && !o.invalidReply && !o.disqualified));
    if (found) return say(`${start(spoke)} ${approves ? `would agree on ${many(found, "condition")}` : `found ${many(found, "problem")}`}, and I'm checking ${found === 1 ? "it" : "each one"}.`, missing);
    return say(approves ? `${start(spoke)} found no problems, and I'm finishing this round.` : `${start(spoke)} answered, and I'm reading the answer.`, missing);
  }
  if (p.step === "await_revision") {
    const { raised, accepted, dismissed, deferred } = p.rulings;
    if (!accepted) return say(`I'm preparing round ${p.round + 1} with ${who}.`);
    const which = accepted < raised ? `${accepted} of the ${many(raised, "problem")}` : raised === 1 ? "the problem" : `all ${raised} problems`;
    const rest = [dismissed && `rejected ${dismissed}`, deferred && `postponed ${deferred}`].filter(Boolean);
    return say(`I'm fixing ${which}, and ${who} ${check} the result next.`, rest.length ? `I ${rest.join(" and ")}.` : "");
  }
  return "";
}

/** @type {Record<string, [string, string]>} */
const WHY = {
  "budget-exhausted": ["The review ran out of time.", "It reached its time limit before we agreed."],
  "material-changed": ["The files changed during the review.", "The answer would not fit the new files, so they need a new review."],
  "idle-expired": ["The review waited too long and ended.", "Nothing happened in it for two hours."],
  "ledger-too-large": ["The open points no longer fit in one review.", "A smaller question would help."],
};

/** What was found and what happened to it. @param {Progress} p @param {Point[]} ledger @param {string} who */
function settled(p, ledger, who) {
  const found = ledger.filter((/** @type {any} */ e) => e.fromPeer);
  const rounds = p.round > 1 ? ` in ${p.round} rounds` : "";
  if (!found.length) return `${start(who)} found no problems${rounds}.`;
  const count = (/** @type {string} */ action) => found.filter((e) => e.action === action).length;
  const did = [["accept", "fixed"], ["dismiss", "rejected"], ["defer", "postponed"]].flatMap(([action, word]) => (count(action) ? [`${word} ${count(action)}`] : []));
  const list = did.length > 1 ? `${did.slice(0, -1).join(", ")} and ${did.at(-1)}` : did[0];
  return `${start(who)} raised ${many(found.length, "point")}${rounds}.${list ? ` I ${list}.` : ""}`;
}

/** Where I stand on an open point. @param {Point} point */
function position({ action, change }) {
  if (action === "accept") return change ? "I changed this, and nobody has checked the change yet." : "I agree, and it is not fixed yet.";
  if (action === "dismiss") return "I'd leave this as it is.";
  return action === "defer" ? "I'd do this later." : "";
}

/** The end of a run: one bold sentence and a few points. @param {any} state @param {Progress} p @param {Point[]} open @param {NonNullable<ReturnType<typeof outcomeOf>>} outcome */
function ending(state, p, open, outcome) {
  const who = names(p.panel), ledger = state.ledger || [], reason = p.stopReason ?? "";
  const silent = `${start(who)} ${reason === "no-providers" ? "could not answer" : "did not answer two times in a row"}.`;
  const say = (/** @type {string} */ sentence, /** @type {string[]} */ points) => [`**${FLAG[outcome]} ${sentence}**`, "", ...points.filter(Boolean).map((text) => `- ${text}`)].join("\n");
  const list = (/** @type {Point[]} */ points, /** @type {(point:Point)=>string} */ after) => [
    ...points.slice(0, LISTED).map((e) => [line(e.description), after(e)].filter(Boolean).join("  \n  ")),
    points.length > LISTED ? `Ask me for the other ${points.length - LISTED}.` : "",
  ];
  const asked = state.frame?.decision ? `The question was, “${line(state.frame.decision, 200)}”` : "";
  if (outcome === "agreed") {
    const conditions = ledger.filter((/** @type {Point} */ e) => e.action === "condition" && e.round === p.round);
    if (conditions.length) return say(`${start(who)} and I agree, on ${many(conditions.length, "condition")}.`, list(conditions, () => ""));
    return say(`${start(who)} and I agree.`, [asked, settled(p, ledger, who)]);
  }
  if (outcome === "yourTurn") {
    if (reason === "text-only-review") return say(`${start(who)} answered in free text, so the decision is yours.`, [asked, "Only an answer in the fixed form counts as agreement."]);
    const isDispute = open.length > 0 && open.every((e) => e.action === "dismiss" || e.action === "defer");
    const n = open.length || p.openProblems, cause = NO_ANSWER.includes(reason) ? silent : WHY[reason]?.[0] ?? "";
    return say(isDispute ? `${start(who)} and I disagree on ${many(n, "point")}.` : `${many(n, "point")} ${n === 1 ? "is" : "are"} still open.`, [cause, ...list(open, position)]);
  }
  if (outcome === "unclear") return say(reason === "ended-by-host" ? "I ended the review early." : `${start(who)} did not agree.`, [asked, reason === "ended-by-host" ? "" : "No single point is left open."]);
  const [sentence, cause] = WHY[reason] ?? ["The review stopped without an answer.", NO_ANSWER.includes(reason) ? silent : ""];
  return say(sentence, [cause, WHY[reason] ? "" : `So I can't tell you yet what ${who === "the reviewer" ? "a second reviewer thinks" : `${who} ${p.panel.length > 1 ? "think" : "thinks"}`}.`]);
}

/**
 * What the user reads about an advisory run: a sentence while it runs, a sentence and a few points at its end.
 * Null for a sign-off, whose signatures and checks need the full report, and when there is nothing to say.
 * @param {any} state @param {Progress} progress @param {Point[]} [open] @returns {string|null}
 */
function sayOf(state, progress, open = []) {
  if (state.mode === "signoff") return null;
  try {
    const outcome = outcomeOf(progress);
    return (outcome ? ending(state, progress, open, outcome) : running(progress)) || null;
  } catch {
    return null;
  }
}

/** The bold sentence of a text without its flag. @param {unknown} say */
const sentenceOf = (say) => /^\*\*\S+ (.+?)\*\*/.exec(String(say ?? ""))?.[1] ?? "";

module.exports = { sayOf, sentenceOf, outcomeOf };
