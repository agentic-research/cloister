/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The ledger of accepted CA bundles (ADR-0007, amended 2026-12-23): the
// TrustStore keeps the newest bundle offered from each root, so the gateway
// takes none older. The cache's tests (`ca-bundle-cache.test.ts`) read it
// through the gateway's fetch; these read the table's rule itself.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { CABundle } from "../../src/storage/ca-bundle-cache.ts";
import type { TrustStore } from "../../src/trust-store.ts";

/**
 * A bundle as the ledger keeps it. The ledger compares seqnos and keeps the
 * bundle whole; its caller has verified it, so it verifies nothing.
 */
function bundle(seqno: number, keyId = "kid_a"): CABundle {
  return {
    epoch: 7,
    seqno,
    keys: { [keyId]: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
    keyId,
    issuedAt: 1_700_000_000,
    signature: "sig-base64-placeholder",
  };
}

/** A TrustStore of the test's own, so what one test keeps is nothing to another. */
function store(): DurableObjectStub<TrustStore> {
  return env.TRUST_STORE.get(env.TRUST_STORE.idFromName(`accepted-ca-bundles-${crypto.randomUUID()}`));
}

const ROOT = `root-spki-sha256:${"ab".repeat(32)}`;
const OTHER = `root-spki-sha256:${"cd".repeat(32)}`;

describe("TrustStore.admitAuthorityBundle", () => {
  it("keeps the first bundle it is offered from a root, and answers with it after", async () => {
    const s = store();
    expect(await s.admitAuthorityBundle(ROOT, bundle(42))).toEqual(bundle(42));
    expect(await s.admitAuthorityBundle(ROOT, bundle(41))).toEqual(bundle(42));
  });

  it("keeps a bundle with a higher seqno in place of the one it held", async () => {
    const s = store();
    await s.admitAuthorityBundle(ROOT, bundle(42));
    expect(await s.admitAuthorityBundle(ROOT, bundle(43))).toEqual(bundle(43));
    expect(await s.admitAuthorityBundle(ROOT, bundle(42))).toEqual(bundle(43));
  });

  it("keeps a bundle at the seqno it holds in place of the one it held", async () => {
    const s = store();
    await s.admitAuthorityBundle(ROOT, bundle(42, "kid_a"));
    expect(await s.admitAuthorityBundle(ROOT, bundle(42, "kid_b"))).toEqual(bundle(42, "kid_b"));
    expect(await s.admitAuthorityBundle(ROOT, bundle(41))).toEqual(bundle(42, "kid_b"));
  });

  it("keeps each root's apart", async () => {
    const s = store();
    await s.admitAuthorityBundle(ROOT, bundle(43));
    expect(await s.admitAuthorityBundle(OTHER, bundle(42))).toEqual(bundle(42));
    expect(await s.admitAuthorityBundle(ROOT, bundle(1))).toEqual(bundle(43));
    expect(await s.admitAuthorityBundle(OTHER, bundle(1))).toEqual(bundle(42));
  });

  it("keeps the newer of two bundles offered at once, whichever arrives first", async () => {
    for (const order of [[43, 42], [42, 43]]) {
      const s = store();
      await Promise.all(order.map((seqno) => s.admitAuthorityBundle(ROOT, bundle(seqno))));
      expect(await s.admitAuthorityBundle(ROOT, bundle(1)), String(order)).toEqual(bundle(43));
    }
  });

  it("refuses a seqno that is not an integer, as its STRICT table does, and keeps nothing", async () => {
    await runInDurableObject(store(), async (instance: TrustStore) => {
      expect(() => instance.admitAuthorityBundle(ROOT, bundle(1.5))).toThrow(
        new Error(
          "cannot store REAL value in INTEGER column accepted_ca_bundles.seqno: " +
            "SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_DATATYPE)",
        ),
      );
      expect(instance.admitAuthorityBundle(ROOT, bundle(1))).toEqual(bundle(1));
    });
  });
});
