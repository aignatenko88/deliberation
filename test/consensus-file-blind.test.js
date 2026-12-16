// test/consensus-file-blind.test.js - a reviewer that cannot read the repo: where its
// blockers are read from, what it may ask for, and files replaced on a revision.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const loop = require("../core/consensus-loop.js");
const { parseReview } = require("../core/provider.js");
const { jsonServer: buildServer } = require("./_helpers.js");

const parse = (/** @type {string[]} */ lines) => parseReview(lines.join("\n"), { notes: true });

test("FBP1: blockers are the list after the VERDICT line; bracketed bullets before it are dropped", () => {
  const r = parse([
    "## Review",
    "- **[correctness]** every error is wrapped as terminal",
    "- **[ops]** the probe can hold the queue",
    "- [scope] a thought that did not make the final list",
    "",
    "VERDICT: REQUEST_CHANGES",
    "- [correctness] store.js:120 turns every save error into a terminal stop",
    "- [ops] worker.js: the health check holds the queue past its deadline",
    "",
    "NOTES:",
    "- naming is fine",
  ]);
  assert.equal(r.verdict, "REQUEST_CHANGES");
  assert.deepEqual(r.criticalIssues.map((c) => c.category), ["correctness", "ops"]);
  assert.match(r.criticalIssues[0].description, /^store\.js:120/);
  assert.deepEqual(r.notes, ["naming is fine"]);
});

test("FBP2: with no list after the VERDICT line, a dissent keeps every bullet before it", () => {
  const r = parse(["- [security] token leaks into the log", "- see [weird] tag here", "", "VERDICT: REQUEST_CHANGES"]);
  assert.equal(r.criticalIssues.length, 2);
});

test("FBP3: an approval with only a stray bracket before the VERDICT line has no blocker; the line is a note", () => {
  const r = parse(["Looks right.", "- the parser reads `- [category]`", "lines into criticalIssues, which is fine", "", "VERDICT: APPROVE", "", "NOTES:", "- ship it"]);
  assert.equal(r.verdict, "APPROVE");
  assert.deepEqual(r.criticalIssues, []);
  assert.equal(r.notes && r.notes.length, 2);
  assert.match(String(r.notes && r.notes[1]), /^\[ambiguity\] lines into criticalIssues/);
});

test("FBP4: an approval still carries a blocker or a condition written in the blocker format before the VERDICT line", () => {
  const blocker = parse(["- [security] the token is logged in clear text", "", "VERDICT: APPROVE"]);
  assert.deepEqual(blocker.criticalIssues.map((c) => c.category), ["security"]);
  const tagged = parse(["- [P0] [ops] no rollback step", "", "VERDICT: APPROVE"]);
  assert.deepEqual(tagged.criticalIssues.map((c) => c.category), ["ops"]);
  const condition = parse(["- [ops] CONDITION: a backup exists, before step 3", "", "VERDICT: APPROVE"]);
  assert.equal(condition.criticalIssues.length, 1);
  assert.match(condition.criticalIssues[0].description, /^CONDITION:/);
});

test("FBP5: the NEEDS block is returned as needs and never read as a blocker; a reply without VERDICT keeps every bullet", () => {
  const r = parse(["VERDICT: REQUEST_CHANGES", "- [correctness] the fix commit is not attached", "NOTES:", "- n1", "NEEDS:", "- the diff of commit abc123, round 2 is about it", "- [ops] output of the test run", "## After", "- [ops] not a need"]);
  assert.deepEqual(r.needs, ["the diff of commit abc123, round 2 is about it", "[ops] output of the test run"]);
  assert.deepEqual(r.notes, ["n1"]);
  assert.equal(r.criticalIssues.length, 2, "the bullet after the heading is outside the block");
  const capped = parse(["VERDICT: APPROVE", "NEEDS:", ...Array.from({ length: 14 }, (_, i) => `- file-${i}.txt`)]);
  assert.equal(capped.needs && capped.needs.length, 10);
  const loose = parse(["**Verdict**: REQUEST_CHANGES", "- [ops] x y z"]);
  assert.equal(loose.criticalIssues.length, 1);
  const legacy = parseReview("- [ops] a\nVERDICT: APPROVE\nNEEDS:\n- [ops] b");
  assert.deepEqual(Object.keys(legacy), ["verdict", "criticalIssues"]);
  assert.equal(legacy.criticalIssues.length, 2, "without opts.notes the parse is unchanged");
});

test("FBP6: a numbered list is read like a dashed one, so it can block an approval or carry a condition", () => {
  const blocker = parse(["VERDICT: APPROVE", "1. [correctness] store.js:120 drops the save error"]);
  assert.deepEqual(blocker.criticalIssues, [{ category: "correctness", description: "store.js:120 drops the save error" }]);
  const condition = parse(["VERDICT: APPROVE", "1. [ops] CONDITION: a backup exists, before step 3"]);
  assert.deepEqual(condition.criticalIssues, [{ category: "ops", description: "CONDITION: a backup exists, before step 3" }]);
  const dissent = parse(["VERDICT: REQUEST_CHANGES", "1. [security] the token is logged", "2) [ops] no rollback step"]);
  assert.deepEqual(dissent.criticalIssues.map((c) => c.category), ["security", "ops"]);
  const before = parse(["1. **[scope]** the plan drops step 4", "2. see [weird] tag here", "", "VERDICT: APPROVE"]);
  assert.deepEqual(before.criticalIssues.map((c) => c.category), ["scope"]);
  assert.deepEqual(before.notes, ["[ambiguity] tag here"]);
  const plain = parse(["VERDICT: APPROVE", "1. looks fine", "2) nothing to add", "1.5 [ops] is a version, not a list item"]);
  assert.deepEqual(plain.criticalIssues, []);
});

