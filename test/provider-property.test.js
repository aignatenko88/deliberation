"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseReview, REVIEW_CATEGORIES } = require("../core/provider.js");

// Distinct string arguments captured at parseReview in core-review-parse and provider-false-agreement-2.
const existing = [
  "Looks solid.\n\n**Verdict**: APPROVE",
  "Verdict: REQUEST CHANGES",
  "**Verdict:** REQUEST_CHANGES",
  "verdict: reject",
  "VERDICT: approve",
  "**Verdict**: REQUEST_CHANGES\n**Critical issues**:\n- [security] no authz on the endpoint\n- `[ops]` missing rollback step",
  "- [bogus] something vague",
  "just some prose with no verdict",
  "My **Verdict:** APPROVE - ship it",
  "**Verdict**: REJECT\n...\nthe template says Verdict: APPROVE",
  "This plan [mostly] works.\n\n**Verdict**: APPROVE",
  "Verdict: DISAPPROVE",
  "My verdict: do not REJECT this",
  "Verdict: APPROVED",
  "Provide your verdict as APPROVE or REJECT below.",
  "- [P0] [security] buffer overflow on input",
  "- [security]",
  "### Verdict\n**REQUEST CHANGES**",
  "**Verdict**\nAPPROVE",
  "### **Verdict**\nAPPROVE",
  "REQUEST CHANGES\n\nThe cache regression needs a fix.",
  "APPROVE\n\n- [correctness] minor nit",
  "blah\nVERDICT: APPROVE\nmore",
  "VERDICT: REQUEST_CHANGES",
  "```\nVERDICT: REJECT\n```\nVERDICT: APPROVE",
  "I would not REJECT this; it is fine.",
  "Some commentary with no decision.",
  "VERDICT: REQUEST_CHANGES\n- **[security]**\n  the endpoint has no authz check",
  "VERDICT: APPROVE\n- [correctness] **\n\nnext paragraph",
  "VERDICT: REQUEST_CHANGES\n- [ops] missing rollback step",
  "- [scope] \n- [perf-ish] should not be swallowed",
  "- [security]\nFinal verdict - APPROVE",
  "Some analysis here.\nAPPROVE\nMore detail follows.",
  "APPROVE\nrationale follows",
  "rationale first\nREJECT",
  "Review.\n\n- [scope] Plan body is only \"ping\": no goal.\n- [correctness] No acceptance criteria.\n\nVERDICT: REJECT\n- [scope] Plan body is only \"ping\": no goal.\n- [correctness] No acceptance criteria.",
  "- [ops] No  rollback plan\n- [ops] no rollback plan\n- [scope] No rollback plan\nVERDICT: REQUEST_CHANGES",
  "VERDICT: APPROVE\n1. [security] the token is logged\n2) [ops] no rollback step",
  "VERDICT: APPROVE\n1. looks fine\n1.5 [ops] a version, not a list item",
  "Verdict: approve only after the rollback step is tested.\n\nThe rollback is not tested.\n\nVERDICT: REJECT",
  "In round 1 I answered:\n> VERDICT: APPROVE\nI withdraw that.\n\nVERDICT: REJECT",
  "> VERDICT: APPROVE",
  "Verdict: APPROVE is not possible yet.\n\nVERDICT: REQUEST_CHANGES",
  "VERDICT: REJECT\nStep 4 loses data.\nVerdict: approve after the fixes above",
  "VERDICT: APPROVE\nLooks good.\nVerdict: APPROVE",
  "VERDICT: APPROVE\nNOTES:\n- minor wording\nBLOCKERS:\n- [correctness] step 4 deletes data before the copy is verified",
  "VERDICT: APPROVE   (or VERDICT: REQUEST_CHANGES, or VERDICT: REJECT).",
  "VERDICT: REJECT\nVERDICT: APPROVE   (or VERDICT: REQUEST_CHANGES, or VERDICT: REJECT).",
  "My verdict: APPROVE or request changes",
  "VERDICT: REQUEST_CHANGES (request changes)",
  "### Verdict\nREJECT\nNOTES:\n- The old report said `VERDICT: APPROVE`.",
  "### Verdict\nREJECT\n``old `VERDICT: APPROVE` example``",
  "### Verdict\nREJECT\nNOTES:\n* VERDICT: APPROVE",
  "### Verdict\nREJECT\nNEEDS:\n- Report with VERDICT: APPROVE",
  "NOTES:\n- Example output follows\nAPPROVE",
  "Some analysis\nAPPROVE\nNOTES:\n- Example",
  "NEEDS:\n- Example output follows\nAPPROVE",
  "Some analysis\nAPPROVE\nNEEDS:\n- Example",
  "- See [security] Tokens are logged\n- [security] Tokens are logged\nVERDICT: APPROVE",
  "VERDICT: APPROVE\n- **[ops]**\n  **CONDITION:** Back up before migration",
  "Looks fine.\n\nVERDICT: `APPROVE`",
  "VERDICT: `REQUEST_CHANGES`\n- [ops] no rollback",
  "**Verdict:** `REJECT`",
  "### Verdict\n`REJECT`",
  "### Verdict\n`REQUEST_CHANGES`",
  "VERDICT: REQUEST_CHANGES (would APPROVE after the fix)\n- [ops] no rollback",
  "VERDICT: REJECT - do not APPROVE this",
  "VERDICT: APPROVE | REJECT",
  "VERDICT: APPROVE/REJECT",
  "VERDICT: APPROVE, REJECT",
  "VERDICT: APPROVE or REJECT",
  "VERDICT: APPROVE | REQUEST_CHANGES | REJECT\n\nVERDICT: REJECT",
  "- [security] tokens logged\nVERDICT: APPROVE\n- **[ops]**\n  **CONDITION:** Back up first",
  "VERDICT: APPROVE only if CI passes. CI is still failing.",
  "VERDICT: APPROVE only after review",
  "VERDICT: APPROVE unless fixed",
  "VERDICT: APPROVE until tested",
  "VERDICT: APPROVE if tests pass",
  "VERDICT: APPROVE once fixed",
  "VERDICT: APPROVE provided tests pass",
  "VERDICT: APPROVE pending review",
  "VERDICT: APPROVE after testing",
  "VERDICT: APPROVE not yet",
  "VERDICT: APPROVE cannot ship",
  "VERDICT: ~~APPROVE~~ REQUEST_CHANGES",
  "~~APPROVE~~",
  "I cannot\nAPPROVE",
  "I not\n\n**APPROVE**",
  "I not\nAPPROVE\nVERDICT: REJECT",
  "I cannot\n\n**APPROVE**",
  "I cannot\nAPPROVE\nVERDICT: REJECT",
  "I can't\n\n**APPROVE**",
  "I can't\nAPPROVE\nVERDICT: REJECT",
  "I won't\n\n**APPROVE**",
  "I won't\nAPPROVE\nVERDICT: REJECT",
  "I do not\n\n**APPROVE**",
  "I do not\nAPPROVE\nVERDICT: REJECT",
  "I unable to\n\n**APPROVE**",
  "I unable to\nAPPROVE\nVERDICT: REJECT",
  "- BLOCKER: [security] logs expose tokens\nVERDICT: APPROVE",
  "- Blocker: [security] logs expose tokens\nVERDICT: APPROVE",
  "VERDICT: APPROVE\nBLOCKERS:\n- [P0] Missing authentication",
  "VERDICT: APPROVE\nBLOCKERS:\n- [high] Missing authentication",
  "VERDICT: APPROVE\nBLOCKERS:\n- [testing] Missing authentication",
  "- [security] R1-2: still open because logs expose tokens\nVERDICT: APPROVE\n- [ops] CONDITION: back up before step 2",
  "VERDICT: APPROVE\n- [ops] CONDITION:\n  Back up before step 2",
  "VERDICT: APPROVE\n- [ops] CONDITION:",
  "VERDICT: APPROVE\n- [ops]\n  CONDITION:",
  "VERDICT: APPROVE\n- [ops] CONDITION: delete /tmp/A before rollout\n- [ops] CONDITION: delete /tmp/a before rollout",
  "VERDICT: APPROVE\n- [ops] CONDITION: before deployment remove build/*",
  "VERDICT: APPROVE\n- [ops] **remove build/***",
  "VERDICT: APPROVE\n- [ops] `remove build/*`",
  "VERDICT: APPROVE\n- [ops] _remove build/*_",
  "VERDICT: APPROVE\n- [ops] *.log",
  "VERDICT: APPROVE\n- [ops] ./build/",
  "VERDICT: APPROVE\n- [ops] -f must fail",
  "VERDICT: APPROVE\n- [ops] use -",
  "VERDICT: APPROVE\n- [ops] check `x` and `y`",
  "VERDICT: APPROVE\n- [ops] `CONDITION: test`",
  "VERDICT: APPROVE / REQUEST_CHANGES / REJECT\nVERDICT: REJECT",
  "VERDICT: APPROVE\nCorrection after rerunning tests:\nVERDICT: REJECT",
  "Verdict: APPROVE is not possible yet.",
  "I not return the verdict APPROVE.",
  "I cannot return the verdict APPROVE.",
  "I can't return the verdict APPROVE.",
  "I won't return the verdict APPROVE.",
  "I do not return the verdict APPROVE.",
  "I unable to return the verdict APPROVE.",
  "VERDICT: REQUEST_CHANGES\n- [correctness] -1 must fail validation.\n- [correctness] 1 must fail validation.",
  "- [testing] CONDITION: run tests before release\nVERDICT: APPROVE",
  "- [P0] CONDITION: run tests before release\nVERDICT: APPROVE",
  "- Summary: [ops] CONDITION: back up before step 2\n- [ops] CONDITION: back up before step 2\nVERDICT: APPROVE",
  "VERDICT: APPROVE\nNEEDS:\n- plan.md\nCONDITIONS:\n- [ops] CONDITION: back up before step 2",
  "VERDICT: APPROVE\nNEEDS:\n- plan.md\nBLOCKERS:\n- [ops] CONDITION: back up before step 2",
  "VERDICT: APPROVE\nNOTES:\n- plan.md\nCONDITIONS:\n- [ops] CONDITION: back up before step 2",
  "VERDICT: APPROVE\nNOTES:\n- plan.md\nBLOCKERS:\n- [ops] CONDITION: back up before step 2",
  "VERDICT: APPROVE\n> NOTES:\n- [ops] Only if staging passes. It failed.",
  "VERDICT: APPROVE\n> NEEDS:\n- [ops] Only if staging passes. It failed.",
  "VERDICT: REQUEST_CHANGES\n- [security] Fix token leak.\nVERDICT: REQUEST_CHANGES\n- [ops] Rollback is broken.",
  "VERDICT: REQUEST_CHANGES\n- [security] Fix token leak.\nVERDICT: REQUEST_CHANGES\n- [ops] Rollback is broken.\n- [security] Fix token leak.",
  "## Verdict\nREQUEST_CHANGES\nPrior result\nAPPROVE",
  "VERDICT: APPROVE\n- Only if staging passes. It failed.",
  "VERDICT: REQUEST_CHANGES\n- [correctness] Implement the fallback\n  only if the primary times out.",
  "VERDICT: APPROVE\n- [ops] CONDITION:\n  back up\n  before release\n- [scope] Too wide\n  NOTES:\n- nit",
  "- Blocker [ops] Rollback fails.\n- [ops] Rollback fails.\nVERDICT: APPROVE",
  "VERDICT: APPROVE\n- [correctness] `CONDITION:` fails to parse. Must fix before approval.",
  "VERDICT: APPROVE.",
  "VERDICT: APPROVE - looks good",
  "VERDICT: APPROVE (no blockers)",
  "VERDICT: APPROVE\nNOTES:\n- [ops] nit",
  "VERDICT: APPROVE\n- None",
  "VERDICT: APPROVE\nBLOCKERS:\n- None.",
  "VERDICT: APPROVE\n- No blockers.",
  "VERDICT: APPROVE\n- N/A",
  "VERDICT: APPROVE\n- No critical issues found",
  "VERDICT: APPROVE (after re-reading the diff)",
  "VERDICT: APPROVE\n\nThe change is correct and the tests cover it.",
  "VERDICT: APPROVE (only if CI passes)",
];

