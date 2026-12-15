"use strict";

const { createHash } = require("node:crypto");
const { parseStructuredReview, validFrame, CHECKLIST } = require("./review-schema.js");

/** @typedef {Record<string, any>} Row */
/** @typedef {(payload:object, signature:any)=>boolean} Verify */
/** @param {string} text */
const hash = text => createHash("sha256").update(text).digest("hex");
/** @param {unknown} value */
const snapshot = value => hash(JSON.stringify(value ?? null));
/** @param {any} value @returns {string} */
function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}
/** @param {unknown} a @param {unknown} b */
const same = (a, b) => canonical(a) === canonical(b);
/** @param {Row} a @param {Row} b */
const voice = (a, b) => a.source === b.source && a.identity === b.identity;
/** @param {Row} row */
const provider = row => row.source.replace(/^fresh:/, "");

/** @param {Row} state @param {Row} report */
function buildRecord(state, report) {
  const { frame, userRequest, round, status, hostVerdict, initialMaterial, material, dispatchMaterial,
    originalPanel, freshVoice, policy, signersPolicy, lineageId, lineageIds, scopeSignature, unverifiedAccepted,
    ledger = [], risks = [], needs = [], acknowledgements = [], deliveries = [], checkRuns = [],
    checkAttestations = {}, lineageScans = [], unverified = [], workspaceMutated = [], failures = [] } = state;
  const plans = [...state.history.map((/** @type {Row} */ h) => h.plan), state.currentPlan];
  let version = 1;
  const frames = state.frameFacts || [];
  const evidence = report.observation;
  return JSON.parse(JSON.stringify({
    recordVersion: 1, sessionId: state.loopSessionId, status, round, hostVerdict, resumedFromDisk: !!state.resumedFromDisk,
    frame, userRequest, decisionClass: frame?.decisionClass, initialMaterial, material, dispatchMaterial,
    planVersion: state.planVersion, planHash: hash(state.currentPlan),
    plans: plans.map((text, i) => {
      if (i && plans[i - 1] !== text) version++;
      return { text, planHash: hash(text), planVersion: version };
    }),
    originalPanel, freshVoice, quorum: state.qualifyQuorum, floor: state.quorumFloor, failures,
    replies: [...frames, ...(state.replies || [])], deliveries, workspaceMutated,
    raised: state.raised ?? [], ledger, risks, needs, acknowledgements, unverified, lineageId, lineageIds, lineageScans,
    policy, signersPolicy, observedPolicy: evidence?.policy, signerCommit: evidence?.signerCommit,
    definitions: evidence?.definitions, scopeSignature, unverifiedAccepted, checkRuns, checkAttestations,
    claimed: { signedOff: report.signedOff, missing: report.missing },
  }));
}

/** @param {Row} r */
function model(r) {
  if (typeof r.reportedIdentity !== "string") return null;
  const name = r.reportedIdentity.trim().toLowerCase().replace(/^[^/]+\//, "")
    .replace(/^(?:(?:[a-z]{2}|apac|global|[a-z]{2}-[a-z-]+-\d+)\.[a-z][\w-]*\.|openai\.)/, "");
  return name.replace(/(?:-v\d+)?:\d+$/, "").replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "") || null;
}

/** @param {Row} r */
function approval(r) {
  if (r.structured !== true || r.isError !== false || r.invalidReply || r.errorKind || r.refused || r.truncated || r.workspaceMutated) return false;
  const parsed = parseStructuredReview(JSON.stringify(r.reply), "signoff");
  return parsed?.verdict === "APPROVE" && parsed.frame?.ok && !parsed.criticalIssues.length && !parsed.needs.length
    && CHECKLIST.every(k => parsed.coverage?.[k].status !== "could-not-check");
}

/** @param {Row} record @param {Row[]} votes */
function materialMatches(record, votes) {
  const { material, dispatchMaterial, initialMaterial, workspaceMutated, deliveries } = record;
  const files = /** @type {Row[]} */ (material.files);
  const paths = new Set(files.map(f => f.path));
  if (workspaceMutated.length || paths.size !== files.length || snapshot(material) !== snapshot(dispatchMaterial)
    || files.some(f => !/^[a-f0-9]{64}$/.test(f.sha256))) return false;
  const seen = new Set();
  for (const m of [initialMaterial, ...record.replies.filter((/** @type {Row} */ r) => r.kind === "review").map((/** @type {Row} */ r) => r.material)]) {
    const next = new Set(m.files.map((/** @type {Row} */ f) => f.path));
    for (const path of seen) if (!next.has(path)) return false;
    for (const path of next) seen.add(path);
  }
  return votes.every(v => {
    const rows = deliveries.filter((/** @type {Row} */ d) => d.round === v.round && voice(d, v));
    return snapshot(v.material) === snapshot(material) && rows.length === 1 && rows[0].files.length === files.length
      && files.every(f => rows[0].files.some((/** @type {Row} */ d) => d.path === f.path && d.sha256 === f.sha256 && d.delivered === true));
  });
}

