"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { resolveLineageDir } = require("./paths.js");
const { lineageId } = require("./review-material.js");
const { idRound } = require("./consensus-loop.js");
const { binding, freshApproved, unacknowledged, reopen, SignoffError } = require("./signoff.js");

/** @typedef {import("./consensus-loop.js").LoopState} State */
/** @typedef {import("./consensus-loop.js").LedgerEntry} Entry */
/** @typedef {{kind:"blocker"|"need"|"risk"|"residualRisk", id?:string, text:string, category?:Entry["category"], impact?:Entry["impact"]}} Finding */
/** @typedef {{session:string, status?:string, open?:Finding[]}} Attempt */

/** @param {string} dir @param {object} row */
function append(dir, row) {
  fs.appendFileSync(path.join(dir, "attempts.jsonl"), JSON.stringify(row) + "\n", { mode: 0o600 });
}

/** @param {string} session @param {number} startedAt @param {import("./review-material.js").Material} material @param {string} decision @param {string[]} [previous] */
function register(session, startedAt, material, decision, previous = []) {
  const id = lineageId(material, decision);
  if (previous.includes(id)) return { lineageId: id, lineageIds: previous };
  const dir = path.join(resolveLineageDir(), id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  append(dir, { session, startedAt, materialHash: binding({ material }).materialHash });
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
      open.push({ kind: "blocker", id: e.id, text: e.description, category: e.category, impact: e.impact });
    }
  }
  for (const n of state.needs || []) if (!n.how) open.push({ kind: "need", text: n.text });
  for (const r of state.risks || []) {
    if (!r.blockerId && (!r.action || pending.has(r.id))) open.push({ kind: r.kind, text: r.text });
  }
  return open;
}

/** @param {State} state @param {Attempt[]} others @returns {State} */
function reconcile(state, others) {
  const imported = new Set(state.importedSessions);
  const ledger = [...(state.ledger || [])], needs = [...(state.needs || [])], risks = [...(state.risks || [])];
  const round = state.round, prefix = "R" + idRound(state) + "-";
  const carried = new Set(ledger.filter(e => e.carried).map(e => e.id));
  let b = ledger.filter(e => e.round === round && !e.carried).length;
  let n = needs.filter(e => e.round === round).length;
  let k = risks.filter(e => e.round === round).length;
  for (const { session, open } of others) {
    if (!open?.length || imported.has(session)) continue;
    const source = "lineage:" + session;
    for (const { kind, id, text, category, impact } of open) {
      if (session === state.carrySessionId && id && carried.has(id)) continue;
      imported.add(session);
      if (kind === "need") needs.push({ id: prefix + "n" + ++n, round, source, text });
      else if (kind === "risk" || kind === "residualRisk") risks.push({ id: prefix + "k" + ++k, round, source, text, kind });
      else ledger.push({ id: prefix + ++b, round, source, description: text, fromPeer: true, category: category || "ambiguity", impact, action: null, raisedRound: round });
    }
  }
  if (imported.size === (state.importedSessions?.length || 0)) {
    return { ...state, lineageReconciled: !!freshApproved(state) };
  }
  return reopen({ ...state, ledger, needs, risks, importedSessions: [...imported], lineageReconciled: false });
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

/** @param {string} session @param {State} state @param {()=>State} verify @returns {Promise<State>} */
async function finish(session, state, verify) {
  const dirs = (state.lineageIds || []).map(id => path.join(resolveLineageDir(), id)).sort();
  return withLocks(dirs, () => {
    /** @type {Map<string, Attempt>} */
    const attempts = new Map();
    let registered = dirs.length > 0;
    for (const dir of dirs) {
      let found = false;
      for (const line of fs.readFileSync(path.join(dir, "attempts.jsonl"), "utf8").split("\n")) {
        if (!line) continue;
        const row = JSON.parse(line);
        if (row.session === session) found = true;
        else if (row.status || !attempts.has(row.session)) attempts.set(row.session, row);
      }
      registered &&= found;
    }
    if (state.status === "converged") state = verify();
    const others = [...attempts.values()];
    state = { ...state, attempts: others.map(({ session, status }) => ({ session, status: status || "abandoned or running" })) };
    if (state.status === "converged") {
      if (!registered) throw new SignoffError("lineage-missing", "Cannot verify every lineage registration");
      state = reconcile(state, others);
      if (state.status === "await_adjudication") return state;
    }
    if (state.status !== "converged" && state.freshJoined) {
      const ledger = state.ledger?.map(e => e.source.startsWith("fresh:") ? { ...e, action: null } : e);
      state = { ...state, ledger };
    }
    const row = { session, endedAt: Date.now(), status: state.status, open: openFindings(state) };
    for (const dir of dirs) append(dir, row);
    return state;
  });
}

module.exports = { register, finish };
