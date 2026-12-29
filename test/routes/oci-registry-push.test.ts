/// <reference types="@cloudflare/vitest-pool-workers/types" />
// Phase 2 OCI registry tests (cloister-3a3b0d). Covers the /v2/ PUSH
// path: blob uploads (monolithic + chunked), manifest PUT + tag update,
// digest verification, and the auth gate. The pull-side coverage in
// `oci-registry.test.ts` remains unchanged — these tests deliberately
// exercise round-trip flows that mix push and pull.

import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  MAX_MANIFEST_BYTES,
  MAX_UNKNOWN_NAMED,
  NAMED_PER_CALL,
  OciRegistryRoute,
} from "../../src/routes/oci-registry.ts";
import { claimAnswers, FIXED_MOUNTS, OCI_PUSH_CLAIMS } from "../../src/manifest/route-claims.ts";
import { _resetCache } from "../../src/storage/ca-bundle-cache.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import { recordMembership } from "../../src/storage/registry-membership.ts";
import { type Digest } from "../../src/storage/types.ts";
import { BLOB_PART_SIZE } from "../../src/storage/workerd.ts";
import type { Env } from "../../src/types.ts";
import { blobStoreStub } from "../../src/blob-store.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import { signLease, type EphemeralIdentity } from "../../src/harness-shim/lease-signer.ts";
import {
  CERT_ADMIN_B64,
  EPHEMERAL_PRIV_SEED_B64,
  EPHEMERAL_PUBKEY_B64,
  MASTER_PUBKEY_B64_STD,
} from "../wire/fixtures/cert-chain.ts";
import { INTERLACE_RECEIPT_HEADER, sha256 } from "../../src/wire/receipts.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";
import { testAuthority, windowAt } from "../helpers/lease-cert.ts";
import { randomBytes } from "../helpers/random-bytes.ts";
import { receiptKey, servedReceiptKey, verifiedReceipt, type ReceiptKey } from "../helpers/receipt-key.ts";
import { claimedPath } from "../helpers/route-claims.ts";
import { watchedStores } from "../helpers/watched-stores.ts";
import { wholeAnswer } from "../helpers/whole-answer.ts";

// ── Helpers ──────────────────────────────────────────────────────────────

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function mkReq(
  path: string,
  method: "POST" | "PUT" | "PATCH" | "GET" | "HEAD" | "DELETE",
  init: RequestInit = {},
): Request {
  return new Request(`http://x${path}`, { method, ...init });
}

/** The headers a client pushes an image manifest with, and an image index. */
const AS_IMAGE = { "content-type": "application/vnd.oci.image.manifest.v1+json" };
const AS_INDEX = { "content-type": "application/vnd.oci.image.index.v1+json" };

// Each test resets the registry table so case ordering doesn't matter.
beforeEach(async () => {
  const trust = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(trust, async (_, state) => {
    state.storage.sql.exec("DELETE FROM registry_tags");
  });
});

// ── match() — push verbs ─────────────────────────────────────────────────

describe("OciRegistryRoute.match — push verbs", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("matches POST /v2/<name>/blobs/uploads/", () => {
    expect(route.match(mkReq("/v2/notme/blobs/uploads/", "POST"))).toBe(true);
  });

  it("matches PATCH /v2/<name>/blobs/uploads/<uuid>", () => {
    expect(route.match(mkReq("/v2/notme/blobs/uploads/abc-123", "PATCH"))).toBe(true);
  });

  it("matches PUT /v2/<name>/blobs/uploads/<uuid>", () => {
    expect(route.match(mkReq("/v2/notme/blobs/uploads/abc-123", "PUT"))).toBe(true);
  });

  it("matches PUT /v2/<name>/manifests/<reference>", () => {
    expect(route.match(mkReq("/v2/notme/manifests/0.1.0", "PUT"))).toBe(true);
  });

  it("matches push on multi-segment repo names", () => {
    expect(route.match(mkReq("/v2/cloister/router/blobs/uploads/", "POST"))).toBe(true);
    expect(route.match(mkReq("/v2/cloister/router/manifests/latest", "PUT"))).toBe(true);
  });

  it("does NOT match POST on non-upload paths", () => {
    expect(route.match(mkReq("/v2/notme/blobs/sha256:" + "a".repeat(64), "POST"))).toBe(false);
    expect(route.match(mkReq("/v2/notme/manifests/latest", "POST"))).toBe(false);
  });

  it("matches GET, HEAD and DELETE of an upload", () => {
    for (const method of ["GET", "HEAD", "DELETE"] as const) {
      expect(route.match(mkReq("/v2/notme/blobs/uploads/abc-123", method)), method).toBe(true);
    }
  });

  it("does NOT match DELETE of what a repository holds", () => {
    expect(route.match(mkReq("/v2/notme/blobs/sha256:" + "a".repeat(64), "DELETE"))).toBe(false);
    expect(route.match(mkReq("/v2/notme/manifests/latest", "DELETE"))).toBe(false);
  });
});

// ── Monolithic blob upload ───────────────────────────────────────────────

