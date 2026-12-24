// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Disclosure endpoint — `GET /interlace/peers/{fingerprint}`.
//
// Per ADR-0007 §11 + the threat model §9. Streams a peer's
// `peer_attestations` chain plus pending-state for the `(actor, peer)`
// pair so a third-party verifier can reconstruct + audit the chain
// offline. Per ADR-0012, reads from `env.TRUST_STORE.idFromName("cluster")`
// — the singleton hypervisor-layer DO holding both completed
// attestations and pending retries.
//
// Wire shape: JSONL (newline-delimited JSON), one row per chain entry.
// Stream-friendly so chains don't have to fit in memory at either end.
// The first line is a HEADER record carrying the cluster's master
// public key + the cursor for the next page (if more rows follow).
//
// What a verifier checks a page with is on the page (ADR-0007, amended
// 2026-12-24; interlace-spec 0.2.0-draft DISCLOSURE.md):
//   - each attestation record carries the request its `sig_b64` signs, the
//     canonical request bytes the lease check verified, which BlobStore
//     holds under the row's `request_hash`. A row written before carries
//     `null` for both;
//   - a `lease_counter` record after the header carries the peer's
//     `peer_lease_counters` row, the head of the chain every admitted
//     request advances;
//   - the request bytes one page carries are bounded
//     (`MAX_PAGE_REQUEST_BYTES`), so a page of large requests holds fewer
//     rows and `next_cursor` names the first left out.
//
// Three peer-chain states surfaced:
//   - COMPLETE — every state-write has a peer_attestations row
//   - PENDING  — pending_attestations row awaiting retry (status: "pending")
//   - GAP      — neither row exists. A peer with no row of any kind, no
//                counter row either, is answered the constant-time 404,
//                indistinguishable from a refusal, so the endpoint can't be
//                used as a peer-existence oracle (threat model §9.2)
//
// ## Auth gating (cloister-bdef0c)
//
// ADR-0007 mandates this endpoint be auth-gated by the lease middleware
// with scope `disclosure:<fingerprint>`, the fingerprint written as a scope
// writes a value (interlace-spec 0.2.0-draft SCOPES.md §2). The check is now INSIDE
// `handle()` — whenever the gate enforces (ADR-0053), every request must
// carry a valid Signet envelope (Authorization/X-Signet-* headers, sig
// over canonical-bytes(GET, url, ts, nonce, "")) and the cert's scope
// must cover `disclosure:<peerFp>`. Only dev mode with no authority
// runs without auth — the same deployment-binding pattern as `/mcp`.
//
// Auth failure collapses into `constantTimeErrorResponse("denied")` so
// the response is byte-identical to "no such peer" — threat-model §9.2
// (no peer-existence + cert-validity oracle).
//
// A page the gate admitted carries its Interlace-Receipt (`receiptedAnswer`;
// RECEIPTS.md §2.6: an authenticated read emits one), signed over the page's
// bytes (§2.1). No 404 carries one: a constant-time 404 is no admission
// (§2.6), and every 404 stays byte-identical to every other.

import { claimMatcher, type EdgeRoute } from "../router.ts";
import { DISCLOSURE_PATH, FIXED_MOUNTS } from "../manifest/route-claims.ts";
import type { Env } from "../types.ts";
import { boundText } from "../core-env.ts";
import { blobStoreStub } from "../blob-store.ts";
import { logEvent } from "../obs/log.ts";
import { certificateAuthorityKey } from "../storage/ca-bundle-source.ts";
import type { PeerAttestation } from "../storage/peer-attestations.ts";
import { receiptKeyLedger, trustStoreStub } from "../trust-store.ts";
import {
  CONSTANT_TIME_ERROR_BODY_LEN,
  constantTimeErrorResponse,
  importHmacKey,
  signCursor,
  verifyCursor,
} from "../storage/disclosure-cursor.ts";
import { gateAndVerify } from "./lease-middleware.ts";
import { scopeOf } from "./lease-scope.ts";
import { receiptedAnswer, type ReceiptingGateway } from "./receipt-emitter.ts";
import { base64Encode } from "../wire/base64.ts";

