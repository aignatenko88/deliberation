"use strict";

const http = require("node:http");
const https = require("node:https");
const { text } = require("node:stream/consumers");

/**
 * @param {string | URL} url
 * @param {{method?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal, redirect?: string}} options
 * @returns {Promise<{
 *   ok: boolean, status: number, headers: {get(name: string): string | null},
 *   body: import("node:http").IncomingMessage, text(): Promise<string>
 * }>}
 */
function longFetch(url, { method, headers, body, signal, redirect }) {
  return new Promise((resolve, reject) => {
    const abortError = () => Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    if (signal?.aborted) return reject(abortError());

    const target = new URL(url);
    const transport = target.protocol === "https:" ? https : http;
    const requestHeaders = { ...headers };
    if (body !== undefined) requestHeaders["Content-Length"] = String(Buffer.byteLength(body));

    /** @type {import("node:http").IncomingMessage | undefined} */
    let response;
    const req = transport.request(target, { method, headers: requestHeaders, agent: false }, (res) => {
      response = res;
      const status = res.statusCode ?? 0;
      if (redirect === "error" && status >= 300 && status < 400) {
        res.destroy();
        reject(new TypeError("Unexpected redirect"));
        return;
      }
      // Node calls a peer reset "aborted", which the bridge would mistake for a caller timeout.
      res.once("error", (/** @type {NodeJS.ErrnoException} */ err) => {
        if (err.code === "ECONNRESET" && err.message === "aborted") err.message = "Connection reset by peer";
      });
      resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: {
          get(name) {
            const value = res.headers[name.toLowerCase()];
            return Array.isArray(value) ? value.join(", ") : value ?? null;
          },
        },
        body: res,
        text: () => text(res),
      });
    });
    const abort = () => {
      const err = abortError();
      response?.destroy(err);
      req.destroy(err);
    };
    req.on("error", (cause) => {
      reject(cause.name === "AbortError" ? cause : new TypeError("fetch failed", { cause }));
    });
    signal?.addEventListener("abort", abort, { once: true });
    req.once("close", () => signal?.removeEventListener("abort", abort));
    req.end(body);
  });
}

module.exports = { longFetch };
