// The proxy's reading of an event stream (src/manifest/backends/event-stream.ts):
// HTML's "Interpreting an event stream", step by step, with the standard's own
// examples first.

import { describe, expect, it } from "vitest";
import { streamEvents, type StreamEvent } from "../../src/manifest/backends/event-stream.ts";

const encoder = new TextEncoder();

/** A stream whose reads are `chunks`, in order, text encoded as UTF-8. */
function streamOf(chunks: ReadonlyArray<string | Uint8Array>): ReadableStream<Uint8Array> {
  const queue = chunks.map((chunk) => typeof chunk === "string" ? encoder.encode(chunk) : chunk);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = queue.shift();
      if (next === undefined) controller.close();
      else controller.enqueue(next);
    },
  });
}

/** Every event `chunks` dispatch, in order, and the last event ID the reading returns. */
async function read(chunks: ReadonlyArray<string | Uint8Array>): Promise<{ events: StreamEvent[]; lastEventId: string }> {
  const events = streamEvents(streamOf(chunks).getReader());
  const seen: StreamEvent[] = [];
  for (;;) {
    const next = await events.next();
    if (next.done === true) return { events: seen, lastEventId: next.value };
    seen.push(next.value);
  }
}

/** The event HTML dispatches with `data`, of type `message` unless another is named. */
const event = (data: string, lastEventId = "", type = "message"): StreamEvent => ({ type, data, lastEventId });

/** The bytes of `text`, as UTF-8. */
const bytes = (text: string): number[] => Array.from(encoder.encode(text));

describe("streamEvents: HTML's examples", () => {
  it("three data lines are one event, their values joined by LF", async () => {
    const { events } = await read(["data: YHOO\ndata: +2\ndata: 10\n\n"]);
    expect(events).toEqual([event("YHOO\n+2\n10")]);
  });

  it("a comment dispatches nothing, an id sets the last event ID, and an id with no value resets it", async () => {
    const { events } = await read([": test stream\n\ndata: first event\nid: 1\n\ndata:second event\nid\n\ndata:  third event\n\n"]);
    expect(events).toEqual([event("first event", "1"), event("second event", ""), event(" third event", "")]);
  });

  it("one empty data field dispatches empty data, two dispatch an LF, and a block no blank line ends is discarded", async () => {
    const { events } = await read(["data\n\ndata\ndata\n\ndata:"]);
    expect(events).toEqual([event(""), event("\n")]);
  });

  it("the space after the colon is dropped if present, so these two events are the same", async () => {
    const { events } = await read(["data:test\n\ndata: test\n\n"]);
    expect(events).toEqual([event("test"), event("test")]);
  });
});

describe("streamEvents: lines", () => {
  it("a line ends at CRLF, at LF or at CR, and the three mix", async () => {
    const { events } = await read(["data: a\r\n\r\ndata: b\n\ndata: c\r\rdata: d\r\ndata: e\n\r"]);
    expect(events).toEqual([event("a"), event("b"), event("c"), event("d\ne")]);
  });

  it("a CR that ends one chunk and an LF that begins the next are one line end, with an empty chunk between them too", async () => {
    expect((await read(["data: a\r", "\ndata: b\r", "\n\r", "\n"])).events).toEqual([event("a\nb")]);
    expect((await read(["data: a\r", new Uint8Array(0), "\ndata: b\r\n\r\n"])).events).toEqual([event("a\nb")]);
  });

  it("a line split across chunks is read whole, and so is a character", async () => {
    const twoBytes = bytes("data: é\n\n");
    const fourBytes = bytes("data: 𝄞\n\n");
    expect((await read(["da", "ta: a", "b\n", "\n"])).events).toEqual([event("ab")]);
    expect((await read([new Uint8Array(twoBytes.slice(0, 7)), new Uint8Array(twoBytes.slice(7))])).events).toEqual([event("é")]);
    expect((await read([new Uint8Array(fourBytes.slice(0, 7)), new Uint8Array(fourBytes.slice(7, 9)), new Uint8Array(fourBytes.slice(9))])).events)
      .toEqual([event("𝄞")]);
  });

  it("one leading byte order mark is dropped, split across chunks or not, and any other is text", async () => {
    const bom = [0xef, 0xbb, 0xbf];
    expect((await read([new Uint8Array([...bom, ...bytes("data: a\n\ndata: \uFEFFb\n\n")])])).events)
      .toEqual([event("a"), event("\uFEFFb")]);
    expect((await read([new Uint8Array([0xef]), new Uint8Array([0xbb, 0xbf, ...bytes("data: a\n\n")])])).events).toEqual([event("a")]);
    // The second mark begins the first line, so its field is not `data`.
    expect((await read([new Uint8Array([...bom, ...bom, ...bytes("data: a\n\n")])])).events).toEqual([]);
  });

  it("a byte that is not UTF-8 is read as U+FFFD", async () => {
    const { events } = await read([new Uint8Array([...bytes("data: "), 0xff, ...bytes("\ndata: "), 0xc3, ...bytes("\n\n")])]);
    expect(events).toEqual([event("\uFFFD\n\uFFFD")]);
  });
});

