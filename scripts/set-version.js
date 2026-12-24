"use strict";
// npm run release:version -- X.Y.Z
// Writes the version to version.json and to every file that mirrors it, and stages them. Users who
// installed the plugin from GitHub get new code only when this number changes.

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { preCommit } = require("../.github/release/pre-commit.js");

/** @param {unknown} v @returns {number[]|null} */
function parts(v) {
  const m = typeof v === "string" ? /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(v) : null;
  return m ? m.slice(1).map(Number) : null;
}

/** @param {string} root @param {string|undefined} version */
async function setVersion(root, version) {
  const file = path.join(root, "version.json");
  // The committed number, so that a run that stopped half way can be repeated.
  const current = JSON.parse(execFileSync("git", ["show", "HEAD:version.json"], { cwd: root, encoding: "utf8" })).version;
  const next = parts(version);
  const now = parts(current);
  if (!next || !now) throw new Error("usage: npm run release:version -- X.Y.Z");
  const at = next.findIndex((n, i) => n !== now[i]);
  if (at < 0 || next[at] < now[at]) throw new Error(`${version} is not newer than ${current}`);
  process.env.GITHUB_WORKSPACE = root;
  await preCommit({ version });
  fs.writeFileSync(file, JSON.stringify({ version }, null, 2) + "\n");
  execFileSync("git", ["add", "version.json"], { cwd: root });
  return `${current} -> ${version}`;
}

module.exports = { setVersion };

if (require.main === module) {
  setVersion(path.join(__dirname, ".."), process.argv[2]).then(
    (line) => console.log(line),
    (err) => { console.error(err.message); process.exitCode = 1; },
  );
}
