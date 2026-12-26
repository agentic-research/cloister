/// <reference types="@cloudflare/vitest-pool-workers/types" />
// Phase 1 OCI registry tests (cloister-cabd57). Covers the /v2/ pull
// path: handshake, catalog, tags/list, manifest + blob pull (both tag
// and digest reference shapes; by GET, by HEAD, and by a client that holds
// the content already), and the OCI-spec error envelope. The headline
// assertion is the byte-equality round-trip between BlobStore.put and a
// registry pull — that's what `docker pull` will see when it asks the
// cluster for an image.

import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { OciRegistryRoute } from "../../src/routes/oci-registry.ts";
import { blobStoreStub } from "../../src/blob-store.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import type { HeldAs } from "../../src/storage/registry-membership.ts";
import { asDigest } from "../../src/storage/types.ts";
import { BLOB_PART_SIZE } from "../../src/storage/workerd.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import { randomBytes } from "../helpers/random-bytes.ts";
import { GOLDEN_GATEWAY } from "../helpers/signed-request.ts";
import { watchedStores } from "../helpers/watched-stores.ts";

// ── Helpers ──────────────────────────────────────────────────────────────
//
// ADR-0029 (cloister-7c0a0b): the OCI pull route consults the TrustStore's
// membership index. Tests that pre-populate BlobStore directly (bypassing
// the push route) MUST also write membership (`recordRegistryMembership`),
// otherwise the pull-gate returns 404.

function makeReq(path: string, method: "GET" | "HEAD" = "GET", headers: Record<string, string> = {}): Request {
  return new Request(`http://x${path}`, { method, headers });
}

// Reset registry_tags between tests so case ordering doesn't matter.
beforeEach(async () => {
  const trust = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(trust, async (_, state) => {
    state.storage.sql.exec("DELETE FROM registry_tags");
  });
});

// ── match() ──────────────────────────────────────────────────────────────

describe("OciRegistryRoute.match", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("matches GET /v2/", () => {
    expect(route.match(makeReq("/v2/"))).toBe(true);
  });

  it("matches GET /v2 (no trailing slash; older docker compat)", () => {
    expect(route.match(makeReq("/v2"))).toBe(true);
  });

  it("matches GET /v2/_catalog", () => {
    expect(route.match(makeReq("/v2/_catalog"))).toBe(true);
  });

  it("matches GET /v2/<name>/tags/list (single-segment name)", () => {
    expect(route.match(makeReq("/v2/notme/tags/list"))).toBe(true);
  });

  it("matches GET /v2/<name>/tags/list (multi-segment name)", () => {
    expect(route.match(makeReq("/v2/cloister/router/tags/list"))).toBe(true);
  });

  it("matches GET /v2/<name>/manifests/<reference> (tag)", () => {
    expect(route.match(makeReq("/v2/notme/manifests/0.1.0"))).toBe(true);
  });

  it("matches GET /v2/<name>/manifests/<reference> (digest)", () => {
    expect(route.match(makeReq("/v2/notme/manifests/sha256:" + "a".repeat(64)))).toBe(true);
  });

  it("matches GET /v2/<name>/blobs/<digest>", () => {
    expect(route.match(makeReq("/v2/notme/blobs/sha256:" + "a".repeat(64)))).toBe(true);
  });

  it("matches HEAD verbs for manifests + blobs", () => {
    expect(route.match(makeReq("/v2/notme/blobs/sha256:" + "a".repeat(64), "HEAD"))).toBe(true);
    expect(route.match(makeReq("/v2/notme/manifests/0.1.0", "HEAD"))).toBe(true);
  });

  it("rejects POST / PUT / PATCH / DELETE — Phase 1 read-only", () => {
    for (const m of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const r = new Request("http://x/v2/notme/blobs/sha256:" + "a".repeat(64), { method: m });
      expect(route.match(r)).toBe(false);
    }
  });

  it("does not match unrelated paths", () => {
    expect(route.match(makeReq("/health"))).toBe(false);
    expect(route.match(makeReq("/mcp"))).toBe(false);
    expect(route.match(makeReq("/interlace/peers/sha256:abc"))).toBe(false);
    expect(route.match(makeReq("/v3/foo"))).toBe(false);
  });
});