describe("OciRegistryRoute — monolithic blob upload", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("POST .../uploads/?digest=... with body returns 201 + blob stored", async () => {
    const payload = new TextEncoder().encode("monolithic-payload-bytes");
    const digest  = await sha256Hex(payload);

    const res = await route.handle(
      mkReq(`/v2/notme/blobs/uploads/?digest=sha256:${digest}`, "POST", { body: payload }),
      env,
    );

    expect(res.status).toBe(201);
    expect(res.headers.get("location")).toBe(`/v2/notme/blobs/sha256:${digest}`);
    expect(res.headers.get("docker-content-digest")).toBe(`sha256:${digest}`);

    // Confirm blob is reachable via the BlobStore directly.
    const stored = await blobStoreStub(env).get(digest as Digest);
    expect(stored).not.toBeNull();
    expect(Array.from(stored!)).toEqual(Array.from(payload));

    // Pull-side round-trip: blob is now readable via the existing GET
    // handler.
    const pull = await route.handle(mkReq(`/v2/notme/blobs/sha256:${digest}`, "GET"), env);
    expect(pull.status).toBe(200);
    const pulledBytes = new Uint8Array(await pull.arrayBuffer());
    expect(Array.from(pulledBytes)).toEqual(Array.from(payload));
  });

  it("POST .../uploads/?digest=... with mismatched digest returns 400 DIGEST_INVALID", async () => {
    const payload = new TextEncoder().encode("real-bytes");
    const wrongDigest = "sha256:" + "0".repeat(64);

    const res = await route.handle(
      mkReq(`/v2/notme/blobs/uploads/?digest=${wrongDigest}`, "POST", { body: payload }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("DIGEST_INVALID");
  });

  it("POST .../uploads/?digest=<malformed> returns 400 DIGEST_INVALID", async () => {
    const res = await route.handle(
      mkReq("/v2/notme/blobs/uploads/?digest=sha256:NOT_HEX", "POST", { body: new Uint8Array([1, 2, 3]) }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("DIGEST_INVALID");
  });
});

// ── Chunked blob upload ──────────────────────────────────────────────────

describe("OciRegistryRoute — chunked blob upload", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("POST -> PATCH -> PUT round-trip stores the concatenated blob", async () => {
    // 1. POST to open the session.
    const begin = await route.handle(
      mkReq("/v2/notme/blobs/uploads/", "POST"),
      env,
    );
    expect(begin.status).toBe(202);
    const loc = begin.headers.get("location") ?? "";
    expect(loc).toMatch(/^\/v2\/notme\/blobs\/uploads\/[0-9a-f-]+$/);
    expect(begin.headers.get("docker-upload-uuid")).toBeTruthy();
    expect(begin.headers.get("range")).toBe("0-0");

    // 2. PATCH two chunks.
    const chunk1 = new TextEncoder().encode("chunk-one-bytes-");
    const patch1 = await route.handle(mkReq(loc, "PATCH", { body: chunk1 }), env);
    expect(patch1.status).toBe(202);
    expect(patch1.headers.get("range")).toBe(`0-${chunk1.byteLength - 1}`);

    const chunk2 = new TextEncoder().encode("chunk-two-bytes");
    const patch2 = await route.handle(mkReq(loc, "PATCH", { body: chunk2 }), env);
    expect(patch2.status).toBe(202);
    const total = chunk1.byteLength + chunk2.byteLength;
    expect(patch2.headers.get("range")).toBe(`0-${total - 1}`);

    // 3. PUT to finalize. Hash the concatenated bytes; client passes the
    //    digest as a query param.
    const full = new Uint8Array(total);
    full.set(chunk1, 0);
    full.set(chunk2, chunk1.byteLength);
    const digest = await sha256Hex(full);
    const finalize = await route.handle(
      mkReq(`${loc}?digest=sha256:${digest}`, "PUT"),
      env,
    );
    expect(finalize.status).toBe(201);
    expect(finalize.headers.get("docker-content-digest")).toBe(`sha256:${digest}`);
    expect(finalize.headers.get("location")).toBe(`/v2/notme/blobs/sha256:${digest}`);

    // 4. Verify via the GET pull path — byte-identical.
    const pull = await route.handle(mkReq(`/v2/notme/blobs/sha256:${digest}`, "GET"), env);
    const back = new Uint8Array(await pull.arrayBuffer());
    expect(Array.from(back)).toEqual(Array.from(full));
  });

  it("PUT finalize with mismatched digest returns 400 DIGEST_INVALID + envelope", async () => {
    const begin = await route.handle(mkReq("/v2/notme/blobs/uploads/", "POST"), env);
    const loc = begin.headers.get("location") ?? "";
    const body = new TextEncoder().encode("the-true-bytes");
    await route.handle(mkReq(loc, "PATCH", { body }), env);

    const wrongDigest = "sha256:" + "f".repeat(64);
    const fin = await route.handle(mkReq(`${loc}?digest=${wrongDigest}`, "PUT"), env);
    expect(fin.status).toBe(400);
    const envBody = await fin.json() as { errors: { code: string; message: string }[] };
    expect(envBody.errors).toHaveLength(1);
    expect(envBody.errors[0]!.code).toBe("DIGEST_INVALID");
    expect(envBody.errors[0]!.message).toContain("digest mismatch");
  });

  it("PUT finalize without ?digest= returns 400 DIGEST_INVALID", async () => {
    const begin = await route.handle(mkReq("/v2/notme/blobs/uploads/", "POST"), env);
    const loc = begin.headers.get("location") ?? "";
    await route.handle(mkReq(loc, "PATCH", { body: new TextEncoder().encode("x") }), env);

    const fin = await route.handle(mkReq(loc, "PUT"), env);
    expect(fin.status).toBe(400);
    const body = await fin.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("DIGEST_INVALID");
  });

  it("PATCH on unknown upload UUID returns 404 BLOB_UPLOAD_UNKNOWN", async () => {
    const res = await route.handle(
      mkReq("/v2/notme/blobs/uploads/does-not-exist-uuid", "PATCH", {
        body: new TextEncoder().encode("ignored"),
      }),
      env,
    );
    expect(res.status).toBe(404);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("BLOB_UPLOAD_UNKNOWN");
  });

  it("session is scoped to its repo (different repo on PUT -> 404)", async () => {
    const begin = await route.handle(mkReq("/v2/notme/blobs/uploads/", "POST"), env);
    const loc = begin.headers.get("location") ?? "";  // /v2/notme/blobs/uploads/<uuid>
    const uuid = loc.split("/").pop()!;

    // Try to finalize against a different repo path with the same uuid.
    const res = await route.handle(
      mkReq(`/v2/other-repo/blobs/uploads/${uuid}?digest=sha256:${"0".repeat(64)}`, "PUT"),
      env,
    );
    expect(res.status).toBe(404);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("BLOB_UPLOAD_UNKNOWN");

    // Nor is it asked after, or ended, through one.
    for (const method of ["GET", "DELETE"] as const) {
      expect((await route.handle(mkReq(`/v2/other-repo/blobs/uploads/${uuid}`, method), env)).status, method).toBe(404);
    }
    expect((await route.handle(mkReq(loc, "GET"), env)).status).toBe(204);
  });

  it("PUT may carry the final chunk (older docker push)", async () => {
    const begin = await route.handle(mkReq("/v2/notme/blobs/uploads/", "POST"), env);
    const loc = begin.headers.get("location") ?? "";

    const part1 = new TextEncoder().encode("first-half-");
    await route.handle(mkReq(loc, "PATCH", { body: part1 }), env);
    const part2 = new TextEncoder().encode("second-half");
    const full = new Uint8Array(part1.byteLength + part2.byteLength);
    full.set(part1, 0);
    full.set(part2, part1.byteLength);
    const digest = await sha256Hex(full);

    const fin = await route.handle(
      mkReq(`${loc}?digest=sha256:${digest}`, "PUT", { body: part2 }),
      env,
    );
    expect(fin.status).toBe(201);
    expect(fin.headers.get("docker-content-digest")).toBe(`sha256:${digest}`);

    const pull = await route.handle(mkReq(`/v2/notme/blobs/sha256:${digest}`, "GET"), env);
    const back = new Uint8Array(await pull.arrayBuffer());
    expect(Array.from(back)).toEqual(Array.from(full));
  });
});

// ── An upload, held in the store ─────────────────────────────────────────
//
// What has arrived of an upload is the store's (ADR-0003, amended
// 2026-12-25), and it crosses to the store in parts of what one call carries.
// So each request here is answered by a route of its own, as one that reaches
// another isolate is.

describe("OciRegistryRoute — an upload is held in the store", () => {
  type Method = Parameters<typeof mkReq>[1];
  const send = (path: string, method: Method, body?: Uint8Array, at: Env = env, range?: string) =>
    new OciRegistryRoute({ gateway: GOLDEN_GATEWAY }).handle(
      mkReq(path, method, { body: body ?? null, ...(range !== undefined && { headers: { "content-range": range } }) }), at);
  /** Opens an upload in `repo`: the path its requests go to. */
  const opened = async (repo: string) => (await send(`/v2/${repo}/blobs/uploads/`, "POST")).headers.get("location")!;
  /** How many uploads the store holds for `repo`. */
  const uploadsOf = (repo: string): Promise<number> =>
    runInDurableObject(blobStoreStub(env), (_, state) =>
      state.storage.sql.exec("SELECT id FROM store_uploads WHERE repo = ?", repo).toArray().length);
  const refusalOf = async (response: Response) => [response.status, await response.json()];

  afterEach(() => { vi.restoreAllMocks(); });

  // One call to the blob store carries at most 32 MiB (build-cache/v1's
  // clients send a blob whole, by the finalizing PUT).
  const LARGE = (33 << 20) + 7;
  it.each<[string, (repo: string, blob: Uint8Array, digest: string) => Promise<Response>]>([
    ["whole, by the POST that names it", (repo, blob, digest) =>
      send(`/v2/${repo}/blobs/uploads/?digest=${digest}`, "POST", blob)],
    ["whole, by the PUT that ends its upload", async (repo, blob, digest) =>
      send(`${await opened(repo)}?digest=${digest}`, "PUT", blob)],
    ["by two PATCHes, and the PUT that brings the rest", async (repo, blob, digest) => {
      const upload = await opened(repo);
      const ends = [(12 << 20) + 1, 21 << 20];
      for (const [i, end] of ends.entries()) {
        const patched = await send(upload, "PATCH", blob.slice(ends[i - 1] ?? 0, end));
        expect([patched.status, patched.headers.get("range")]).toEqual([202, `0-${end - 1}`]);
      }
      return send(`${upload}?digest=${digest}`, "PUT", blob.slice(ends[1]));
    }],
  ])("a blob larger than one call to its store carries is pushed %s, and pulled a part at a time", async (_how, push) => {
    const repo = `large/${crypto.randomUUID()}`;
    const blob = randomBytes(LARGE);
    const digest = `sha256:${await digestBytes(blob)}`;

    const pushed = await push(repo, blob, digest);
    expect([pushed.status, pushed.headers.get("docker-content-digest")]).toEqual([201, digest]);
    expect(await uploadsOf(repo)).toBe(0);

    const { callEnv, calls } = watchedStores(env);
    const pull = await send(`/v2/${repo}/blobs/${digest}`, "GET", undefined, callEnv);
    expect([pull.status, pull.headers.get("content-length")]).toEqual([200, String(LARGE)]);
    // One part is read to answer, and the next when the client has taken it.
    expect(calls).toEqual(["TRUST_STORE.getRegistryMembership", "BLOB_STORE.read"]);
    expect(`sha256:${await digestBytes(new Uint8Array(await pull.arrayBuffer()))}`).toBe(digest);
    expect(calls).toEqual(["TRUST_STORE.getRegistryMembership", ...Array(5).fill("BLOB_STORE.read")]);
  });

  it("a finalize refused for its digest leaves the upload as it was: the same body is sent again under the right one", async () => {
    const repo = `again/${crypto.randomUUID()}`;
    const [first, rest] = [randomBytes(100), randomBytes(50)];
    const upload = await opened(repo);
    await send(upload, "PATCH", first);
    const wrong = "f".repeat(64);
    expect(await refusalOf(await send(`${upload}?digest=sha256:${wrong}`, "PUT", rest))).toEqual([400, {
      errors: [{
        code:    "DIGEST_INVALID",
        message: `digest mismatch: client=sha256:${wrong} body matches neither sha256 nor blake3`,
      }],
    }]);

    const blob = new Uint8Array([...first, ...rest]);
    const digest = `sha256:${await digestBytes(blob)}`;
    expect((await send(`${upload}?digest=${digest}`, "PUT", rest)).status).toBe(201);
    const pull = await send(`/v2/${repo}/blobs/${digest}`, "GET");
    expect(new Uint8Array(await pull.arrayBuffer())).toEqual(blob);
    expect(await uploadsOf(repo)).toBe(0);
  });

  it("a push of a whole blob that is refused leaves no upload behind, since its client was told of none", async () => {
    const repo = `whole/${crypto.randomUUID()}`;
    for (const digest of [`sha256:${"f".repeat(64)}`, "sha256:short"]) {
      const refused = await send(`/v2/${repo}/blobs/uploads/?digest=${digest}`, "POST", randomBytes(9));
      expect(refused.status).toBe(400);
      expect(await uploadsOf(repo)).toBe(0);
    }
  });

  /** The gateway's env, whose blob store has `between` happen after the first part it is sent. */
  const interrupted = (between: () => Promise<void>): Env => {
    let parts = 0;
    const stub = blobStoreStub(env) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const get = () => new Proxy({}, {
      get: (_, method) => async (...args: unknown[]) => {
        const answer = await stub[String(method)]!(...args);
        if (method === "appendUpload" && ++parts === 1) await between();
        return answer;
      },
    });
    const store = { idFromName: (name: string) => env.BLOB_STORE.idFromName(name), get };
    return Object.assign({}, env, { BLOB_STORE: store }) as unknown as Env;
  };

  it("a request that begins while another is sending its parts takes the upload, and the other is refused", async () => {
    const repo = `two/${crypto.randomUUID()}`;
    const upload = await opened(repo);
    const second = randomBytes(9);
    const other: Response[] = [];
    const first = await send(upload, "PATCH", randomBytes(BLOB_PART_SIZE + 1),
      interrupted(async () => { other.push(await send(upload, "PATCH", second)); }));

    expect(other.map((response) => [response.status, response.headers.get("range")])).toEqual([[202, "0-8"]]);
    expect(await refusalOf(first)).toEqual([409, {
      errors: [{ code: "BLOB_UPLOAD_INVALID", message: `another request is writing upload ${upload.split("/").at(-1)}` }],
    }]);
    // The upload is the second request's bytes, whole.
    const digest = `sha256:${await digestBytes(second)}`;
    expect((await send(`${upload}?digest=${digest}`, "PUT")).status).toBe(201);
  });

  it("a chunk that says which bytes of its upload it is follows the ones before it, or is refused and told where the next one begins", async () => {
    const repo = `ranges/${crypto.randomUUID()}`;
    const blob = randomBytes(30);
    const digest = `sha256:${await digestBytes(blob)}`;
    const upload = await opened(repo);
    const uuid = upload.split("/").at(-1)!;
    /** The bytes of the blob from `first` up to `end`, sent as those of the upload. */
    const chunk = (first: number, end: number, method: Method = "PATCH", path = upload) =>
      send(path, method, blob.slice(first, end), env, `${first}-${end - 1}`);

    expect((await chunk(0, 10)).status).toBe(202);
    // Sent again, as a client does whose answer was lost; from inside what
    // has arrived; and ahead of its turn: a chunk, or the finalize that
    // brings the last one.
    for (const [first, end] of [[0, 10], [0, 30], [9, 20], [11, 20], [20, 30]] as const) {
      for (const [method, path] of [["PATCH", upload], ["PUT", `${upload}?digest=${digest}`]] as const) {
        expect(await wholeAnswer(await chunk(first, end, method, path)), `${method} ${first}-${end - 1}`).toEqual({
          status:  416,
          headers: {
            "content-type":                    "application/json; charset=utf-8",
            "docker-distribution-api-version": "registry/2.0",
            "docker-upload-uuid":              uuid,
            "location":                        upload,
            "range":                           "0-9",
          },
          content: JSON.stringify({ errors: [{
            code:    "BLOB_UPLOAD_INVALID",
            message: `upload ${uuid} holds 10 bytes, so what follows begins at 10, not ${first}`,
          }] }),
        });
      }
    }
    // None of them was taken, and the client goes on from where it was told.
    expect((await chunk(10, 20)).headers.get("range")).toBe("0-19");
    expect((await chunk(20, 30, "PUT", `${upload}?digest=${digest}`)).status).toBe(201);
    const pull = await send(`/v2/${repo}/blobs/${digest}`, "GET");
    expect(new Uint8Array(await pull.arrayBuffer())).toEqual(blob);
  });

  const NINE = randomBytes(9);
  it.each<[string, Uint8Array, number, string, string]>([
    ["0-7",           NINE,              400, "SIZE_INVALID", "Content-Range names bytes 0-7, and the body holds 9"],
    ["0-9",           NINE,              400, "SIZE_INVALID", "Content-Range names bytes 0-9, and the body holds 9"],
    ["8-0",           NINE,              400, "SIZE_INVALID", "Content-Range names bytes 8-0, and the body holds 9"],
    ["0-0",           new Uint8Array(0), 400, "SIZE_INVALID", "Content-Range names bytes 0-0, and the body holds 0"],
    ...["", "0", "0-", "-8", "+0-8", "0 - 8", "0-8/9", "bytes 0-8/9", "bytes=0-8", "0-8, 0-8"].map(
      (range): [string, Uint8Array, number, string, string] => [
        range, NINE, 416, "BLOB_UPLOAD_INVALID", "Content-Range is not <first>-<last>, the bytes of the upload the body is",
      ]),
  ])("a chunk whose Content-Range is \"%s\", which is not its body, is refused before the store is asked", async (range, body, status, code, message) => {
    const upload = await opened(`misread/${crypto.randomUUID()}`);
    const { callEnv, calls } = watchedStores(env);
    expect(await refusalOf(await send(upload, "PATCH", body, callEnv, range))).toEqual([status, { errors: [{ code, message }] }]);
    expect(calls).toEqual([]);
  });

  it.each(["GET", "HEAD"] as const)("a %s of an upload answers how much of it has arrived, with no content", async (method) => {
    const upload = await opened(`asked/${crypto.randomUUID()}`);
    const holding = (range: string) => ({
      status:  204,
      headers: {
        "docker-distribution-api-version": "registry/2.0",
        "docker-upload-uuid":              upload.split("/").at(-1),
        "location":                        upload,
        range,
      },
      content: "",
    });
    expect(await wholeAnswer(await send(upload, method))).toEqual(holding("0-0"));
    await send(upload, "PATCH", randomBytes(1000));
    expect(await wholeAnswer(await send(upload, method))).toEqual(holding("0-999"));
    // An answer is of what is there, so what it says is so again.
    expect(await wholeAnswer(await send(upload, method))).toEqual(holding("0-999"));
  });

  it("a DELETE ends an upload: what has arrived of it goes, and every request finds it unknown after", async () => {
    const repo = `ended/${crypto.randomUUID()}`;
    const [upload, other] = [await opened(repo), await opened(repo)];
    for (const each of [upload, other]) await send(each, "PATCH", randomBytes(10));
    /** How many chunks the store holds of an upload. */
    const chunksOf = (path: string) => runInDurableObject(blobStoreStub(env), (_, state) =>
      state.storage.sql.exec("SELECT seq FROM store_upload_chunks WHERE id = ?", path.split("/").at(-1)!).toArray().length);

    expect(await wholeAnswer(await send(upload, "DELETE"))).toEqual({
      status: 204, headers: { "docker-distribution-api-version": "registry/2.0" }, content: "",
    });

    expect([await uploadsOf(repo), await chunksOf(upload), await chunksOf(other)]).toEqual([1, 0, 1]);
    const unknown = [404, { errors: [{ code: "BLOB_UPLOAD_UNKNOWN", message: `upload not found: ${upload.split("/").at(-1)}` }] }];
    for (const [method, path] of [
      ["DELETE", upload], ["GET", upload], ["PATCH", upload], ["PUT", `${upload}?digest=sha256:${"0".repeat(64)}`],
    ] as const) {
      expect(await refusalOf(await send(path, method)), method).toEqual(unknown);
    }
    expect((await send(other, "GET")).headers.get("range")).toBe("0-9");
  });

  it("an upload its client ends while a request is sending its parts is no more: that request finds none, and leaves nothing", async () => {
    const repo = `ended-between/${crypto.randomUUID()}`;
    const upload = await opened(repo);
    const first = await send(upload, "PATCH", randomBytes(BLOB_PART_SIZE + 1),
      interrupted(async () => { expect((await send(upload, "DELETE")).status).toBe(204); }));
    expect(await refusalOf(first)).toEqual([404, {
      errors: [{ code: "BLOB_UPLOAD_UNKNOWN", message: `upload not found: ${upload.split("/").at(-1)}` }],
    }]);
    expect(await uploadsOf(repo)).toBe(0);
  });

  /** A blob of two parts, pushed to a repository of its own: its digest, and the path that names it. */
  async function twoParts(): Promise<{ blob: Uint8Array; digest: Digest; path: string }> {
    const repo = `parts/${crypto.randomUUID()}`;
    const blob = randomBytes(BLOB_PART_SIZE + 5);
    const digest = await digestBytes(blob);
    expect((await send(`/v2/${repo}/blobs/uploads/?digest=sha256:${digest}`, "POST", blob)).status).toBe(201);
    return { blob, digest, path: `/v2/${repo}/blobs/sha256:${digest}` };
  }

  it("a request whose first part the store refuses is sent no further", async () => {
    const { callEnv, calls } = watchedStores(env);
    const upload = `/v2/none/${crypto.randomUUID()}/blobs/uploads/${crypto.randomUUID()}`;
    const refused = await send(upload, "PATCH", randomBytes(BLOB_PART_SIZE + 1), callEnv);
    expect(await refusalOf(refused)).toEqual([404, {
      errors: [{ code: "BLOB_UPLOAD_UNKNOWN", message: `upload not found: ${upload.split("/").at(-1)}` }],
    }]);
    expect(calls).toEqual(["BLOB_STORE.appendUpload"]);
  });

  it("a pull whose store fails partway is cut short, and the gateway says where", async () => {
    const { blob, digest, path } = await twoParts();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const pull = await send(path, "GET");
    await runInDurableObject(blobStoreStub(env), (_, state) => {
      state.storage.sql.exec("DELETE FROM store_blob_chunks WHERE digest = ? AND seq >= 8", digest);
    });

    expect(pull.status).toBe(200);
    const message = `the store holds nothing at byte ${BLOB_PART_SIZE} of a blob of ${blob.byteLength}`;
    await expect(pull.arrayBuffer()).rejects.toThrow(new Error(message));
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([{
      target: "oci_registry", op: "read_blob", outcome: "cut_short",
      digest, at: BLOB_PART_SIZE, err: { type: "Error", message },
    }]);
  });

  it("a client that goes away partway has no more of the blob read for it", async () => {
    const { digest, path } = await twoParts();
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const { callEnv, calls } = watchedStores(env);

    const reader = (await send(path, "GET", undefined, callEnv)).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel(new Error("the client went away"));

    await vi.waitFor(() => {
      expect(info.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([{
        target: "oci_registry", op: "read_blob", outcome: "client_gone",
        digest, err: { type: "Error", message: "the client went away" },
      }]);
    });
    expect(calls).toEqual(["TRUST_STORE.getRegistryMembership", "BLOB_STORE.read"]);
  });
});

// ── Manifest PUT ─────────────────────────────────────────────────────────

describe("OciRegistryRoute — manifest PUT", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("stores the manifest + tag, then GET by tag returns the same bytes", async () => {
    const config = new TextEncoder().encode("{}");
    const configDigest = `sha256:${await sha256Hex(config)}`;
    const pushed = await route.handle(
      mkReq(`/v2/notme/blobs/uploads/?digest=${configDigest}`, "POST", { body: config }),
      env,
    );
    expect(pushed.status).toBe(201);
    const manifest = {
      schemaVersion: 2,
      mediaType:     "application/vnd.oci.image.manifest.v1+json",
      config:        { mediaType: "application/vnd.oci.image.config.v1+json",
                       digest: configDigest, size: config.byteLength },
      layers:        [],
    };
    const bytes  = new TextEncoder().encode(JSON.stringify(manifest));
    const digest = await sha256Hex(bytes);

    const put = await route.handle(
      mkReq("/v2/notme/manifests/0.1.0", "PUT", { headers: AS_IMAGE, body: bytes }),
      env,
    );
    expect(put.status).toBe(201);
    expect(put.headers.get("docker-content-digest")).toBe(`sha256:${digest}`);

    // Tag is in TrustStore.
    const tagDigest = await trustStoreStub(env).getRegistryManifestDigestForTag("notme", "0.1.0");
    expect(tagDigest).toBe(`sha256:${digest}`);

    // GET by tag -> identical bytes.
    const pull = await route.handle(mkReq("/v2/notme/manifests/0.1.0", "GET"), env);
    expect(pull.status).toBe(200);
    expect(pull.headers.get("docker-content-digest")).toBe(`sha256:${digest}`);
    const back = new Uint8Array(await pull.arrayBuffer());
    expect(Array.from(back)).toEqual(Array.from(bytes));
  });

  it("PUT by digest reference verifies + persists, but doesn't write a tag", async () => {
    const bytes  = new TextEncoder().encode("{\"schemaVersion\":2}");
    const digest = await sha256Hex(bytes);

    const put = await route.handle(
      mkReq(`/v2/notme/manifests/sha256:${digest}`, "PUT", { headers: AS_IMAGE, body: bytes }),
      env,
    );
    expect(put.status).toBe(201);

    // No tag written.
    const tags = await trustStoreStub(env).listRegistryTagsForRepo("notme");
    expect(tags).toEqual([]);

    // Manifest reachable by digest.
    const pull = await route.handle(mkReq(`/v2/notme/manifests/sha256:${digest}`, "GET"), env);
    expect(pull.status).toBe(200);
  });

  it("PUT by digest reference where digest disagrees with body -> 400 DIGEST_INVALID", async () => {
    const bytes = new TextEncoder().encode("{\"schemaVersion\":2}");
    const wrong = "sha256:" + "0".repeat(64);

    const put = await route.handle(
      mkReq(`/v2/notme/manifests/${wrong}`, "PUT", { headers: AS_IMAGE, body: bytes }),
      env,
    );
    expect(put.status).toBe(400);
    const body = await put.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("DIGEST_INVALID");
  });

  it("PUT with Docker-Content-Digest header disagreeing with body -> 400 DIGEST_INVALID", async () => {
    const bytes = new TextEncoder().encode("{\"schemaVersion\":2}");
    const wrong = "sha256:" + "f".repeat(64);

    const put = await route.handle(
      new Request("http://x/v2/notme/manifests/0.1.0", {
        method: "PUT",
        headers: { ...AS_IMAGE, "docker-content-digest": wrong },
        body: bytes,
      }),
      env,
    );
    expect(put.status).toBe(400);
    const body = await put.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("DIGEST_INVALID");
  });

  it("empty manifest body -> 400 MANIFEST_INVALID", async () => {
    const put = await route.handle(
      mkReq("/v2/notme/manifests/latest", "PUT", { headers: AS_IMAGE, body: new Uint8Array(0) }),
      env,
    );
    expect(put.status).toBe(400);
    const body = await put.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("MANIFEST_INVALID");
  });

  it("re-tagging an existing manifest overwrites in place", async () => {
    const bytesA = new TextEncoder().encode("{\"schemaVersion\":2,\"annotations\":{\"build\":\"a\"}}");
    const bytesB = new TextEncoder().encode("{\"schemaVersion\":2,\"annotations\":{\"build\":\"b\"}}");
    const digA = await sha256Hex(bytesA);
    const digB = await sha256Hex(bytesB);

    await route.handle(mkReq("/v2/notme/manifests/latest", "PUT", { headers: AS_IMAGE, body: bytesA }), env);
    await route.handle(mkReq("/v2/notme/manifests/latest", "PUT", { headers: AS_IMAGE, body: bytesB }), env);

    const cur = await trustStoreStub(env).getRegistryManifestDigestForTag("notme", "latest");
    expect(cur).toBe(`sha256:${digB}`);
    // Both manifests still readable by digest (BlobStore is idempotent +
    // additive). Pulled via /manifests/ since that's where they were
    // pushed — ADR-0029 per-repo membership is kind-scoped, so a
    // manifest PUT does not grant blob-kind membership on the same bytes
    // (and shouldn't — OCI's pull surface separates the two).
    const pullA = await route.handle(mkReq(`/v2/notme/manifests/sha256:${digA}`, "GET"), env);
    expect(pullA.status).toBe(200);
    const pullB = await route.handle(mkReq(`/v2/notme/manifests/sha256:${digB}`, "GET"), env);
    expect(pullB.status).toBe(200);
  });

  // An image index that names no type itself, as the OCI image spec allows:
  // only the push says what it is (ADR-0029, amended 2026-12-24).
  const UNNAMED = new TextEncoder().encode("{\"schemaVersion\":2,\"manifests\":[]}");

  /** Pushes `body` to `repo` under the tag `v1`, and the digest the answer names it by. */
  async function push(repo: string, body: Uint8Array, headers: Record<string, string>): Promise<string> {
    const put = await route.handle(mkReq(`/v2/${repo}/manifests/v1`, "PUT", { headers, body }), env);
    expect(put.status).toBe(201);
    return put.headers.get("docker-content-digest")!;
  }
  /** What a read of `repo`'s manifest says it is, by each name it has: to a GET, to a HEAD, and to a client that holds its bytes. */
  async function servedAs(repo: string, digest: string): Promise<[number, string | null][]> {
    const asked = [["GET", {}], ["HEAD", {}], ["GET", { "if-none-match": `"${digest}"` }]] as const;
    const reads = ["v1", digest].flatMap((name) => asked.map(([method, headers]) => [name, method, headers] as const));
    return Promise.all(reads.map(async ([name, method, headers]): Promise<[number, string | null]> => {
      const answer = await route.handle(mkReq(`/v2/${repo}/manifests/${name}`, method, { headers }), env);
      return [answer.status, answer.headers.get("content-type")];
    }));
  }
  const everyRead = (type: string): [number, string][] => [200, 200, 304, 200, 200, 304].map((status) => [status, type]);

  it("serves a manifest as the type it was pushed as, when its bytes name none", async () => {
    const digest = await push("typed/app", UNNAMED, { "content-type": `${AS_INDEX["content-type"]}; charset=utf-8` });
    expect(await servedAs("typed/app", digest)).toEqual(everyRead(AS_INDEX["content-type"]));
  });

  it("keeps each repository's type of the same bytes, and the last push's in one", async () => {
    const digest = await push("typed/one", UNNAMED, AS_INDEX);
    expect(await push("typed/two", UNNAMED, AS_IMAGE)).toBe(digest);
    expect(await servedAs("typed/one", digest)).toEqual(everyRead(AS_INDEX["content-type"]));
    expect(await servedAs("typed/two", digest)).toEqual(everyRead(AS_IMAGE["content-type"]));

    await push("typed/one", UNNAMED, AS_IMAGE);
    expect(await servedAs("typed/one", digest)).toEqual(everyRead(AS_IMAGE["content-type"]));
  });

  it("refuses a manifest the push names no JSON media type for, by why, and reaches no store", async () => {
    const named = new TextEncoder().encode(`{"mediaType":"${AS_INDEX["content-type"]}"}`);
    const refused: readonly (readonly [Record<string, string>, Uint8Array, string])[] = [
      [AS_IMAGE, new TextEncoder().encode("not-json-bytes"), "a manifest is a JSON object"],
      [{}, UNNAMED, "neither a Content-Type nor the manifest's mediaType says what the manifest is"],
      [AS_IMAGE, named, "the manifest's mediaType is not the Content-Type it is pushed as"],
      [{ "content-type": "text/html" }, UNNAMED, "a manifest is JSON, and its media type is not a JSON one"],
    ];
    for (const [headers, body, message] of refused) {
      for (const reference of ["v1", `sha256:${await sha256Hex(body)}`]) {
        const { callEnv, calls } = watchedStores(env);
        const put = await route.handle(mkReq(`/v2/typed/refused/manifests/${reference}`, "PUT", { headers, body }), callEnv);
        expect([put.status, await put.json()]).toEqual([400, { errors: [{ code: "MANIFEST_INVALID", message }] }]);
        expect(calls).toEqual([]);
      }
    }
  });
});

// ── A manifest names what its repository holds ───────────────────────────
//
// A client that pulls a manifest asks the same repository for each content it
// names, so the registry takes a manifest once the repository holds them
// (ADR-0029, amended 2026-12-25). `oci-manifest.test.ts` holds what a manifest
// of each type names.

describe("OciRegistryRoute — a manifest names what its repository holds", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
  const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
  const digestOf = async (text: string): Promise<string> => `sha256:${await sha256Hex(utf8(text))}`;

  /** Pushes `text` to `repo` as a blob. */
  async function pushBlob(repo: string, text: string): Promise<void> {
    const res = await route.handle(
      mkReq(`/v2/${repo}/blobs/uploads/?digest=${await digestOf(text)}`, "POST", { body: utf8(text) }), env,
    );
    expect(res.status).toBe(201);
  }
  /** The answer to a push of `manifest` to `path`, and the calls the stores got for it. */
  async function pushManifest(
    path: string, manifest: unknown, headers: Record<string, string>, base: Env = env,
  ): Promise<{ answer: [number, unknown]; calls: string[] }> {
    const { callEnv, calls } = watchedStores(base);
    const res = await route.handle(mkReq(`/v2/${path}`, "PUT", { headers, body: utf8(JSON.stringify(manifest)) }), callEnv);
    return { answer: [res.status, res.status === 201 ? null : await res.json()], calls };
  }
  /** The refusal of a manifest that names `of` contents its repository does not hold as `what`, `digests` the ones the answer names. */
  const refusal = (
    what: "blob" | "manifest" | "manifest or a blob", digests: readonly string[], of = digests.length,
  ): [number, unknown] => [400, {
    errors: digests.map((digest, i) => ({
      code: "MANIFEST_BLOB_UNKNOWN",
      message: `the manifest names ${digest}, which this repository does not hold as a ${what} (${i + 1} of ${of})`,
      detail: { digest },
    })),
  }];
  /** The calls the stores get for a manifest the registry takes, by a tag. */
  const TAKEN = [
    "TRUST_STORE.listRegistryNotHeld", "BLOB_STORE.put",
    "TRUST_STORE.recordRegistryMembership", "TRUST_STORE.upsertRegistryTag",
  ];

  it("refuses an image's manifest until the repository holds its config and each layer, naming each it lacks, and stores nothing", async () => {
    const [config, first, second] = [await digestOf("a config"), await digestOf("a layer"), await digestOf("another layer")];
    const manifest = { config: { digest: config }, layers: [{ digest: second }, { digest: first }, { digest: second }] };
    const push = () => pushManifest("names/image/manifests/v1", manifest, AS_IMAGE);

    expect(await push()).toEqual({ answer: refusal("blob", [config, second, first]), calls: ["TRUST_STORE.listRegistryNotHeld"] });
    await pushBlob("names/image", "another layer");
    expect(await push()).toEqual({ answer: refusal("blob", [config, first]), calls: ["TRUST_STORE.listRegistryNotHeld"] });
    await pushBlob("names/image", "a layer");
    await pushBlob("names/image", "a config");
    expect(await push()).toEqual({ answer: [201, null], calls: TAKEN });
  });

  it("asks for an index's manifests as manifests: a blob of the same bytes is none, and a manifest is no layer", async () => {
    const child = { schemaVersion: 2, layers: [] };
    const digest = await digestOf(JSON.stringify(child));
    const index = { manifests: [{ mediaType: AS_IMAGE["content-type"], digest }] };
    const image = { layers: [{ digest }] };

    await pushBlob("names/index", JSON.stringify(child));
    expect((await pushManifest("names/index/manifests/v1", index, AS_INDEX)).answer).toEqual(refusal("manifest", [digest]));
    expect((await pushManifest(`names/index/manifests/${digest}`, child, AS_IMAGE)).answer).toEqual([201, null]);
    expect((await pushManifest("names/index/manifests/v1", index, AS_INDEX)).answer).toEqual([201, null]);

    expect((await pushManifest(`names/child/manifests/${digest}`, child, AS_IMAGE)).answer).toEqual([201, null]);
    expect((await pushManifest("names/child/manifests/v1", image, AS_IMAGE)).answer).toEqual(refusal("blob", [digest]));
  });

  it("takes an index's entry of any other media type held as a blob, as a client that goes by it pushes a layer, or as a manifest", async () => {
    const layer = { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: await digestOf("a cache's layer") };
    const theirs = { schemaVersion: 2, theirs: true };
    const other = { mediaType: "application/vnd.example.manifest.v1+json", digest: await digestOf(JSON.stringify(theirs)) };
    const push = () => pushManifest("names/cache/manifests/v1", { manifests: [layer, other] }, AS_INDEX);

    expect((await push()).answer).toEqual(refusal("manifest or a blob", [layer.digest, other.digest]));
    await pushBlob("names/cache", "a cache's layer");
    expect((await push()).answer).toEqual(refusal("manifest or a blob", [other.digest]));
    const own = await pushManifest(`names/cache/manifests/${other.digest}`, theirs, { "content-type": other.mediaType });
    expect(own.answer).toEqual([201, null]);
    expect((await push()).answer).toEqual([201, null]);
  });

  it(`names the first ${MAX_UNKNOWN_NAMED} a manifest lacks, and of how many`, async () => {
    const digests = Array.from({ length: MAX_UNKNOWN_NAMED + 1 }, (_, i) => `sha256:${i.toString(16).padStart(64, "0")}`);
    const push = (named: readonly string[]) =>
      pushManifest("names/many/manifests/v1", { layers: named.map((digest) => ({ digest })) }, AS_IMAGE);

    expect(MAX_UNKNOWN_NAMED).toBe(100);
    expect((await push(digests)).answer).toEqual(refusal("blob", digests.slice(0, MAX_UNKNOWN_NAMED), digests.length));
    const all = digests.slice(1);
    expect((await push(all)).answer).toEqual(refusal("blob", all));
  });

  it(`asks the trust store about ${NAMED_PER_CALL} at a time, and reads each part's answer`, async () => {
    const digests = Array.from({ length: 2 * NAMED_PER_CALL + 1 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
    const lacked = [digests[7]!, digests[NAMED_PER_CALL]!, digests[2 * NAMED_PER_CALL]!];
    await runInDurableObject(trustStoreStub(env), (_, { storage }) => {
      for (const digest of digests.filter((each) => !lacked.includes(each))) {
        recordMembership(storage.sql, "names/parts", digest, { kind: "blob" }, 1_000);
      }
    });
    const manifest = { layers: digests.map((digest) => ({ digest: `sha256:${digest}` })) };

    expect(await pushManifest("names/parts/manifests/v1", manifest, AS_IMAGE)).toEqual({
      answer: refusal("blob", lacked.map((digest) => `sha256:${digest}`)),
      calls: Array<string>(3).fill("TRUST_STORE.listRegistryNotHeld"),
    });
  });

  it("asks nothing for a manifest that names nothing, and takes one of a type whose fields it does not know", async () => {
    const taken = TAKEN.filter((call) => call !== "TRUST_STORE.listRegistryNotHeld");
    const lacked = { digest: await digestOf("never pushed") };
    for (const [manifest, headers] of [
      [{ layers: [] }, AS_IMAGE],
      [{ subject: lacked, layers: [{ ...lacked, urls: ["https://mirror.example/layer"] }] }, AS_IMAGE],
      [{ config: lacked, layers: [lacked], manifests: [lacked] }, { "content-type": "application/json" }],
    ] as const) {
      expect(await pushManifest("names/nothing/manifests/v1", manifest, headers)).toEqual({ answer: [201, null], calls: taken });
    }
  });

  it("answers what is wrong with the push itself first, and asks nothing for it", async () => {
    const lacked = await digestOf("never pushed");
    const manifest = { layers: [{ digest: lacked }] };
    const wrong = `sha256:${"0".repeat(64)}`;
    for (const [path, body, headers, code] of [
      [`manifests/${wrong}`, manifest, AS_IMAGE, "DIGEST_INVALID"],
      ["manifests/v1", manifest, { ...AS_IMAGE, "docker-content-digest": wrong }, "DIGEST_INVALID"],
      ["manifests/no%20tag", manifest, AS_IMAGE, "MANIFEST_INVALID"],
      ["manifests/v1", { layers: [{ digest: lacked }, { digest: "sha256:none" }] }, AS_IMAGE, "MANIFEST_INVALID"],
    ] as const) {
      const { answer: [status, said], calls } = await pushManifest(`names/wrong/${path}`, body, headers);
      expect([status, (said as { errors: { code: string }[] }).errors.map((error) => error.code), calls], path).toEqual([400, [code], []]);
    }
  });
});

// ── End-to-end: push then pull a complete image ───────────────────────────

describe("OciRegistryRoute — push-then-pull round-trip", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("config blob + layer blob + manifest with tag round-trips byte-identical", async () => {
    // 1. Push a tiny config blob (monolithic upload).
    const config = new TextEncoder().encode("{\"architecture\":\"arm64\",\"os\":\"linux\"}");
    const configDigest = await sha256Hex(config);
    {
      const r = await route.handle(
        mkReq(`/v2/cloister/blobs/uploads/?digest=sha256:${configDigest}`, "POST", { body: config }),
        env,
      );
      expect(r.status).toBe(201);
    }

    // 2. Push a "layer" blob via chunked upload (two chunks).
    const layerA = new TextEncoder().encode("layer-data-chunk-A:");
    const layerB = new TextEncoder().encode("layer-data-chunk-B");
    const layer = new Uint8Array(layerA.byteLength + layerB.byteLength);
    layer.set(layerA, 0);
    layer.set(layerB, layerA.byteLength);
    const layerDigest = await sha256Hex(layer);

    const begin = await route.handle(mkReq("/v2/cloister/blobs/uploads/", "POST"), env);
    const loc = begin.headers.get("location") ?? "";
    await route.handle(mkReq(loc, "PATCH", { body: layerA }), env);
    await route.handle(mkReq(loc, "PATCH", { body: layerB }), env);
    const fin = await route.handle(mkReq(`${loc}?digest=sha256:${layerDigest}`, "PUT"), env);
    expect(fin.status).toBe(201);

    // 3. Compose the manifest pointing at both.
    const manifest = {
      schemaVersion: 2,
      mediaType:     "application/vnd.oci.image.manifest.v1+json",
      config:        {
        mediaType: "application/vnd.oci.image.config.v1+json",
        digest:    `sha256:${configDigest}`,
        size:      config.byteLength,
      },
      layers: [{
        mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
        digest:    `sha256:${layerDigest}`,
        size:      layer.byteLength,
      }],
    };
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const manifestDigest = await sha256Hex(manifestBytes);

    // 4. PUT the manifest under tag "0.1.0".
    const putM = await route.handle(
      mkReq("/v2/cloister/manifests/0.1.0", "PUT", { headers: AS_IMAGE, body: manifestBytes }),
      env,
    );
    expect(putM.status).toBe(201);
    expect(putM.headers.get("docker-content-digest")).toBe(`sha256:${manifestDigest}`);

    // 5. Pull-side: every blob + manifest is reachable.
    const pulledManifest = await route.handle(
      mkReq("/v2/cloister/manifests/0.1.0", "GET"),
      env,
    );
    expect(pulledManifest.status).toBe(200);
    const pmBytes = new Uint8Array(await pulledManifest.arrayBuffer());
    expect(Array.from(pmBytes)).toEqual(Array.from(manifestBytes));

    const pulledConfig = await route.handle(
      mkReq(`/v2/cloister/blobs/sha256:${configDigest}`, "GET"),
      env,
    );
    expect(pulledConfig.status).toBe(200);
    expect(Array.from(new Uint8Array(await pulledConfig.arrayBuffer())))
      .toEqual(Array.from(config));

    const pulledLayer = await route.handle(
      mkReq(`/v2/cloister/blobs/sha256:${layerDigest}`, "GET"),
      env,
    );
    expect(pulledLayer.status).toBe(200);
    expect(Array.from(new Uint8Array(await pulledLayer.arrayBuffer())))
      .toEqual(Array.from(layer));

    // 6. tags/list now sees the tag.
    const tagsList = await route.handle(mkReq("/v2/cloister/tags/list", "GET"), env);
    expect(tagsList.status).toBe(200);
    const tagsBody = await tagsList.json() as { name: string; tags: string[] };
    expect(tagsBody.tags).toEqual(["0.1.0"]);
  });
});

// ── Auth gate ────────────────────────────────────────────────────────────
//
// Whenever the gate enforces, writes must carry a valid Signet envelope:
// with INTERLACE_ROOT_PUBKEY set, and with no authority outside dev mode
// (ADR-0053 rule 5). The pull path stays anonymous regardless. We don't
// test the full crypto plumbing (covered in `lease-middleware.test.ts` /
// `disclosure.test.ts`); these tests verify the GATE FIRES — every
// auth-deficient write 401s with the DENIED envelope.

const MASTER_PUBKEY = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=";

function envWithGate(notmeResponder: (req: Request) => Promise<Response>): typeof env {
  return Object.assign({}, env, {
    INTERLACE_ROOT_PUBKEY: MASTER_PUBKEY,
    NOTME: { fetch: notmeResponder } as unknown as typeof env.NOTME,
  }) as typeof env;
}

describe("OciRegistryRoute — auth gate (INTERLACE_ROOT_PUBKEY set)", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("POST upload without auth headers -> 401 DENIED", async () => {
    const e = envWithGate(async () => new Response("no bundle", { status: 503 }));
    const res = await route.handle(mkReq("/v2/notme/blobs/uploads/", "POST"), e);
    expect(res.status).toBe(401);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("DENIED");
  });

  it("PATCH chunk without auth headers -> 401 DENIED", async () => {
    const e = envWithGate(async () => new Response("no bundle", { status: 503 }));
    const res = await route.handle(
      mkReq("/v2/notme/blobs/uploads/any-uuid", "PATCH", { body: new Uint8Array([1]) }),
      e,
    );
    expect(res.status).toBe(401);
  });

  it.each(["GET", "HEAD", "DELETE"] as const)("%s of an upload without auth headers -> 401 DENIED, and no store is asked", async (method) => {
    const upload = (await route.handle(mkReq("/v2/notme/blobs/uploads/", "POST"), env)).headers.get("location")!;
    const { callEnv, calls } = watchedStores(envWithGate(async () => new Response("no bundle", { status: 503 })));
    const res = await route.handle(mkReq(upload, method), callEnv);
    expect(res.status).toBe(401);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors.map((error) => error.code)).toEqual(["DENIED"]);
    expect(calls).toEqual([]);
    expect((await route.handle(mkReq(upload, "GET"), env)).status).toBe(204);
  });

  it("PUT manifest without auth headers -> 401 DENIED", async () => {
    const e = envWithGate(async () => new Response("no bundle", { status: 503 }));
    const res = await route.handle(
      mkReq("/v2/notme/manifests/0.1.0", "PUT", {
        body: new TextEncoder().encode("{\"schemaVersion\":2}"),
      }),
      e,
    );
    expect(res.status).toBe(401);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("DENIED");
  });

  it("a manifest pushed without a lease is told nothing of what its repository holds", async () => {
    const { callEnv, calls } = watchedStores(envWithGate(async () => new Response("no bundle", { status: 503 })));
    const manifest = new TextEncoder().encode(JSON.stringify({ layers: [{ digest: `sha256:${"a".repeat(64)}` }] }));
    const res = await route.handle(mkReq("/v2/notme/manifests/0.1.0", "PUT", { headers: AS_IMAGE, body: manifest }), callEnv);
    expect(res.status).toBe(401);
    expect((await res.json() as { errors: { code: string }[] }).errors.map((error) => error.code)).toEqual(["DENIED"]);
    expect(calls).toEqual([]);
  });

  it("GET pull paths stay anonymous even with the gate on", async () => {
    const e = envWithGate(async () => new Response("no bundle", { status: 503 }));
    // /v2/ handshake is always anonymous.
    const v2 = await route.handle(mkReq("/v2/", "GET"), e);
    expect(v2.status).toBe(200);
    // Blob pull is also anonymous (Phase 1 read posture preserved).
    const blob = await route.handle(
      mkReq("/v2/notme/blobs/sha256:" + "a".repeat(64), "GET"),
      e,
    );
    // 404 BLOB_UNKNOWN (not 401) — the gate didn't engage on the pull.
    expect(blob.status).toBe(404);
    const body = await blob.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("BLOB_UNKNOWN");
  });

  // A client that signs by OCI_PUSH_CLAIMS, as the harness shim does, signs
  // each request the registry asks a lease of, and no other.
  it("asks a lease of the requests OCI_PUSH_CLAIMS lists, and of no other its claims take", async () => {
    const e = envWithGate(async () => new Response("no bundle", { status: 503 }));
    const listed: string[] = [];
    const refused: string[] = [];
    let answered = 0;
    for (const { methods, pathname } of FIXED_MOUNTS.ociRegistry.claims) {
      if (methods === "any") throw new Error(`${pathname} claims any method, so this test cannot ask by each`);
      for (const method of methods) {
        const what = `${method} ${pathname}`;
        const request = new Request(`http://x${claimedPath(pathname)}`, { method });
        if (OCI_PUSH_CLAIMS.some((push) => claimAnswers(push, method, new URL(request.url)))) listed.push(what);
        const { status } = await route.handle(request, e);
        if (status === 401) refused.push(what);
        else answered += 1;
      }
    }
    expect(refused).toEqual(listed);
    expect(listed).toEqual([
      "PUT /v2/:name+/manifests/:reference",
      "POST /v2/:name+/blobs/uploads/",
      ...["GET", "HEAD", "PATCH", "PUT", "DELETE"].map((method) => `${method} /v2/:name+/blobs/uploads/:uuid`),
    ]);
    // The version, asked for by two paths, the catalog, the tags, a manifest and a blob, each by GET and HEAD.
    expect(answered).toBe(12);
  });
});

