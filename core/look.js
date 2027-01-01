"use strict";
// How reviews look: the choice of the person for all plugins with a band, in one small shared file.
// band/look.js reads the same file in Claude Code, where nothing of Node is at hand.

const fs = require("fs");
const os = require("os");
const path = require("path");

const LOOKS = ["full", "minimal"];

/** @param {{home?:string}} [o] */
const lookFile = ({ home = os.homedir() } = {}) => path.join(home, ".config", "plugin-look", "look.json");

/** The fields of the file, or {} when it is missing or broken. @param {string|undefined} file @returns {Record<string, any>} */
function readFields(file) {
  if (file === undefined) return {};
  try {
    const fields = JSON.parse(fs.readFileSync(file, "utf8"));
    return fields && typeof fields === "object" && !Array.isArray(fields) ? fields : {};
  } catch {
    return {};
  }
}

/** The look now: the shared choice, else the key of our own config. @param {string|undefined} file @param {{look?:string}} [config] @returns {"full"|"minimal"} */
function lookOf(file, config) {
  const { look } = readFields(file);
  return (LOOKS.includes(look) ? look : config?.look) === "minimal" ? "minimal" : "full";
}

module.exports = { LOOKS, lookFile, readFields, lookOf };
