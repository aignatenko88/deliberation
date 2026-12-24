"use strict";
// SessionStart hook (.claude-plugin/plugin.json): prints the consensus rule, so Claude always has
// the rule of the installed version. The full surface has four longer rule files, over the
// 10,000 characters a hook may print, so setup installs those in ~/.claude/rules/deliberation.

const fs = require("fs");
const path = require("path");
const { pluginSurface } = require("../core/surface.js");

const root = path.join(__dirname, "..");
if (pluginSurface(root) === "consensus") {
  process.stdout.write(fs.readFileSync(path.join(root, "rules", "consensus.md"), "utf8"));
}
