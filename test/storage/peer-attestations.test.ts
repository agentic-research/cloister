/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  appendAttestation,
  attestationOfWrite,
  attestationsForBead,
  lastAttestationForPeer,
  listAttestationsForPeer,
  type AttestationWrite,
  type PeerAttestation,
} from "../../src/storage/peer-attestations.ts";
import { asDigest } from "../../src/storage/types.ts";

let counter = 0;
function freshStub() {
  return env.TRUST_STORE.get(
    env.TRUST_STORE.idFromName(`peer-attestations-test-${counter++}-${Math.random()}`),
  );
}

const PEER  = "sha256:abc123";
const PEER2 = "sha256:def456";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const SCOPE  = "tool:bead_create:/r/foo";
const CERT   = new Uint8Array([0xCA, 0xFE]);
const SIG    = new Uint8Array([0xBA, 0xBE]);

/** A write of PEER's that attests HASH_A, and `over`. */
function write(over: Partial<AttestationWrite> = {}): AttestationWrite {
  return {
    peerFingerprint: PEER,
    contentHash:     HASH_A,
    contentType:     "bead/v1",
    scope:           SCOPE,
    cert:            CERT,
    sig:             SIG,
    requestHash:     null,
    prevPeerRef:     null,
    nowMs:           1_000,
    ...over,
  };
}

// ── lastAttestationForPeer ───────────────────────────────────────────────

describe("lastAttestationForPeer", () => {
  it("returns null when no rows exist for the peer", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      expect(lastAttestationForPeer(state.storage.sql, PEER)).toBeNull();
    });
  });

  it("returns the highest-seq row for the peer", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      appendAttestation(state.storage.sql, write({ contentHash: HASH_A }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_B }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_C }));
      const last = lastAttestationForPeer(state.storage.sql, PEER);
      expect(last).not.toBeNull();
      expect(last!.seq).toBe(3);
      expect(last!.content_hash).toBe(HASH_C);
    });
  });
});

// ── listAttestationsForPeer ──────────────────────────────────────────────

describe("listAttestationsForPeer", () => {
  it("returns rows ordered by seq ASC", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      appendAttestation(state.storage.sql, write({ contentHash: HASH_A }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_B }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_C }));
      const list = listAttestationsForPeer(state.storage.sql, PEER);
      expect(list.map(r => r.seq)).toEqual([1, 2, 3]);
      expect(list.map(r => r.content_hash)).toEqual([HASH_A, HASH_B, HASH_C]);
    });
  });

  it("respects fromSeq for incremental tail reads", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      appendAttestation(state.storage.sql, write({ contentHash: HASH_A }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_B }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_C }));
      const tail = listAttestationsForPeer(state.storage.sql, PEER, { fromSeq: 2 });
      expect(tail.map(r => r.seq)).toEqual([2, 3]);
    });
  });

  it("respects the limit argument", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      appendAttestation(state.storage.sql, write({ contentHash: HASH_A }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_B }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_C }));
      const limited = listAttestationsForPeer(state.storage.sql, PEER, { limit: 2 });
      expect(limited.length).toBe(2);
    });
  });

  it("scopes strictly to the requested peer (no cross-peer leak)", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      appendAttestation(state.storage.sql, write({ peerFingerprint: PEER }));
      appendAttestation(state.storage.sql, write({ peerFingerprint: PEER2 }));
      const list = listAttestationsForPeer(state.storage.sql, PEER2);
      expect(list.length).toBe(1);
      expect(list[0]!.peer_fingerprint).toBe(PEER2);
    });
  });
});

// ── attestationOfWrite ─────────────────────────────────────────────────

/** A row with its blobs as lists of bytes: SQLite gives a blob it reads as an ArrayBuffer, and a write's is a view. */
function whole(row: PeerAttestation | null) {
  return row === null ? null : {
    ...row, cert: Array.from(new Uint8Array(row.cert)), sig: Array.from(new Uint8Array(row.sig)),
  };
}