// A write the gate verifies: the lease signs the blob's bytes as they are sent
// (interlace-spec 0.1.0 §3.2), and a blob is bytes, mostly not UTF-8. The
// static dev bundle (CLOISTER_MODE=dev with DEV_CA_MASTER, ADR-0042) is the
// authority, so the fixture's admin certificate, whose scope is `*`, verifies
// with no notme.
describe("OciRegistryRoute — a lease-gated write signs the blob's bytes", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
  const ADMIN: EphemeralIdentity = {
    certB64:     CERT_ADMIN_B64,
    privSeedB64: EPHEMERAL_PRIV_SEED_B64,
    pubKeyB64:   EPHEMERAL_PUBKEY_B64,
  };
  const devEnv = () => Object.assign({}, env, {
    CLOISTER_MODE: "dev",
    DEV_CA_MASTER: MASTER_PUBKEY_B64_STD,
    DEV_CA_EPOCH:  "7",
  }) as typeof env;
  // A gzip header, then bytes no UTF-8 reads.
  const BLOB = new Uint8Array([0x1F, 0x8B, 0x08, 0x00, 0xFF, 0xFE, 0x80, 0xC0, 0x00, 0x7F]);

  async function push(sent: Uint8Array): Promise<{ res: Response; digest: string }> {
    const digest = await sha256Hex(BLOB);
    const url = `http://x/v2/notme/blobs/uploads/?digest=sha256:${digest}`;
    const { headers } = await signLease({ method: "POST", url, body: BLOB, identity: ADMIN });
    const res = await route.handle(
      new Request(url, { method: "POST", headers: new Headers(Object.entries(headers)), body: sent }),
      devEnv(),
    );
    return { res, digest };
  }

  it("stores a blob whose bytes the lease signs", async () => {
    const { res, digest } = await push(BLOB);
    expect(res.status).toBe(201);
    const stored = await blobStoreStub(env).get(digest as Digest);
    expect(Array.from(stored ?? [])).toEqual(Array.from(BLOB));
  });

  // 0xFF and 0xFE each decode to U+FFFD, so the two bodies are one text: the
  // gate refuses the bytes it was not given a signature for, before the
  // digest is compared.
  it("refuses a blob whose bytes differ from the signed ones, though they decode to the same text", async () => {
    const altered = BLOB.slice();
    altered[4] = 0xFE;
    const { res } = await push(altered);
    expect(res.status).toBe(401);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("DENIED");
  });
});

