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
const CHECKLIST = ["correctness", "security", "dataLoss", "rollback", "failureModes", "operability"];
const statuses = ["checked", "not-applicable", "could-not-check"];
const detail = { ...textItem, minLength: 1 };
/** @typedef {{decision:string, blocks:string, outOfScope:string, premises:string[], requiredChecks:string[]}} IndependentFrame */
const frameList = { type: "array", maxItems: 10, items: detail };
const FRAME_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["decision", "blocks", "outOfScope", "premises", "requiredChecks"],
  properties: { decision: detail, blocks: detail, outOfScope: textItem, premises: frameList, requiredChecks: frameList },
};
const assessment = {
  type: "object", additionalProperties: false, required: ["status", "detail"],
  properties: { status: { type: "string", enum: statuses }, detail },
};
const settlement = {
  type: "object", additionalProperties: false, required: ["id", "agree", "reason"],
  properties: { id: detail, agree: { type: "boolean" }, reason: detail },
};
const frame = {
  type: "object", additionalProperties: false, required: ["ok", "reason"],
  properties: { ok: { type: "boolean" }, reason: detail },
};
/** @typedef {Record<string, {status:"checked"|"not-applicable"|"could-not-check", detail:string}>} Coverage */
/** @typedef {{id:string, agree:boolean, reason:string}} Settlement */
/** @typedef {{challenge:string, coverage:Coverage, settled:Settlement[], frame:{ok:boolean, reason:string}}} Assessment */
/** @typedef {{security:boolean, dataLoss:boolean, irreversible:boolean}} Impact */
/** @typedef {{text:string, critical:boolean, evidence:{path:string, quote:string, matched?:boolean}[]}} Assumption */
const impact = {
  type: "object", additionalProperties: false, required: ["security", "dataLoss", "irreversible"],
  properties: { security: { type: "boolean" }, dataLoss: { type: "boolean" }, irreversible: { type: "boolean" } },
};
const shortText = { type: "string", maxLength: 500 };
const reference = {
  type: "object", additionalProperties: false, required: ["path", "quote"],
  properties: { path: { type: "string" }, quote: shortText },
};
const assumption = {
  type: "object", additionalProperties: false, required: ["text", "critical", "evidence"],
  properties: { text: shortText, critical: { type: "boolean" }, evidence: { type: "array", maxItems: 5, items: reference } },
};
const SIGNOFF_REVIEW_SCHEMA = {
  ...REVIEW_SCHEMA, $id: "urn:deliberation:review:v2", title: "Deliberation review v2",
  required: [...REVIEW_SCHEMA.required, "residualRisks", "coverage", "settled", "frame", "challenge", "assumptions"],
  properties: {
    ...REVIEW_SCHEMA.properties,
    blockers: { ...REVIEW_SCHEMA.properties.blockers, items: {
      ...blocker, required: [...blocker.required, "impact"], properties: { ...blocker.properties, impact },
    } },
    notes: { ...REVIEW_SCHEMA.properties.notes, items: note },
    residualRisks: { type: "array", maxItems: 20, items: { ...textItem, minLength: 1 } },
    coverage: { type: "object", additionalProperties: false, required: CHECKLIST,
      properties: Object.fromEntries(CHECKLIST.map(key => [key, assessment])) },
    settled: { type: "array", items: settlement },
    frame, challenge: detail,
    assumptions: { type: "array", maxItems: 20, items: assumption },
  },
};

const SIZE_KEYS = new Set(["$id", "title", "maxLength", "minLength", "maxItems", "minItems"]);
/** @param {any} schema @returns {any} */
function withoutLimits(schema) {
  if (Array.isArray(schema)) return schema.map(withoutLimits);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(Object.entries(schema).filter(([k]) => !SIZE_KEYS.has(k)).map(([k, v]) => [k, withoutLimits(v)]));
}

/** @param {Pick<import("./types.js").DelegationRequest,"reviewMode"|"framePass">} req @param {{lean?:boolean}} [opts] */
function reviewResponseFormat(req, opts = {}) {
  if (req.reviewMode === "signoff" && req.framePass) {
    return { type: "json_schema", json_schema: { name: "frame_v1", strict: true, schema: opts.lean ? withoutLimits(FRAME_SCHEMA) : FRAME_SCHEMA } };
  }
  const format = req.reviewMode === "signoff"
    ? { type: "json_schema", json_schema: { name: "review_v2", strict: true, schema: SIGNOFF_REVIEW_SCHEMA } }
    : REVIEW_RESPONSE_FORMAT;
  // Gemini rejects schemas whose length limits expand its decoder ("too many states"); parseStructuredReview still enforces them.
  return opts.lean && req.reviewMode === "signoff" ? { ...format, json_schema: { ...format.json_schema, schema: withoutLimits(format.json_schema.schema) } } : format;
}