/** The most attestation records one page carries. */
export const DEFAULT_PAGE_SIZE = 100;

/**
 * The most request bytes one page's attestation records carry, counted as
 * the bytes and not their base64 (interlace-spec 0.2.0-draft DISCLOSURE.md
 * §4). A page's first record is carried whatever its size, so every page
 * advances.
 */
export const MAX_PAGE_REQUEST_BYTES = 4 * 1024 * 1024;

/** Header record emitted as the first line of the JSONL stream. */
interface HeaderRecord {
  type:                 "header";
  version:              "v1";
  peer_fingerprint:     string;
  /** Cluster master public key (base64-standard). For offline verification. */
  master_public_key:    string;
  /** Cursor for the next page; absent if `from_seq + page_size >= chain_head`. */
  next_cursor?:         string;
}

/**
 * The peer's `peer_lease_counters` row as it stands when the page is made:
 * the head of the chain every admitted request advances (interlace-spec
 * 0.1.0 §4.1; 0.2.0-draft DISCLOSURE.md §3).
 */
interface LeaseCounterRecord {
  type:             "lease_counter";
  seq:              number;
  last_chain_hash:  string;
  last_cert_fp:     string;
  updated_at:       number;
}

/** A completed-attestation row in the stream. */
interface AttestationRecord {
  type:           "attestation";
  seq:            number;
  prev_self_ref:  string | null;
  prev_peer_ref:  string | null;
  content_hash:   string;
  content_type:   string;
  scope:          string;
  cert_b64:       string;
  /** The lease's signature over the request `request_b64` carries. */
  sig_b64:        string;
  created_at:     number;
  /** SHA-256 (hex) of the canonical request bytes, or null on a row that kept none. */
  request_hash:   string | null;
  /** Those bytes (base64-standard), or null where the row or the store holds none. */
  request_b64:    string | null;
}

/** A pending-retry row (PENDING-state for the (peer, content_hash)). */
interface PendingRecord {
  type:               "pending";
  content_hash:       string;
  scope:              string;
  /** The tries of the write, all failed: the first, and each retry since (interlace-spec 0.1.0, erratum 7). */
  attempts:           number;
  next_retry_at:      number;
  exhausted:          boolean;  // true once the last retry has failed
  created_at:         number;
  last_attempt_at:    number | null;
  /** The request the row its retry writes will name, or null. */
  request_hash:       string | null;
}

/**
 * URLPattern for `GET /interlace/peers/:fp`. Web Platform standard
 * (workerd-native, no regex, no string slicing). Constructed once
 * per instance — the constructor cost is non-trivial, but the match
 * cost on each request is tiny.
 *
 * The pattern rejects subpaths, trailing slashes, and empty fp
 * segments, so we don't need defensive parsing in `handle`.
 */
const PEER_DISCLOSURE_PATTERN = new URLPattern({ pathname: DISCLOSURE_PATH });

export class DisclosureRoute implements EdgeRoute {
  private readonly masterKey: (env: Env) => string | undefined;
  private readonly gateway: ReceiptingGateway;
  private readonly answers = claimMatcher(FIXED_MOUNTS.disclosure.claims);

  /**
   * @param gateway   what the gateway declares of the certificates its lease
   *                  check accepts, and of the actor its receipts name.
   * @param masterKey where the header's master public key (b64-standard)
   *                  comes from: the key the lease gate verifies a
   *                  certificate chain under (`certificateAuthorityKey`),
   *                  the dev master in dev mode and the pinned root
   *                  otherwise. A test passes its own, to read the header
   *                  without turning the gate on.
   *                  The cursor key is `INTERLACE_DISCLOSURE_HMAC_KEY`
   *                  (b64-std/url, 32+ bytes), read by name.
   */
  constructor(gateway: ReceiptingGateway, masterKey: (env: Env) => string | undefined = certificateAuthorityKey) {
    this.gateway = gateway;
    this.masterKey = masterKey;
  }