describe("attestationOfWrite", () => {
  const OTHER_SIG = new Uint8Array([0xBA, 0xBF]);

  it("finds the row one request wrote, by its peer, its content and its signature", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const first = appendAttestation(sql, write({ contentHash: HASH_A }));
      const second = appendAttestation(sql, write({ contentHash: HASH_B, sig: OTHER_SIG }));
      expect([first.seq, second.seq]).toEqual([1, 2]);
      expect(whole(attestationOfWrite(sql, PEER, HASH_A, SIG))).toEqual(whole(first));
      expect(whole(attestationOfWrite(sql, PEER, HASH_B, OTHER_SIG))).toEqual(whole(second));
    });
  });

  it("finds none where the content, the signature or the peer is another's", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      appendAttestation(sql, write({ contentHash: HASH_A }));
      expect(attestationOfWrite(sql, PEER, HASH_C, SIG)).toBeNull();
      // The same content, attested by another request: its row is not this one's.
      expect(attestationOfWrite(sql, PEER, HASH_A, OTHER_SIG)).toBeNull();
      expect(attestationOfWrite(sql, PEER2, HASH_A, SIG)).toBeNull();
    });
  });

  it("finds none in a chain with no row", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      expect(attestationOfWrite(state.storage.sql, PEER, HASH_A, SIG)).toBeNull();
    });
  });
});

// ── appendAttestation ────────────────────────────────────────────────────

describe("appendAttestation", () => {
  it("links each row to the one before it: a peer's first is seq 1 and links to none", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const rows = [
        appendAttestation(sql, write({ contentHash: HASH_A, nowMs: 1_000 })),
        appendAttestation(sql, write({ contentHash: HASH_B, nowMs: 2_000 })),
        // Content the chain attests already is a row of its own.
        appendAttestation(sql, write({ contentHash: HASH_B, nowMs: 3_000 })),
        appendAttestation(sql, write({ contentHash: HASH_A, nowMs: 4_000 })),
      ];
      const chain = [
        [1, HASH_A, null, 1_000],
        [2, HASH_B, HASH_A, 2_000],
        [3, HASH_B, HASH_B, 3_000],
        [4, HASH_A, HASH_B, 4_000],
      ];
      expect(rows.map((row) => [row.seq, row.content_hash, row.prev_self_ref, row.created_at])).toEqual(chain);
      expect(listAttestationsForPeer(sql, PEER).map((row) => [row.seq, row.content_hash, row.prev_self_ref, row.created_at]))
        .toEqual(chain);
    });
  });

  it("returns the row it wrote, which a read returns too", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const row = appendAttestation(sql, write({
        contentType: "note/v1", beadId: "bead-a", origins: "[]", prevPeerRef: HASH_C,
        requestHash: asDigest("1".repeat(64)), nowMs: 5_000,
      }));
      expect({ ...row, cert: Array.from(row.cert), sig: Array.from(row.sig) }).toEqual({
        peer_fingerprint: PEER, seq: 1, prev_self_ref: null, prev_peer_ref: HASH_C,
        content_hash: HASH_A, content_type: "note/v1", scope: SCOPE,
        cert: Array.from(CERT), sig: Array.from(SIG), created_at: 5_000,
        bead_id: "bead-a", origins: "[]", request_hash: "1".repeat(64),
      });
      expect(lastAttestationForPeer(sql, PEER)).toEqual({ ...row, cert: expect.anything(), sig: expect.anything() });
    });
  });

  it("keeps each peer's chain apart", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      appendAttestation(sql, write({ contentHash: HASH_A }));
      const other = appendAttestation(sql, write({ peerFingerprint: PEER2, contentHash: HASH_B }));
      expect([other.seq, other.prev_self_ref]).toEqual([1, null]);
      const next = appendAttestation(sql, write({ contentHash: HASH_C }));
      expect([next.seq, next.prev_self_ref]).toEqual([2, HASH_A]);
    });
  });
});

// ── The chain's rule, held by the table ──────────────────────────────────