// What a push asks of its lease: a scope that names the repository in its path
// (interlace-spec 0.2.0-draft SCOPES.md), whichever of the push's requests it is.
describe("OciRegistryRoute — each request of a push asks for its own repository's scope", () => {
  const MINE = "scoped/mine";
  const BYTES = randomBytes(9);
  type Asked = Pick<Parameters<typeof signedRequest>[0], "method" | "headers"> & { path: string; body?: Uint8Array };

  let warn: MockInstance;
  beforeEach(() => { _resetCache(); warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { warn.mockRestore(); _resetCache(); });

  it.each<[string, number, (upload: string, digest: string) => Asked]>([
    ["a POST that opens an upload", 202, () => ({ method: "POST", path: `/v2/${MINE}/blobs/uploads/` })],
    ["a PATCH of an upload", 202, (upload) => ({ method: "PATCH", path: upload, body: BYTES })],
    ["a GET of an upload", 204, (upload) => ({ method: "GET", path: upload })],
    ["a HEAD of an upload", 204, (upload) => ({ method: "HEAD", path: upload })],
    ["a PUT of an upload", 201, (upload, digest) => ({ method: "PUT", path: `${upload}?digest=${digest}`, body: BYTES })],
    ["a DELETE of an upload", 204, (upload) => ({ method: "DELETE", path: upload })],
    ["a PUT of a manifest", 201, () => ({
      method: "PUT", path: `/v2/${MINE}/manifests/one`, body: new TextEncoder().encode("{}"), headers: { "content-type": "application/json" },
    })],
  ])("%s is refused with another repository's lease, and answered %i with its own", async (_what, status, asked) => {
    const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const gated = Object.assign({}, env, {
      INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std,
      NOTME: { fetch: async () => Response.json(bundle) } as unknown as Env["NOTME"],
    }) as Env;
    // Opened with the gate off.
    const upload = (await route.handle(mkReq(`/v2/${MINE}/blobs/uploads/`, "POST"), env)).headers.get("location")!;
    const { path, body = new Uint8Array(0), ...rest } = asked(upload, `sha256:${await digestBytes(BYTES)}`);
    const withLease = async (scope: string) => {
      const nowMs = Date.now();
      const certB64 = await authority.mint({ scope }, windowAt(nowMs, 300));
      return route.handle((await signedRequest({ ...rest, url: `http://x${path}`, body, tsMs: nowMs, certB64 })).request, gated);
    };

    const refused = await withLease("oci:write:scoped/other");
    expect(refused.status).toBe(401);
    const lines = warn.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(lines.filter(({ target }) => target === "lease_gate").map(({ outcome, scope }) => [outcome, scope]))
      .toEqual([["refused", `oci:write:${MINE}`]]);

    expect((await withLease(`oci:write:${MINE}`)).status).toBe(status);
  });
});

describe("OciRegistryRoute — auth gate (no authority outside dev mode)", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
  // Leaving dev mode with no authority does not turn the gate off: it
  // enforces, resolveCABundle fails closed, and a write is refused with the
  // envelope of any other auth failure. The same write with the gate off,
  // the worker tests' own mode, is stored (the monolithic upload tests).
  const noAuthority = Object.assign({}, env, {
    CLOISTER_MODE: "prod",
    INTERLACE_ROOT_PUBKEY: "",
  }) as typeof env;

  it("POST monolithic upload -> 401 DENIED, and nothing is stored", async () => {
    const blob = new TextEncoder().encode("a write with no authority outside dev mode");
    const digest = `sha256:${await sha256Hex(blob)}`;
    const res = await route.handle(
      mkReq(`/v2/notme/blobs/uploads/?digest=${digest}`, "POST", { body: blob }),
      noAuthority,
    );
    expect(res.status).toBe(401);
    const body = await res.json() as { errors: { code: string }[] };
    expect(body.errors[0]!.code).toBe("DENIED");

    const pull = await route.handle(mkReq(`/v2/notme/blobs/${digest}`, "GET"), noAuthority);
    expect(pull.status).toBe(404);
  });

  it("GET /v2/ stays anonymous", async () => {
    const v2 = await route.handle(mkReq("/v2/", "GET"), noAuthority);
    expect(v2.status).toBe(200);
  });
});

