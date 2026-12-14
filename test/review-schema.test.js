"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { REVIEW_SCHEMA, schemaVersion, parseStructuredReview: parse, structuredReplies } = require("../core/review-schema.js");

const blocker = { category: "ops", text: "  Check setup before step 2. ", condition: true };
const review = { verdict: "APPROVE", blockers: [blocker], notes: ["  a  ", ""], needs: ["b "] };
const json = JSON.stringify;

test("versioned strict schema maps the entire reply to the review contract", () => {
  assert.ok(REVIEW_SCHEMA.$id.endsWith(String(schemaVersion)));
  assert.ok(REVIEW_SCHEMA.title.includes(String(schemaVersion)));
  for (const obj of [REVIEW_SCHEMA, REVIEW_SCHEMA.properties.blockers.items]) {
    assert.equal(obj.additionalProperties, false);
    assert.deepEqual(obj.required, Object.keys(obj.properties));
  }
  assert.deepEqual(parse(" \n" + json(review) + " \t"), {
    verdict: "APPROVE", criticalIssues: [{ category: "ops", description: "CONDITION: Check setup before step 2." }],
    notes: ["a"], needs: ["b"],
  });
  for (const verdict of ["APPROVE", "REQUEST_CHANGES", "REJECT"]) {
    for (const category of ["security", "correctness", "scope", "ambiguity", "performance", "ops"]) {
      const result = parse(json({ ...review, verdict, blockers: [{ ...blocker, category, condition: false }] }));
      assert.equal(result.verdict, verdict);
      assert.deepEqual(result.criticalIssues, [{ category, description: blocker.text.trim() }]);
    }
  }
});

test("no wrappers, extra objects, bad fields, missing fields or type coercion", () => {
  const s = json(review);
  for (const raw of [null, {}, 0, "", " ", "{", "null", "false", "1", json(s), json([review]), s + s,
    "```json\n" + s + "\n```", "```\n" + s + "\n```", "result: " + s, s + "\nVERDICT: APPROVE"]) {
    assert.equal(parse(raw), null);
  }
  for (const key of Object.keys(review)) {
    assert.equal(parse(json({ ...review, [key]: undefined })), null);
    assert.equal(parse(json({ ...review, [key]: null })), null);
  }
  for (const key of Object.keys(blocker)) {
    assert.equal(parse(json({ ...review, blockers: [{ ...blocker, [key]: undefined }] })), null);
  }
  for (const patch of [{ extra: false }, { verdict: "approve" }, { verdict: " APPROVE" }, { verdict: "REQUEST CHANGES" },
    { blockers: {} }, { blockers: [null] }, { blockers: ["x"] }, { notes: "" }, { notes: [false] }, { needs: {} }, { needs: [1] }]) {
    assert.equal(parse(json({ ...review, ...patch })), null);
  }
  for (const patch of [{ extra: "" }, { category: "Ops" }, { category: "bug" }, { category: null }, { category: ["ops"] },
    { text: "" }, { text: "  \n" }, { text: 1 }, { condition: 1 }, { condition: "false" }, { condition: null }]) {
    assert.equal(parse(json({ ...review, blockers: [{ ...blocker, ...patch }] })), null);
  }
});

test("enforce schema caps before trimming, then bound notes and needs like the text reader", () => {
  for (const [key, limit] of [["blockers", 20], ["notes", 20], ["needs", 10]]) {
    const field = REVIEW_SCHEMA.properties[key];
    assert.equal(field.maxItems, limit);
    assert.equal((field.items.properties?.text ?? field.items).maxLength, 2000);
    const value = (text) => key === "blockers" ? { ...blocker, text } : text;
    const read = (n, text) => parse(json({ ...review, [key]: Array(n).fill(value(text)) }));
    assert.ok(read(limit, "x".repeat(2000)));
    assert.equal(read(limit + 1, "x"), null);
    assert.equal(read(1, "x".repeat(2000) + " "), null);
    assert.ok(read(1, "😀".repeat(2000)));
  }
  const out = parse(json({ ...review, notes: ["n".repeat(501)], needs: ["m".repeat(301)] }));
  assert.deepEqual(out.notes, ["n".repeat(500) + "..."]);
  assert.deepEqual(out.needs, ["m".repeat(300) + "..."]);
});

test("unknown transports and unsupported providers cannot opt themselves in", () => {
  for (const kind of ["unknown", "constructor", "gemini", "codex"]) {
    assert.equal(structuredReplies(kind, { configured: true }), false);
  }
});

test("A blocker whose text starts with CONDITION: but is not marked as a condition is invalid", () => {
  const { parseStructuredReview } = require("../core/review-schema.js");
  const reply = (condition) => JSON.stringify({ verdict: "APPROVE", blockers: [{ category: "ops", text: "CONDITION: back up first", condition }], notes: [], needs: [] });
  assert.equal(parseStructuredReview(reply(false)), null);
  assert.deepEqual(parseStructuredReview(reply(true)).criticalIssues, [{ category: "ops", description: "CONDITION: back up first" }]);
  const empty = JSON.stringify({ verdict: "APPROVE", blockers: [{ category: "ops", text: "CONDITION:", condition: true }], notes: [], needs: [] });
  assert.equal(parseStructuredReview(empty), null);
});
