/// <reference types="@cloudflare/vitest-pool-workers/types" />
/// <reference types="vite/types/importMeta.d.ts" />
//
// ley-line-open's leyline-net/v1 test vectors, run against cloister's codecs.
//
// LLO owns this wire and pins every vector in two byte forms. Its
// `wire/frames.md`: "Decoders MUST accept both — they are value-equal".
// cloister's own cross-check loaded only the reference form, and three of its
// decoders refused canonical bytes (a Manifest with sequence 0, a ToolCall
// with no arguments, every ToolResult rosary sent) until this ran.
//
// gen/vendor-llo-spec.mjs keeps the vectors, as the pinned release has them.

import { describe, it, expect } from "vitest";

import { decodeManifest, encodeManifest } from "../../src/wire/manifest.ts";
import { decodeToolCall, encodeToolCall } from "../../src/wire/tool-call.ts";
import { decodeToolResult, encodeToolResult } from "../../src/wire/tool-result.ts";

/** Each vector in one of the two forms, by its file's name. */
const REFERENCE = import.meta.glob<ArrayBuffer>("./*.bin", { base: "../fixtures/llo-leyline-net-v1/reference", eager: true, import: "default" });
const CANONICAL = import.meta.glob<ArrayBuffer>("./*.bin", { base: "../fixtures/llo-leyline-net-v1/canonical", eager: true, import: "default" });

/** The codec of the messages whose vectors' names start so. */
const CODECS: Record<string, { decode: (b: Uint8Array) => unknown; encode: (v: never) => Uint8Array }> = {
  "./manifest-": { decode: decodeManifest, encode: encodeManifest },
  "./tool-call-": { decode: decodeToolCall, encode: encodeToolCall },
  "./tool-result-": { decode: decodeToolResult, encode: encodeToolResult },
};

describe("leyline-net/v1 vectors (ley-line-open)", () => {
  it("each is there in both forms", () => {
    expect(Object.keys(CANONICAL)).toEqual(Object.keys(REFERENCE));
  });

  for (const [message, { decode, encode }] of Object.entries(CODECS)) {
    const names = Object.keys(REFERENCE).filter((name) => name.startsWith(message));

    it.each(names.map((name) => [name]))("%s decodes in both forms to the same value", (name) => {
      expect(decode(new Uint8Array(CANONICAL[name]))).toEqual(decode(new Uint8Array(REFERENCE[name])));
    });

    it.each(names.map((name) => [name]))("%s, decoded and encoded again, is the reference bytes", (name) => {
      // cloister's encoders write the reference form: sections at their
      // declared sizes. So encoding what was decoded gives the bytes back.
      const reference = new Uint8Array(REFERENCE[name]);
      expect([...encode(decode(reference) as never)]).toEqual([...reference]);
    });
  }

  it("each is read by a codec", () => {
    expect(Object.keys(REFERENCE).filter((name) => !Object.keys(CODECS).some((message) => name.startsWith(message)))).toEqual([]);
  });
});
