// SPDX-License-Identifier: AGPL-3.0-or-later
//
// OCI Distribution Spec (v1.1) registry — Phase 1 (pull) + Phase 2 (push).
//
// Phase 1 (cloister-cabd57): the read-only `/v2/` pull surface — exactly
// what `docker pull` / `nerdctl pull` / `podman pull` exercise against
// the v2 API.
//
// Phase 2 (cloister-3a3b0d): the upload surface — `POST/PATCH/PUT
// /v2/<name>/blobs/uploads/*` plus `PUT /v2/<name>/manifests/<reference>`,
// in the standard OCI Distribution Spec v1.1 wire shape. An OCI client that
// signs no lease, as no stock one does, pushes INTO cloister's BlobStore
// through the harness shim (ADR-0040, amended three times 2026-12-26).
//
// Substrate map:
//   - Blobs (manifests + configs + layer tarballs) are content-addressed
//     and stored in `BlobStore` (ADR-0003 phase 1). The OCI digest
//     `sha256:<hex>` IS the BlobStore key sans-prefix.
//   - Tags are mutable pointers stored in `TrustStore.registry_tags`
//     (cloister-cabd57); a tag resolves to a manifest content digest
//     which is then loaded from BlobStore.
//
// Why this is a load-bearing demonstration of ADR-0002:
//   - The OCI wire shape (binary content, content-addressed multi-step
//     semantics, `application/vnd.oci.image.manifest.v1+json` media types)
//     has nothing in common with MCP JSON-RPC. The router-as-substrate
//     thesis says the same `EdgeRoute` seam serves both; this route is
//     the proof. Sibling to the identity bridge (cloister-c9922f) — two
//     non-MCP tenants now ride the same seam.
//
// Endpoint catalog (Phase 1 + Phase 2):
//   - GET    /v2/                                       -> version handshake
//   - GET    /v2/_catalog                               -> repo listing
//   - GET    /v2/<name>/tags/list                       -> tag listing for repo
//   - HEAD   /v2/<name>/manifests/<reference>           -> its GET's answer, without the bytes
//   - GET    /v2/<name>/manifests/<reference>           -> manifest bytes
//   - PUT    /v2/<name>/manifests/<reference>           -> store manifest + tag
//   - HEAD   /v2/<name>/blobs/<digest>                  -> its GET's answer, without the bytes
//   - GET    /v2/<name>/blobs/<digest>                  -> blob bytes, or the one range of them asked for
//   - POST   /v2/<name>/blobs/uploads/                  -> begin blob upload session
//   - POST   /v2/<name>/blobs/uploads/?digest=...       -> single-shot (monolithic) blob upload
//   - PATCH  /v2/<name>/blobs/uploads/<uuid>            -> append chunk to upload
//   - PUT    /v2/<name>/blobs/uploads/<uuid>?digest=... -> finalize + verify digest
//   - GET    /v2/<name>/blobs/uploads/<uuid>            -> how much of an upload has arrived (and its HEAD)
//   - DELETE /v2/<name>/blobs/uploads/<uuid>            -> end an upload the client gives up
//
// `<reference>` may be a tag (e.g. "0.1.0", "latest") OR a digest in the
// `sha256:<hex>` form. The route disambiguates by prefix.
//
// Auth posture:
//   Reads of what a repository holds are anonymous. A push's requests
//   (`OCI_PUSH_CLAIMS`, src/manifest/route-claims.ts), the ones that ask
//   after an upload or end it included, are lease-gated whenever the gate
//   enforces
//   (`gateAndVerify`, ADR-0053; deployment-binding granularity, parallel to
//   the disclosure endpoint pattern in `src/routes/disclosure.ts`). The
//   required scope is `oci:write:<name>` — derived from the repo path.
//   A push proceeds without a lease only with the gate off: dev mode with no
//   authority (`CLOISTER_MODE=dev`, and neither `DEV_CA_MASTER` nor
//   `INTERLACE_ROOT_PUBKEY`). With no authority in any other mode, every
//   push is refused.
//
// Reads:
//   A client whose read of a blob broke off asks for the rest of it (`Range`),
//   and is sent that alone (`readRange`; ADR-0029, amended 2026-12-26).
//
// Uploads:
//   What has arrived of a blob is held in the blob store, as an upload of the
//   repository it was opened for (ADR-0003 and ADR-0029, amended 2026-12-25),
//   so any isolate takes the push's next request. A push ends in three steps:
//   the store commits the upload, the repository's row is written, and the
//   upload is dropped. Each may be made again, so a request that fails at any
//   of them is sent again as it was, and completes the push. A single-shot
//   push takes the same path, through an upload of its own.
//
//   A request that says where in the upload its body goes (`Content-Range`)
//   is held to it, so a chunk sent twice, or out of its order, is refused as
//   it arrives, and told where the next one begins (ADR-0029, amended
//   2026-12-25).
//
//   A manifest is taken once its repository holds each content it names
//   (`pushedManifest`, `notHeld`), so a client that pulls it finds them
//   there. Naming a content does not make it the repository's (ADR-0029,
//   amended 2026-12-25).
//
// Error shape:
//   The OCI spec mandates a specific JSON error envelope:
//     { "errors": [ { "code": "<CODE>", "message": "...", "detail": { ... } } ] }
//   A failure gets OCI's own code where OCI has one, and build-cache/v1's
//   where only that names it. Codes used here:
//     - BLOB_UNKNOWN          - blob digest not in BlobStore
//     - BLOB_UPLOAD_UNKNOWN   - the repository has no such upload
//     - BLOB_UPLOAD_INVALID   - another request began to write the upload after this one did (409), or the body
//                               does not go where what the upload holds ends, or says where in no way we read (416)
//     - BLOB_TOO_LARGE        - a body, or what an upload would hold with it, over its cap (413; build-cache/v1's)
//     - DIGEST_INVALID        - client-claimed digest disagrees with bytes (Phase 2)
//     - SIZE_INVALID          - the range a body says it is holds more or fewer bytes than it (400)
//     - MANIFEST_UNKNOWN      - manifest digest / tag not resolvable
//     - MANIFEST_INVALID      - manifest no JSON object, no JSON media type named for it, or a content named by no digest (Phase 2)
//     - MANIFEST_BLOB_UNKNOWN - manifest names a content its repository does not hold; one error each (400)
//     - NAME_INVALID          - repo name failed validation
//     - NAME_UNKNOWN          - repo has no tags
//     - DENIED                - request was denied (auth failure on a write)
//     - UNSUPPORTED           - method/path under /v2 we don't implement yet