// ── build-cache/v1 push surface (cloister-4d376e) ──────────────────────
//
// Tests cloister's `/v2/` as a build-cache/v1 provider. The build-cache/v1
// wire spec (leyline-schema-spec/build-cache/v1/README.md §"Digest encoding")
// reuses the `sha256:` prefix but the bytes inside are BLAKE3. So a push is
// verified under SHA-256, and then under BLAKE3.

import { blake3Hex } from "../helpers/blake3.ts";
import { GOLDEN_GATEWAY, signedRequest } from "../helpers/signed-request.ts";

describe("OciRegistryRoute — build-cache/v1 push", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });

  it("POST /v2/<scope>/blobs/uploads/?digest=sha256:<blake3-hex> with body whose BLAKE3 matches", async () => {
    const payload = new TextEncoder().encode(
      "build-cache/v1 chunk content — would hash to BLAKE3, not SHA-256",
    );
    const wireDigest = "sha256:" + blake3Hex(payload);

    // The digest claim is the BLAKE3 hex with OCI's sha256: prefix, which a
    // provider honors.
    const res = await route.handle(
      mkReq(`/v2/mache/test-repo/abc123/blobs/uploads/?digest=${wireDigest}`, "POST", {
        body: payload,
      }),
      env,
    );

    expect(res.status).toBe(201);
    expect(res.headers.get("docker-content-digest")).toBe(wireDigest);
  });

  // cloister-24c13a / ADR-0056. Accepting the BLAKE3-under-`sha256:` claim is
  // deliberate (the test above pins it), but accepting it SILENTLY is not.
  //
  // The store that verifies a push says which algorithm matched
  // (`algorithmOf`), and the route records the one its label does not name
  // (`recordAlgorithm`). Without that, nothing would distinguish "BLAKE3
  // wearing a sha256: label" from "genuine SHA-256", which is §13.2's failure
  // mode exactly: the absence of a record is indistinguishable from the
  // absence of the condition.
  //
  // Making it observable is strictly weaker than making it impossible, and is
  // the first increment: the algorithm is present-and-recorded before it is
  // present-and-enforced.
  it("accepting a BLAKE3 body under a sha256: label records the real algorithm", async () => {
    const payload = new TextEncoder().encode(
      "build-cache/v1 chunk — BLAKE3 bytes, sha256: label",
    );
    const wireDigest = "sha256:" + blake3Hex(payload);

    const warned: string[] = [];
    const orig = console.warn;
    console.warn = ((arg: unknown) => { warned.push(String(arg)); }) as typeof console.warn;
    let res: Response;
    try {
      res = await route.handle(
        mkReq(`/v2/mache/test-repo/abc123/blobs/uploads/?digest=${wireDigest}`, "POST", {
          body: payload,
        }),
        env,
      );
    } finally {
      console.warn = orig;
    }

    // Still accepted — this increment adds a record, it does not change policy.
    expect(res!.status).toBe(201);

    const events = warned
      .map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; } })
      .filter((e): e is Record<string, unknown> => e !== null);
    const record = events.find((e) => e.op === "verify_claimed_digest");

    expect(
      record,
      `expected a structured record of the algorithm mismatch; console.warn saw: ${JSON.stringify(warned)}`,
    ).toBeTruthy();
    expect(record!.target).toBe("oci_registry");
    expect(record!.outcome).toBe("algorithm_mismatch");
    expect(record!.claimedAlgorithm).toBe("sha256");
    expect(record!.actualAlgorithm).toBe("blake3");
  });

  it("a genuine SHA-256 body under a sha256: label records nothing — no false positives", async () => {
    const payload = new TextEncoder().encode("ordinary blob, honestly labelled");
    const wireDigest = "sha256:" + (await sha256Hex(payload));

    const warned: string[] = [];
    const orig = console.warn;
    console.warn = ((arg: unknown) => { warned.push(String(arg)); }) as typeof console.warn;
    try {
      await route.handle(
        mkReq(`/v2/mache/test-repo/abc123/blobs/uploads/?digest=${wireDigest}`, "POST", {
          body: payload,
        }),
        env,
      );
    } finally {
      console.warn = orig;
    }

    const mismatches = warned
      .map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; } })
      .filter((e) => e !== null && e.op === "verify_claimed_digest");

    // An honest label must stay silent, or the record is noise rather than signal.
    expect(mismatches).toHaveLength(0);
  });
});

