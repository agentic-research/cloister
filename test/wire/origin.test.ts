// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0065 decision 3 says confidence is DERIVED, never declared. That is only
// a real property if the derivation refuses to be generous — so these are
// written around the cases where being generous would be tempting:
// absent origin, partially-vouched origin, and a caller vouching for itself.

import { describe, expect, it } from "vitest";
import {
  CLOISTER_AUTHORITY,
  declaredOrigin,
  MAX_DECLARED_ORIGINS,
  MAX_ORIGIN_URI_LENGTH,
  deriveConfidence,
  originsDigest,
  mayAttestFully,
  parseOrigins,
  serializeOrigins,
  unionOrigins,
  unvouchedOrigin,
  upstreamOrigins,
} from "../../src/wire/origin.ts";
import { buildContentOrigins } from "../../src/routes/bead-create-orchestrator.ts";
import { INVALID_PARAMS, JsonRpcInvocationError } from "../../src/backends.ts";
import { toolArguments } from "../../src/tool-schemas/arguments.ts";

const PEER = "sha256:" + "a".repeat(64);
const TRUSTED = new Set([CLOISTER_AUTHORITY]);

/** Confidence ordering, weakest first — the ranking the incentive depends on. */
const RANK = { "origin-unknown": 0, "origin-asserted": 1, "origin-attested": 2 } as const; // lint-allow-confidence-literal: the ordering itself is the assertion

/**
 * An origin cloister vouches for, by itself. No function of the module writes
 * one so: `upstreamOrigins` writes it beside what it leaves out. A test of what
 * a reader derives needs it alone.
 */
const cloisterMinted = (uri: string) => ({ uri, vouchedBy: CLOISTER_AUTHORITY });

describe("deriveConfidence", () => {
  it("an absent origin set is origin-unknown, never something stronger", () => {
    // The fail-closed half. A caller that declares NO origin must not thereby
    // obtain a better answer than one that honestly declared an unvouched
    // source — otherwise the incentive is to say nothing.
    expect(deriveConfidence([], TRUSTED)).toBe("origin-unknown");
    expect(mayAttestFully(deriveConfidence([], TRUSTED))).toBe(false);
  });

  it("a set whose every origin its reader trusts an authority for is origin-attested", () => {
    expect(deriveConfidence([cloisterMinted("https://declared.example/")], TRUSTED)).toBe("origin-attested");
  });

  it("a caller-declared upstream source is origin-asserted, not origin-attested", () => {
    // The central honesty property. cloister cannot check whether a peer's
    // claim about where content came from is true, so the peer is accountable
    // for the claim and cloister only for identifying the peer. If this ever
    // returns "origin-attested", cloister is vouching for something it never verified.
    const origins = unionOrigins([declaredOrigin("https://example.com/README", PEER)]);
    expect(deriveConfidence(origins, TRUSTED)).toBe("origin-asserted");
    expect(mayAttestFully(deriveConfidence(origins, TRUSTED))).toBe(false);
  });

  it("ONE unvouched source demotes the whole set — every, not some", () => {
    // Content derives from all of its sources, so "some of this is trustworthy"
    // is not a property a consumer can act on. Mixing a verified peer origin
    // with an unvouched fetch must not launder the fetch.
    const mixed = unionOrigins([cloisterMinted("https://declared.example/")], [unvouchedOrigin("https://evil.example/x")]);
    expect(mixed).toHaveLength(2);
    expect(deriveConfidence(mixed, TRUSTED)).toBe("origin-asserted");
  });

  it("a peer cannot promote itself by vouching for its own claim", () => {
    // `declaredOrigin` attributes to `interlace:peer/<fp>`, which is not in the
    // evaluator's trust set. Were peers auto-trusted, any authenticated caller
    // could mint full confidence for arbitrary content — the escalation this
    // whole vocabulary exists to prevent.
    const selfVouched = unionOrigins([declaredOrigin("https://example.com/a", PEER)]);
    expect(selfVouched[0]?.vouchedBy).toBe(`interlace:peer/${PEER}`);
    expect(TRUSTED.has(selfVouched[0]?.vouchedBy ?? "")).toBe(false);
    expect(deriveConfidence(selfVouched, TRUSTED)).toBe("origin-asserted");
  });

  it("is relative to the EVALUATOR's trust set, not a module constant", () => {
    // Decision 2 paying off: the same origin set yields different answers for
    // different evaluators. A boolean baked in at ingest could not express this,
    // which is why the entry names an authority instead.
    const origins = unionOrigins([declaredOrigin("https://example.com/a", PEER)]);
    const federatedPeerTrustsIt = new Set([`interlace:peer/${PEER}`]);
    expect(deriveConfidence(origins, TRUSTED)).toBe("origin-asserted");
    expect(deriveConfidence(origins, federatedPeerTrustsIt)).toBe("origin-attested");
  });

  it("an empty trust set attests nothing — fail-closed like an empty authority", () => {
    expect(deriveConfidence([cloisterMinted("https://declared.example/")], new Set())).toBe("origin-asserted");
  });
});

