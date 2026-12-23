/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// cross-tenant-vault.test.ts — ADR-0030 §A3 + threat-model §13.7.2 +
// §13.7.3 contract tests (cloister-0ffb3f vault-1).
//
// What this pins:
//   - VAULT_KEK_TENANT_SCOPED opt-in: when set, each vault DO derives
//     a DIFFERENT KEK from the shared cluster master via HKDF using
//     `this.ctx.id.name` as the tenantName. Two tenants' KEKs are
//     independent (HKDF property). workerd gives a vault its name when the
//     stub that woke it was made by name; one woken through an id with no
//     name derives no key (ADR-0030 §A3, amended 2026-12-21). The last
//     block reads both inside the Durable Object.
//   - Cross-tenant decrypt fails: a credential written under tenant
//     A's KEK cannot be read by tenant B's vault DO even if B
//     somehow obtained A's ciphertext (would require V8 escape or
//     compose-shape misconfig — both out of scope for v1; the contract
//     is the KEK-level isolation).
//   - Back-compat: when VAULT_KEK_TENANT_SCOPED is unset, behavior is
//     unchanged (single shared KEK across DOs of this class).
//
// Two layers of isolation now apply:
//   1. DO instance (ADR-0021 idFromName) — distinct SQLite storage
//   2. KEK derivation (ADR-0030 §A3) — distinct AES key
//
// The combination is the §13.7.3 contract: cluster-master compromise
// = all cluster-tier tenants compromised (HKDF-derivable from root),
// but cross-tenant reads STILL fail because each DO's KEK is bound
// to its tenantName.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { Env } from "../../src/types.ts";
import { type CredentialVault, vaultKekSource } from "../../src/vault-store.ts";
import { deriveClusterTenantKek } from "../../vault/src/kek-scope.ts";

// Two tenant id-names — what `ctx.id.name` would be inside each
// tenant's vault DO instance.
const TENANT_ALICE = "alice";
const TENANT_BOB = "bob";

/** A root given as text: its UTF-8 bytes. */
const text = (s: string): Uint8Array => new TextEncoder().encode(s);

const SUBJECT_FP =
  "1111111111111111111111111111111111111111111111111111111111111111";

function stub(name: string) {
  const ns = env.VAULT_STORE!;
  return ns.get(ns.idFromName(name));
}

describe("ADR-0030 §A3 cluster-tier KEK independence (deriveClusterTenantKek property)", () => {
  it("different tenant names → independent derived KEK bytes (HKDF property)", async () => {
    const root = env.VAULT_KEK_SOURCE
      ? "cluster-root-fixture-2026-06-22"
      : "fallback-root";
    const aliceKek = await deriveClusterTenantKek(text(root), TENANT_ALICE);
    const bobKek = await deriveClusterTenantKek(text(root), TENANT_BOB);
    expect(aliceKek).not.toBe(bobKek);
    // HKDF property: byte-for-byte different (no prefix overlap)
    expect(aliceKek.slice(0, 8)).not.toBe(bobKek.slice(0, 8));
  });

  it("same tenant name + same root → identical KEK (determinism)", async () => {
    const root = "deterministic-root";
    const a = await deriveClusterTenantKek(text(root), TENANT_ALICE);
    const b = await deriveClusterTenantKek(text(root), TENANT_ALICE);
    expect(a).toBe(b);
  });
});

describe("vault DO cross-tenant isolation (storage layer — ADR-0021)", () => {
  it("alice's credential is unreachable from bob's DO instance (different idFromName)", async () => {
    const aliceStub = stub(TENANT_ALICE);
    const bobStub = stub(TENANT_BOB);

    await aliceStub.putCredential(SUBJECT_FP, "external-api", {
      upstream: "https://api.example/v1",
      credential: "alice-secret-token",
      allowedSubs: ["did:peer:alice"],
    });

    // Bob's DO instance has its own SQLite storage; alice's row
    // simply doesn't exist there.
    const fromBob = await bobStub.getCredentialMetadata(SUBJECT_FP, "external-api");
    expect(fromBob).toBeNull();

    // Sanity: alice can read her own metadata (the headers are
    // sealed inside the DO; getCredentialMetadata returns the
    // public envelope only — upstream + allowedSubs).
    const fromAlice = await aliceStub.getCredentialMetadata(SUBJECT_FP, "external-api");
    expect(fromAlice).not.toBeNull();
    expect(fromAlice?.upstream).toBe("https://api.example/v1");
  });

  it("alice and bob can hold credentials at the same (subject_fp, service) without collision", async () => {
    const aliceStub = stub(TENANT_ALICE);
    const bobStub = stub(TENANT_BOB);

    await aliceStub.putCredential(SUBJECT_FP, "shared-service-name", {
      upstream: "https://api-alice.example/",
      credential: "alice-token",
      allowedSubs: ["did:peer:any"],
    });
    await bobStub.putCredential(SUBJECT_FP, "shared-service-name", {
      upstream: "https://api-bob.example/",
      credential: "bob-token",
      allowedSubs: ["did:peer:any"],
    });

    const fromAlice = await aliceStub.getCredentialMetadata(SUBJECT_FP, "shared-service-name");
    const fromBob = await bobStub.getCredentialMetadata(SUBJECT_FP, "shared-service-name");

    // Two distinct credentials co-exist; neither leaks into the other.
    // (Headers are sealed in the DO; the metadata view is enough to
    //  prove independent rows because the upstream URLs differ.)
    expect(fromAlice?.upstream).toBe("https://api-alice.example/");
    expect(fromBob?.upstream).toBe("https://api-bob.example/");
  });
});