// ── Body-size cap (cloister: post-conformance hardening) ──────────────────
//
// PR #84's conformance harness proved the wire correctness. This describe
// block covers the substrate-hardening surface — push paths MUST enforce
// an upper bound on body bytes to defend against memory-exhaustion attacks
// against the shared isolate. See cloister-667ea6 adversarial review
// (dos-resilience-auditor) for the threat model.

describe("OciRegistryRoute — body-size cap (push paths)", () => {
  const CAP = 1024; // 1KiB — small enough to test without ballooning memory.

  it("monolithic POST with body > cap returns 413 BLOB_TOO_LARGE", async () => {
    const route   = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY, maxBlobBytes: CAP });
    const payload = new Uint8Array(CAP + 1); // 1 byte over
    payload.fill(0x61); // ASCII 'a'
    const digest  = await sha256Hex(payload);

    const res = await route.handle(
      mkReq(`/v2/notme/blobs/uploads/?digest=sha256:${digest}`, "POST", { body: payload }),
      env,
    );

    expect(res.status).toBe(413);
    const body = await res.json() as { errors: { code: string; message: string }[] };
    expect(body.errors[0].code).toBe("BLOB_TOO_LARGE");
    expect(body.errors[0].message).toContain(String(CAP));
  });

  it("monolithic POST with Content-Length header > cap returns 413, however little it brings", async () => {
    const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY, maxBlobBytes: CAP });
    // Small actual body but Content-Length claims big — the cheap check
    // rejects on the header alone.
    const tiny = new Uint8Array(10);
    const digest = await sha256Hex(tiny);
    const request = new Request(`http://x/v2/notme/blobs/uploads/?digest=sha256:${digest}`, {
      method: "POST",
      body: tiny,
      headers: { "content-length": String(CAP + 1) },
    });

    const res = await route.handle(request, env);

    expect(res.status).toBe(413);
    const body = await res.json() as { errors: { code: string; message: string }[] };
    expect(body.errors[0].code).toBe("BLOB_TOO_LARGE");
  });

  // A push's body is read once the gate admits its certificate, and no more
  // of it than the cap, whatever signed it.
  it("refuses a push over the cap from a caller whose certificate it admits, on every push verb", async () => {
    _resetCache();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const nowMs = Date.now();
    const certB64 = await authority.mint({ scope: "oci:write:notme" }, windowAt(nowMs, 300));
    const gated = Object.assign(envWithGate(async () => Response.json(bundle)), { INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std });
    const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY, maxBlobBytes: CAP });
    const over = new Uint8Array(CAP + 1).fill(0x61);
    const digest = `sha256:${"0".repeat(64)}`;
    const session = "/v2/notme/blobs/uploads/00000000-0000-4000-8000-000000000000";
    // A request that ends an upload brings no content.
    const pushes = [
      [`/v2/notme/blobs/uploads/?digest=${digest}`, "POST", over, CAP],
      [session, "PATCH", over, CAP],
      [`${session}?digest=${digest}`, "PUT", over, CAP],
      ["/v2/notme/manifests/v0", "PUT", over, CAP],
      [session, "DELETE", new Uint8Array(1), 0],
    ] as const;
    for (const [path, method, body, bound] of pushes) {
      const { request } = await signedRequest({ method, url: `http://x${path}`, body, tsMs: nowMs, certB64 });
      const res = await route.handle(request, gated);
      expect(res.status, `${method} ${path}`).toBe(413);
      expect(await res.json(), `${method} ${path}`)
        .toEqual({ errors: [{ code: "BLOB_TOO_LARGE", message: `body exceeds ${bound} bytes` }] });

      const unleased = await route.handle(mkReq(path, method, { body }), gated);
      expect(unleased.status, `${method} ${path}, with no lease`).toBe(401);
    }
    warn.mockRestore();
    _resetCache();
  });

  it("chunked upload PATCH accumulating > cap returns 413", async () => {
    const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY, maxBlobBytes: CAP });

    // Begin a chunked upload.
    const begin = await route.handle(mkReq("/v2/notme/blobs/uploads/", "POST"), env);
    expect(begin.status).toBe(202);
    const loc = begin.headers.get("location")!;

    // First PATCH fits.
    const half1 = new Uint8Array(CAP / 2);
    half1.fill(0x62);
    const p1 = await route.handle(mkReq(loc, "PATCH", { body: half1 }), env);
    expect(p1.status).toBe(202);

    // Second PATCH would push cumulative over cap.
    const half2over = new Uint8Array(CAP / 2 + 1);
    half2over.fill(0x63);
    const p2 = await route.handle(mkReq(loc, "PATCH", { body: half2over }), env);
    expect(p2.status).toBe(413);
    const body = await p2.json() as { errors: { code: string; message: string }[] };
    expect(body.errors[0].code).toBe("BLOB_TOO_LARGE");
  });

  it("manifest PUT with body > cap returns 413", async () => {
    const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY, maxBlobBytes: CAP });
    const oversize = new Uint8Array(CAP + 1);
    oversize.fill(0x7b); // '{' — start of JSON, harmless for size check

    const res = await route.handle(
      mkReq("/v2/notme/manifests/v0", "PUT", {
        body: oversize,
        headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
      }),
      env,
    );

    expect(res.status).toBe(413);
    const body = await res.json() as { errors: { code: string; message: string }[] };
    expect(body.errors[0].code).toBe("BLOB_TOO_LARGE");
  });

  // A manifest is one JSON document, held whole to be read, so it has a bound
  // of its own beneath the blobs' (ADR-0053, amended 2026-12-25).
  it("a manifest holds at most 16 MiB, whatever a blob may", async () => {
    const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
    const manifest = (length: number): Uint8Array => {
      const bytes = new Uint8Array(length).fill(0x20);
      bytes.set(new TextEncoder().encode(`{"mediaType":"${AS_IMAGE["content-type"]}"}`));
      return bytes;
    };
    const push = (bytes: Uint8Array) =>
      route.handle(mkReq("/v2/notme/manifests/large", "PUT", { headers: AS_IMAGE, body: bytes }), env);

    expect(MAX_MANIFEST_BYTES).toBe(16 * 1024 * 1024);
    const over = await push(manifest(MAX_MANIFEST_BYTES + 1));
    expect([over.status, await over.json()]).toEqual([
      413, { errors: [{ code: "BLOB_TOO_LARGE", message: `body exceeds ${MAX_MANIFEST_BYTES} bytes` }] },
    ]);
    const largest = manifest(MAX_MANIFEST_BYTES);
    expect((await push(largest)).status).toBe(201);
    const pull = await route.handle(mkReq("/v2/notme/manifests/large", "GET"), env);
    expect(await digestBytes(new Uint8Array(await pull.arrayBuffer()))).toBe(await digestBytes(largest));
  });

  it("body exactly at cap is accepted (boundary — 201)", async () => {
    const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY, maxBlobBytes: CAP });
    const atCap = new Uint8Array(CAP);
    atCap.fill(0x64);
    const digest = await sha256Hex(atCap);

    const res = await route.handle(
      mkReq(`/v2/notme/blobs/uploads/?digest=sha256:${digest}`, "POST", { body: atCap }),
      env,
    );

    expect(res.status).toBe(201);
  });
});

