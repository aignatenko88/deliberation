"use strict";

const { REVIEW_CATEGORIES } = require("./provider.js");

const schemaVersion = 1;
const VERDICTS = Object.freeze(["APPROVE", "REQUEST_CHANGES", "REJECT"]);
const textItem = { type: "string", maxLength: 2000 };
const blocker = {
  type: "object",
  additionalProperties: false,
  required: ["category", "text", "condition"],
  properties: {
    category: { type: "string", enum: REVIEW_CATEGORIES },
    text: { ...textItem, minLength: 1 },
    condition: { type: "boolean" },
  },
};
const REVIEW_SCHEMA = {
  $id: `urn:deliberation:review:v${schemaVersion}`,
  title: `Deliberation review v${schemaVersion}`,
  type: "object",
  additionalProperties: false,
  required: ["verdict", "blockers", "notes", "needs"],
  properties: {
    verdict: { type: "string", enum: VERDICTS },
    blockers: { type: "array", maxItems: 20, items: blocker },
    notes: { type: "array", maxItems: 20, items: textItem },
    needs: { type: "array", maxItems: 10, items: textItem },
  },
};
const REVIEW_RESPONSE_FORMAT = {
  type: "json_schema",
  json_schema: { name: `review_v${schemaVersion}`, strict: true, schema: REVIEW_SCHEMA },
};

const note = {
  type: "object", additionalProperties: false, required: ["kind", "text"],
  properties: { kind: { type: "string", enum: ["risk", "suggestion"] }, text: { ...textItem, minLength: 1 } },
};
const SIGNOFF_REVIEW_SCHEMA = {
  ...REVIEW_SCHEMA, $id: "urn:deliberation:review:v2", title: "Deliberation review v2",
  required: [...REVIEW_SCHEMA.required, "residualRisks"],
  properties: {
    ...REVIEW_SCHEMA.properties,
    notes: { ...REVIEW_SCHEMA.properties.notes, items: note },
    residualRisks: { type: "array", maxItems: 20, items: { ...textItem, minLength: 1 } },
  },
};

/** @param {import("./types.js").DelegationRequest} req */
function reviewResponseFormat(req) {
  return req.reviewMode === "signoff"
    ? { type: "json_schema", json_schema: { name: "review_v2", strict: true, schema: SIGNOFF_REVIEW_SCHEMA } }
    : REVIEW_RESPONSE_FORMAT;
}

/** @typedef {{transport?:string, outputSchema?:boolean, configured?:boolean}} ReviewOptions */
/** @param {ReviewOptions} opts */
const optIn = (opts) => opts.configured === true;
/** @type {Map<string, (opts:ReviewOptions) => boolean>} */
const capabilities = new Map([
  ["codex", (opts) => opts.outputSchema === true],
  ["gemini", (opts) => opts.transport === "api"],
  ["grok", optIn],
  ["openrouter", optIn],
  ["lmstudio", optIn],
  ["ollama", optIn],
  ["bedrock", optIn],
]);

/** @param {string} kind @param {ReviewOptions} opts */
function structuredReplies(kind, opts) {
  return capabilities.get(kind)?.(opts) ?? false;
}

/** @param {import("./types.js").DelegationRequest} req */
function isStructuredReview(req) {
  return req.context === "consensus" && req.mode !== "implement" && req.structuredReview === true;
}

/** @param {unknown} value @param {string[]} keys */
function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}

/** @param {unknown} value @returns {value is string} */
function validText(value) {
  return typeof value === "string" && value.length <= 2 * textItem.maxLength && [...value].length <= textItem.maxLength;
}

/** @param {unknown} values @param {number} count @param {number} limit */
function items(values, count, limit) {
  if (!Array.isArray(values) || values.length > count) return null;
  const result = [];
  for (const value of values) {
    if (!validText(value)) return null;
    const text = value.trim();
    if (text) result.push(text.length > limit ? text.slice(0, limit) + "..." : text);
  }
  return result;
}

// JSON.parse keeps the last of two equal keys, so a repeated "verdict" or "blockers" could replace the first.
/** @param {string} text a valid JSON text */
function repeatsKey(text) {
  /** @type {({keys:Set<string>, key:boolean}|null)[]} */
  const open = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = open[open.length - 1];
      if (top && top.key) {
        const key = JSON.parse(text.slice(i, j + 1));
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.key = false;
      }
      i = j;
    } else if (c === "{") open.push({ keys: new Set(), key: true });
    else if (c === "[") open.push(null);
    else if (c === "}" || c === "]") open.pop();
    else if (c === ",") { const top = open[open.length - 1]; if (top) top.key = true; }
  }
  return false;
}

/**
 * @param {string} text
 * @param {"advisory"|"signoff"} [mode]
 * @returns {(Required<import("./provider.js").ParsedReview> & {riskNotes?:string[], residualRisks?:string[]}) | null}
 */
function parseStructuredReview(text, mode) {
  if (typeof text !== "string") return null;
  let review;
  try { review = JSON.parse(text.trim()); } catch { return null; }
  if (repeatsKey(text)) return null;
  const schema = mode === "signoff" ? SIGNOFF_REVIEW_SCHEMA : REVIEW_SCHEMA;
  const fields = schema.properties;
  if (!exactKeys(review, schema.required) || !VERDICTS.includes(review.verdict)
    || !Array.isArray(review.blockers) || review.blockers.length > fields.blockers.maxItems) return null;
  const criticalIssues = [];
  for (const b of review.blockers) {
    if (!exactKeys(b, blocker.required) || !REVIEW_CATEGORIES.includes(b.category)
      || !validText(b.text) || !b.text.trim() || typeof b.condition !== "boolean"
      || (!b.condition && /^\s*CONDITION\s*[:\-]/i.test(b.text))) return null;
    const text = b.condition ? b.text.replace(/^\s*CONDITION\s*[:\-]\s*/i, "").trim() : b.text.trim();
    if (!text) return null;
    criticalIssues.push({ category: b.category, description: (b.condition ? "CONDITION: " : "") + text });
  }
  if (mode === "signoff") {
    if (!Array.isArray(review.notes) || review.notes.length > fields.notes.maxItems) return null;
    /** @type {string[]} */ const notes = [];
    /** @type {string[]} */ const riskNotes = [];
    for (const n of review.notes) {
      if (!exactKeys(n, note.required) || !note.properties.kind.enum.includes(n.kind)
        || !validText(n.text) || !n.text.trim() || /^\s*(?:BLOCKER|BLOCKING|CRITICAL|MUST\s+FIX|REQUEST_CHANGES)\b/i.test(n.text)) return null;
      (n.kind === "risk" ? riskNotes : notes).push(n.text);
    }
    const residualRisks = items(review.residualRisks, SIGNOFF_REVIEW_SCHEMA.properties.residualRisks.maxItems, Infinity);
    const needs = items(review.needs, fields.needs.maxItems, Infinity);
    if (!needs || !residualRisks || residualRisks.length !== review.residualRisks.length) return null;
    return { verdict: review.verdict, criticalIssues, notes, needs, riskNotes, residualRisks };
  }
  const notes = items(review.notes, fields.notes.maxItems, 500);
  const needs = items(review.needs, fields.needs.maxItems, 300);
  return notes && needs ? { verdict: review.verdict, criticalIssues, notes, needs } : null;
}

module.exports = { SIGNOFF_REVIEW_SCHEMA, reviewResponseFormat, schemaVersion, REVIEW_SCHEMA, REVIEW_RESPONSE_FORMAT, VERDICTS, structuredReplies, isStructuredReview, parseStructuredReview };