import { claimMatcher, type EdgeRoute } from "../router.ts";
import { FIXED_MOUNTS, OCI_REGISTRY_PATHS } from "../manifest/route-claims.ts";
import type { Env } from "../types.ts";
import { type Digest, asDigest, isDigest } from "../storage/types.ts";
import { type DigestAlgorithm, algorithmOf, digestBytes } from "../storage/canonical.ts";
import { BLOB_PART_SIZE, type BlobPart, chunksOf } from "../storage/workerd.ts";
import type { Appended, Committed, UploadRefusal, UploadWrite } from "../storage/blob-uploads.ts";
import type { NamedContent } from "../storage/registry-membership.ts";
import { gateAndVerify } from "./lease-middleware.ts";
import { receiptedAnswer, type ReceiptingGateway } from "./receipt-emitter.ts";
import { scopeOf } from "./lease-scope.ts";
import { boundedBody } from "../wire/bounded-body.ts";
import { askedBytes, type ByteSpan } from "../wire/byte-range.ts";
import { digestTag, namesTag } from "../wire/entity-tag.ts";
import { digestNamed, pushedManifest, unrecordedManifestType } from "./oci-manifest.ts";
import { logEvent } from "../obs/log.ts";
import { receiptKeyLedger, type TrustStore, trustStoreStub } from "../trust-store.ts";
import { type BlobStore, blobStoreStub } from "../blob-store.ts";

// ── URLPatterns (built once per instance) ─────────────────────────────────
//
// Web Platform standard, workerd-native, no regex. Each pattern matches
// exactly one endpoint shape. `:name+` allows multi-segment repo names
// (e.g. `cloister/router`); the OCI spec lets a repo path span several
// segments separated by `/`. URLPattern binds `:name` to the longest
// run that still lets the literal-suffix segments match — verified by
// the unit tests in test/routes/oci-registry.test.ts.

const PATTERN_VERSION  = new URLPattern({ pathname: OCI_REGISTRY_PATHS.version });
// Some clients (older docker) request `/v2` without the trailing slash.
// The spec mandates `/v2/`, but we serve both to be forgiving.
const PATTERN_VERSION_NO_SLASH = new URLPattern({ pathname: OCI_REGISTRY_PATHS.versionBare });
const PATTERN_CATALOG  = new URLPattern({ pathname: OCI_REGISTRY_PATHS.catalog });
const PATTERN_TAGS     = new URLPattern({ pathname: OCI_REGISTRY_PATHS.tags });
const PATTERN_MANIFEST = new URLPattern({ pathname: OCI_REGISTRY_PATHS.manifest });
const PATTERN_BLOB     = new URLPattern({ pathname: OCI_REGISTRY_PATHS.blob });
// Phase 2 upload-session paths. The trailing-slash variant is what
// `docker push` + `oras push` use to BEGIN an upload; the `:uuid`
// variant is what subsequent PATCH/PUT requests target. URLPattern
// disambiguates: `/v2/foo/blobs/uploads/` (literal trailing slash)
// matches PATTERN_UPLOAD_BEGIN; `/v2/foo/blobs/uploads/abc-123`
// matches PATTERN_UPLOAD_SESSION.
const PATTERN_UPLOAD_BEGIN   = new URLPattern({ pathname: OCI_REGISTRY_PATHS.uploadBegin });
const PATTERN_UPLOAD_SESSION = new URLPattern({ pathname: OCI_REGISTRY_PATHS.uploadSession });

// ── Constants ─────────────────────────────────────────────────────────────

/** Required handshake header - every response carries it. */
const API_VERSION_HEADER = "Docker-Distribution-API-Version";
const API_VERSION_VALUE  = "registry/2.0";

/** What a blob is served as: the registry knows it by its digest alone. */
const BLOB_MEDIA_TYPE = "application/octet-stream";

/**
 * Repo-name validator. OCI spec § "Repository name" grammar:
 *   [a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*)*
 * We use a permissive subset (lowercase alphanumeric + `_`, `-`, `.`,
 * `/`) - strictly tighter than what the spec rejects but everything
 * `docker pull` produces. Path-traversal and shell-metachars are barred.
 */
const REPO_NAME_RE = /^[a-z0-9][a-z0-9._/-]{0,254}$/;

/** Tag validator - OCI spec § "Tags" grammar (lightened). */
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

// ── Public route ──────────────────────────────────────────────────────────

/**
 * Default upper bound on a blob: on a push's body, and on what an upload
 * holds of all its requests' bodies. 256 MiB — chosen so that
 * realistic mache `.db` chunks and OCI image layers fit comfortably,
 * while a single push cannot exhaust workerd's per-isolate heap budget.
 * Override per-instance via `new OciRegistryRoute({ gateway, maxBlobBytes })`
 * or per-deployment via the bundle manifest once the env-binding
 * surface lands.
 *
 * Adversarial review of cloister-667ea6 (dos-resilience-auditor)
 * flagged the unbounded `arrayBuffer()` calls on every push verb as
 * a cross-tenant memory-exhaustion vector — the cap closes that. A
 * push's body is read once, before the gate, and no more of it than the
 * cap (`boundedBody`, ADR-0053, amended 2026-12-22).
 */
export const DEFAULT_MAX_BLOB_BYTES = 256 * 1024 * 1024;

/**
 * The most a manifest holds, where the cap on a blob is no less: the size
 * build-cache/v1 asks a provider to support
 * (leyline-schema-spec/build-cache/v1/wire/manifest-shape.md). A manifest is
 * stored in one call, which carries at most 32 MiB (ADR-0053, amended
 * 2026-12-25).
 */
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

/**
 * How many of the contents a manifest names one call asks the trust store
 * about. The store answers a call in one step, and answers every lease's too,
 * so a manifest that names a hundred thousand is asked about in parts.
 */
export const NAMED_PER_CALL = 1000;