describe("unionOrigins", () => {
  it("is canonical — equal sets serialize to equal bytes regardless of order", () => {
    const a = unionOrigins([cloisterMinted("https://declared.example/")], [unvouchedOrigin("https://b.example/")]);
    const b = unionOrigins([unvouchedOrigin("https://b.example/")], [cloisterMinted("https://declared.example/")]);
    expect(serializeOrigins(a)).toBe(serializeOrigins(b));
  });

  it("dedups by the PAIR — one uri vouched by two authorities is two facts", () => {
    const merged = unionOrigins(
      [declaredOrigin("https://example.com/x", PEER)],
      [unvouchedOrigin("https://example.com/x")],
    );
    expect(merged).toHaveLength(2);
    // …while the identical pair collapses.
    expect(unionOrigins([cloisterMinted("https://declared.example/")], [cloisterMinted("https://declared.example/")])).toHaveLength(1);
  });

  it("tells two pairs apart whatever their strings hold", () => {
    // A key that joined the two strings with a character took ("a<NUL>b", "c")
    // and ("a", "b<NUL>c") for one pair.
    const merged = unionOrigins([{ uri: "a\u0000b", vouchedBy: "c" }], [{ uri: "a", vouchedBy: "b\u0000c" }]);
    expect(merged).toHaveLength(2);
  });

  it("unioning with an empty set is the identity — a stage with no new sources adds none", () => {
    const base = unionOrigins([cloisterMinted("https://declared.example/")]);
    expect(serializeOrigins(unionOrigins(base, []))).toBe(serializeOrigins(base));
  });
});

describe("parseOrigins", () => {
  it("round-trips", () => {
    const origins = unionOrigins([cloisterMinted("https://declared.example/")], [declaredOrigin("https://x.example/", PEER)]);
    expect(parseOrigins(serializeOrigins(origins))).toEqual(origins);
  });

  it("absent and malformed both read as origin-unknown, never as vouched", () => {
    // The one unacceptable reading per ADR-0065: absence must not be readable
    // as vouched. Rows written before this ADR make no provenance claim, and
    // "origin-unknown" is exactly that — so these must not throw either, or old rows
    // become unreadable.
    for (const raw of [null, undefined, "", "not json", "{}", "[1,2,3]"]) {
      const parsed = parseOrigins(raw);
      expect(parsed).toEqual([]);
      expect(deriveConfidence(parsed, TRUSTED)).toBe("origin-unknown");
    }
  });

  it("reads a set whole or not at all: an entry it cannot read is a source the rest would be read without", () => {
    const vouched = cloisterMinted("https://good.example/");
    expect(deriveConfidence(parseOrigins(JSON.stringify([vouched])), TRUSTED)).toBe("origin-attested");
    for (const unread of [
      { uri: 42, vouchedBy: CLOISTER_AUTHORITY },
      { uri: "https://x.example/", vouchedBy: null },
      { vouchedBy: CLOISTER_AUTHORITY },
      { uri: "https://x.example/" },
      // One text more than an entry holds may take back what the two say.
      { ...cloisterMinted("https://x.example/"), inPart: true },
      [cloisterMinted("https://x.example/")],
      "https://x.example/",
      null,
    ]) {
      for (const entries of [[vouched, unread], [unread, vouched]]) {
        expect(parseOrigins(JSON.stringify(entries)), JSON.stringify(entries)).toEqual([]);
      }
    }
  });
});

// ── the PATH, not just the function ──────────────────────────────────────
//
// The defect these guard against: `deriveConfidence([], TRUSTED)` was asserted
// to be origin-unknown, correctly, while the orchestrator unioned the submitter
// into every set and so never produced an empty one. The function was tested and
// the path was not, so silence derived origin-attested in production while the
// suite stayed green. These drive the real composition: the call's arguments,
// read by bead_create's schema as the orchestrator reads them, then built.

/** The content origins of a bead_create called with these arguments. */
function declared(args: Record<string, unknown>): ReturnType<typeof buildContentOrigins> {
  return buildContentOrigins(toolArguments("bead_create", { repo: "/repos/r", title: "t", ...args }), PEER);
}

