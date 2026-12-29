/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  RETRY_BACKOFF_MS,
  backoffNextRetry,
  commitPending,
  dueRetries,
  earliestRetryAt,
  enqueuePending,
  landAttestation,
  listPendingForPeer,
  recordFailedAttempt,
  resumeSpentRows,
  writeOf,
} from "../../src/storage/pending-attestations.ts";
import {
  appendAttestation,
  listAttestationsForPeer,
  type AttestationWrite,
  type PeerAttestation,
} from "../../src/storage/peer-attestations.ts";
import type { SqlExecutor } from "../../src/storage/sql.ts";
import { asDigest } from "../../src/storage/types.ts";
import { declaredOrigin, serializeOrigins } from "../../src/wire/origin.ts";
import { retryFailed } from "../helpers/trust-store.ts";

let counter = 0;
function freshStub() {
  // Fresh DO per test → fresh schema → no cross-test bleed.
  return env.TRUST_STORE.get(
    env.TRUST_STORE.idFromName(`pending-attestations-test-${counter++}-${Math.random()}`),
  );
}

const PEER = "sha256:abc123";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const SCOPE = "tool:bead_create:/r/foo";
const CERT = new Uint8Array([0xCA, 0xFE]);
const SIG  = new Uint8Array([0xBA, 0xBE]);
const OTHER_SIG = new Uint8Array([0xBA, 0xBF]);

/**
 * A write to enqueue: PEER's write of HASH_A at 1000, with no bead, no
 * origins and no request kept, and `over` in place of what a test is about.
 */
function write(over: Partial<AttestationWrite> = {}): AttestationWrite {
  return {
    peerFingerprint: PEER, contentHash: HASH_A, contentType: "bead/v1", scope: SCOPE,
    cert: CERT, sig: SIG, requestHash: null, prevPeerRef: null, nowMs: 1000,
    ...over,
  };
}

/** An origin set as a write carries it: serialized, one source PEER declares. */
const ORIGINS = serializeOrigins([declaredOrigin("https://example.test/a-source", PEER)]);

/** More rows than any test here enqueues. */
const EVERY = 100;

/** A time at which every retry a test here schedules is due. */
const LATER = Number.MAX_SAFE_INTEGER - 1;

/** The wait before every retry past the schedule's end: its last. */
const LAST_WAIT = RETRY_BACKOFF_MS.at(-1)!;

// ── backoffNextRetry ─────────────────────────────────────────────────────

describe("backoffNextRetry", () => {
  it("waits as the schedule says by how many retries have failed, and its last wait for every one after", () => {
    const waits = Array.from({ length: RETRY_BACKOFF_MS.length + 3 }, (_, failed) => backoffNextRetry(failed, 1000) - 1000);
    expect(waits).toEqual([30_000, 60_000, 120_000, 300_000, 600_000, 600_000, 600_000, 600_000]);
    expect(backoffNextRetry(1_000_000, 1000)).toBe(1000 + LAST_WAIT);
  });
});

// ── enqueuePending ───────────────────────────────────────────────────────

describe("enqueuePending", () => {
  it("keeps a write, its first retry counted from when it was made", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      enqueuePending(state.storage.sql, write());
      expect(listPendingForPeer(state.storage.sql, PEER).map((row) => [row.content_hash, row.created_at, row.attempts, row.next_retry_at]))
        .toEqual([[HASH_A, 1000, 0, 1000 + RETRY_BACKOFF_MS[0]!]]);
    });
  });

  it("leaves the row of a write it holds as it is, whatever time it is kept again at", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      retryFailed(sql, PEER, HASH_A, 40_000);
      const held = listPendingForPeer(sql, PEER);
      expect(held.map((row) => row.attempts)).toEqual([1]);

      enqueuePending(sql, write({ nowMs: 900_000 }));
      expect(listPendingForPeer(sql, PEER)).toEqual(held);
    });
  });

  it("keeps another request's write of a content it holds, and another peer's, each in a row of its own", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      const [held] = listPendingForPeer(sql, PEER);

      enqueuePending(sql, write({ sig: OTHER_SIG, scope: "another", nowMs: 900_000 }));
      const both = listPendingForPeer(sql, PEER);
      expect(both[0]).toEqual(held);
      expect(both.map((row) => [row.content_hash, row.scope, row.created_at]))
        .toEqual([[HASH_A, SCOPE, 1000], [HASH_A, "another", 900_000]]);

      enqueuePending(sql, write({ peerFingerprint: "sha256:other" }));
      expect(listPendingForPeer(sql, "sha256:other").length).toBe(1);
      expect(listPendingForPeer(sql, PEER)).toEqual(both);
    });
  });

  it("different content_hash for same peer creates a separate row", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      enqueuePending(state.storage.sql, write());
      enqueuePending(state.storage.sql, write({ contentHash: HASH_B }));
      const list = listPendingForPeer(state.storage.sql, PEER);
      expect(list.length).toBe(2);
    });
  });
});

