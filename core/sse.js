"use strict";

/**
 * core/sse.js - Server-Sent Events framing, provider-agnostic.
 *
 * Zero runtime dependencies. CommonJS. JSDoc-typed so it passes strict `tsc`.
 *
 * The two things worth knowing:
 *
 *   - **Delimiters are CRLF-tolerant.** The SSE spec allows CR, LF, or CRLF line
 *     endings, and a proxy is free to rewrite them. Splitting on `"\n\n"` alone meant a
 *     CRLF stream never split at all: the buffer grew to hold the whole response and
 *     the end-of-stream flush handed every concatenated `data:` payload to one JSON
 *     parse, which failed - so a perfectly good answer surfaced as an empty stream.
 *   - **The event name lives in two places.** Some servers put it only on the `event:`
 *     line, others repeat it inside the JSON payload (OpenAI-style `type`). Returning
 *     both lets the caller prefer the payload and fall back to the frame, instead of
 *     silently matching nothing.
 */

/** Frame delimiter: a blank line, with any of the spec's line endings. */
const FRAME_DELIMITER = /\r?\n\r?\n|\r\r/;
/** Line splitter inside one frame. */
const LINE_DELIMITER = /\r?\n|\r/;

/**
 * @typedef {Object} SseEvent
 * @property {(string|null)} event  the `event:` field, or null when absent
 * @property {string} data  the concatenated `data:` payload (raw text, may be JSON)
 */

/**
 * Parse ONE frame into its event name and data payload. Comment lines (`:` prefix,
 * used for keepalives) and unknown fields are ignored. Returns null when the frame
 * carries no data at all, or carries the `[DONE]` sentinel.
 * @param {string} frame
 * @returns {(SseEvent|null)}
 */
function parseSseFrame(frame) {
  let event = null;
  let data = "";
  for (const line of String(frame == null ? "" : frame).split(LINE_DELIMITER)) {
    if (!line || line.startsWith(":")) continue; // keepalive comment
    if (line.startsWith("data:")) data += line.slice(5).trim();
    else if (line.startsWith("event:")) event = line.slice(6).trim() || null;
  }
  if (!data || data === "[DONE]") return null;
  return { event, data };
}

/**
 * Consume a fetch response body as SSE, invoking `onEvent` per frame.
 *
 * @param {SseBody} body
 * @param {(ev: SseEvent) => void} onEvent
 * @param {AbortSignal} [signal]
 */
function readSseStream(body, onEvent, signal) {
  return readDelimitedStream(body, FRAME_DELIMITER, (frame) => {
    const ev = parseSseFrame(frame);
    if (ev) onEvent(ev);
    return false;
  }, signal);
}

/**
 * Chat completions carry one JSON value per data line, even without a blank line.
 * @param {SseBody} body
 * @param {(data: string) => void} onData
 * @param {AbortSignal} signal
 * @param {() => void} [onDone]  called when the stream says that it is complete
 */
function readSseDataLines(body, onData, signal, onDone) {
  return readDelimitedStream(body, LINE_DELIMITER, (line) => {
    if (!line.startsWith("data:")) return false;
    const data = line.slice(5).trim();
    if (data === "[DONE]") { if (onDone) onDone(); return true; }
    onData(data);
    return false;
  }, signal);
}

/** @typedef {AsyncIterable<Uint8Array> & {getReader?: () => any}} SseBody */

/**
 * `signal` makes the ceiling enforceable from here. Observed on Node 22: once SSE chunks
 * are flowing, aborting the fetch's signal does NOT reliably error the body - chunks kept
 * arriving 20s+ past the abort - and a `for await` loop holds the stream's lock, so nobody
 * else can cancel it either. With a signal, each read is raced against the abort and the
 * reader (which we own) is cancelled, so the socket is actually released.
 * @param {SseBody} body
 * @param {RegExp} delimiter
 * @param {(part: string) => boolean} flush  true ends the stream immediately
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
async function readDelimitedStream(body, delimiter, flush, signal) {
  const decoder = new TextDecoder();
  let buf = "";
  const feed = (/** @type {Uint8Array} */ chunk) => {
    buf += decoder.decode(chunk, { stream: true });
    for (;;) {
      const m = delimiter.exec(buf);
      if (!m) return false;
      if (flush(buf.slice(0, m.index))) return true;
      buf = buf.slice(m.index + m[0].length);
    }
  };
  if (signal && typeof body.getReader === "function") {
    const reader = body.getReader();
    const abortError = () => { const e = new Error("This operation was aborted"); e.name = "AbortError"; return e; };
    // One abort subscription PER read, removed when that read settles: racing every read
    // against a single long-lived promise would pile up a reaction per chunk for the life
    // of the stream and leave the listener behind on a normal completion.
    /** @returns {Promise<{value?: Uint8Array, done: boolean}>} */
    const readOrAbort = () => new Promise((resolve, reject) => {
      if (signal.aborted) { reject(abortError()); return; }
      const onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (/** @type {{value?: Uint8Array, done: boolean}} */ r) => { signal.removeEventListener("abort", onAbort); resolve(r); },
        (/** @type {unknown} */ e) => { signal.removeEventListener("abort", onAbort); reject(e); },
      );
    });
    let finished = false;
    try {
      for (;;) {
        const { value, done } = await readOrAbort();
        if (done) { finished = true; break; }
        if (value && feed(value)) return;
      }
    } finally {
      // Fire-and-forget: cancel() is async and need not settle promptly (a pending
      // underlying cancel would otherwise hold the timeout hostage). Never awaited,
      // never unhandled.
      if (!finished) {
        try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* the socket may already be gone */ }
      }
      try { reader.releaseLock(); } catch { /* released by cancel */ }
    }
  } else {
    for await (const chunk of body) if (feed(chunk)) return;
  }
  buf += decoder.decode();
  // A well-behaved stream ends with a delimiter, but a truncated one may not - the
  // trailing partial frame is still worth parsing rather than discarding.
  if (buf.trim()) flush(buf);
}

module.exports = { parseSseFrame, readSseStream, readSseDataLines, FRAME_DELIMITER, LINE_DELIMITER };
