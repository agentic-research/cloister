// The media type the registry serves a manifest as
// (src/routes/oci-manifest-type.ts; ADR-0029, amended 2026-12-24): what a
// push says its manifest is, and what a manifest is served as when its
// repository's row holds no type, as one from before a push's was kept does.

import { describe, expect, it } from "vitest";
import { pushedManifest, unrecordedManifestType } from "../../src/routes/oci-manifest-type.ts";

const IMAGE = "application/vnd.oci.image.manifest.v1+json";
const INDEX = "application/vnd.oci.image.index.v1+json";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const json = (value: unknown): Uint8Array => utf8(JSON.stringify(value));
/** A push's headers, with the Content-Type it sends, or with none. */
const sending = (type?: string): Headers => new Headers(type === undefined ? {} : { "content-type": type });

/** Bytes that write no JSON object, and what each is. */
const NO_OBJECT: readonly (readonly [string, Uint8Array])[] = [
  ["nothing", utf8("")],
  ["text that is no JSON", utf8("not-json-bytes")],
  ["a JSON array", json([{ mediaType: INDEX }])],
  ["a JSON string", json(INDEX)],
  ["null", utf8("null")],
  ["an object that is not UTF-8", Uint8Array.of(...utf8(`{"mediaType":"${INDEX}","a":"`), 0xff, ...utf8(`"}`))],
  ["an object after a byte order mark", Uint8Array.of(0xef, 0xbb, 0xbf, ...json({ mediaType: INDEX }))],
];

/** Media types that are not JSON's, though each looks near it. */
const NOT_JSON = [
  "text/html",
  "application/octet-stream",
  "application/x-www-form-urlencoded",
  "application/jsonl",
  "application/x-ndjson",
  "application/json-seq",
  "application/vnd.oci.image.index.v1+jsonx",
  "application/vnd.docker.distribution.manifest.v1+prettyjws",
];

/** A `mediaType` that names no media type: no text, or a text that is none. */
const NAMES_NONE: readonly unknown[] = ["", "index", "application/", `${INDEX}, ${IMAGE}`, 2, null, true, [INDEX], { toString: 1 }];

describe("pushedManifest", () => {
  it.each([
    ["the Content-Type, when the manifest names no type", INDEX, { schemaVersion: 2, manifests: [] }, INDEX],
    ["the type both name", INDEX, { mediaType: INDEX }, INDEX],
    ["the type the manifest names, when the push has no Content-Type", undefined, { mediaType: INDEX }, INDEX],
    ["a Content-Type's essence, without its parameters", `${INDEX}; charset=utf-8`, { mediaType: INDEX }, INDEX],
    ["one type, however each writes its case", INDEX.toUpperCase(), { mediaType: INDEX }, INDEX],
    ["any JSON type, one with no +json suffix included", "application/json", {}, "application/json"],
    ["text/json, the other", "text/json", {}, "text/json"],
  ])("is %s", (_what, type, manifest, mediaType) => {
    expect(pushedManifest(sending(type), json(manifest))).toEqual({ kind: "manifest", mediaType });
  });

  it.each(NO_OBJECT)("refuses %s, which is no JSON object", (_what, bytes) => {
    expect(pushedManifest(sending(INDEX), bytes)).toEqual({ kind: "refused", reason: "a manifest is a JSON object" });
  });

  it.each(["", "index", `${INDEX}, ${IMAGE}`])("refuses the Content-Type %j, which names no media type", (type) => {
    expect(pushedManifest(sending(type), json({ mediaType: INDEX })))
      .toEqual({ kind: "refused", reason: "the Content-Type names no media type" });
  });

  it.each(NAMES_NONE.map((named) => [named] as const))("refuses a manifest whose mediaType is %j, whatever it is pushed as", (named) => {
    for (const type of [INDEX, undefined]) {
      expect(pushedManifest(sending(type), json({ mediaType: named })))
        .toEqual({ kind: "refused", reason: "the manifest's mediaType names no media type" });
    }
  });

  it("refuses a manifest pushed as another type than it names", () => {
    for (const [type, mediaType] of [[INDEX, IMAGE], [IMAGE, INDEX], ["application/json", IMAGE]] as const) {
      expect(pushedManifest(sending(type), json({ mediaType })), `${mediaType} pushed as ${type}`)
        .toEqual({ kind: "refused", reason: "the manifest's mediaType is not the Content-Type it is pushed as" });
    }
  });

  it("refuses a manifest neither names a type for", () => {
    expect(pushedManifest(sending(), json({ schemaVersion: 2, manifests: [] })))
      .toEqual({ kind: "refused", reason: "neither a Content-Type nor the manifest's mediaType says what the manifest is" });
  });

  it.each(NOT_JSON)("refuses a manifest named %s, which is no JSON type", (type) => {
    for (const [headers, manifest] of [
      [sending(type), {}], [sending(), { mediaType: type }], [sending(type), { mediaType: type }],
    ] as const) {
      expect(pushedManifest(headers, json(manifest)))
        .toEqual({ kind: "refused", reason: "a manifest is JSON, and its media type is not a JSON one" });
    }
  });
});

describe("unrecordedManifestType", () => {
  it("is the JSON media type the manifest names itself, as its essence", () => {
    expect(unrecordedManifestType(json({ mediaType: INDEX }))).toBe(INDEX);
    expect(unrecordedManifestType(json({ mediaType: `${INDEX.toUpperCase()}; charset=utf-8` }))).toBe(INDEX);
  });

  it.each([
    ...NO_OBJECT,
    ["a manifest that names no type", json({ schemaVersion: 2, manifests: [] })] as const,
    ...NAMES_NONE.map((named) => [`a mediaType of ${JSON.stringify(named)}`, json({ mediaType: named })] as const),
    ...NOT_JSON.map((type) => [`a manifest named ${type}`, json({ mediaType: type })] as const),
  ])("is an image manifest's for %s", (_what, bytes) => {
    expect(unrecordedManifestType(bytes)).toBe(IMAGE);
  });
});
