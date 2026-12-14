"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseReview } = require("../core/provider.js");

function check(reply, verdict, issues = [], notes = [], needs = []) {
  const criticalIssues = issues.map(([category, description]) => ({ category, description }));
  assert.deepEqual(parseReview(reply, { notes: true }), { verdict, criticalIssues, notes, needs }, reply);
}

test("A1: a qualified approval requests changes and preserves the qualification", () => {
  for (const text of [
    "only if CI passes. CI is still failing.", "only after review", "unless fixed", "until tested",
    "if tests pass", "once fixed", "provided tests pass", "pending review", "after testing",
    "not yet", "cannot ship",
  ]) check(`VERDICT: APPROVE ${text}`, "REQUEST_CHANGES", [["ambiguity", text]]);
});

test("A2: a struck verdict is withdrawn", () => {
  check("VERDICT: ~~APPROVE~~ REQUEST_CHANGES", "REQUEST_CHANGES");
  check("~~APPROVE~~", null);
});

test("A3: a negation on the previous nonempty line cancels a bare verdict", () => {
  check("I cannot\nAPPROVE", null);
  for (const word of ["not", "cannot", "can't", "won't", "do not", "unable to"]) {
    check(`I ${word}\n\n**APPROVE**`, null);
    check(`I ${word}\nAPPROVE\nVERDICT: REJECT`, "REJECT");
  }
});

test("A4: an explicit blocker can precede the category", () => {
  for (const label of ["BLOCKER", "Blocker"]) {
    check(`- ${label}: [security] logs expose tokens\nVERDICT: APPROVE`, "APPROVE", [["security", "logs expose tokens"]]);
  }
});

test("A5: unknown tags and severity alone still identify blockers", () => {
  for (const tag of ["P0", "high", "testing"]) {
    check(`VERDICT: APPROVE\nBLOCKERS:\n- [${tag}] Missing authentication`, "APPROVE", [["ambiguity", "Missing authentication"]]);
  }
});

test("A6: a condition after approval cannot displace an earlier blocker", () => {
  check("- [security] R1-2: still open because logs expose tokens\nVERDICT: APPROVE\n- [ops] CONDITION: back up before step 2",
    "APPROVE", [["security", "R1-2: still open because logs expose tokens"], ["ops", "CONDITION: back up before step 2"]]);
});

test("A7: a condition takes its text from an indented continuation", () => {
  check("VERDICT: APPROVE\n- [ops] CONDITION:\n  Back up before step 2", "APPROVE", [["ops", "CONDITION: Back up before step 2"]]);
});

test("An empty condition remains a blocker even in a closing round", () => {
  for (const separator of [" ", "\n  "]) {
    check(`VERDICT: APPROVE\n- [ops]${separator}CONDITION:`, "APPROVE", [["ambiguity", "[ops] CONDITION:"]]);
  }
});

test("A8: distinct path case survives deduplication", () => {
  check("VERDICT: APPROVE\n- [ops] CONDITION: delete /tmp/A before rollout\n- [ops] CONDITION: delete /tmp/a before rollout",
    "APPROVE", [["ops", "CONDITION: delete /tmp/A before rollout"], ["ops", "CONDITION: delete /tmp/a before rollout"]]);
});

test("A9: a terminal glob is part of a condition", () => {
  check("VERDICT: APPROVE\n- [ops] CONDITION: before deployment remove build/*",
    "APPROVE", [["ops", "CONDITION: before deployment remove build/*"]]);
});

test("Only matching delimiters around a full span are removed", () => {
  for (const mark of ["**", "`", "_"]) {
    check(`VERDICT: APPROVE\n- [ops] ${mark}remove build/*${mark}`, "APPROVE", [["ops", "remove build/*"]]);
  }
  for (const text of ["*.log", "./build/", "-f must fail", "use -", "check `x` and `y`", "`CONDITION: test`"]) {
    check(`VERDICT: APPROVE\n- [ops] ${text}`, "APPROVE", [["ops", text]]);
  }
});

test("B1: a verdict template does not override a rejection", () => {
  check("VERDICT: APPROVE / REQUEST_CHANGES / REJECT\nVERDICT: REJECT", "REJECT");
});

test("B2: a later rejection corrects an approval", () => {
  check("VERDICT: APPROVE\nCorrection after rerunning tests:\nVERDICT: REJECT", "REJECT");
});

test("B3: a denial following APPROVE is a blocker", () => {
  check("Verdict: APPROVE is not possible yet.", "REQUEST_CHANGES", [["ambiguity", "is not possible yet."]]);
});

test("B4: a negation before the verdict phrase cancels it", () => {
  for (const word of ["not", "cannot", "can't", "won't", "do not", "unable to"]) {
    check(`I ${word} return the verdict APPROVE.`, null);
  }
});

