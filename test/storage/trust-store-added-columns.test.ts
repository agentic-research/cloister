/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The columns the trust store has added to its tables since it first made
// them (`initSchema`, `src/trust-store.ts`). `CREATE TABLE IF NOT EXISTS`
// adds no column to a table that exists, so a store that starts on a table an
// earlier version made adds each column the table lacks, and a row written
// before a column reads as NULL there: it names no bead, makes no provenance
// claim, and kept no request (ADR-0007, amended 2026-12-24).

import { describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { lastAttestationForPeer, listAttestationsForPeer } from "../../src/storage/peer-attestations.ts";
import { enqueuePending, listPendingForPeer } from "../../src/storage/pending-attestations.ts";
import { asDigest } from "../../src/storage/types.ts";

/** A trust store of its own for one test. */
function trustStore(name: string) {
  return env.TRUST_STORE.get(env.TRUST_STORE.idFromName(name));
}

/** `peer_attestations` as the store first made it. */
const FIRST_ATTESTATIONS = `CREATE TABLE peer_attestations (
  peer_fingerprint TEXT NOT NULL,
  seq              INTEGER NOT NULL,
  prev_self_ref    TEXT,
  prev_peer_ref    TEXT,
  content_hash     TEXT NOT NULL,
  content_type     TEXT NOT NULL,
  scope            TEXT NOT NULL,
  cert             BLOB NOT NULL,
  sig              BLOB NOT NULL,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (peer_fingerprint, seq)
)`;

/** `pending_attestations` as the store made it before a row named its request. */
const EARLIER_PENDING = `CREATE TABLE pending_attestations (
  peer_fp        TEXT NOT NULL,
  content_hash   TEXT NOT NULL,
  scope          TEXT NOT NULL,
  cert           BLOB NOT NULL,
  sig            BLOB NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  next_retry_at  INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  last_attempt_at INTEGER,
  PRIMARY KEY (peer_fp, content_hash)
)`;

const PEER = "sha256:abc123";
const HASH = "a".repeat(64);
const REQUEST = asDigest("b".repeat(64));
const SCOPE = "tool:bead_create:/r/foo";
const CERT = new Uint8Array([0xCA, 0xFE]);
const SIG = new Uint8Array([0xBA, 0xBE]);

/** A table's columns, in the table's order. */
const columns = (sql: SqlStorage, table: string): string[] =>
  sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((column) => column.name);

/** The names of a table's indexes that a statement made. */
const indexes = (sql: SqlStorage, table: string): string[] =>
  sql.exec<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name", table,
  ).toArray().map((index) => index.name);

describe("the columns the trust store has added to its tables", () => {
  it("a store that makes its tables makes them with every column", async () => {
    const stub = trustStore("added-columns-new");
    await stub.getLeaseCounter(PEER);
    await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      expect(columns(sql, "peer_attestations")).toEqual([
        "peer_fingerprint", "seq", "prev_self_ref", "prev_peer_ref", "content_hash",
        "content_type", "scope", "cert", "sig", "created_at", "bead_id", "origins", "request_hash",
      ]);
      expect(columns(sql, "pending_attestations")).toEqual([
        "peer_fp", "content_hash", "scope", "cert", "sig", "attempts",
        "next_retry_at", "created_at", "last_attempt_at", "request_hash",
      ]);
      expect(indexes(sql, "peer_attestations")).toEqual(["peer_attestations_bead_id", "peer_attestations_content"]);
    });
  });

  it("peer_attestations as first made gains each column and its index, and a row written before them names none", async () => {
    const stub = trustStore("added-columns-attestations");
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE peer_attestations");
      sql.exec(FIRST_ATTESTATIONS);
      sql.exec(
        "INSERT INTO peer_attestations VALUES (?, 1, NULL, NULL, ?, 'bead/v1', ?, ?, ?, 1000)",
        PEER, HASH, SCOPE, CERT, SIG,
      );
      expect(indexes(sql, "peer_attestations")).toEqual([]);

      // The schema step the store runs as it starts. The method is private,
      // and TypeScript checks a private member named in brackets.
      instance["initSchema"]();

      expect(columns(sql, "peer_attestations")).toEqual([
        "peer_fingerprint", "seq", "prev_self_ref", "prev_peer_ref", "content_hash",
        "content_type", "scope", "cert", "sig", "created_at", "bead_id", "origins", "request_hash",
      ]);
      expect(indexes(sql, "peer_attestations")).toEqual(["peer_attestations_bead_id", "peer_attestations_content"]);
      const row = lastAttestationForPeer(sql, PEER);
      expect(row?.seq).toBe(1);
      expect(row?.content_hash).toBe(HASH);
      expect([row?.bead_id, row?.origins, row?.request_hash]).toEqual([null, null, null]);
      expect(listAttestationsForPeer(sql, PEER).map((each) => each.request_hash)).toEqual([null]);
    });
  });

  it("pending_attestations made before the column gains it, and a row enqueued before it names no request", async () => {
    const stub = trustStore("added-columns-pending");
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE pending_attestations");
      sql.exec(EARLIER_PENDING);
      sql.exec(
        "INSERT INTO pending_attestations VALUES (?, ?, ?, ?, ?, 0, 31000, 1000, NULL)",
        PEER, HASH, SCOPE, CERT, SIG,
      );

      instance["initSchema"]();

      expect(columns(sql, "pending_attestations")).toEqual([
        "peer_fp", "content_hash", "scope", "cert", "sig", "attempts",
        "next_retry_at", "created_at", "last_attempt_at", "request_hash",
      ]);
      expect(indexes(sql, "pending_attestations")).toEqual(["pending_attestations_next_retry"]);
      expect(listPendingForPeer(sql, PEER).map((row) => [row.content_hash, row.request_hash])).toEqual([[HASH, null]]);
      // A row enqueued after it names its request.
      enqueuePending(sql, {
        peerFp: PEER, contentHash: "c".repeat(64), scope: SCOPE,
        cert: CERT, sig: SIG, requestHash: REQUEST, nowMs: 2_000,
      });
      expect(listPendingForPeer(sql, PEER).map((row) => row.request_hash)).toEqual([null, REQUEST]);
    });
  });

  it("a store that starts again on its own tables changes none of them", async () => {
    const stub = trustStore("added-columns-again");
    await stub.getLeaseCounter(PEER);
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      const made = (table: string) =>
        sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = ?", table).one().sql;
      const before = [made("peer_attestations"), made("pending_attestations")];
      instance["initSchema"]();
      instance["initSchema"]();
      expect([made("peer_attestations"), made("pending_attestations")]).toEqual(before);
    });
  });
});