/** @param {Row} record @param {Row[]} votes */
function planMatches(record, votes) {
  const { plans, planHash, planVersion } = record;
  let version = 1;
  for (const [i, plan] of plans.entries()) {
    if (i && plans[i - 1].text !== plan.text) version++;
    if (plan.planVersion !== version || hash(plan.text) !== plan.planHash) return false;
  }
  return version === planVersion && plans.at(-1).planHash === planHash
    && votes.every(v => v.planVersion === version && v.planHash === planHash);
}

/** @param {Row} record @param {Row[]} reviews */
function findings(record, reviews) {
  const { ledger, risks, needs } = record;
  if ([ledger, risks, needs].some(list => new Set(list.map((/** @type {Row} */ e) => e.id)).size !== list.length)) return false;
  if (!ledger.every((/** @type {Row} */ e) => !e.condition && ["accept", "dismiss"].includes(e.action))
    || !needs.every((/** @type {Row} */ n) => ["supplied", "unnecessary"].includes(n.how))
    || !risks.every((/** @type {Row} */ r) => ["noted", "duplicate", "blocker"].includes(r.action)
      && (r.action !== "duplicate" || risks.some((/** @type {Row} */ t) => t.id === r.of && t.action === "noted"))
      && (!r.blockerId && r.action !== "blocker" || ledger.some((/** @type {Row} */ b) => b.id === r.blockerId && voice(b, r))))) return false;
  const remaining = new Set([...ledger, ...risks, ...needs]);
  for (const f of record.raised) {
    if (![...remaining].some(e => e.id === f.id && voice(e, f) && (e.raisedRound ?? e.round) === f.round
      && (e.text === f.text || e.description === f.text || e.description?.startsWith(f.text + "\n")))) return false;
  }
  for (const r of reviews) {
    if (r.isError || r.invalidReply) continue;
    const parsed = parseStructuredReview(JSON.stringify(r.reply), "signoff");
    if (!parsed) return false;
    /** @param {Row[]} list @param {string} text @param {string} [kind] */
    function consume(list, text, kind) {
      const entry = list.find(e => remaining.has(e) && voice(e, r) && (e.raisedRound ?? e.round) === r.round
        && e.kind === kind && (e.text === text || e.description === text || e.description?.startsWith(text + "\n")));
      return entry && remaining.delete(entry);
    }
    if (parsed.criticalIssues.some(b => !consume(ledger, b.description) && !consume(ledger, b.description.replace(/^CONDITION: /, "")))
      || parsed.frame?.ok === false && !consume(ledger, "Frame: " + parsed.frame.reason)
      || parsed.riskNotes?.some(t => !consume(risks, t, "risk")) || parsed.residualRisks?.some(t => !consume(risks, t, "residualRisk"))
      || parsed.needs.some(t => !consume(needs, t))) return false;
  }
  return true;
}

/** @param {Row} record @param {Row[]} panel @param {Row[]} reviews */
function acknowledged(record, panel, reviews) {
  const { ledger, risks, needs, acknowledgements, planVersion, material } = record;
  const materialHash = snapshot(material);
  const changed = reviews.filter(r => snapshot(r.material) !== materialHash).at(-1)?.round ?? 0;
  for (const e of [...ledger, ...risks, ...needs]) {
    if (e.source !== "host" && !panel.some(v => v.source === provider(e) && v.identity === e.identity)) return false;
    if (e.how || e.blockerId) continue;
    if (reviews.some(r => r.round > e.round && r.reply?.settled.some((/** @type {Row} */ a) => a.id === e.id && !a.agree))) return false;
    for (const v of panel) {
      if (e.action === "duplicate" && provider(e) !== v.source) continue;
      if (!acknowledgements.some((/** @type {Row} */ a) => voice(a, v) && a.id === e.id && a.agree === true
        && a.round > Math.max(e.round, changed) && a.materialHash === materialHash && a.planVersion === planVersion
        && reviews.some(r => r.kind === "review" && r.round === a.round && voice(r, a) && !r.invalidReply && !r.isError
          && r.planVersion === planVersion && snapshot(r.material) === materialHash
          && r.reply.settled.some((/** @type {Row} */ s) => s.id === e.id && s.agree && s.reason === a.reason)))) return false;
    }
  }
  return true;
}