/**
 * How many errors a refused manifest's answer holds, one for each content its
 * repository does not hold. Each says how many there are, so an answer that
 * stops short of them all says so.
 */
export const MAX_UNKNOWN_NAMED = 100;

export interface OciRegistryRouteOptions {
  /** What the gateway declares of the certificates its lease check accepts, and of the actor its receipts name. */
  gateway: ReceiptingGateway;
  /** The most a blob holds, in bytes. Defaults to DEFAULT_MAX_BLOB_BYTES. */
  maxBlobBytes?: number;
}

export class OciRegistryRoute implements EdgeRoute {
  private readonly maxBlobBytes: number;

  private readonly gateway: ReceiptingGateway;

  constructor(options: OciRegistryRouteOptions) {
    this.gateway = options.gateway;
    this.maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
  }

  /**
   * The body of a push, read once and before the gate: the lease verifies
   * its bytes as they arrived (interlace-spec 0.1.0 §3.2), and the handler
   * stores those same bytes. No more of it than the cap is read: a
   * Content-Length that declares more is refused before a byte is read, and
   * a body that sends more is refused once it has (`boundedBody`), so the
   * isolate never holds a body over the cap. Returns the bytes, or a 413.
   */
  private async readPush(request: Request, maxBytes: number): Promise<Uint8Array | Response> {
    const read = await boundedBody(request, maxBytes);
    if (read.kind === "read") return read.bytes;
    return ociError(413, "BLOB_TOO_LARGE", `body exceeds ${maxBytes} bytes`);
  }

  /**
   * What the store is told of a request's writing of an upload: whose it is,
   * which request, how much it brings, and where it says that goes (`begins`,
   * null where it does not say).
   */
  private uploadWrite(name: string, uuid: string, body: Uint8Array, begins: number | null): UploadWrite {
    return {
      upload:   uuid,
      repo:     name,
      writer:   crypto.randomUUID(),
      length:   body.byteLength,
      begins,
      maxBytes: this.maxBlobBytes,
    };
  }

  // What a repository holds is read by GET or HEAD. A push is a POST (an
  // upload begins), requests of the upload, and the PUT of a manifest, whose
  // path a read shares: handle() picks the branch by the method.
  readonly claims = FIXED_MOUNTS.ociRegistry.claims;
  readonly match = claimMatcher(this.claims);

  async handle(request: Request, env: Env): Promise<Response> {
    const url    = request.url;
    const method = request.method;

    // ── Phase 2 push dispatch ────────────────────────────────────────────
    //
    // Handled before the read-path matrix so the GET handlers below stay
    // method-untouched. Each push handler reads its body, bounded
    // (`readPush`), and runs behind the lease gate (`gatedPush`), which
    // verifies the lease over those bytes and signs the push's answer.
    if (method === "POST" && PATTERN_UPLOAD_BEGIN.test(url)) {
      return this.handleUploadBegin(request, env);
    }
    if (PATTERN_UPLOAD_SESSION.test(url)) {
      return this.handleUpload(request, env);
    }
    if (method === "PUT" && PATTERN_MANIFEST.test(url)) {
      return this.handleManifestPut(request, env);
    }

    // ── /v2/ - version handshake ─────────────────────────────────────────
    if (PATTERN_VERSION.test(url) || PATTERN_VERSION_NO_SLASH.test(url)) {
      return new Response("{}", {
        status: 200,
        headers: {
          "content-type":          "application/json; charset=utf-8",
          [API_VERSION_HEADER]:    API_VERSION_VALUE,
        },
      });
    }

    // ── /v2/_catalog ─────────────────────────────────────────────────────
    if (PATTERN_CATALOG.test(url)) {
      const trust = trustStoreStub(env);
      const repos = await trust.listRegistryRepos();
      return jsonResponse({ repositories: repos });
    }

    // ── /v2/<name>/tags/list ─────────────────────────────────────────────
    {
      const m = PATTERN_TAGS.exec(url);
      if (m) {
        const name = m.pathname.groups.name ?? "";
        if (!REPO_NAME_RE.test(name)) {
          return ociError(400, "NAME_INVALID", `invalid repository name: ${name}`);
        }
        const trust = trustStoreStub(env);
        const tags  = await trust.listRegistryTagsForRepo(name);
        if (tags.length === 0) {
          return ociError(404, "NAME_UNKNOWN", `repository name not known: ${name}`);
        }
        return jsonResponse({ name, tags });
      }
    }

    // ── /v2/<name>/manifests/<reference> ─────────────────────────────────
    {
      const m = PATTERN_MANIFEST.exec(url);
      if (m) {
        const name      = m.pathname.groups.name      ?? "";
        const reference = m.pathname.groups.reference ?? "";
        if (!REPO_NAME_RE.test(name)) {
          return ociError(400, "NAME_INVALID", `invalid repository name: ${name}`);
        }

        // Resolve reference -> manifest digest. Two cases:
        //  1. reference is "sha256:<hex>" - pass straight to BlobStore.
        //  2. reference is a tag - look it up in the tag index.
        let manifestDigest: Digest | null = null;
        if (reference.startsWith("sha256:")) {
          const hex = reference.slice("sha256:".length);
          if (!isDigest(hex)) {
            return ociError(404, "MANIFEST_UNKNOWN", `manifest unknown: ${reference}`);
          }
          manifestDigest = asDigest(hex);
        } else {
          if (!TAG_RE.test(reference)) {
            return ociError(404, "MANIFEST_UNKNOWN", `manifest unknown: ${reference}`);
          }
          const trust = trustStoreStub(env);
          const d = await trust.getRegistryManifestDigestForTag(name, reference);
          if (!d) {
            return ociError(404, "MANIFEST_UNKNOWN", `manifest unknown: ${reference}`);
          }
          // Stored form is "sha256:<hex>"; strip prefix to address BlobStore.
          if (!d.startsWith("sha256:")) {
            return ociError(500, "UNSUPPORTED", `tag-index digest has unexpected algorithm: ${d}`);
          }
          const hex = d.slice("sha256:".length);
          if (!isDigest(hex)) {
            return ociError(500, "UNSUPPORTED", `tag-index digest malformed: ${d}`);
          }
          manifestDigest = asDigest(hex);
        }

        return readContent(request, env, { kind: "manifest", name, reference, digest: manifestDigest });
      }
    }

    // ── /v2/<name>/blobs/<digest> ────────────────────────────────────────
    {
      const m = PATTERN_BLOB.exec(url);
      if (m) {
        const name   = m.pathname.groups.name   ?? "";
        const digest = m.pathname.groups.digest ?? "";
        if (!REPO_NAME_RE.test(name)) {
          return ociError(400, "NAME_INVALID", `invalid repository name: ${name}`);
        }
        if (!digest.startsWith("sha256:")) {
          return ociError(404, "BLOB_UNKNOWN", `blob unknown: ${digest}`);
        }
        const hex = digest.slice("sha256:".length);
        if (!isDigest(hex)) {
          return ociError(404, "BLOB_UNKNOWN", `blob unknown: ${digest}`);
        }
        return readContent(request, env, { kind: "blob", name, reference: digest, digest: asDigest(hex) });
      }
    }

    // Unreachable: match() already gated. Belt-and-braces 404 in spec shape.
    return ociError(404, "UNSUPPORTED", "endpoint not implemented");
  }

