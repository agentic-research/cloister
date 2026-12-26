/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import { bundleRootProblem } from "../../src/storage/bundle-canonical.ts";
import { verifyCertChain } from "../../src/wire/signet-verify.ts";
import { base64Decode, base64UrlDecode } from "../../src/wire/base64.ts";
import { certificateParts } from "../../src/wire/certificate.ts";
import { CERT_FULL_B64, EPHEMERAL_PUBKEY_B64 } from "../wire/fixtures/cert-chain.ts";
import { tbsCertificate, testAuthority } from "./lease-cert.ts";

// The test authority is held to LLO's golden certificate, so a certificate it
// mints is one the generator of the golden vectors would write for the same
// claims, signed by a master made for the test.

describe("testAuthority", () => {
  it("writes a certificate as the golden vectors' generator does: CERT_FULL's TBSCertificate, for its claims", () => {
    const tbs = tbsCertificate({ scope: "bead_create:/repos/foo" }, base64UrlDecode(EPHEMERAL_PUBKEY_B64));
    expect(tbs).toEqual(certificateParts(base64UrlDecode(CERT_FULL_B64))?.signed);
  });

  it("mints a certificate the verifier reads under the authority's master, with the claims it was given", async () => {
    const authority = await testAuthority();
    const cert = base64UrlDecode(await authority.mint({ scope: "tool:bead_create:/repos/foo", epoch: 9, peerFp: "sha256:feed" }));
    const chain = await verifyCertChain(cert, base64Decode(authority.masterPubkeyB64Std));
    if (!chain.ok) throw new Error(`expected the chain to verify: ${chain.reason}`);
    expect(chain.claims).toMatchObject({ scope: "tool:bead_create:/repos/foo", epoch: 9, peerFp: "sha256:feed" });
    expect(Array.from(chain.claims.ephemeralPubkey)).toEqual(Array.from(base64UrlDecode(EPHEMERAL_PUBKEY_B64)));
  });

  it("each authority's master is its own: one's certificate does not verify under another's", async () => {
    const one = await testAuthority();
    const other = await testAuthority();
    const cert = base64UrlDecode(await other.mint({ scope: "*" }));
    expect((await verifyCertChain(cert, base64Decode(one.masterPubkeyB64Std))).ok).toBe(false);
  });

  it("its CA bundle is the spec's: the master is the active key and the bundle's signer (interlace-spec 0.1.0 §1.3)", async () => {
    const authority = await testAuthority();
    const other = await testAuthority();
    const bundle = await authority.caBundle();
    expect({ keyId: bundle.keyId, keys: bundle.keys }).toEqual({ keyId: "active", keys: { active: authority.masterPubkeyB64Std } });
    expect(await bundleRootProblem(bundle, base64Decode(authority.masterPubkeyB64Std))).toBeNull();
    expect(await bundleRootProblem(bundle, base64Decode(other.masterPubkeyB64Std))).not.toBeNull();
  });
});
