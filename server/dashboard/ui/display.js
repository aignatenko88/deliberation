"use strict";
/** Canonical IDs remain on the wire; this helper is only for human labels. @param {string} id */
function providerLabel(id) { return id.replace(/^openrouter:/,'or:'); }
/** The name of a reviewer as people read it. @param {string} source */
function voiceLabel(source) {
  if (source === "codex" || source.startsWith("codex:")) return "GPT";
  if (source === "claude") return "Claude reviewer";
  if (source === "gemini") return "Gemini";
  if (source === "grok") return "Grok";
  return source.replace(/^openrouter:/, "");
}
/** A name for each of them. Two with the same name keep the part of the id that tells them apart. @param {string[]} sources @returns {Map<string, string>} */
function voiceLabels(sources) {
  const all = [...new Set(sources)], labels = all.map(voiceLabel);
  return new Map(all.map((source, i) => {
    const id = source.split(":").slice(1).join(":");
    return [source, id && labels.filter((l) => l === labels[i]).length > 1 && !labels[i].includes(id) ? `${labels[i]} ${id}` : labels[i]];
  }));
}
/** A reviewer failed in two rounds running, and that ended the run. */
const DROPPED = ["all-providers-circuit-broken", "quorum-lost", "objector-dropped"];
/** What ended a run before its time, and what follows from it. @type {Record<string, [string, string]>} */
const CUT_SHORT = {
  "budget-exhausted": ["The review ran out of time.", "It reached its time limit before an agreement."],
  "material-changed": ["The files changed during the review.", "The reply would not fit the new files, so they need a new review."],
  "idle-expired": ["The review waited too long and ended.", "Nothing happened in it for two hours."],
  "ledger-too-large": ["The open points no longer fit in one review.", "A smaller question would help."],
};
/** @param {number|null|undefined} ms */
function formatDuration(ms) {
  if(typeof ms!=='number'||!Number.isFinite(ms))return '-';
  if(ms<1000)return `${Math.round(ms)}ms`;
  const t=Math.round(ms/1000),s=t%60,m=Math.floor(t/60)%60,h=Math.floor(t/3600);
  return h?`${h}h ${String(m).padStart(2,'0')}m ${String(s).padStart(2,'0')}s`:t>=60?`${Math.floor(t/60)}m ${String(s).padStart(2,'0')}s`:`${t}s`;
}
if(typeof module!=="undefined")module.exports={providerLabel,voiceLabel,voiceLabels,formatDuration,CUT_SHORT,DROPPED};
else /** @type {any} */ (globalThis).deliberationDisplay={providerLabel,voiceLabel,voiceLabels,formatDuration,CUT_SHORT,DROPPED};
