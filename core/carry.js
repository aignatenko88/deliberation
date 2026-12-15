"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
const { canonical } = require("./config-history.js");
const { resolveCarryPaths } = require("./paths.js");
const { SignoffError, binding, unacknowledged } = require("./signoff.js");

/** @typedef {import("./consensus-loop.js").LedgerEntry} Entry */
/** @typedef {Pick<Entry,"id"|"source"|"category"|"description"|"action"> & {impact:import("./review-schema.js").Impact|null, reason:string|null, acknowledged?:boolean}} CarryEntry */
/** @typedef {{id:string,sessionId:string,materialHash:string,planVersion:number,decision:string,entries:CarryEntry[],lastRound:number}} CarryRecord */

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
  const { dir, key } = resolveCarryPaths();
  const id = newId();
  const pending = new Set(unacknowledged(state));
  const byId = new Map(state.carriedLedger?.map(e => [e.id, e]));
  for (const { id, source, category, description, impact, action, reason } of state.ledger || []) {
    byId.set(id, { id, source, category, description, impact: impact ?? null, action, reason: reason ?? null,
      ...(action && !pending.has(id) ? { acknowledged: true } : {}) });
  }
  const entries = [...byId.values()];
  let lastRound = Number(state.idBase || 0);
  for (const { id } of [...entries, ...(state.needs || []), ...(state.risks || [])]) {
    if (id) lastRound = Math.max(lastRound, Number(/^R(\d+)-/.exec(id)?.[1] || 0));
  }
  const record = { id, sessionId, ...binding(state), decision: state.frame?.decision ?? "", entries, lastRound };
  const mac = authenticate(record, installKey(key)).toString("hex");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify({ ...record, mac }), { flag: "wx", mode: 0o600 });
  return "carry:" + id;
}

/** @param {unknown} token @returns {CarryRecord} */
function readCarry(token) {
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

/** @param {CarryRecord} record @returns {Entry[]} */
function openCarried(record) {
  return record.entries.filter(e => !e.action || e.action === "defer" || !e.acknowledged)
    .map(({ id, source, category, description, impact }) => ({
      id, source, category, description, impact: impact ?? undefined, action: null, round: 1, carried: true, fromPeer: source !== "host",
    }));
}

module.exports = { readCarry, writeCarry, openCarried };
