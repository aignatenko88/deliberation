"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { resolveLineageDir } = require("./paths.js");
const { readCarry, writeCarry } = require("./carry.js");
const { lineageId } = require("./review-material.js");
const { idRound } = require("./consensus-loop.js");
const { binding, freshApproved, unacknowledged, reopen, SignoffError } = require("./signoff.js");

/** @typedef {import("./consensus-loop.js").LoopState} State */
/** @typedef {import("./consensus-loop.js").LedgerEntry} Entry */
/** @typedef {{kind:"blocker"|"need"|"risk"|"residualRisk", id?:string, source:string, identity?:string|null, origin?:string, text:string, category?:Entry["category"], impact?:Entry["impact"]}} Finding */
/** @typedef {{session:string, status?:string, open?:Finding[]}} Attempt */

/** @param {string} dir @param {object} row */
function append(dir, row) {
  fs.appendFileSync(path.join(dir, "attempts.jsonl"), JSON.stringify(row) + "\n", { mode: 0o600 });
}

/** @param {string} id @returns {{followUpNotice?:string, followUpOf?:{sessionId:string, endedAt:number, outcome:string, openFindings:number, carry:string}}} */
function followUp(id) {
  const file = path.join(resolveLineageDir(), id, "attempts.jsonl");
  if (!fs.existsSync(file)) return {};
  const legacy = { followUpNotice: "An earlier review has no usable local token. Check its original report before continuing." };
  try {
    const attempts = new Map();
    let skipped = false;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); }
      catch { skipped = true; continue; }
      if (!row?.session) { skipped = true; continue; }
      if (!row.status && row.startedAt != null) continue;
      if (!["converged", "stopped", "unresolved"].includes(row.status) || !Number.isFinite(row.endedAt) || !Array.isArray(row.open)) {
        skipped = true;
        continue;
      }
      if (!Object.hasOwn(row, "carry")) skipped = true;
      attempts.set(row.session, row);
    }
    const candidates = [...attempts.values()].filter(r => r.carry || r.open.length).sort((a, b) => b.endedAt - a.endedAt);
    if (!candidates.length) return skipped ? legacy : {};
    const { session: sessionId, endedAt, status: outcome, open, carry } = candidates[0];
    if (candidates[1]?.endedAt === endedAt) return { followUpNotice: "Two earlier reviews ended together. Choose the earlier report to continue and pass its carry token." };
    const record = readCarry(carry);
    if (record.sessionId !== sessionId) return legacy;
    return { followUpOf: { sessionId, endedAt, outcome, openFindings: open.length, carry },
      followUpNotice: `Earlier review ${sessionId} ended ${outcome} with ${open.length} open findings. Use continue: true to bring its findings forward or continue: false to start fresh.` };
  } catch { return legacy; }
}