  // ── Phase 2 push handlers ──────────────────────────────────────────────

  /**
   * `POST /v2/<name>/blobs/uploads/`
   *
   * Two shapes:
   *   1. Without `?digest=` — open an upload, holding the request body (if
   *      any), and return 202 Accepted with `Location:
   *      /v2/<name>/blobs/uploads/<uuid>` and `Range: 0-N`.
   *   2. With `?digest=sha256:...` — monolithic single-shot upload: the body
   *      is the whole blob. Return 201 Created with `Location:
   *      /v2/<name>/blobs/<digest>`.
   */
  private async handleUploadBegin(request: Request, env: Env): Promise<Response> {
    const m = PATTERN_UPLOAD_BEGIN.exec(request.url);
    const name = m?.pathname.groups.name ?? "";
    if (!REPO_NAME_RE.test(name)) {
      return ociError(400, "NAME_INVALID", `invalid repository name: ${name}`);
    }

    const body = await this.readPush(request, this.maxBlobBytes);
    if (body instanceof Response) return body;
    return this.gatedPush(request, env, name, body, async () => {
      const claimedDigest = new URL(request.url).searchParams.get("digest");
      const digest = claimedDigest === null ? null : digestNamed(claimedDigest);
      if (claimedDigest !== null && digest === null) {
        return ociError(400, "DIGEST_INVALID", `digest must be sha256:<64-hex>: ${claimedDigest}`);
      }

      const store = blobStoreStub(env);
      const uuid = await store.openUpload(name);
      // The upload is new, so the body begins it.
      const write = this.uploadWrite(name, uuid, body, null);
      if (digest === null) {
        // Per the spec, the body MAY contain initial bytes (rare in practice —
        // most clients send an empty POST, then one or more PATCHes).
        return body.byteLength === 0
          ? uploadAcceptedResponse(name, uuid, 0)
          : this.appendBody(env, write, body);
      }
      const answer = await this.commitBody(env, write, body, digest);
      // The client was never told of this upload, so none can come back to it.
      if (answer.status !== 201) await store.dropUpload(uuid, name);
      return answer;
    });
  }

  /**
   * `/v2/<name>/blobs/uploads/<uuid>`: a request of an upload that is open.
   *
   *   - `PATCH` adds the body to it, and answers how much has arrived.
   *   - `PUT ?digest=sha256:...` makes it, with the body as its end, the blob
   *     the client names. Some clients (older docker) ship the final chunk
   *     here rather than via a separate PATCH, and build-cache/v1's ship the
   *     whole blob. The OCI spec REQUIRES the `digest` query parameter: we
   *     reject 400 if it's absent. A refused or failed one leaves the upload
   *     as it was, so the client may send it again, with the same body or
   *     under the digest it meant.
   *   - `GET`, or `HEAD`, answers how much has arrived, for a client whose
   *     last answer did not reach it. What a request still writing has sent
   *     is not counted: the next one begins before it.
   *   - `DELETE` ends it, with what has arrived, for a client that gives it
   *     up. One no client ends goes a day after the last write to it.
   */
  private async handleUpload(request: Request, env: Env): Promise<Response> {
    const m = PATTERN_UPLOAD_SESSION.exec(request.url);
    const name = m?.pathname.groups.name ?? "";
    const uuid = m?.pathname.groups.uuid ?? "";
    if (!REPO_NAME_RE.test(name)) {
      return ociError(400, "NAME_INVALID", `invalid repository name: ${name}`);
    }

    // Only a PATCH and a PUT bring content.
    const writes = request.method === "PATCH" || request.method === "PUT";
    const body = await this.readPush(request, writes ? this.maxBlobBytes : 0);
    if (body instanceof Response) return body;
    return this.gatedPush(request, env, name, body, async () => {
      if (request.method === "DELETE") {
        return await blobStoreStub(env).dropUpload(uuid, name) ? uploadEndedResponse() : uploadUnknownResponse(uuid);
      }
      if (!writes) {
        const kept = await blobStoreStub(env).uploadKept(uuid, name);
        return kept === null ? uploadUnknownResponse(uuid) : uploadStatusResponse(name, uuid, kept);
      }

      const begins = saidStart(request.headers, body.byteLength);
      if (begins instanceof Response) return begins;
      const write = this.uploadWrite(name, uuid, body, begins);
      if (request.method === "PATCH") return this.appendBody(env, write, body);

      const claimedDigest = new URL(request.url).searchParams.get("digest");
      if (claimedDigest === null) {
        return ociError(400, "DIGEST_INVALID", "finalize PUT requires ?digest=sha256:<hex>");
      }
      const digest = digestNamed(claimedDigest);
      if (digest === null) {
        return ociError(400, "DIGEST_INVALID", `digest must be sha256:<64-hex>: ${claimedDigest}`);
      }
      return this.commitBody(env, write, body, digest);
    });
  }

