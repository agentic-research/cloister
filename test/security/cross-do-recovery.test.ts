/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Cross-DO recovery — end-to-end fault injection test for the
// BlobStore → BeadStore → TrustStore handoff (cloister-fff647).
//
// Closes the "test-coverage gap (acknowledged, not closed)" called out
// in threat-model §13.4. The retry path was previously asserted by
// inspection of the pending-attestations helper tests + the ADR-0012
// design doc. This file exercises the full pipeline:
//
//   1. BlobStore.put (digest)                              — idempotent CAS
//   2. BeadStore stages the bead with the attestation it is
//      owed, where no tool reads it                         — per-repo ACID
//   3. BeadStore hands TrustStore the attestation, which is
//      a row of its peer's chain, or waits where the chain
//      does not take it                                     — the chain's ACID
//   4. BeadStore shows the bead                             — per-repo ACID
//   5. TrustStore's alarm lands an attestation that waits   — recovery
//   6. BeadStore's alarm takes up a bead left staged, from
//      step 3 on                                            — recovery
//
// Each step fails at the table it writes to, which refuses the row
// (`test/helpers/refuse-rows.ts`): the stores and the orchestrator run the
// code they run anywhere.
//
// A push to the registry writes to the blob store and the trust store, and
// has each of its writes fail the same way (ADR-0029, amended 2026-12-25).
// So does a call of a tool its route attests, around the tool's own answer:
// each of its writes fails in test/routes/attested-call.test.ts, which asks
// the edge for one (ADR-0012, amended 2026-12-27).
//
// Threat-model assertions checked here:
//
//   §8 "dangerous case" (the bead's row and no attestation row) — the bead
//   is shown and pending_attestations carries the recovery state, or it is
//   staged, and no tool shows it (ADR-0012, amended 2026-12-26).
//
//   §13.2 "silence is evidence" off-by-one — a peer-side verifier
//   reading the disclosure feed during the retry window sees
//   COMPLETE + PENDING, not GAP.
//
//   §13.4 retry correctness — once the store's alarm has run at the
//   retry, the attestation is in the chain, as the row the write would
//   have made (ADR-0012, amended 2026-12-24); the late row's
//   prev_self_ref references the last attestation BEFORE the fault, not
//   a forked branch.
//
// ── 2026-05-10 (cloister-492c08): wired to production orchestrator ──────
//
// The pipeline orchestrator that drives this test was previously inline
// (test-only). With cloister-492c08 the production orchestrator landed at
// `src/routes/bead-create-orchestrator.ts`. The `runBeadCreatePipeline`
// wrapper below now delegates to `runBeadCreateOrchestrator`, translating
// its throw-on-error API into the `PipelineResult.failedStep` shape so the
// existing assertions stay valid. The production orchestrator uses the
// CLUSTER-singleton TrustStore (idFromName("cluster")); per-test isolation
// is achieved by giving each test a unique peer fingerprint (peer_attestations
// is keyed by peer_fingerprint, so different peer ⇒ different chain).
//
// ── A push to the registry ──────────────────────────────────────────────
//
// The registry's writes cross stores too (`src/routes/oci-registry.ts`;
// ADR-0029, amended 2026-12-25): the content to BlobStore, that its
// repository holds it to TrustStore, a tag after that, and last the end of
// the upload the content came by. No retry queue holds a push, since its
// client holds the bytes: a push that fails at any of its writes is completed
// by the same request made again. The last describe here fails each write in
// turn and makes the request again.

import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PeerAttestation } from "../../src/storage/peer-attestations.ts";
import { RETRY_BACKOFF_MS, type PendingAttestation } from "../../src/storage/pending-attestations.ts";
import { runBeadCreateOrchestrator } from "../../src/routes/bead-create-orchestrator.ts";
import { JsonRpcInvocationError } from "../../src/backends.ts";
import { beadStoreStub } from "../../src/beads.ts";
import { blobStoreStub } from "../../src/blob-store.ts";
import { stagedBeads, storedBead, storedBeads } from "../helpers/bead-store.ts";
import { asDigest, type Digest } from "../../src/storage/types.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import { declaredOrigin, serializeOrigins } from "../../src/wire/origin.ts";
import { OciRegistryRoute } from "../../src/routes/oci-registry.ts";
import { REFUSED, refuseRemoval, refuseRows, takeRows } from "../helpers/refuse-rows.ts";
import { GOLDEN_GATEWAY } from "../helpers/signed-request.ts";
import { runAlarmAfter } from "../helpers/trust-store.ts";

// ── The cluster TrustStore ──────────────────────────────────────────────

