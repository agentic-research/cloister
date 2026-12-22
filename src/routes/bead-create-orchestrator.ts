// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Cross-DO `bead_create` orchestrator — production load-bearing path for
// the §13.2 "silence is evidence" invariant on state-boundary writes
// (cloister-492c08).
//
// Per ADR-0012's content-addressed handoff, a state-mutating tools/call
// like `bead_create` does NOT run as a single intra-DO INSERT. The
// production sequence is:
//
//   0. Read the call's arguments by bead_create's schema, the one its
//      `tools/list` entry is generated from (`toolArguments`). A call it
//      refuses is refused here, -32602, and nothing is written.
//   1. Build canonical `bead/v1` bytes from the arguments, a pre-allocated
//      id, and timestamps.
//   2. `BlobStore.put(bytes) → digest`   — idempotent CAS per ADR-0003.
//   3. `BeadStore.writeBead(bead, digest)` — per-repo DO write, ACID: the
//      row is the bead step 1 hashed, every field of it, so the digest
//      recomputed from the row is the one the attestation names.
//   4. `TrustStore.applyAttestation({contentHash: digest, peerFp, scope,
//                                    cert, sig, prevSelfRef, prevPeerRef,
//                                    nowMs})`
//                                         — singleton DO write, ACID.
//   5. On failure of step 4: `TrustStore.enqueuePendingAttestation(...)`
//      so the retry queue can drain it. Per cloister-c6d378's
//      `pending_attestations` design + cloister-fff647's drain RPC.
//
// The bead row in BeadStore stays committed even if step 4 falls into the
// retry queue. From the caller's perspective `bead_create` returns SUCCESS;
// the attestation is best-effort durable via the retry pump.
//
// ## Why this lives in `src/routes/` and not `src/manifest/backends/`
//
// `bead_create` is the ONE bead method that takes the cross-DO path.
// `bead_search`, `bead_list`, `bead_get`, `bead_close`, `bead_comment`,
// `bead_update` are intra-DO single-statement writes per the §13.4 audit
// — they don't participate in the cross-DO state-boundary contract. Rather
// than thread the orchestrator through `DurableObjectToolBackend.invoke`
// (which would require a per-method discriminator + complicate the generic
// backend), the `McpEdgeRoute.callTool` happy path is intercepted ONLY for
// `bead_create` and routed here. Every other tool flows through the
// existing generic backend unchanged.
//
// ## Lease pass-through (cloister-492c08 / option A)
//
// The lease middleware (`src/routes/lease-middleware.ts`) verifies the
// cert + sig + scope but discards them after the lease counter advance.
// The orchestrator needs all three to write a meaningful attestation
// row. To avoid widening backend signatures across every kind, the
// `McpEdgeRoute.handlePost` flow attaches the verified `VerifiedLease`
// + cert DER + request sig to a `BeadCreateContext` and passes it
// explicitly when dispatching `bead_create`. (Threading via
// `request.cf` is the workerd-native way; we use a typed sidecar
// argument because the dispatch path is already a function call.)
//
// ## Failure semantics
//
//   - The arguments are not the schema's → refused (-32602) before step 1;
//     nothing is written.
//   - BlobStore.put throws (sentinel digest in test mode) → orchestrator
//     short-circuits; no BeadStore/TrustStore writes; bubble JsonRpcInvocationError.
//   - BeadStore.writeBead fails (it answers `ok: false`, or the call to it
//     throws) → orchestrator short-circuits; bubble JsonRpcInvocationError
//     (-32603); no TrustStore write.
//     The BlobStore put already landed (idempotent CAS); a retry produces
//     the same digest. Per §13.4 invariant: "BeadStore failure short-
//     circuits before TrustStore is touched."
//   - TrustStore.applyAttestation throws OR returns ok=false → orchestrator
//     enqueues `pending_attestations` and returns SUCCESS to the caller.
//     The bead row stays committed. Retry pump drains the queue.

