"use strict";
// `look [full|minimal]` (/deliberation:change-look): the way to change the look where Claude Code has no /look of ours.

const { resolveConfigPath } = require("../../core/paths.js");
const { LOOKS, lookFile, readFields, lookOf } = require("../../core/look.js");
const { readExisting, writeConfig } = require("./init.js");

const LINE = { full: "Look: full · text only: /deliberation:change-look minimal", minimal: "Look: minimal · with icons: /deliberation:change-look full" };

/** @param {string[]} args @param {{env?:Record<string, string|undefined>, home?:string, print?:(line:string)=>void}} [o] @returns {number} exit code */
function main(args, { env = process.env, home, print = console.log } = {}) {
  const file = lookFile({ home }), found = readExisting(resolveConfigPath({ env })), [wanted] = args;
  if (args.length > 1 || (args.length && !LOOKS.includes(wanted))) { print("Say /deliberation:change-look, or /deliberation:change-look with full or minimal."); return 1; }
  if (wanted) {
    try { writeConfig(file, { ...readFields(file), look: wanted, isKnown: true }); } catch (e) { print(`Nothing was changed: ${/** @type {any} */ (e).message}`); return 1; }
  }
  print(LINE[lookOf(file, "config" in found ? found.config ?? undefined : undefined)]);
  return 0;
}

module.exports = { main };