describe("streamEvents: fields", () => {
  it("an event field names the type, which each blank line resets", async () => {
    const { events } = await read(["event: ping\ndata: a\n\ndata: b\n\nevent: ping\n\ndata: c\n\n"]);
    expect(events).toEqual([event("a", "", "ping"), event("b"), event("c")]);
  });

  it("an event field with no value names no type", async () => {
    expect((await read(["event\ndata: a\n\n"])).events).toEqual([event("a")]);
  });

  it("an id that holds U+0000 is ignored", async () => {
    const { events } = await read(["id: 1\ndata: a\n\nid: 2\u0000\ndata: b\n\n"]);
    expect(events).toEqual([event("a", "1"), event("b", "1")]);
  });

  it("a field name is compared as written, and a field no step names is ignored", async () => {
    expect((await read(["Data: a\nDATA: b\n data: c\ndata : d\n\n"])).events).toEqual([]);
    expect((await read(["retry: 10\nretry: soon\nfoo: bar\ndata: a\n\n"])).events).toEqual([event("a")]);
  });

  it("a value keeps every colon after the first, and a space after the first one", async () => {
    expect((await read(["data: a:b: c\ndata:  d\n\n"])).events).toEqual([event("a:b: c\n d")]);
  });
});

describe("streamEvents: the stream's end", () => {
  it("an event no blank line ended is discarded, and so is a line no line end ended", async () => {
    expect(await read(["data: a\n\ndata: b\n"])).toEqual({ events: [event("a")], lastEventId: "" });
    expect(await read(["data: a\n\nid: 9"])).toEqual({ events: [event("a")], lastEventId: "" });
  });

  it("the reading returns the last event ID the last blank line set, whether or not it dispatched an event", async () => {
    // MCP's priming event: an event ID and empty data.
    expect(await read(["id: 7\ndata:\n\n"])).toEqual({ events: [event("", "7")], lastEventId: "7" });
    expect(await read(["id: 7\n\n"])).toEqual({ events: [], lastEventId: "7" });
    expect(await read(["id: 7\ndata: a\n\nid: 8\n"])).toEqual({ events: [event("a", "7")], lastEventId: "7" });
  });

  it("an empty stream dispatches nothing", async () => {
    expect(await read([])).toEqual({ events: [], lastEventId: "" });
  });

  it("yields each event once its blank line is read, before the stream ends", async () => {
    let cancelled = false;
    const reader = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode("data: a\n\n")); },
      cancel() { cancelled = true; },
    }).getReader();
    const events = streamEvents(reader);
    expect((await events.next()).value).toEqual(event("a"));
    await reader.cancel();
    expect(cancelled).toBe(true);
  });

  it("a stream that fails as it is read throws its error, after the events read before it", async () => {
    let pulls = 0;
    const reader = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(encoder.encode("data: a\n\n"));
        else controller.error(new Error("connection reset"));
      },
    }).getReader();
    const events = streamEvents(reader);
    expect((await events.next()).value).toEqual(event("a"));
    await expect(events.next()).rejects.toThrow("connection reset");
  });
});
