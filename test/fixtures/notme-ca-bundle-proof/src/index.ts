// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Proof-only notme worker for local lease-gated /mcp smoke tests.
// It implements just the service-binding endpoint cloister needs:
// GET /internal/ca-bundle -> signed JSON CABundle.

import type { CABundle } from "../../../../src/storage/ca-bundle-cache.ts";
import { bundleCanonical } from "../../../../src/storage/bundle-canonical.ts";
// Single source of truth for the test master keypair is the generated cert
// fixtures. Importing (rather than re-pasting) means a fixture regen can't
// silently leave this harness signing with a stale key (cloister-31c844).
import {
  MASTER_PUBKEY_B64_STD,
  MASTER_PUBKEY_B64 as MASTER_PUBKEY_B64_URL,
} from "../../../wire/fixtures/cert-chain.ts";

// Well-known test seed = raw bytes 0x01..0x20, the private half of the master
// keypair whose public half is imported above. NOT a real secret; paired with
// gen-fixture.rs. If the fixture master key ever rotates, signing fails
// verification at proof-run time rather than silently.
const MASTER_PRIV_SEED_B64_URL = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";

const BASE_BUNDLE: Omit<CABundle, "signature" | "issuedAt"> = {
  epoch: 7,
  seqno: 1,
  keys: { active: MASTER_PUBKEY_B64_STD },
  keyId: "active",
};

let masterKey: Promise<CryptoKey> | null = null;

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "notme-ca-bundle-proof" });
    }
    if (request.method === "GET" && url.pathname === "/internal/ca-bundle") {
      // Issued when it is asked for, as notme issues one: the gateway serves
      // no bundle issued more than BUNDLE_MAX_AGE_MS before its clock.
      return Response.json(await signedBundle(Math.floor(Date.now() / 1000)));
    }
    return new Response("not found", { status: 404 });
  },
};

async function signedBundle(issuedAt: number): Promise<CABundle> {
  masterKey ??= crypto.subtle.importKey(
    "jwk",
    {
      kty: "OKP",
      crv: "Ed25519",
      d: MASTER_PRIV_SEED_B64_URL,
      x: MASTER_PUBKEY_B64_URL,
    },
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const unsigned: Omit<CABundle, "signature"> = { ...BASE_BUNDLE, issuedAt };
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "Ed25519",
      await masterKey,
      bundleCanonical({ ...unsigned, signature: "" }) as BufferSource,
    ),
  );
  return { ...unsigned, signature: b64Std(sig) };
}

function b64Std(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