/** @param {string} session @param {number} startedAt @param {import("./review-material.js").Material} material @param {string} decision @param {ReturnType<typeof import("./review-material.js").projectIdentity>} project @param {string[]} [previous] @param {boolean} [freshStart] */
function register(session, startedAt, material, decision, project, previous = [], freshStart = false) {
  const id = lineageId(material, decision, project);
  if (previous.includes(id)) return { lineageId: id, lineageIds: previous };
  const dir = path.join(resolveLineageDir(), id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  append(dir, { session, startedAt, ...(freshStart ? { continue: false } : {}), materialHash: binding({ material }).materialHash });
  return { lineageId: id, lineageIds: [...previous, id] };
}

/** @param {string} file */
async function acquire(file) {
  const until = Date.now() + 10000;
  for (;;) {
    try {
      return fs.openSync(file, "wx", 0o600);
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw e;
    }
    try {
      if (Date.now() - fs.lstatSync(file).mtimeMs > 60000) {
        fs.unlinkSync(file);
        continue;
      }
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") continue;
      throw e;
    }
    if (Date.now() >= until) throw new SignoffError("lineage-locked", "Timed out waiting for the lineage lock");
    await delay(40);
  }
}

/** @param {State} state @returns {Finding[]} */
function openFindings(state) {
  /** @type {Finding[]} */
  const open = [];
  const pending = new Set(unacknowledged(state));
  for (const e of state.ledger || []) {
    if (!e.action || e.action === "defer" || e.action === "condition" || pending.has(e.id)) {
      open.push({ kind: "blocker", id: e.id, source: e.source, identity: e.identity, origin: e.origin, text: e.description, category: e.category, impact: e.impact });
    }
  }
  for (const n of state.needs || []) if (!n.how || n.id && pending.has(n.id)) open.push({ kind: "need", id: n.id, source: n.source, identity: n.identity, origin: n.origin, text: n.text });
  for (const r of state.risks || []) {
    if (!r.blockerId && (!r.action || pending.has(r.id))) open.push({ kind: r.kind, id: r.id, source: r.source, identity: r.identity, origin: r.origin, text: r.text });
  }
  return open;
}

/** @param {State} state @param {Attempt[]} others @returns {State} */
function reconcile(state, others) {
  const ledger = [...(state.ledger || [])], needs = [...(state.needs || [])], risks = [...(state.risks || [])];
  const round = state.round, prefix = "R" + idRound(state) + "-";
  const seen = new Set([...ledger, ...needs, ...risks].map(e =>
    JSON.stringify([e.origin ?? state.loopSessionId + "/" + e.id, "description" in e ? e.description : e.text])));
  const previous = seen.size;
  let b = ledger.filter(e => e.round === round && !e.carried).length;
  let n = needs.filter(e => e.round === round).length;
  let k = risks.filter(e => e.round === round).length;
  for (const { session, open } of others) {
    for (const finding of open || []) {
      const { kind, id, text, category, impact, source, identity } = finding;
      if (!source && session === state.carrySessionId) continue;
      if (!source || !id) throw new SignoffError("lineage-migration-required", "Reconcile legacy findings with the original report");
      const origin = finding.origin ?? session + "/" + id;
      const key = JSON.stringify([origin, text]);
      if (seen.has(key)) continue;
      seen.add(key);
      const point = { round, source, identity, origin };
      if (kind === "need") needs.push({ id: prefix + "n" + ++n, ...point, text });
      else if (kind === "risk" || kind === "residualRisk") risks.push({ id: prefix + "k" + ++k, ...point, text, kind });
      else ledger.push({ id: prefix + ++b, ...point, description: text, fromPeer: source !== "host", category: category || "ambiguity", impact, action: null, raisedRound: round });
    }
  }
  if (seen.size === previous) {
    return { ...state, lineageReconciled: !!freshApproved(state) };
  }
  return reopen({ ...state, ledger, needs, risks, lineageReconciled: false });
}

/** @param {string[]} dirs @param {()=>State} run @param {number} [index] @returns {Promise<State>} */
async function withLocks(dirs, run, index = 0) {
  if (index === dirs.length) return run();
  const lock = path.join(dirs[index], "lock");
  const fd = await acquire(lock);
  try {
    return await withLocks(dirs, run, index + 1);
  } finally {
    try {
      const current = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (current?.ino === fs.fstatSync(fd).ino) fs.unlinkSync(lock);
    } finally { fs.closeSync(fd); }
  }
}

/** @param {State} state */
function directories(state) {
  return (state.lineageIds || []).map(id => path.join(resolveLineageDir(), id)).sort();
}

/** @param {string} dir @param {string} session */
function checkpointPath(dir, session) {
  if (!/^[a-zA-Z0-9-]+$/.test(session)) throw new SignoffError("lineage-invalid", "Invalid session id");
  return path.join(dir, session + ".open.json");
}

/** @param {string[]} dirs @param {string} session @param {State} state */
function saveOpen(dirs, session, state) {
  const open = openFindings(state);
  for (const dir of dirs) {
    const file = checkpointPath(dir, session);
    if (!open.length) {
      fs.rmSync(file, { force: true });
      continue;
    }
    const tmp = file + "." + require("node:crypto").randomUUID();
    fs.writeFileSync(tmp, JSON.stringify(open), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  }
}

/** @param {string} session @param {State} state */
function checkpoint(session, state) {
  const dirs = directories(state);
  return withLocks(dirs, () => {
    saveOpen(dirs, session, state);
    return state;
  });
}

/** @param {string} session @param {State} state @param {()=>State} verify @param {(result:State)=>void} [onResult] @param {boolean} [refresh] @returns {Promise<State>} */
async function finish(session, state, verify, onResult, refresh = false) {
  const dirs = directories(state);
  return withLocks(dirs, () => {
    /** @type {Map<string, Attempt>} */
    const attempts = new Map();
    const registrations = [];
    for (const dir of dirs) {
      let found = false;
      for (const line of fs.readFileSync(path.join(dir, "attempts.jsonl"), "utf8").split("\n")) {
        if (!line) continue;
        const row = JSON.parse(line);
        if (row.session === session) found = true;
        else if (row.status || !attempts.has(row.session)) attempts.set(row.session, row);
      }
      if (found) registrations.push(path.basename(dir));
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".open.json")) continue;
        const other = name.slice(0, -".open.json".length);
        if (other === session) continue;
        const open = JSON.parse(fs.readFileSync(checkpointPath(dir, other), "utf8"));
        attempts.set(other, { session: other, open });
      }
    }
    if (state.status === "converged") state = verify();
    const others = [...attempts.values()];
    state = { ...state, attempts: others.map(({ session, status }) => ({ session, status: status || "abandoned or running" })) };
    if (state.status === "converged") {
      if (!dirs.length || registrations.length !== dirs.length) throw new SignoffError("lineage-missing", "Cannot verify every lineage registration");
      state = reconcile({ ...state, lineageScans: [...(state.lineageScans || []), { round: state.round, registrations, attempts: others }] }, others);
    }
    if (state.status === "await_adjudication") {
      saveOpen(dirs, session, state);
    } else if (!refresh || state.status !== "converged") {
      if (state.status !== "converged" && state.freshJoined) {
        const ledger = state.ledger?.map(e => e.source.startsWith("fresh:") ? { ...e, action: null } : e);
        state = { ...state, ledger };
      }
      const open = openFindings(state);
      const carry = writeCarry(session, state);
      state = { ...state, terminalCarry: carry };
      const findings = open.length || state.ledger?.length || state.carriedLedger?.length;
      const row = { session, endedAt: Date.now(), status: state.status, open, carry: findings ? carry : null };
      for (const dir of dirs) {
        append(dir, row);
        fs.rmSync(checkpointPath(dir, session), { force: true });
      }
    }
    onResult?.(state);
    return state;
  });
}

module.exports = { followUp, register, checkpoint, finish };