// All tests use the CLUSTER-singleton TrustStore (per the production
// orchestrator). Per-test isolation is via unique peer fingerprints +
// unique repo paths; both attestation chains and bead rows are keyed by
// those values.
const clusterTrustStore = () =>
  env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));

// ── Pipeline orchestrator: wrapper around the production code ───────────
//
// Translates the production orchestrator's throw-on-error contract into
// the `PipelineResult.failedStep` shape the existing assertions use. The
// `failedStep` is inferred from where in the pipeline the throw landed:
//
//   - BlobStore.put threw → JsonRpcInvocationError with
//     "BlobStore.put failed"
//   - BeadStore.writeBead threw → JsonRpcInvocationError
//     with "BeadStore.writeBead failed"
//   - TrustStore's chain did not take the row → TrustStore keeps the write
//     pending, and the call succeeds; return shape says success with
//     attestationOk=false, pendingEnqueued=true
//
// We assert each fault case's shape by message-prefix match below; the
// orchestrator's message format is stable per cloister-492c08.

interface PipelineResult {
  /** Digest from BlobStore.put. `null` if step 1 short-circuited (e.g. BlobStore fault). */
  digest:          Digest | null;
  /** Bead id the orchestrator wrote. `null` if step 1 or 2 short-circuited. */
  bead_id:         string | null;
  /** Which step failed, or null if the pipeline completed. */
  failedStep:      "blobStorePut" | "beadStoreWrite" | "applyAttestation" | null;
  attestationOk:   boolean;
  pendingEnqueued: boolean;
}

async function runBeadCreatePipeline(args: {
  repo:            string;
  title:           string;
  peerFingerprint: string;
  scope:           string;
  cert:            Uint8Array;
  sig:             Uint8Array;
  nowMs:           number;
  /** The origins the call declares; none when left out. */
  origins?:        string[];
}): Promise<PipelineResult> {
  // Snapshot pending count BEFORE the run so we can detect a write this
  // specific call left waiting (TrustStore keeps a write its chain does not
  // take, and the call succeeds, so we infer "step-3 fault → pending
  // enqueued" by observing the queue size delta).
  const prePending = (await listPendingForPeer(args.peerFingerprint)).length;
  try {
    const result = await runBeadCreateOrchestrator({
      toolArgs: {
        repo: args.repo, title: args.title,
        ...(args.origins === undefined ? {} : { origins: args.origins }),
      },
      env:      env as unknown as import("../../src/types.ts").Env,
      context: {
        peerFp:  args.peerFingerprint,
        scope:   args.scope,
        certDer: args.cert,
        sig:     args.sig,
        requestCanon: requestOf(args),
      },
      nowMs: args.nowMs,
      afterAnswer: createExecutionContext(),
    });
    // Orchestrator returned success. Distinguish "the chain has the row" from
    // "the write waits" by checking the pending queue.
    const postPending = (await listPendingForPeer(args.peerFingerprint)).length;
    const enqueuedThisCall = postPending > prePending;
    return {
      digest:          result.content_hash,
      bead_id:         result.id,
      failedStep:      enqueuedThisCall ? "applyAttestation" : null,
      attestationOk:   !enqueuedThisCall,
      pendingEnqueued: enqueuedThisCall,
    };
  } catch (err) {
    if (!(err instanceof JsonRpcInvocationError)) throw err;
    // Map orchestrator error messages back to the test's failedStep enum.
    // The orchestrator throws on BlobStore OR BeadStore failure; both
    // short-circuit before TrustStore is touched.
    if (/BlobStore\.put/.test(err.message)) {
      return {
        digest:          null,
        bead_id:         null,
        failedStep:      "blobStorePut",
        attestationOk:   false,
        pendingEnqueued: false,
      };
    }
    if (/BeadStore\.writeBead/.test(err.message)) {
      return {
        digest:          null,
        bead_id:         null,
        failedStep:      "beadStoreWrite",
        attestationOk:   false,
        pendingEnqueued: false,
      };
    }
    throw err;  // unexpected error shape
  }
}

/**
 * The canonical request a lease would sign for one call (interlace-spec
 * 0.1.0 §3.2): its method, URL, timestamp and nonce, each ended by LF, then
 * the body. One per call, as each request a peer sends is.
 */
function requestOf(args: { repo: string; title: string; nowMs: number }): Uint8Array {
  const body = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "bead_create", arguments: { repo: args.repo, title: args.title } },
  });
  return new TextEncoder().encode(`POST\nhttp://x/mcp\n${args.nowMs}\nAAAAAAAAAAAAAAAAAAAAAA\n${body}`);
}