describe("the peer_attestations table holds the chain's rule (ADR-0012, amended 2026-12-24)", () => {
  const TRIGGER = ": SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)";
  const SEQ_REFUSED = `peer_attestations: seq does not follow the peer's last row${TRIGGER}`;
  const LINK_REFUSED =
    `peer_attestations: prev_self_ref is not the content_hash of the peer's last row${TRIGGER}`;
  const CHANGE_REFUSED = `peer_attestations: a row never changes${TRIGGER}`;

  /** Add a row that says its own place in PEER's chain, by the verb given. */
  function insert(sql: SqlStorage, seq: number | null, link: string | null, verb = "INSERT", peer = PEER): void {
    sql.exec(
      `${verb} INTO peer_attestations
         (peer_fingerprint, seq, prev_self_ref, content_hash, content_type, scope, cert, sig, created_at)
       VALUES (?, ?, ?, ?, 'bead/v1', ?, ?, ?, 9000)`,
      peer, seq, link, HASH_C, SCOPE, CERT, SIG,
    );
  }

  /** Each peer's chain, as the table holds it. */
  function chains(sql: SqlStorage) {
    return sql.exec("SELECT * FROM peer_attestations ORDER BY peer_fingerprint, seq").toArray();
  }

  it("takes the row that follows a peer's last one, and a first row that links to none", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      insert(sql, 1, null);
      insert(sql, 2, HASH_C);
      insert(sql, 1, null, "INSERT", PEER2);
      expect(chains(sql).map((row) => [row["peer_fingerprint"], row["seq"], row["prev_self_ref"]])).toEqual([
        [PEER, 1, null], [PEER, 2, HASH_C], [PEER2, 1, null],
      ]);
    });
  });

  it("refuses a row out of its place, whatever its statement does on a conflict, and writes nothing", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      appendAttestation(sql, write({ contentHash: HASH_A }));
      appendAttestation(sql, write({ contentHash: HASH_B }));
      const before = chains(sql);
      const cases: [string, number | null, string | null, string, string?][] = [
        // The next row is seq 3, and links to HASH_B.
        ["a gap",                                  4,    HASH_B,         SEQ_REFUSED],
        ["the last row's seq again",               2,    HASH_B,         SEQ_REFUSED],
        ["a seq before the first",                 0,    HASH_B,         SEQ_REFUSED],
        ["no seq",                                 null, HASH_B,         SEQ_REFUSED],
        ["a link to an earlier row, a fork",       3,    HASH_A,         LINK_REFUSED],
        ["a link to no row",                       3,    "f".repeat(64), LINK_REFUSED],
        ["no link",                                3,    null,           LINK_REFUSED],
        ["a peer's first row at another seq",      2,    null,           SEQ_REFUSED,  PEER2],
        ["a peer's first row with another's link", 1,    HASH_B,         LINK_REFUSED, PEER2],
      ];
      for (const verb of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE", "INSERT OR FAIL"]) {
        for (const [label, seq, link, refusal, peer] of cases) {
          expect(() => insert(sql, seq, link, verb, peer), `${verb}: ${label}`).toThrow(new Error(refusal));
        }
      }
      expect(chains(sql)).toEqual(before);
    });
  });

  it("refuses to change a row it holds, in any column", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      appendAttestation(sql, write({ contentHash: HASH_A }));
      appendAttestation(sql, write({ contentHash: HASH_B }));
      const before = chains(sql);
      const columns = Object.keys(before[0]!);
      expect(columns).toContain("content_hash");
      for (const column of columns) {
        expect(() => sql.exec(`UPDATE peer_attestations SET ${column} = ${column} WHERE seq = 1`), column)
          .toThrow(new Error(CHANGE_REFUSED));
      }
      expect(chains(sql)).toEqual(before);
    });
  });
});

// ── End-to-end: chain re-derivation from disclosed rows ──────────────────