/** @param {Row} record @param {Row[]} votes */
function claims(record, votes) {
  const list = new Map();
  /** @param {string} text @param {string} source @param {string} reason */
  function add(text, source, reason) {
    const item = { text, source, reason };
    list.set(canonical(item), item);
  }
  for (const p of record.frame.premises) add(p, "frame", "premise");
  for (const r of votes) {
    const originals = [];
    for (const a of r.assumptions) {
      if (a.critical && !a.evidence.some((/** @type {Row} */ e) => e.matched === true)) add(a.text, r.source, "critical assumption without matched evidence");
      const evidence = [];
      for (const { path, quote, matched } of a.evidence) {
        evidence.push({ path, quote });
        if (!matched) add("quote not found in " + path, r.source, "unmatched evidence");
      }
      originals.push({ ...a, evidence });
    }
    if (!same(originals, r.reply.assumptions)) return false;
  }
  return same([...list.values()], record.unverified);
}

/** @param {Row} record */
function lineage(record) {
  const { lineageScans, lineageIds, lineageId, ledger, needs, risks, sessionId } = record;
  const last = lineageScans.at(-1);
  if (!last || last.round !== record.round || !lineageIds.includes(lineageId) || !same(last.registrations, [...lineageIds].sort())) return false;
  for (const scan of lineageScans) for (const attempt of scan.attempts) for (const f of attempt.open || []) {
    const origin = f.origin ?? attempt.session + "/" + f.id;
    const entries = f.kind === "blocker" ? ledger : f.kind === "need" ? needs : risks;
    if (!entries.some((/** @type {Row} */ e) => (e.origin ?? sessionId + "/" + e.id) === origin && voice(e, f)
      && (e.text === f.text || e.description === f.text || e.description?.startsWith(f.text + "\n")))) return false;
  }
  return true;
}

/** @param {Row} record @param {string} check @param {(payload:Row, sig:Row)=>boolean} signed */
function checkPassed(record, check, signed) {
  const { sessionId, planVersion, planHash, material, policy, lineageId, checkRuns, checkAttestations } = record;
  const materialHash = snapshot(material), policyCommit = policy.commit;
  const common = { version: 1, sessionId, policyCommit, materialHash, planVersion, planHash };
  const engine = check.startsWith("check:");
  const id = check.slice(6);
  const entry = engine ? checkRuns.filter((/** @type {Row} */ r) => r.id === id).at(-1) : checkAttestations[check];
  if (!entry || entry.policyCommit !== policyCommit || entry.materialHash !== materialHash || entry.planVersion !== planVersion
    || entry.planHash !== planHash || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.tree)) return false;
  const { signature, tree, evidence, argv, prefix, dependencies, nonce, checksSource } = entry;
  if (!engine) return !!evidence?.trim() && [...evidence].length <= 8000 && signed({ ...common, kind: "check-evidence", check, evidence, tree, lineageId }, signature);
  const definition = record.definitions.find((/** @type {Row} */ d) => d.id === id);
  return definition && definition.checksSource === checksSource && same(definition.argv, argv)
    && entry.failHit === -1 && entry.matchCounts.length === definition.passPatterns.length && definition.passPatterns.length > 0
    && entry.matchCounts.every((/** @type {number} */ n) => Number.isInteger(n) && n >= definition.minMatches)
    && entry.exportMatches === true && entry.afterHash === materialHash
    && entry.executedTree === tree && entry.passed === true && entry.exitCode === 0 && entry.reason === null && entry.signal === null && entry.timedOut === false
    && !!nonce
    && signed({ ...common, kind: "check-run", check: id, argv, tree, prefix, dependencies, nonce, policy, head: material.diff?.head ?? material.gitHead }, signature);
}