// ── dueRetries ───────────────────────────────────────────────────────────

describe("dueRetries", () => {
  it("returns rows whose next_retry_at <= nowMs", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      enqueuePending(state.storage.sql, write());
      // First retry is scheduled at 1000 + RETRY_BACKOFF_MS[0] = 1000 + 30000.
      const tooEarly = dueRetries(state.storage.sql, 5_000, EVERY);
      expect(tooEarly).toEqual([]);

      const eligible = dueRetries(state.storage.sql, 1000 + RETRY_BACKOFF_MS[0]!, EVERY);
      expect(eligible.length).toBe(1);
      expect(eligible[0]!.peer_fp).toBe(PEER);
      expect(eligible[0]!.content_hash).toBe(HASH_A);
      expect(eligible[0]!.attempts).toBe(0);
    });
  });

  it("returns a row again after any number of retries that failed", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      const failures = RETRY_BACKOFF_MS.length + 20;
      const last = 1000 + failures * 1_000_000;
      for (let i = 1; i <= failures; i++) retryFailed(sql, PEER, HASH_A, 1000 + i * 1_000_000);
      expect(dueRetries(sql, last + LAST_WAIT - 1, EVERY)).toEqual([]);
      expect(dueRetries(sql, last + LAST_WAIT, EVERY).map((row) => [row.content_hash, row.attempts])).toEqual([[HASH_A, failures]]);
    });
  });

  it("respects the limit argument", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      for (let i = 0; i < 10; i++) {
        const hash = i.toString(16).padStart(64, "0");
        enqueuePending(state.storage.sql, write({ contentHash: hash }));
      }
      const batch = dueRetries(state.storage.sql, LATER, 3);
      expect(batch.length).toBe(3);
    });
  });

  it("orders by next_retry_at ASC (oldest-due first)", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      enqueuePending(state.storage.sql, write({ nowMs: 5000 }));
      enqueuePending(state.storage.sql, write({ contentHash: HASH_B }));  // earlier → due first
      const batch = dueRetries(state.storage.sql, LATER, EVERY);
      expect(batch[0]!.content_hash).toBe(HASH_B);
      expect(batch[1]!.content_hash).toBe(HASH_A);
    });
  });

  it("returns rows due at one time in the order they were handed over", async () => {
    await runInDurableObject(freshStub(), (_, state) => {
      const sql = state.storage.sql;
      for (const contentHash of [HASH_B, HASH_A]) enqueuePending(sql, write({ contentHash }));
      expect(dueRetries(sql, LATER, EVERY).map((row) => row.content_hash)).toEqual([HASH_B, HASH_A]);
      expect(dueRetries(sql, LATER, 1).map((row) => row.content_hash)).toEqual([HASH_B]);
    });
  });
});

// ── commitPending ────────────────────────────────────────────────────────

describe("commitPending", () => {
  it("deletes the row of the write it is given, and no other", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      enqueuePending(sql, write({ contentHash: HASH_B }));
      enqueuePending(sql, write({ peerFingerprint: "sha256:other" }));

      // Another request's write of the same content has a row of its own.
      enqueuePending(sql, write({ sig: OTHER_SIG, nowMs: 2000 }));
      commitPending(sql, write({ sig: OTHER_SIG }));
      expect(listPendingForPeer(sql, PEER).map((row) => [row.content_hash, row.created_at])).toEqual([[HASH_A, 1000], [HASH_B, 1000]]);

      commitPending(sql, write());
      expect(listPendingForPeer(sql, PEER).map((row) => row.content_hash)).toEqual([HASH_B]);
      expect(listPendingForPeer(sql, "sha256:other").map((row) => row.content_hash)).toEqual([HASH_A]);

      // A write the queue does not hold leaves it as it is.
      commitPending(sql, write());
      expect(listPendingForPeer(sql, PEER).map((row) => row.content_hash)).toEqual([HASH_B]);
    });
  });
});

