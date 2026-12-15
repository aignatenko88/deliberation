"use strict";

/** @typedef {{what:string, who:"you"|"host"|"reviewer"|"restart", next:string}} Explanation */
/** @type {Record<string, Explanation>} */
const reasons = {
  "scope-signature": { what: "The review scope lacks a valid signature.", who: "you", next: "Check the scope and run its signing command in your terminal." },
  "checks-evidence": { what: "Required checks lack current proof.", who: "you", next: "Follow the details below to authorize commands or sign manual evidence." },
  "unverified-claims": { what: "Some claims lack proof or signed acceptance.", who: "you", next: "Review each claim and sign the acceptance only if you accept the risk." },
  noConditions: { what: "Approval still depends on conditions.", who: "host", next: "Meet each condition and submit the revised plan for review." },
  noDeferrals: { what: "Some findings are open or deferred.", who: "host", next: "Resolve each finding and submit a ruling with evidence." },
  lineage: { what: "Earlier attempts have not been fully checked for open findings.", who: "host", next: "Review earlier findings and take the follow-up through fresh approval." },
  dissent: { what: "The panel has not fully agreed on the final work.", who: "reviewer", next: "Review the final changes and rulings and answer each open objection." },
  coverage: { what: "The panel has not completed the review checklist.", who: "reviewer", next: "Report a result for every checklist item before approving." },
  "fresh-pass": { what: "The final work lacks an independent final approval.", who: "reviewer", next: "Review the final plan and files without the earlier discussion." },
  material: { what: "The reviewed files are unavailable or have changed.", who: "restart", next: "Restore any missing files and start a review of the current versions." },
  "material-dropped": { what: "A file was removed from the review.", who: "restart", next: "Start again with the full list of files." },
  "workspace-mutated": { what: "The workspace changed during review.", who: "restart", next: "Inspect the changes and restart with a stable workspace." },
  frame: { what: "The decision or its review requirements are incomplete.", who: "restart", next: "Start again with the original request, decision, blocking criteria and required checks." },
  "stopped-by-stop-rule": { what: "The review stopped with objections outstanding.", who: "restart", next: "Address the remaining objections and start a follow-up." },
  "resumed-from-disk": { what: "A saved session cannot receive sign-off.", who: "restart", next: "Start a new live review and keep the server running through signing." },
  independence: { what: "Too few models approved the final work.", who: "restart", next: "Get the final version approved in a follow-up run. The panel has enough models." },
  "independent-frame": { what: "An independent first-round assessment is missing.", who: "restart", next: "Restart and have each reviewer define the decision and checks before seeing the host’s proposal." },
  "verifier-disagreement": { what: "The engine and its independent verifier disagree about this result.", who: "restart", next: "Do not rely on this result. Keep the record file and report it as a bug." },
  "inline-delivery": { what: "Delivery of every reviewed file to every approver is unconfirmed.", who: "restart", next: "Restart with reviewers that can receive all file contents in their prompts." },
};

/** @param {string[]} missing @param {ReturnType<typeof import("./qualify.js").modelCounts>} [models] */
function explain(missing, models) {
  return Object.keys(reasons).filter(code => missing.includes(code)).map(code => {
    if (code !== "independence" || !models) return { code, ...reasons[code] };
    const what = `${models.approved} of ${models.needed} needed model${models.needed === 1 ? "" : "s"} approved the final work.`;
    return models.known < models.needed
      ? { code, ...reasons[code], what, next: `Only ${models.known} known model${models.known === 1 ? "" : "s"} answered. Restart with more reviewers or lower consensus.qualifyQuorum.` }
      : { code, ...reasons[code], what };
  });
}

/** @param {ReturnType<typeof explain>} entries @param {import("./qualify.js").CheckStatus[]} checks */
function section(entries, checks) {
  if (!entries.length) return "";
  const lines = ["## Not signed off because"];
  for (const { code, what, next } of entries) {
    lines.push("- " + what + " Next: " + next);
    if (code === "checks-evidence") {
      for (const c of checks) lines.push("  - " + (c.check + ": " + c.detail).replace(/[\r\n]+/g, " "));
    }
  }
  return lines.join("\n");
}

module.exports = { reasons, explain, section };