  /** Add a request's body to an upload, and answer how much of it has arrived. */
  private async appendBody(env: Env, write: UploadWrite, body: Uint8Array): Promise<Response> {
    const store = blobStoreStub(env);
    const appended = await sendParts<Appended>(store, write, body, async (offset, bytes) =>
      await store.appendUpload(write, offset, bytes));
    if (appended.kind !== "appended") return uploadRefusedResponse(appended, write);
    return uploadAcceptedResponse(write.repo, write.upload, appended.size);
  }

  /**
   * Make an upload, with a request's body as its end, the blob `digest`
   * names, and record that the repository holds it (ADR-0029), so the
   * subsequent pull (or any tenant's pull of the same digest) is gated
   * correctly. Bytes first, then the row that names them, as ADR-0012 has a
   * write that crosses stores; the upload goes last, so until the row is
   * written the same request may be sent again.
   */
  private async commitBody(env: Env, write: UploadWrite, body: Uint8Array, digest: Digest): Promise<Response> {
    const store = blobStoreStub(env);
    const committed = await sendParts<Committed>(store, write, body, async (offset, bytes) =>
      await store.commitUpload(write, offset, bytes, digest));
    if (committed.kind === "mismatch") {
      return ociError(
        400,
        "DIGEST_INVALID",
        `digest mismatch: client=sha256:${digest} body matches neither sha256 nor blake3`,
      );
    }
    if (committed.kind !== "stored") return uploadRefusedResponse(committed, write);
    recordAlgorithm(committed.algorithm);
    await trustStoreStub(env).recordRegistryMembership(write.repo, digest, { kind: "blob" }, Date.now());
    await store.dropUpload(write.upload, write.repo);
    return blobCreatedResponse(write.repo, digest);
  }

  /**
   * `PUT /v2/<name>/manifests/<reference>`
   *
   * Store the manifest body in BlobStore, record what it was pushed as
   * (`pushedManifest`), and (if reference is a tag) update the tag →
   * digest mapping in TrustStore.registry_tags. If a client-provided
   * `Docker-Content-Digest` header is present, verify it against the
   * computed digest.
   *
   * A manifest that names a content the repository does not hold is refused
   * before any of that. The repository's own rows are what is asked, so the
   * refusal is the same whether another repository holds the content or none
   * does. No row is ever removed, so what is held when it is asked is held
   * when the manifest is stored.
   *
   * The `<reference>` may be either a tag or a digest. If it's a digest,
   * we just verify the body hashes to it and skip the tag write.
   */
  private async handleManifestPut(request: Request, env: Env): Promise<Response> {
    const m = PATTERN_MANIFEST.exec(request.url);
    const name      = m?.pathname.groups.name      ?? "";
    const reference = m?.pathname.groups.reference ?? "";
    if (!REPO_NAME_RE.test(name)) {
      return ociError(400, "NAME_INVALID", `invalid repository name: ${name}`);
    }

    const body = await this.readPush(request, Math.min(this.maxBlobBytes, MAX_MANIFEST_BYTES));
    if (body instanceof Response) return body;
    return this.gatedPush(request, env, name, body, async () => {
      const pushed = pushedManifest(request.headers, body);
      if (pushed.kind === "refused") return ociError(400, "MANIFEST_INVALID", pushed.reason);

      // Determine the storage key. Two reference shapes:
      //   - sha256:<hex>  → verify body matches it (SHA-256 fast path,
      //                     BLAKE3 fallback per build-cache/v1). Storage
      //                     key is the verified hex.
      //   - <tag>         → no claim to verify; storage key is the body's
      //                     real SHA-256 (OCI-native tag semantics).
      let digest: Digest;
      if (reference.startsWith("sha256:")) {
        const verified = verifiedDigest(body, reference);
        if (verified === null) {
          return ociError(
            400,
            "DIGEST_INVALID",
            `manifest digest mismatch: ref=${reference} body matches neither sha256 nor blake3`,
          );
        }
        digest = verified;
      } else {
        if (!TAG_RE.test(reference)) {
          return ociError(400, "MANIFEST_INVALID", `invalid tag: ${reference}`);
        }
        digest = await digestBytes(body);
      }

      // Cross-check the client's optional `Docker-Content-Digest` header
      // against either algorithm (`verifiedDigest`).
      const headerDigest = request.headers.get("docker-content-digest");
      if (headerDigest !== null && verifiedDigest(body, headerDigest) === null) {
        return ociError(
          400,
          "DIGEST_INVALID",
          `header digest mismatch: header=${headerDigest} body matches neither sha256 nor blake3`,
        );
      }

      const trust = trustStoreStub(env);
      const unknown = await notHeld(trust, name, pushed.names);
      if (unknown.length > 0) return unknownNamedResponse(unknown);

      // Persist bytes + tag. BlobStore.put is idempotent so re-pushing the
      // same manifest is a no-op at the blob level; the tag UPSERT replaces
      // any existing mapping for (repo, tag).
      await blobStoreStub(env).put(body, digest);
      // ADR-0029 push-record: write per-repo membership so the manifest
      // pull (this repo's, any tenant's) goes through the gate.
      await trust.recordRegistryMembership(name, digest, pushed.held, Date.now());
      if (!reference.startsWith("sha256:")) {
        await trust.upsertRegistryTag(name, reference, `sha256:${digest}`, Date.now());
      }
      return manifestCreatedResponse(name, reference, digest);
    });
  }