// ── recordFailedAttempt ──────────────────────────────────────────────────

describe("recordFailedAttempt", () => {
  it("increments attempts and pushes next_retry_at forward", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      enqueuePending(state.storage.sql, write());
      retryFailed(state.storage.sql, PEER, HASH_A, 60_000);

      const list = listPendingForPeer(state.storage.sql, PEER);
      expect(list[0]!.attempts).toBe(1);
      expect(list[0]!.next_retry_at).toBe(60_000 + RETRY_BACKOFF_MS[1]!);
      expect(list[0]!.last_attempt_at).toBe(60_000);
    });
  });

  it("counts past the schedule's end, and sets each next retry its last wait on", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      for (let failed = 1; failed <= RETRY_BACKOFF_MS.length + 2; failed++) {
        const at = 60_000 + failed * 1000;
        const next = at + (RETRY_BACKOFF_MS[failed] ?? LAST_WAIT);
        retryFailed(sql, PEER, HASH_A, at);
        expect(listPendingForPeer(sql, PEER).map((row) => [row.attempts, row.last_attempt_at, row.next_retry_at]))
          .toEqual([[failed, at, next]]);
      }
    });
  });

  it("counts a failure of the row it is given, never of another request's of the same content, nor of one that has left", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      enqueuePending(sql, write({ sig: OTHER_SIG, nowMs: 2000 }));
      const [first, second] = listPendingForPeer(sql, PEER);

      recordFailedAttempt(sql, first!, 60_000);
      expect(listPendingForPeer(sql, PEER).map((row) => [row.created_at, row.attempts])).toEqual([[1000, 1], [2000, 0]]);

      commitPending(sql, write());
      recordFailedAttempt(sql, first!, 70_000);
      expect(listPendingForPeer(sql, PEER)).toEqual([second]);
    });
  });
});

// ── listPendingForPeer ───────────────────────────────────────────────────

describe("listPendingForPeer", () => {
  it("lists writes handed over at one time in the order they were", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      for (const contentHash of [HASH_B, HASH_A]) enqueuePending(sql, write({ contentHash }));
      expect(listPendingForPeer(sql, PEER).map((row) => row.content_hash)).toEqual([HASH_B, HASH_A]);
    });
  });

  it("returns rows ordered by created_at ASC", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      enqueuePending(state.storage.sql, write({ nowMs: 5000 }));
      enqueuePending(state.storage.sql, write({ contentHash: HASH_B }));
      const list = listPendingForPeer(state.storage.sql, PEER);
      expect(list.map(r => r.content_hash)).toEqual([HASH_B, HASH_A]);
    });
  });

  it("returns empty list for unknown peer", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      expect(listPendingForPeer(state.storage.sql, "unknown")).toEqual([]);
    });
  });

  it("scopes strictly to the requested peer (no cross-peer leak)", async () => {
    const stub = freshStub();
    const PEER_OTHER = "sha256:other";
    await runInDurableObject(stub, async (_, state) => {
      enqueuePending(state.storage.sql, write());
      enqueuePending(state.storage.sql, write({ peerFingerprint: PEER_OTHER }));
      const a = listPendingForPeer(state.storage.sql, PEER);
      const b = listPendingForPeer(state.storage.sql, PEER_OTHER);
      expect(a.length).toBe(1);
      expect(b.length).toBe(1);
      expect(a[0]!.peer_fp).toBe(PEER);
      expect(b[0]!.peer_fp).toBe(PEER_OTHER);
    });
  });
});

// ── request_hash: the request a pending row's signature covers ────────────