test("FBP7: a numbered line under a category-only line is its description, and stray bullets after the verdict keep the earlier blockers", () => {
  const heading = parse(["VERDICT: APPROVE", "**[security]**", "1. Token is logged in auth.js:42"]);
  assert.deepEqual(heading.criticalIssues, [{ category: "security", description: "1. Token is logged in auth.js:42" }]);
  const dashed = parse(["VERDICT: REQUEST_CHANGES", "- [ops]", "1) Backup before step 3"]);
  assert.deepEqual(dashed.criticalIssues, [{ category: "ops", description: "1) Backup before step 3" }]);
  const fileRef = parse(["VERDICT: APPROVE", "**[security]**", "1. [auth.js:42] the token is logged"]);
  assert.deepEqual(fileRef.criticalIssues, [{ category: "security", description: "1. [auth.js:42] the token is logged" }]);
  const tagged = parse(["**[security]**", "1. see [docs] the token is logged", "VERDICT: APPROVE"]);
  assert.deepEqual(tagged.criticalIssues, [{ category: "security", description: "1. see [docs] the token is logged" }]);
  assert.deepEqual(tagged.notes, [], "the line taken as a description is not read again as a bullet");
  const once = ["VERDICT: REQUEST_CHANGES", "- [ops]", "1. Update [config](config.json) before deploy"];
  assert.deepEqual(parse(once).criticalIssues, [{ category: "ops", description: "1. Update [config](config.json) before deploy" }]);
  assert.equal(parseReview(once.join("\n")).criticalIssues.length, 1, "also without opts.notes");
  const bare = parse(["VERDICT: APPROVE", "**[security]**", "1. [ops]"]);
  assert.deepEqual(bare.criticalIssues, [{ category: "security", description: "1. [ops]" }], "two categories and no text still block an approval");
  const bareThenText = parse(["VERDICT: APPROVE", "**[security]**", "1. [ops]", "no rollback step"]);
  assert.deepEqual(bareThenText.criticalIssues, [{ category: "security", description: "1. [ops]" }, { category: "ops", description: "no rollback step" }]);
  const next = parse(["VERDICT: APPROVE", "**[security]**", "1. [ops] no rollback step"]);
  assert.deepEqual(next.criticalIssues, [{ category: "ops", description: "no rollback step" }], "a numbered item with its own category starts a new bullet");
  const dissent = parse(["- [security] the token is logged", "VERDICT: REQUEST_CHANGES", "1. See [docs] for the fix"]);
  assert.deepEqual(dissent.criticalIssues.map((c) => c.category), ["security", "ambiguity"]);
  const approval = parse(["- [security] the token is logged", "- see [weird] tag here", "VERDICT: APPROVE", "1. Merge the [PR](https://example.com/1) when green"]);
  assert.deepEqual(approval.criticalIssues.map((c) => c.category), ["security", "ambiguity"]);
  assert.deepEqual(approval.notes, ["[ambiguity] tag here"]);
  const repeat = parse(["1. Noted [ops] backup exists", "VERDICT: APPROVE", "1. CONDITION: [ops] backup exists"]);
  assert.deepEqual(repeat.criticalIssues, [{ category: "ops", description: "backup exists" }], "an aside does not make a later blocker a repeat");
  assert.deepEqual(parse(["- see [ops] no rollback", "- [ops] no rollback", "VERDICT: APPROVE"]).criticalIssues, [{ category: "ops", description: "no rollback" }]);
  const boldVerdict = parse(["**VERDICT: APPROVE** (see [notes] below)"]);
  assert.deepEqual(boldVerdict.criticalIssues, [], "a bracket on the verdict line itself is an aside, not a blocker");
  assert.deepEqual(boldVerdict.notes, ["[ambiguity] below)"]);
  const otherTag = parse(["- Checked [tests](https://example.com/ci), all pass", "- [scope] thinking aloud", "VERDICT: REQUEST_CHANGES", "- [bug] the sum is wrong"]);
  assert.deepEqual(otherTag.criticalIssues, [{ category: "ambiguity", description: "the sum is wrong" }], "a bullet that leads with any tag after the verdict replaces the earlier ones");
  assert.deepEqual(parse(["- [scope] thinking aloud", "VERDICT: APPROVE", "1. [P0] [bug] the sum is wrong"]).criticalIssues, [{ category: "ambiguity", description: "the sum is wrong" }]);
  const prefixed = parse(["- Checked [tests](https://example.com/ci), all pass", "- [scope] checked, fine", "VERDICT: REQUEST_CHANGES", "- Blocker: [security] the token is logged"]);
  assert.deepEqual(prefixed.criticalIssues, [{ category: "security", description: "the token is logged" }], "a dashed bullet after the verdict replaces the earlier ones, as before");
  const verdictBullet = parse(["**VERDICT: APPROVE** [notes]", "1. CONDITION: [ops] backup exists"]);
  assert.deepEqual(verdictBullet.criticalIssues, [{ category: "ops", description: "backup exists" }], "the verdict line takes no text from the lines after it");
  const tilde = parse(["VERDICT: APPROVE", "**[security]**", "1. [ops] ~"]);
  assert.deepEqual(tilde.criticalIssues, [{ category: "security", description: "1. [ops]" }]);
  const ownText = parse(["VERDICT: APPROVE", "- [security]", "1. CONDITION: [ops]", "a backup exists, before step 3"]);
  assert.deepEqual(ownText.criticalIssues, [{ category: "security", description: "1. CONDITION: [ops]" }, { category: "ops", description: "a backup exists, before step 3" }], "a numbered line with a tag and no text keeps the text on the line below it");
  for (const link of ["1. [docs][1] explains the fix", "1. [docs][ref] explains the fix", "1. [docs]: https://example.com/fix", "1. [docs](https://example.com/fix) explains it", "1. [ops](https://example.com/runbook) has the steps", "1. [ops][runbook] has the steps", "1. [docs]: guide.md", "1. [ops]: docs/runbook.md 'Runbook'", "1. [docs][ops] explains the fix", "1. [docs]: <my guide.md>", "1. [ops]: <docs/my runbook.md> 'Runbook'"]) {
    const kept = parse(["- [security] the token is logged", "VERDICT: REQUEST_CHANGES", link]);
    assert.equal(kept.criticalIssues[0].description, "the token is logged", `a link is not a tag: ${link}`);
  }
  const splitLink = parse(["- [security] the token is logged", "VERDICT: REQUEST_CHANGES", "1. [docs]:", "guide.md"]);
  assert.deepEqual(splitLink.criticalIssues.map((c) => c.description), ["the token is logged", "guide.md"], "a link definition with its target on the next line is not a tag");
  assert.deepEqual(parse(["- [scope] thinking aloud", "VERDICT: REQUEST_CHANGES", "1. [P0][security] the token is logged"]).criticalIssues.map((c) => c.category), ["security"]);
  assert.deepEqual(parse(["- [scope] thinking aloud", "VERDICT: REQUEST_CHANGES", "1. [sev1][ops] no rollback step"]).criticalIssues, [{ category: "ops", description: "no rollback step" }], "a severity label may stand directly before the tag");
  assert.deepEqual(parse(["- [scope] thinking aloud", "VERDICT: REQUEST_CHANGES", "1. [bug]: the sum is wrong"]).criticalIssues, [{ category: "ambiguity", description: "the sum is wrong" }], "a tag with a colon and a sentence is not a link definition");
  const borrowed = parse(["- [security] revoke the token", "VERDICT: REQUEST_CHANGES", "1. [ops]", "2. Back up before step 3"]);
  assert.deepEqual(borrowed.criticalIssues, [{ category: "security", description: "revoke the token" }, { category: "ops", description: "2. Back up before step 3" }], "a bullet that takes its text from a numbered line does not replace the earlier ones");
  const borrowedDash = parse(["- [security] revoke the token", "VERDICT: REQUEST_CHANGES", "- [ops]", "1. Back up before step 3"]);
  assert.deepEqual(borrowedDash.criticalIssues.map((c) => c.category), ["security", "ops"]);
  const verdictTag = parse(["**VERDICT: REQUEST_CHANGES** [notes]", "1. CONDITION: [ops] backup exists"]);
  assert.deepEqual(verdictTag.criticalIssues, [{ category: "ops", description: "backup exists" }], "the verdict line takes no numbered line that is a blocker of its own, under any verdict");
  assert.deepEqual(parseReview("**VERDICT: REQUEST_CHANGES** [notes]\n1. CONDITION: [ops] backup exists").criticalIssues, [{ category: "ops", description: "backup exists" }], "also without opts.notes");
  assert.equal(parseReview("**VERDICT: APPROVE** [notes]\n1. looks fine").criticalIssues.length, 1, "without opts.notes a verdict line with a bracket still takes plain numbered text, as before");
  const boldLabel = ["**VERDICT**: REQUEST_CHANGES [notes]", "1. Blocker: [security] revoke the token"];
  assert.deepEqual(parse(boldLabel).criticalIssues, [{ category: "security", description: "revoke the token" }], "a verdict line in any form it is read from takes no tagged numbered line");
  assert.deepEqual(parseReview(boldLabel.join("\n")).criticalIssues, [{ category: "security", description: "revoke the token" }], "also without opts.notes");
  assert.deepEqual(parse(["**VERDICT**: REQUEST_CHANGES [notes]", "1. [bug] the sum is wrong"]).criticalIssues, [{ category: "ambiguity", description: "the sum is wrong" }]);
  const labelled = ["VERDICT: REQUEST_CHANGES", "- [ops]", "1. CONDITION: [security] rotate the token before merge"];
  assert.deepEqual(parse(labelled).criticalIssues, [{ category: "security", description: "rotate the token before merge" }], "a numbered condition with its own category and text is not the description of the heading above it");
  assert.deepEqual(parseReview(labelled.join("\n")).criticalIssues, [{ category: "security", description: "rotate the token before merge" }], "also without opts.notes");
  const labelledNote = parse(["- [ops]", "1. CONDITION: [security] rotate the token before merge", "VERDICT: APPROVE"]);
  assert.deepEqual(labelledNote.criticalIssues, [{ category: "ops", description: "1. CONDITION: [security] rotate the token before merge" }], "where it would only be a note, the heading keeps it and the approval is blocked");
  assert.deepEqual(labelledNote.notes, []);
  const verdictWord = parse(["- [verdict: REQUEST_CHANGES] [security]", "1. see [docs] the token is logged", "VERDICT: APPROVE"]);
  assert.deepEqual(verdictWord.criticalIssues, [{ category: "security", description: "1. see [docs] the token is logged" }], "a heading that holds verdict text keeps a line that would only be a note");
  assert.deepEqual(verdictWord.notes, []);
  const unknownCondition = ["VERDICT: APPROVE", "- [ops]", "1. [bug] CONDITION: a backup exists before step 3"];
  assert.deepEqual(parse(unknownCondition).criticalIssues, [{ category: "ambiguity", description: "CONDITION: a backup exists before step 3" }], "a numbered condition stays a bullet of its own under any tag");
  assert.deepEqual(parseReview(unknownCondition.join("\n")).criticalIssues, [{ category: "ambiguity", description: "CONDITION: a backup exists before step 3" }], "also without opts.notes");
  assert.deepEqual(parse(["VERDICT: REQUEST_CHANGES", "- [ops]", "1. [bug] the sum is wrong"]).criticalIssues, [{ category: "ambiguity", description: "the sum is wrong" }], "a numbered line that leads with a tag is a bullet of its own");
  assert.deepEqual(parse(["- [ops]", "1. [bug] the sum is wrong", "VERDICT: APPROVE"]).criticalIssues, [{ category: "ops", description: "1. [bug] the sum is wrong" }], "but not where it would only be a note");
  const onePass = parse(["- [scope] the plan is too wide", "VERDICT: APPROVE", "- [ops]", "1. [high] priority [security] CONDITION: rotate the token before merge"]);
  assert.deepEqual(onePass.criticalIssues, [{ category: "security", description: "CONDITION: rotate the token before merge" }], "the lines after the verdict are read once, by the rules of the final result");
  const labelCondition = parse(["- [scope] the plan is too wide", "VERDICT: APPROVE", "1. Blocker: [security] CONDITION: rotate the token before merge"]);
  assert.deepEqual(labelCondition.criticalIssues, [{ category: "security", description: "CONDITION: rotate the token before merge" }], "a numbered condition replaces the earlier bullets even behind a label");
  for (const tail of [["1. See [ops] no rollback step", "- [ops] no rollback step"], ["- [ops] no rollback step", "1. See [ops] no rollback step"]]) {
    const repeated = parse(["- [scope] thinking aloud", "VERDICT: REQUEST_CHANGES", ...tail]);
    assert.deepEqual(repeated.criticalIssues, [{ category: "ops", description: "no rollback step" }], `a bullet that repeats numbered prose still replaces the earlier ones: ${tail[0]}`);
  }
  assert.deepEqual(parse(["**VERDICT: REQUEST_CHANGES** [notes]", "1. See [docs] for the fix"]).criticalIssues, [{ category: "ambiguity", description: "for the fix" }], "a verdict line does not take numbered prose that has a tag of its own");
  assert.deepEqual(parse(["**[security]**", "1. [ops] no rollback step", "VERDICT: APPROVE"]).criticalIssues, [{ category: "ops", description: "no rollback step" }], "before the verdict of an approval a numbered line that leads with a known category counts on its own");
  const verdictAlone = parse(["**VERDICT: APPROVE** [notes]", "1. looks fine"]);
  assert.deepEqual([verdictAlone.criticalIssues, verdictAlone.notes], [[], []], "the verdict line of an approval takes no text from the line after it");
  for (const condition of ["1. [docs][ops] CONDITION - take a backup", "1. [docs][ops] condition: take a backup", "1. See [ops] Condition -take a backup"]) {
    const linked = parse(["- [security] the token is logged", "VERDICT: APPROVE", condition]);
    assert.deepEqual(linked.criticalIssues.map((c) => c.category), ["ops"], `a numbered condition replaces the earlier bullets with a colon or a hyphen, in any case: ${condition}`);
  }
  assert.deepEqual(parse(["- [security] the token is logged", "VERDICT: APPROVE", "1. [docs][ops] conditions apply to the backup"]).criticalIssues.map((c) => c.category), ["security", "ops"], "the word alone is not a condition");
  for (const severity of ["P0", "S1", "sev1", "sev-2", "sev 3", "blocker", "critical", "high", "medium", "low", "major", "minor"]) {
    const led = parse(["- [scope] thinking aloud", "VERDICT: REQUEST_CHANGES", `1. [${severity}][security] the token is logged`]);
    assert.deepEqual(led.criticalIssues, [{ category: "security", description: "the token is logged" }], `a severity label may stand directly before the tag: ${severity}`);
  }
  for (const link of ['1. [docs]: guide.md "Guide"', "1. [docs]: guide.md (Guide)"]) {
    assert.equal(parse(["- [security] the token is logged", "VERDICT: REQUEST_CHANGES", link]).criticalIssues[0].description, "the token is logged", `a link definition with a title is not a tag: ${link}`);
  }
  assert.deepEqual(parse(["VERDICT: REQUEST_CHANGES", "1. [docs] the [ops] rollout and its [security] review are missing"]).criticalIssues.map((c) => c.category), ["ops"], "a line takes the first known category on it");
  const repeats = parse(["- [ops] no rollback step", "- see [ops] no rollback step", "- see [docs] for the fix", "- see [docs] for the fix", "VERDICT: APPROVE"]);
  assert.deepEqual(repeats.criticalIssues, [{ category: "ops", description: "no rollback step" }], "a note that repeats a blocker does not double it");
  assert.deepEqual(repeats.notes, ["[ambiguity] for the fix"], "a note that repeats a blocker or another note is listed once");
  assert.deepEqual(parse(["- [security] the token is logged", "VERDICT: APPROVE", "1. [docs][ops] for the previous CONDITION: take a backup"]).criticalIssues.map((c) => c.category), ["security", "ops"], "a condition marker inside the text does not make the line a condition");
  const tail = (line) => parse(["- [scope] thinking aloud", "VERDICT: REQUEST_CHANGES", line]).criticalIssues.map((c) => c.category);
  const place40 = `a.js:${"1".repeat(35)}`;
  for (const [line, category] of [
    ["1. [auth.js:42] [security] the token is logged", "security"],
    ["1. [auth.js:42] **[security]** the token is logged", "security"],
    ["1. **[security]** the token is logged", "security"],
    ["1. [ security ] the token is logged", "security"],
    ["1. [ P0 ][security] the token is logged", "security"],
    ["1. [data_loss] rows are dropped", "ambiguity"],
    [`1. [${place40}] [security] the token is logged`, "security"],
    ["1. [a:1] [b:2] [c:3] [security] the token is logged", "security"],
  ]) assert.deepEqual(tail(line), [category], `a numbered line that leads with its tag replaces the earlier bullets: ${line}`);
  for (const [line, category] of [
    [`1. [${place40}1] [security] the token is logged`, "security"],
    ["1. [a:1] [b:2] [c:3] [d:4] [security] the token is logged", "security"],
    ["1. [see [docs] [security] the token is logged", "security"],
    ["1. [v2] see [docs] for the fix", "ambiguity"],
    ["10. See [docs] for the fix", "ambiguity"],
  ]) assert.deepEqual(tail(line), ["scope", category], `a numbered line that does not lead with its tag keeps the earlier bullets: ${line}`);
  assert.deepEqual(tail("- see step 2. of the [ops] rollout"), ["ops"], "a number inside a dashed bullet does not make it a numbered line");
  assert.deepEqual(tail("1. [bug]: the token is logged twice"), ["ambiguity"], "a tag with a colon and a sentence after it is a tag, not a link definition");
  assert.deepEqual(parse(["- [security] the token is logged", "VERDICT: REQUEST_CHANGES", "- [ops]", "4.8.0 breaks the rollout"]).criticalIssues,
    [{ category: "ops", description: "4.8.0 breaks the rollout" }], "text that only starts with a number is not a numbered line, so the bullet above it replaces");
  const format = parse(["- [scope] thinking aloud", "VERDICT: REQUEST_CHANGES", "1. [security] the token is logged"]);
  assert.deepEqual(format.criticalIssues.map((c) => c.category), ["security"], "a category bullet after the verdict still replaces the earlier ones");
});