describe("§13.7.3 threat-model contract — KEK derivation makes cross-tenant ciphertext unrecoverable", () => {
  it("alice's derived KEK is NOT bob's derived KEK (would require cluster-master compromise to recover both)", async () => {
    // This is the formal property test that backs the threat-model
    // §13.7.3 entry: even if bob's vault DO somehow GAINS access to
    // alice's encrypted bytes (e.g. via a V8 escape), bob's KEK
    // can't decrypt them. The KEK derivation IS the isolation.
    //
    // This test asserts the bytes-level property; the V8-escape
    // scenario is intentionally not simulated (defense-in-depth
    // against a primitive we don't have today).
    const sharedRoot = "shared-cluster-master-root";
    const aliceKek = await deriveClusterTenantKek(text(sharedRoot), TENANT_ALICE);
    const bobKek = await deriveClusterTenantKek(text(sharedRoot), TENANT_BOB);

    expect(aliceKek).not.toBe(bobKek);
    // The two KEKs are 64-char hex (32 bytes each). HKDF guarantees
    // no derivable relationship between (root, "alice") and (root, "bob")
    // outputs given just the root and "bob" (without recomputing
    // "alice"'s output).
    expect(aliceKek).toMatch(/^[0-9a-f]{64}$/);
    expect(bobKek).toMatch(/^[0-9a-f]{64}$/);
  });

  it("attacker holding cluster master CAN re-derive any tenant's KEK from tenantName (the explicit threat-model boundary)", async () => {
    // §13.7.3 makes this property EXPLICIT: cluster-master compromise
    // = all cluster-tier tenants compromised. The test asserts this
    // structurally — given the master + the public tenant_name list,
    // an attacker reproduces every KEK byte-identically. This is the
    // EXPECTED behavior; mitigation is operator-controlled root
    // protection (Keychain, libsecret, sign-helper, etc) via the
    // ADR-0014 URL-spec resolver.
    const compromisedRoot = "compromised-cluster-master";
    const honestAliceKek = await deriveClusterTenantKek(text(compromisedRoot), TENANT_ALICE);
    // Attacker, holding the same root + the public tenant list,
    // recomputes alice's KEK:
    const attackerComputedAliceKek = await deriveClusterTenantKek(text(compromisedRoot), TENANT_ALICE);
    expect(attackerComputedAliceKek).toBe(honestAliceKek);
  });
});

describe("a vault's tenant key is its name's, and a vault with no name has none (ADR-0030 §A3, amended 2026-12-21)", () => {
  // The test Worker's environment leaves VAULT_KEK_TENANT_SCOPED unset, as a
  // deployment's default does. This one turns it on.
  const scoped: Env = { ...env, VAULT_KEK_TENANT_SCOPED: "1" };
  const ns = () => env.VAULT_STORE!;

  /**
   * What the vault `stub` reaches reads its key from, in `environment`: the
   * key, or why it has none. It is read inside the Durable Object, from the
   * id workerd gave the instance, and an error is caught there: one that
   * crosses the stub is counted as an error of the run.
   */
  function keyOf(stub: DurableObjectStub<CredentialVault>, environment: Env): Promise<{ key: Uint8Array } | { refused: string }> {
    return runInDurableObject(stub, async (_instance, state) => {
      try {
        return { key: await vaultKekSource(environment, state.id).resolve() };
      } catch (e) {
        return { refused: e instanceof Error ? e.message : String(e) };
      }
    });
  }

  /** The refusal of a tenant-scoped vault that has no name. */
  const NAMELESS = { refused: expect.stringContaining("this vault was woken through an id with none (idFromString or newUniqueId), so it derives no key") };

  it("a vault reached by name reads it, and its key is the HKDF of the root for that name", async () => {
    const root = await keyOf(ns().get(ns().idFromName(TENANT_ALICE)), env);
    if (!("key" in root)) throw new Error(`the test Worker's vault reads no key: ${root.refused}`);

    const alice = await keyOf(ns().get(ns().idFromName(TENANT_ALICE)), scoped);
    const bob = await keyOf(ns().getByName(TENANT_BOB), scoped);
    // A tenant's key is the bytes of its derivation's hex text.
    expect(alice).toEqual({ key: text(await deriveClusterTenantKek(root.key, TENANT_ALICE)) });
    expect(bob).toEqual({ key: text(await deriveClusterTenantKek(root.key, TENANT_BOB)) });
    expect(alice).not.toEqual(bob);
  });

  it("a vault woken through an id with no name derives no key, even when the id is a name's", async () => {
    expect(await keyOf(ns().get(ns().newUniqueId()), scoped)).toEqual(NAMELESS);

    const named = ns().idFromName("woken-by-its-id").toString();
    expect(await keyOf(ns().get(ns().idFromString(named)), scoped)).toEqual(NAMELESS);
    // With the scope off, the same instance reads the one key every vault shares.
    expect(await keyOf(ns().get(ns().idFromString(named)), env)).toHaveProperty("key");
  });

  it("a vault woken by name keeps the name while it runs, whatever stub reaches it next", async () => {
    const woken = await keyOf(ns().get(ns().idFromName("woken-by-name")), scoped);
    expect(woken).toHaveProperty("key");
    const byItsId = ns().idFromString(ns().idFromName("woken-by-name").toString());
    expect(await keyOf(ns().get(byItsId), scoped)).toEqual(woken);
  });
});
