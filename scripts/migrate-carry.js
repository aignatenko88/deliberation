"use strict";

const fs = require("node:fs");
const { migrateCarry } = require("../core/carry.js");

const report = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
console.log(migrateCarry(report.carry, report));
