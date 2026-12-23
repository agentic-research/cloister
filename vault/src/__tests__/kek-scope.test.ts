// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors

/**
 * kek-scope.test.ts — unit tests for ADR-0030 §A3 three-tier KEK scoping.
 *
 * Properties pinned (these are the §13.7.3 contract):
 *   - **Determinism**: same (rootKek, tenantName) → same output bytes
 *   - **Independence**: different tenantName → unrelated output bytes
 *   - **Cross-tier separation**: type system prevents accidental
 *     cluster-scope read with a service-tier handle (and vice versa)
 *   - **Validation**: tenant names are constrained so the byte stream
 *     into HKDF can't be manipulated via whitespace / encoding tricks
 *
 * Per cloister-0f60a8.
 */

import { describe, expect, it } from "vitest";

import {
  deriveClusterTenantKek,
  buildKekScopeSource,
  HKDF_INFO_PREFIX,
  type KekScope,
} from "../kek-scope.ts";
import type { KekSourceEnv } from "../kek-source.ts";

/** A key given as text: its UTF-8 bytes. */
const text = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Where a test's port says the vault's host dials KEK_HELPER. */
const HELPER_AUTHORITY = "127.0.0.1:8786";

/** The port a test gives the source: each text in `texts` under its name, and `helper` as KEK_HELPER, dialled at HELPER_AUTHORITY. */
function kekEnv(texts: Readonly<Record<string, string>> = {}, helper?: KekSourceEnv["helper"]): KekSourceEnv {
  return { text: (name) => (Object.hasOwn(texts, name) ? texts[name] : undefined), helper, helperUrl: (path) => `http://${HELPER_AUTHORITY}${path}` };
}

// ── deriveClusterTenantKek — happy path ──────────────────────────────────

describe("deriveClusterTenantKek", () => {
  it("returns 64-char lowercase hex (32 bytes derived)", async () => {
    const kek = await deriveClusterTenantKek(text("root-kek-32-bytes-pretend-A"), "alice");
    expect(kek).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic: same inputs → same output", async () => {
    const a = await deriveClusterTenantKek(text("root-kek-A"), "alice");
    const b = await deriveClusterTenantKek(text("root-kek-A"), "alice");
    expect(a).toBe(b);
  });

  it("produces independent outputs for different tenantName (no shared bytes)", async () => {
    const alice = await deriveClusterTenantKek(text("root-kek-A"), "alice");
    const bob = await deriveClusterTenantKek(text("root-kek-A"), "bob");
    expect(alice).not.toBe(bob);
    // Hex strings are byte-for-byte different (HKDF property — no
    // partial-match leaks).
    for (let i = 0; i < alice.length; i += 2) {
      if (alice.slice(i, i + 2) !== bob.slice(i, i + 2)) {
        return; // at least one byte differs — pass
      }
    }
    throw new Error("alice and bob KEKs are byte-identical");
  });

  it("produces independent outputs for different rootKek (cluster-master rotation)", async () => {
    const a = await deriveClusterTenantKek(text("root-kek-A"), "alice");
    const b = await deriveClusterTenantKek(text("root-kek-B"), "alice");
    expect(a).not.toBe(b);
  });

  it("info prefix is locked to cloister/cred-iso/v1/tenant/", () => {
    // Pinned for conformance — a refactor that changes this would
    // invalidate every existing tenant's KEK silently. The Python
    // ref-impl-py must use the same prefix string byte-for-byte.
    expect(HKDF_INFO_PREFIX).toBe("cloister/cred-iso/v1/tenant/");
  });
});

// ── deriveClusterTenantKek — validation rejections ───────────────────────