// ── /v2/ handshake ───────────────────────────────────────────────────────

describe("OciRegistryRoute — /v2/ handshake", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("returns 200 + empty object body for /v2/", async () => {
    const res = await route.handle(makeReq("/v2/"), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("{}");
  });

  it("includes the Docker-Distribution-API-Version header", async () => {
    const res = await route.handle(makeReq("/v2/"), env);
    expect(res.headers.get("Docker-Distribution-API-Version")).toBe("registry/2.0");
  });

  it("/v2 (no slash) responds identically — older docker compat", async () => {
    const res = await route.handle(makeReq("/v2"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Docker-Distribution-API-Version")).toBe("registry/2.0");
  });
});

// ── /v2/_catalog ─────────────────────────────────────────────────────────

describe("OciRegistryRoute — /v2/_catalog", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("returns empty repositories list when nothing imported", async () => {
    const res  = await route.handle(makeReq("/v2/_catalog"), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { repositories: string[] };
    expect(body.repositories).toEqual([]);
  });

  it("returns all repos with at least one tag, lex-ascending", async () => {
    const trust = trustStoreStub(env);
    const digest = "sha256:" + "a".repeat(64);
    await trust.upsertRegistryTag("notme",            "0.1.0",  digest, 1_000);
    await trust.upsertRegistryTag("cloister/router",  "latest", digest, 1_000);
    await trust.upsertRegistryTag("mache",            "0.2.3",  digest, 1_000);

    const res  = await route.handle(makeReq("/v2/_catalog"), env);
    const body = await res.json() as { repositories: string[] };
    expect(body.repositories).toEqual(["cloister/router", "mache", "notme"]);
  });
});

// ── /v2/<name>/tags/list ─────────────────────────────────────────────────

describe("OciRegistryRoute — tags/list", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("404 NAME_UNKNOWN for a repo with no imported tags", async () => {
    const res = await route.handle(makeReq("/v2/unknown/tags/list"), env);
    expect(res.status).toBe(404);
    const body = await res.json() as { errors: { code: string; message: string }[] };
    expect(body.errors[0]!.code).toBe("NAME_UNKNOWN");
  });

  it("lists tags lex-ascending for a known repo", async () => {
    const trust = trustStoreStub(env);
    const digest = "sha256:" + "b".repeat(64);
    await trust.upsertRegistryTag("notme", "0.1.0",  digest, 1_000);
    await trust.upsertRegistryTag("notme", "latest", digest, 1_000);
    await trust.upsertRegistryTag("notme", "0.2.0",  digest, 2_000);

    const res = await route.handle(makeReq("/v2/notme/tags/list"), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { name: string; tags: string[] };
    expect(body.name).toBe("notme");
    expect(body.tags).toEqual(["0.1.0", "0.2.0", "latest"]);
  });

  it("supports multi-segment repo names", async () => {
    const trust = trustStoreStub(env);
    const digest = "sha256:" + "c".repeat(64);
    await trust.upsertRegistryTag("cloister/router", "0.1.0", digest, 1_000);

    const res = await route.handle(makeReq("/v2/cloister/router/tags/list"), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { name: string; tags: string[] };
    expect(body.name).toBe("cloister/router");
    expect(body.tags).toEqual(["0.1.0"]);
  });

  it("400 NAME_INVALID on uppercase repo names (spec violation)", async () => {
    const res = await route.handle(makeReq("/v2/UPPERCASE/tags/list"), env);
    expect(res.status).toBe(400);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("NAME_INVALID");
  });
});

// ── Manifest pull ────────────────────────────────────────────────────────

describe("OciRegistryRoute — manifest pull", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("404 MANIFEST_UNKNOWN for an unknown tag", async () => {
    const res = await route.handle(makeReq("/v2/notme/manifests/0.1.0"), env);
    expect(res.status).toBe(404);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("MANIFEST_UNKNOWN");
  });

  it("returns manifest bytes byte-equal to BlobStore content (tag lookup)", async () => {
    const manifest = {
      schemaVersion: 2,
      mediaType:     "application/vnd.oci.image.manifest.v1+json",
      config:        { mediaType: "application/vnd.oci.image.config.v1+json",
                       digest: "sha256:" + "0".repeat(64), size: 0 },
      layers:        [],
    };
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));

    const blob   = blobStoreStub(env);
    const digest = await blob.put(manifestBytes);
    const trust  = trustStoreStub(env);
    await trust.upsertRegistryTag("notme", "0.1.0", "sha256:" + digest, 1_000);
    await trust.recordRegistryMembership("notme", digest, { kind: "manifest", mediaType: manifest.mediaType }, 1_000);

    const res = await route.handle(makeReq("/v2/notme/manifests/0.1.0"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/vnd.oci.image.manifest.v1+json",
    );
    expect(res.headers.get("docker-content-digest")).toBe("sha256:" + digest);
    expect(res.headers.get("etag")).toBe(`"sha256:${digest}"`);
    expect(res.headers.get("content-length")).toBe(String(manifestBytes.byteLength));

    const bodyBytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bodyBytes)).toEqual(Array.from(manifestBytes));
  });

  it("supports digest-direct manifest pull (bypasses tag index)", async () => {
    const mediaType = "application/vnd.oci.image.index.v1+json";
    const bytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 2, mediaType }));
    const blob   = blobStoreStub(env);
    const digest = await blob.put(bytes);
    const trust  = trustStoreStub(env);
    await trust.recordRegistryMembership("notme", digest, { kind: "manifest", mediaType }, 1_000);

    const res = await route.handle(
      makeReq(`/v2/notme/manifests/sha256:${digest}`),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(mediaType);
  });

  it("404 when a tag names a digest the repository did not record", async () => {
    const trust = trustStoreStub(env);
    await trust.upsertRegistryTag(
      "notme", "0.9.9",
      "sha256:" + "f".repeat(64),
      1_000,
    );
    const res = await route.handle(makeReq("/v2/notme/manifests/0.9.9"), env);
    expect(res.status).toBe(404);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("MANIFEST_UNKNOWN");
  });
});