  /**
   * A request of a push, lease-gated: `run` runs only when the gate lets the
   * request through, and its answer carries the request's Interlace-Receipt
   * when a lease admitted it (`receiptedAnswer`; RECEIPTS.md §2.6: every 2xx
   * authenticated answer emits one). A refused request is answered with a
   * 401 OCI-spec error, and `run` does not run.
   *
   * It needs `oci:write:<name>` (interlace-spec 0.2.0-draft
   * SCOPES.md §4), parallel to `disclosure:<fp>` in
   * src/routes/disclosure.ts. The `<name>` is the repository's path, whose
   * `/` a scope writes as itself: `oci:write:cloister/router`. A lease with
   * `oci:write:*` covers every repository's, for the cluster-wide push role.
   */
  private async gatedPush(
    request: Request,
    env:     Env,
    name:    string,
    body:    Uint8Array,
    run:     () => Promise<Response>,
  ): Promise<Response> {
    // ADR-0053 (cloister-220c9d): one flow owns gate → verify → verdict. The
    // gate verifies the bytes the handler read before it (`readPush`): the
    // signature covers the body as it arrived (interlace-spec 0.1.0 §3.2),
    // and the handler stores those same bytes.
    const nowMs = Date.now();
    const verdict = await gateAndVerify(env, nowMs, {
      req:    request,
      body,
      method: "oci-write",
      need:   scopeOf("oci", ["write", name]),
      policy: this.gateway.policy,
    });
    if (verdict.kind === "reject") {
      // Collapse every failure (auth failure OR CA-unavailable) to a generic
      // 401 DENIED. The OCI spec doesn't distinguish auth failure modes; a
      // detailed message (cert expired, scope denied, etc.) would give an
      // attacker the same precise oracle disclosure.ts works to suppress.
      return ociError(401, "DENIED", "authentication required");
    }
    // `off` (dev opt-out) or `pass` → the push runs; with `off` there is no
    // lease, so its answer carries no receipt.
    const lease = verdict.kind === "pass" ? verdict.lease : undefined;
    const identity = { actor: this.gateway.actor, keys: receiptKeyLedger(env) };
    return receiptedAnswer(await run(), env, identity, lease, "oci_registry");
  }
}

// ── Reads of content ──────────────────────────────────────────────────────

/** A manifest or a blob a client reads: its repository, and the digest its reference names. */
interface ContentRead {
  readonly kind: "manifest" | "blob";
  readonly name: string;
  /** What the request calls it: a digest, or a manifest's tag. */
  readonly reference: string;
  readonly digest: Digest;
}

/** What the store holds of a content: how it is served, and its bytes, null when they were not asked for. */
interface StoredContent {
  readonly mediaType: string;
  readonly length: number;
  readonly body: BodyInit | null;
}

/**
 * The answer to a read of a manifest or a blob, by GET or by HEAD. A HEAD's
 * is its GET's without the bytes (RFC 9110 §9.3.2). A request that names the
 * content by its tag holds the bytes already, so its answer is a 304, which
 * says no more of them than their type (§13.1.2, §15.4.5): a push may change
 * what a manifest is served as and not its bytes, and a cache's copy takes
 * the type a 304 names (RFC 9111 §4.3.4).
 *
 * The repository's membership is asked first (ADR-0029). A digest it does not
 * hold and one no repository holds get the same 404, byte for byte, whatever
 * else the request says, so a client that asks across repositories learns
 * nothing of another's (threat model §9.4, ADR-0024).
 */
async function readContent(request: Request, env: Env, read: ContentRead): Promise<Response> {
  const { kind, name, reference, digest } = read;
  const unknown = (): Response =>
    ociError(404, kind === "manifest" ? "MANIFEST_UNKNOWN" : "BLOB_UNKNOWN", `${kind} unknown: ${reference}`);
  const membership = await trustStoreStub(env).getRegistryMembership(name, digest, kind);
  if (membership === null) return unknown();

  const etag = digestTag(digest);
  const held = namesTag(request.headers.get("if-none-match"), etag);
  const sendsBytes = request.method !== "HEAD" && !held;
  // A range is of a GET alone (RFC 9110 §14.2), and of a blob: a manifest is sent whole.
  if (kind === "blob" && sendsBytes && request.headers.has("range")) {
    const part = await readRange(request.headers, env, digest);
    if (part !== null) return part;
  }
  const content = await storedContent(env, digest, kind === "blob" ? BLOB_MEDIA_TYPE : membership.mediaType, sendsBytes);
  if (content === null) return unknown();

  if (held) {
    return new Response(null, {
      status: 304,
      headers: { [API_VERSION_HEADER]: API_VERSION_VALUE, etag, "content-type": content.mediaType },
    });
  }
  return new Response(content.body, { status: 200, headers: contentHeaders(kind, digest, content.mediaType, content.length) });
}

/** What an answer says of the content it sends, or sends `length` bytes of. A blob is served in part (`readRange`), and says so. */
function contentHeaders(kind: ContentRead["kind"], digest: Digest, mediaType: string, length: number): Record<string, string> {
  return {
    [API_VERSION_HEADER]:    API_VERSION_VALUE,
    etag:                    digestTag(digest),
    "content-type":          mediaType,
    "content-length":        String(length),
    "docker-content-digest": `sha256:${digest}`,
    ...(kind === "blob" ? { "accept-ranges": "bytes" } : {}),
  };
}

/**
 * The answer to a GET that asks for one range of a blob's bytes
 * (`askedBytes`): a 206 with those bytes, which are all the store is asked
 * for, or a 416 that says how long the blob is, since the range holds none of
 * it. Null when the blob is to be answered whole.
 */
async function readRange(headers: Headers, env: Env, digest: Digest): Promise<Response | null> {
  const store = blobStoreStub(env);
  const size = await store.size(digest);
  if (size === null) return null;
  const asked = askedBytes(headers, digestTag(digest), size);
  if (asked === "whole") return null;
  if (asked === "none") {
    return ociErrors(416, [{ code: "UNSUPPORTED", message: `the range holds no bytes of a blob of ${size}` }], {
      "content-range": `bytes */${size}`,
    });
  }
  const first = await store.read(digest, asked.from, asked.to);
  if (first === null) return null;
  return new Response(contentBody(store, digest, asked, first), {
    status: 206,
    headers: {
      ...contentHeaders("blob", digest, BLOB_MEDIA_TYPE, asked.to - asked.from),
      "content-range": `bytes ${asked.from}-${asked.to - 1}/${size}`,
    },
  });
}

/**
 * What the store holds under `digest`, served as `mediaType`, or null when
 * it holds nothing there. Its bytes are read when they are to be sent, and
 * otherwise the store says how many there are. A manifest whose row holds no
 * type is read whole whoever asks, for the one it names itself.
 */
async function storedContent(
  env: Env,
  digest: Digest,
  mediaType: string | null,
  withBytes: boolean,
): Promise<StoredContent | null> {
  const store = blobStoreStub(env);
  if (mediaType === null) {
    const bytes = await store.get(digest);
    if (bytes === null) return null;
    return {
      mediaType: unrecordedManifestType(bytes),
      length:    bytes.byteLength,
      body:      withBytes ? (bytes as BodyInit) : null,
    };
  }
  if (!withBytes) {
    const length = await store.size(digest);
    return length === null ? null : { mediaType, length, body: null };
  }
  const first = await store.read(digest, 0);
  if (first === null) return null;
  return { mediaType, length: first.size, body: contentBody(store, digest, { from: 0, to: first.size }, first) };
}

