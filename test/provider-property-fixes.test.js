"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseReview } = require("../core/provider.js");

function check(reply, verdict, issues = [], notes = [], needs = []) {
  const criticalIssues = issues.map(([category, description]) => ({ category, description }));
  assert.deepEqual(parseReview(reply, { notes: true }), { verdict, criticalIssues, notes, needs }, reply);
}

test("a hidden correction cannot leave the original approval clean", () => {
  for (const correction of ["> VERDICT: REJECT", "VERDICT: not REJECT", "VERDICT: cannot REJECT",
    "VERDICT: ~~REJECT~~", "VERDICT: _REJECT_", "```\nVERDICT: REJECT\n```"]) {
    check("VERDICT: APPROVE\n" + correction, null);
  }
});

test("a quoted approval cannot replace a withdrawn rejection", () => {
  check("> VERDICT: APPROVE\nVERDICT: ~~REJECT~~", null);
});

test("a mismatched fence cannot expose a vote", () => {
  check("```\nexample\n~~~\nVERDICT: APPROVE", null);
  check("~~~\nexample\n```\nVERDICT: APPROVE", null);
});

test("a quoted bullet is not a live blocker", () => {
  check("> - [ops] R1-1 No rollback step\nResolved: the plan now has a rollback step.\n\nVERDICT: APPROVE", "APPROVE");
  check("VERDICT: APPROVE\n> - [ops] No rollback.", "APPROVE");
});

test("a fenced blocker vetoes agreement without becoming a live issue", () => {
  check("VERDICT: APPROVE\n~~~\n- [ops] No rollback.", null);
  check("VERDICT: APPROVE\n```\nVERDICT: APPROVE only if tested\n```", null);
});

test("formatting the second option in a verdict template does not cast a vote", () => {
  check("VERDICT: APPROVE | ~~REJECT~~", null);
  check("My verdict: APPROVE or _request changes_", null);
});

test("a section break cannot promote an example over a heading verdict", () => {
  check("## Verdict\nREJECT\nNEEDS:\nBLOCKERS:\n- Report with VERDICT: APPROVE", null);
  check("## Verdict\nREQUEST_CHANGES only if X\nPrior result\nAPPROVE", null);
});

test("a negation survives intervening headings, quotes, fences and repeated tokens", () => {
  for (const reply of ["I cannot\n## Verdict\nAPPROVE", "> I cannot\nAPPROVE",
    "~~~\nI cannot\n~~~\nAPPROVE", "I cannot\nAPPROVE\nAPPROVE"]) check(reply, null);
});

test("a bare token in surrounding commentary is ambiguous even after reordering", () => {
  check("APPROVE\nAnalysis\nMore details", null);
  check("Analysis\n## Verdict\nAPPROVE\nMore details", null);
  check("## Verdict\nAPPROVE\nNOTES:\n- nit", "APPROVE", [], ["nit"]);
  check("APPROVE", "APPROVE");
});

test("commentary can follow a verdict heading and token", () => {
  check("## Verdict\nAPPROVE\n\nThe change is small and correct.", "APPROVE");
});

test("withdrawing or emphasizing an approval preserves the qualifier text", () => {
  const issues = [["ambiguity", "only if tested"]];
  check("VERDICT: not APPROVE only if tested", null, issues);
  check("VERDICT: ~~APPROVE~~ only if tested", null, issues);
  check("VERDICT: **APPROVE** only if tested", "REQUEST_CHANGES", issues);
  check("VERDICT: _APPROVE_ only if tested", null, issues);
});

test("another verdict cannot erase a qualification", () => {
  const issues = [["ambiguity", "(only after review)"]];
  check("VERDICT: APPROVE (only after review)\nVERDICT: REJECT", "REJECT", issues);
  check("VERDICT: APPROVE (only after review)\nVERDICT: APPROVE", "REQUEST_CHANGES", issues);
});

test("explicit notes and needs keep their tagged bullets", () => {
  check("VERDICT: APPROVE\n\nNOTES:\n- consider renaming foo\n- [ops] add a dashboard later",
    "APPROVE", [], ["consider renaming foo", "[ops] add a dashboard later"]);
  check('**Assessment**\n\nThe fix caps both endpoints at the budget.\n\nVERDICT: APPROVE\n\nNOTES:\n- [ambiguity] "(budget)" could be clearer',
    "APPROVE", [], ['[ambiguity] "(budget)" could be clearer']);
  check("VERDICT: REQUEST_CHANGES\nNEEDS:\n1. [ops] No rollback.", "REQUEST_CHANGES", [], [], ["[ops] No rollback."]);
});

test("quoting the conditions heading keeps the condition and the genuine note separate", () => {
  check("VERDICT: APPROVE\nNOTES:\n- nit\n> CONDITIONS:\n- [ops] CONDITION: back up",
    "APPROVE", [["ops", "CONDITION: back up"]], ["nit"]);
});

test("a numbered, moved or detached untagged blocker still blocks", () => {
  const issues = [["ambiguity", "Only if staging passes."]];
  check("VERDICT: APPROVE\n2) Only if staging passes.", "APPROVE", issues);
  check("- Only if staging passes.\nVERDICT: APPROVE", "APPROVE", issues);
  check("VERDICT: cannot APPROVE\n- Only if staging passes.", null, issues);
  check("VERDICT: APPROVE\n1. BLOCKER: Rollback fails.", "APPROVE", [["ambiguity", "BLOCKER: Rollback fails."]]);
});

test("a leading unknown or severity tag cannot turn into an aside when the verdict moves", () => {
  for (const tag of ["P0", "testing"]) {
    check(`- [${tag}] Missing authentication\nVERDICT: APPROVE`, "APPROVE", [["ambiguity", "Missing authentication"]]);
  }
});

