"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { notPlain, namesIn, repeats } = require("../core/plain-words.js");

const names = new Set(["olena", "petrenko", "mkovalenko", "will", "dmytro", "ivanov"]);
const why = (/** @type {any} */ text) => notPlain(text, names);

test("a description in plain words passes", () => {
  for (const s of [
    "A plan to move a nightly job to a queue was reviewed. The reviewer repeated a finding that was already fixed.",
    "Terraform change of a storage rule; GPT missed that the old rule stays active (low impact).",
    "It took too long: the review of a small documentation change went through all rounds.",
    "Claude's rulings were hard to follow. I would not trust the API part.",
    "We will retry later, and the reviewer will too.",
  ]) assert.equal(why(s), "", s);
});

test("nothing that can hold a secret, code or an address passes", () => {
  for (const s of [
    "The password Winter2026! was in the chart.", "The value pass: 'secretword' stays in the file there.", "It reads `token` from the file and prints it.", "The key was \"correct horse battery\" in the plan.",
    "See https://example.org for the whole story of it.", "Mail anna@corp.example about the change please.", "The file core/provider.js is wrong in this case.", "The function read_people fails on a missing folder.",
    "The call readPeople fails on a missing folder here.", "Phone the owner on +380 67 123 45 67 about it.", "The bucket shop-prod-7 was public for a long time.", "The host is ten.internal=true in the settings.",
    "Перевірка плану пройшла, але зауваження повторилось.", "Two lines\nare not one description of a review.", "The tab\tis not a plain space in the text.", "A zero width\u200b sign hides in this sentence.",
  ]) assert.notEqual(why(s), "", s);
});

test("names of people and products do not pass", () => {
  for (const s of ["The plan of Olena was reviewed and it was late.", "Olena wrote a plan and the reviewer missed a lock.", "It was reviewed for Petrenko, who found it slow.", "The account mkovalenko could not start the review.",
    "The plan for Bodybuilder Shop was reviewed and it was late.", "The review of the CRMX import repeated old findings.", "A review for SomeCompany repeated old findings again.",
    "The plan of dmytro ivanov was reviewed and was late.", "It was about the plan: Kateryna wrote it last week.", "Kateryna wrote a plan and the reviewer missed a lock.", "It went well. Kateryna was not happy with the time.", "The step rm -rf was not found by the reviewer.", "The plan said make --force and nobody saw it."]) assert.notEqual(why(s), "", s);
});

test("a colleague called like an ordinary word does not stop a description, and a refusal names the word", () => {
  const people = new Set(["grace", "small", "deploy", "user", "olena"]);
  for (const s of ["A small change was reviewed and took too long.", "A plan to deploy a service was reviewed. The user found it slow.", "Small changes went through all rounds of the review."]) assert.equal(notPlain(s, people), "", s);
  assert.match(notPlain("It was a plan of olena and it was late.", people), /"olena"/);
  assert.notEqual(notPlain("It was a plan of Grace and it was late.", people), "");
});

test("a short name that Git knows is refused in small letters too", () => {
  assert.match(notPlain("The reviewer missed that ivan owns the release.", new Set(["ivan"])), /"ivan"/);
  assert.match(notPlain("The reviewer missed that li wu owns the release.", new Set(["li", "wu"])), /"li"/);
  assert.match(notPlain("The reviewer missed that o'brien owns the release.", new Set(["liam", "brien"])), /"brien"/);
  assert.equal(notPlain("The reviewer didn't see it, and that isn't the plan's fault.", new Set(["didn", "liam"])), "");
  assert.equal(notPlain("It is up to us to go on, as my plan was of no use.", new Set(["to", "up", "my", "go"])), "");
  assert.equal(notPlain("The plan will change and it may be late, and the review was too long.", new Set(["will", "may", "the", "and"])), "");
});

test("a description that repeats the user's own words is noticed", () => {
  const said = "The review missed the rollback for our nightly order sync!";
  for (const s of [said, "It was slow, and it missed the rollback for a job.", "THE ROLLBACK FOR OUR part was the problem."]) assert.equal(repeats(s, said), true, s);
  for (const s of ["The reviewer did not see that a way back was missing.", "The review was slow."]) assert.equal(repeats(s, said), false, s);
  assert.equal(repeats("The reviewer was much too slow for a small plan.", "too slow"), true);
  assert.equal(repeats("The reviewer was slow.", "slow"), false, "one word is everybody's");
  assert.equal(repeats("The reviewer was slow.", ""), false);
});

test("length and kind are bounded", () => {
  for (const s of [undefined, null, 5, "", "Too short", "word ".repeat(61), "a".repeat(41) + " is no word of a description"]) assert.notEqual(why(s), "", String(s).slice(0, 20));
});

test("the names come from the computer and from Git", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delib-names-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (/** @type {string[]} */ ...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.name", "Ivanna Bondar");
  git("-c", "user.name=Stepan Lysenko", "-c", "user.email=s.lys@corp.example", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "x\n\nCo-authored-by: Halyna Moroz <halyna@users.noreply.github.com>");
  git("-c", "user.name=Li Wu", "-c", "user.email=anna85@corp.example", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "y");
  const found = namesIn(dir);
  for (const n of ["ivanna", "bondar", "stepan", "lysenko", "halyna", "moroz", "li", "wu", "anna", os.userInfo().username.toLowerCase()]) assert.ok(found.has(n), n);
  assert.notEqual(notPlain("The plan of Stepan was reviewed and it was late.", found), "");
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  process.env.PATH = path.join(dir, "empty");
  assert.throws(() => namesIn(dir), "without Git nobody knows the names");
});