// ── Blob pull ────────────────────────────────────────────────────────────

describe("OciRegistryRoute — blob pull", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("404 BLOB_UNKNOWN for an unknown digest (with spec error shape)", async () => {
    const res = await route.handle(
      makeReq("/v2/notme/blobs/sha256:" + "0".repeat(64)),
      env,
    );
    expect(res.status).toBe(404);
    const body = await res.json() as { errors: { code: string; message: string }[] };
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]!.code).toBe("BLOB_UNKNOWN");
    expect(typeof body.errors[0]!.message).toBe("string");
  });

  it("byte-equality across BlobStore.put -> /v2/.../blobs/{digest}", async () => {
    // High-bit values included so we know we're not silently UTF-8-mangling.
    const payload = new Uint8Array(1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

    const blob   = blobStoreStub(env);
    const digest = await blob.put(payload);
    const trust  = trustStoreStub(env);
    await trust.recordRegistryMembership("cloister", digest, { kind: "blob" }, 1_000);

    const res = await route.handle(
      makeReq(`/v2/cloister/blobs/sha256:${digest}`),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-length")).toBe(String(payload.byteLength));
    expect(res.headers.get("docker-content-digest")).toBe("sha256:" + digest);
    expect(res.headers.get("etag")).toBe(`"sha256:${digest}"`);

    const got = new Uint8Array(await res.arrayBuffer());
    expect(got.byteLength).toBe(payload.byteLength);
    for (let i = 0; i < payload.length; i++) {
      expect(got[i]).toBe(payload[i]);
    }
  });

  it("rejects non-sha256 digest prefixes (forward-compat: future algos return 404)", async () => {
    const res = await route.handle(
      makeReq("/v2/cloister/blobs/sha512:" + "a".repeat(128)),
      env,
    );
    expect(res.status).toBe(404);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("BLOB_UNKNOWN");
  });

  it("rejects malformed digest (non-hex bytes after sha256:)", async () => {
    const res = await route.handle(
      makeReq("/v2/cloister/blobs/sha256:NOT_HEX"),
      env,
    );
    expect(res.status).toBe(404);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("BLOB_UNKNOWN");
  });
});

// ── A read's answer, however it is asked for ─────────────────────────────

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const headersOf = (response: Response): Record<string, string> => Object.fromEntries(response.headers);

