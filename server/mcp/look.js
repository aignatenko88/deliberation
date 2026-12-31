"use strict";
// `look [full|minimal]` (/deliberation:look): shows or changes how reviews look. Changes one key of the config.

const { resolveConfigPath } = require("../../core/paths.js");
const { readExisting, writeConfig } = require("./init.js");

const LOOKS = /** @type {const} */ (["full", "minimal"]);
const ABOUT = { full: "flags in the text and banners in the band, such as **⚐✓ GPT and I agree.**", minimal: "the same words with one plain sign, such as **✓ GPT and I agree.**" };
const COMMAND = "/deliberation:look";

/** @param {string[]} args @param {{env?:Record<string, string|undefined>, print?:(line:string)=>void}} [o] @returns {number} exit code */
function main(args, { env = process.env, print = console.log } = {}) {
  const file = resolveConfigPath({ env }), found = readExisting(file), [wanted] = args;
  if ("error" in found) { print(found.error); return 1; }
  const { config } = found;
  const now = config?.look === "minimal" ? "minimal" : "full", other = now === "full" ? "minimal" : "full";
  if (args.length === 0) {
    print(`Reviews use the ${now} look: ${ABOUT[now]}\nThe ${other} look: ${ABOUT[other]}\nChange it with ${COMMAND} ${other}`);
    return 0;
  }
  if (args.length > 1 || !LOOKS.includes(/** @type {any} */ (wanted))) { print(`There are two looks: ${COMMAND} full and ${COMMAND} minimal`); return 1; }
  if (!config) { print(`There is no config at ${file} yet. Run /deliberation:setup first, then ${COMMAND} ${wanted}`); return 1; }
  if (config.look !== wanted) {
    try { writeConfig(file, { ...config, look: wanted }); } catch (e) { print(`Nothing was changed: ${/** @type {any} */ (e).message}`); return 1; }
  }
  const look = /** @type {"full"|"minimal"} */ (wanted);
  print(`Reviews now use the ${look} look: ${ABOUT[look]}\nIt counts from the next review. Back with ${COMMAND} ${look === "full" ? "minimal" : "full"}`);
  return 0;
}

module.exports = { main };
