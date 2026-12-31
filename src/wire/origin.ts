// SPDX-License-Identifier: AGPL-3.0-or-later
//
// origin — the provenance vocabulary cloister did not have. Per ADR-0065.
//
// Before this module, cloister carried trust labels for EXECUTORS
// (`trustedTier` on a workerd instance, `provenance` on a harness target) and
// none for DATA. Receipts committed to `bodyHash` — which bytes moved — and
// nothing said where the content came from. A body cloister composed and a body
// containing a README fetched from a hostile host hash equally well.
//
// That asymmetry is the trusted-tool-loads-untrusted-input problem: every
// boundary cloister enforces (ADR-0013 slice grants, confinement/v1 default-DENY,
// Inv 1's no-egress rule) bounds what a COMPROMISED tool can reach, and none of
// them says what a CORRECTLY BEHAVING tool was told.
//
// This is APAS L4 ("Verified Inputs") vocabulary. L3 proves the dispatch stayed
// inside its declared boundary and states plainly what it does not prove: that
// the inputs were not poisoned.
//
// What a set is, its one text, its digest and what a reader derives from it are
// interlace-spec 0.2.0-draft ORIGINS.md's, whose vectors this module reproduces
// (test/spec/interlace-origins.test.ts).

import { sha256 } from "./receipts.ts";

/**
 * One source the content derives from, and WHO says so.
 *
 * `vouchedBy` is an authority identifier, deliberately not a `trusted: boolean`
 * — ADR-0065 decision 2. Two reasons, and the second is the load-bearing one:
 *
 *   1. `manifest/cluster.capnp:534` already makes this argument for a sibling
 *      field ("A REASON, not a boolean").
 *   2. Trust is DEPLOYMENT-RELATIVE and the ingest point does not know it. A
 *      host an internal deployment trusts is one a federated peer does not. A
 *      bit computed at fetch time freezes one deployment's answer into bytes
 *      that outlive it and travel to peers who would answer differently.
 *      Naming the authority defers the trust decision to whoever evaluates the
 *      receipt, against THEIR trust set — which is how `resolveLeaseGate`
 *      already treats CA authority.
 */
export interface OriginEntry {
  /** A source the content derives from: never empty, compared as text, and resolved by nothing here. */
  readonly uri: string;
  /**
   * The authority asserting that `uri` is the source. Empty string means
   * ingested-and-unvouched: nobody stands behind this claim.
   *
   * Unvouched is NOT an error. It is the ordinary case for anything an agent
   * fetched off the open web, and being able to say so precisely — as opposed
   * to saying nothing — is the entire point of the field.
   */
  readonly vouchedBy: string;
}

/** A set of origins. `unionOrigins` gives one in its canonical order, each origin once. */
export type OriginSet = readonly OriginEntry[];

/**
 * The authority cloister itself speaks as.
 *
 * cloister vouches for one class of origin: the endpoint it asks for an answer,
 * because it is the one that asks (`upstreamOrigins`).
 *
 * It does NOT vouch for anything a caller says about upstream sources. cloister
 * has no way to check whether a peer's claim "this came from example.com" is
 * true. Attributing those to the peer rather than to cloister is what keeps this
 * module from manufacturing the confidence it exists to derive.
 */
export const CLOISTER_AUTHORITY = "cloister/lease-gate";

/**
 * How much a fact's provenance supports it. DERIVED, never declared — ADR-0065
 * decision 3.
 *
 * A confidence someone writes is a claim. A confidence computed from the origin
 * set is a fact. That distinction is the general fix for a defect class this
 * codebase has hit repeatedly: an artifact asserting a property of its own
 * provenance that nothing verified (a cert hardcoding `authMethod: "passkey"`
 * for an invite session; a digest computed faithfully over a document that was
 * never schema-valid). A validation rule can be forgotten at one call site. A
 * derivation has no call site to forget.
 */
export type Confidence =
  /**
   * Every origin is vouched by an authority in the evaluator's trust set.
   *
   * The `origin-` prefix on all three is not decoration: `lint:origin-derivation`
   * enforces that these literals appear only in this module, and a bare
   * "unknown" collides with author fields, error codes and HTTP shapes all over
   * `src/`. An un-prefixed vocabulary made that rail fire seven times, every one
   * a false positive.
   */
  | "origin-attested"
  /** Origins exist, but only unvouched or untrusted authorities stand behind them. */
  | "origin-asserted"
  /** No origin set at all — a pre-ADR-0065 write, or a caller that declared none. */
  | "origin-unknown";

