"use strict";

const { CHECKLIST } = require("./review-schema.js");
const { binding, unacknowledged } = require("./signoff.js");

/** @typedef {import("./consensus-loop.js").ReportState} State */
/** @typedef {{source:string, openObjection:boolean, lastApproval?:{round:number, planVersion:number, materialHash:string}, challenge?:string}} VoiceState */

// Keep the previous approval for the audit trail even when it no longer clears dissent.
/** @param {State} state @returns {VoiceState[]} */
function currentVoices(state) {
  const { planVersion, materialHash } = binding(state);
  return (state.voiceStates || []).map(v => {
    const a = v.lastApproval;
    if (!a || a.planVersion !== planVersion || a.materialHash !== materialHash || a.round < (state.materialSince ?? 1)) {
      return { ...v, openObjection: true };
    }
    return v;
  });
}

/**
 * Only a new, effective approval from this source can clear an objection.
 * @param {State} state
 * @param {(r:import("./consensus-loop.js").ReviewResult,decisionMode:boolean)=>boolean} approved
 */
function recordVoices(state, approved) {
  const voices = new Map(currentVoices(state).map(v => [v.source, v]));
  const version = binding(state);
  for (const r of state.results || []) {
    const previous = voices.get(r.source);
    const approval = approved(r, true);
    voices.set(r.source, {
      source: r.source,
      openObjection: !approval || (state.needs || []).some(n => n.source === r.source && !n.how),
      lastApproval: approval ? { round: state.round, ...version } : previous?.lastApproval,
      challenge: r.challenge || previous?.challenge,
    });
  }
  return [...voices.values()];
}

/** @param {State} state */
function dissentCleared(state) {
  const voices = currentVoices(state);
  return voices.length > 0 && voices.every(v => !v.openObjection && v.lastApproval?.round === state.round)
    && (state.initialPeerNames || []).every(name => voices.some(v => v.source === name))
    && !(state.needs || []).some(n => !n.how)
    && !(state.ledger || []).some(e => !e.action)
    && !unacknowledged(state).length;
}

/** Single qualification decision for terminal replies, reports and saved sessions.
 * @param {State} state
 * @returns {{signedOff:boolean, missing:string[]}}
 */
function qualify(state) {
  const missing = [];
  const { material, dispatchMaterial, frame, ledger = [], risks = [], results = [] } = state;
  if (!material || material.files.some(f => !f.sha256) || state.changedPaths?.length || state.stopReason === "material-changed"
    || !dispatchMaterial || binding({ material: dispatchMaterial }).materialHash !== binding(state).materialHash) missing.push("material");
  if (!dissentCleared(state)) missing.push("dissent");
  if (ledger.some(e => e.condition || e.action === "condition")) missing.push("noConditions");
  if (ledger.some(e => !e.action || e.action === "defer") || risks.some(r => !r.action)) missing.push("noDeferrals");
  const complete = results.length && results.every(r => CHECKLIST.every(key => {
    const item = r.coverage?.[key];
    return item && (r.verdict !== "APPROVE" || item.status !== "could-not-check");
  }));
  if (!complete || state.initialPeerNames?.some(name => !results.some(r => r.source === name))) missing.push("coverage");
  if (!state.userRequest?.trim() || !frame?.decision?.trim() || !frame.bar?.trim() || !frame.requiredChecks?.length
    || frame.requiredChecks.some(c => !c.trim())) missing.push("frame");
  if (state.status === "stopped") missing.push("stopped-by-stop-rule");

  // No host assertion or confidence label can substitute for these future engine checks.
  missing.push("scope-signature", "independence", "lineage", "inline-delivery", "checks-evidence", "unverified-claims");
  return { signedOff: state.status === "converged" && !missing.length, missing };
}

module.exports = { qualify, recordVoices, currentVoices, dissentCleared };