/** A content a repository holds, what it holds it as, and the media type a read of it names. */
interface Content {
  readonly held: HeldAs;
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}
const manifestOf = (mediaType: string, manifest: object = { schemaVersion: 2, mediaType }): Content =>
  ({ held: { kind: "manifest", mediaType }, bytes: utf8(JSON.stringify(manifest)), mediaType });
const blobOf = (bytes: Uint8Array): Content => ({ held: { kind: "blob" }, bytes, mediaType: "application/octet-stream" });

const IMAGE = manifestOf("application/vnd.oci.image.manifest.v1+json");
const INDEX = manifestOf("application/vnd.oci.image.index.v1+json");
const UNNAMED_INDEX = manifestOf(INDEX.mediaType, { schemaVersion: 2, manifests: [] });
const LAYER = blobOf(utf8("a layer"));

const CONTENTS: readonly (readonly [string, Content])[] = [
  ["an image manifest", IMAGE],
  ["an image index", INDEX],
  ["an image index that names no type itself", UNNAMED_INDEX],
  ["a blob", LAYER],
  ["an empty blob", blobOf(new Uint8Array(0))],
  ["a blob the store keeps in chunks", blobOf(new Uint8Array(2 * 1024 * 1024 + 5).fill(7))],
  ["a blob read in several parts", blobOf(randomBytes(BLOB_PART_SIZE + 5))],
];