  match(request: Request): boolean {
    return this.answers(request);
  }

  async handle(request: Request, env: Env): Promise<Response> {
    // ── §9.4 invariant: ALL 404 paths perform equivalent work ──────────
    //
    // Prior to cloister-1c42ae the route early-returned on auth/cursor/
    // missing-peer failures and only paid the TrustStore round-trip on
    // the "peer truly doesn't exist" path. That made the 404 cases
    // distinguishable by timing (~17×) for an in-DC attacker. Fix:
    // funnel every reject into one `rejectReason` flag and run the
    // same DO RPC pair regardless before returning. The DO calls use
    // the request's ACTUAL `peerFp` (which may be the empty string if
    // the URL match returned nothing — DO returns 0 rows for that,
    // same as for any other unknown peer). No placeholder values; the
    // request's own bytes drive the work.
    let rejectReason: "not_found" | "denied" | "bad_cursor" | null = null;

    const m = PEER_DISCLOSURE_PATTERN.exec(request.url);
    // `match()` already gates on URLPattern, so a null here means a
    // direct call (test/test) bypassed match — fail closed identically.
    const peerFp = m?.pathname.groups.fp ?? "";
    if (!peerFp) rejectReason ??= "not_found";

    const url = new URL(request.url);

    // Lease gate (cloister-bdef0c). Same deployment-binding contract as
    // /mcp: whenever the gate enforces, every request MUST carry a valid
    // Signet envelope with scope `disclosure:<peerFp>`. Only with the gate
    // off (dev mode with no authority, ADR-0053) does the route run
    // without auth.
    //
    // Failure collapses into the constant-time 404 (threat-model §9.2
    // — success/auth-failure must be indistinguishable). The DO RPCs
    // at the bottom still run regardless so wall-clock converges.
    // ADR-0053 (cloister-220c9d): one flow owns gate → verify → verdict.
    // Constant-time §9.4: NEVER early-return — a reject just sets rejectReason
    // (collapses into the same constant-time 404). `off` (dev opt-out) yields no
    // reject; `pass` authorizes; `reject` (auth failure OR prod fail-closed on
    // an empty anchor) denies. The DO RPCs below still run regardless.
    const nowMs = Date.now();
    const gateVerdict = await gateAndVerify(env, nowMs, {
      req: request, body: new Uint8Array(0), method: "disclosure",
      need: scopeOf("disclosure", [peerFp]), policy: this.gateway.policy,
    });
    if (gateVerdict.kind === "reject") rejectReason ??= "denied";
    const lease = gateVerdict.kind === "pass" ? gateVerdict.lease : undefined;

    // Cursor — if present, MUST validate. Reject unsigned / tampered
    // cursors with a constant-time 404 (threat model §9.4).
    const hmacKeyB64 = boundText(env.INTERLACE_DISCLOSURE_HMAC_KEY);
    if (!hmacKeyB64) rejectReason ??= "denied";

    // Import the key once if available; both cursor-verify (incoming)
    // and cursor-sign (outgoing, for the next-page header) use it.
    // Hoisted out of the cursor-check block so the happy-path emit
    // below can reach it. If the binding is missing, rejectReason was
    // already set above and the response will 404; hmacKey staying
    // null on that path is fine because next_cursor signing happens
    // only on the happy path (which requires hmacKey by definition).
    const hmacKey: CryptoKey | null = hmacKeyB64
      ? await importHmacKey(hmacKeyB64)
      : null;

    const cursorParam = url.searchParams.get("since");
    let fromSeq = 0;
    if (cursorParam && hmacKey) {
      const decoded = await verifyCursor(cursorParam, hmacKey);
      if (!decoded || decoded.peerFp !== peerFp) {
        rejectReason ??= "bad_cursor";
      } else {
        fromSeq = decoded.fromSeq;
      }
    }

    // ── Existence probe: ALWAYS performed (constant-cost) ─────────────
    //
    // The §9.4 timing invariant requires every reject path AND every
    // existence-check to pay the same wall-clock cost regardless of
    // the requested peer's chain length. `peerHasChain` runs one
    // `SELECT 1 ... LIMIT 1` query on each table that holds a peer's rows
    // (attestations, pending attestations, the lease counter), all of them
    // whatever an earlier one held — both SQL exec
    // time and RPC marshaling are effectively constant in N. This
    // closes the cross-peer enumeration oracle that `list*ForPeer`
    // would create (row-count-proportional marshaling).
    //
    // The rows themselves are fetched ONLY on the happy path below.
    const trust = trustStoreStub(env);
    const hasChain = await trust.peerHasChain(peerFp);

    // If any reject condition was set above, return now — `hasChain`
    // is discarded. The wall-clock cost matches every other 404 path
    // because the same constant-cost existence probe ran.
    if (rejectReason !== null) {
      return constantTimeErrorResponse(rejectReason);
    }

    // GAP: peer has no row of any kind — unknown peer or active
    // misbehavior. The constant-time response makes those two cases
    // externally indistinguishable (threat model §9.2).
    if (!hasChain) {
      return constantTimeErrorResponse("not_found");
    }

    // ── Happy path: fetch the actual page ─────────────────────────────
    //
    // Only reached when (a) every reject condition cleared AND (b) the
    // peer has at least one row in some table. The full chain fetch is
    // a different timing class than the 404 paths — that's fine; the
    // §9.4 invariant is about distinguishing AMONG 404 cases, not
    // between 404 and 200.
    //
    // The counter is read here, after this request's own lease check, so a
    // page asked for under the peer's own lease counts the request that
    // asked for it (DISCLOSURE.md §3).
    const [attestations, pending, counter] = await Promise.all([
      trust.listAttestationsForPeer(peerFp, { fromSeq, limit: DEFAULT_PAGE_SIZE + 1 }),
      trust.listPendingForPeer(peerFp),
      trust.getLeaseCounter(peerFp),
    ]);

    // Defensive: if every read came back empty despite hasChain=true
    // (extremely unlikely race — rows deleted between the existence
    // probe and the reads), fall through to the 404 path.
    if (attestations.length === 0 && pending.length === 0 && counter === null) {
      return constantTimeErrorResponse("not_found");
    }

    // Build header + page. A row the page leaves out, for its count or for
    // the request bytes it would add, starts the next page: the cursor
    // points at its seq.
    const masterKeyB64 = this.masterKey(env) ?? "";
    const { records, next } = await attestationPage(env, peerFp, attestations);

    const header: HeaderRecord = {
      type:                "header",
      version:             "v1",
      peer_fingerprint:    peerFp,
      master_public_key:   masterKeyB64,
    };
    if (next !== null) {
      // Invariant: reaching the happy path means rejectReason stayed
      // null, which means hmacKeyB64 was present (otherwise it'd be
      // "denied"). Hence hmacKey is non-null. Assert defensively in
      // case the flow ever changes — better a loud failure here than
      // an unsigned cursor leaking.
      if (hmacKey === null) {
        throw new Error("disclosure: invariant — hmacKey null on happy path");
      }
      header.next_cursor = await signCursor(
        { peerFp, fromSeq: next, ts: Date.now() },
        hmacKey,
      );
    }

    const lines: string[] = [JSON.stringify(header)];
    if (counter !== null) {
      const rec: LeaseCounterRecord = {
        type:             "lease_counter",
        seq:              counter.seq,
        last_chain_hash:  counter.last_chain_hash,
        last_cert_fp:     counter.last_cert_fp,
        updated_at:       counter.updated_at,
      };
      lines.push(JSON.stringify(rec));
    }
    for (const rec of records) lines.push(JSON.stringify(rec));
    // Pending rows trail the attestation chain so chronological readers
    // get the canonical chain first. Pending is a separate flat list;
    // exhausted rows are flagged.
    for (const p of pending) {
      const rec: PendingRecord = {
        type:               "pending",
        content_hash:       p.content_hash,
        scope:              p.scope,
        // The row counts its retries, and the write failed once before them.
        attempts:           p.attempts + 1,
        next_retry_at:      p.next_retry_at,
        exhausted:          p.next_retry_at === Number.MAX_SAFE_INTEGER,
        created_at:         p.created_at,
        last_attempt_at:    p.last_attempt_at,
        request_hash:       p.request_hash,
      };
      lines.push(JSON.stringify(rec));
    }

    const answer = new Response(lines.join("\n") + "\n", {
      status: 200,
      headers: {
        "content-type":  "application/jsonl; charset=utf-8",
        "cache-control": "no-store",
      },
    });
    return receiptedAnswer(answer, env, { actor: this.gateway.actor, keys: receiptKeyLedger(env) }, lease, "disclosure");
  }

}

