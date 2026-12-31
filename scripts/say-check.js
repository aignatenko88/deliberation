"use strict";
// Stop hook (.claude-plugin/plugin.json). A review that was left halfway is named once. And text before a tool call reaches the user only as a short
// note. So when a review ended in this turn and the last answer does not say how, Claude is told once.

const fs = require("fs");

const TAIL = 4 * 1024 * 1024;
/** The sentence with the result begins with a flag, or with the sign alone in the minimal look. */
const FLAG = /[⚐⚑]|^\s*\*\*[→!✓×?] /m;

/** The end of a file as whole lines. @param {string} file */
function lastLines(file) {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd), length = Math.min(size, TAIL), bytes = Buffer.alloc(length);
    fs.readSync(fd, bytes, 0, length, size - length);
    const lines = bytes.toString("utf8").split("\n");
    return length < size ? lines.slice(1) : lines;
  } finally {
    fs.closeSync(fd);
  }
}

/** What comes after each status of a run that goes on. @type {Record<string, string>} */
const NEXT = { await_blind: "record_blind", await_peers: "dispatch_peers", await_adjudication: "submit_adjudication", await_revision: "submit_revision" };
/** @param {any} content @returns {any[]} */
const partsOf = (content) => (Array.isArray(content) ? content : []);

/** Where the last review of this turn stands: its text when it ended, or the action that comes next. Each entry of the user names its turn. @param {string[]} lines @param {string} [turn] */
function resultOfTurn(lines, turn) {
  const calls = new Set(), inputs = new Map();
  const advisory = new Set();
  let say = "", next = "", saidIn, last = turn;
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.isSidechain) continue;
    if (!turn && entry?.promptId) last = entry.promptId;
    for (const part of partsOf(entry?.message?.content)) {
      if (part?.type === "tool_use" && /deliberation.*__consensus-step$/.test(String(part.name))) { calls.add(part.id); inputs.set(part.id, part.input); }
      if (part?.type !== "tool_result" || !calls.has(part.tool_use_id)) continue;
      const text = typeof part.content === "string" ? part.content : partsOf(part.content).map((p) => p?.text ?? "").join("");
      try {
        const reply = JSON.parse(text);
        const id = reply.sessionId ?? inputs.get(part.tool_use_id)?.sessionId;
        if (typeof reply.say === "string" || (inputs.get(part.tool_use_id)?.action === "init" && reply.mode !== "signoff")) advisory.add(id);
        if (!advisory.has(id) || !reply.status) continue;
        [say, next, saidIn] = [reply.progress?.outcome && typeof reply.say === "string" ? reply.say : "", NEXT[reply.status] ?? "", entry.promptId];
      } catch { /* an error or a cut reply says nothing */ }
    }
  }
  return last && saidIn === last ? { say, next } : { say: "", next: "" };
}

/** What Claude is told, or null. @param {any} input */
function reminder(input) {
  if (input?.stop_hook_active || !input?.transcript_path) return null;
  const { say, next } = resultOfTurn(lastLines(input.transcript_path), input.prompt_id);
  if (next) return `The review has not ended. Its next step is \`${next}\`. Go on now, unless you wait for an answer of the user or they stopped the review.`;
  if (!say || FLAG.test(String(input.last_assistant_message ?? ""))) return null;
  return "The user has not read how the review ended: text before a tool call reaches them only as a short note. "
    + "If they already decided what to do with the result, tell them in one sentence what you did. "
    + `Otherwise answer now with this text, word for word:\n\n${say}`;
}

module.exports = { reminder };

if (require.main === module) {
  try {
    const text = reminder(JSON.parse(fs.readFileSync(0, "utf8")));
    if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: text } }));
  } catch { /* never in the way of an answer */ }
}