test("B5: a minus sign is significant", () => {
  check("VERDICT: REQUEST_CHANGES\n- [correctness] -1 must fail validation.\n- [correctness] 1 must fail validation.",
    "REQUEST_CHANGES", [["correctness", "-1 must fail validation."], ["correctness", "1 must fail validation."]]);
});

test("B6: an explicit condition survives an unknown category", () => {
  for (const tag of ["testing", "P0"]) {
    check(`- [${tag}] CONDITION: run tests before release\nVERDICT: APPROVE`,
      "APPROVE", [["ambiguity", "CONDITION: run tests before release"]]);
  }
});

test("B7: a summary aside does not suppress a condition", () => {
  const text = "[ops] CONDITION: back up before step 2";
  check(`- Summary: ${text}\n- ${text}\nVERDICT: APPROVE`, "APPROVE", [["ops", "CONDITION: back up before step 2"]], [text]);
});

test("B8: a conditions or blockers heading ends needs or notes", () => {
  for (const section of ["NEEDS", "NOTES"]) {
    for (const heading of ["CONDITIONS", "BLOCKERS"]) {
      check(`VERDICT: APPROVE\n${section}:\n- plan.md\n${heading}:\n- [ops] CONDITION: back up before step 2`, "APPROVE",
        [["ops", "CONDITION: back up before step 2"]], section === "NOTES" ? ["plan.md"] : [], section === "NEEDS" ? ["plan.md"] : []);
    }
  }
});

test("B9: a quoted heading leaves the current section intact", () => {
  for (const heading of ["NOTES", "NEEDS"]) {
    check(`VERDICT: APPROVE\n> ${heading}:\n- [ops] Only if staging passes. It failed.`,
      "APPROVE", [["ops", "Only if staging passes. It failed."]]);
  }
});

test("B10: all verdict sections contribute blockers in order, once each", () => {
  const text = "VERDICT: REQUEST_CHANGES\n- [security] Fix token leak.\nVERDICT: REQUEST_CHANGES\n- [ops] Rollback is broken.";
  const issues = [["security", "Fix token leak."], ["ops", "Rollback is broken."]];
  check(text, "REQUEST_CHANGES", issues);
  check(text + "\n- [security] Fix token leak.", "REQUEST_CHANGES", issues);
});

test("B11: a prior result does not replace a heading verdict", () => {
  check("## Verdict\nREQUEST_CHANGES\nPrior result\nAPPROVE", "REQUEST_CHANGES");
});

test("B12: an untagged bullet after approval blocks agreement", () => {
  check("VERDICT: APPROVE\n- Only if staging passes. It failed.", "APPROVE", [["ambiguity", "Only if staging passes. It failed."]]);
});

test("B13: indented text completes the preceding blocker", () => {
  check("VERDICT: REQUEST_CHANGES\n- [correctness] Implement the fallback\n  only if the primary times out.",
    "REQUEST_CHANGES", [["correctness", "Implement the fallback only if the primary times out."]]);
});

test("Continuation lines stop at another bullet or a section boundary", () => {
  check("VERDICT: APPROVE\n- [ops] CONDITION:\n  back up\n  before release\n- [scope] Too wide\n  NOTES:\n- nit",
    "APPROVE", [["ops", "CONDITION: back up before release"], ["scope", "Too wide"]], ["nit"]);
});

test("B14: a mention without the blocker label stays an aside", () => {
  check("- Blocker [ops] Rollback fails.\n- [ops] Rollback fails.\nVERDICT: APPROVE",
    "APPROVE", [["ops", "Rollback fails."]], ["[ops] Rollback fails."]);
});

test("B15: a code example of the marker is a blocker", () => {
  const text = "`CONDITION:` fails to parse. Must fix before approval.";
  check(`VERDICT: APPROVE\n- [correctness] ${text}`, "APPROVE", [["correctness", text]]);
});

for (const suffix of [".", " - looks good", " (no blockers)", "\nNOTES:\n- [ops] nit"]) {
  test(`Clean approval with ${JSON.stringify(suffix)}`, () => {
    check("VERDICT: APPROVE" + suffix, "APPROVE", [], suffix.startsWith("\n") ? ["[ops] nit"] : []);
  });
}

for (const suffix of ["\n- None", "\nBLOCKERS:\n- None.", "\n- No blockers.", "\n- N/A", "\n- No critical issues found", " (after re-reading the diff)", "\n\nThe change is correct and the tests cover it."]) {
  test(`A plain approval stays clean with ${JSON.stringify(suffix)}`, () => {
    check("VERDICT: APPROVE" + suffix, "APPROVE");
  });
}

test("A parenthetical keeps a strong qualifier", () => {
  check("VERDICT: APPROVE (only if CI passes)", "REQUEST_CHANGES", [["ambiguity", "(only if CI passes)"]]);
});