describe("disclosure-endpoint round-trip", () => {
  it("a third-party verifier can reconstruct the chain from the disclosed rows", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      appendAttestation(state.storage.sql, write({ contentHash: HASH_A }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_B }));
      appendAttestation(state.storage.sql, write({ contentHash: HASH_C }));

      // Simulate a third-party disclosure consumer: they get the rows
      // via the (future) /interlace/peers/{fp} endpoint and verify the
      // chain is internally consistent.
      const chain = listAttestationsForPeer(state.storage.sql, PEER);
      expect(chain.length).toBe(3);

      // seq starts at 1 and increments by 1
      expect(chain[0]!.seq).toBe(1);
      expect(chain[1]!.seq).toBe(2);
      expect(chain[2]!.seq).toBe(3);

      // genesis prev_self_ref is null
      expect(chain[0]!.prev_self_ref).toBeNull();

      // each subsequent prev_self_ref points at previous content_hash
      expect(chain[1]!.prev_self_ref).toBe(chain[0]!.content_hash);
      expect(chain[2]!.prev_self_ref).toBe(chain[1]!.content_hash);
    });
  });
});

// ── cloister-c8b907 sub-bead 1: bead_id column + attestationsForBead ─────

describe("bead_id column (cloister-c8b907)", () => {
  it("a write that names its bead is a row that names it", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const row = appendAttestation(state.storage.sql, write({ beadId: "cloister-1abcde" }));
      expect(row.bead_id).toBe("cloister-1abcde");
      expect(lastAttestationForPeer(state.storage.sql, PEER)?.bead_id).toBe("cloister-1abcde");
    });
  });

  it("a write that names no bead is a row whose bead_id is null (an attestation of something other than a bead)", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const row = appendAttestation(state.storage.sql, write());
      expect(row.bead_id).toBeNull();
      expect(lastAttestationForPeer(state.storage.sql, PEER)?.bead_id).toBeNull();
    });
  });

  it("attestationsForBead returns rows matching the bead_id, ordered by created_at", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      // Two attestations for bead "cloister-aaa" (one per peer), one for bead "cloister-bbb".
      appendAttestation(state.storage.sql, write({
        peerFingerprint: PEER, contentHash: HASH_A, beadId: "cloister-aaa", nowMs: 1_000,
      }));
      appendAttestation(state.storage.sql, write({
        peerFingerprint: PEER2, contentHash: HASH_B, beadId: "cloister-aaa", nowMs: 2_000,
      }));
      appendAttestation(state.storage.sql, write({
        peerFingerprint: PEER, contentHash: HASH_C, beadId: "cloister-bbb", nowMs: 3_000,
      }));

      const aaa = attestationsForBead(state.storage.sql, "cloister-aaa");
      expect(aaa.length).toBe(2);
      expect(aaa[0]!.created_at).toBe(1_000);
      expect(aaa[1]!.created_at).toBe(2_000);
      expect(aaa.map((r) => r.peer_fingerprint).sort()).toEqual([PEER, PEER2].sort());

      const bbb = attestationsForBead(state.storage.sql, "cloister-bbb");
      expect(bbb.length).toBe(1);
      expect(bbb[0]!.content_hash).toBe(HASH_C);

      const missing = attestationsForBead(state.storage.sql, "cloister-doesnotexist");
      expect(missing).toEqual([]);
    });
  });

  it("attestationsForBead orders rows made at one time by their place in the chain, whichever was written first", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const at = { beadId: "cloister-aaa", nowMs: 1_000 };
      appendAttestation(state.storage.sql, write({ peerFingerprint: PEER, contentHash: HASH_A, nowMs: 1_000 }));
      appendAttestation(state.storage.sql, write({ ...at, peerFingerprint: PEER, contentHash: HASH_B }));
      appendAttestation(state.storage.sql, write({ ...at, peerFingerprint: PEER2, contentHash: HASH_C }));

      expect(attestationsForBead(state.storage.sql, "cloister-aaa").map((row) => [row.seq, row.content_hash]))
        .toEqual([[1, HASH_C], [2, HASH_B]]);
    });
  });

  it("TrustStore.attestationsForBead RPC surfaces the audit query for operators (cloister-dea77c)", async () => {
    // The `attestationsForBead` helper is exported from the storage
    // module for in-DO calls; the TrustStore class also exposes it as an
    // RPC method so operator-facing tooling can audit a bead without
    // needing direct DO storage access. This test exercises the RPC
    // surface (not the helper directly) to pin the operator-facing
    // contract.
    const stub = freshStub();
    const beadId = "cloister-rpc-test";
    await runInDurableObject(stub, async (instance, state) => {
      appendAttestation(state.storage.sql, write({ contentHash: HASH_A, beadId, nowMs: 100_000 }));
      const rpc = instance as unknown as {
        attestationsForBead(beadId: string): unknown[];
      };
      const rows = rpc.attestationsForBead(beadId);
      expect(rows.length).toBe(1);
      const row = rows[0] as { bead_id: string; content_hash: string };
      expect(row.bead_id).toBe(beadId);
      expect(row.content_hash).toBe(HASH_A);
    });
  });

  it("§13.4 audit-chain reconstitution: bead_id lets the audit query recover (bead, content_hash) pairs after BeadStore-DO deprecation", async () => {
    // This is the LOAD-BEARING property for cloister-c8b907's migration:
    // after the BeadStore DO retires, the bead row in rsry/bd has no
    // content_hash column. The orchestrator's TrustStore attestation
    // row carries both bead_id AND content_hash; this test pins the
    // recovery query.
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      // Simulate the orchestrator's bead_create call: BlobStore.put →
      // bead_id from rsry → the attestation of (content_hash, bead_id).
      appendAttestation(state.storage.sql, write({
        contentHash: HASH_A, beadId: "cloister-deadbeef", nowMs: 42_000,
      }));

      // Audit query: "what's the content_hash for cloister-deadbeef?"
      const found = attestationsForBead(state.storage.sql, "cloister-deadbeef");
      expect(found.length).toBe(1);
      expect(found[0]!.content_hash).toBe(HASH_A);
      // The §13.4 invariant: bead → attestation → content_hash. Recovered.
    });
  });
});

