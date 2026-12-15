"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
const { canonical } = require("./config-history.js");
const { resolveCarryPaths, resolveLineageDir } = require("./paths.js");
const { SignoffError, binding, unacknowledged } = require("./signoff.js");

/** @typedef {import("./consensus-loop.js").LedgerEntry} Entry */
/** @typedef {Pick<Entry,"id"|"source"|"identity"|"origin"|"category"|"description"|"action"> & {impact:import("./review-schema.js").Impact|null, reason:string|null, acknowledged?:boolean}} CarryEntry */
/** @typedef {{id:string,sessionId:string,materialHash:string,planVersion:number,decision:string,version:number,entries:CarryEntry[],needs:import("./signoff.js").Need[],risks:import("./signoff.js").Risk[],lastRound:number}} CarryRecord */

const newId = () => randomBytes(16).toString("hex");

/** @param {string} file */
function readKey(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size !== 32) throw new Error("Invalid carry key");
  return fs.readFileSync(file);
}

/** @param {string} file */
function installKey(file) {
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + "." + newId();
    fs.writeFileSync(temp, randomBytes(32), { flag: "wx", mode: 0o600 });
    try {
      // Publish a complete key without replacing a concurrent first writer's key.
      fs.linkSync(temp, file);
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw e;
    } finally { fs.unlinkSync(temp); }
  }
  return readKey(file);
}

/** @param {CarryRecord} record @param {Buffer} key */
function authenticate(record, key) {
  return createHmac("sha256", key).update(JSON.stringify(canonical(record))).digest();
}

/** @param {string} sessionId @param {import("./consensus-loop.js").LoopState} state */
function writeCarry(sessionId, state) {
  const id = newId();
  const pending = new Set(unacknowledged(state));
  const byId = new Map(state.carriedLedger?.map(e => [e.id, e]));
  for (const { id, source, identity, origin, category, description, impact, action, reason } of state.ledger || []) {
    byId.set(id, { id, source, identity, origin, category, description, impact: impact ?? null, action, reason: reason ?? null,
      ...(action === "condition" ? { acknowledged: false } : action && !pending.has(id) ? { acknowledged: true } : {}) });
  }
  const entries = [...byId.values()];
  let lastRound = Number(state.idBase || 0);
  for (const { id } of [...entries, ...(state.needs || []), ...(state.risks || [])]) {
    if (id) lastRound = Math.max(lastRound, Number(/^R(\d+)-/.exec(id)?.[1] || 0));
  }
  const needs = (state.needs || []).filter(n => !n.how || n.id && pending.has(n.id))
    .map(({ id, source, identity, origin, round, text }) => ({ id, source, identity, origin, round, text }));
  const risks = (state.risks || []).filter(r => !r.blockerId && (!r.action || pending.has(r.id)));
  const record = { version: 2, needs, risks, id, sessionId, ...binding(state), decision: state.frame?.decision ?? "", entries, lastRound };
  return store(record);
}

/** @param {CarryRecord} record */
function store(record) {
  const { dir, key } = resolveCarryPaths();
  const { id } = record;
  const mac = authenticate(record, installKey(key)).toString("hex");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify({ ...record, mac }), { flag: "wx", mode: 0o600 });
  return "carry:" + id;
}

/** @param {unknown} token @returns {CarryRecord} */
function authenticatedRecord(token) {
  if (typeof token !== "string" || !/^carry:[a-f0-9]{32}$/.test(token)) {
    throw new SignoffError("carry-invalid", "Expected a carry token");
  }
  const id = token.slice(6);
  const { dir, key } = resolveCarryPaths();
  try {
    const file = path.join(dir, id + ".json");
    if (!fs.lstatSync(file).isFile()) throw new Error();
    const { mac, ...record } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (record.id === id && typeof mac === "string" && /^[a-f0-9]{64}$/.test(mac)
      && timingSafeEqual(authenticate(record, readKey(key)), Buffer.from(mac, "hex"))) return record;
  } catch {
    throw new SignoffError("carry-invalid", "Unknown or unreadable carry record");
  }
  throw new SignoffError("carry-invalid", "Carry record failed authentication");
}

