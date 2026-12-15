"use strict";

const { createHash } = require("node:crypto");
const { resolveChecks, runPayload } = require("./checks.js");
const { digest, parseAllowedSigners } = require("./attest.js");
const { scopePayload, acceptancePayload, checkPayload, currentPolicy, signerList, planBinding } = require("./signing.js");
const { CHECKLIST, validFrame } = require("./review-schema.js");
const { binding, freshApproved, unacknowledged } = require("./signoff.js");

/** @typedef {import("./consensus-loop.js").ReportState} State */
/** @typedef {{source:string, identity:string|null, openObjection:boolean, lastApproval?:{round:number, planVersion:number, materialHash:string}, challenge?:string}} VoiceState */

/** @param {unknown} model */
function normalizeIdentity(model) {
  if (typeof model !== "string") return null;
  return model.trim().toLowerCase()
    .replace(/^[^/]+\//, "")
    .replace(/^(?:(?:[a-z]{2}|apac|global|[a-z]{2}-[a-z-]+-\d+)\.[a-z][\w-]*\.|openai\.)/, "")
    .replace(/(?:-v\d+)?:\d+$/, "")
    .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "") || null;
}

/** @param {{source:string, identity?:string|null}} voice */
const voiceKey = voice => JSON.stringify([voice.source, voice.identity ?? null]);

// Keep the previous approval for the audit trail even when it no longer clears dissent.
/** @param {State} state @returns {VoiceState[]} */
function currentVoices(state) {
  const { planVersion, materialHash } = binding(state);
  return (state.voiceStates || []).map(v => {
    const a = v.lastApproval;
    if (state.workspaceMutated?.includes(v.source) || !a || a.planVersion !== planVersion || a.materialHash !== materialHash || a.round < (state.materialSince ?? 1)) {
      return { ...v, openObjection: true };
    }
    return v;
  });
}

/** Distinct known models among all voices and among those that approve the current version. @param {State} state */
function modelCounts(state) {
  const distinct = (/** @type {VoiceState[]} */ voices) => new Set(voices.map(v => normalizeIdentity(v.identity)).filter(Boolean)).size;
  const voices = currentVoices(state);
  return { known: distinct(voices), approved: distinct(voices.filter(v => !v.openObjection)), needed: Math.max(1, state.qualifyQuorum ?? 1) };
}

/**
 * Only a new, effective approval from this voice can clear an objection.
 * @param {State} state
 * @param {(r:import("./consensus-loop.js").ReviewResult,decisionMode:boolean)=>boolean} approved
 */
