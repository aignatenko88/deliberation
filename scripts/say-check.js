"use strict";
// Stop hook (.claude-plugin/plugin.json). A review that was left halfway is named once. And text before a tool call reaches the user only as a short
// note. So when a review ended in this turn and the last answer does not say how, Claude is told once.

const fs = require("fs");

const TAIL = 4 * 1024 * 1024;
/** The sentence with the result: bold, with a flag and a sign, or the sign alone in the minimal look. */
const SIGNS = /\*\*[⚐⚑]?([→!✓×?]) /gu;
const signsOf = (/** @type {unknown} */ text) => [...String(text ?? "").matchAll(SIGNS)].map((m) => m[1]);
/** Is the result told? After a choice of the user Claude may say what it did instead. @param {string} say @param {unknown} answer @param {boolean} isChosen */
function isTold(say, answer, isChosen) {
  const [mine] = signsOf(say), theirs = signsOf(answer);
  return theirs.includes(mine) || (isChosen && mine === "!" && theirs.some((sign) => sign !== "→"));
}
/** Errors after which a run goes on as before. */
const HARMLESS = ["argument-invalid", "blind-outdated", "revision-unchanged", "review-file-invalid", "config-invalid", "step-failed", "dispatch-in-flight"];
/** A reviewer that cannot answer, or that changed the folder: Claude reports it and stops. @param {any} reply */
const isStop = (reply) => reply.workspaceMutated?.length > 0 || (reply.opinions?.length > 0 && reply.opinions.every((/** @type {any} */ o) => ["auth", "not-found", "missing-cli", "config", "disabled"].includes(o?.errorKind)));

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

/** @param {unknown} text @returns {any} */
function parsed(text) { try { const value = JSON.parse(String(text)); return value && typeof value === "object" ? value : null; } catch { return null; } }

/** Where the last review of this turn stands: its text when it ended, or the action that comes next. Each entry of the user names its turn. @param {string[]} lines @param {string} [turn] */
function resultOfTurn(lines, turn) {
  const calls = new Set(), inputs = new Map();
  const advisory = new Set(), questions = new Set();
  let say = "", next = "", isChosen = false, wasChosen = false, saidIn, last = turn;
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.isSidechain) continue;
    if (!turn && entry?.promptId) last = entry.promptId;
    /** A reply of the engine, at once or with the report of a call that went on in the background. */
    const take = (/** @type {any} */ reply, /** @type {any} */ { action, sessionId } = {}) => {
      if (HARMLESS.includes(reply.error)) return;
      const id = reply.sessionId ?? sessionId;
      if (typeof reply.say === "string" || (action === "init" && reply.status && reply.mode !== "signoff")) advisory.add(id);
      const isShown = advisory.has(id);
      say = isShown && reply.progress?.outcome && typeof reply.say === "string" ? reply.say : "";
      next = isShown && !reply.error && !isStop(reply) ? NEXT[reply.status] ?? "" : "";
      [saidIn, isChosen] = [entry.promptId, false];
    };
    if (entry?.origin?.kind === "task-notification") {
      const reply = parsed(/<result>\s*([^]*)<\/result>/.exec(String(entry.message?.content))?.[1]);
      if (typeof reply?.say === "string" && typeof reply.status === "string") take(reply);
      continue;
    }
    for (const part of partsOf(entry?.message?.content)) {
      if (part?.type === "tool_use" && /deliberation.*__consensus-step$/.test(String(part.name))) { calls.add(part.id); inputs.set(part.id, part.input); }
      if (part?.type === "tool_use" && part.name === "AskUserQuestion") questions.add(part.id);
      if (part?.type === "tool_result" && questions.has(part.tool_use_id) && !part.is_error) [wasChosen, isChosen] = [isChosen, true];
      if (part?.type !== "tool_result" || !calls.has(part.tool_use_id)) continue;
      const input = inputs.get(part.tool_use_id) ?? {};
      // The question before this call was the one for the rating, not a choice about the result.
      if (input.action === "rate") { isChosen = wasChosen; continue; }
      // A new run begins: the result of the one before is no longer what the user waits for.
      if (input.action === "init") [say, next, isChosen] = ["", "", false];
      const reply = parsed(typeof part.content === "string" ? part.content : partsOf(part.content).map((p) => p?.text ?? "").join(""));
      // An error, a cut reply, or a call that goes on in the background: what comes next is not known.
      if (reply) take(reply, input); else [say, next] = ["", ""];
    }
  }
  return last && saidIn === last ? { say, next, isChosen } : { say: "", next: "", isChosen };
}

/** What Claude is told, or null. @param {any} input */
function reminder(input) {
  if (input?.stop_hook_active || !input?.transcript_path) return null;
  const { say, next, isChosen } = resultOfTurn(lastLines(input.transcript_path), input.prompt_id);
  const answer = String(input.last_assistant_message ?? "").trim();
  if (next && !answer.endsWith("?")) return `The review has not ended. Its next step is \`${next}\`. Go on now, unless you wait for an answer of the user or they stopped the review.`;
  if (!say || isTold(say, answer, isChosen)) return null;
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