/**
 * There is deliberately NO `peerOrigin` / `submitterOrigin` constructor.
 *
 * The first cut of this module had one, and the bead-create orchestrator unioned
 * it into every origin set. The result inverted the incentive the whole design
 * exists to create:
 *
 *   caller declares nothing            -> origin-attested
 *   caller declares an untrusted source -> origin-asserted
 *
 * Silence outranked honesty, and a bead built from a poisoned issue body reached
 * FULL confidence as long as nobody mentioned the issue. The unit test that was
 * supposed to catch this asserted `deriveConfidence([], TRUSTED) === "unknown"`,
 * which was true and irrelevant: the orchestrator never produced an empty set,
 * because it always injected the submitter.
 *
 * The defect is a category error, not an off-by-one. WHO SUBMITTED is a fact
 * about an actor; WHERE CONTENT CAME FROM is a fact about a proposition. Putting
 * them in one set lets an authenticated identity launder into content
 * provenance — which is the self-issued authority claim this vocabulary was
 * written to refuse, reintroduced by the vocabulary itself.
 *
 * The submitter is not missing from the record. It is `peer_fingerprint` and
 * `cert` on the same attestation row, where it always was, indexed by principal
 * because that is what it is.
 */

/**
 * What a set holds when its content may derive from sources it does not name
 * (ADR-0065, amended 2026-12-26).
 *
 * Nobody vouches for it, whoever puts it in a set, so by `deriveConfidence`'s
 * one rule a set that holds it is never origin-attested, whichever authorities
 * its reader trusts, and a reader that has never heard of this member reads it
 * the same way. It is a member and not a flag on the set, so a union keeps it:
 * content composed of a part whose sources are not all named does not have them
 * all named either.
 *
 * Its name is Interlace's, as a peer's is (`interlace:peer/<fp>`), since any
 * writer of a set may have to say it.
 */
export const UNNAMED_ORIGIN: OriginEntry = unvouchedOrigin("interlace:unnamed-origin");

/**
 * The origins of what an upstream answers (ADR-0065 phase 2): the endpoint
 * cloister asks, which it vouches for, and `UNNAMED_ORIGIN`, for the sources
 * that endpoint may have and does not name.
 *
 * The first asserts exactly this: cloister asks this endpoint, and the
 * endpoint was named by the operator's declaration rather than by the
 * caller. It comes from `env[urlBinding]` / a service binding, or it is the
 * URL a vault service declares (ADR-0092), names no tool argument reaches, so a
 * caller cannot steer it (§21.2). lint:binding-parity holds each binding on the
 * deployment path that binds it (threat model §21, ADR-0090 §8, amended
 * 2026-12-09).
 *
 * It asserts NOTHING about the bytes that come back, which is why the second
 * is there. "cloister asked E" is a fact about the CHANNEL. If E is itself a
 * proxy — mache serving a file it read, an MCP server relaying a web fetch —
 * then E's content has origins of its own, and vouching for the channel does
 * not vouch for them (§21.1).
 *
 * This is the same category error phase 1 made one level down, where the
 * SUBMITTER sat in the content set and made silence outrank honesty. The lesson
 * generalises: a fact about how content ARRIVED is not a fact about where it
 * CAME FROM, however trustworthy the arrival.
 *
 * No other function writes an origin cloister vouches for, and no other file
 * writes an origin entry (`lint:origin-derivation`), so none is written without
 * what it leaves out.
 */
export function upstreamOrigins(endpoint: string): OriginSet {
  return unionOrigins([{ uri: endpoint, vouchedBy: CLOISTER_AUTHORITY }, UNNAMED_ORIGIN]);
}

