"use strict";

const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { parseArgs } = require("node:util");

const REAL = "real";
const HOW = "For each entry read the blocker and the known bugs of that code. Put into `answer` the ids of the bugs that the blocker really describes, in whatever words. When it describes none of them, look at the code of that commit: [\"real\"] for another true defect that meets the bar, [] for anything else. `guess` comes from word patterns and is often wrong. Nothing here says which result a blocker comes from: do not try to find out.";

const keyOf = (id, head, text) => createHash("sha256").update([id, head, text].join("\0")).digest("hex").slice(0, 16);

/** What a judge reads: a blocker that only points to an earlier one needs that one's text. */
const textOf = b => (b.refersTo ? `${b.description}\n(It refers to this earlier blocker: ${b.refersTo})` : b.description);

/** Every blocker of a result of run.js or full.js, with the code it was about and the bugs that the patterns found in it. */
function blockersOf(r) {
  if (r.log) return r.log.flatMap(round => round.blockers.map(b => ({ id: r.id, head: round.head, text: textOf(b), guess: b.bugs })));
  return (r.criticalIssues ?? []).map(({ description }) => ({ id: r.id, head: r.head, text: description, guess: null }));
}

/** One entry per different blocker, in an order that says nothing about where it came from. */
function sheet(results, cases) {
  const { score } = require("./score.js");
  const codes = new Map(cases.flatMap(c => (c.stages ?? [c]).map(({ head, known }) => [c.id + "\0" + head, { title: c.title, bar: c.bar, known }])));
  const entries = new Map();
  for (const { id, head, text, guess } of results.flatMap(blockersOf)) {
    const code = codes.get(id + "\0" + head);
    if (!code) throw new Error(`No case ${id} at ${head}. Use the case files that the results were made with.`);
    entries.set(keyOf(id, head, text), { key: keyOf(id, head, text), case: id, title: code.title, head, bar: code.bar ?? null, blocker: text,
      known: code.known.map(b => ({ id: b.id, summary: b.summary })), guess: guess ?? score(code, [{ description: text }]).caught, answer: null });
  }
  return { how: HOW, entries: [...entries.values()].sort((a, b) => (a.key < b.key ? -1 : 1)) };
}

/** The answers of a filled sheet by key. An answer that names an unknown bug stops the comparison. */
function answers(filled) {
  return new Map(filled.entries.filter(e => e.answer !== null).map(e => {
    const ids = [...e.known.map(b => b.id), REAL];
    if (!Array.isArray(e.answer) || !e.answer.every(id => ids.includes(id))) throw new Error(`Entry ${e.key} needs an answer with some of ${ids.join(", ")}, or [].`);
    return [e.key, e.answer];
  }));
}

if (require.main === module) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" }, "cases-file": { type: "string", multiple: true } } });
    if (!positionals.length || !values.out) throw new Error("Usage: node bench/consensus/judge.js result.json [result.json ...] --out sheet.json");
    const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
    const cases = (values["cases-file"] ?? [require.resolve("./cases.json"), require.resolve("./full-cases.json")]).flatMap(read);
    const made = sheet(positionals.flatMap(read), cases);
    fs.writeFileSync(values.out, JSON.stringify(made, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    console.log(`${made.entries.length} blockers to judge in ${values.out}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

module.exports = { REAL, answers, keyOf, sheet, textOf };
