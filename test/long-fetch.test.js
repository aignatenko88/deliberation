"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const http = require("node:http");
const https = require("node:https");
const { Readable } = require("node:stream");
const { longFetch } = require("../core/long-fetch.js");
const { fetchFailureError } = require("../core/provider.js");
const { classifyError } = require("../server/openrouter/index.js");

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test("longFetch posts the byte length and reads UTF-8 text and case-insensitive headers", async t => {
  const body = "café";
  const { url } = await listen(t, (req, res) => {
    res.writeHead(201, { "X-Length": req.headers["content-length"], "X-Method": req.method });
    req.pipe(res);
  });
  const res = await longFetch(url, { method: "POST", body });
  assert.equal(res.ok, true);
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("x-LeNgTh"), String(Buffer.byteLength(body)));
  assert.equal(res.headers.get("X-METHOD"), "POST");
  assert.equal(res.headers.get("missing"), null);
  assert.equal(await res.text(), body);
});

test("longFetch exposes SSE chunks as bytes before the response ends", async t => {
  let finish;
  const { url } = await listen(t, (_, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: first\n\n");
    finish = () => res.end("data: [DONE]\n\n");
  });
  const res = await longFetch(url, {});
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  let data = "";
  for await (const chunk of res.body) {
    assert.ok(chunk instanceof Uint8Array);
    data += chunk.toString();
    if (data === "data: first\n\n") finish();
  }
  assert.equal(data, "data: first\n\ndata: [DONE]\n\n");
});

test("longFetch sets no request or socket timeout on either protocol", async t => {
  for (const transport of [http, https]) {
    const protocol = transport === http ? "http:" : "https:";
    t.mock.method(transport, "request", (target, options, handle) => {
      assert.equal(target.protocol, protocol);
      assert.ok(!Object.hasOwn(options, "timeout"));
      const req = new EventEmitter();
      req.setTimeout = assert.fail;
      req.socket = { setTimeout: assert.fail };
      req.end = () => {
        req.emit("socket", req.socket);
        handle(Object.assign(Readable.from([]), { statusCode: 503 }));
      };
      return req;
    });
    const res = await longFetch(`${protocol}//127.0.0.1/`, {});
    assert.equal(res.ok, false);
    assert.equal(res.status, 503);
  }
});

test("longFetch waits for delayed headers", async t => {
  const { url } = await listen(t, (_, res) => setTimeout(() => res.end("ready"), 1500));
  const res = await longFetch(url, {});
  assert.equal(await res.text(), "ready");
});

test("longFetch rejects a pre-aborted signal without sending a request", async t => {
  t.mock.method(http, "request", assert.fail);
  await assert.rejects(longFetch("http://127.0.0.1/", { signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("aborting while waiting for headers rejects and closes the connection", { timeout: 5000 }, async t => {
  const controller = new AbortController();
  const { url, server } = await listen(t, () => controller.abort());
  const closed = once(server, "connection").then(([socket]) => once(socket, "close"));
  await assert.rejects(longFetch(url, { signal: controller.signal }), { name: "AbortError" });
  await closed;
});

for (const read of ["iteration", "text"]) {
  test(`aborting during body ${read} throws AbortError`, { timeout: 5000 }, async t => {
    const controller = new AbortController();
    const { url } = await listen(t, (_, res) => res.write("partial"));
    const res = await longFetch(url, { signal: controller.signal });
    const pending = read === "text" ? res.text() : (async () => {
      for await (const chunk of res.body) assert.ok(chunk.length);
    })();
    setImmediate(() => controller.abort());
    await assert.rejects(pending, { name: "AbortError" });
  });
}

test("a peer disconnect during iteration is a network failure", { timeout: 5000 }, async t => {
  let disconnect;
  const { url } = await listen(t, (_, res) => {
    res.write("partial");
    disconnect = () => res.destroy();
  });
  const res = await longFetch(url, {});
  await assert.rejects(async () => {
    for await (const chunk of res.body) {
      assert.ok(chunk.length);
      disconnect();
    }
  }, err => {
    assert.equal(fetchFailureError("test", err, 900000).code, "network");
    return true;
  });
});

test("connection refused retains the socket cause and maps to network", async t => {
  const { server, url } = await listen(t);
  await new Promise(resolve => server.close(resolve));
  await assert.rejects(longFetch(url, {}), err => {
    assert.ok(err instanceof TypeError);
    assert.equal(err.cause.code, "ECONNREFUSED");
    const mapped = fetchFailureError("test", err, 900000);
    assert.equal(classifyError(undefined, mapped.code).errorKind, "network");
    return true;
  });
});

test("redirect error rejects 3xx without following the location", async t => {
  const { url } = await listen(t, (req, res) => {
    if (req.url === "/") res.writeHead(307, { Location: "/next" });
    res.end();
  });
  await assert.rejects(longFetch(url, { redirect: "error" }), /redirect/i);
});
