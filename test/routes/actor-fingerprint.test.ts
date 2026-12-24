/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The one resolver for the Interlace actor fingerprint (cloister-5f7e5c), and
// the one reading of a fingerprint's form.
//
// What it exists to prevent, measured rather than imagined: with notme running
// and every binding connected, `POST /oauth/token` answered
// `404 identity bridge disabled` — because `actor.fingerprint` was "" and that
// state is indistinguishable from a deliberate opt-out.

import { describe, expect, it } from "vitest";
import {
  ACTOR_FP_BINDING,
  ActorConfigError,
  fingerprintDigest,
  fingerprintFromPubkey,
  fingerprintOf,
  isActorFingerprint,
  resolveActorFingerprint,
} from "../../src/routes/actor-fingerprint.ts";
import type { CoreEnv } from "../../src/core-env.ts";
import { ACTOR_FINGERPRINT, ACTOR_KEY, OTHER_FINGERPRINT, OTHER_KEY } from "../helpers/actor.ts";

const VALID = `sha256:${"a".repeat(64)}`;
const OTHER = `sha256:${"b".repeat(64)}`;

/** Texts that are no fingerprint, each with what is wrong with it. */
const MALFORMED = [
  ["missing prefix", "a".repeat(64)],
  ["wrong prefix", `sha512:${"a".repeat(64)}`],
  ["too short", `sha256:${"a".repeat(63)}`],
  ["too long", `sha256:${"a".repeat(65)}`],
  ["uppercase hex", `sha256:${"A".repeat(64)}`],
  ["non-hex", `sha256:${"g".repeat(64)}`],
  ["a line before it", `sha256:\n${VALID}`],
] as const;

const envWith = (v?: string) => ({ INTERLACE_ACTOR_FP: v } as unknown as CoreEnv);

/** What `f` throws, or a failure when it returns. */
function thrownBy(f: () => unknown): unknown {
  try {
    f();
  } catch (error) {
    return error;
  }
  throw new Error("it returned");
}

describe("isActorFingerprint", () => {
  it("reads what `fingerprintFromPubkey` writes, and nothing written another way", async () => {
    expect(isActorFingerprint(await fingerprintFromPubkey(ACTOR_KEY))).toBe(true);
    for (const [what, text] of MALFORMED) expect(isActorFingerprint(text), what).toBe(false);
    for (const text of ["", `${VALID}\n`, ` ${VALID}`, `${VALID}\n${VALID}`]) {
      expect(isActorFingerprint(text), JSON.stringify(text)).toBe(false);
    }
  });
});

describe("precedence", () => {
  it("prefers the manifest value over the env fallback", () => {
    // Deliberate direction: an env var must not be able to silently repoint a
    // committed identity. The fallback covers "the manifest says nothing", not
    // "override what it says".
    expect(resolveActorFingerprint(VALID, envWith(OTHER))).toBe(VALID);
  });

  it("uses the env fallback when the manifest is empty", () => {
    expect(resolveActorFingerprint("", envWith(VALID))).toBe(VALID);
  });

  it.each(MALFORMED)("holds the manifest value to the same form, whatever the env gives: %s", (_what, value) => {
    // `checkGateway` refuses such a declaration by this function when the
    // gateway reads it, so what the resolver gives is a fingerprint whichever
    // of the two settings gave it.
    expect(thrownBy(() => resolveActorFingerprint(value, envWith(VALID)))).toEqual(new ActorConfigError(
      '[gateway.actor].fingerprint is not a fingerprint, which is "sha256:" and 64 lowercase hex digits',
    ));
  });
});

describe("the opt-out survives", () => {
  it("neither set means disabled", () => {
    // The whole change would be wrong if it removed the ability to publish no
    // identity at all.
    expect(resolveActorFingerprint("", envWith())).toBeNull();
  });

  it("an empty or whitespace env value is still disabled", () => {
    // `.env.local` and wrangler `[vars]` both default these to "", so an empty
    // string is the NORMAL unset representation here, not an edge case.
    expect(resolveActorFingerprint("", envWith(""))).toBeNull();
    expect(resolveActorFingerprint("", envWith("   "))).toBeNull();
  });

  it("null is disabled: workerd binds it when the gateway's host declares the value and its process lacks the variable (ADR-0090 §5)", () => {
    expect(resolveActorFingerprint("", { INTERLACE_ACTOR_FP: null } as unknown as CoreEnv)).toBeNull();
  });

  it("a non-string env value is disabled rather than coerced", () => {
    const env = { INTERLACE_ACTOR_FP: 12345 } as unknown as CoreEnv;
    expect(resolveActorFingerprint("", env)).toBeNull();
  });
});

describe("a malformed env value is loud, not silently disabled", () => {
  // The point of the whole file. Falling through to null here would reproduce
  // the original bug one level down: an operator who SET the variable and
  // typo'd it would get the identical bare 404 as one who never set it.
  it.each(MALFORMED)("throws on %s, naming the binding and never what it holds", (_label, value) => {
    // What it holds may be anything pasted into the wrong line, so the
    // message gives the form instead.
    const error = thrownBy(() => resolveActorFingerprint("", envWith(value))) as Error;
    expect(error).toEqual(new ActorConfigError(
      `${ACTOR_FP_BINDING} is not a fingerprint, which is "sha256:" and 64 lowercase hex digits`,
    ));
    expect(error).toBeInstanceOf(ActorConfigError);
    expect(error.name).toBe("ActorConfigError");
    expect(error.message.includes(value)).toBe(false);
  });

  it("trims before validating, so trailing newlines are accepted", () => {
    // A value pasted into .env.local or piped from a command routinely carries
    // one; rejecting that would be a papercut with no security content.
    expect(resolveActorFingerprint("", envWith(` ${VALID}\n`))).toBe(VALID);
  });
});

describe("derivation", () => {
  it("is SHA-256 over the raw pubkey, in the format the resolver accepts", async () => {
    // The two fingerprints are written out in the helper, computed elsewhere.
    expect(await fingerprintFromPubkey(ACTOR_KEY)).toBe(ACTOR_FINGERPRINT);
    expect(await fingerprintFromPubkey(OTHER_KEY)).toBe(OTHER_FINGERPRINT);

    // Round-trip: what the deriver produces, the validator must accept. These
    // are the two halves that `cloister dev bootstrap` sits between.
    expect(resolveActorFingerprint("", envWith(ACTOR_FINGERPRINT))).toBe(ACTOR_FINGERPRINT);
  });

  it("a digest and its fingerprint each give the other: a receipt holds the one, and a page writes the other", async () => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", ACTOR_KEY));
    expect(fingerprintOf(digest)).toBe(ACTOR_FINGERPRINT);
    expect(fingerprintDigest(ACTOR_FINGERPRINT)).toEqual(digest);
  });
});