/** How a bead_create called with these arguments is refused. */
function refusal(args: Record<string, unknown>): JsonRpcInvocationError {
  try {
    declared(args);
  } catch (error) {
    if (error instanceof JsonRpcInvocationError) return error;
    throw error;
  }
  throw new Error("bead_create's schema took the arguments");
}

describe("buildContentOrigins — the bead_create path", () => {
  it("silence derives origin-unknown, NOT attested — the inverted incentive", () => {
    const origins = declared({});
    expect(origins).toEqual([]);
    expect(deriveConfidence(origins, TRUSTED)).toBe("origin-unknown");
  });

  it("honesty ranks ABOVE silence — declaring an untrusted source is rewarded", () => {
    const silent = deriveConfidence(declared({}), TRUSTED);
    const honest = deriveConfidence(declared({ origins: ["https://evil.example/x"] }), TRUSTED);
    expect(silent).toBe("origin-unknown");
    expect(honest).toBe("origin-asserted");
    // The ordering IS the property. If these are ever equal, or inverted, a
    // caller is better off saying nothing and the vocabulary is decorative.
    expect(RANK[honest]).toBeGreaterThan(RANK[silent]);
  });

  it("no declaration can reach origin-attested on this path", () => {
    // A caller cannot vouch itself into full confidence, however much it
    // declares: each source is the peer's word, and the peer is no authority
    // this reader trusts.
    for (const args of [
      { origins: ["https://a.example/"] },
      { origins: ["https://a.example/", "https://b.example/"] },
      { origins: [`interlace:peer/${PEER}`] },
    ]) {
      const c = deriveConfidence(declared(args), TRUSTED);
      expect(c).not.toBe("origin-attested");
      expect(mayAttestFully(c)).toBe(false);
    }
  });

  it("a peer that says its sources are not all named has nobody vouch for the rest", () => {
    // The peer vouches for each source it names, so a reader that trusts it
    // takes them for the whole. The ones it does not name are nobody's word.
    const trustsThePeer = new Set([`interlace:peer/${PEER}`]);
    const named = declared({ origins: ["https://example.com/x"] });
    expect(deriveConfidence(named, trustsThePeer)).toBe("origin-attested");

    const notAll = declared({ origins: ["interlace:unnamed-origin", "https://example.com/x"] });
    expect(notAll).toEqual([...named, { uri: "interlace:unnamed-origin", vouchedBy: "" }]);
    expect(deriveConfidence(notAll, trustsThePeer)).toBe("origin-asserted");
  });

  it("refuses a malformed declaration whole, neither trusting nor dropping any of it", () => {
    // Dropping the entries that are not well formed would record a claim
    // narrower than the one made, as truncating would (§21.5).
    for (const origins of [[""], [42], [null], ["", "https://ok.example/"], "https://ok.example/"]) {
      const refused = refusal({ origins });
      expect(refused.code, JSON.stringify(origins)).toBe(INVALID_PARAMS);
      expect(refused.message, JSON.stringify(origins)).toContain("bead_create: invalid arguments: origins");
    }
  });
});

// ── phase 2: ingress (ADR-0065, threat model §21) ────────────────────────

describe("upstreamOrigins — what cloister may say of an upstream's answer", () => {
  const ENDPOINT = "http://localhost:8384/mcp";

  /** Every authority a set names, the empty text of an origin nobody vouches for included. */
  const everyAuthority = (origins: ReturnType<typeof unionOrigins>) => new Set(origins.map((o) => o.vouchedBy));

  it("holds the endpoint, which cloister vouches for, and an origin nobody vouches for", () => {
    // Written out, since a reader in another implementation reads these texts.
    expect(upstreamOrigins(ENDPOINT)).toEqual([
      { uri: ENDPOINT, vouchedBy: "cloister/lease-gate" },
      { uri: "interlace:unnamed-origin", vouchedBy: "" },
    ]);
    // In a set's one order, wherever the endpoint's text falls in it.
    expect(upstreamOrigins("unix:/run/mache.sock").map(({ uri }) => uri)).toEqual(["interlace:unnamed-origin", "unix:/run/mache.sock"]);
  });

  it("derives origin-asserted, whichever authorities its reader trusts", () => {
    // §21.1, the channel-vs-content error one level up from phase 1's: that
    // cloister asked the endpoint does not say where the endpoint's content
    // came from.
    const origins = upstreamOrigins(ENDPOINT);
    expect(everyAuthority(origins)).toEqual(new Set(["", CLOISTER_AUTHORITY]));
    for (const trusted of [new Set<string>(), TRUSTED, new Set([""]), everyAuthority(origins)]) {
      expect(deriveConfidence(origins, trusted)).toBe("origin-asserted");
    }
  });

  it("keeps a set united with it from origin-attested, whatever else that set names", () => {
    const whole = [cloisterMinted("https://declared.example/")];
    expect(deriveConfidence(whole, TRUSTED)).toBe("origin-attested");

    for (const beside of [whole, [declaredOrigin("https://example.com/x", PEER)], upstreamOrigins("http://localhost:9999/mcp")]) {
      const united = unionOrigins(beside, upstreamOrigins(ENDPOINT));
      expect(deriveConfidence(united, everyAuthority(united))).toBe("origin-asserted");
    }
  });
});