/** @typedef {{transport?:string, outputSchema?:boolean, configured?:boolean}} ReviewOptions */
/** @param {ReviewOptions} opts */
const optIn = (opts) => opts.configured === true;
/** @type {Map<string, (opts:ReviewOptions) => boolean>} */
const capabilities = new Map([
  ["claude", () => true],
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
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length) return false;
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

/** @param {unknown} text */
const nonempty = text => validText(text) && !!text.trim();

/** @param {IndependentFrame} value */
function validFrame(value) {
  return exactKeys(value, FRAME_SCHEMA.required) && nonempty(value.decision) && nonempty(value.blocks)
    && validText(value.outOfScope) && [value.premises, value.requiredChecks].every(list =>
      Array.isArray(list) && list.length <= frameList.maxItems && list.every(nonempty));
}

/** @param {string} text @returns {IndependentFrame|null} */
function parseStructuredFrame(text) {
  if (typeof text !== "string") return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  return validFrame(value) && !repeatsKey(text) ? value : null;
}

/** @param {unknown} value */
const validShortText = value => validText(value) && [...value].length <= shortText.maxLength;

/** @param {Assumption[]} values */
function validAssumptions(values) {
  if (!Array.isArray(values) || values.length > SIGNOFF_REVIEW_SCHEMA.properties.assumptions.maxItems) return false;
  for (const a of values) {
    if (!exactKeys(a, assumption.required) || !validShortText(a.text) || typeof a.critical !== "boolean"
      || !Array.isArray(a.evidence) || a.evidence.length > assumption.properties.evidence.maxItems) return false;
    for (const ref of a.evidence) {
      if (!exactKeys(ref, reference.required) || typeof ref.path !== "string" || !validShortText(ref.quote)) return false;
    }
  }
  return true;
}

/** @param {Assessment} review */
function validAssessment(review) {
  if (!nonempty(review.challenge) || !exactKeys(review.frame, frame.required) || typeof review.frame.ok !== "boolean" || !nonempty(review.frame.reason)
    || !exactKeys(review.coverage, CHECKLIST) || !Array.isArray(review.settled)) return false;
  for (const item of Object.values(review.coverage)) {
    if (!exactKeys(item, assessment.required) || !statuses.includes(item.status) || !nonempty(item.detail)) return false;
  }
  const ids = new Set();
  for (const answer of review.settled) {
    if (!exactKeys(answer, settlement.required) || !nonempty(answer.id) || ids.has(answer.id)
      || typeof answer.agree !== "boolean" || !nonempty(answer.reason)) return false;
    ids.add(answer.id);
  }
  return true;
}

/**
 * @param {string} text
 * @param {"advisory"|"signoff"} [mode]
 * @returns {(Required<import("./provider.js").ParsedReview> & Partial<Assessment> & {assumptions?:Assumption[], riskNotes?:string[], residualRisks?:string[]}) | null}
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
    if (!exactKeys(b, fields.blockers.items.required)
      || (mode === "signoff" && (!exactKeys(b.impact, impact.required) || Object.values(b.impact).some(v => typeof v !== "boolean")))
      || !REVIEW_CATEGORIES.includes(b.category)
      || !validText(b.text) || !b.text.trim() || typeof b.condition !== "boolean"
      || (!b.condition && /^\s*CONDITION\s*[:\-]/i.test(b.text))) return null;
    const text = b.condition ? b.text.replace(/^\s*CONDITION\s*[:\-]\s*/i, "").trim() : b.text.trim();
    if (!text) return null;
    criticalIssues.push({ category: b.category, description: (b.condition ? "CONDITION: " : "") + text,
      ...(mode === "signoff" ? { impact: b.impact } : {}) });
  }
  if (mode === "signoff") {
    if (!validAssessment(review) || !validAssumptions(review.assumptions) || !Array.isArray(review.notes) || review.notes.length > fields.notes.maxItems) return null;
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
    return { verdict: review.verdict, criticalIssues, notes, needs, riskNotes, residualRisks,
      assumptions: review.assumptions, challenge: review.challenge, frame: review.frame, coverage: review.coverage, settled: review.settled };
  }
  const notes = items(review.notes, fields.notes.maxItems, 500);
  const needs = items(review.needs, fields.needs.maxItems, 300);
  return notes && needs ? { verdict: review.verdict, criticalIssues, notes, needs } : null;
}

module.exports = { repeatsKey, CHECKLIST, FRAME_SCHEMA, validFrame, parseStructuredFrame, SIGNOFF_REVIEW_SCHEMA, reviewResponseFormat, schemaVersion, REVIEW_SCHEMA, REVIEW_RESPONSE_FORMAT, VERDICTS, structuredReplies, isStructuredReview, parseStructuredReview };