/** @param {unknown} token */
function readCarry(token) {
  const record = authenticatedRecord(token);
  if (record.version !== 2 || !Array.isArray(record.needs) || !Array.isArray(record.risks)) {
    throw new SignoffError("carry-migration-required", "Reconcile the original terminal report with its lineage record before using legacy carry");
  }
  return record;
}

/** @param {CarryRecord} record */
function openCarried(record) {
  const ledger = record.entries.filter(e => !e.action || e.action === "defer" || e.action === "condition" || !e.acknowledged)
    .map(({ id, source, identity, origin, category, description, impact }) => ({
      id, source, identity, origin: origin ?? record.sessionId + "/" + id, category, description, impact: impact ?? undefined, action: null, round: 1, carried: true, fromPeer: source !== "host",
    }));
  const needs = record.needs.map(n => ({ ...n, round: 1, origin: n.origin ?? record.sessionId + "/" + n.id }));
  const risks = record.risks.map(({ id, source, identity, origin, text, kind, category }) =>
    ({ id, source, identity, origin: origin ?? record.sessionId + "/" + id, text, kind, category, round: 1 }));
  return { ledger, needs, risks };
}

/** @param {string} token @param {any} report */
function migrateCarry(token, report) {
  const record = authenticatedRecord(token);
  const invalid = new SignoffError("carry-migration-required", "The original report and lineage must account for every finding and reviewer identity");
  if (record.version || report.carry !== token || report.loopSessionId !== record.sessionId ||
      report.materialHash !== record.materialHash || report.planVersion !== record.planVersion ||
      report.frame?.decision !== record.decision || !/^[a-f0-9]{64}$/.test(report.lineageId)) throw invalid;
  const file = path.join(resolveLineageDir(), report.lineageId, "attempts.jsonl");
  const rows = fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const attempt = rows.filter(row => row.session === record.sessionId).at(-1);
  if (!attempt?.open || attempt.status !== report.status) throw invalid;
  /** @param {Entry | import("./signoff.js").Need} item */
  function identify(item) {
    if (item.source === "host") return null;
    const round = "raisedRound" in item ? item.raisedRound : item.round;
    const matches = report.deliveries.filter((/** @type {import("./signoff.js").Delivery} */ d) =>
      d.source === item.source && d.round === round);
    if (matches.length !== 1 || !matches[0].identity || item.identity && item.identity !== matches[0].identity) throw invalid;
    return matches[0].identity;
  }
  const entries = record.entries.map(e => {
    const item = report.ledger.find((/** @type {Entry} */ row) => row.id === e.id);
    if (!item || item.carried || item.source !== e.source || item.action !== e.action ||
        item.description !== e.description || item.category !== e.category) throw invalid;
    return { ...e, identity: identify(item), acknowledged: e.action !== "condition" && !!e.acknowledged };
  });
  if (entries.length !== report.ledger.length) throw invalid;
  const pending = new Set(report.unacknowledged);
  const needs = /** @type {CarryRecord["needs"]} */ (report.needs).filter(n => !n.how).map(n => ({ ...n, identity: identify(n) }));
  const risks = /** @type {CarryRecord["risks"]} */ (report.risks).filter(r => !r.blockerId && (!r.action || pending.has(r.id)))
    .map(r => ({ ...r, identity: identify(r) }));
  const expected = [
    ...entries.filter(e => !e.action || e.action === "defer" || !e.acknowledged).map(e => ["blocker", e.id, e.description]),
    ...needs.map(n => ["need", null, n.text]), ...risks.map(r => [r.kind, null, r.text]),
  ];
  const actual = attempt.open.map((/** @type {any} */ f) => [f.kind, f.kind === "blocker" ? f.id : null, f.text]);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw invalid;
  return store({ ...record, version: 2, id: newId(), entries, needs, risks });
}

module.exports = { readCarry, writeCarry, openCarried, migrateCarry };