describe("§21.5 — declared origins are bounded, and REFUSED not truncated", () => {
  it("refuses an over-long declaration rather than keeping the first N", () => {
    // Truncating would record a claim NARROWER than the one made — a set that
    // reads complete while missing sources, which is the failure mode the whole
    // vocabulary exists to prevent.
    const many = Array.from({ length: MAX_DECLARED_ORIGINS + 1 }, (_, i) => `https://e.example/${i}`);
    expect(refusal({ origins: many }).code).toBe(INVALID_PARAMS);
  });

  it("counts before reading the entries, so a declaration over the bound is one problem whatever it holds", () => {
    // Each entry the schema refuses is a problem it reports, so an entry read
    // before the count would make the refusal as large as the declaration.
    const padded = Array.from({ length: 100_000 }, () => null);
    const refused = refusal({ origins: padded });
    expect(refused.code).toBe(INVALID_PARAMS);
    expect(refused.message.startsWith("bead_create: invalid arguments: origins: ")).toBe(true);
    expect(refused.message.split("; ")).toHaveLength(1);
  });

  it("refuses an over-long single URI, and takes one at the bound", () => {
    const long = "https://e.example/" + "a".repeat(MAX_ORIGIN_URI_LENGTH);
    expect(refusal({ origins: [long] }).code).toBe(INVALID_PARAMS);
    const atBound = "https://e.example/".padEnd(MAX_ORIGIN_URI_LENGTH, "a");
    expect(declared({ origins: [atBound] })).toHaveLength(1);
  });

  it("accepts a declaration at exactly the cap — the bound is not off by one", () => {
    const atCap = Array.from({ length: MAX_DECLARED_ORIGINS }, (_, i) => `https://e.example/${i}`);
    expect(declared({ origins: atCap })).toHaveLength(MAX_DECLARED_ORIGINS);
  });
});

// ── phase 2b: consumption ─────────────────────────────────────────────────

describe("originsDigest — commit publicly, disclose under scope (§21.3)", () => {
  it("returns null for an empty set, so the receipt omits the field entirely", async () => {
    // This is what keeps a no-origins receipt byte-identical to a pre-ADR-0065
    // one, and therefore what stops absent from reading as vouched: there is
    // nothing on the wire to misread.
    expect(await originsDigest([])).toBeNull();
  });

  it("is 32 bytes and stable across equal sets built in different orders", async () => {
    const a = unionOrigins(upstreamOrigins("https://a.example/"), [unvouchedOrigin("https://b.example/")]);
    const b = unionOrigins([unvouchedOrigin("https://b.example/")], upstreamOrigins("https://a.example/"));
    const da = await originsDigest(a);
    const db = await originsDigest(b);
    expect(da).toHaveLength(32);
    expect(Array.from(da!)).toEqual(Array.from(db!));
  });

  it("distinguishes sets that differ only by vouching authority", async () => {
    // The digest must bind WHO vouched, not just which URIs appeared —
    // otherwise a source a caller declared and one cloister vouches for commit
    // to the same value and the receipt cannot tell them apart.
    const declared = await originsDigest([declaredOrigin("https://x.example/", PEER)]);
    const vouched  = await originsDigest([cloisterMinted("https://x.example/")]);
    expect(Array.from(declared!)).not.toEqual(Array.from(vouched!));
  });

  it("does not leak the URIs — the digest is the commitment", async () => {
    // §21.3 in one assertion: a receipt rides a response header, so the source
    // URI must not be recoverable from what it carries.
    const secret = "https://internal.example/very-specific-path";
    const digest = await originsDigest(upstreamOrigins(secret));
    const asText = new TextDecoder().decode(digest!);
    expect(asText).not.toContain("internal.example");
    expect(asText).not.toContain("very-specific-path");
  });
});
