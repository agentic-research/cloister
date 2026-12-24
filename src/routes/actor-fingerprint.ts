// SPDX-License-Identifier: AGPL-3.0-or-later
//
// actor-fingerprint — the ONE resolver for the Interlace actor fingerprint
// (cloister-5f7e5c, the first-party local-deployment thread), and the one
// statement of a fingerprint's form.
//
// ── The problem this fixes ───────────────────────────────────────────────────
//
// `actor.fingerprint` gates two published surfaces: the Interlace discovery doc
// (src/routes/well-known.ts) and the multi-format identity bridge
// (src/routes/well-known-identity.ts, five paths including /oauth/token). Empty
// means "disabled", and every path 404s.
//
// That is a fine opt-out and a terrible default, because it is also what a
// deployment that MEANT to publish looks like before anyone fills it in. Both
// the root cluster.toml and `recipes/agent-cluster` — a recipe whose README
// calls it "the full identity-on cloister deployment... with the well-known
// discovery surface enabled" — declare the route and leave the fingerprint
// empty. Measured against a live local pair, `POST /oauth/token` answers:
//
//     404  identity bridge disabled
//
// The route is declared, the binding is connected, notme is running, and the
// endpoint is unreachable. Nothing reported it, because "disabled" and
// "misconfigured" were the same state.
//
// ── Why an env fallback, and why THIS one ────────────────────────────────────
//
// The fingerprint is DERIVABLE — it is `sha256:<hex>` over the master public
// key — so an empty fingerprint next to a present pubkey is underspecified
// rather than switched off. The gateway's receipts name the actor by the same
// resolver (`buildEmissionContext`, src/routes/receipt-emitter.ts; ADR-0007,
// amended 2026-12-24), so the actor the gateway publishes and the one it signs
// as are one.
//
// The opt-out SURVIVES: neither manifest value nor env value means disabled.
// What changes is that "I have an identity but did not restate its digest in
// the manifest" stops being indistinguishable from "I have no identity".
//
// ── Why a resolver rather than two inline reads ──────────────────────────────
//
// `lint:trust-env-locality` requires a trust-surface env var to be read in its
// own resolver and nowhere else, and ADR-0053 records why: the lease gate had
// its authority read in several places and they drifted, so the posture
// depended on which one you looked at. Two routes and the receipt emitter need
// this value; an inline `env.INTERLACE_ACTOR_FP` read in each would be that same
// shape at a smaller scale.

import { boundText, type CoreEnv } from "../core-env.ts";
import { hexDecode, hexEncode } from "../wire/hex.ts";

/** Manifest-declared fingerprint wins; env is the fallback. */
export const ACTOR_FP_BINDING = "INTERLACE_ACTOR_FP";

/**
 * Whether `text` is an actor's fingerprint: `sha256:` and 64 lowercase hex
 * digits, as `fingerprintFromPubkey` writes one. The one statement of the
 * form: `cluster.toml`'s parser, the gateway's check of its declaration
 * (`checkGateway`) and the resolver below each ask it.
 *
 * Held rather than trusted because a fingerprint lands verbatim in the
 * discovery index and in a JWT's `kid`. A malformed one would reach every
 * reader of those, and the failure would surface as "your tokens don't
 * verify" somewhere with no view of this file.
 */
export function isActorFingerprint(text: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(text);
}

/** The fingerprint `digest` is, the SHA-256 of a master public key, as a receipt names its actor (RECEIPTS.md §2.1). */
export function fingerprintOf(digest: Uint8Array): string {
  return `sha256:${hexEncode(digest)}`;
}

/** The digest `fingerprint` writes, which `isActorFingerprint` admits: what a receipt that names its actor holds. */
export function fingerprintDigest(fingerprint: string): Uint8Array {
  return hexDecode(fingerprint.slice("sha256:".length));
}

/**
 * Resolve the actor fingerprint, or null when the actor surface is genuinely
 * disabled.
 *
 * Precedence — manifest first, deliberately. The manifest is the committed
 * declaration and an env var must not be able to silently repoint a published
 * identity; the fallback exists for the case where the manifest says nothing,
 * not to override what it does say.
 *
 * `declared` is the manifest's `actor.fingerprint`, passed by the caller, so
 * this resolver (core, ADR-0081) does not read the gateway's manifest types.
 * Either value is held to the one form.
 */
export function resolveActorFingerprint(declared: string, env: CoreEnv): string | null {
  const [setting, fingerprint] = declared === ""
    ? [ACTOR_FP_BINDING, (boundText(env.INTERLACE_ACTOR_FP) ?? "").trim()]
    : ["[gateway.actor].fingerprint", declared];
  if (fingerprint === "") return null;
  // A malformed value is NOT a silent fall-through to "disabled": that would
  // reproduce the bug this file exists to fix, one level down — an operator who
  // set the variable and typoed it would see the same bare 404 as one who never
  // set it at all.
  if (!isActorFingerprint(fingerprint)) {
    throw new ActorConfigError(`${setting} is not a fingerprint, which is "sha256:" and 64 lowercase hex digits`);
  }
  return fingerprint;
}

/**
 * A setting that names the actor names none: a fingerprint of another form, a
 * key that is no Ed25519 public key, or one the fingerprint does not name
 * (`declaredActor`, `published-actor.ts`). The message names the setting, and
 * for a key that is another's the two fingerprints. It never holds a key's
 * text, or a fingerprint setting that is no fingerprint.
 */
export class ActorConfigError extends Error {
  override readonly name = "ActorConfigError";
}

/**
 * Derive the canonical fingerprint from raw master public-key bytes.
 *
 * Exported so `cloister dev bootstrap` and any operator tooling compute it the
 * same way the runtime validates it — a second derivation elsewhere is how the
 * published digest and the real key drift apart.
 */
export async function fingerprintFromPubkey(pubkey: Uint8Array): Promise<string> {
  return fingerprintOf(new Uint8Array(await crypto.subtle.digest("SHA-256", pubkey as BufferSource)));
}