/** @param {Row} record @param {{verifySignature:Verify}} options */
function verifyRecord(record, { verifySignature }) {
  /** @type {{invariant:string,detail:string}[]} */
  const violations = [];
  /** @param {string} invariant @param {string} detail @param {()=>unknown} test */
  function requireFact(invariant, detail, test) {
    try { if (test()) return; } catch { /* malformed facts fail closed */ }
    violations.push({ invariant, detail });
  }
  requireFact("I1", "expected a live converged version 1 run", () => record.recordVersion === 1
    && record.resumedFromDisk === false && record.status === "converged" && record.round > 0 && record.hostVerdict.verdict === "APPROVE");
  const rows = /** @type {Row[]} */ (Array.isArray(record?.replies) ? record.replies.filter(Boolean) : []);
  const reviews = rows.filter(r => r.kind === "review");
  const panel = reviews.filter(r => r.round === record.round);
  const fresh = rows.filter(r => r.kind === "fresh");
  const pass = fresh.at(-1);
  const votes = pass ? [...panel, pass] : panel;
  const objection = fresh.find(r => r.reply && (r.reply.verdict !== "APPROVE" || r.reply.blockers?.length
    || !r.reply.frame?.ok || r.reply.needs?.length || r.reply.residualRisks?.length
    || Array.isArray(r.reply.notes) && r.reply.notes.some((/** @type {Row} */ n) => n?.kind === "risk")));
  requireFact("I2", "dispatch, delivery or final material differs", () => materialMatches(record, votes));
  requireFact("I3", "approval does not cover the final plan", () => planMatches(record, votes));
  requireFact("I4", "panel approval, identity or coverage incomplete", () => panel.length >= Math.max(1, record.floor)
    && panel.every(approval) && new Set(panel.map(r => r.source)).size === panel.length
    && record.originalPanel.length && record.originalPanel.every((/** @type {string} */ s) => panel.some(r => r.source === s))
    && reviews.every(r => r.round <= record.round && (r.isError || model(r) === r.identity && panel.some(v => voice(v, r))))
    && !record.failures.some((/** @type {Row} */ f) => f.reason === "voice-dropped"));
  requireFact("I5", "finding lost, conditional, deferred or unanswered", () => findings(record, [...reviews, ...fresh]));
  requireFact("I6", "ruling lacks a matching acknowledgement", () => acknowledged(record, panel, reviews));
  requireFact("I7", "too few distinct approving models", () => new Set(panel.map(model).filter(Boolean)).size >= Math.max(1, record.quorum));
  requireFact("I8", "independent round-one frame missing", () => panel.length && panel.every(v => v.identity &&
    (objection && v.source === record.freshVoice || rows.some(r => r.kind === "frame" && r.round === 1 && r.history === false && model(r) === r.identity && voice(r, v) && !r.error && validFrame(r.frame)))));
  requireFact("I9", "clean history-free fresh approval missing", () => pass && pass.round <= record.round && pass.source === "fresh:" + record.freshVoice
    && pass.history === false && model(pass) === pass.identity && approval(pass) && !pass.reply.settled.length && !pass.reply.residualRisks.length
    && !pass.reply.notes.some((/** @type {Row} */ n) => n.kind === "risk")
    && fresh.every(r => r.history === false && r.source === pass.source && !r.isError && !r.invalidReply)
    && (!objection || pass.round > objection.round && panel.some(v => v.source === record.freshVoice && v.identity === objection.identity)));
  /** @param {Row} payload @param {Row} sig */
  function signed(payload, sig) {
    return !!sig?.armor && !!sig.principal && !!sig.policyCommit && sig.policyCommit === (record.signersPolicy ?? record.policy).commit && sig.policyCommit === record.signerCommit
      && same(record.policy, record.observedPolicy) && same(payload, sig.payload) && hash(canonical(payload)) === sig.digest
      && verifySignature(payload, sig) === true;
  }
  requireFact("I10", "scope or pinned signer policy invalid", () => {
    const { sessionId, userRequest, decisionClass, lineageId, frame, material, initialMaterial } = record;
    const { decision, bar, outOfScope, requiredChecks, premises } = frame;
    const paths = material.files.map((/** @type {Row} */ f) => f.path).sort();
    return [sessionId, userRequest, decision, bar, decisionClass, lineageId, ...requiredChecks].every(s => s.trim())
      && frame.decisionClass === decisionClass && signed({ version: 1, kind: "scope", sessionId, userRequest, decisionClass, decision,
        bar, ...(outOfScope ? { outOfScope } : {}), requiredChecks, premises, paths, materialHash: snapshot(initialMaterial), lineageId }, record.scopeSignature);
  });
  requireFact("I11", "required check missing, stale or failed", () => record.frame.requiredChecks.length
    && record.frame.requiredChecks.every((/** @type {string} */ c) => checkPassed(record, c, signed)));
  requireFact("I12", "unverified claims differ or lack acceptance", () => claims(record, votes) && (!record.unverified.length
    || signed({ kind: "unverified-acceptance", version: 1, sessionId: record.sessionId, unverifiedDigest: hash(canonical(record.unverified)),
      items: record.unverified.map((/** @type {Row} */ u) => u.text) }, record.unverifiedAccepted)));
  requireFact("I13", "lineage registration or imported finding missing", () => lineage(record));
  return { signedOff: !violations.length, violations };
}

module.exports = { buildRecord, verifyRecord };