describe("request_hash column (ADR-0007, amended 2026-12-24)", () => {
  const REQUEST = asDigest("1".repeat(64));

  it("a pending row names its request to the peer's listing and to the retry that is due", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write({ requestHash: REQUEST }));
      enqueuePending(sql, write({ contentHash: HASH_B, nowMs: 2000 }));

      expect(listPendingForPeer(sql, PEER).map((row) => [row.content_hash, row.request_hash]))
        .toEqual([[HASH_A, REQUEST], [HASH_B, null]]);
      const due = dueRetries(sql, 2000 + RETRY_BACKOFF_MS[0]!, EVERY);
      expect(due.map((row) => [row.content_hash, row.request_hash]))
        .toEqual([[HASH_A, REQUEST], [HASH_B, null]]);
    });
  });

  it("a second enqueue of a row leaves the request the first one named", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write({ requestHash: REQUEST }));
      enqueuePending(sql, write({ requestHash: asDigest("2".repeat(64)), nowMs: 1500 }));
      expect(listPendingForPeer(sql, PEER).map((row) => row.request_hash)).toEqual([REQUEST]);
    });
  });

  it("a failed attempt leaves the row's request as it was", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write({ requestHash: REQUEST }));
      retryFailed(sql, PEER, HASH_A, 40_000);
      const rows = listPendingForPeer(sql, PEER);
      expect(rows.map((row) => [row.attempts, row.request_hash])).toEqual([[1, REQUEST]]);
    });
  });
});

// ── the write a row stands for (ADR-0012, amended 2026-12-24) ─────────────

describe("a pending row holds its write", () => {
  const REQUEST = asDigest("1".repeat(64));

  it("keeps the content type, the bead, the origins and the peer's reference its write named", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write({
        contentType: "note/v1", beadId: "bead-1", origins: ORIGINS, prevPeerRef: HASH_B, requestHash: REQUEST,
      }));
      const held = (row: { content_type: string; bead_id: string | null; origins: string | null; prev_peer_ref: string | null }) =>
        [row.content_type, row.bead_id, row.origins, row.prev_peer_ref];
      expect(listPendingForPeer(sql, PEER).map(held)).toEqual([["note/v1", "bead-1", ORIGINS, HASH_B]]);
      expect(dueRetries(sql, LATER, EVERY).map(held)).toEqual([["note/v1", "bead-1", ORIGINS, HASH_B]]);
    });
  });

  it("is the write it was kept from, made at the time a retry gives it", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const kept = write({
        contentType: "note/v1", beadId: "bead-1", origins: ORIGINS, prevPeerRef: HASH_B, requestHash: REQUEST,
      });
      enqueuePending(sql, kept);
      const [row] = listPendingForPeer(sql, PEER);
      const made = writeOf(row!, 90_000);
      const bytes = (blob: Uint8Array) => Array.from(new Uint8Array(blob));
      expect({ ...made, cert: bytes(made.cert), sig: bytes(made.sig) })
        .toEqual({ ...kept, cert: bytes(kept.cert), sig: bytes(kept.sig), nowMs: 90_000 });
    });
  });

  it("a write that names no bead and no origins is a row with none", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      expect(listPendingForPeer(sql, PEER).map((row) => [row.content_type, row.bead_id, row.origins, row.prev_peer_ref]))
        .toEqual([["bead/v1", null, null, null]]);
    });
  });
});

// ── earliestRetryAt ──────────────────────────────────────────────────────

describe("earliestRetryAt", () => {
  it("is null for a queue with no row", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      expect(earliestRetryAt(state.storage.sql)).toBeNull();
    });
  });

  it("is the soonest retry of the rows in the queue", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write({ nowMs: 9000 }));
      enqueuePending(sql, write({ contentHash: HASH_B, nowMs: 4000 }));
      expect(earliestRetryAt(sql)).toBe(4000 + RETRY_BACKOFF_MS[0]!);
      // A failed attempt moves that row's retry past the other's.
      retryFailed(sql, PEER, HASH_B, 50_000);
      expect(earliestRetryAt(sql)).toBe(9000 + RETRY_BACKOFF_MS[0]!);
    });
  });

  it("counts a row whatever its retries: a queue of one that failed past the schedule's end has a next retry", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      const failures = RETRY_BACKOFF_MS.length + 1;
      for (let i = 1; i <= failures; i++) retryFailed(sql, PEER, HASH_A, 60_000 + i);
      expect(earliestRetryAt(sql)).toBe(60_000 + failures + LAST_WAIT);
    });
  });
});

