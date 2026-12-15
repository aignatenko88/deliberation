"use strict";

const DIFF_LIMIT = 16000;

/** @param {string} text */
function lines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}

/**
 * One replacement hunk keeps work linear even on unrelated, highly repetitive inputs.
 * @param {string|null} before
 * @param {string|null} after
 * @param {string} name
 */
function unifiedDiff(before, after, name) {
  if (before === after) return "(unchanged)";
  const a = lines(before || ""), b = lines(after || "");
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const from = Math.max(0, start - 3);
  const context = Math.min(3, a.length - endA);
  /** @param {number} end */
  const range = end => `${end + context === from ? from : from + 1},${end + context - from}`;
  let out = `--- ${before === null ? "/dev/null" : "a/" + name}\n+++ ${after === null ? "/dev/null" : "b/" + name}\n`;
  if (endA || endB) out += `@@ -${range(endA)} +${range(endB)} @@\n`;
  /** @param {string} prefix @param {string[]} src @param {number} first @param {number} last */
  function append(prefix, src, first, last) {
    for (let i = first; i < last && out.length <= DIFF_LIMIT; i++) {
      out += prefix + src[i] + (src[i].endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
    }
  }
  append(" ", a, from, start);
  append("-", a, start, endA);
  append("+", b, start, endB);
  append(" ", a, endA, endA + context);
  return out.length <= DIFF_LIMIT ? out : out.slice(0, DIFF_LIMIT).replace(/[\uD800-\uDBFF]$/, "") + "\n[diff truncated at 16000 characters]";
}

module.exports = { unifiedDiff };