/**
 * One page's attestation records, each with the request its signature
 * covers, and the seq the next page starts at, or null when `rows` end the
 * chain.
 *
 * `rows` are in seq order, one more than a page holds when more follow. A
 * row joins the page while the page holds at most `DEFAULT_PAGE_SIZE` rows
 * and the request bytes it then carries are at most
 * `MAX_PAGE_REQUEST_BYTES`; a page's first row joins whatever its size
 * (DISCLOSURE.md §4). The store applies the byte bound, in one read
 * (`BlobStore.getWithin`): it returns the requests of the rows that join.
 *
 * A row written before requests were kept names none, and carries null. One
 * whose request the store does not hold carries null too and is logged,
 * since the orchestrator puts a request there before it writes the row that
 * names it.
 */
async function attestationPage(
  env: Env,
  peerFp: string,
  rows: readonly PeerAttestation[],
): Promise<{ records: AttestationRecord[]; next: number | null }> {
  const offered = rows.slice(0, DEFAULT_PAGE_SIZE);
  const requests = offered.length === 0 ? [] : await blobStoreStub(env).getWithin(
    offered.map((row) => row.request_hash),
    MAX_PAGE_REQUEST_BYTES,
  );
  const records = requests.map((request, at): AttestationRecord => {
    const row = offered[at]!;
    if (row.request_hash !== null && request === null) {
      logEvent("warn", {
        target: "disclosure", op: "signed_request",
        outcome: "request_not_held",
        peer_fp: peerFp, seq: row.seq, request_hash: row.request_hash,
      });
    }
    return {
      type:           "attestation",
      seq:            row.seq,
      prev_self_ref:  row.prev_self_ref,
      prev_peer_ref:  row.prev_peer_ref,
      content_hash:   row.content_hash,
      content_type:   row.content_type,
      scope:          row.scope,
      cert_b64:       b64Std(row.cert),
      sig_b64:        b64Std(row.sig),
      created_at:     row.created_at,
      request_hash:   row.request_hash,
      request_b64:    request === null ? null : b64Std(request),
    };
  });
  const left = rows[records.length];
  return { records, next: left === undefined ? null : left.seq };
}

// ── helpers ──────────────────────────────────────────────────────────────

function b64Std(bytes: Uint8Array | ArrayBuffer): string {
  // Workerd RPC may deliver bytes as ArrayBuffer rather than Uint8Array;
  // SqlStorage row reads can do the same. Normalize before iterating.
  return base64Encode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}

// Re-export the constant-time body length so tests can assert on it.
export { CONSTANT_TIME_ERROR_BODY_LEN };
