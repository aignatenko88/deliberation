"use strict";

const fs = require("node:fs");
const { parseArgs } = require("node:util");
const { scrubSecrets } = require("../../core/sessions.js");
const cases = require("./cases.json");

function score(caseDef, blockers) {
  const bugs = caseDef.known.map(({ id, patterns }) => ({
    id, patterns: patterns.map(pattern => new RegExp(pattern, "is")),
  }));
  const hits = new Set();
  const other = [];
  for (const { description } of blockers) {
    if (typeof description !== "string") throw new TypeError("Expected a blocker description");
    const matches = bugs.filter(bug => bug.patterns.some(pattern => pattern.test(description)));
    for (const bug of matches) hits.add(bug.id);
    if (!matches.length) other.push(description);
  }
  const ids = bugs.map(bug => bug.id);
  return { caught: ids.filter(id => hits.has(id)), missed: ids.filter(id => !hits.has(id)), other };
}

if (require.main === module) {
  try {
    const { values } = parseArgs({ options: { case: { type: "string" }, findings: { type: "string" } } });
    const caseDef = cases.find(c => c.id === values.case);
    const findings = JSON.parse(fs.readFileSync(values.findings, "utf8"));
    if (!caseDef || !Array.isArray(findings)) throw new Error();
    const result = score(caseDef, findings);
    result.other = result.other.map(scrubSecrets);
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error("Usage: node bench/consensus/score.js --case id --findings findings.json (array of {description})");
    process.exitCode = 1;
  }
}

module.exports = { score };