// ── resumeSpentRows ──────────────────────────────────────────────────────

describe("resumeSpentRows", () => {
  it("makes a row whose retries were spent due, its count kept, and leaves every other row's retry as it is", async () => {
    await runInDurableObject(freshStub(), (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      enqueuePending(sql, write({ contentHash: HASH_B, nowMs: 9000 }));
      // A row whose fifth retry had failed, as the queue once left one.
      sql.exec(
        "UPDATE pending_attestations SET attempts = 5, last_attempt_at = 8000, next_retry_at = 9007199254740991 WHERE content_hash = ?",
        HASH_A,
      );
      const rows = () => listPendingForPeer(sql, PEER).map((row) => [row.content_hash, row.attempts, row.last_attempt_at, row.next_retry_at]);
      expect(dueRetries(sql, LATER, EVERY).map((row) => row.content_hash)).toEqual([HASH_B]);

      resumeSpentRows(sql, 20_000);

      const resumed = [[HASH_A, 5, 8000, 20_000], [HASH_B, 0, null, 9000 + RETRY_BACKOFF_MS[0]!]];
      expect(rows()).toEqual(resumed);
      expect(dueRetries(sql, 20_000, EVERY).map((row) => row.content_hash)).toEqual([HASH_A]);
      // A store that starts again finds no such row.
      resumeSpentRows(sql, 30_000);
      expect(rows()).toEqual(resumed);
    });
  });
});

// ── the queue's index ────────────────────────────────────────────────────

describe("the queue's index", () => {
  it("each read the alarm makes of the queue goes by it, and the start's update of spent rows", async () => {
    await runInDurableObject(freshStub(), (_, state) => {
      const sql = state.storage.sql;
      const plans: string[] = [];
      // The same statements, asked for their plan.
      const planned: SqlExecutor = {
        exec: (query, ...bindings) => {
          const steps = sql.exec(`EXPLAIN QUERY PLAN ${query}`, ...bindings).toArray();
          plans.push(steps.map((step) => String(step["detail"])).join("; "));
          return { toArray: () => [] };
        },
      };
      dueRetries(planned, 1_000, EVERY);
      earliestRetryAt(planned);
      resumeSpentRows(planned, 1_000);
      expect(plans.length).toBe(3);
      for (const plan of plans) expect(plan).toMatch(/USING (COVERING )?INDEX pending_attestations_due\b/);
    });
  });
});

/** A row with its blobs as lists of bytes: SQLite gives a blob it reads as an ArrayBuffer, and a write's is a view. */
function whole(row: PeerAttestation | null) {
  return row === null ? null : {
    ...row, cert: Array.from(new Uint8Array(row.cert)), sig: Array.from(new Uint8Array(row.sig)),
  };
}

// ── landAttestation ──────────────────────────────────────────────────────

