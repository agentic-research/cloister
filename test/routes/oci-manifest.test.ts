// What the registry reads of a manifest (src/routes/oci-manifest.ts;
// ADR-0029, amended 2026-12-24 and 2026-12-25): what a push says its manifest
// is, the contents a manifest of that type names, and what a manifest is
// served as when its repository's row holds no type, as one from before a
// push's was kept does.

import { describe, expect, it } from "vitest";
import { type PushedManifest, digestNamed, pushedManifest, unrecordedManifestType } from "../../src/routes/oci-manifest.ts";

const IMAGE = "application/vnd.oci.image.manifest.v1+json";
const INDEX = "application/vnd.oci.image.index.v1+json";

/** The types whose manifests name a config and layers, and those whose name other manifests. */
const IMAGES = [
  IMAGE,
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.cloister.build-cache.v1.manifest+json",
];
const INDEXES = [INDEX, "application/vnd.docker.distribution.manifest.list.v2+json"];

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const json = (value: unknown): Uint8Array => utf8(JSON.stringify(value));
/** A push's headers, with the Content-Type it sends, or with none. */
const sending = (type?: string): Headers => new Headers(type === undefined ? {} : { "content-type": type });
/** What a repository holds a pushed manifest as, or the refusal of its push. */
const heldAs = (push: PushedManifest) => (push.kind === "read" ? push.held : push);
/** What a pushed manifest names, or the refusal of its push. */
const namesOf = (push: PushedManifest) => (push.kind === "read" ? push.names : push);

/** Four contents, by their bare digests, in no order their digits have. */
const [D, B, C, A] = ["d", "b", "c", "a"].map((digit) => digit.repeat(64)) as [string, string, string, string];
/** A descriptor of the content of `digest`, with whatever else it says. Its media type is no manifest's, unless that says so. */
const of = (digest: string, more: Record<string, unknown> = {}) => ({ mediaType: "application/octet-stream", size: 1, digest: `sha256:${digest}`, ...more });
/** A descriptor of the image manifest of `digest`. */
const image = (digest: string) => of(digest, { mediaType: IMAGE });
/** The contents of `digests`, each held as `kind` alone. */
const as = (kind: "blob" | "manifest", ...digests: string[]) => digests.map((digest) => ({ digest, kinds: [kind] }));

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
    expect(heldAs(pushedManifest(sending(type), json(manifest)))).toEqual({ kind: "manifest", mediaType });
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

