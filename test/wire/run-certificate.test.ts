/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A run's certificate, as the gateway reads it. `cloister run` makes an
// authority for each run (cli/lib/harness/dev-authority.mjs), and the lease
// check reads each certificate it issues with the gateway's verifier
// (`verifyCertChain`, src/wire/signet-verify.ts), LLO's, which runs here in
// workerd as it does in the gateway. cli/test/harness/dev-authority.test.mjs
// reads the same certificates with Node's X.509 parser.
//
// workerd refuses to compile WebAssembly from bytes, so a confined run's
// digest is given here as bytes; that test holds the digest to LLO's vectors.

import { describe, expect, it } from "vitest";
import { RUN_EPOCH, devAuthority } from "../../cli/lib/harness/dev-authority.mjs";
import { base64Decode, base64UrlDecode } from "../../src/wire/base64.ts";
import { verifyCertChain, type CertClaims } from "../../src/wire/signet-verify.ts";

/** The claims the gateway's verifier reads from `certDerB64Url` under `masterPubB64Std`. */
async function claimsOf(certDerB64Url: string, masterPubB64Std: string): Promise<CertClaims> {
  const chain = await verifyCertChain(base64UrlDecode(certDerB64Url), base64Decode(masterPubB64Std));
  if (!chain.ok) throw new Error(`the run's certificate does not verify: ${chain.reason}`);
  return chain.claims;
}

describe("a run's certificate, read by the gateway's verifier", () => {
  it("verifies under the run's master, with the run's claims and the key it names", async () => {
    const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
    const issued = await authority.issue();
    const claims = await claimsOf(issued.certDerB64Url, authority.masterPubB64Std);
    expect(claims).toEqual({
      ephemeralPubkey: base64UrlDecode(issued.ephemeralPubB64Url),
      notBefore: issued.notBefore,
      notAfter: issued.notAfter,
      epoch: RUN_EPOCH,
      peerFp: authority.peerFp,
      scope: "*",
    });
  });

  it("a confined run's certificate commits to its manifest's digest", async () => {
    const digest = new Uint8Array(32).map((_, i) => i);
    const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: digest });
    const claims = await claimsOf((await authority.issue()).certDerB64Url, authority.masterPubB64Std);
    expect(claims.confinementDigest).toEqual(digest);
  });

  it("does not verify under another run's master", async () => {
    const one = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
    const other = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
    const chain = await verifyCertChain(base64UrlDecode((await other.issue()).certDerB64Url), base64Decode(one.masterPubB64Std));
    expect(chain.ok).toBe(false);
  });

  it.each([
    // RFC 5280 §4.1.2.5: UTCTime through 2049, GeneralizedTime from 2050.
    ["both UTCTime", Date.UTC(2049, 0, 1)],
    ["UTCTime, then GeneralizedTime", Date.UTC(2049, 11, 31, 23, 58)],
    ["both GeneralizedTime", Date.UTC(2050, 0, 1)],
  ])("reads the window it writes, %s", async (_name, nowMs) => {
    const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null, now: () => nowMs });
    const issued = await authority.issue();
    const claims = await claimsOf(issued.certDerB64Url, authority.masterPubB64Std);
    expect([claims.notBefore, claims.notAfter]).toEqual([nowMs / 1000, nowMs / 1000 + 300]);
  });
});
