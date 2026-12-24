/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  NOTME_BUNDLE_PATH,
  notmeBundleFetcher,
} from "../../src/storage/notme-bundle-fetcher.ts";
import { CaUnavailableError, _resetCache, getCABundle, type CABundle } from "../../src/storage/ca-bundle-cache.ts";
import { caBundleLedger } from "../../src/trust-store.ts";
import type { Env } from "../../src/types.ts";
import { makeRootKey, signedBundle, type RootKey } from "../helpers/ca-bundle.ts";

// ── Fake NOTME service binding ──────────────────────────────────────────
//
// The vitest config stubs NOTME globally as a 503-responder. For these
// tests we want to exercise different responses per test, so we build
// custom Env objects with our own NOTME stub. workerd's Fetcher
// interface is shaped like `{ fetch: (req) => Promise<Response> }` —
// any object matching that works in place of the real binding.

type FetchResponder = (req: Request) => Promise<Response> | Response;

function envWithNotme(responder: FetchResponder): Env {
  return Object.assign({}, env, {
    NOTME: { fetch: responder } as unknown as Env["NOTME"],
  }) as Env;
}

const SAMPLE_BUNDLE: CABundle = {
  epoch:    7,
  seqno:    1,
  keys:     { active: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=" },
  keyId:    "active",
  issuedAt: 1_700_000_050,
  signature: "AAECAwQFBgcICQoLDA0ODw==",
};

// ── Happy path ──────────────────────────────────────────────────────────

describe("notmeBundleFetcher — happy path", () => {
  it("calls the NOTME binding at NOTME_BUNDLE_PATH and returns the parsed JSON", async () => {
    let receivedUrl = "";
    let receivedMethod = "";
    const e = envWithNotme(async (req) => {
      const u = new URL(req.url);
      receivedUrl = u.pathname;
      receivedMethod = req.method;
      return Response.json(SAMPLE_BUNDLE);
    });

    const fetcher = notmeBundleFetcher(e);
    const result = await fetcher();
    expect(receivedUrl).toBe(NOTME_BUNDLE_PATH);
    expect(receivedMethod).toBe("GET");
    expect(result).toEqual(SAMPLE_BUNDLE);
  });

  it("preserves all CABundle fields including optional prevKeyId", async () => {
    const withPrev: CABundle = { ...SAMPLE_BUNDLE, prevKeyId: "kid_old" };
    const e = envWithNotme(async () => Response.json(withPrev));
    const result = await notmeBundleFetcher(e)();
    expect(result?.prevKeyId).toBe("kid_old");
  });
});

// ── Failure paths: return null silently ─────────────────────────────────

describe("notmeBundleFetcher — failures return null (no exceptions leak)", () => {
  it("returns null when notme returns 5xx", async () => {
    const e = envWithNotme(async () => new Response("server error", { status: 503 }));
    expect(await notmeBundleFetcher(e)()).toBeNull();
  });

  it("returns null when notme returns 4xx", async () => {
    const e = envWithNotme(async () => new Response("not found", { status: 404 }));
    expect(await notmeBundleFetcher(e)()).toBeNull();
  });

  it("returns null when the response body isn't valid JSON", async () => {
    const e = envWithNotme(async () => new Response("not-json{", { status: 200 }));
    expect(await notmeBundleFetcher(e)()).toBeNull();
  });

  it("returns null when the JSON has the wrong shape (missing epoch)", async () => {
    const broken = { seqno: 1, keys: {}, keyId: "x", issuedAt: 1, signature: "" };
    const e = envWithNotme(async () => Response.json(broken));
    expect(await notmeBundleFetcher(e)()).toBeNull();
  });

  it("returns null when the JSON has the wrong shape (keys not Record<string, string>)", async () => {
    const broken = { ...SAMPLE_BUNDLE, keys: { active: 12345 } };
    const e = envWithNotme(async () => Response.json(broken));
    expect(await notmeBundleFetcher(e)()).toBeNull();
  });

  it("returns null when the JSON has the wrong shape (signature not a string)", async () => {
    const broken = { ...SAMPLE_BUNDLE, signature: 12345 };
    const e = envWithNotme(async () => Response.json(broken));
    expect(await notmeBundleFetcher(e)()).toBeNull();
  });

  it("returns null when prevKeyId has a wrong type (number instead of string)", async () => {
    const broken = { ...SAMPLE_BUNDLE, prevKeyId: 99 };
    const e = envWithNotme(async () => Response.json(broken));
    expect(await notmeBundleFetcher(e)()).toBeNull();
  });

  it("returns null when fetch throws (network error simulated)", async () => {
    const e = envWithNotme(() => { throw new Error("EHOSTUNREACH"); });
    expect(await notmeBundleFetcher(e)()).toBeNull();
  });

  it("returns null when fetch returns a rejected promise", async () => {
    const e = envWithNotme(async () => { throw new Error("network down"); });
    expect(await notmeBundleFetcher(e)()).toBeNull();
  });
});

// ── Trust-isolation: this module never verifies signatures ──────────────

describe("notmeBundleFetcher — trust-isolation contract", () => {
  it("returns the bundle UNVERIFIED — signature checking is the cache layer's job", async () => {
    // The fetcher must not try to verify the signature; that's
    // getCABundle's job (via bundleRootProblem). Here we hand a
    // bundle with an obviously-bogus signature and confirm the fetcher
    // returns it as-is. Any unverified data leaks would surface as a
    // mismatch with this test.
    const bogus: CABundle = { ...SAMPLE_BUNDLE, signature: "obviously_not_a_real_sig" };
    const e = envWithNotme(async () => Response.json(bogus));
    const result = await notmeBundleFetcher(e)();
    expect(result).toEqual(bogus);
  });
});

// ── End-to-end: fetcher → getCABundle → verify ───────────────────────────

describe("notmeBundleFetcher — end-to-end with getCABundle", () => {
  beforeEach(() => { _resetCache(); });
  afterEach(() => { _resetCache(); });

  /** The bundle a gateway that pins `root` reads when notme answers with `served`, at the time it was issued. */
  function read(served: CABundle, root: RootKey): Promise<CABundle> {
    const e = envWithNotme(async () => Response.json(served));
    return getCABundle(notmeBundleFetcher(e), served.issuedAt * 1000, { root: root.publicKey, ledger: caBundleLedger(e) });
  }

  it("fetches via NOTME, holds the bundle to the pinned root, and returns it", async () => {
    const root = await makeRootKey();
    const signed = await signedBundle(root);
    expect(await read(signed, root)).toEqual(signed);
  });

  it("refuses a bundle another key signed: the check gates the cache", async () => {
    const root = await makeRootKey();
    const forged = await signedBundle(await makeRootKey(), { keys: { active: root.publicKeyB64 } });
    await expect(read(forged, root)).rejects.toThrow(CaUnavailableError);
  });
});
