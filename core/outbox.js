"use strict";

/**
 * core/outbox.js - the folder from which a company's own plugin may pass something on. What lies there is
 * exactly what may go: a rating, own words after a yes to them, a review after a yes to it, each in a file of
 * its own. A no takes the file away, and so does every answer given while nobody collects. Nobody has to work
 * out from a log what was allowed. Nothing here opens a network connection.
 */

const fs = require("node:fs");
const path = require("node:path");

const KEEP_DAYS = 90;
const KINDS = ["rating", "words", "review"];
const ID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const NAME = new RegExp(`^${ID}\\.(?:${KINDS.join("|")})\\.json(?:\\.\\d+\\.tmp)?$`);

const isOurs = (/** @type {string} */ dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;

/** Text without the characters that a person cannot see. @param {string} text */
const visible = (text) => text.replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]/gu, "");

/** Write a whole file or nothing, in a folder of ours. @param {string} dir @param {string} name @param {string} text @returns {string} */
function writeWhole(dir, name, text) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isOurs(dir)) throw new Error(`${path.basename(dir)} is a link, not a folder`);
  const file = path.join(dir, name);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return file;
}

/** Delete files with such a name that are older than KEEP_DAYS. @param {string} dir @param {RegExp} name @param {number} now */
function prune(dir, name, now) {
  if (!isOurs(dir)) return;
  for (const n of fs.readdirSync(dir)) {
    const file = path.join(dir, n);
    const stat = name.test(n) && fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && stat.isFile() && stat.mtimeMs < now - KEEP_DAYS * 86400000) fs.rmSync(file, { force: true });
  }
}

/** @param {string} dir @param {string} kind @param {any} item  with `id` and `to` */
function put(dir, kind, item) {
  const name = `${item.id}.${kind}.json`;
  if (!NAME.test(name) || !item.to) throw new Error("not an item for the outbox");
  pruneOutbox(dir, Date.now());
  writeWhole(dir, name, JSON.stringify({ schema: 1, ...item }) + "\n");
}

/** A failure is thrown: a no must not look done when it is not. @param {string} dir @param {string} id @param {string[]} [kinds] */
function drop(dir, id, kinds = KINDS) {
  for (const kind of kinds) if (NAME.test(`${id}.${kind}.json`)) fs.rmSync(path.join(dir, `${id}.${kind}.json`), { force: true });
}

/** @param {string} dir @param {number} now */
const pruneOutbox = (dir, now) => prune(dir, NAME, now);

module.exports = { KEEP_DAYS, pruneOutbox, put, drop, prune, writeWhole, visible };