// ── request_hash: the request a row's signature covers ────────────────────

describe("request_hash column (ADR-0007, amended 2026-12-24)", () => {
  const REQUEST_A = asDigest("1".repeat(64));
  const REQUEST_B = asDigest("2".repeat(64));

  it("a row names the request its signature covers, in the write's result and in every read", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const first = appendAttestation(sql, write({
        contentHash: HASH_A, requestHash: REQUEST_A, beadId: "bead-a", nowMs: 1_000,
      }));
      const second = appendAttestation(sql, write({
        contentHash: HASH_B, requestHash: REQUEST_B, beadId: "bead-b", nowMs: 2_000,
      }));

      expect([first.request_hash, second.request_hash]).toEqual([REQUEST_A, REQUEST_B]);
      expect(lastAttestationForPeer(sql, PEER)?.request_hash).toBe(REQUEST_B);
      expect(listAttestationsForPeer(sql, PEER).map((row) => row.request_hash)).toEqual([REQUEST_A, REQUEST_B]);
      expect(attestationsForBead(sql, "bead-b").map((row) => row.request_hash)).toEqual([REQUEST_B]);
      // What a read returns is what the write returned.
      expect(lastAttestationForPeer(sql, PEER)).toEqual({ ...second, cert: expect.anything(), sig: expect.anything() });
    });
  });

  it("a row written with no request names none, in the write's result and in every read", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const written = appendAttestation(sql, write({ requestHash: null, beadId: "bead-a" }));
      expect(written.request_hash).toBeNull();
      expect(lastAttestationForPeer(sql, PEER)?.request_hash).toBeNull();
      expect(listAttestationsForPeer(sql, PEER).map((row) => row.request_hash)).toEqual([null]);
      expect(attestationsForBead(sql, "bead-a").map((row) => row.request_hash)).toEqual([null]);
    });
  });
});