test("FBP8: the list after the verdict starts at the line the verdict is read from, not at a quoted one", () => {
  const quoted = parse(["VERDICT: APPROVE", "- [bug] typo in the name", "`VERDICT: APPROVE` is the line a reply ends with."]);
  assert.equal(quoted.verdict, "APPROVE");
  assert.deepEqual(quoted.criticalIssues, [{ category: "ambiguity", description: "typo in the name" }]);
  const template = parse(["- [bug] an early remark", "VERDICT: APPROVE", "1. [ops] no rollback step", "VERDICT: APPROVE | REQUEST_CHANGES | REJECT"]);
  assert.deepEqual(template.criticalIssues, [{ category: "ops", description: "no rollback step" }]);
  assert.deepEqual(template.notes, []);
  const two = parse(["- [security] Tokens are logged", "Verdict: approve only after the backup", "1. [ops] CONDITION: Back up before deploying", "VERDICT: APPROVE"]);
  assert.deepEqual(two.criticalIssues, [
    { category: "security", description: "Tokens are logged" },
    { category: "ops", description: "CONDITION: Back up before deploying" },
  ]);
});

test("FBP9: a bold CONDITION line with a tag is the text of the heading above it and still a bullet of its own", () => {
  const both = parse(["VERDICT: APPROVE", "- [ops]", "**CONDITION:** [security]", "Rotate the leaked token before deployment"]);
  assert.deepEqual(both.criticalIssues, [
    { category: "ops", description: "CONDITION: [security]" },
    { category: "security", description: "Rotate the leaked token before deployment" },
  ]);
  const text = parse(["VERDICT: APPROVE", "- [ops]", "**CONDITION:** rotate the token before merge"]);
  assert.deepEqual(text.criticalIssues, [{ category: "ops", description: "CONDITION: rotate the token before merge" }]);
  const before = parse(["- [ops]", "**CONDITION:** [security]", "Rotate the leaked token before deployment", "VERDICT: APPROVE"]);
  assert.deepEqual(before.criticalIssues, [{ category: "ops", description: "CONDITION: [security]" }]);
  assert.deepEqual(before.notes, ["[security] Rotate the leaked token before deployment"]);
});