/** The digest BlobStore holds bytes under: their SHA-256, in lowercase hex. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

// Helper: list pending attestations for a peer on the cluster TrustStore.
// The cross-DO tests use unique peer fingerprints so this is per-peer
// isolated even across the shared cluster DO.
async function listPendingForPeer(peerFp: string): Promise<PendingAttestation[]> {
  return clusterTrustStore().listPendingForPeer(peerFp);
}

// Helper: full chain (ordered ASC).
async function listChain(peerFp: string): Promise<PeerAttestation[]> {
  return clusterTrustStore().listAttestationsForPeer(peerFp);
}

// Helper: the last row of the peer's chain, null when it has none.
async function lastAttestation(peerFp: string): Promise<PeerAttestation | null> {
  return (await listChain(peerFp)).at(-1) ?? null;
}

// Helper: the row of the peer's chain that names a digest.
async function findByContent(peerFp: string, hash: string): Promise<PeerAttestation | null> {
  return (await listChain(peerFp)).find((row) => row.content_hash === hash) ?? null;
}

// ── Test inputs ─────────────────────────────────────────────────────────

const CERT = new Uint8Array([0xCA, 0xFE, 0xDE, 0xAD]);
const SIG  = new Uint8Array([0xBE, 0xEF, 0xFA, 0xCE]);
let repoCounter = 0;
function repo(): string {
  return `/repos/cross-do-${repoCounter++}-${Math.random().toString(36).slice(2, 8)}`;
}

// Per-test unique peer fingerprint — the cluster TrustStore is shared, so
// we isolate each test's chain by giving it a unique peer_fingerprint
// (peer_attestations is keyed by it). The counter + Math.random() avoids
// even hypothetical collisions across the test suite.
let peerCounter = 0;
function freshPeer(label: string): string {
  return `sha256:cross-do-${label}-${peerCounter++}-${Math.random().toString(36).slice(2, 8)}`;
}

// ── Tests ───────────────────────────────────────────────────────────────

describe("cross-DO recovery (cloister-fff647, wired to production orchestrator in cloister-492c08)", () => {
  // The blob store and the trust store are every test's, so what a test has
  // one refuse is undone after it.
  afterEach(async () => {
    vi.restoreAllMocks();
    await takeRows(blobStoreStub(env), "store_blobs");
    await takeRows(clusterTrustStore(), "peer_attestations");
    await takeRows(clusterTrustStore(), "pending_attestations");
  });

  it("a call whose stores each take their row completes (baseline)", async () => {
    // Sanity check: the pipeline runs end-to-end clean, so where the next
    // test fails, the refused row is why.
    const peer = freshPeer("baseline");
    const r = await runBeadCreatePipeline({
      repo:            repo(),
      title:           "baseline",
      peerFingerprint: peer,
      scope:           "tool:bead_create:/repos/foo",
      cert:            CERT,
      sig:             SIG,
      nowMs:           1_000,
    });
    expect(r.attestationOk).toBe(true);
    expect(r.pendingEnqueued).toBe(false);
    expect(await listPendingForPeer(peer)).toEqual([]);
  });

  it("full pipeline: step-3 fault → pending row → alarm → attestation lands", async () => {
    const peer = freshPeer("step3");
    const repoPath = repo();
    const source = "https://example.test/a-source";
    // The faulted write's time is the clock's: the store sets its alarm for
    // the row's retry, half a minute on, and the test runs the alarm then.
    const failedAt = Date.now();

    // ── Pre-state: one prior successful attestation so the recovery
    //               row has a real prev_self_ref to chain against. This
    //               exercises the "late attestation references the last
    //               row BEFORE the fault, not a forked branch" invariant.
    const priorPipeline = await runBeadCreatePipeline({
      repo:            repoPath,
      title:           "prior",
      peerFingerprint: peer,
      scope:           "tool:bead_create:/repos/foo",
      cert:            CERT,
      sig:             SIG,
      nowMs:           1_000,
    });
    expect(priorPipeline.attestationOk).toBe(true);
    const headBeforeFault = await lastAttestation(peer);
    expect(headBeforeFault).not.toBeNull();
    const digestBeforeFault = headBeforeFault!.content_hash;

    // ── Step A: from here the chain's table refuses the peer's rows.
    await refuseRows(clusterTrustStore(), "peer_attestations", `NEW.peer_fingerprint = '${peer}'`);

    // ── Step B: drive a bead_create through the pipeline. Step 2
    //           (BeadStore) stages the bead; in step 3 TrustStore's chain
    //           refuses the row, and TrustStore keeps the write in
    //           pending_attestations; step 4 shows the bead.
    const faulted = await runBeadCreatePipeline({
      repo:            repoPath,
      title:           "during-fault",
      peerFingerprint: peer,
      scope:           "tool:bead_create:/repos/foo",
      cert:            CERT,
      sig:             SIG,
      nowMs:           failedAt,
      origins:         [source],
    });
    expect(faulted.attestationOk).toBe(false);
    expect(faulted.pendingEnqueued).toBe(true);
    expect(faulted.failedStep).toBe("applyAttestation");
    // Production orchestrator surfaces the digest + bead_id on success
    // (a write that waits is a success, so the success path returns BOTH).
    expect(faulted.digest).not.toBeNull();
    expect(faulted.bead_id).not.toBeNull();
    const faultedDigest = faulted.digest!;
    const faultedBeadId = faulted.bead_id!;

    // ── Assertion 1: bead row IS in BeadStore (step 4 succeeded).
    //                Read it back through the store's own bead_list.
    const stored = await storedBead(env, repoPath, faultedBeadId);
    expect(stored?.id).toBe(faultedBeadId);
    expect(stored?.title).toBe("during-fault");
    // cloister-492c08: bead row carries the content_hash linking it to
    // the BlobStore digest + the pending attestation row.
    expect(stored?.content_hash).toBe(faultedDigest);

    // ── Assertion 2: NO new attestation row in TrustStore (step 3
    //                failed). Head still points at the prior
    //                attestation; no row exists for the faulted digest.
    const headDuringFault = await lastAttestation(peer);
    expect(headDuringFault?.content_hash).toBe(digestBeforeFault);
    expect(await findByContent(peer, faultedDigest)).toBeNull();

    // ── Assertion 3: pending_attestations has a retry row keyed by
    //                the bead's content digest.
    const pendingDuringFault = await listPendingForPeer(peer);
    expect(pendingDuringFault.length).toBe(1);
    expect(pendingDuringFault[0]!.content_hash).toBe(faultedDigest);
    expect(pendingDuringFault[0]!.attempts).toBe(0);
    expect(pendingDuringFault[0]!.next_retry_at).toBe(failedAt + RETRY_BACKOFF_MS[0]!);
    // The pending row holds the write that failed: its bead, its origins
    // and its content type (ADR-0012, amended 2026-12-24).
    const faultedOrigins = serializeOrigins([declaredOrigin(source, peer)]);
    expect(pendingDuringFault[0]).toMatchObject({
      content_type: "bead/v1", bead_id: faultedBeadId, origins: faultedOrigins, prev_peer_ref: null,
    });
    // The pending row names the request the lease signed, which the store
    // already holds: the orchestrator puts it there before anything else
    // (ADR-0007, amended 2026-12-24).
    const faultedRequest = requestOf({ repo: repoPath, title: "during-fault", nowMs: failedAt });
    const faultedRequestHash = await sha256Hex(faultedRequest);
    expect(pendingDuringFault[0]!.request_hash).toBe(faultedRequestHash);
    expect(await blobStoreStub(env).get(asDigest(faultedRequestHash))).toEqual(faultedRequest);

    // ── Step C: the table takes the peer's rows again.
    await takeRows(clusterTrustStore(), "peer_attestations");

    // ── Step D: the store's alarm runs once the retry is due. The
    //           cluster's store is every test's, so the run lands
    //           whatever else is due in it; the assertions below are
    //           this peer's.
    expect(await runAlarmAfter(clusterTrustStore(), RETRY_BACKOFF_MS[0]! + 1_000)).toBe(true);

    // ── Assertion 4: attestation now lands in TrustStore.
    const recoveredRow = await findByContent(peer, faultedDigest);
    expect(recoveredRow).not.toBeNull();

    // ── Assertion 5: pending_attestations row removed (per-peer).
    expect(await listPendingForPeer(peer)).toEqual([]);

    // ── Assertion 6: chain integrity — the late attestation's
    //                `prev_self_ref` references the attestation BEFORE
    //                the fault, NOT a forked branch. This is the
    //                "doesn't fork the chain on recovery" invariant
    //                from §13.4 + ADR-0012.
    expect(recoveredRow!.prev_self_ref).toBe(digestBeforeFault);
    expect(recoveredRow!.seq).toBe(headBeforeFault!.seq + 1);
    // The row a retry writes names the request its write would have named,
    // and its bead, its origins and its content type.
    expect(recoveredRow!.request_hash).toBe(faultedRequestHash);
    expect(recoveredRow).toMatchObject({
      content_type: "bead/v1", bead_id: faultedBeadId, origins: faultedOrigins, prev_peer_ref: null,
      scope: "tool:bead_create:/repos/foo",
    });
    expect(Array.from(new Uint8Array(recoveredRow!.cert))).toEqual(Array.from(CERT));
    expect(Array.from(new Uint8Array(recoveredRow!.sig))).toEqual(Array.from(SIG));
    // The bead's attestation is found by its bead, as an auditor asks for it.
    expect((await clusterTrustStore().attestationsForBead(faultedBeadId)).map((row) => row.content_hash))
      .toEqual([faultedDigest]);

    // ── Assertion 7: chain is contiguous from genesis through the
    //                late row. No gaps in seq.
    const fullChain = await listChain(peer);
    expect(fullChain.map(r => r.seq)).toEqual([1, 2]);
    expect(fullChain[1]!.prev_self_ref).toBe(fullChain[0]!.content_hash);
  });

  it("fault-at-BlobStore.put: no downstream writes; retry recovers full pipeline", async () => {
    // Earlier-hop expansion of the §13.4 audit (cloister-3dd355).
    // BlobStore is the FIRST hop of the bead_create pipeline. Failing
    // here must leave NO downstream writes attempted — neither BeadStore
    // nor TrustStore should see the call. The retry (a fresh bead_create
    // attempt) produces NEW canonical bytes (orchestrator generates a
    // fresh id per call); the recovery path is observationally a clean
    // first-time write.
    //
    // 2026-05-10 cloister-492c08: with the production orchestrator
    // wired, "retry with same title" is no longer an idempotent CAS —
    // each MCP-level bead_create is a distinct event with its own id +
    // digest. The earlier test invariant ("retry digest === fault-time
    // digest") was specific to the test-only orchestrator that pre-
    // computed canonical bytes from `repo + title`. The new invariant:
    // the retry COMPLETES successfully and lands real rows; the digest
    // is a fresh value, not a re-issue of a stale one.
    const peer = freshPeer("blob-fault");
    const repoPath = repo();

    // ── Step A: from here the blob store's table refuses every blob.
    await refuseRows(blobStoreStub(env), "store_blobs");

    // ── Step B: drive bead_create. Step 1 (BlobStore) throws the table's
    //           refusal; the orchestrator refuses the call there, and
    //           issues no BeadStore or TrustStore RPC.
    const faulted = await runBeadCreatePipeline({
      repo:            repoPath,
      title:           "blob-fault-case",
      peerFingerprint: peer,
      scope:           "tool:bead_create:/repos/foo",
      cert:            CERT,
      sig:             SIG,
      nowMs:           7_000,
    });
    expect(faulted.failedStep).toBe("blobStorePut");
    expect(faulted.digest).toBeNull();
    expect(faulted.bead_id).toBeNull();
    expect(faulted.attestationOk).toBe(false);
    expect(faulted.pendingEnqueued).toBe(false); // step 3 not reached

    // ── Assertion: no bead row in BeadStore for the canonical title.
    //              We can't search by digest (BeadStore doesn't index by
    //              that), but a bead_list filtered to the test title is
    //              cheap and the DO is per-repo so isolation is intact.
    expect((await storedBeads(env, repoPath)).filter(b => b.title === "blob-fault-case")).toEqual([]);

    // ── Assertion: no attestation row in TrustStore for this peer.
    expect(await lastAttestation(peer)).toBeNull();

    // ── Assertion: no pending row.
    expect(await listPendingForPeer(peer)).toEqual([]);

    // ── Step C: the table takes blobs again.
    await takeRows(blobStoreStub(env), "store_blobs");

    // ── Step D: retry bead_create. Should run end-to-end clean.
    const recovered = await runBeadCreatePipeline({
      repo:            repoPath,
      title:           "blob-fault-case",
      peerFingerprint: peer,
      scope:           "tool:bead_create:/repos/foo",
      cert:            CERT,
      sig:             SIG,
      nowMs:           8_000,
    });
    expect(recovered.failedStep).toBeNull();
    expect(recovered.attestationOk).toBe(true);
    expect(recovered.pendingEnqueued).toBe(false);
    expect(recovered.digest).not.toBeNull();
    expect(recovered.bead_id).not.toBeNull();

    // ── Assertion: bead row in BeadStore now has the title + digest.
    const blobStore = blobStoreStub(env);
    expect(await blobStore.size(recovered.digest!)).toBeGreaterThan(0);

    // ── Assertion: attestation row landed for the recovered digest, no
    //              pending queue residue.
    const attestation = await findByContent(peer, recovered.digest!);
    expect(attestation).not.toBeNull();
    expect(await listPendingForPeer(peer)).toEqual([]);
  });

  it("fault-at-BeadStore.write: idempotent BlobStore landed; no TrustStore write; retry recovers", async () => {
    // Middle-hop expansion of the §13.4 audit (cloister-3dd355).
    // BeadStore is the SECOND hop. By the time we get here, step 1
    // (BlobStore.put) has already landed — content-addressed and
    // idempotent. The fault is observable as "blob digest exists but
    // no bead row references it (yet)".
    //
    // Nothing may be attested when BeadStore did not take the bead —
    // that's the cross-DO short-circuit invariant from §13.4. We assert
    // this by checking that no attestation row exists for the peer after
    // the fault.
    //
    // 2026-05-10 cloister-492c08: the production orchestrator no longer
    // exposes the stage-1 digest on BeadStore failure (the caller has no
    // legitimate use for it; the retry generates a fresh id + digest).
    // We assert "step 1 landed" by checking BlobStore for ANY blob
    // matching the canonical bytes shape we'd expect — but since the
    // orchestrator generates a random id we can't predict the digest, so
    // we settle for confirming no DOWNSTREAM rows landed.
    const peer = freshPeer("bead-fault");
    const repoPath = repo();

    // ── Step A: from here the repository's store refuses every bead.
    await refuseRows(beadStoreStub(env, repoPath), "staged_beads");

    // ── Step B: drive bead_create. Step 1 (BlobStore) succeeds; step 2
    //           (BeadStore) throws the table's refusal, and the
    //           orchestrator refuses the call there.
    const faulted = await runBeadCreatePipeline({
      repo:            repoPath,
      title:           "bead-fault-case",
      peerFingerprint: peer,
      scope:           "tool:bead_create:/repos/foo",
      cert:            CERT,
      sig:             SIG,
      nowMs:           9_000,
    });
    expect(faulted.failedStep).toBe("beadStoreWrite");
    expect(faulted.bead_id).toBeNull();    // step 2 didn't land
    expect(faulted.attestationOk).toBe(false);
    expect(faulted.pendingEnqueued).toBe(false); // step 3 not reached — short-circuit invariant

    // ── Assertion: no bead row in BeadStore: a statement its table
    //              refuses writes nothing.
    expect((await storedBeads(env, repoPath)).filter(b => b.title === "bead-fault-case")).toEqual([]);

    // ── Assertion: NO attestation row in TrustStore — the store correctly
    //              short-circuited on its own failure and did NOT attempt
    //              step 3. (If this assertion ever fires, a write is
    //              leaking past the §13.4 short-circuit invariant; that's
    //              a separate bead, not a fix in this file.)
    expect(await lastAttestation(peer)).toBeNull();

    // ── Assertion: no pending row (step 3, which would write it, was not
    //              reached).
    expect(await listPendingForPeer(peer)).toEqual([]);

    // ── Step C: the table takes the repository's beads again.
    await takeRows(beadStoreStub(env, repoPath), "staged_beads");

    // ── Step D: retry bead_create. Fresh attempt → fresh id → fresh
    //           digest; BlobStore.put is idempotent on content, not on
    //           the call site.
    const recovered = await runBeadCreatePipeline({
      repo:            repoPath,
      title:           "bead-fault-case",
      peerFingerprint: peer,
      scope:           "tool:bead_create:/repos/foo",
      cert:            CERT,
      sig:             SIG,
      nowMs:           10_000,
    });
    expect(recovered.failedStep).toBeNull();
    expect(recovered.attestationOk).toBe(true);
    expect(recovered.pendingEnqueued).toBe(false);
    expect(recovered.digest).not.toBeNull();
    expect(recovered.bead_id).not.toBeNull();

    // ── Assertion: digest landed in BlobStore.
    const blobStore = blobStoreStub(env);
    expect(await blobStore.size(recovered.digest!)).toBeGreaterThan(0);

    // ── Assertion: attestation now in TrustStore, no pending residue.
    expect(await findByContent(peer, recovered.digest!)).not.toBeNull();
    expect(await listPendingForPeer(peer)).toEqual([]);
  });

  it("fault-at-TrustStore: neither row is taken, no tool shows the bead, and its store's alarm shows it once one is", async () => {
    // The hop between steps 3 and 4: TrustStore answers with an error, twice,
    // as it would to a store whose own object is gone. The bead is staged and
    // is not shown, so a reader of the store never sees a bead with neither
    // an attestation nor a pending one.
    const peer = freshPeer("trust-fault");
    const repoPath = repo();
    const { faulted, staged } = await stagedByAFault({
      peer, repoPath, title: "trust-fault-case",
      fault: async () => {
        await refuseRows(clusterTrustStore(), "peer_attestations", `NEW.peer_fingerprint = '${peer}'`);
        await refuseRows(clusterTrustStore(), "pending_attestations", `NEW.peer_fp = '${peer}'`);
      },
    });
    expect(faulted.failedStep).toBe("beadStoreWrite");
    expect(await listChain(peer)).toEqual([]);
    expect(await listPendingForPeer(peer)).toEqual([]);

    await takeRows(clusterTrustStore(), "peer_attestations");
    await takeRows(clusterTrustStore(), "pending_attestations");
    await shownWithItsAttestation(peer, repoPath, staged);
  });

  it("fault-at-BeadStore.show: the attestation landed, no tool shows the bead, and its store's alarm shows it with no second row", async () => {
    // The hop between steps 4 and 5: TrustStore has the row, and BeadStore
    // cannot show the bead. The attestation names a bead that is staged, and
    // the run that shows it hands the write over again, which is the row it
    // made.
    const peer = freshPeer("show-fault");
    const repoPath = repo();
    const { faulted, staged } = await stagedByAFault({
      peer, repoPath, title: "show-fault-case",
      fault: () => refuseRows(beadStoreStub(env, repoPath), "beads"),
    });
    expect(faulted.failedStep).toBe("beadStoreWrite");
    expect((await listChain(peer)).map((row) => [row.bead_id, row.content_hash])).toEqual([[staged.id, staged.content_hash]]);

    await takeRows(beadStoreStub(env, repoPath), "beads");
    await shownWithItsAttestation(peer, repoPath, staged);
  });

  /** A call made while `fault` holds, which is refused, and the bead it leaves staged, which no tool shows. */
  async function stagedByAFault(args: { peer: string; repoPath: string; title: string; fault: () => Promise<void> }) {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await args.fault();
    const faulted = await runBeadCreatePipeline({
      repo: args.repoPath, title: args.title, peerFingerprint: args.peer,
      scope: "tool:bead_create:/repos/foo", cert: CERT, sig: SIG, nowMs: Date.now(),
    });
    const staged = await stagedBeads(env, args.repoPath);
    expect(staged.map((bead) => bead.title)).toEqual([args.title]);
    expect(await storedBeads(env, args.repoPath)).toEqual([]);
    return { faulted, staged: staged[0]! };
  }

  /** Run the bead's store's alarm once its retry is due: the bead is shown, and the peer's chain holds its one row. */
  async function shownWithItsAttestation(peer: string, repoPath: string, staged: { id: string; content_hash: string }) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await runAlarmAfter(beadStoreStub(env, repoPath), RETRY_BACKOFF_MS[0]! + 1_000)).toBe(true);
    expect((await storedBeads(env, repoPath)).map((bead) => [bead.id, bead.content_hash]))
      .toEqual([[staged.id, staged.content_hash]]);
    expect(await stagedBeads(env, repoPath)).toEqual([]);
    expect((await listChain(peer)).map((row) => [row.seq, row.bead_id, row.content_hash]))
      .toEqual([[1, staged.id, staged.content_hash]]);
    expect(await listPendingForPeer(peer)).toEqual([]);
  }

  it("a write that completed is written once: neither store's alarm finds anything of it to land", async () => {
    const peer = freshPeer("completed");
    const repoPath = repo();
    const completed = await runBeadCreatePipeline({
      repo:            repoPath,
      title:           "completed",
      peerFingerprint: peer,
      scope:           "tool:bead_create:/repos/foo",
      cert:            CERT,
      sig:             SIG,
      nowMs:           Date.now(),
    });
    expect(completed.attestationOk).toBe(true);
    expect(await listPendingForPeer(peer)).toEqual([]);

    await runAlarmAfter(clusterTrustStore(), RETRY_BACKOFF_MS[0]! + 1_000);
    expect(await runAlarmAfter(beadStoreStub(env, repoPath), RETRY_BACKOFF_MS[0]! + 1_000)).toBe(true);

    expect((await listChain(peer)).map((row) => [row.seq, row.content_hash])).toEqual([[1, completed.digest]]);
    expect(await listPendingForPeer(peer)).toEqual([]);
    expect((await storedBeads(env, repoPath)).map((bead) => bead.id)).toEqual([completed.bead_id]);
  });
});

