"use strict";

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

module.exports = { writeSummary };