describe("landAttestation", () => {
  const REQUEST = asDigest("1".repeat(64));
  const HASH_C = "c".repeat(64);

  /** The write of the one row due in a queue a test wrote one row to, made at `nowMs`. */
  function theDueWrite(sql: SqlStorage, nowMs: number): AttestationWrite {
    const due = dueRetries(sql, LATER, EVERY);
    expect(due.length).toBe(1);
    return writeOf(due[0]!, nowMs);
  }

  it("writes the row of a write no row waits for, and answers it", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const row = landAttestation(sql, write());
      expect([row.seq, row.content_hash, row.created_at]).toEqual([1, HASH_A, 1000]);
      expect(listAttestationsForPeer(sql, PEER).map(whole)).toEqual([whole(row)]);
    });
  });

  it("writes the row the write would have made, after the chain's head, and deletes the pending row", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      // The write failed while the chain was empty, and another landed since.
      enqueuePending(sql, write({
        contentType: "note/v1", beadId: "bead-1", origins: ORIGINS, prevPeerRef: HASH_C, requestHash: REQUEST,
      }));
      appendAttestation(sql, write({ contentHash: HASH_B, sig: new Uint8Array([7]), nowMs: 2000 }));

      const landed = landAttestation(sql, theDueWrite(sql, 90_000));

      const chain = listAttestationsForPeer(sql, PEER);
      expect(whole(chain[1]!)).toEqual(whole(landed));
      expect(chain.map((row) => [row.seq, row.content_hash, row.prev_self_ref])).toEqual([
        [1, HASH_B, null],
        [2, HASH_A, HASH_B],
      ]);
      const row = chain[1]!;
      expect({
        content_type: row.content_type, scope: row.scope, bead_id: row.bead_id, origins: row.origins,
        request_hash: row.request_hash, prev_peer_ref: row.prev_peer_ref, created_at: row.created_at,
        cert: Array.from(new Uint8Array(row.cert)), sig: Array.from(new Uint8Array(row.sig)),
      }).toEqual({
        content_type: "note/v1", scope: SCOPE, bead_id: "bead-1", origins: ORIGINS,
        request_hash: REQUEST, prev_peer_ref: HASH_C, created_at: 90_000,
        cert: Array.from(CERT), sig: Array.from(SIG),
      });
      expect(listPendingForPeer(sql, PEER)).toEqual([]);
    });
  });

  it("writes nothing more for a write that is in the chain, and deletes the pending row", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      // The first attempt landed, and its answer was lost.
      const first = appendAttestation(sql, write({ nowMs: 1000 }));
      enqueuePending(sql, write());

      // The row the first attempt made is the answer, whoever asks.
      expect(whole(landAttestation(sql, theDueWrite(sql, 90_000)))).toEqual(whole(first));
      expect(whole(landAttestation(sql, write({ nowMs: 95_000 })))).toEqual(whole(first));

      expect(listAttestationsForPeer(sql, PEER).map((row) => [row.seq, row.content_hash, row.created_at]))
        .toEqual([[1, HASH_A, 1000]]);
      expect(listPendingForPeer(sql, PEER)).toEqual([]);
    });
  });

  it("writes a second row for the same content under another request's signature", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      landAttestation(sql, write({ sig: OTHER_SIG, nowMs: 2000 }));
      // The first request's still waits, and lands as its own row.
      landAttestation(sql, theDueWrite(sql, 90_000));

      expect(listAttestationsForPeer(sql, PEER).map((row) => [row.seq, row.content_hash, row.prev_self_ref, row.created_at]))
        .toEqual([[1, HASH_A, null, 2000], [2, HASH_A, HASH_A, 90_000]]);
      expect(listPendingForPeer(sql, PEER)).toEqual([]);
    });
  });

  it("looks for the write in its own peer's chain", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      // Another peer's row has the same content and the same signature bytes.
      appendAttestation(sql, write({ peerFingerprint: "sha256:other", nowMs: 1000 }));
      enqueuePending(sql, write());

      landAttestation(sql, theDueWrite(sql, 90_000));

      expect(listAttestationsForPeer(sql, PEER).map((row) => [row.seq, row.prev_self_ref])).toEqual([[1, null]]);
      expect(listAttestationsForPeer(sql, "sha256:other").length).toBe(1);
    });
  });

  it("a step that fails after the row is written leaves neither change, run as the store runs it", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      enqueuePending(sql, write());
      // The step's last statement is refused, after the chain's row is written.
      sql.exec(
        "CREATE TRIGGER refuse_delete BEFORE DELETE ON pending_attestations " +
        "BEGIN SELECT RAISE(ABORT, 'refused by the test'); END",
      );
      expect(() => state.storage.transactionSync(() => landAttestation(sql, theDueWrite(sql, 90_000))))
        .toThrow("refused by the test");
      expect(listAttestationsForPeer(sql, PEER)).toEqual([]);
      expect(listPendingForPeer(sql, PEER).map((pending) => pending.attempts)).toEqual([0]);

      sql.exec("DROP TRIGGER refuse_delete");
      state.storage.transactionSync(() => landAttestation(sql, theDueWrite(sql, 95_000)));
      expect(listAttestationsForPeer(sql, PEER).map((row) => [row.seq, row.created_at])).toEqual([[1, 95_000]]);
      expect(listPendingForPeer(sql, PEER)).toEqual([]);
    });
  });
});