test("quoting a repeated blocker preserves its visible copy", () => {
  check("- Summary: [ops] No rollback.\n> - [ops] No rollback.\nVERDICT: APPROVE", "APPROVE", [["ops", "No rollback."]]);
});

test("a blank line cannot detach an indented description or continuation", () => {
  check("VERDICT: REQUEST_CHANGES\n- [ops]\n\n  No rollback.", "REQUEST_CHANGES", [["ops", "No rollback."]]);
  check("VERDICT: APPROVE\n- [ops] CONDITION:\n\n  back up", "APPROVE", [["ops", "CONDITION: back up"]]);
});

test("a description separated from its category remains visible", () => {
  for (const marker of ["> - [ops]", "- [ops]\n## Verdict", "~~~\n- [ops]\n~~~"]) {
    check("VERDICT: APPROVE\n" + marker + "\n  No rollback.", "APPROVE", [["ambiguity", "No rollback."]]);
  }
});

test("a detached bold condition remains a blocker", () => {
  check("VERDICT: APPROVE\n- [ops]\nBLOCKERS:\n  **CONDITION:** back up", "APPROVE", [["ambiguity", "CONDITION: back up"]]);
});

test("duplicating an empty marker does not create a satisfied condition", () => {
  check("VERDICT: APPROVE\n- [ops]\n  CONDITION:\n  CONDITION:", "APPROVE", [["ambiguity", "[ops] CONDITION:"]]);
});

test("a stronger verdict preserves the blockers on both sides of an approval", () => {
  check("- [security] Keys leak.\nVERDICT: APPROVE\n- [ops] No rollback.\nVERDICT: REJECT",
    "REJECT", [["security", "Keys leak."], ["ops", "No rollback."]]);
});

test("a withdrawn first verdict still marks the start of the blocker list", () => {
  check("VERDICT: ~~REQUEST_CHANGES~~\n- [security] Keys leak.\nVERDICT: REQUEST_CHANGES\n1. [ops] No rollback.",
    "REQUEST_CHANGES", [["security", "Keys leak."], ["ops", "No rollback."]]);
});

test("a verdict moved into a continuous list does not discard the first part", () => {
  check("1. [security] Keys leak.\nVERDICT: REQUEST_CHANGES\n2) [ops] No rollback.",
    "REQUEST_CHANGES", [["security", "Keys leak."], ["ops", "No rollback."]]);
  check("- [security] Keys leak.\nVERDICT: REQUEST_CHANGES\n**Critical issues**:\n- [ops] No rollback.",
    "REQUEST_CHANGES", [["security", "Keys leak."], ["ops", "No rollback."]]);
});

test("a partial repeat after the verdict preserves the other visible blockers", () => {
  check("- [security] Keys leak.\n- [ops] No rollback.\n\nVERDICT: REJECT\n> - [security] Keys leak.\n- [ops] No rollback.",
    "REJECT", [["security", "Keys leak."], ["ops", "No rollback."]]);
});

test("plain approvals stay clean", () => {
  for (const suffix of ["", ".", " - looks good", " (no blockers)", "\n- None"]) check("VERDICT: APPROVE" + suffix, "APPROVE");
  check("VERDICT: APPROVE\nNOTES:\n- nit", "APPROVE", [], ["nit"]);
  check("**Verdict:** APPROVE\n\nAll earlier blockers are fixed.", "APPROVE");
  check('R1-1 (budget cap): resolved by the min() in formatEstimate.\nR2-1: resolved.\n\nVERDICT: APPROVE\n\nNOTES:\n- the label could say "limit"',
    "APPROVE", [], ['the label could say "limit"']);
});

test("conditions and dissent keep their blockers separate from notes", () => {
  check("VERDICT: APPROVE\n- [ops] CONDITION: back up the database before step 3\n\nNOTES:\n- fine otherwise",
    "APPROVE", [["ops", "CONDITION: back up the database before step 3"]], ["fine otherwise"]);
  check("VERDICT: REQUEST_CHANGES\n- [correctness] core/run-cost.js:307 the total is not capped\n\nNOTES:\n- nit",
    "REQUEST_CHANGES", [["correctness", "core/run-cost.js:307 the total is not capped"]], ["nit"]);
});

test("A bold Notes heading with the colon after the bold ends the blocker list", () => {
  const r = parseReview("### Review\n\nThe diff is correct.\n\n**Verdict**: APPROVE\n\n**Notes**:\n- [scope] docs could mention X", { notes: true });
  assert.equal(r.verdict, "APPROVE");
  assert.deepEqual(r.criticalIssues, []);
  assert.deepEqual(r.notes, ["[scope] docs could mention X"]);
  const needs = parseReview("VERDICT: REQUEST_CHANGES\n- [correctness] missing test\n\n**Needs**:\n- core/run-cost.js", { notes: true });
  assert.deepEqual(needs.needs, ["core/run-cost.js"]);
});

test("A repeated reply-format line casts no vote, but a hedge between two verdicts still does", () => {
  const format = "End with a line by itself in exactly this form: VERDICT: APPROVE   (or VERDICT: REQUEST_CHANGES, or VERDICT: REJECT).";
  check(`VERDICT: APPROVE\n\nlooks good for: ${format}`, "APPROVE");
  check("VERDICT: APPROVE\n**Verdict**: APPROVE | REQUEST_CHANGES | REJECT", "APPROVE");
  check(`VERDICT: REJECT\n${format}`, "REJECT");
  check(format, null);
  check("VERDICT: APPROVE\nVerdict: APPROVE / REJECT", null);
  check("VERDICT: APPROVE\nMy verdict would be REJECT if CI fails.", null);
});