function recordVoices(state, approved) {
  const voices = new Map(currentVoices(state).map(v => [voiceKey(v), v]));
  const version = binding(state);
  for (const r of state.results || []) {
    if (r.isError) continue;
    const key = voiceKey(r);
    const previous = voices.get(key);
    const approval = approved(r, true);
    voices.set(key, {
      source: r.source, identity: r.identity ?? null,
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

/** @param {State} state */
function inlineDelivered(state) {
  const files = state.material?.files;
  const voters = currentVoices(state).filter(v => !v.openObjection);
  if (state.workspaceMutated?.length || !files || !voters.length || (state.round !== undefined && voters.some(v => v.lastApproval?.round !== state.round))) return false;
  const approvals = voters.map(v => ({ key: voiceKey(v), round: v.lastApproval?.round }));
  if (state.freshJoined && !voters.some(v => v.source === state.freshVoice)) return false;
  if (state.freshVoice || state.freshPass) {
    const pass = state.freshJoined ? state.freshApproval : state.freshPass;
    if (!pass || !freshApproved(state)) return false;
    approvals.push({ key: voiceKey(pass), round: pass.round });
  }
  return approvals.every(({ key, round }) => {
    const row = state.deliveries?.find(d => d.round === round && voiceKey(d) === key);
    return row && row.files.length === files.length && files.every(f => f.sha256 && row.files.some(d => d.path === f.path && d.delivered === true && d.sha256 === f.sha256));
  });
}

/** @typedef {{check:string, kind:"engine"|"manual", status:"passed"|"failed"|"not-run"|"stale"|"stale-policy"|"stale-plan"|"attested"|"needs-attestation", detail:string}} CheckStatus */

/** @param {State} state */
function evidencePolicy(state) {
  if (!state.reviewRoot || !state.policy || state.resumedFromDisk) return;
  if (!state.scopeSignature && !state.unverifiedAccepted && !state.checkRuns?.length && !state.checkAttestations) return;
  try {
    const policy = currentPolicy(state);
    if (!policy) return;
    const signers = state.signersPolicy ?? policy;
    const signersText = signerList(state.signersRoot ?? state.reviewRoot, signers);
    const entries = parseAllowedSigners(signersText);
    const fingerprints = new Set(entries.map(entry => "SHA256:" + createHash("sha256")
      .update(Buffer.from(entry.key, "base64")).digest("base64").replace(/=+$/, "")));
    const definitions = resolveChecks(state.reviewRoot, state.frame?.requiredChecks || [], policy);
    return { current: policy, commit: policy.commit, signersCommit: signers.commit, definitions, fingerprints };
  } catch { return; }
}

/** @param {import("./signing.js").Signature|undefined} signature @param {ReturnType<typeof evidencePolicy>} policy */
function authorized(signature, policy) {
  return !!policy && signature?.policyCommit === policy.signersCommit && policy.fingerprints.has(signature.keyFingerprint);
}

/** @param {State} state @param {ReturnType<typeof evidencePolicy>} policy @returns {CheckStatus[]} */
function checkStatuses(state, policy) {
  const { materialHash, planVersion } = binding(state);
  const stale = { status: /** @type {const} */ ("stale-policy"), detail: "policy changed or unavailable, restart sign-off" };
  const plan = typeof state.currentPlan === "string" ? planBinding(state) : undefined;
  /** @param {ReturnType<typeof planBinding>} entry */
  const stalePlan = entry => !plan || entry.planVersion !== plan.planVersion || entry.planHash !== plan.planHash;
  const latest = new Map(state.checkRuns?.map(run => [run.id, run]));
  return (state.frame?.requiredChecks || []).map(check => {
    if (check.startsWith("check:")) {
      const kind = "engine";
      const run = latest.get(check.slice(6));
      if (!run) return { check, kind, status: "not-run", detail: "not run" };
      if (!policy || run.policyCommit !== policy.commit || !authorized(run.signature, policy)
        || !policy.definitions.some(d => d.id === run.id && d.checksSource === run.checksSource && JSON.stringify(d.argv) === JSON.stringify(run.argv))) {
        return { check, kind, ...stale };
      }
      if (!state.material || run.materialHash !== materialHash) {
        return { check, kind, status: "stale", detail: "out of date: the material changed after it ran" };
      }
      if (stalePlan(run)) return { check, kind, status: "stale-plan", detail: "out of date: the plan changed after it ran" };
      const { material, loopSessionId, policy: pinned } = state;
      if (!pinned || !loopSessionId || !run.nonce || run.signature.digest !== digest(runPayload(
        { material, loopSessionId, policy: pinned, planVersion, currentPlan: state.currentPlan }, run, run, run.nonce))) {
        return { check, kind, status: "stale", detail: "execution authorization no longer matches" };
      }
      if (run.passed !== true) return { check, kind, status: "failed", detail: "failed: " + run.reason };
      return { check, kind, status: "passed", detail: "passed (run by the engine, " + run.durationMs + " ms, " + run.checksSource + ")" };
    }
    const kind = "manual";
    const entry = state.checkAttestations?.[check];
    if (entry?.signature && state.material && state.loopSessionId && state.lineageId) {
      if (!policy || entry.policyCommit !== policy.commit || !authorized(entry.signature, policy)) return { check, kind, ...stale };
      if (entry.materialHash !== materialHash) return { check, kind, status: "stale", detail: "out of date: the material changed after it was attested" };
      if (stalePlan(entry)) return { check, kind, status: "stale-plan", detail: "out of date: the plan changed after it was attested" };
      const { signature, evidence } = entry;
      if (evidence?.trim() && signature.digest === digest(checkPayload(state, check, evidence, materialHash, entry.tree))) {
        const key = signature.hardware ? "hardware" : "software";
        return { check, kind, status: "attested", detail: "attested by " + signature.principal + ", " + key + " key — evidence supplied by the user, not run by the engine" };
      }
    }
    return { check, kind, status: "needs-attestation", detail: "needs signed evidence" };
  });
}

/** Single qualification decision for terminal replies, reports and saved sessions.
 * @param {State} state
 */
function qualify(state) {
  const missing = [];
  const { material, dispatchMaterial, frame, ledger = [], risks = [], results = [] } = state;
  if (!material || material.files.some(f => !f.sha256) || state.changedPaths?.length || state.stopReason === "material-changed"
    || !dispatchMaterial || binding({ material: dispatchMaterial }).materialHash !== binding(state).materialHash) missing.push("material");
  if (state.droppedPaths?.length) missing.push("material-dropped");
  if (state.workspaceMutated?.length) missing.push("workspace-mutated");
  if (!dissentCleared(state)) missing.push("dissent");
  if (ledger.some(e => e.condition || e.action === "condition")) missing.push("noConditions");
  if (ledger.some(e => !e.action || e.action === "defer") || risks.some(r => !r.action)) missing.push("noDeferrals");
  const fresh = freshApproved(state) ? (state.freshJoined ? state.freshApproval : state.freshPass) : undefined;
  const reviews = fresh ? [...results, fresh] : results;
  const complete = results.length && reviews.every(r => CHECKLIST.every(key => {
    const item = r.coverage?.[key];
    return item && (r.verdict !== "APPROVE" || item.status !== "could-not-check");
  }));
  if (!complete || state.initialPeerNames?.some(name => !results.some(r => r.source === name))) missing.push("coverage");
  if (!state.userRequest?.trim() || !frame?.decision?.trim() || !frame.bar?.trim() || !frame.requiredChecks?.length
    || frame.requiredChecks.some(c => !c.trim())) missing.push("frame");
  if (state.status === "stopped") missing.push("stopped-by-stop-rule");

  if (state.resumedFromDisk) missing.push("resumed-from-disk");
  const policy = evidencePolicy(state);
  if (!state.scopeSignature || !authorized(state.scopeSignature, policy) || !material || !frame?.decisionClass || missing.includes("frame") || !state.initialMaterialHash || !state.lineageId || !state.loopSessionId
    || state.scopeSignature.digest !== digest(scopePayload(state))) missing.push("scope-signature");
  const voters = currentVoices(state).filter(v => !v.openObjection);
  const models = modelCounts(state);
  if (models.approved < models.needed) missing.push("independence");
  const approvals = voters.filter(v => state.round === undefined || v.lastApproval?.round === state.round);
  const historyFree = /** @param {{source:string}} v */ v => state.freshJoined && v.source === state.freshVoice && freshApproved(state);
  const missingIndependentFrames = approvals.filter(v => !historyFree(v) && (!v.identity || !state.independentFrames?.some(pass =>
    !("error" in pass) && pass.round === 1 && validFrame(pass.frame) && voiceKey(v) === voiceKey(pass))))
    .map(({ source, identity }) => ({ source, identity }));
  if (!approvals.length || missingIndependentFrames.length) missing.push("independent-frame");
  if (!freshApproved(state)) missing.push("fresh-pass");
  if (!state.lineageId || !state.lineageReconciled) missing.push("lineage");
  if (!inlineDelivered(state)) missing.push("inline-delivery");
  const checks = checkStatuses(state, policy);
  if (!checks.length || checks.some(c => c.status !== "passed" && c.status !== "attested")) missing.push("checks-evidence");
  if (state.unverified?.length && (!state.loopSessionId || !authorized(state.unverifiedAccepted, policy) || state.unverifiedAccepted?.digest !== digest(acceptancePayload(state)))) {
    missing.push("unverified-claims");
  }
  const result = { signedOff: state.status === "converged" && !missing.length, missing, checks, missingIndependentFrames };
  return { ...result, observation: policy && { policy: policy.current, signerCommit: policy.signersCommit,
    definitions: policy.definitions.map(({ id, argv, checksSource, minMatches, passPatterns, failPatterns }) => ({
      id, argv, checksSource, minMatches, passPatterns: passPatterns.map(p => p.source), failPatterns: failPatterns.map(p => p.source),
    })) } };
}

module.exports = { normalizeIdentity, voiceKey, modelCounts, qualify, recordVoices, currentVoices, dissentCleared };
