"use strict";

const { stepText, panelLabel, voiceLabel, quantity, duration, timeSpan } = require("./run-cost.js");
const { effectiveVerdict } = require("./consensus-loop.js");

const WIDTH = 84;
const LABEL = 10;

/** One line of plain text that cannot end the code block around the card. @param {unknown} text @param {number} [max] */
function plain(text, max = Infinity) {
  const line = String(text ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/`/g, "'").replace(/ {2,}/g, " ").trim();
  const points = Array.from(line);
  return points.length <= max ? line : points.slice(0, max - 1).join("").trimEnd() + "…";
}

/** A row: mark, label and text, with the text wrapped under itself. @param {string} mark @param {string} label @param {string} text */
function row(mark, label, text) {
  const lines = [""];
  for (const word of plain(text).split(" ")) {
    const last = lines[lines.length - 1];
    if (last && last.length + word.length + 1 > WIDTH - LABEL - 6) lines.push(word);
    else lines[lines.length - 1] = last ? last + " " + word : word;
  }
  return lines.map((line, i) => (i ? " ".repeat(LABEL + 6) : `  ${mark} ${label.padEnd(LABEL)}  `) + line);
}

/** What each reviewer said in a round and what the host ruled. @param {any} state @param {{round:number, results:any[]}} record */
function roundText(state, { round, results }) {
  const said = results.map((r) => {
    const name = voiceLabel(r.source), found = r.criticalIssues?.length ?? 0, verdict = r.isError ? null : effectiveVerdict(r);
    if (r.isError) return `${name} did not answer`;
    if (r.invalidReply) return `${name} sent no valid review`;
    if (verdict === "APPROVE" && r.structured !== false) return found ? `${name} approved on ${quantity(found, "condition")}` : `${name} approved`;
    return found ? `${name} found ${quantity(found, "problem")}` : `${name} did not approve`;
  });
  const ruled = (state.ledger || []).filter((/** @type {any} */ e) => e.round === round && e.source !== "host");
  const count = (/** @type {string} */ action) => ruled.filter((/** @type {any} */ e) => e.action === action).length;
  const rulings = [["accept", "accepted"], ["dismiss", "dismissed"], ["defer", "postponed"], ["condition", "kept as a condition"]]
    .flatMap(([action, word]) => count(action) ? [`${count(action)} ${word}`] : []);
  return [said.join(", "), rulings.join(", ")].filter(Boolean).join(" · ");
}

/** @param {any} state @param {import("./run-cost.js").Progress} progress */
function headline(state, progress) {
  if (progress.step === "converged") {
    const conditions = progress.activeConditions ?? progress.rulings.conditions;
    return "✔ " + (conditions ? `Agreed on ${quantity(conditions, "condition")}` : "Agreed");
  }
  return progress.step === "stopped" ? "■ Stopped, not agreed" : "✖ Not agreed";
}

/** @param {any} state @param {import("./run-cost.js").Progress} progress */
function nextText(state, progress) {
  if (progress.step === "converged") {
    if (state.mode === "signoff") return "run the required checks. Agreement alone is no sign-off.";
    return (progress.activeConditions ?? progress.rulings.conditions) ? "meet each condition before the step that it names." : "the decision can go ahead.";
  }
  if (progress.stopReason === "text-only-review") return "read the reviewer's answer and decide.";
  return progress.openProblems ? "decide on the open problems. A follow-up run can start from them." : "remove the cause, then start a new review.";
}

/** @param {import("./run-cost.js").Progress} p @param {boolean} done */
function footer(p, done) {
  const parts = [`${p.maxRounds > 20 ? "" : "■".repeat(p.round) + "□".repeat(p.maxRounds - p.round) + "  "}${p.round} of ${quantity(p.maxRounds, "round")}`];
  const limit = done || p.budgetMs === null ? "" : ` of ${timeSpan(p.budgetMs)}`;
  if (p.reviewerMs) parts.push(`${panelLabel(p.panel)} ${duration(p.reviewerMs)}${limit}`);
  if (done && p.hostMs) parts.push(`${p.host} ${duration(p.hostMs)}`);
  if (!done && p.leftMs) parts.push(`at most ${timeSpan(p.leftMs.high)} more`);
  return "  " + parts.join(" · ");
}

/**
 * The state of a run as a small card for the chat: the rounds so far, what happens now and what
 * comes next. It is a code block, so every host shows it in the same way. Null when the progress
 * cannot be shown.
 * @param {any} state @param {import("./run-cost.js").Progress} progress @param {{id:string, description:string}[]} [open]
 * @returns {string|null}
 */
function progressCard(state, progress, open = []) {
  try {
    const now = stepText(progress, panelLabel(progress.panel));
    if (!now) return null;
    const done = ["converged", "stopped", "unresolved"].includes(progress.step);
    /** @type {Map<number, {round:number, results:any[]}>} */ const rounds = new Map();
    for (const record of state.history || []) rounds.set(record.round, record);
    if (done && state.results?.length) rounds.set(state.round, { round: state.round, results: state.results });
    else if (!done) rounds.delete(progress.round);
    const lines = [`${done ? headline(state, progress) : "Consensus"} · ${plain(state.frame?.decision || "review", 64)}`];
    for (const record of rounds.values()) {
      const answered = record.results.some((r) => !r.isError && !r.invalidReply);
      lines.push(...row(answered ? "✔" : "✖", `Round ${record.round}`, roundText(state, record)));
    }
    if (done) {
      const listed = ["closing-round", null].includes(progress.stopReason) && open.length;
      if (progress.step !== "converged" && !listed) lines.push(...row("▸", "Why", now));
      for (const e of open.slice(0, 3)) lines.push(...row("○", "Open", `${e.id}: ${plain(e.description, 110)}`));
      if (open.length > 3) lines.push(...row("○", "Open", `${open.length - 3} more in the report`));
      lines.push(...row("→", "Next", nextText(state, progress)));
    } else {
      lines.push(...row("▸", `Round ${progress.round}`, now));
      if (state.mode === "signoff" && state.scope && state.scopeSignature?.digest !== state.scope.digest) {
        lines.push(...row("‖", "Waiting", "for your signature on the scope of this review."));
      }
      lines.push(...row("○", "Result", state.mode === "signoff" ? "when all agree, a fresh review and the required checks follow."
        : progress.closing ? "after this round." : `when all agree, or after round ${progress.maxRounds}.`));
    }
    lines.push(footer(progress, done));
    return "```\n" + lines.join("\n") + "\n```";
  } catch {
    return null;
  }
}

module.exports = { progressCard };