describe("deriveClusterTenantKek: tenantName validation", () => {
  it("rejects empty tenantName", async () => {
    await expect(deriveClusterTenantKek(text("root"), "")).rejects.toThrow(/tenantName failed validation/);
  });

  it("rejects uppercase characters", async () => {
    await expect(deriveClusterTenantKek(text("root"), "Alice")).rejects.toThrow(/tenantName failed validation/);
  });

  it("rejects path-traversal attempts", async () => {
    await expect(deriveClusterTenantKek(text("root"), "../foo")).rejects.toThrow(/tenantName failed validation/);
    await expect(deriveClusterTenantKek(text("root"), "a/b")).rejects.toThrow(/tenantName failed validation/);
    await expect(deriveClusterTenantKek(text("root"), "a\\b")).rejects.toThrow(/tenantName failed validation/);
  });

  it("rejects whitespace + control bytes", async () => {
    await expect(deriveClusterTenantKek(text("root"), "a b")).rejects.toThrow(/tenantName failed validation/);
    await expect(deriveClusterTenantKek(text("root"), "a\tb")).rejects.toThrow(/tenantName failed validation/);
    await expect(deriveClusterTenantKek(text("root"), "a\nb")).rejects.toThrow(/tenantName failed validation/);
  });

  it("rejects leading/trailing/doubled dots + hyphens", async () => {
    await expect(deriveClusterTenantKek(text("root"), ".foo")).rejects.toThrow(/tenantName failed validation/);
    await expect(deriveClusterTenantKek(text("root"), "foo.")).rejects.toThrow(/tenantName failed validation/);
    await expect(deriveClusterTenantKek(text("root"), "foo..bar")).rejects.toThrow(/tenantName failed validation/);
    await expect(deriveClusterTenantKek(text("root"), "-foo")).rejects.toThrow(/tenantName failed validation/);
    await expect(deriveClusterTenantKek(text("root"), "foo-")).rejects.toThrow(/tenantName failed validation/);
  });

  it("accepts FQDN-shaped names", async () => {
    const kek = await deriveClusterTenantKek(text("root"), "alice.cluster.example.com");
    expect(kek).toMatch(/^[0-9a-f]{64}$/);
  });

  it("accepts kebab-case names", async () => {
    const kek = await deriveClusterTenantKek(text("root"), "tenant-7");
    expect(kek).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects names longer than 253 chars (DNS limit)", async () => {
    const long = "a".repeat(254);
    await expect(deriveClusterTenantKek(text("root"), long)).rejects.toThrow(/tenantName failed validation/);
  });

  it("rejects empty rootKek", async () => {
    await expect(deriveClusterTenantKek(text(""), "alice")).rejects.toThrow(/non-empty/);
  });

  it("error does NOT echo the offending tenantName (cloister-936890 / C4 oracle fix)", async () => {
    // Adversarial cycle 2026-06-22 caught: pre-fix the validator
    // emitted `kek-scope: cluster-tier tenantName invalid (<reason>):
    // "<echoed-name>"` — exposing both rule kind AND a substring of
    // attacker-controlled bytes. Post-fix the message is a single
    // canonical string with no name echo + no rule kind. Detail goes
    // to log via the call site, not the thrown error.
    const offender = "EVIL-uppercase-PROBE";
    let caught: unknown = null;
    try {
      await deriveClusterTenantKek(text("root"), offender);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).toBe("kek-scope: tenantName failed validation");
    expect(msg).not.toContain(offender);
    expect(msg).not.toContain("EVIL");
    expect(msg).not.toContain("PROBE");
    expect(msg).not.toContain("uppercase");
    expect(msg).not.toContain("disallowed");
    expect(msg).not.toContain("leading");
  });
});

// ── buildKekScopeSource: cluster scope ───────────────────────────────────

describe("buildKekScopeSource: cluster scope", () => {
  it("resolves via HKDF over the cluster root", async () => {
    const env = kekEnv({ MY_ROOT_KEK: "cluster-root-bytes" });
    const scope: KekScope = { kind: "cluster", tenantName: "alice" };
    const src = buildKekScopeSource(scope, "env://MY_ROOT_KEK", new Map(), env);
    const got = await src.resolve();
    const expected = await deriveClusterTenantKek(text("cluster-root-bytes"), "alice");
    // The key is the bytes of the derivation's hex text, as it was when the
    // root was text, so every tenant's key is the one it had.
    expect(got).toEqual(text(expected));
    expect(got).toEqual(text("905726bf06dbb565db0327b6c56753a0d12856f1e04069a5b028195fbc96cbee"));
  });

  it("each tenant gets distinct bytes from the same root", async () => {
    const env = kekEnv({ MY_ROOT_KEK: "shared-root" });
    const aliceSrc = buildKekScopeSource(
      { kind: "cluster", tenantName: "alice" },
      "env://MY_ROOT_KEK",
      new Map(),
      env,
    );
    const bobSrc = buildKekScopeSource(
      { kind: "cluster", tenantName: "bob" },
      "env://MY_ROOT_KEK",
      new Map(),
      env,
    );
    const [alice, bob] = await Promise.all([aliceSrc.resolve(), bobSrc.resolve()]);
    expect(alice).not.toEqual(bob);
  });

  it("propagates errors from the underlying root resolver", async () => {
    const env = kekEnv(); // MY_ROOT_KEK unset
    const src = buildKekScopeSource(
      { kind: "cluster", tenantName: "alice" },
      "env://MY_ROOT_KEK",
      new Map(),
      env,
    );
    await expect(src.resolve()).rejects.toThrow(/unset or empty/);
  });
});

// ── buildKekScopeSource: service scope ───────────────────────────────────

