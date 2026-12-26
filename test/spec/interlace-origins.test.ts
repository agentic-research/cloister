/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// interlace-spec 0.2.0-draft ORIGINS.md §6: the origin set's vectors. Each
// canonical text and digest in the file was computed from the document by a
// program that shares no code with cloister, so these tests compare two
// readings of it.

import { describe, expect, it } from "vitest";
import vector from "../../interlace-spec/0.2.0-draft/test-vectors/origins.json";
import { hexEncode } from "../../src/wire/hex.ts";
import {
  UNNAMED_ORIGIN, deriveConfidence, originsDigest, parseOrigins, serializeOrigins, unionOrigins, type OriginSet,
} from "../../src/wire/origin.ts";

/** The vector's set of that name, read from its text. */
function setOf(name: string): OriginSet {
  const found = vector.sets.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`the vectors hold no set named ${name}`);
  return parseOrigins(found.canonical);
}

/** Every name a reader of the vectors trusts, the empty text among them. */
const EVERY_NAME = new Set(vector.derivations.flatMap(({ trusted }) => trusted));

describe("the origin set's vectors (ORIGINS.md §6)", () => {
  it("name the unnamed origin the module writes (§2.2)", () => {
    expect(UNNAMED_ORIGIN).toEqual(vector.unnamed_origin);
  });

  it.each(vector.sets)("$name: the union of its parts has the one text, whatever order they come in, and is read from it (§2, §3)", ({ parts, canonical }) => {
    const gathered: OriginSet[] = parts;
    const set = unionOrigins(...gathered);
    expect(serializeOrigins(set)).toBe(canonical);
    expect(serializeOrigins(gathered.flat().reverse())).toBe(canonical);
    expect(parseOrigins(canonical)).toEqual(set);
  });

  it.each(vector.sets)("$name: the set's digest, which the empty one has none of (§4)", async ({ parts, origins_hash_hex }) => {
    const gathered: OriginSet[] = parts;
    const digest = await originsDigest(gathered.flat());
    expect(digest && hexEncode(digest)).toBe(origins_hash_hex);
  });

  it.each(vector.derivations)("$set: $derives for a reader that trusts $trusts (§5)", ({ set, trusted, derives }) => {
    expect(deriveConfidence(setOf(set), new Set<string>(trusted))).toBe(derives);
  });

  it.each(vector.malformed)("takes nothing from a text with $problem (§5)", ({ text }) => {
    const read = parseOrigins(text);
    // By its length: the pool cannot report a value that holds a lone surrogate.
    expect(read.length).toBe(0);
    expect(deriveConfidence(read, EVERY_NAME)).toBe("origin-unknown");
  });
});
