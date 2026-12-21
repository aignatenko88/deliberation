"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { writePrivate } = require("./signing.js");
const { formatDuration } = require("./display.js");
const { section } = require("./signoff-explain.js");
const { reportLine } = require("./signoff.js");

/** @param {string} text */
const line = text => text.replace(/[\r\n]+/g, " ");

/** @param {import("./consensus-loop.js").LoopState} state */
function rounds(state) {
  const rows = new Map(state.history.map(h => [h.round, h.results]));
  if (!rows.has(state.round)) rows.set(state.round, state.results || []);
  const table = ["| Round | Reviewer verdicts | Raised | Accepted | Dismissed |", "|---|---|---|---|---|"];
  for (const [round, results] of rows) {
    const votes = results.map(r => r.source + " " + (r.verdict || "no verdict"));
    for (const pass of [state.freshPass, state.freshFailure, state.freshApproval]) {
      if (pass?.round === round) votes.push(pass.source + " " + (pass.verdict || "no verdict"));
    }
    const ledger = state.ledger || [];
    const raised = ledger.filter(e => !e.carried && (e.raisedRound ?? e.round) === round).length;
    const decisions = state.history.find(h => h.round === round)?.decisions ?? ledger.filter(e => e.round === round);
    const accepted = decisions.filter(d => d.action === "accept").length;
    const dismissed = decisions.filter(d => d.action === "dismiss").length;
    table.push(`| ${round} | ${line(votes.join(", ") || "No votes").replaceAll("|", "\\|")} | ${raised} | ${accepted} | ${dismissed} |`);
  }
  return table.join("\n");
}

/**
 * @param {import("./consensus-loop.js").LoopState} state
 * @param {{spent:ReturnType<typeof import("./run-cost.js").summarizeSpent>, checks:import("./qualify.js").CheckStatus[],
 * notSignedOff:ReturnType<typeof import("./signoff-explain.js").explain>, signedOff:boolean, stopReason?:string,
 * openBlockers?:import("./consensus-loop.js").LedgerEntry[], unmetNeeds?:{source:string,text:string}[],
 * receipt?:{payloadPath:string}, persisted:boolean, sessionId?:string}} reply
 * @param {string} [sessionsDir]
 */
function writeSummary(state, reply, sessionsDir) {
  const scope = state.scope?.payloadPath;
  if (!scope) return;
  const file = path.join(path.dirname(scope), "summary.md");
  const { spent, notSignedOff, checks } = reply;
  const cost = spent.costUsd == null ? "unknown" : "$" + spent.costUsd + (spent.voices.some(v => v.unpriced) ? " (partial)" : "");
  const blockers = reply.openBlockers || [];
  const conditions = (state.ledger || []).filter(e => e.action === "condition");
  const lines = [
    "# " + line(state.frame?.decision || "Sign-off"),
    `**Outcome**: ${state.status.toUpperCase()} (${reply.signedOff ? "signed off" : "not signed off"})`,
    reply.stopReason && "Reason: " + reply.stopReason,
    section(notSignedOff, checks),
    "\n" + rounds(state) + "\n",
    "## Conditions",
    ...conditions.map(e => line(reportLine(e))),
    !conditions.length && "None",
    "## Open blockers",
    ...blockers.map(b => {
      const entry = state.ledger?.find(e => e.id === b.id) ?? b;
      return line(reportLine(entry) + (entry.action ? "" : " (host has not ruled)"));
    }),
    ...(reply.unmetNeeds || []).map(n => line("- " + n.source + " needs " + n.text)),
    !blockers.length && !reply.unmetNeeds?.length && "None",
    "## Unverified claims",
    ...(state.unverified || []).map(u => line("- " + u.source + ": " + u.text + " (" + u.reason + ")")),
    !state.unverified?.length && "None",
    "## Checks",
    ...checks.map(c => line("- " + c.check + ": " + c.status + (c.detail === c.status ? "" : " — " + c.detail))),
    `\nTime: ${formatDuration(spent.wallMs)}. Reviewer cost: ${cost}.`,
    "Scope: " + scope,
    "Receipt: " + (reply.receipt?.payloadPath || "not issued"),
    "Verifier record: " + path.join(path.dirname(scope), "record.json"),
    "Session record: " + (reply.persisted && sessionsDir ? path.join(sessionsDir, reply.sessionId + ".json") : "not saved"),
  ];
  writePrivate(file, lines.filter(Boolean).join("\n") + "\n");
  return file;
}

// Hosts refuse a tool reply of a few hundred KB, and a sign-off reply inlines whole files and the ledger.
const REPLY_CAP = 50000;
const FILEABLE = ["blindPrompt", "finalReport", "ledger", "openBlockers", "acknowledgements", "snapshots", "deliveries",
  "securityFindings", "independentFrames", "opinions", "risks", "needs", "unverified", "raised"];

/**
 * A copy of a sign-off reply whose largest content fields, while its JSON passes REPLY_CAP, are
 * written to private files in `dir` instead. Control fields stay inline; a field that cannot be
 * written stays inline. The reply itself is never changed: the server keeps it as the run's state.
 * @param {Record<string, any>} reply @param {string} dir @param {string} prefix
 * @returns {Record<string, any>}
 */
function fileLargeFields(reply, dir, prefix) {
  let size = JSON.stringify(reply).length;
  if (size <= REPLY_CAP) return reply;
  const wire = { ...reply };
  /** @type {string[]} */
  const filed = [];
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const largest = FILEABLE.filter(k => wire[k] !== undefined).sort((a, b) => JSON.stringify(wire[b]).length - JSON.stringify(wire[a]).length);
    for (const k of largest) {
      if (size <= REPLY_CAP) break;
      const value = wire[k];
      const file = path.join(dir, `${prefix}-${k}.${typeof value === "string" ? "md" : "json"}`);
      writePrivate(file, typeof value === "string" ? value : JSON.stringify(value, null, 2));
      delete wire[k];
      wire[k + "Path"] = file;
      filed.push(k);
      size = JSON.stringify(wire).length;
    }
  } catch { /* stays inline */ }
  return filed.length ? { ...wire, filed } : reply;
}

module.exports = { writeSummary, fileLargeFields, REPLY_CAP };
