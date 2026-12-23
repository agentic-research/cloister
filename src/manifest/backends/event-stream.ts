// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * An event stream, read as HTML reads one ("Interpreting an event stream",
 * HTML Living Standard, Server-sent events): the algorithm `EventSource`
 * runs, and the format MCP's Streamable HTTP transport writes the messages of
 * an answer in (`text/event-stream`). Each step is the standard's:
 *
 * - The bytes are decoded as UTF-8 by the Encoding Standard's "UTF-8 decode",
 *   which `TextDecoder` is: a leading byte order mark is dropped, and a byte
 *   that is not UTF-8 is read as U+FFFD.
 * - A line ends at CRLF, at LF, or at CR, wherever a chunk of the body ends:
 *   a CR that ends one chunk and an LF that begins the next are one line end.
 * - A blank line dispatches the event. A line that starts with ":" is a
 *   comment. Otherwise a line's field name is what comes before its first
 *   ":", and its value what comes after, less one leading space; a line with
 *   no ":" names a field whose value is empty.
 * - `event` sets the event's type; `data` adds its value and an LF to the
 *   event's data; `id` sets the last event ID buffer, unless its value holds
 *   U+0000; `retry` sets the stream's reconnection time, which nothing here
 *   reads, since no reader here reconnects. Any other field is ignored, and a
 *   field name is compared as written.
 * - A blank line makes the buffer the stream's last event ID, whether or not
 *   it dispatches an event. An event no `data` field added to is not
 *   dispatched; the last LF of a dispatched event's data is dropped, its
 *   type is `message` unless an `event` field named another, and it carries
 *   the stream's last event ID.
 * - The stream's end discards an event that no blank line ended, and a line
 *   that no line end ended.
 *
 * The standard leaves what dispatching does to a reader that is not a
 * browser, so long as it starts the next event afresh; this one yields the
 * event, with what a browser's `MessageEvent` would carry.
 *
 * The platform's own `EventSource.from` is not used: it reports a stream's
 * end only by an exception the platform logs as uncaught, it does not cancel
 * its source when closed, and it differs from the standard where these steps
 * do not (it dispatches no event whose data is empty, and takes an `id` that
 * holds U+0000).
 */

/** An event the stream dispatched: what a browser's `MessageEvent` for it would carry. */
export interface StreamEvent {
  /** `message`, unless an `event` field named another type. */
  readonly type: string;
  /** Each `data` field's value, joined by LF. */
  readonly data: string;
  /** The stream's last event ID when the event was dispatched. */
  readonly lastEventId: string;
}

const LF = 0x0a;
const CR = 0x0d;

/**
 * Each event the stream `reader` reads dispatches, in order. The generator
 * returns, once the stream ends, the stream's last event ID, the one its last
 * blank line set, which a reader that resumed the stream would send as
 * `Last-Event-ID`.
 *
 * The caller owns `reader`: a caller that stops before the stream ends
 * cancels what it did not read. A stream that fails as it is read throws
 * its error.
 */
export async function* streamEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<StreamEvent, string, undefined> {
  const decoder = new TextDecoder("utf-8");
  let line = "";
  let afterCR = false;
  let data = "";
  let type = "";
  let idBuffer = "";
  let lastEventId = "";

  /** One line, processed: the event it dispatches, if it dispatches one. */
  const process = (text: string): StreamEvent | undefined => {
    if (text === "") {
      lastEventId = idBuffer;
      if (data === "") {
        type = "";
        return undefined;
      }
      const event = { type: type === "" ? "message" : type, data: data.endsWith("\n") ? data.slice(0, -1) : data, lastEventId };
      data = "";
      type = "";
      return event;
    }
    if (text.startsWith(":")) return undefined;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") type = value;
    else if (field === "data") data += `${value}\n`;
    else if (field === "id" && !value.includes("\u0000")) idBuffer = value;
    return undefined;
  };

  for (;;) {
    const { done, value } = await reader.read();
    const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      const secondOfCRLF = afterCR && code === LF;
      afterCR = false;
      if (secondOfCRLF) {
        start = i + 1;
        continue;
      }
      if (code !== LF && code !== CR) continue;
      const event = process(line + text.slice(start, i));
      line = "";
      start = i + 1;
      afterCR = code === CR;
      if (event !== undefined) yield event;
    }
    line += text.slice(start);
    if (done) return lastEventId;
  }
}