/**
 * The bytes `span` names of a content, whose first part is read. Ones that
 * part holds are sent as they are. More of them are an answer that says how
 * many there are (`FixedLengthStream`: a stream's answer says no length of
 * its own), and the parts are written to it as the client takes them
 * (`writeParts`).
 */
function contentBody(store: DurableObjectStub<BlobStore>, digest: Digest, span: ByteSpan, first: BlobPart): BodyInit {
  const length = span.to - span.from;
  if (first.bytes.byteLength === length) return first.bytes as BodyInit;
  const { readable, writable } = new FixedLengthStream(length);
  void writeParts(writable.getWriter(), store, digest, span, first).catch((reason: unknown) => {
    logEvent("info", { target: "oci_registry", op: "read_blob", outcome: "client_gone", digest, err: reason });
  });
  return readable;
}

/**
 * Write the bytes `span` names of a content to their answer, whose first part
 * is read, a part at a time: each is read once the client has taken the one
 * before, so the gateway holds one, and reads no more for a client that has
 * gone. It fails where the runtime tells of one that has.
 *
 * A read that fails partway ends the answer short of its length, which is how
 * the client tells it from the whole, and is logged: the answer's status is
 * sent by then.
 */
async function writeParts(
  answer: WritableStreamDefaultWriter<Uint8Array>,
  store:  DurableObjectStub<BlobStore>,
  digest: Digest,
  span:   ByteSpan,
  first:  BlobPart,
): Promise<void> {
  let part: BlobPart | null = first;
  for (let at = span.from; ;) {
    await answer.write(part.bytes);
    at += part.bytes.byteLength;
    if (at === span.to) return await answer.close();
    try {
      part = await store.read(digest, at, span.to);
      if (part === null || part.bytes.byteLength === 0) {
        throw new Error(`the store holds nothing at byte ${at} of a blob of ${first.size}`);
      }
    } catch (error) {
      logEvent("error", { target: "oci_registry", op: "read_blob", outcome: "cut_short", digest, at, err: error });
      return await answer.abort(error);
    }
  }
}

// ── Response builders ─────────────────────────────────────────────────────

function jsonResponse(body: object): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type":       "application/json; charset=utf-8",
      [API_VERSION_HEADER]: API_VERSION_VALUE,
    },
  });
}

/** One failure, as the OCI envelope writes it. */
interface OciError {
  readonly code: string;
  readonly message: string;
  /** What a client may act on: the digest the failure is about. */
  readonly detail?: { readonly digest: string };
}

/** The answer to a request that failed in one way. */
function ociError(status: number, code: string, message: string): Response {
  return ociErrors(status, [{ code, message }]);
}

/**
 * OCI-spec error envelope. The shape is non-negotiable - `docker pull`
 * inspects `errors[].code` to decide whether to retry, fall back, or
 * surface a clear message.
 */
function ociErrors(status: number, errors: readonly OciError[], headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ errors }), {
    status,
    headers: {
      ...headers,
      "content-type":       "application/json; charset=utf-8",
      [API_VERSION_HEADER]: API_VERSION_VALUE,
    },
  });
}

// ── Phase 2 response builders ─────────────────────────────────────────────

/**
 * What a client is told of an upload it may go on with. The spec requires:
 *   Location: /v2/<name>/blobs/uploads/<uuid>
 *   Range:    0-<bytes-written>           (closed range, inclusive)
 *   Docker-Upload-UUID: <uuid>            (legacy header; docker push reads it)
 *
 * `Range` reports the bytes already written, so the client knows where
 * to start the next PATCH. Empty upload → "0-0" per common practice
 * (some clients want a Range even on an empty upload).
 */
function uploadHeaders(name: string, uuid: string, size: number): Record<string, string> {
  // Range is inclusive; for an empty upload we emit "0-0" rather than
  // a degenerate "0--1" — matches what go-containerregistry/registry/v2
  // returns on a freshly-opened upload.
  const rangeEnd = size === 0 ? 0 : size - 1;
  return {
    "location":           `/v2/${name}/blobs/uploads/${uuid}`,
    "range":              `0-${rangeEnd}`,
    "docker-upload-uuid": uuid,
    [API_VERSION_HEADER]: API_VERSION_VALUE,
  };
}

/** `202 Accepted` for an upload that is opened, or has taken a request's body. */
function uploadAcceptedResponse(name: string, uuid: string, size: number): Response {
  return new Response(null, { status: 202, headers: { ...uploadHeaders(name, uuid, size), "content-length": "0" } });
}

/** `204 No Content`: how much of an upload has arrived, for a client that asks. */
function uploadStatusResponse(name: string, uuid: string, size: number): Response {
  return new Response(null, { status: 204, headers: uploadHeaders(name, uuid, size) });
}

/** `204 No Content`: the upload the client gave up is no more. */
function uploadEndedResponse(): Response {
  return new Response(null, { status: 204, headers: { [API_VERSION_HEADER]: API_VERSION_VALUE } });
}

/** The answer to a request of an upload the repository does not have. */
function uploadUnknownResponse(uuid: string): Response {
  return ociError(404, "BLOB_UPLOAD_UNKNOWN", `upload not found: ${uuid}`);
}

/** The answer to a request whose body an upload did not take. */
function uploadRefusedResponse(refusal: UploadRefusal, write: UploadWrite): Response {
  switch (refusal.kind) {
    case "unknown":
      return uploadUnknownResponse(write.upload);
    case "superseded":
      return ociError(409, "BLOB_UPLOAD_INVALID", `another request is writing upload ${write.upload}`);
    case "misplaced":
      // The client goes on from where the answer says, with no need to ask.
      return ociErrors(416, [{
        code:    "BLOB_UPLOAD_INVALID",
        message: `upload ${write.upload} holds ${refusal.size} bytes, so what follows begins at ${refusal.size}, not ${write.begins}`,
      }], uploadHeaders(write.repo, write.upload, refusal.size));
    case "over":
      return ociError(413, "BLOB_TOO_LARGE", `upload exceeds ${write.maxBytes} bytes`);
  }
}