/**
 * Bounds on caller-declared origins (threat model §21.5).
 *
 * Declared origins are caller-controlled input written to DO storage, so an
 * unbounded declaration is a resource attack on the attestation row.
 * bead_create's schema holds a declaration to them (src/tool-schemas/beads.ts),
 * so `tools/list` gives them to the caller, and a call over them is refused
 * before anything is written, with the call's other invalid arguments
 * (-32602).
 *
 * REFUSED, not truncated, and nothing dropped. Silently keeping the first N,
 * or the entries that are well formed, would record a provenance claim
 * narrower than the one the caller made — a set that reads as complete while
 * missing sources, which is the failure this vocabulary exists to prevent.
 * A declaration the schema refuses is a malformed request, and the caller is
 * told so.
 */
export const MAX_DECLARED_ORIGINS = 64;
export const MAX_ORIGIN_URI_LENGTH = 2048;

/**
 * An upstream source a CALLER declared, attributed to that caller.
 *
 * Not to cloister: a caller-declared origin is itself untrusted input, and
 * recording it as though cloister had checked it would be exactly the
 * received-not-derived defect this module exists to prevent. The peer is
 * accountable for the claim; cloister is accountable for identifying the peer.
 *
 * A caller that names the unnamed origin among its sources says that they are
 * not all it has. That is no source it stands behind, so nobody vouches for it
 * here either, and a reader that trusts the peer does not take its list for the
 * whole.
 */
export function declaredOrigin(uri: string, declaringPeerFp: string): OriginEntry {
  return uri === UNNAMED_ORIGIN.uri ? UNNAMED_ORIGIN : { uri, vouchedBy: `interlace:peer/${declaringPeerFp}` };
}

/** An origin nobody vouches for. Ordinary, and distinct from "no origin at all". */
export function unvouchedOrigin(uri: string): OriginEntry {
  return { uri, vouchedBy: "" };
}

/**
 * Union origin sets, canonically. THE compose operation — ADR-0065 decision 4.
 *
 * Every stage that combines content must union its inputs' sets. A stage that
 * emits content whose origin set is empty when its inputs' were not has dropped
 * provenance, and a dropped origin set is strictly WORSE than an absent one: it
 * reads as verified provenance while being a guess, so a consumer that trusts it
 * ends up worse off than one that knew nothing.
 *
 * In the set's canonical order, by `uri` and then `vouchedBy`, each by its
 * UTF-16 code units, as JavaScript compares strings (ORIGINS.md §3). Dedup is
 * by the PAIR: the same uri vouched by two different authorities is two facts,
 * not one.
 */
export function unionOrigins(...sets: OriginSet[]): OriginSet {
  const seen = new Map<string, OriginEntry>();
  for (const set of sets) {
    for (const entry of set) {
      // Keyed by the pair as JSON, which no two pairs share, whatever their strings hold.
      seen.set(JSON.stringify([entry.uri, entry.vouchedBy]), entry);
    }
  }
  return [...seen.values()].sort(
    (a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : a.vouchedBy < b.vouchedBy ? -1 : a.vouchedBy > b.vouchedBy ? 1 : 0),
  );
}

/**
 * Derive how much the provenance supports the content. The ONLY way to obtain a
 * `Confidence` — there is no constructor, no literal, no override.
 *
 * `trustedAuthorities` is the EVALUATOR's trust set, passed in rather than read
 * from a module constant, because the same origin set must be able to yield
 * different answers for cloister and for a federated peer. That is decision 2
 * paying off: had the entry carried a boolean, this function would have nothing
 * to decide.
 *
 * Fail-closed on the empty set, matching every other authority question in the
 * substrate: `resolveLeaseGate` treats no-authority as enforce-then-fail rather
 * than off (ADR-0053), confinement dimensions are default-DENY with no
 * unrestricted mode, and the capability matchmaker fails the build on an
 * unsatisfied declaration rather than resolving one arbitrarily (ADR-0027).
 * An empty origin set is the same shape as an empty authority.
 */
export function deriveConfidence(
  origins: OriginSet,
  trustedAuthorities: ReadonlySet<string>,
): Confidence {
  if (origins.length === 0) return "origin-unknown";
  // Every entry, not any: one unvouched source is enough to stop the whole
  // fact being attested, because the content derives from all of them. "Some
  // of this is trustworthy" is not a property a consumer can act on.
  return origins.every((o) => o.vouchedBy !== "" && trustedAuthorities.has(o.vouchedBy))
    ? "origin-attested"
    : "origin-asserted";
}