describe("pushedManifest: the contents a manifest names", () => {
  it.each(IMAGES)("%s names its config, then its layers in their order, each once, as blobs", (type) => {
    const manifest = { config: of(D), layers: [of(B), of(C), of(B), of(D), of(A)] };
    expect(namesOf(pushedManifest(sending(type), json(manifest)))).toEqual(as("blob", D, B, C, A));
  });

  it.each(INDEXES)("%s names its manifests in their order, each once, as manifests", (type) => {
    const manifest = { manifests: [image(D), image(B), image(D), image(A)] };
    expect(namesOf(pushedManifest(sending(type), json(manifest)))).toEqual(as("manifest", D, B, A));
  });

  it("are the ones the type it is pushed as names, whatever fields it has", () => {
    const bytes = json({ config: of(D), layers: [of(B)], manifests: [image(C)] });
    expect(namesOf(pushedManifest(sending(IMAGE), bytes))).toEqual(as("blob", D, B));
    expect(namesOf(pushedManifest(sending(INDEX), bytes))).toEqual(as("manifest", C));
  });

  it("are each descriptor's, whether a field holds one or a list of them", () => {
    expect(namesOf(pushedManifest(sending(IMAGE), json({ config: [of(D), of(B)], layers: of(C) })))).toEqual(as("blob", D, B, C));
    expect(namesOf(pushedManifest(sending(INDEX), json({ manifests: image(A) })))).toEqual(as("manifest", A));
  });

  // A client may go by a descriptor's media type, not by the field it is in.
  it.each([...IMAGES, ...INDEXES, `${INDEX.toUpperCase()}; charset=utf-8`])(
    "of the media type %s are manifests in an index, and in an image's manifest either", (mediaType) => {
      const named = of(A, { mediaType });
      expect(namesOf(pushedManifest(sending(INDEX), json({ manifests: [named] })))).toEqual(as("manifest", A));
      for (const manifest of [{ config: named }, { layers: [named] }]) {
        expect(namesOf(pushedManifest(sending(IMAGE), json(manifest)))).toEqual([{ digest: A, kinds: ["blob", "manifest"] }]);
      }
    },
  );

  it.each([
    ["application/vnd.oci.image.layer.v1.tar+gzip"], ["application/vnd.example.manifest.v1+json"], ["application/json"],
    [""], [undefined], [null], [7], [[IMAGE]],
  ])("of the media type %j are blobs in an image's manifest, and in an index either", (mediaType) => {
    const named = of(A, { mediaType });
    for (const manifest of [{ config: named }, { layers: [named] }]) {
      expect(namesOf(pushedManifest(sending(IMAGE), json(manifest)))).toEqual(as("blob", A));
    }
    expect(namesOf(pushedManifest(sending(INDEX), json({ manifests: [named] })))).toEqual([{ digest: A, kinds: ["manifest", "blob"] }]);
  });

  it("are one kind alone where any descriptor that names them says one, and keep the place of the first", () => {
    for (const manifests of [[image(D), of(B), of(D)], [of(D), of(B), image(D)], [of(D), of(B), image(D), of(D)]]) {
      expect(namesOf(pushedManifest(sending(INDEX), json({ manifests })))).toEqual([...as("manifest", D), { digest: B, kinds: ["manifest", "blob"] }]);
    }
    for (const layers of [[of(D), image(B), image(D)], [image(D), image(B), of(D)]]) {
      expect(namesOf(pushedManifest(sending(IMAGE), json({ layers })))).toEqual([...as("blob", D), { digest: B, kinds: ["blob", "manifest"] }]);
    }
  });

  it.each([
    "application/json",
    "text/json",
    "application/vnd.docker.distribution.manifest.v1+json",
    "application/vnd.example.manifest.v1+json",
  ])("are none for %s, a type the registry does not know the fields of", (type) => {
    const manifest = { config: of(D), layers: "none it reads", manifests: [image(C)] };
    expect(namesOf(pushedManifest(sending(type), json(manifest)))).toEqual([]);
  });

  it.each([
    ["its fields are absent", {}],
    ["its fields are null, as Go writes an empty list", { config: null, layers: null, manifests: null }],
    ["its lists are empty", { layers: [], manifests: [] }],
  ])("are none when %s", (_what, manifest) => {
    for (const type of [IMAGE, INDEX]) expect(namesOf(pushedManifest(sending(type), json(manifest))), type).toEqual([]);
  });

  it("leave out one whose descriptor says where else it is", () => {
    const elsewhere = { urls: ["https://mirror.example/layer"] };
    const manifest = { config: of(D), layers: [of(B, elsewhere), of(C, { urls: [] }), of(A, { urls: null })] };
    expect(namesOf(pushedManifest(sending(IMAGE), json(manifest)))).toEqual(as("blob", D, C, A));
    // What another place serves need not be under a digest this registry reads.
    const theirs = { layers: [of(B, { ...elsewhere, digest: `sha512:${"b".repeat(128)}` })] };
    expect(namesOf(pushedManifest(sending(IMAGE), json(theirs)))).toEqual([]);
  });

  it("leave out a manifest's subject, which may be pushed after it, or never", () => {
    for (const type of [IMAGE, INDEX]) expect(namesOf(pushedManifest(sending(type), json({ subject: image(A) }))), type).toEqual([]);
  });

  it.each([[null], ["sha256"], [7], [true], [[of(A)]]])("are refused where the manifest has %j for a descriptor", (value) => {
    for (const [type, manifest] of [[IMAGE, { layers: [of(B), value] }], [INDEX, { manifests: [value] }]] as const) {
      expect(pushedManifest(sending(type), json(manifest)))
        .toEqual({ kind: "refused", reason: "the manifest names a content by something that is not a descriptor" });
    }
  });

  it.each(["sha256", 7, true])("are refused where the manifest has %j for its config, or for its layers", (value) => {
    for (const manifest of [{ config: value }, { layers: value }]) {
      expect(pushedManifest(sending(IMAGE), json(manifest)))
        .toEqual({ kind: "refused", reason: "the manifest names a content by something that is not a descriptor" });
    }
  });

  it.each([
    undefined, null, 7, "", A, "sha256:", `sha256:${"a".repeat(63)}`, `sha256:${"a".repeat(65)}`, `sha256:${"A".repeat(64)}`,
    `SHA256:${A}`, ` sha256:${A}`, `sha256:${A} `, `sha256:${"g".repeat(64)}`, `sha512:${"a".repeat(128)}`,
  ])("are refused where a descriptor's digest is %j", (digest) => {
    for (const manifest of [{ config: { digest } }, { config: of(A), layers: [of(B), { digest }] }]) {
      expect(pushedManifest(sending(IMAGE), json(manifest)))
        .toEqual({ kind: "refused", reason: "the manifest names a content by a digest that is not sha256:<64 hex>" });
    }
  });
});

describe("digestNamed", () => {
  it("is the bare digest a sha256:<64 hex> text names, and null for any other text", () => {
    expect(digestNamed(`sha256:${A}`)).toBe(A);
    for (const text of ["", A, "sha256:", `sha256:${"A".repeat(64)}`, `sha256:${A}0`, `sha512:${A}`]) {
      expect(digestNamed(text), text).toBeNull();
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