/** The answer to a manifest that names the contents `unknown`, which its repository does not hold. */
function unknownNamedResponse(unknown: readonly NamedContent[]): Response {
  return ociErrors(400, unknown.slice(0, MAX_UNKNOWN_NAMED).map(({ digest, kinds }, i) => ({
    code:    "MANIFEST_BLOB_UNKNOWN",
    message: `the manifest names sha256:${digest}, which this repository does not hold as a ${kinds.join(" or a ")} (${i + 1} of ${unknown.length})`,
    detail:  { digest: `sha256:${digest}` },
  })));
}

/**
 * `201 Created` for a finalized blob upload.
 *
 *   Location: /v2/<name>/blobs/<digest>
 *   Docker-Content-Digest: sha256:<hex>
 */
function blobCreatedResponse(name: string, digest: Digest): Response {
  return new Response(null, {
    status: 201,
    headers: {
      "location":              `/v2/${name}/blobs/sha256:${digest}`,
      "docker-content-digest": `sha256:${digest}`,
      "content-length":        "0",
      [API_VERSION_HEADER]:    API_VERSION_VALUE,
    },
  });
}

/**
 * `201 Created` for a stored manifest. The Location echoes the
 * reference the client used (tag or digest); the Docker-Content-Digest
 * always echoes the computed digest so the client can address the
 * manifest by content even if it was pushed by tag.
 */
function manifestCreatedResponse(name: string, reference: string, digest: Digest): Response {
  return new Response(null, {
    status: 201,
    headers: {
      "location":              `/v2/${name}/manifests/${reference}`,
      "docker-content-digest": `sha256:${digest}`,
      "content-length":        "0",
      [API_VERSION_HEADER]:    API_VERSION_VALUE,
    },
  });
}

// ── Phase 2 helpers ───────────────────────────────────────────────────────

/**
 * Where in its upload a request says its body goes: the first of the bytes its
 * `Content-Range` names, or null when it sends none. The registry's API writes
 * the header `<first>-<last>`, both counted in the upload, which is a use of
 * its own: HTTP's has a unit and a total (RFC 9110 §14.4). Or the refusal of
 * one that is written any other way, or is not as long as the body.
 */
function saidStart(headers: Headers, length: number): number | null | Response {
  const said = headers.get("content-range");
  if (said === null) return null;
  const range = /^([0-9]+)-([0-9]+)$/.exec(said);
  if (range === null) {
    return ociError(416, "BLOB_UPLOAD_INVALID", "Content-Range is not <first>-<last>, the bytes of the upload the body is");
  }
  const [first, last] = [Number(range[1]), Number(range[2])];
  if (last - first + 1 !== length) {
    return ociError(400, "SIZE_INVALID", `Content-Range names bytes ${said}, and the body holds ${length}`);
  }
  return first;
}

/**
 * Send a request's body to its upload in parts of at most BLOB_PART_SIZE, in
 * order: `last` takes the one that ends the body, and the first refusal ends
 * the sending. Each part is a copy, since a view crosses a call to a Durable
 * Object as the whole buffer it is a view of.
 */
async function sendParts<Done>(
  store: DurableObjectStub<BlobStore>,
  write: UploadWrite,
  body: Uint8Array,
  last: (offset: number, bytes: Uint8Array) => Promise<Done>,
): Promise<Done | UploadRefusal> {
  let offset = 0;
  for (; body.byteLength - offset > BLOB_PART_SIZE; offset += BLOB_PART_SIZE) {
    const appended = await store.appendUpload(write, offset, body.slice(offset, offset + BLOB_PART_SIZE));
    if (appended.kind !== "appended") return appended;
  }
  return last(offset, body.slice(offset));
}

/** Those of the contents a manifest names that `repo` does not hold, in the manifest's order. */
async function notHeld(
  trust: DurableObjectStub<TrustStore>,
  repo:  string,
  named: readonly NamedContent[],
): Promise<NamedContent[]> {
  const unknown: NamedContent[] = [];
  for (let at = 0; at < named.length; at += NAMED_PER_CALL) {
    unknown.push(...await trust.listRegistryNotHeld(repo, named.slice(at, at + NAMED_PER_CALL)));
  }
  return unknown;
}

/** The digest a client claims a manifest by, or null when it names other bytes than the manifest's, or none. */
function verifiedDigest(body: Uint8Array, claimedDigest: string): Digest | null {
  const digest = digestNamed(claimedDigest);
  const algorithm = digest === null ? null : algorithmOf(digest, chunksOf(body));
  if (algorithm === null) return null;
  recordAlgorithm(algorithm);
  return digest;
}

/** Record which algorithm a client's digest named its bytes by, where that is not the one it wrote. */
function recordAlgorithm(algorithm: DigestAlgorithm): void {
  if (algorithm === "blake3") {
    // The `sha256:` prefix is the build-cache/v1 wire convention, but these
    // bytes are BLAKE3 — the label asserts an algorithm they did not come
    // from. Accepting is deliberate (the wire spec requires it); accepting
    // SILENTLY is not. Only the check knows which one actually matched
    // (`algorithmOf`), and it used to discard that fact — returning an
    // identical shape either way.
    //
    // Nothing downstream could then distinguish "BLAKE3 wearing a sha256:
    // label" from "genuine SHA-256", which is threat-model §13.2's failure
    // mode: the absence of a record is indistinguishable from the absence of
    // the condition. Recording it is strictly weaker than rejecting it, and
    // is the first increment of ADR-0056 — present-and-recorded before
    // present-and-enforced. cloister-24c13a.
    logEvent("warn", {
      target: "oci_registry",
      op: "verify_claimed_digest",
      outcome: "algorithm_mismatch",
      claimedAlgorithm: "sha256",
      actualAlgorithm: "blake3",
      detail:
        "build-cache/v1 reuses the sha256: prefix for BLAKE3 hex; accepted under the documented "
        + "'key is SHA-256 OR BLAKE3' union invariant, per ADR-0056",
    });
  }
}
