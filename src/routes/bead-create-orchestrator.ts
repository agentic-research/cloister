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
//   1. Build canonical `bead/v1` bytes from the arguments, the bead's id
//      (`newBeadId`, made here, since the bytes hold it) and timestamps.
//   2. `BlobStore.put(bytes) → digest`   — idempotent CAS per ADR-0003.
//      Two puts: the request the lease signed, whose digest the
//      attestation names as `request_hash`, so a disclosure page can carry
//      what the row's signature covers (ADR-0007, amended 2026-12-24),
//      then the bead's bytes.
//   3. `BeadStore.writeBead(bead, attestation)` — the rest of the handoff,
//      which the bead's store carries through. The attestation is the write
//      the bead is owed: it names its peer, the two digests, the lease's
//      scope, cert and sig, and its origins (`AttestationWrite`). The store
//      stages both in one transaction, gives the write to
//      `TrustStore.applyAttestation`, and then shows the bead: the bead step
//      1 hashed, every field of it, so the digest recomputed from the row is
//      the one the attestation names.
//
// So a bead the store's tools show has its attestation, in its peer's chain
// or pending, whenever this ends (ADR-0012, amended 2026-12-26).
//
// A bead another server writes, rosary's `rsry_bead_create` among them, is not
// this module's: the gateway attests the call where its route says so
// (./attested-call.ts).
//
// ## Why this lives in `src/routes/` and not `src/manifest/backends/`
//
// `bead_create` is the ONE bead tool that takes the cross-DO path. The
// store's other tools stay inside it: `bead_search` and `bead_list` read,
// and `bead_update`, `bead_close` and `bead_comment` write, each in one
// transaction, whose calls the gateway attests as it does another server's
// tool's (./attested-call.ts). Rather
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
//   - BlobStore.put throws → orchestrator short-circuits; bubble
//     JsonRpcInvocationError (-32603); no BeadStore/TrustStore writes.
//   - BeadStore.writeBead throws → bubble JsonRpcInvocationError (-32603)
//     with the store's words. A bead it did not stage is written nowhere, and
//     TrustStore was not asked. One it staged is named, and the store shows
//     it once TrustStore has its attestation.
//   - The chain does not take the attestation → TrustStore keeps the write
//     and its alarm lands it: the call returns SUCCESS.
//   - The caller leaves → the run goes on to its end (`afterAnswer`).

import type { Env, Bead, BeadPriority, BeadState } from "../types.ts";
import { INTERNAL_ERROR, JsonRpcInvocationError } from "../backends.ts";
import { beadCanonicalBytesV1 } from "../storage/bead-canonical.ts";
import type { Digest } from "../storage/types.ts";
import type { AttestationWrite } from "../storage/peer-attestations.ts";
import { blobStoreStub } from "../blob-store.ts";
import { beadStoreStub, newBeadId } from "../beads.ts";
import type { AfterAnswer } from "../router.ts";
import { toolArguments } from "../tool-schemas/arguments.ts";
import type { ArgsOf } from "../tool-schemas/index.ts";
import { declaredOrigin, serializeOrigins, unionOrigins } from "../wire/origin.ts";

/**
 * Lease + cert material passed from the verified lease envelope to the
 * orchestrator. The middleware extracted these; the dispatcher relays
 * them; the orchestrator uses them to populate the attestation row.
 *
 * `cert` is the raw DER bytes of the caller's cert (the one whose chain
 * was verified). `sig` is the Ed25519 signature over the canonical
 * request bytes (already verified), and `requestCanon` is those bytes
 * (`VerifiedLease.requestCanon`), which the attestation's row names by
 * their digest. `scope` is the cert's claimed scope
 * (after the middleware's need check, `meets`). `peerFp` is the
 * fingerprint claimed by the cert. The shape mirrors `VerifiedLease`
 * but adds the cert+sig bytes that the verifier collected on the way.
 */
// MRTR (threat model §13.12 / cloister-db14c3): this orchestration must
// never return `input_required` from inside itself. If cloister ever
// interrupts a bead_create for client input, it interrupts BEFORE step 1 or
// not at all: each run makes a bead's id of its own, so the retry of a call
// interrupted after step 1 writes another bead beside the first.
// Interrupting before step 1 costs nothing: no state has been written.

export interface BeadCreateContext {
  peerFp: string;
  scope:  string;
  certDer: Uint8Array;
  sig:    Uint8Array;
  /** The canonical request bytes `sig` signs (interlace-spec 0.1.0 §3.2). */
  requestCanon: Uint8Array;
}

/**
 * Put bytes in BlobStore and return the digest it holds them under. A put
 * that fails refuses the call (-32603), so no row is written for bytes the
 * store does not hold.
 */