/**
 * May a fact with this provenance be recorded as fully confident?
 *
 * The ADR-0065 decision-3 rule, in one place so it cannot drift between call
 * sites. Only origin-attested qualifies — origin-unknown and origin-asserted are both
 * refused, and refusing origin-unknown is the fail-closed half: a caller that declares no
 * origin must not thereby obtain a stronger claim than one that honestly
 * declared an unvouched source.
 */
export function mayAttestFully(confidence: Confidence): boolean {
  return confidence === "origin-attested";
}

/**
 * The set's canonical text (ORIGINS.md §3), which a row keeps and a receipt's
 * digest is over. One set has one text, whatever order `origins` is in, and
 * JSON.stringify writes a string as RFC 8785 has it.
 */
export function serializeOrigins(origins: OriginSet): string {
  return JSON.stringify(unionOrigins(origins).map(({ uri, vouchedBy }) => ({ uri, vouchedBy })));
}

/**
 * Whether `value` gives an origin its two texts, each as ORIGINS.md §2 has it.
 * Anything more it holds, `parseOrigins` refuses by the set's text.
 */
function isOriginEntry(value: unknown): value is OriginEntry {
  const { uri, vouchedBy } = (value ?? {}) as Record<string, unknown>;
  return typeof uri === "string" && uri !== "" && uri.isWellFormed()
    && typeof vouchedBy === "string" && vouchedBy.isWellFormed()
    && (uri !== UNNAMED_ORIGIN.uri || vouchedBy === UNNAMED_ORIGIN.vouchedBy);
}

/**
 * Read a stored origin set back, from its canonical text and from no other
 * (ORIGINS.md §5).
 *
 * Returns an EMPTY set for absent or malformed input, which then derives
 * origin-unknown rather than throwing. Deliberate: a row written before ADR-0065
 * makes no provenance claim, and that is exactly what origin-unknown means.
 * Throwing would make old rows unreadable; returning something more confident
 * than origin-unknown would let absence read as vouched, which the ADR names as
 * the one unacceptable reading.
 *
 * A set is read whole or not at all: an entry that cannot be read is a source
 * the rest would be read without, so a set that holds one is malformed. So is
 * JSON that is not written as `serializeOrigins` writes the set it gives, such
 * as one out of order or with a member twice, which one parser reads one way
 * and another another (ADR-0065, amended twice 2026-12-26).
 */
export function parseOrigins(raw: string | null | undefined): OriginSet {
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // lint-allow-silent: a malformed origin column is indistinguishable from an
    // absent one for trust purposes — both yield origin-unknown, the weakest answer.
    // Surfacing it as an error would fail a read whose correct outcome is
    // "this row makes no provenance claim".
    return [];
  }
  if (!Array.isArray(value) || !value.every(isOriginEntry)) return [];
  return serializeOrigins(value) === raw ? value : [];
}

/**
 * SHA-256 over an origin set's canonical text: a receipt's `origins_hash`
 * (ORIGINS.md §4; ADR-0065 phase 2b).
 *
 * A receipt commits to this DIGEST, never to the set itself, and threat model
 * §21.3 is why: a receipt travels to the caller in a response header, so putting
 * source URIs there would publish what an agent read to everyone who sees the
 * response — on the surface where peer existence was already an oracle. The
 * digest does not hide a set that can be guessed (ORIGINS.md §7). Whoever
 * is given the set checks it against the digest. The gateway keeps no copy of
 * the set it commits to: it writes the set from its declaration for each answer
 * (`ToolBackend.contentOrigin`).
 *
 * SHA-256 rather than BLAKE3 because this is an application-layer digest over an
 * application-layer structure, matching `content_hash` and the attestation
 * references — the substrate-digest half (BLAKE3 via leyline-cas-ffi) is for
 * blob identity. Both algorithms are deliberate; see src/CLAUDE.md.
 *
 * Returns null for an empty set, so a receipt with no provenance claim omits the
 * field entirely and encodes byte-identically to a pre-ADR-0065 receipt. That is
 * what keeps existing verifiers working, and what keeps absent from reading as
 * vouched: there is nothing to misread.
 */
export async function originsDigest(origins: OriginSet): Promise<Uint8Array | null> {
  if (origins.length === 0) return null;
  return sha256(new TextEncoder().encode(serializeOrigins(origins)));
}