describe("OciRegistryRoute — a read is answered the same however it is asked for", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
  const REPO = "reads/app";
  const VERSION = { "docker-distribution-api-version": "registry/2.0" };

  /** A content put in REPO as a push puts it: its digest, and each path that names it. */
  async function pushed({ held, bytes }: Content): Promise<{ digest: string; paths: string[] }> {
    const { kind } = held;
    const digest = await blobStoreStub(env).put(bytes);
    const trust  = trustStoreStub(env);
    await trust.recordRegistryMembership(REPO, digest, held, 1_000);
    const byDigest = `/v2/${REPO}/${kind}s/sha256:${digest}`;
    if (kind === "blob") return { digest, paths: [byDigest] };
    await trust.upsertRegistryTag(REPO, "latest", `sha256:${digest}`, 1_000);
    return { digest, paths: [byDigest, `/v2/${REPO}/manifests/latest`] };
  }

  /** A manifest `pushed` puts, as a registry from before it kept what one was pushed as: its row holds no type. */
  async function pushedBefore(bytes: Uint8Array): Promise<{ digest: string; paths: string[] }> {
    const at = await pushed({ held: { kind: "manifest", mediaType: "application/json" }, bytes, mediaType: "" });
    await runInDurableObject(trustStoreStub(env), (_, state) => {
      state.storage.sql.exec("UPDATE registry_blob_membership SET media_type = NULL WHERE digest = ?", at.digest);
    });
    return at;
  }

  it.each(CONTENTS)("a HEAD of %s is its GET's answer without the bytes", async (_what, content) => {
    const { digest, paths } = await pushed(content);
    for (const path of paths) {
      const get = await route.handle(makeReq(path), env);
      expect(get.status, path).toBe(200);
      expect(headersOf(get), path).toEqual({
        ...VERSION,
        "content-length":        String(content.bytes.byteLength),
        "content-type":          content.mediaType,
        "docker-content-digest": `sha256:${digest}`,
        etag:                    `"sha256:${digest}"`,
        ...(content.held.kind === "blob" ? { "accept-ranges": "bytes" } : {}),
      });
      expect(await digestBytes(new Uint8Array(await get.arrayBuffer())), path).toBe(digest);

      const head = await route.handle(makeReq(path, "HEAD"), env);
      expect(head.status, path).toBe(200);
      expect(head.body, path).toBeNull();
      expect(headersOf(head), path).toEqual(headersOf(get));
    }
  });

  it.each(CONTENTS)("a client that holds %s is told so, and sent its type alone", async (_what, content) => {
    const { digest, paths } = await pushed(content);
    const etag = `"sha256:${digest}"`;
    for (const path of paths) {
      for (const method of ["GET", "HEAD"] as const) {
        const answer = await route.handle(makeReq(path, method, { "if-none-match": etag }), env);
        expect(answer.status, `${method} ${path}`).toBe(304);
        expect(answer.body, `${method} ${path}`).toBeNull();
        expect(headersOf(answer), `${method} ${path}`).toEqual({ ...VERSION, "content-type": content.mediaType, etag });
      }
    }
  });

  it("a tag that moved is sent whole to a client that holds what it named before", async () => {
    const before = await pushed(IMAGE);
    await pushed(INDEX);
    const answer = await route.handle(
      makeReq(`/v2/${REPO}/manifests/latest`, "GET", { "if-none-match": `"sha256:${before.digest}"` }), env,
    );
    expect(answer.status).toBe(200);
    expect(new Uint8Array(await answer.arrayBuffer())).toEqual(INDEX.bytes);
  });

  it("a content the repository recorded and the store does not hold is unknown, by the name it was asked for", async () => {
    const digest = asDigest("e".repeat(64));
    const conditions: readonly Record<string, string>[] = [{}, { "if-none-match": `"sha256:${digest}"` }];
    const trust = trustStoreStub(env);
    await trust.recordRegistryMembership(REPO, digest, IMAGE.held, 1_000);
    await trust.recordRegistryMembership(REPO, digest, LAYER.held, 1_000);
    await trust.upsertRegistryTag(REPO, "gone", `sha256:${digest}`, 1_000);
    for (const [kind, reference, code] of [
      ["manifest", `sha256:${digest}`, "MANIFEST_UNKNOWN"],
      ["manifest", "gone", "MANIFEST_UNKNOWN"],
      ["blob", `sha256:${digest}`, "BLOB_UNKNOWN"],
    ] as const) {
      for (const method of ["GET", "HEAD"] as const) {
        for (const condition of conditions) {
          const answer = await route.handle(makeReq(`/v2/${REPO}/${kind}s/${reference}`, method, condition), env);
          expect(answer.status).toBe(404);
          expect(await answer.json()).toEqual({ errors: [{ code, message: `${kind} unknown: ${reference}` }] });
        }
      }
    }
  });

  /** The stores a read reaches: by GET, by HEAD, and by GET from a client that holds the content. */
  async function reached({ digest, paths: [path] }: { digest: string; paths: string[] }): Promise<string[][]> {
    const asked = [["GET", {}], ["HEAD", {}], ["GET", { "if-none-match": `"sha256:${digest}"` }]] as const;
    return Promise.all(asked.map(async ([method, headers]) => {
      const { callEnv, calls } = watchedStores(env);
      await route.handle(makeReq(path, method, headers), callEnv);
      return calls;
    }));
  }

  it.each(CONTENTS)("the bytes of %s are read only to be sent", async (_what, content) => {
    expect(await reached(await pushed(content))).toEqual([
      ["TRUST_STORE.getRegistryMembership", "BLOB_STORE.read"],
      ["TRUST_STORE.getRegistryMembership", "BLOB_STORE.size"],
      ["TRUST_STORE.getRegistryMembership", "BLOB_STORE.size"],
    ]);
  });

  it.each([
    ["the JSON media type it names itself", INDEX.bytes, INDEX.mediaType],
    ["an image manifest, when it names no type", UNNAMED_INDEX.bytes, IMAGE.mediaType],
    ["an image manifest, when it is no JSON", utf8("not-json-bytes"), IMAGE.mediaType],
  ] as const)("a manifest recorded before its type was kept is read, and served as %s", async (_what, bytes, mediaType) => {
    const at = await pushedBefore(bytes);
    for (const path of at.paths) {
      const get = await route.handle(makeReq(path), env);
      expect(headersOf(get), path).toMatchObject({ "content-type": mediaType, "content-length": String(bytes.byteLength) });
      expect(new Uint8Array(await get.arrayBuffer()), path).toEqual(bytes);
      const head = await route.handle(makeReq(path, "HEAD"), env);
      expect([head.status, head.body, headersOf(head)], path).toEqual([200, null, headersOf(get)]);
    }
    const read = ["TRUST_STORE.getRegistryMembership", "BLOB_STORE.get"];
    expect(await reached(at)).toEqual([read, read, read]);
  });
});

// ── Part of a blob ───────────────────────────────────────────────────────