async function putBlob(blobStore: ReturnType<typeof blobStoreStub>, bytes: Uint8Array): Promise<Digest> {
  try {
    return await blobStore.put(bytes);
  } catch (err) {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `bead_create: BlobStore.put failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** A time as SQLite writes `datetime('now')`: `YYYY-MM-DD HH:MM:SS`, in UTC. */
function formatSqliteUtcNow(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
         `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/**
 * Build the deterministic canonical-bytes input for `bead_create`. The
 * orchestrator pins:
 *
 *   - id           — made here, one per call (`newBeadId`), since the bytes
 *                    hold it
 *   - state        — always "open" at create time
 *   - labels       — sorted before hashing (see beadCanonicalBytesV1)
 *   - created_at   — `nowMs` rendered as an ISO-string-equivalent in
 *                    SQLite's `datetime('now')` format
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
 * The CONTENT origin set for a bead_create (ADR-0065 phase 1).
 *
 * Exported and standalone because the first cut was inline, and being inline is
 * why the defect shipped: the unit tests exercised `deriveConfidence` directly
 * and asserted that an EMPTY origin set derives origin-unknown — true, and
 * irrelevant, because this path never produced an empty set. The function was
 * tested; the path was not. Making the path a function is the structural half of
 * the fix, and `test/wire/origin.test.ts` drives THIS.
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
 * origin-attested by declaring anything at all: that takes a set whose every
 * origin an authority its reader trusts vouches for.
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

/** What a bead_create is run with: the MCP tools/call argument bag and the verified lease. */
export interface BeadCreateRun {
  toolArgs:    unknown;
  env:         Env;
  context:     BeadCreateContext;
  nowMs:       number;
  /** Where the run is kept going from, once its caller has its answer or has left. */
  afterAnswer: AfterAnswer;
}

/** The bead summary the JSON-RPC caller expects. */
export interface BeadCreated {
  id:           string;
  title:        string;
  state:        BeadState;
  content_hash: Digest;
}

/**
 * Run the full ADR-0012 handoff for `bead_create`.
 *
 * Rejects with a `JsonRpcInvocationError` for arguments the schema refuses
 * (-32602), and where a store fails (-32603; "Failure semantics" above).
 *
 * A handoff that has begun ends, though its caller has gone: the runtime
 * cancels what a request started once its caller leaves, unless the request is
 * told to wait for it.
 */
export function runBeadCreateOrchestrator(args: BeadCreateRun): Promise<BeadCreated> {
  const run = handOff(args);
  // What fails the run is its caller's to read, from the promise returned.
  args.afterAnswer.waitUntil(run.then(() => undefined, () => undefined));
  return run;
}

async function handOff(args: BeadCreateRun): Promise<BeadCreated> {
  // ── Step 0: the call's arguments, as bead_create's schema reads them. One
  //           it refuses is refused here (-32602), before anything is
  //           written; `repo` is one of them, and names the bead's store.
  const a = toolArguments("bead_create", args.toolArgs);
  const origins = buildContentOrigins(a, args.context.peerFp);
  const bead = buildBead({
    id:          newBeadId(),
    title:       a.title,
    description: a.description ?? "",
    // The schema holds a priority to an integer from 0 to 4.
    priority:    (a.priority ?? 0) as BeadPriority,
    labels:      [...(a.labels ?? [])],
    created_by:  a.created_by,
    repo:        a.repo,
    nowMs:       args.nowMs,
  });

  // ── Step 1: BlobStore.put — idempotent CAS. Same bytes → same digest;
  //           retry-safe. The request the lease signed goes first: its
  //           digest is the one the attestation's row names, and the one
  //           the call's receipt commits to (RECEIPTS.md §5), and a row
  //           never names a request the store lacks (ADR-0007, amended
  //           2026-12-24). Then the bead's canonical bytes.
  const blobStore = blobStoreStub(args.env);
  const requestHash = await putBlob(blobStore, args.context.requestCanon);
  const digest = await putBlob(blobStore, beadCanonicalBytesV1(bead));

  // The write the bead is owed, but for the bead's id, which its store adds.
  const attestation: Omit<AttestationWrite, "beadId"> = {
    peerFingerprint: args.context.peerFp,
    contentHash:     digest,
    contentType:     "bead/v1",
    scope:           args.context.scope,
    cert:            args.context.certDer,
    sig:             args.context.sig,
    requestHash,
    origins:         serializeOrigins(origins),
    prevPeerRef:     null,
    nowMs:           args.nowMs,
  };

  // ── Step 2: write the bead, and the attestation it is owed, which the
  //           bead's store hands to TrustStore before it shows the bead.
  emitBeadStoreDoDeprecationWarningOnce();
  await writeBeadToBeadStore(args.env, bead, attestation);
  return { id: bead.id, title: bead.title, state: bead.state, content_hash: digest };
}

/**
 * One-shot deprecation log for the gateway's own bead store, which goes once
 * rosary keeps every bead (ADR-0033, `cloister-f34f7b`). It says what to do
 * until then: create a bead with rosary's own tool, whose calls the gateway
 * attests where its route says so (./attested-call.ts).
 *
 * Structured JSON so log aggregators can alert on the event without
 * needing string parsing. The `deprecation` field names the bead the removal
 * lands with, so operators can subscribe to its closure.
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
    deprecation:  "cloister-f34f7b: the gateway's own bead store goes, and rosary keeps the beads",
    actionable:   "create beads with rosary's rsry_bead_create, and name it in the /mcp route's attests",
    related_adr:  "ADR-0033, amended 2026-12-27",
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
 * Step 2 — BeadStore DurableObject, per-repo. The store writes the
 * bead step 1 hashed, as it is, so the row is what the attestation names, and
 * shows it once TrustStore has the attestation (`BeadStore.writeBead`).
 * Throws JsonRpcInvocationError, with the store's words, when it does not or
 * the store cannot be reached.
 */
async function writeBeadToBeadStore(
  env:         Env,
  bead:        Bead,
  attestation: Omit<AttestationWrite, "beadId">,
): Promise<void> {
  try {
    await beadStoreStub(env, bead.repo).writeBead(bead, attestation);
  } catch (err) {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `bead_create: BeadStore.writeBead failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
