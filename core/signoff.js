"use strict";

/** @typedef {import("./consensus-loop.js").LoopState} State */
/** @typedef {import("./consensus-loop.js").LedgerEntry} Entry */
/** @typedef {import("./consensus-loop.js").Decision} Decision */
/** @typedef {{round:number, source:string, text:string}} Point */
/** @typedef {{id:string, action:"blocker"|"noted", reason:string, evidence?:string}} RiskDecision */
/** @typedef {Point & {id:string, kind:"risk"|"residualRisk"|"demoted", category?:Entry["category"], action?:RiskDecision["action"], reason?:string, evidence?:string, blockerId?:string}} Risk */
/** @typedef {{id:string, how:"supplied"|"unnecessary", reason:string}} NeedAnswer */
/** @typedef {Point & Partial<NeedAnswer>} Need */

const LEDGER_LIMIT = 200000;
const ADVISORY_NOTICE = "Advisory run: not a sign-off.";

class SignoffError extends Error {
  /** @param {string} code @param {string} message @param {string[]} [ids] */
  constructor(code, message, ids) {
    super(code + ": " + message);
    this.code = code;
    this.ids = ids;
  }
}

/** @param {string[]} expected @param {{id?:string}[]} given */
function invalidIds(expected, given) {
  const remaining = new Set(expected);
  const invalid = new Set();
  for (const d of given) {
    if (!d || typeof d.id !== "string" || !d.id) invalid.add("(missing id)");
    else if (!remaining.delete(d.id)) invalid.add(d.id);
  }
  return [...remaining, ...invalid];
}

/** @param {State} state @param {Decision[]} decisions @param {RiskDecision[]} rulings @param {string} prefix */
function adjudicate(state, decisions, rulings, prefix) {
  if (!Array.isArray(rulings)) throw new SignoffError("adjudication-incomplete", "riskDecisions must be an array");
  const entries = (state.ledger || []).filter(e => e.round === state.round);
  const risks = state.risks || [];
  const ids = [
    ...invalidIds(entries.map(e => e.id), decisions),
    ...invalidIds(risks.filter(r => !r.action).map(r => r.id), rulings),
  ];
  if (ids.length) throw new SignoffError("adjudication-incomplete", "Missing, duplicate or unknown ids: " + ids.join(", "), ids);
  const byId = new Map(entries.map(e => [e.id, e]));
  for (const d of decisions) {
    const entry = /** @type {Entry} */ (byId.get(String(d.id)));
    Object.assign(d, { source: entry.source, category: entry.category, description: entry.description });
    if (!["accept", "dismiss", "defer", "condition"].includes(d.action)) throw new SignoffError("adjudication-incomplete", "Invalid action for " + d.id, [entry.id]);
    if (d.action !== "dismiss" && d.action !== "defer") continue;
    const evidence = typeof d.evidence === "string" ? d.evidence.trim() : "";
    if (!/^(?:checked \S.*:[1-9]\d*|ran \S.* -> \S.*|unchecked: \S.*)$/.test(evidence)) {
      throw new SignoffError("evidence-invalid", "Expected checked <path>:<line>, ran <command> -> <result> or unchecked: <why> for " + d.id);
    }
    if (d.action === "dismiss" && evidence.startsWith("unchecked:")) throw new SignoffError("dismiss-unchecked", "Defer " + d.id + " instead");
  }
  const riskById = new Map(rulings.map(r => [r.id, r]));
  const ledger = [...(state.ledger || [])];
  let n = entries.length;
  const updated = risks.map(r => {
    const d = riskById.get(r.id);
    if (!d) return r;
    if (!["noted", "blocker"].includes(d.action) || typeof d.reason !== "string" || !d.reason.trim()
      || (d.evidence !== undefined && typeof d.evidence !== "string")) throw new SignoffError("adjudication-incomplete", "Invalid risk decision for " + r.id, [r.id]);
    const ruling = { ...r, action: d.action, reason: d.reason, evidence: d.evidence };
    if (d.action === "blocker") {
      const id = prefix + ++n;
      const issue = { id, source: r.source, category: r.category || /** @type {const} */ ("ambiguity"), description: r.text };
      ledger.push({ ...issue, round: state.round, fromPeer: true, action: null });
      decisions.push({ ...issue, action: "accept", reason: d.reason, evidence: d.evidence });
      return { ...ruling, blockerId: id };
    }
    return ruling;
  });
  return { ...state, ledger, risks: updated };
}

/** @param {Need[]} needs @param {NeedAnswer[]} answers */
function answerNeeds(needs, answers) {
  if (!Array.isArray(answers)) throw new SignoffError("needs-invalid", "needsAnswered must be an array");
  const open = new Set(needs.filter(n => !n.how).map(n => n.id));
  const byId = new Map();
  for (const a of answers) {
    if (!a || !a.id || !open.delete(a.id) || !["supplied", "unnecessary"].includes(a.how) || typeof a.reason !== "string" || !a.reason.trim()) {
      throw new SignoffError("needs-invalid", "Expected one outcome and reason per answered open need");
    }
    byId.set(a.id, { how: a.how, reason: a.reason });
  }
  return needs.map(n => ({ ...n, ...byId.get(n.id) }));
}

/** @param {Entry} e */
function ledgerLine(e) {
  const outcome = e.action ? ({ accept: "accepted", dismiss: "dismissed", defer: "deferred", condition: "condition" })[e.action] : "open";
  return [`- ${e.id} [${e.category}] ${e.source}: ${e.description} -> ${outcome}`, e.reason,
    e.evidence && "host assertion: " + e.evidence, e.change && "author's summary (claim): " + e.change].filter(Boolean).join(" | ");
}

/** @param {Pick<State,"ledger"|"carry">} state */
function fullLedger(state) {
  return [state.carry, ...(state.ledger || []).map(ledgerLine)].filter(Boolean).join("\n");
}

/** @param {State} state @returns {State} */
function limitLedger(state) {
  return state.mode === "signoff" && fullLedger(state).length > LEDGER_LIMIT
    ? { ...state, status: "unresolved", stopReason: "ledger-too-large" } : state;
}

/** @param {Pick<State,"risks"|"needs">} state */
function concerns(state) {
  const risks = (state.risks || []).map(r => {
    const label = r.kind === "demoted" ? `[${r.category}] demoted from blocker by the stop rule` : r.kind;
    return [`- ${r.id} ${r.source} (${label}): ${r.text} -> ${r.action || "open"}`, r.blockerId, r.reason,
      r.evidence && "host assertion: " + r.evidence].filter(Boolean).join(" | ");
  });
  const needs = (state.needs || []).map(n => `- ${n.id} ${n.source}: ${n.text} -> ${n.how || "open"}${n.reason ? " | " + n.reason : ""}`);
  return [risks.length && "Risks\n" + risks.join("\n"), needs.length && "Needs\n" + needs.join("\n")].filter(Boolean).join("\n\n");
}

module.exports = { ADVISORY_NOTICE, SignoffError, adjudicate, answerNeeds, ledgerLine, fullLedger, limitLedger, concerns };