test("FBP10: a line is a verdict line by its raw text, so one that only quotes a verdict is never the text of a bullet", () => {
  const quoted = parse(["- [security] The token is logged", "VERDICT: APPROVE", "- [ops]", "**CONDITION:** Add a test for `VERDICT: REJECT` before merging."]);
  assert.deepEqual(quoted.criticalIssues, [{ category: "security", description: "The token is logged" }]);
  const above = parse(["VERDICT: REQUEST_CHANGES", "- `VERDICT: APPROVE` [ops]", "1. See [bug] the fix"]);
  assert.deepEqual(above.criticalIssues, [{ category: "ambiguity", description: "the fix" }]);
  const heading = parse(["VERDICT: REQUEST_CHANGES", "- [ops]", "Verdict:"]);
  assert.deepEqual(heading.criticalIssues, []);
  // An underscore before the token: only the sentinel form reads this line as a verdict line.
  const sentinel = parse(["**VERDICT: _REQUEST_CHANGES until fixed_** [ops]", "1. See [bug] missing input validation"]);
  assert.equal(sentinel.verdict, "REQUEST_CHANGES");
  assert.deepEqual(sentinel.criticalIssues, [{ category: "ambiguity", description: "missing input validation" }]);
  const stop = parse(["VERDICT: REQUEST_CHANGES", "- [ops]", "Verdict: _APPROVE once the test is in_"]);
  assert.deepEqual(stop.criticalIssues, []);
});