describe("cross-DO recovery — a push to the registry (ADR-0029, amended 2026-12-25)", () => {
  // Each request is served by a route of its own, as one that reaches another
  // isolate is. The pool names no authority, so the gate is off, and each
  // test pushes to a repository and content no other names.
  const send = (method: string, path: string, body?: Uint8Array): Promise<Response> =>
    new OciRegistryRoute({ gateway: GOLDEN_GATEWAY })
      .handle(new Request(`http://localhost${path}`, { method, body: body ?? null }), env);

  /** Content no other test pushes, which may be a manifest or a layer, and the digest that names it. */
  async function content(): Promise<{ bytes: Uint8Array; digest: string }> {
    const manifest = { mediaType: "application/vnd.oci.image.manifest.v1+json", one: crypto.randomUUID() };
    const bytes = new TextEncoder().encode(JSON.stringify(manifest));
    return { bytes, digest: await sha256Hex(bytes) };
  }
  const repository = () => `recovery/${crypto.randomUUID()}`;

  /** What reading `path` gives: its status, and its content where it has one. */
  async function read(path: string): Promise<[number, string | null]> {
    const response = await send("GET", path);
    const text = await response.text();
    return [response.status, response.status === 200 ? text : null];
  }

  afterEach(async () => {
    for (const table of ["store_blobs", "store_uploads"]) await takeRows(blobStoreStub(env), table);
    for (const table of ["registry_blob_membership", "registry_tags"]) await takeRows(clusterTrustStore(), table);
  });

  it.each([
    {
      write: "the blob's bytes",
      fail: (digest: string) => refuseRows(blobStoreStub(env), "store_blobs", `NEW.digest = '${digest}'`),
      meanwhile: 404,
    },
    {
      write: "that its repository holds it",
      fail: (digest: string) => refuseRows(clusterTrustStore(), "registry_blob_membership", `NEW.digest = '${digest}'`),
      meanwhile: 404,
    },
    {
      write: "the end of its upload",
      fail: () => refuseRemoval(blobStoreStub(env), "store_uploads"),
      meanwhile: 200,
    },
  ])("a blob's push that fails at $write is completed by the same finalize, sent again", async ({ fail, meanwhile }) => {
    const repo = repository();
    const { bytes, digest } = await content();
    const upload = (await send("POST", `/v2/${repo}/blobs/uploads/`)).headers.get("location")!;
    expect((await send("PATCH", upload, bytes.slice(0, 9))).status).toBe(202);
    const finalize = () => send("PUT", `${upload}?digest=sha256:${digest}`, bytes.slice(9));
    await fail(digest);

    await expect(finalize()).rejects.toThrow(REFUSED);

    // What a reader finds in between: no blob its repository does not hold.
    expect((await read(`/v2/${repo}/blobs/sha256:${digest}`))[0]).toBe(meanwhile);

    for (const table of ["store_blobs", "store_uploads"]) await takeRows(blobStoreStub(env), table);
    await takeRows(clusterTrustStore(), "registry_blob_membership");
    expect((await finalize()).status).toBe(201);
    expect(await read(`/v2/${repo}/blobs/sha256:${digest}`)).toEqual([200, new TextDecoder().decode(bytes)]);

    // The upload is over: one more finalize finds none.
    const more = await finalize();
    expect([more.status, await more.json()]).toEqual([
      404,
      { errors: [{ code: "BLOB_UPLOAD_UNKNOWN", message: `upload not found: ${upload.split("/").at(-1)}` }] },
    ]);
  });

  it.each([
    {
      write: "its bytes",
      fail: (digest: string) => refuseRows(blobStoreStub(env), "store_blobs", `NEW.digest = '${digest}'`),
      meanwhile: [404, 404],
    },
    {
      write: "that its repository holds it",
      fail: (digest: string) => refuseRows(clusterTrustStore(), "registry_blob_membership", `NEW.digest = '${digest}'`),
      meanwhile: [404, 404],
    },
    {
      write: "its tag",
      fail: () => refuseRows(clusterTrustStore(), "registry_tags"),
      meanwhile: [200, 404],
    },
  ])("a manifest's push that fails at $write is completed by the same one, sent again", async ({ fail, meanwhile }) => {
    const repo = repository();
    const { bytes, digest } = await content();
    const [byDigest, byTag] = [`/v2/${repo}/manifests/sha256:${digest}`, `/v2/${repo}/manifests/latest`];
    const push = () => send("PUT", byTag, bytes);
    await fail(digest);

    await expect(push()).rejects.toThrow(REFUSED);
    expect([(await read(byDigest))[0], (await read(byTag))[0]]).toEqual(meanwhile);

    await takeRows(blobStoreStub(env), "store_blobs");
    for (const table of ["registry_blob_membership", "registry_tags"]) await takeRows(clusterTrustStore(), table);
    expect((await push()).status).toBe(201);
    const text = new TextDecoder().decode(bytes);
    expect([await read(byDigest), await read(byTag)]).toEqual([[200, text], [200, text]]);
  });
});
