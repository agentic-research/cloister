// The gateway's reading of a media type (src/wire/media-type.ts): the MIME
// type a Content-Type or another text names, by WHATWG MIME Sniffing's "parse
// a MIME type", so a type's parameters, its case and a longer type that
// starts the same are each read as that grammar reads them.

import { describe, expect, it } from "vitest";
import { contentType, hasMediaType, mediaType } from "../../src/wire/media-type.ts";

/** The headers of a message whose Content-Type is `value`, or that has none. */
const headers = (value?: string): Headers => new Headers(value === undefined ? {} : { "Content-Type": value });

describe("contentType", () => {
  it("is absent when the message has no Content-Type", () => {
    expect(contentType(headers())).toEqual({ kind: "absent" });
  });

  it("reads a media type's essence: its type and subtype, lowercased, without its parameters", () => {
    for (const [value, essence] of [
      ["application/json", "application/json"],
      ["Application/JSON", "application/json"],
      ["application/json; charset=utf-8", "application/json"],
      ["application/json;charset=\"UTF-8\"", "application/json"],
      ["application/json;", "application/json"],
      ["application/json; charset", "application/json"],
      ["text/event-stream", "text/event-stream"],
      ["TEXT/EVENT-STREAM;charset=utf-8", "text/event-stream"],
      ["application/x-www-form-urlencoded", "application/x-www-form-urlencoded"],
      ["application/vnd.api+json", "application/vnd.api+json"],
    ] as const) {
      expect(contentType(headers(value)), value).toEqual({ kind: "media", essence });
    }
  });

  it("says a value that is no MIME type is unread, with the value as the header holds it", () => {
    for (const value of [
      "",
      "json",
      "application/",
      "/json",
      "application /json",
      "application/json, text/event-stream",
      "text/event-stream, application/json",
      "application/js\u00f6n",
    ]) {
      expect(contentType(headers(value)), JSON.stringify(value)).toEqual({ kind: "unread", value });
    }
  });

  it("reads the value two Content-Type fields combine into as no MIME type", () => {
    const two = new Headers();
    two.append("Content-Type", "application/json");
    two.append("Content-Type", "text/event-stream");
    expect(contentType(two)).toEqual({ kind: "unread", value: "application/json, text/event-stream" });
  });
});

describe("mediaType", () => {
  it("reads a text as `contentType` reads the header that holds it", () => {
    for (const value of ["application/json", "Application/JSON; charset=utf-8", "json", "", "application/json, text/html"]) {
      expect(mediaType(value), JSON.stringify(value)).toEqual(contentType(headers(value)));
    }
  });

  it("says a text that is no header's value is unread, with the text", () => {
    const value = "application/json\r\nx: y";
    expect(() => headers(value)).toThrow(TypeError);
    expect(mediaType(value)).toEqual({ kind: "unread", value });
  });
});

describe("hasMediaType", () => {
  it("holds when the essence is the one named, whatever the case and parameters", () => {
    expect(hasMediaType(headers("text/event-stream"), "text/event-stream")).toBe(true);
    expect(hasMediaType(headers("Text/Event-Stream; charset=utf-8"), "text/event-stream")).toBe(true);
    expect(hasMediaType(headers("APPLICATION/X-WWW-FORM-URLENCODED"), "application/x-www-form-urlencoded")).toBe(true);
  });

  it("does not hold for a longer type that starts the same, which a match of the text's start would take", () => {
    expect(hasMediaType(headers("text/event-streams"), "text/event-stream")).toBe(false);
    expect(hasMediaType(headers("application/x-www-form-urlencoded-plus"), "application/x-www-form-urlencoded")).toBe(false);
    expect(hasMediaType(headers("application/jsonl"), "application/json")).toBe(false);
  });

  it("does not hold for no Content-Type, or a value that is no MIME type", () => {
    expect(hasMediaType(headers(), "application/json")).toBe(false);
    expect(hasMediaType(headers(""), "application/json")).toBe(false);
    expect(hasMediaType(headers("application/json, text/event-stream"), "application/json")).toBe(false);
  });
});