test("FBL1: the blocker format asks for one point and its place; needs of the last round reach the report", () => {
  let s = loop.initConsensusLoop({ plan: "p", quorumFloor: 1, maxRounds: 1, frame: { decision: "d", bar: "b" } });
  const { peerPrompt, blindPrompt } = loop.prepareRound(s);
  for (const p of [peerPrompt, blindPrompt]) assert.match(p, /one point per blocker line, and name the part of the plan or the file and place/);
  assert.doesNotMatch(peerPrompt, /You cannot open files/, "the note is added per voice, not in the shared prompt");
  s = loop.recordBlindVerdict(s, "APPROVE");
  s = loop.addOpinions(s, [{ source: "gemini", structured: true, isError: false, verdict: "APPROVE", criticalIssues: [], needs: ["the fix diff"] }]);
  s = loop.submitAdjudication(s, { verdict: "APPROVE", decisions: [] });
  assert.equal(s.status, "converged");
  const out = /** @type {any} */ (loop.finalize(s));
  assert.deepEqual(out.unmetNeeds.map((/** @type {any} */ x) => x.text), ["the fix diff"]);
  assert.match(out.finalReport, /\*\*Not seen by the reviewer\*\* \(1\), asked for in the last round:\n- gemini: the fix diff/);
});

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delib-fb-")));
function repo() {
  const root = tmp();
  fs.writeFileSync(path.join(root, "plan.md"), "PLAN v1");
  fs.writeFileSync(path.join(root, "fix.diff"), "DIFF v1");
  return root;
}
/** @param {string} name @param {boolean} walks @param {string|((n:number)=>string)} reply  a function gets the 0-based call number */
function voice(name, walks, reply) {
  /** @type {any[]} */ const reqs = [];
  const provider = {
    name,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false, walksFilesystem: walks },
    async health() { return { ok: true }; },
    async ask(/** @type {any} */ req) {
      reqs.push(req);
      const fileDelivery = walks ? undefined : (req.files || []).map((/** @type {any} */ f) => ({ id: f.id || f.path, path: f.path, channel: f.channel, delivered: true }));
      const text = typeof reply === "function" ? reply(reqs.length - 1) : reply;
      return { provider: name, model: "m", isError: false, text, ms: 1, ...(fileDelivery ? { fileDelivery } : {}) };
    },
  };
  return { provider, reqs };
}
const config = (/** @type {any} */ consensus = {}) => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, orientation: { enabled: false }, consensus: { quorumFloor: 1, ...consensus } });
let seq = 900;
async function step(/** @type {any} */ srv, /** @type {any} */ args) {
  const res = await srv.handle({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name: "consensus-step", arguments: args } });
  return JSON.parse(res.result.content[0].text);
}
const NEEDY = "VERDICT: REQUEST_CHANGES\n- [correctness] fix.diff is not attached, so the fix cannot be judged\nNOTES:\n- fine otherwise\nNEEDS:\n- fix.diff, the round is about it";