import type { Env, JsonRpcResponse, Bead, BeadPriority, BeadState } from "../types.ts";
import { addressed } from "../core-env.ts";
import {
  INTERNAL_ERROR,
  JsonRpcInvocationError,
  boundedUpstreamText,
  isTextBlock,
  textOf,
  upstreamHttpRefusal,
  upstreamRpcRefusal,
  upstreamToolResult,
} from "../backends.ts";
import { beadCanonicalBytesV1 } from "../storage/bead-canonical.ts";
import type { Digest } from "../storage/types.ts";
import { BLOB_PUT_FAULT_DIGEST, blobStoreStub } from "../blob-store.ts";
import { beadStoreStub, type WriteBeadResult } from "../beads.ts";
import { trustStoreStub } from "../trust-store.ts";
import { toolArguments } from "../tool-schemas/arguments.ts";
import type { ArgsOf } from "../tool-schemas/index.ts";
import { logEvent } from "../obs/log.ts";
import { hexEncode } from "../wire/hex.ts";
import { declaredOrigin, serializeOrigins, unionOrigins } from "../wire/origin.ts";

/**
 * Lease + cert material passed from the verified lease envelope to the
 * orchestrator. The middleware extracted these; the dispatcher relays
 * them; the orchestrator uses them to populate the attestation row.
 *
 * `cert` is the raw DER bytes of the caller's cert (the one whose chain
 * was verified). `sig` is the Ed25519 signature over the canonical
 * request bytes (already verified). `scope` is the cert's claimed scope
 * (after the middleware's `scopeAllows` check). `peerFp` is the
 * fingerprint claimed by the cert. The shape mirrors `VerifiedLease`
 * but adds the cert+sig bytes that the verifier collected on the way.
 */
// MRTR (threat model §13.12 / cloister-db14c3): this orchestration must
// never return `input_required` from inside itself. If cloister ever
// interrupts a bead_create for client input, it interrupts BEFORE step 1 or
// not at all — a mid-orchestration interrupt re-enters a partially-completed
// four-step handoff on retry, and steps 3-4 (TrustStore attestation write,
// pending enqueue) are not idempotent the way step 2's CAS put is.
// Interrupting before step 1 costs nothing: no state has been written.

export interface BeadCreateContext {
  peerFp: string;
  scope:  string;
  certDer: Uint8Array;
  sig:    Uint8Array;
}

/**
 * Generate a stable bead id BEFORE BlobStore.put so the canonical bytes
 * (which include `id`) can be hashed once and re-hashed identically on
 * retry. We use the same shape `BeadStore.generateId` uses internally;
 * the orchestrator is the new authoritative id source for orchestrated
 * writes. (Direct intra-DO callers — tests, future internal probes —
 * still get a DO-generated id when they don't supply one.)
 */
function generateBeadId(): string {
  return hexEncode(crypto.getRandomValues(new Uint8Array(4)));
}

/**
 * Build the deterministic canonical-bytes input for `bead_create`. The
 * orchestrator pins:
 *
 *   - id           — pre-allocated; deterministic across retries (same
 *                    id → same canonical bytes → same digest)
 *   - state        — always "open" at create time
 *   - labels       — sorted before hashing (see beadCanonicalBytesV1)
 *   - created_at   — `nowMs` rendered as an ISO-string-equivalent in
 *                    SQLite's `datetime('now')` format. Pinning this on
 *                    the orchestrator side keeps the digest deterministic
 *                    even if the DO's `datetime('now')` differs by a few ms
 *                    on a retry.
 *   - updated_at   — equal to `created_at` at create time
 *
 * The `nowMs` parameter is `Date.now()` from the calling context, rendered
 * as SQLite writes `datetime('now')`, `YYYY-MM-DD HH:MM:SS` (UTC), the form
 * of every other row's timestamps. The row BeadStore writes is this bead,
 * its timestamps included (`BeadStore.writeBead`), not stamped by the
 * store's own clock: a third party recomputing `digest(canonical(bead))`
 * from the row alone must get the value the attestation references, and
 * two clocks agree only within a second.
 */