// ── DIGEST_INVALID error shape — no hash disclosure (cloister-667ea6 P2) ──
//
// Adversarial review (enumeration-oracle-hunter, dos-resilience-auditor)
// flagged that DIGEST_INVALID error responses included BOTH the computed
// sha256= and blake3= hashes of the client-posted body — turning cloister
// into a free hash-as-a-service oracle. The error MUST still tell the
// client *which algorithm checks ran* so diagnostics aren't useless, but
// MUST NOT leak the hex values themselves.

describe("OciRegistryRoute — DIGEST_INVALID error shape (no hash disclosure)", () => {
  const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
  const HEX_64 = /\b[0-9a-f]{64}\b/g;

  // Helper: assert the error body mentions sha256 + blake3 (so the client
  // knows what was checked) but does NOT contain a bare 64-hex digest
  // OTHER than the client's own claim (echoing the claim is fine — they
  // already know it).
  async function assertNoHashLeak(res: Response, clientClaim: string) {
    expect(res.status).toBe(400);
    const body = await res.json() as { errors: { code: string; message: string }[] };
    expect(body.errors[0].code).toBe("DIGEST_INVALID");
    const msg = body.errors[0].message;
    // Algorithm names MUST be present.
    expect(msg.toLowerCase()).toContain("sha256");
    expect(msg.toLowerCase()).toContain("blake3");
    // Strip the client's claim before scanning — echoing it is OK.
    const claimHex = clientClaim.startsWith("sha256:") ? clientClaim.slice(7) : "";
    const stripped = claimHex ? msg.replaceAll(claimHex, "") : msg;
    const leaked = stripped.match(HEX_64) ?? [];
    expect(leaked).toEqual([]); // no other 64-hex strings = no body-hash leak
  }

  it("monolithic POST with mismatched digest does not leak computed hash", async () => {
    const payload = new TextEncoder().encode("attacker-chosen-bytes-for-hash-oracle-probe");
    const wrongClaim = "sha256:" + "0".repeat(64);
    const res = await route.handle(
      mkReq(`/v2/notme/blobs/uploads/?digest=${wrongClaim}`, "POST", { body: payload }),
      env,
    );
    await assertNoHashLeak(res, wrongClaim);
  });

  it("chunked PUT finalize with mismatched digest does not leak computed hash", async () => {
    const begin = await route.handle(mkReq("/v2/notme/blobs/uploads/", "POST"), env);
    const loc = begin.headers.get("location")!;
    const payload = new TextEncoder().encode("attacker-bytes-for-finalize-oracle");
    await route.handle(mkReq(loc, "PATCH", { body: payload }), env);
    const wrongClaim = "sha256:" + "1".repeat(64);
    const fin = await route.handle(
      mkReq(`${loc}?digest=${wrongClaim}`, "PUT"), env,
    );
    await assertNoHashLeak(fin, wrongClaim);
  });

  it("manifest PUT by digest with mismatched ref does not leak computed hash", async () => {
    const payload = new TextEncoder().encode(JSON.stringify({ probe: "oracle" }));
    const wrongRef = "sha256:" + "2".repeat(64);
    const res = await route.handle(
      mkReq(`/v2/notme/manifests/${wrongRef}`, "PUT", {
        body: payload,
        headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
      }),
      env,
    );
    await assertNoHashLeak(res, wrongRef);
  });

  it("manifest PUT with Docker-Content-Digest header mismatch does not leak", async () => {
    // Manifest pushed by tag (reference is a tag, not a digest) but with
    // a wrong Docker-Content-Digest header — exercises the header-mismatch path.
    const payload = new TextEncoder().encode(JSON.stringify({ schemaVersion: 2 }));
    const wrongHeader = "sha256:" + "3".repeat(64);
    const res = await route.handle(
      mkReq("/v2/notme/manifests/v9", "PUT", {
        body: payload,
        headers: {
          "content-type": "application/vnd.oci.image.manifest.v1+json",
          "docker-content-digest": wrongHeader,
        },
      }),
      env,
    );
    await assertNoHashLeak(res, wrongHeader);
  });
});