test("FBS1: only a voice that cannot read the repo gets the note; its needs ride on the opinion", async () => {
  const root = repo();
  const walker = voice("codex", true, "VERDICT: APPROVE");
  const blind = voice("grok", false, NEEDY);
  const srv = buildServer({ providers: [walker.provider, blind.provider], getConfig: () => config() });
  const sid = (await step(srv, { action: "init", prompt: "ship it", cwd: root, files: [{ path: "plan.md" }] })).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.match(blind.reqs[0].prompt, /^Files under review are attached below/);
  assert.match(blind.reqs[0].prompt, /You cannot open files or run commands\./);
  assert.ok(blind.reqs[0].prompt.indexOf("You cannot open files") < blind.reqs[0].prompt.indexOf("## Decision to sign off"));
  assert.doesNotMatch(walker.reqs[0].prompt, /You cannot open files/);
  for (const r of [walker.reqs[0], blind.reqs[0]]) assert.equal("fileBlindNote" in r, false, "the note is never a request field");
  const byName = Object.fromEntries(dp.opinions.map((/** @type {any} */ o) => [o.source, o]));
  assert.deepEqual(byName.grok.needs, ["fix.diff, the round is about it"]);
  assert.equal("needs" in byName.codex, false);
});

test("FBS2: files on submit_revision replace the list for the next round", async () => {
  const root = repo();
  const blind = voice("grok", false, NEEDY);
  const srv = buildServer({ providers: [blind.provider], getConfig: () => config() });
  const sid = (await step(srv, { action: "init", prompt: "ship it", cwd: root, files: [{ path: "plan.md" }] })).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id: dp.opinions[0].criticalIssues[0].id, source: "grok", category: "correctness", description: "", action: "accept" }] });
  const bad = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "attach the diff", files: [{ path: "nope.diff" }] });
  assert.equal(bad.error, "review-file-invalid");
  assert.equal((await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "x", files: [{ path: "plan.md" }], cwd: os.tmpdir() })).error, "cwd-mismatch");
  assert.equal((await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "x", files: [{ dir: "." }] })).error, "invalid-files");
  const rev = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "attach the diff", files: [{ path: "plan.md" }, { path: "fix.diff" }] });
  assert.equal(rev.round, 2, JSON.stringify(rev));
  assert.deepEqual(rev.reviewFiles, ["plan.md", "fix.diff"]);
  assert.match(rev.blindPrompt, /- fix\.diff/);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  const dp2 = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.deepEqual(dp2.reviewFiles, ["plan.md", "fix.diff"]);
  assert.deepEqual(blind.reqs[1].files.filter((/** @type {any} */ f) => f.channel === "review").map((/** @type {any} */ f) => [f.path, f.text]), [["plan.md", "PLAN v1"], ["fix.diff", "DIFF v1"]]);
});

