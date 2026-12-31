"use strict";
// Stop hook (.claude-plugin/plugin.json): text before a tool call reaches the user only as a short
// note. So when a review ended in this turn and the last answer does not say how, Claude is told once.

const fs = require("fs");

const TAIL = 4 * 1024 * 1024;
const FLAG = /[⚐⚑]/;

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

/** @param {any} content @returns {any[]} */
const partsOf = (content) => (Array.isArray(content) ? content : []);

/** The result text of the last review that ended in this turn, or "". @param {string[]} lines */
function resultOfTurn(lines) {
  const calls = new Set();
  let say = "", isAnswered = false;
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.isSidechain) continue;
    const parts = partsOf(entry?.message?.content);
    // A turn ends with an answer and begins with the next entry of the user, which can also be a note of the host.
    const isBrokenOff = [entry?.message?.content, ...parts.map((p) => p?.text)].some((t) => typeof t === "string" && t.startsWith("[Request interrupted by user"));
    if (entry?.type === "user" && (isAnswered || isBrokenOff)) [say, isAnswered] = ["", false];
    if (entry?.type === "assistant") isAnswered = ![undefined, null, "tool_use", "pause_turn"].includes(entry.message?.stop_reason);
    for (const part of parts) {
      if (part?.type === "tool_use" && /deliberation.*__consensus-step$/.test(String(part.name))) calls.add(part.id);
      if (part?.type !== "tool_result" || !calls.has(part.tool_use_id)) continue;
      const text = typeof part.content === "string" ? part.content : partsOf(part.content).map((p) => p?.text ?? "").join("");
      try {
        const reply = JSON.parse(text);
        if (reply.progress?.outcome && typeof reply.say === "string") say = reply.say;
      } catch { /* an error or a cut reply says nothing */ }
    }
  }
  return say;
}

/** What Claude is told, or null. @param {any} input */
function reminder(input) {
  if (input?.stop_hook_active || FLAG.test(String(input?.last_assistant_message ?? "")) || !input?.transcript_path) return null;
  const say = resultOfTurn(lastLines(input.transcript_path));
  return say ? "The user has not read how the review ended: text before a tool call reaches them only as a short note. "
    + "If they already decided what to do with the result, tell them in one sentence what you did. "
    + `Otherwise answer now with this text, word for word:\n\n${say}` : null;
}

module.exports = { reminder };

if (require.main === module) {
  try {
    const text = reminder(JSON.parse(fs.readFileSync(0, "utf8")));
    if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: text } }));
  } catch { /* never in the way of an answer */ }
}
