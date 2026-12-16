// @ts-check
"use strict";
/**
 * Open findings of advisory consensus runs that have not ended, so that a server restart or the
 * idle limit does not lose them. Used only while `sessions.persist` is on. One private file per
 * run, removed when the run ends. Best effort: a failed read or write never stops a run.
 */
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { scrubSecrets } = require("./sessions.js");
const { DEFAULT_TTL_MS } = require("./loop-store.js");

const ID_RE = /^[a-z0-9-]{8,64}$/i;

/** @param {number} pid */
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return /** @type {any} */ (e).code === "EPERM"; }
}

/** The decision within one checkout. @param {string} root @param {string} decision */
const keyOf = (root, decision) => createHash("sha256").update(path.resolve(root) + "\0" + decision.replace(/\s+/g, " ").trim().toLowerCase()).digest("hex");

/** @param {string} dir @returns {{file:string, mtimeMs:number, row:any}[]} newest first */
function read(dir) {
  /** @type {{file:string, mtimeMs:number, row:any}[]} */ const rows = [];
  let names;
  try { names = fs.readdirSync(dir); } catch { return rows; }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const row = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof row.key === "string" && typeof row.carry === "string") rows.push({ file, mtimeMs: fs.statSync(file).mtimeMs, row });
    } catch { /* removed or damaged */ }
  }
  return rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * @param {string} dir
 * @param {{session:string, key:string, round:number, open:number, carry:string, plan?:string, answered?:boolean, pid?:number}} run
 * @param {{maxRecords:number, maxAgeDays:number}} limits  those of `sessions`, -1 for none
 */
function save(dir, run, limits) {
  if (!ID_RE.test(run.session)) return;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, run.session + ".json");
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, ...run, at: Date.now(), carry: scrubSecrets(run.carry), plan: scrubSecrets(run.plan || "") }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    const oldest = limits.maxAgeDays === -1 ? 0 : Date.now() - limits.maxAgeDays * 86_400_000;
    read(dir).forEach(({ file: f, mtimeMs }, i) => {
      if (mtimeMs < oldest || (limits.maxRecords !== -1 && i >= limits.maxRecords)) fs.rmSync(f, { force: true });
    });
  } catch { /* best effort */ }
}

/**
 * The newest run on this decision that stopped before it ended. A run that its server still holds is not one.
 * @param {string} dir @param {string} key @param {(session:string) => boolean} held  whether this server holds a run
 * @returns {{session:string, at:number, round:number, open:number, carry:string, plan:string, answered:boolean}|null}
 */
function find(dir, key, held) {
  const hit = read(dir).find(({ row }) => row.key === key && row.open > 0
    && !(row.pid === process.pid ? held(row.session) : Date.now() - row.at < DEFAULT_TTL_MS && alive(row.pid)));
  return hit ? { session: hit.row.session, at: hit.row.at, round: hit.row.round, open: hit.row.open, carry: hit.row.carry, plan: String(hit.row.plan || ""), answered: hit.row.answered !== false } : null;
}

/** Forget a run. @param {string} dir @param {string} session */
function clear(dir, session) {
  if (ID_RE.test(session)) try { fs.rmSync(path.join(dir, session + ".json"), { force: true }); } catch { /* best effort */ }
}

module.exports = { keyOf, save, find, clear };