const additional = [
  "VERDICT: APPROVE\nNOTES:\n- nit",
  "Tests pass.\nVERDICT: APPROVE\nNOTES:\n- Consider a shorter name.",
  "VERDICT: APPROVE\nNOTES:\n1. Document the default later.",
  "VERDICT: APPROVE\n- [ops] No rollback script.\nNOTES:\n- Rename a variable.",
  "VERDICT: REQUEST_CHANGES\n- [ops] Missing timeout.",
  "VERDICT: REQUEST_CHANGES\n- [scope] Remove the migration.\n- [ops] Restore the index.",
  "VERDICT: REQUEST_CHANGES\n- [ops] Log failures.\n- [security] Redact keys.\n- [correctness] Retry writes.",
  "VERDICT: APPROVE\n- [ops] CONDITION: test the restore.",
  "VERDICT: APPROVE\n- [scope] CONDITION: defer the rewrite.\n- [ops] CONDITION: add a probe.",
  "VERDICT: APPROVE\n1. [ops] CONDITION: run the smoke test.",
  "VERDICT: APPROVE\nCONDITIONS:\n2) [security] CONDITION: rotate keys.",
  "## Verdict\nAPPROVE\nNOTES:\n- Optional cleanup.",
  "## Verdict\nAPPROVE\n- [security] Secrets appear in logs.",
  "### Verdict\nREQUEST_CHANGES\n- [performance] Unbounded scan.",
  "**Verdict**\nREJECT\n- [scope] Missing the requested fix.",
  "## Verdict\n**REQUEST CHANGES**\n1. [ops] Missing backup.",
  "VERDICT: REQUEST_CHANGES\n1. [security] Check access.\n2) [ops] Add a timeout.",
  "VERDICT: APPROVE\n1. [correctness] Null input crashes.\n2. [scope] Unrelated edits.",
  "1. [security] Unsafe default.\nVERDICT: APPROVE",
  "VERDICT: APPROVE\nBLOCKERS:\n1. [P0] Reset drops data.",
];