// A GET of a blob that asks for a range of its bytes (ADR-0029, amended
// 2026-12-26; RFC 9110 §14, §15.3.7, §15.5.17). How a range is read is held
// by test/wire/byte-range.test.ts.
describe("OciRegistryRoute — a blob is read in part", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
  const REPO = "ranges/app";
  const CHUNK = 1024 * 1024;

  /** A blob put in REPO as a push puts it, and a GET, or another read, of it. */
  async function held(bytes: Uint8Array) {
    const digest = await blobStoreStub(env).put(bytes);
    await trustStoreStub(env).recordRegistryMembership(REPO, digest, { kind: "blob" }, 1_000);
    const etag = `"sha256:${digest}"`;
    return {
      etag,
      /** What every answer that sends of the blob says of it, `sent` bytes of it sent. */
      says: (sent: number) => ({
        "docker-distribution-api-version": "registry/2.0",
        "accept-ranges":                   "bytes",
        "content-type":                    "application/octet-stream",
        "content-length":                  String(sent),
        "docker-content-digest":           `sha256:${digest}`,
        etag,
      }),
      read: (headers: Record<string, string>, method: "GET" | "HEAD" = "GET", at = env) =>
        route.handle(makeReq(`/v2/${REPO}/blobs/sha256:${digest}`, method, headers), at),
    };
  }

  const LARGE = 2 * BLOB_PART_SIZE + CHUNK + 7;
  it.each([
    ["a blob in a single row", 9, [["0-0", 0, 1], ["3-6", 3, 7], ["8-8", 8, 9], ["0-8", 0, 9], ["4-", 4, 9], ["-2", 7, 9], ["5-99", 5, 9]]],
    ["a blob read in several parts", LARGE, [
      ["0-0", 0, 1],
      [`${CHUNK - 1}-${CHUNK}`, CHUNK - 1, CHUNK + 1],
      [`${CHUNK}-${2 * CHUNK - 1}`, CHUNK, 2 * CHUNK],
      [`5-${BLOB_PART_SIZE + 4}`, 5, BLOB_PART_SIZE + 5],
      [`${CHUNK + 5}-`, CHUNK + 5, LARGE],
      [`-${BLOB_PART_SIZE + 1}`, LARGE - BLOB_PART_SIZE - 1, LARGE],
      ["0-", 0, LARGE],
    ]],
  ] as const)("a GET of %s is answered with the range it asks for, and no other bytes", async (_what, size, ranges) => {
    const bytes = randomBytes(size);
    const { read, says } = await held(bytes);
    for (const [range, from, to] of ranges) {
      const { callEnv, calls } = watchedStores(env);
      const answer = await read({ range: `bytes=${range}` }, "GET", callEnv);
      expect([answer.status, headersOf(answer)], range)
        .toEqual([206, { ...says(to - from), "content-range": `bytes ${from}-${to - 1}/${size}` }]);
      expect(await digestBytes(new Uint8Array(await answer.arrayBuffer())), range).toBe(await digestBytes(bytes.slice(from, to)));
      expect(calls.slice(0, 3), range).toEqual(["TRUST_STORE.getRegistryMembership", "BLOB_STORE.size", "BLOB_STORE.read"]);
    }
  });

  it("a client whose read of a blob was cut short gets the rest, of that blob and no other", async () => {
    const bytes = randomBytes(BLOB_PART_SIZE + 5);
    const { read, etag } = await held(bytes);
    const rest = { range: `bytes=${CHUNK + 3}-` };
    for (const [condition, status, from] of [
      [{}, 206, CHUNK + 3],
      [{ "if-range": etag }, 206, CHUNK + 3],
      // What it holds is of another content, so the rest of this one is no use to it.
      [{ "if-range": `"sha256:${"0".repeat(64)}"` }, 200, 0],
    ] as const) {
      const answer = await read({ ...rest, ...condition });
      expect(answer.status).toBe(status);
      expect(await digestBytes(new Uint8Array(await answer.arrayBuffer()))).toBe(await digestBytes(bytes.slice(from)));
    }
  });

  it.each(["bytes=9-", "bytes=9-12", "bytes=-0", "bytes=5-4", "bytes=x"])(
    "%s of nine bytes is refused, and told how many there are, with none of them read",
    async (range) => {
      const { read } = await held(utf8("nine byte"));
      const { callEnv, calls } = watchedStores(env);
      const answer = await read({ range }, "GET", callEnv);
      expect([answer.status, headersOf(answer), await answer.json()]).toEqual([
        416,
        {
          "docker-distribution-api-version": "registry/2.0",
          "content-type":                    "application/json; charset=utf-8",
          "content-range":                   "bytes */9",
        },
        { errors: [{ code: "UNSUPPORTED", message: "the range holds no bytes of a blob of 9" }] },
      ]);
      expect(calls).toEqual(["TRUST_STORE.getRegistryMembership", "BLOB_STORE.size"]);
    },
  );

  it.each([
    ["a HEAD", "HEAD", { range: "bytes=0-3" }, 200],
    ["a HEAD of bytes it does not have", "HEAD", { range: "bytes=99-" }, 200],
    ["several ranges", "GET", { range: "bytes=0-1,4-5" }, 200],
    ["another unit", "GET", { range: "pages=0-1" }, 200],
  ] as const)("%s is answered as a read that asks for no range", async (_what, method, headers, status) => {
    const { read } = await held(utf8("nine byte"));
    const [answer, plain] = [await read(headers, method), await read({}, method)];
    expect([answer.status, headersOf(answer), await answer.text()]).toEqual([status, headersOf(plain), await plain.text()]);
  });

  it("a client that holds the blob is told so, whatever range it asks for", async () => {
    const { read, etag } = await held(utf8("nine byte"));
    const plain = await read({ "if-none-match": etag });
    expect(plain.status).toBe(304);
    for (const range of ["bytes=0-3", "bytes=99-"]) {
      const answer = await read({ "if-none-match": etag, range });
      expect([answer.status, answer.body, headersOf(answer)], range).toEqual([304, null, headersOf(plain)]);
    }
  });

  it("an empty blob is sent whole, since it has no part to send", async () => {
    const { read, says } = await held(new Uint8Array(0));
    const answer = await read({ range: "bytes=0-" });
    expect([answer.status, headersOf(answer), await answer.text()]).toEqual([200, says(0), ""]);
  });

  it("a manifest is sent whole, whatever range is asked for", async () => {
    const digest = await blobStoreStub(env).put(IMAGE.bytes);
    await trustStoreStub(env).recordRegistryMembership(REPO, digest, IMAGE.held, 1_000);
    const answer = await route.handle(makeReq(`/v2/${REPO}/manifests/sha256:${digest}`, "GET", { range: "bytes=0-3" }), env);
    expect([answer.status, answer.headers.get("accept-ranges"), answer.headers.get("content-range")]).toEqual([200, null, null]);
    expect(new Uint8Array(await answer.arrayBuffer())).toEqual(IMAGE.bytes);
  });

  it("a blob the repository recorded and the store does not hold is unknown, whatever range is asked for", async () => {
    const digest = asDigest("d".repeat(64));
    await trustStoreStub(env).recordRegistryMembership(REPO, digest, { kind: "blob" }, 1_000);
    const answer = await route.handle(makeReq(`/v2/${REPO}/blobs/sha256:${digest}`, "GET", { range: "bytes=0-3" }), env);
    expect([answer.status, await answer.json()])
      .toEqual([404, { errors: [{ code: "BLOB_UNKNOWN", message: `blob unknown: sha256:${digest}` }] }]);
  });
});

// ── Spec-shape error envelope ────────────────────────────────────────────

describe("OciRegistryRoute — OCI-spec error envelope shape", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("error body is {errors:[{code,message}]}", async () => {
    const res = await route.handle(
      makeReq("/v2/x/blobs/sha256:" + "0".repeat(64)),
      env,
    );
    const body = await res.json() as unknown;
    expect(typeof body).toBe("object");
    const shape = body as { errors?: unknown };
    expect(Array.isArray(shape.errors)).toBe(true);
    const errs = shape.errors as { code?: unknown; message?: unknown }[];
    expect(errs.length).toBeGreaterThan(0);
    expect(typeof errs[0]!.code).toBe("string");
    expect(typeof errs[0]!.message).toBe("string");
  });

  it("every error response carries the Docker-Distribution-API-Version header", async () => {
    const res = await route.handle(
      makeReq("/v2/x/blobs/sha256:" + "0".repeat(64)),
      env,
    );
    expect(res.headers.get("Docker-Distribution-API-Version")).toBe("registry/2.0");
  });
});