// ── Receipts (RECEIPTS.md §2.6; ADR-0007, amended 2026-12-23) ─────────────
//
// Every 2xx answer to a write a lease admitted carries its receipt, over the
// answer's status and bytes and the request the lease signed (§2.1, §5): the
// session a POST opens (202), each chunk a PATCH appends (202), the blob a PUT
// finalizes or a POST uploads whole (201), and a manifest (201). A refused
// write owes none (§2.6). The static dev bundle is the authority, as above;
// the receipt's key is made when the test runs.
describe("OciRegistryRoute — a lease-gated write's answer carries its receipt", () => {
  // One deployment signs with one key at its epoch. The gateway records the
  // key there before it signs and refuses another key at a recorded epoch
  // (ADR-0007, amended 2026-12-24), and the pool keeps the cluster's trust
  // store for the whole file, so these tests share one key.
  let key: ReceiptKey;
  beforeAll(async () => {
    key = await receiptKey();
  });

  const ADMIN: EphemeralIdentity = {
    certB64:     CERT_ADMIN_B64,
    privSeedB64: EPHEMERAL_PRIV_SEED_B64,
    pubKeyB64:   EPHEMERAL_PUBKEY_B64,
  };
  const receiptEnv = (key: ReceiptKey) => Object.assign({}, env, {
    CLOISTER_MODE:       "dev",
    DEV_CA_MASTER:       MASTER_PUBKEY_B64_STD,
    DEV_CA_EPOCH:        "7",
    RECEIPT_SIGNING_KEY: key.setting,
  }) as typeof env;

  /** A request the lease signs, and the canonical bytes it signs (interlace-spec 0.1.0 §3.2). */
  async function signedWrite(
    method: "POST" | "PATCH" | "PUT" | "GET" | "DELETE",
    path: string,
    body: Uint8Array,
  ): Promise<{ request: Request; canonical: Uint8Array; nonce: Uint8Array }> {
    const url = `http://x${path}`;
    const tsMs = Date.now();
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const { headers } = await signLease({ method, url, body, identity: ADMIN, tsMs, nonce });
    const head = new TextEncoder().encode(`${method}\n${url}\n${tsMs}\n${base64UrlEncode(nonce)}\n`);
    const canonical = new Uint8Array(head.byteLength + body.byteLength);
    canonical.set(head, 0);
    canonical.set(body, head.byteLength);
    // The platform makes no GET with a body, not even an empty one.
    const content = body.byteLength === 0 ? null : body;
    const request = new Request(url, { method, headers: new Headers(Object.entries(headers)), body: content });
    return { request, canonical, nonce };
  }

  /** `res`'s receipt, held to its status, its bytes, and the request `sent` the lease signed. */
  async function expectReceipted(
    res: Response,
    sent: { canonical: Uint8Array; nonce: Uint8Array },
    key: ReceiptKey,
  ): Promise<void> {
    const receipt = await verifiedReceipt(res, key);
    expect(await servedReceiptKey(env, receipt.epoch)).toEqual(key.publicKey);
    expect(receipt.status).toBe(res.status);
    expect(receipt.nonce).toEqual(sent.nonce);
    expect(receipt.requestHash).toEqual(await sha256(sent.canonical));
    expect(receipt.bodyHash).toEqual(await sha256(new Uint8Array(await res.arrayBuffer())));
  }

  it("a blob uploaded whole: the 201 carries its receipt", async () => {
    const blob = new TextEncoder().encode("a blob, uploaded whole");
    const sent = await signedWrite("POST", `/v2/notme/blobs/uploads/?digest=sha256:${await sha256Hex(blob)}`, blob);

    const res = await new OciRegistryRoute({ gateway: GOLDEN_GATEWAY }).handle(sent.request, receiptEnv(key));

    expect(res.status).toBe(201);
    await expectReceipted(res, sent, key);
  });

  it("a chunked upload: the session's 202, the chunk's 202 and the finalized blob's 201 each carry their own", async () => {
    const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
    const chunk = new TextEncoder().encode("a blob, in one chunk");

    const opened = await signedWrite("POST", "/v2/notme/blobs/uploads/", new Uint8Array(0));
    const begin = await route.handle(opened.request, receiptEnv(key));
    expect(begin.status).toBe(202);
    const location = begin.headers.get("location") ?? "";
    await expectReceipted(begin, opened, key);

    const appended = await signedWrite("PATCH", location, chunk);
    const patch = await route.handle(appended.request, receiptEnv(key));
    expect(patch.status).toBe(202);
    await expectReceipted(patch, appended, key);

    const finalized = await signedWrite("PUT", `${location}?digest=sha256:${await sha256Hex(chunk)}`, new Uint8Array(0));
    const finalize = await route.handle(finalized.request, receiptEnv(key));
    expect(finalize.status).toBe(201);
    await expectReceipted(finalize, finalized, key);
  });

  it("an upload asked after, and then ended: each 204 carries its own", async () => {
    const route = new OciRegistryRoute({ gateway: GOLDEN_GATEWAY });
    const upload = (await route.handle(mkReq("/v2/notme/blobs/uploads/", "POST"), env)).headers.get("location")!;
    for (const method of ["GET", "DELETE"] as const) {
      const sent = await signedWrite(method, upload, new Uint8Array(0));
      const res = await route.handle(sent.request, receiptEnv(key));
      expect(res.status, method).toBe(204);
      await expectReceipted(res, sent, key);
    }
  });

  it("a manifest: the 201 carries its receipt", async () => {
    const mediaType = AS_IMAGE["content-type"];
    const manifest = new TextEncoder().encode(JSON.stringify({ schemaVersion: 2, mediaType, layers: [] }));
    const sent = await signedWrite("PUT", "/v2/notme/manifests/0.1.0", manifest);

    const res = await new OciRegistryRoute({ gateway: GOLDEN_GATEWAY }).handle(sent.request, receiptEnv(key));

    expect(res.status).toBe(201);
    await expectReceipted(res, sent, key);
  });

  it("a write the gate admits and the registry refuses carries no receipt", async () => {
    const blob = new TextEncoder().encode("a blob whose digest is claimed wrongly");
    const sent = await signedWrite("POST", `/v2/notme/blobs/uploads/?digest=sha256:${"0".repeat(64)}`, blob);

    const res = await new OciRegistryRoute({ gateway: GOLDEN_GATEWAY }).handle(sent.request, receiptEnv(key));

    expect(res.status).toBe(400);
    expect(res.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });

  it("a write the gate lets through with no lease carries no receipt: the gate is off, and no peer asked", async () => {
    const blob = new TextEncoder().encode("a blob, with the gate off");
    const res = await new OciRegistryRoute({ gateway: GOLDEN_GATEWAY }).handle(
      mkReq(`/v2/notme/blobs/uploads/?digest=sha256:${await sha256Hex(blob)}`, "POST", { body: blob }),
      Object.assign({}, env, { RECEIPT_SIGNING_KEY: key.setting }) as typeof env,
    );

    expect(res.status).toBe(201);
    expect(res.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });
});