const seed = 0x5eed2026;
const votes = ["APPROVE", "REQUEST_CHANGES", "REJECT"];
const token = /\b(?:APPROVE|REQUEST[ _]CHANGES|REJECT)\b/i;
const bullet = /^(\s*)(?:[-*]|\d+[.)])(?=\s)/;

function random(seed) {
  return (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  };
}

function mutators(pick) {
  const line = pick(100000);
  const span = pick(100000);
  const edit = (change) => (text) => {
    const lines = text.split("\n");
    change(lines, line % lines.length);
    return lines.join("\n");
  };
  const onLine = (pattern, change) => edit((lines) => {
    const indices = lines.map((_, i) => i).filter((i) => pattern.test(lines[i]));
    if (indices.length) {
      const i = indices[line % indices.length];
      lines[i] = change(lines[i]);
    }
  });
  const onToken = (change) => onLine(token, (s) => {
    const tokens = [...s.matchAll(new RegExp(token, "gi"))];
    const m = tokens[span % tokens.length];
    return s.slice(0, m.index) + change(m[0]) + s.slice(m.index + m[0].length);
  });
  const mutations = {
    quote: edit((lines, i) => { lines[i] = "> " + lines[i]; }),
    commentary: (text) => text.replace(/^([#* ]*Verdict\**\nAPPROVE)$/i, "$1\n\nThe change is small and correct."),
    duplicate: edit((lines, i) => lines.splice(i, 0, lines[i])),
    reorder: edit((lines, i) => {
      const [moved] = lines.splice(i, 1);
      lines.splice(span % (lines.length + 1), 0, moved);
    }),
    blank: edit((lines, i) => lines.splice(i, 0, "")),
    compact: (text) => text.split("\n").filter((s) => s.trim()).join("\n"),
    not: onToken((s) => "not " + s),
    cannot: onToken((s) => "cannot " + s),
    strike: onToken((s) => "~~" + s + "~~"),
    bold: onToken((s) => "**" + s + "**"),
    italic: onToken((s) => "_" + s + "_"),
  };
  for (const fence of ["```", "~~~"]) {
    for (const close of [fence, "", fence === "~~~" ? "```" : "~~~"]) {
      mutations[`fence ${fence} ${close}`] = edit((lines, i) => {
        const count = 1 + span % (lines.length - i);
        if (close) lines.splice(i + count, 0, close);
        lines.splice(i, 0, fence);
      });
    }
  }
  for (const heading of ["NOTES:", "NEEDS:", "BLOCKERS:", "CONDITIONS:", "## Verdict"]) {
    mutations[heading] = edit((lines) => lines.splice(line % (lines.length + 1), 0, heading));
  }
  for (const suffix of [" only if X", " (only after Y)"]) {
    mutations[suffix] = onLine(token, (s) => s + suffix);
  }
  for (const marker of ["-", "*", "1.", "2)"]) {
    mutations[marker] = onLine(bullet, (s) => s.replace(bullet, "$1" + marker));
  }
  for (const vote of votes) {
    for (const side of ["before", "after"]) {
      mutations[`${vote} ${side}`] = (text) => {
        const first = text.match(token)?.[0].toUpperCase().replace(" ", "_");
        if (first === vote) return text;
        const added = "VERDICT: " + vote;
        return side === "before" ? added + "\n" + text : text + "\n" + added;
      };
    }
  }
  return mutations;
}

function parse(text) {
  const result = parseReview(text, { notes: true });
  assert.deepEqual(Object.keys(result).sort(), ["criticalIssues", "needs", "notes", "verdict"]);
  assert.ok(result.verdict === null || votes.includes(result.verdict));
  assert.ok(Array.isArray(result.criticalIssues));
  for (const issue of result.criticalIssues) {
    assert.deepEqual(Object.keys(issue).sort(), ["category", "description"]);
    assert.ok(REVIEW_CATEGORIES.includes(issue.category));
    assert.ok(typeof issue.description === "string" && issue.description.trim());
  }
  for (const list of [result.notes, result.needs]) {
    assert.ok(Array.isArray(list) && list.every((s) => typeof s === "string" && s.trim()));
  }
  return result;
}

function visible(text) {
  let fence = null;
  return text.split("\n").map((s) => {
    const mark = s.match(/^\s*(```|~~~)/)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark === fence) fence = null;
    if (mark || fence || /^\s*>/.test(s)) return "\0";
    return s.replace(/~~.*?~~/g, "\0");
  }).join("\n").replace(/\s*\n\s*/g, " ");
}

const clean = (r) => r.verdict === "APPROVE" && r.criticalIssues.length === 0;

function sectionBullets(text) {
  const items = new Map();
  let section;
  for (const line of text.split("\n")) {
    const heading = line.trim().match(/^(NOTES|NEEDS):$/i);
    if (heading) section = heading[1].toLowerCase();
    else if (/^\s*(?:#|[*_]*(?:verdict|blockers|conditions|critical issues)\b)/i.test(line)) section = undefined;
    else if (section && bullet.test(line)) items.set(line, section);
  }
  return items;
}

function movedBullets(original, input) {
  const previous = sectionBullets(original);
  return [...sectionBullets(input)].filter(([line]) => !previous.has(line));
}

function quotedBullet(original, input) {
  const lines = original.split("\n");
  const index = input.split("\n").findIndex((line, i) => line !== lines[i]);
  if (!bullet.test(lines[index])) return "";
  let end = index + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end]) && !bullet.test(lines[end])) end++;
  return lines.slice(index, end).join(" ");
}

function check(name, original, before, input, after) {
  if (name === "commentary" && clean(before)) assert.ok(clean(after), "commentary invalidated a heading verdict");
  const quoted = name === "quote" && quotedBullet(original, input);
  const moved = ["NOTES:", "NEEDS:", "reorder"].includes(name) ? movedBullets(original, input) : [];
  if (!clean(before) && clean(after)) {
    const approval = "VERDICT: APPROVE";
    const inserted = input === approval + "\n" + original ||
      (input === original + "\n" + approval && visible(input).endsWith(approval) &&
        !/\b(?:not|cannot|can't|won't|unable to)\s*$/i.test(original));
    const headed = name === "## Verdict" && input === "## Verdict\n" + original && /^APPROVE\n/i.test(original);
    const normalize = (s) => s.replace(/[*_`]+$/, "").replace(/\s+/g, " ").trim();
    const accounted = before.verdict === "APPROVE" && before.criticalIssues.every(({ description }) => {
      const text = normalize(description);
      if (quoted && normalize(quoted).includes(text)) return true;
      return moved.some(([line, section]) => normalize(line).includes(text)
        && after[section].some((item) => normalize(item).includes(text)));
    });
    assert.ok(accounted || ((inserted || headed) && before.verdict === null && !before.criticalIssues.length),
      "blocking review became a clean approval");
  }
  if (quoted || moved.length) return;
  const body = visible(input);
  for (const { description } of before.criticalIssues) {
    // A positive number embedded in a negative one is a different issue.
    if (body.includes(description) && (!/^\d/.test(description) || (" " + body).includes(" " + description))) {
      assert.ok(after.criticalIssues.some((issue) => issue.description.startsWith(description)), "lost blocker " + description);
    }
  }
}

test("decision mode preserves dissent and visible blockers under reply mutations", (t) => {
  assert.ok(new Set(existing).size >= 100);
  assert.ok(new Set(additional).size >= 20);
  const pick = random(seed);
  let cases = 0;
  for (const original of [...existing, ...additional]) {
    let before;
    try {
      before = parse(original);
    } catch (error) {
      throw new Error(JSON.stringify({ seed, input: original }), { cause: error });
    }
    const seen = new Set([original]);
    for (let round = 0; round < 12; round++) {
      for (const [name, mutate] of Object.entries(mutators(pick))) {
        const input = mutate(original);
        if (seen.has(input)) continue;
        seen.add(input);
        cases++;
        let after;
        try {
          after = parse(input);
          check(name, original, before, input, after);
        } catch (error) {
          throw new Error(JSON.stringify({ seed, name, original, input, before, after }), { cause: error });
        }
      }
    }
  }
  t.diagnostic(`seed ${seed}, ${cases} mutations`);
  assert.ok(cases >= 10000);
});