test("FBS3: a loop without files can get them on a revision, with cwd; a revision without files keeps the list", async () => {
  const root = repo();
  const blind = voice("grok", false, NEEDY);
  const srv = buildServer({ providers: [blind.provider], getConfig: () => config() });
  const sid = (await step(srv, { action: "init", prompt: "ship it" })).sessionId;
  const round = async (/** @type {any} */ revision) => {
    await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
    const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
    await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id: dp.opinions[0].criticalIssues[0].id, source: "grok", category: "correctness", description: "", action: "accept" }] });
    return step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "next", diffSummary: "x", ...revision });
  };
  assert.equal(blind.reqs.length, 0);
  assert.equal((await round({ files: [{ path: "fix.diff" }] })).error, "cwd-required");
  const rev = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "x", files: [{ path: "fix.diff" }], cwd: root });
  assert.deepEqual(rev.reviewFiles, ["fix.diff"]);
  assert.equal((blind.reqs[0].files || []).length, 0, "round 1 had no files");
  const kept = await round({});
  assert.equal(kept.round, 3);
  assert.equal("reviewFiles" in kept, false);
  assert.deepEqual(blind.reqs[1].files.map((/** @type {any} */ f) => f.path), ["fix.diff"]);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
  await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.deepEqual(blind.reqs[2].files.map((/** @type {any} */ f) => f.path), ["fix.diff"]);
});

test("FBS4: what the reviewer still asked for in the closing round is in the terminal reply", async () => {
  const blind = voice("grok", false, "VERDICT: APPROVE\nNOTES:\n- ok\nNEEDS:\n- the migration log");
  const srv = buildServer({ providers: [blind.provider], getConfig: () => config({ maxRounds: 1 }) });
  const sid = (await step(srv, { action: "init", prompt: "ship it" })).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  await step(srv, { action: "dispatch_peers", sessionId: sid });
  const end = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] });
  assert.equal(end.status, "converged");
  assert.deepEqual(end.unmetNeeds, [{ source: "grok", text: "the migration log" }]);
  assert.match(end.finalReport, /Not seen by the reviewer/);
});

