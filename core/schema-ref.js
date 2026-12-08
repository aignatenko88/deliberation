"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const SCHEMA_URL = "https://raw.githubusercontent.com/antonbabenko/deliberation/master/config/config.schema.json";

/**
 * `$schema` for a config this install writes: its own schema file when it ships one (a checkout
 * or a plugin), so an editor validates against what this server accepts; else the published URL.
 * @param {string} [root]  the install root (the directory that holds `config/`)
 * @returns {string}
 */
function schemaRef(root = path.join(__dirname, "..")) {
  const local = path.join(root, "config", "config.schema.json");
  try {
    if (fs.statSync(local).isFile()) return pathToFileURL(local).href;
  } catch { /* the npm bundle ships no schema file */ }
  return SCHEMA_URL;
}

module.exports = { schemaRef, SCHEMA_URL };
