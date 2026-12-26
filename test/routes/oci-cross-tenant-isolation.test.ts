/// <reference types="@cloudflare/vitest-pool-workers/types" />
// Cross-tenant isolation tests for the OCI registry surface.
// Closes cloister-7c0a0b per ADR-0029 (slices 2 + 3): the OCI pull
// surface MUST gate on per-repo membership recorded at push time.
//
// Without this gate, the singleton BlobStore exposes blobs cross-
// tenant: pushing under repo A then GET-ing as repo B returns 200
// with the bytes. This test file asserts the opposite: cross-tenant
// pulls return constant-shape 404 (matching the §9.4 "exists but
// not yours" precedent from threat-model.md / ADR-0024 — the response
// shape is indistinguishable from "digest doesn't exist anywhere").

import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { blobStoreStub } from "../../src/blob-store.ts";
import { OciRegistryRoute } from "../../src/routes/oci-registry.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import { GOLDEN_GATEWAY } from "../helpers/signed-request.ts";

beforeEach(async () => {
  // Reset TrustStore tables so prior tests don't grant cross-test membership.
  const trust = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(trust, async (_inst, state) => {
    state.storage.sql.exec("DELETE FROM registry_tags");
    state.storage.sql.exec("DELETE FROM registry_blob_membership");
  });
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function mkReq(path: string, method: "POST" | "PUT" | "GET" | "HEAD", init: RequestInit = {}): Request {
  return new Request(`http://x${path}`, { method, ...init });
}

describe("OCI cross-tenant isolation (cloister-7c0a0b / ADR-0029)", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("blob pushed under repo A is NOT readable from repo B (constant-shape 404)", async () => {
    const payload = new TextEncoder().encode("tenant-A-private-bytes");
    const digest  = await sha256Hex(payload);

    // Tenant A pushes the blob.
    const push = await route.handle(
      mkReq(`/v2/tenant-a/cache/blobs/uploads/?digest=sha256:${digest}`, "POST", { body: payload }),
      env,
    );
    expect(push.status).toBe(201);

    // Same tenant can pull it back (sanity — same-repo path still works).
    const sameRepoPull = await route.handle(
      mkReq(`/v2/tenant-a/cache/blobs/sha256:${digest}`, "GET"), env,
    );
    expect(sameRepoPull.status).toBe(200);

    // Tenant B attempts the cross-tenant pull — MUST be 404.
    const crossRepoPull = await route.handle(
      mkReq(`/v2/tenant-b/cache/blobs/sha256:${digest}`, "GET"), env,
    );
    expect(crossRepoPull.status).toBe(404);

    // Response shape MUST be the standard BLOB_UNKNOWN — the same body
    // a caller would see for a digest that doesn't exist at all. The
    // membership boundary is invisible to attackers probing the namespace.
    const body = await crossRepoPull.json() as { errors: { code: string }[] };
    expect(body.errors[0].code).toBe("BLOB_UNKNOWN");
  });

  it("HEAD blob also enforces cross-tenant boundary (no existence oracle)", async () => {
    const payload = new TextEncoder().encode("HEAD-probe-bytes");
    const digest  = await sha256Hex(payload);

    await route.handle(
      mkReq(`/v2/tenant-a/cache/blobs/uploads/?digest=sha256:${digest}`, "POST", { body: payload }),
      env,
    );

    const sameRepoHead = await route.handle(
      mkReq(`/v2/tenant-a/cache/blobs/sha256:${digest}`, "HEAD"), env,
    );
    expect(sameRepoHead.status).toBe(200);

    const crossRepoHead = await route.handle(
      mkReq(`/v2/tenant-b/cache/blobs/sha256:${digest}`, "HEAD"), env,
    );
    expect(crossRepoHead.status).toBe(404);
  });

  it("a read of another repository's content is answered as a read of what no repository holds, however it is asked for", async () => {
    const absent = "0".repeat(64);
    const pushed = [
      ["blobs", { kind: "blob" }, "asked-for-every-way"],
      ["manifests", { kind: "manifest", mediaType: "application/vnd.oci.image.index.v1+json" }, '{"schemaVersion":2,"manifests":[]}'],
    ] as const;
    const trust = trustStoreStub(env);
    for (const [collection, held, content] of pushed) {
      const digest = await blobStoreStub(env).put(new TextEncoder().encode(content));
      await trust.recordRegistryMembership("tenant-a/cache", digest, held, 1_000);
      const read = (repo: string, name: string, method: "GET" | "HEAD", headers: Record<string, string>) =>
        route.handle(mkReq(`/v2/${repo}/${collection}/sha256:${name}`, method, { headers }), env);

      for (const method of ["GET", "HEAD"] as const) {
        // No condition, the content's own tag, and any tag at all; then a
        // range of a blob's bytes, and one it has none of.
        const ranged = collection === "blobs" && method === "GET";
        for (const [headers, status] of [
          [() => ({}), 200],
          [(name: string) => ({ "if-none-match": `"sha256:${name}"` }), 304],
          [() => ({ "if-none-match": "*" }), 304],
          [() => ({ range: "bytes=0-3" }), ranged ? 206 : 200],
          [() => ({ range: "bytes=99-" }), ranged ? 416 : 200],
        ] as const satisfies readonly (readonly [(name: string) => Record<string, string>, number])[]) {
          const own = await read("tenant-a/cache", digest, method, headers(digest));
          expect(own.status).toBe(status);

          const others = await read("tenant-b/cache", digest, method, headers(digest));
          const nobodys = await read("tenant-b/cache", absent, method, headers(absent));
          expect(others.status).toBe(404);
          expect(others.status).toBe(nobodys.status);
          expect([...others.headers]).toEqual([...nobodys.headers]);
          expect((await others.text()).replace(digest, () => absent)).toBe(await nobodys.text());
        }
      }
    }
  });

  it("manifest pushed by digest under repo A is NOT readable from repo B", async () => {
    const manifestBody = new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        layers: [],
      }),
    );
    const digest = await sha256Hex(manifestBody);

    const push = await route.handle(
      mkReq(`/v2/tenant-a/cache/manifests/sha256:${digest}`, "PUT", {
        body: manifestBody,
        headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
      }),
      env,
    );
    expect(push.status).toBe(201);

    const sameRepoPull = await route.handle(
      mkReq(`/v2/tenant-a/cache/manifests/sha256:${digest}`, "GET"), env,
    );
    expect(sameRepoPull.status).toBe(200);

    const crossRepoPull = await route.handle(
      mkReq(`/v2/tenant-b/cache/manifests/sha256:${digest}`, "GET"), env,
    );
    expect(crossRepoPull.status).toBe(404);
    const body = await crossRepoPull.json() as { errors: { code: string }[] };
    expect(body.errors[0].code).toBe("MANIFEST_UNKNOWN");
  });

  // A push that names a content asks whether its repository holds it, and that
  // is all it asks (ADR-0029, amended 2026-12-25).
  it("a manifest that names another repository's content is refused as one that names what no repository holds", async () => {
    const absent = "0".repeat(64);
    const trust = trustStoreStub(env);
    const IMAGE = "application/vnd.oci.image.manifest.v1+json";
    const INDEX = "application/vnd.oci.image.index.v1+json";
    for (const [type, field, held] of [
      [IMAGE, "layers", { kind: "blob" }],
      [INDEX, "manifests", { kind: "manifest", mediaType: IMAGE }],
    ] as const) {
      const digest = await blobStoreStub(env).put(new TextEncoder().encode(`{"held as":"${held.kind}"}`));
      await trust.recordRegistryMembership("tenant-a/cache", digest, held, 1_000);
      const naming = (repo: string, name: string) => route.handle(
        mkReq(`/v2/${repo}/manifests/v1`, "PUT", {
          headers: { "content-type": type },
          body: new TextEncoder().encode(JSON.stringify({ [field]: [{ digest: `sha256:${name}` }] })),
        }),
        env,
      );

      expect((await naming("tenant-a/cache", digest)).status).toBe(201);
      const others = await naming("tenant-b/cache", digest);
      const nobodys = await naming("tenant-b/cache", absent);
      expect(others.status).toBe(400);
      expect(others.status).toBe(nobodys.status);
      expect([...others.headers]).toEqual([...nobodys.headers]);
      expect((await others.text()).replaceAll(digest, () => absent)).toBe(await nobodys.text());
    }
  });

  it("a manifest the registry takes gives its repository none of the contents it mentions", async () => {
    const payload = new TextEncoder().encode("mentioned, not pushed");
    const digest = `sha256:${await sha256Hex(payload)}`;
    await trustStoreStub(env).recordRegistryMembership(
      "tenant-a/cache", await blobStoreStub(env).put(payload), { kind: "blob" }, 1_000,
    );
    const IMAGE = "application/vnd.oci.image.manifest.v1+json";
    for (const [type, manifest] of [
      ["application/json", { config: { digest }, layers: [{ digest }] }],
      [IMAGE, { layers: [{ digest, urls: ["https://mirror.example/layer"] }] }],
      [IMAGE, { subject: { digest } }],
    ] as const) {
      const push = await route.handle(
        mkReq("/v2/tenant-b/cache/manifests/v1", "PUT", {
          headers: { "content-type": type }, body: new TextEncoder().encode(JSON.stringify(manifest)),
        }),
        env,
      );
      expect(push.status).toBe(201);
      const pull = await route.handle(mkReq(`/v2/tenant-b/cache/blobs/${digest}`, "GET"), env);
      expect(pull.status).toBe(404);
    }
  });

  it("blob pushed to a sub-path repo (tenant-a/cache/sub) is not visible at parent (tenant-a)", async () => {
    // Multi-segment repo names are independent — tenant-a/cache/sub
    // is NOT the same scope as tenant-a/cache. OCI naming conventions
    // allow forward-slash hierarchy but each name is its own membership
    // key. (This prevents a sneaky "parent path" probe.)
    const payload = new TextEncoder().encode("sub-path-bytes");
    const digest  = await sha256Hex(payload);

    await route.handle(
      mkReq(`/v2/tenant-a/cache/sub/blobs/uploads/?digest=sha256:${digest}`, "POST", { body: payload }),
      env,
    );

    const subRepoPull = await route.handle(
      mkReq(`/v2/tenant-a/cache/sub/blobs/sha256:${digest}`, "GET"), env,
    );
    expect(subRepoPull.status).toBe(200);

    const parentRepoPull = await route.handle(
      mkReq(`/v2/tenant-a/cache/blobs/sha256:${digest}`, "GET"), env,
    );
    expect(parentRepoPull.status).toBe(404);
  });

  it("two tenants pushing the same bytes get independent memberships (no cross-leak via dedup)", async () => {
    // Content-addressed dedup at the BlobStore layer is preserved
    // (same bytes → one stored blob), but membership is per-repo, so
    // each tenant sees their push as their own and cannot read the
    // other's even though the bytes are byte-equal.
    const payload = new TextEncoder().encode("shared-bytes-different-tenants");
    const digest  = await sha256Hex(payload);

    // Tenant A pushes.
    const pushA = await route.handle(
      mkReq(`/v2/tenant-a/cache/blobs/uploads/?digest=sha256:${digest}`, "POST", { body: payload }),
      env,
    );
    expect(pushA.status).toBe(201);

    // Tenant B pushes the SAME bytes.
    const pushB = await route.handle(
      mkReq(`/v2/tenant-b/cache/blobs/uploads/?digest=sha256:${digest}`, "POST", { body: payload }),
      env,
    );
    expect(pushB.status).toBe(201);

    // Both can pull — each has their own membership row.
    const pullA = await route.handle(
      mkReq(`/v2/tenant-a/cache/blobs/sha256:${digest}`, "GET"), env,
    );
    expect(pullA.status).toBe(200);

    const pullB = await route.handle(
      mkReq(`/v2/tenant-b/cache/blobs/sha256:${digest}`, "GET"), env,
    );
    expect(pullB.status).toBe(200);

    // A third tenant who DIDN'T push cannot read either.
    const pullC = await route.handle(
      mkReq(`/v2/tenant-c/cache/blobs/sha256:${digest}`, "GET"), env,
    );
    expect(pullC.status).toBe(404);
  });
});