test("FBS5: a numbered CONDITION in the closing round ends the run as converged with that condition", async () => {
  const blind = voice("grok", false, "VERDICT: APPROVE\n1. [ops] CONDITION: a backup exists, before step 3");
  const srv = buildServer({ providers: [blind.provider], getConfig: () => config({ maxRounds: 1 }) });
  const sid = (await step(srv, { action: "init", prompt: "ship it", decision: "Ship it?", bar: "b" })).sessionId;
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.deepEqual(dp.opinions[0].criticalIssues, [{ category: "ops", description: "a backup exists, before step 3", id: "R1-1", condition: true }]);
  const end = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [{ id: "R1-1", source: "grok", category: "ops", description: "", action: "condition" }] });
  assert.equal(end.status, "converged");
  assert.deepEqual(end.conditions, [{ id: "R1-1", source: "grok", category: "ops", description: "a backup exists, before step 3" }]);
  assert.match(end.finalReport, /CONVERGED WITH CONDITIONS \(1\)/);
});

/** @param {any} srv @param {string} sid */
async function rejectRound(srv, sid) {
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ id: dp.opinions[0].criticalIssues[0].id, source: dp.opinions[0].source, category: "correctness", description: "", action: "accept" }] });
  return dp;
}

test("FBS6: a revision list that leaves a file out stops sending that file", async () => {
  const root = repo();
  const blind = voice("grok", false, NEEDY);
  const srv = buildServer({ providers: [blind.provider], getConfig: () => config() });
  const sid = (await step(srv, { action: "init", prompt: "ship it", cwd: root, files: [{ path: "plan.md" }, { path: "fix.diff" }] })).sessionId;
  await rejectRound(srv, sid);
  const rev = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "x", files: [{ path: "fix.diff" }] });
  assert.deepEqual(rev.reviewFiles, ["fix.diff"]);
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "RC" });
  const dp2 = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.deepEqual(dp2.reviewFiles, ["fix.diff"]);
  const sent = (/** @type {number} */ i) => blind.reqs[i].files.filter((/** @type {any} */ f) => f.channel === "review").map((/** @type {any} */ f) => f.path);
  assert.deepEqual(sent(0), ["plan.md", "fix.diff"]);
  assert.deepEqual(sent(1), ["fix.diff"]);
});

test("FBS7: unmetNeeds holds only what the last answering round asked for", async () => {
  const blind = voice("grok", false, (n) => (n === 0 ? NEEDY : "VERDICT: APPROVE\nNEEDS:\n- the migration log"));
  const srv = buildServer({ providers: [blind.provider], getConfig: () => config() });
  const sid = (await step(srv, { action: "init", prompt: "ship it", decision: "Ship it?", bar: "b" })).sessionId;
  const dp1 = await rejectRound(srv, sid);
  assert.deepEqual(dp1.opinions[0].needs, ["fix.diff, the round is about it"]);
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "x" });
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  await step(srv, { action: "dispatch_peers", sessionId: sid });
  const end = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] });
  assert.equal(end.status, "converged");
  assert.deepEqual(end.unmetNeeds, [{ source: "grok", text: "the migration log" }]);
  assert.doesNotMatch(end.finalReport, /fix\.diff, the round is about it/);
});

test("FBS8: submit_revision accepts the review root as cwd, also through a symlink", async () => {
  const root = repo();
  const link = path.join(tmp(), "root-link");
  fs.symlinkSync(root, link, "dir");
  const blind = voice("grok", false, NEEDY);
  const srv = buildServer({ providers: [blind.provider], getConfig: () => config() });
  const sid = (await step(srv, { action: "init", prompt: "ship it", cwd: root, files: [{ path: "plan.md" }] })).sessionId;
  await rejectRound(srv, sid);
  const same = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2", diffSummary: "x", files: [{ path: "plan.md" }, { path: "fix.diff" }], cwd: root });
  assert.deepEqual(same.reviewFiles, ["plan.md", "fix.diff"], JSON.stringify(same));
  await rejectRound(srv, sid);
  const linked = await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v3", diffSummary: "x", files: [{ path: "fix.diff" }], cwd: link });
  assert.deepEqual(linked.reviewFiles, ["fix.diff"], JSON.stringify(linked));
  assert.equal(linked.round, 3);
});

test("FBS9: a numbered CONDITION under a category heading is still a condition in the closing round", async () => {
  for (const reply of ["VERDICT: APPROVE\n- [ops]\n1. [bug] CONDITION: a backup exists, before step 3", "- [scope] the plan is too wide\nVERDICT: APPROVE\n- [ops]\n1. [high] priority [ambiguity] CONDITION: a backup exists, before step 3", "VERDICT: APPROVE\n- [ops]\n1. See [bug] CONDITION: a backup exists, before step 3"]) {
    const blind = voice("grok", false, reply);
    const srv = buildServer({ providers: [blind.provider], getConfig: () => config({ maxRounds: 1 }) });
    const sid = (await step(srv, { action: "init", prompt: "ship it", decision: "Ship it?", bar: "b" })).sessionId;
    await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
    const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
    assert.deepEqual(dp.opinions[0].criticalIssues, [{ category: "ambiguity", description: "a backup exists, before step 3", id: "R1-1", condition: true }], reply);
    const end = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [{ id: "R1-1", source: "grok", category: "ambiguity", description: "", action: "condition" }] });
    assert.equal(end.status, "converged", reply);
  }
});