describe("buildKekScopeSource: service scope", () => {
  it("loads from the operator's per-service URL spec", async () => {
    const env = kekEnv({ S1_KEK: "service-1-secret" });
    const services = new Map([["s1", "env://S1_KEK"]]);
    const src = buildKekScopeSource(
      { kind: "service", name: "s1" },
      "ignored", // cluster root irrelevant for service tier
      services,
      env,
    );
    await expect(src.resolve()).resolves.toEqual(text("service-1-secret"));
  });

  it("throws when the named service has no declared spec", () => {
    const env = kekEnv();
    expect(() =>
      buildKekScopeSource(
        { kind: "service", name: "missing" },
        "ignored",
        new Map(),
        env,
      ),
    ).toThrow(/no URL spec declared for service/);
  });

  it("services are independent: different specs → different bytes", async () => {
    const env = kekEnv({ S1: "secret-1", S2: "secret-2" });
    const services = new Map([
      ["s1", "env://S1"],
      ["s2", "env://S2"],
    ]);
    const a = await buildKekScopeSource(
      { kind: "service", name: "s1" },
      "ignored",
      services,
      env,
    ).resolve();
    const b = await buildKekScopeSource(
      { kind: "service", name: "s2" },
      "ignored",
      services,
      env,
    ).resolve();
    expect(a).toEqual(text("secret-1"));
    expect(b).toEqual(text("secret-2"));
  });
});

// ── §13.7.3 contract: cluster-master ≠ service-tier ──────────────────────

describe("§13.7.3 contract: service-tier survives cluster-master compromise", () => {
  it("service-tier KEK is NOT derivable from the cluster root", async () => {
    // Adversary scenario: attacker has the cluster root + the public
    // tenantName list. They can derive every cluster-tier tenant's KEK
    // via HKDF. But the service-tier KEK was provisioned independently
    // and has no derivation path from the cluster root.
    const env = kekEnv({
      CLUSTER_ROOT: "compromised-root",
      SERVICE_S1_KEK: "independent-service-secret",
    });
    const services = new Map([["s1", "env://SERVICE_S1_KEK"]]);

    // Attacker derives cluster-tier KEKs for every known tenant.
    const aliceClusterKek = await buildKekScopeSource(
      { kind: "cluster", tenantName: "alice" },
      "env://CLUSTER_ROOT",
      services,
      env,
    ).resolve();
    // Service-tier KEK is unrelated.
    const serviceKek = await buildKekScopeSource(
      { kind: "service", name: "s1" },
      "env://CLUSTER_ROOT",
      services,
      env,
    ).resolve();
    expect(aliceClusterKek).not.toEqual(serviceKek);
    const aliceText = new TextDecoder().decode(aliceClusterKek);
    const serviceText = new TextDecoder().decode(serviceKek);
    expect(aliceText).not.toContain(serviceText);
    expect(serviceText).not.toContain(aliceText);
  });
});

// ── KekScope: TYPE-level cross-tier separation ───────────────────────────

describe("KekScope: compile-time tier separation", () => {
  it("cluster + service scopes are distinct types", () => {
    // This test is mostly a TypeScript-compile-time assertion expressed
    // at runtime. If the discriminator were lost, a single object could
    // satisfy both tiers — which the threat model rejects (§13.7.3).
    const cluster: KekScope = { kind: "cluster", tenantName: "alice" };
    const service: KekScope = { kind: "service", name: "s1" };
    expect(cluster.kind).toBe("cluster");
    expect(service.kind).toBe("service");
    // @ts-expect-error — `tenantName` is not on the service-tier shape
    void service.tenantName;
    // @ts-expect-error — `name` is not on the cluster-tier shape
    void cluster.name;
  });
});

// ── Known answers ─────────────────────────────────────────────────────────

describe("deriveClusterTenantKek: known answers, computed apart from this code", () => {
  // Each answer is HKDF-SHA256 of the root's bytes, with no salt and the info
  // `cloister/cred-iso/v1/tenant/<tenant>`, 32 bytes as lowercase hex,
  // computed with Node's `crypto.hkdfSync` (OpenSSL's HKDF), not the Web
  // Crypto this code calls. A change to the bytes any input derives, a root's
  // included, changes a tenant's key and fails here. Regenerate one only
  // with a v1→v2 transition of the info prefix or the hash.
  it.each([
    ["alice", text("conformance-root-2026-06-22"), "2d7ed49ae9d625c153378e5c6c95458506e8bcc4f6a2eab432693765a1b8042d"],
    ["alice", text("root-kek-A"), "a7855dfc3cbbd88b9ae75f88e3e87fe2328b941901363b8039fa6260398a7b26"],
    ["bob", text("root-kek-A"), "93fd3773c5f37ded4a7260ecb9d52fe05525c2f26f80ad05add8600221996faf"],
    // A root that is not UTF-8 (a lone 0xff, a NUL, a broken two-byte
    // sequence, a line feed) derives from its bytes as given.
    ["alice", Uint8Array.from([0xff, 0x00, 0xc3, 0x28, 0x0a]), "b4a079a67cb97b36f0dcefaa120999691d9bc35bb5cd0d654c998fd960003613"],
  ])("tenant %s, root %#", async (tenant, root, answer) => {
    await expect(deriveClusterTenantKek(root, tenant)).resolves.toBe(answer);
  });
});