function formatSqliteUtcNow(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
         `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function buildBead(args: {
  id:          string;
  title:       string;
  description: string;
  priority:    BeadPriority;
  labels:      string[];
  created_by?: string;
  repo:        string;
  nowMs:       number;
}): Bead {
  const ts = formatSqliteUtcNow(args.nowMs);
  return {
    id:          args.id,
    title:       args.title,
    description: args.description,
    state:       "open" as BeadState,
    priority:    args.priority,
    labels:      args.labels,
    created_at:  ts,
    updated_at:  ts,
    created_by:  args.created_by,
    repo:        args.repo,
  };
}

/**
 * Run the full ADR-0012 handoff for `bead_create`. Inputs come from the
 * MCP tools/call argument bag + the verified-lease context.
 *
 * Returns the bead summary the JSON-RPC caller expects (id + state +
 * content_hash). Throws `JsonRpcInvocationError` on BlobStore / BeadStore
 * failure (those short-circuit the pipeline; the caller cannot proceed).
 * A TrustStore failure does NOT throw — the attestation is enqueued for
 * retry and the bead row stays committed; eventual consistency.
 */
/**
 * The CONTENT origin set for a bead_create (ADR-0065 phase 1).
 *
 * Exported and standalone because the first cut was inline, and being inline is
 * why the defect shipped: the unit tests exercised `deriveConfidence` directly
 * and asserted that an EMPTY origin set derives origin-unknown — true, and
 * irrelevant, because this path never produced an empty set. The function was
 * tested; the path was not. Making the path a function is the structural half of
 * the fix, and `scripts/test/…`/`test/wire/origin.test.ts` now drive THIS.
 *
 * Content origins only. The submitter is NOT included — it is a fact about an
 * actor, it lives in `peer_fingerprint` + `cert` on the same row, and unioning
 * it here inverted the incentive the design exists to create:
 *
 *   declared nothing            -> origin-attested   (silence rewarded)
 *   declared an untrusted source -> origin-asserted  (honesty punished)
 *
 * Every declared source is attributed to the DECLARING PEER, never to cloister:
 * cloister cannot check the claim, so the peer is accountable for it and cloister
 * only for having identified the peer. A caller therefore cannot reach
 * origin-attested by declaring anything at all — that requires an origin cloister
 * minted because it performed the fetch, which is phase 2.
 *
 * The declaration is the one bead_create's schema read (`toolArguments`):
 * each origin a string of at least one character and at most
 * `MAX_ORIGIN_URI_LENGTH`, and at most `MAX_DECLARED_ORIGINS` of them
 * (threat model §21.5). A declaration the schema refuses is refused with the
 * call, whole: none is dropped and none is cut.
 */
export function buildContentOrigins(
  args: ArgsOf<"bead_create">,
  peerFp: string,
): ReturnType<typeof unionOrigins> {
  return unionOrigins((args.origins ?? []).map((uri) => declaredOrigin(uri, peerFp)));
}

export async function runBeadCreateOrchestrator(args: {
  toolArgs:   unknown;
  env:        Env;
  context:    BeadCreateContext;
  nowMs:      number;
}): Promise<{ id: string; title: string; state: BeadState; content_hash: Digest }> {
  // ── Step 0: the call's arguments, as bead_create's schema reads them. One
  //           it refuses is refused here (-32602), before anything is
  //           written; `repo` is one of them, and names the bead's store.
  const a = toolArguments("bead_create", args.toolArgs);
  const origins = buildContentOrigins(a, args.context.peerFp);
  const bead = buildBead({
    id:          generateBeadId(),
    title:       a.title,
    description: a.description ?? "",
    // The schema holds a priority to an integer from 0 to 4.
    priority:    (a.priority ?? 0) as BeadPriority,
    labels:      [...(a.labels ?? [])],
    created_by:  a.created_by,
    repo:        a.repo,
    nowMs:       args.nowMs,
  });

  // ── Step 1: BlobStore.put — idempotent CAS. Same canonical bytes →
  //           same digest; retry-safe.
  const canonicalBytes = beadCanonicalBytesV1(bead);
  const blobStore = blobStoreStub(args.env);
  let digest: Digest;
  try {
    digest = await blobStore.put(canonicalBytes);
  } catch (err) {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `bead_create: BlobStore.put failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // Fault-injection sentinel (test mode only). In production the sentinel
  // is never emitted by BlobStore.put; the check is inert. See
  // BLOB_PUT_FAULT_DIGEST header in src/blob-store.ts.
  if (digest === BLOB_PUT_FAULT_DIGEST) {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      "bead_create: BlobStore.put faulted (test-only sentinel)",
    );
  }

  // ── Step 2: write the bead row. Branch on BEAD_STORAGE_BACKEND
  //           (cloister-decf0d / ADR-0033 D5 amendment): default "do"
  //           uses cloister's BeadStore DurableObject (legacy path); "rsry"
  //           writes via rsry's MCP `rsry_bead_create` over ROSARY_BUNDLE,
  //           landing the row in bd-managed Dolt. Either path: the
  //           returned id flows into Step 3's bead_id-linked attestation,
  //           preserving the §13.4 audit chain across the migration.
  const backend = bedStorageBackend(args.env);
  if (backend === "do") emitBeadStoreDoDeprecationWarningOnce();
  const beadResult: { id: string; title: string; state: BeadState } =
    backend === "rsry"
      ? await createBeadViaRsry(args.env, { ...a, id: bead.id, content_hash: digest })
      : await writeBeadToBeadStore(args.env, bead, digest);

  // ── Step 3: TrustStore.applyAttestation — singleton DO. We recompute
  //           prev_self_ref from the CURRENT chain head (per the
  //           pending_attestations docstring's "no caller-provided
  //           prev_self_ref" rule). If apply fails OR throws, enqueue
  //           and continue — the bead row stays committed.
  const trustStore = trustStoreStub(args.env);
  const head = await trustStore.lastAttestationForPeer(args.context.peerFp);
  const prevSelfRef = head?.content_hash ?? null;

  let applyOk = false;
  try {
    const result = await trustStore.applyAttestation({
      peerFingerprint: args.context.peerFp,
      contentHash:     digest,
      contentType:     "bead/v1",
      scope:           args.context.scope,
      cert:            args.context.certDer,
      sig:             args.context.sig,
      origins:         serializeOrigins(origins),
      // bead_id link per cloister-c8b907 sub-bead 1. The §13.4 audit
      // chain reconstitutes via this column after BeadStore-DO is
      // deprecated; the bead row in rsry/bd lacks content_hash but the
      // join recovers it from the attestation row.
      beadId:          beadResult.id,
      prevSelfRef,
      prevPeerRef:     null,
      nowMs:           args.nowMs,
    });
    applyOk = result.ok;
  } catch (error) {
    logEvent("warn", {
      target: "bead_create", op: "apply_attestation",
      outcome: "threw_enqueuing_retry",
      peer_fp: args.context.peerFp,
      content_hash: digest,
      err: error,
    });
    applyOk = false;
  }

  if (!applyOk) {
    // ── Step 4: enqueue for retry. Best-effort durability. The caller's
    //           bead_create remains successful; the retry pump
    //           (TrustStore.drainPendingRetries via the alarm handler,
    //           or a manual sweep) will land the attestation eventually.
    try {
      await trustStore.enqueuePendingAttestation({
        peerFp:      args.context.peerFp,
        contentHash: digest,
        scope:       args.context.scope,
        cert:        args.context.certDer,
        sig:         args.context.sig,
        nowMs:       args.nowMs,
      });
    } catch (err) {
      // Enqueue itself failed — this is the GAP case the §8 audit calls
      // out. Surface as a 5xx; the caller can retry the whole bead_create,
      // which is safe because BlobStore + BeadStore are idempotent on the
      // pre-allocated id.
      //
      // Include `bead_id` in the message so operators following up on this
      // failure can run `TrustStore.attestationsForBead(bead_id)` to
      // verify the attestation didn't land (returns empty array) AND
      // identify which bead row was committed without audit. Per
      // cloister-dea77c — the bead_id link makes the §13.4 chain audit
      // queryable.
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        `bead_create: TrustStore.applyAttestation failed AND pending enqueue failed for bead ${beadResult.id} ` +
        `(content_hash=${digest}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    id:           beadResult.id,
    title:        beadResult.title,
    state:        beadResult.state,
    content_hash: digest,
  };
}

// ── cloister-decf0d: BEAD_STORAGE_BACKEND dispatch (sub-bead 2 of c8b907) ─

/**
 * Resolve the bead-storage backend from env. Unknown / empty / undefined
 * values default to "do" — the legacy BeadStore DurableObject path. Per
 * ADR-0033 D5 amendment 2026-06-24, "rsry" routes step 2 through rsry's
 * MCP `rsry_bead_create` tool, landing the row in bd-managed Dolt.
 */
export function bedStorageBackend(env: Env): "do" | "rsry" {
  const raw = (env.BEAD_STORAGE_BACKEND ?? "").trim().toLowerCase();
  return raw === "rsry" ? "rsry" : "do";
}

/**
 * One-shot deprecation log for the legacy BeadStore-DO path. Per c8b907
 * sub-bead 3 prep: operators on the default ("do") backend get a clear
 * signal that they're on the path scheduled for deletion in `cloister-f34f7b`.
 * One emit per cold-start; not per-request.
 *
 * Structured JSON so log aggregators can alert on the event without
 * needing string parsing. The `bead` field tracks the actual deletion
 * bead (sub-bead 3) so operators can subscribe to its closure to know
 * when the default flips.
 *
 * Module-level state so the cold-start guard survives across requests in
 * the same isolate. Per-isolate scope is the right granularity — log once
 * per workerd boot, not once per request.
 */
let beadStoreDoWarned = false;

function emitBeadStoreDoDeprecationWarningOnce(): void {
  if (beadStoreDoWarned) return;
  beadStoreDoWarned = true;
  // eslint-disable-next-line no-console -- intentional structured operator signal
  console.warn(JSON.stringify({
    event:        "bead_create.legacy_backend",
    backend:      "do",
    deprecation:  "cloister-f34f7b — BEAD_STORAGE_BACKEND default flips to 'rsry' in a future release",
    actionable:   "set BEAD_STORAGE_BACKEND=\"rsry\" to opt into the new backend now",
    parent_epic:  "cloister-c8b907",
    related_adr:  "ADR-0033 D5 amendment (2026-06-24)",
  }));
}

/**
 * Test-only seam: reset the deprecation-warned flag so a test can verify
 * the one-shot semantics across cases. Not exported via the production
 * route surface.
 */
export function __resetBeadStoreDoWarnedForTest(): void {
  beadStoreDoWarned = false;
}

/**
 * Legacy Step 2 — BeadStore DurableObject write, per-repo, ACID. The store
 * writes the bead step 1 hashed, as it is, with the digest, so the row is
 * what the attestation names (`BeadStore.writeBead`). Throws
 * JsonRpcInvocationError when the write fails or the store cannot be
 * reached (§13.4 short-circuit invariant — no TrustStore write if BeadStore
 * failed).
 */
async function writeBeadToBeadStore(
  env:    Env,
  bead:   Bead,
  digest: Digest,
): Promise<{ id: string; title: string; state: BeadState }> {
  let written: WriteBeadResult;
  try {
    written = await beadStoreStub(env, bead.repo).writeBead(bead, digest);
  } catch (err) {
    written = { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  if (!written.ok) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `bead_create: BeadStore.writeBead failed: ${written.message}`);
  }
  return { id: bead.id, title: bead.title, state: bead.state };
}

/**
 * cloister-decf0d sub-bead 2 — write step 2 via rsry's `rsry_bead_create`
 * MCP tool. The wire is a single `tools/call` JSON-RPC over the rosary
 * bundle's service binding (preferred) OR the URL var fallback (dev).
 *
 * The rsry bead row does NOT carry `content_hash` (rosary's `issues`
 * table predates ADR-0003 content-addressing — verified 2026-06-24 via
 * `rs/rosary/src/dolt/migrate.rs`). The audit chain reconstitutes via
 * the bead_id column on `peer_attestations` (sub-bead 1, cloister-dea77c).
 *
 * rsry's result is read as any MCP upstream's is (`upstreamToolResult`). Its
 * `isError` stops the handoff with rsry's own text, bounded, before an
 * attestation is written. The bead row is its `structuredContent`, else the
 * JSON of its one text block, re-shaped to `{id, title, state}` (ADR-0015,
 * amendment 2026-12-21).
 */
export async function createBeadViaRsry(
  env:    Env,
  params: Record<string, unknown>,
): Promise<{ id: string; title: string; state: BeadState }> {
  // The mcpProxy wire (per ADR-0033 D1): ROSARY_BUNDLE service binding
  // preferred, ROSARY_MCP_URL var fallback (dev). Mirrors mcp-proxy.ts's
  // resolution shape but inlined to avoid the orchestrator depending on
  // the backend's transport machinery. ROSARY_BUNDLE is the gateway's one
  // name for its connection to rosary (ADR-0075 §13).
  const binding = env.ROSARY_BUNDLE;
  const url     = typeof env.ROSARY_MCP_URL === "string" ? env.ROSARY_MCP_URL : "";

  const innerReq = {
    jsonrpc: "2.0" as const,
    id:      0,
    method:  "tools/call",
    params: {
      name: "rsry_bead_create",
      arguments: params,
    },
  };
  const body    = JSON.stringify(innerReq);
  const headers = { "content-type": "application/json" };

  let res: Response;
  try {
    if (binding && typeof binding.fetch === "function") {
      // Production / workerd-native: ROSARY_BUNDLE service binding, addressed
      // to the authority the gateway's host dials rosary at (ADR-0075 §18).
      res = await binding.fetch(
        new Request(addressed(env, "ROSARY_BUNDLE", "/mcp"), { method: "POST", body, headers }),
      );
    } else if (url.length > 0) {
      // Local-dev: URL var fallback to rsry MCP HTTP endpoint.
      res = await fetch(url, { method: "POST", body, headers });
    } else {
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        "bead_create rsry-mode: neither ROSARY_BUNDLE service binding nor ROSARY_MCP_URL is wired",
      );
    }
  } catch (e) {
    if (e instanceof JsonRpcInvocationError) throw e;
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `bead_create rsry-mode: rsry unreachable: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  if (!res.ok) throw await upstreamHttpRefusal("bead_create rsry-mode: rsry", res);

  const body2 = await res.json() as JsonRpcResponse;
  if (body2.error !== undefined) {
    // §13.4 short-circuit — propagate so TrustStore write doesn't happen.
    throw upstreamRpcRefusal("bead_create: rsry_bead_create", body2.error);
  }

  // rsry_bead_create's result, held to MCP's schema (`upstreamToolResult`).
  // A result whose `isError` is set is the tool's own failure: no row was
  // written, so the chain stops here, with rsry's words. Otherwise the row is
  // the tool's structured result, or, from a tool that writes none, the JSON
  // its one text block holds (MCP has a tool that writes both write the
  // second as the first's serialization).
  const result = upstreamToolResult(body2.result);
  if (result.isError === true) {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `bead_create: rsry_bead_create failed: ${boundedUpstreamText(textOf(result)) || "it wrote no text"}`,
    );
  }
  let parsed: { id?: string; title?: string; state?: BeadState };
  if (result.structuredContent !== undefined) {
    parsed = result.structuredContent as { id?: string; title?: string; state?: BeadState };
  } else {
    const texts = result.content.filter(isTextBlock);
    if (texts.length !== 1 || result.content.length !== 1) {
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        "bead_create rsry-mode: rsry's result holds no structured content and not one text block",
      );
    }
    try {
      parsed = JSON.parse(texts[0]!.text) as { id?: string; title?: string; state?: BeadState };
    } catch (e) {
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        `bead_create rsry-mode: rsry returned non-JSON tool result: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, "bead_create rsry-mode: rsry's result is not a bead row");
  }
  if (typeof parsed.id !== "string") {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      "bead_create rsry-mode: rsry response missing `id` field",
    );
  }
  return {
    id:    parsed.id,
    title: typeof parsed.title === "string" ? parsed.title : String(params.title ?? ""),
    state: parsed.state ?? ("open" as BeadState),
  };
}
