/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// What the trust store has added to its tables since it first made them
// (`initSchema`, `src/trust-store.ts`). `CREATE TABLE IF NOT EXISTS` adds no
// column to a table that exists, so a store that starts on a table an earlier
// version made adds each column the table lacks, and a row written before a
// column reads as NULL there: it names no bead, makes no provenance claim,
// and kept no request (ADR-0007, amended 2026-12-24). A pending row written
// before its content type was kept is a bead's, which is all the queue held
// (ADR-0012, amended 2026-12-24), and the queue's index gives way to one that
// leaves no row out (amended 2026-12-26). A registry's manifest recorded
// before its media type was kept has none in its row (ADR-0029, amended
// 2026-12-24). A request the replay ledger recorded before it kept the key
// that signed it is known by its certificate until the row is swept
// (ADR-0007, amended 2026-12-26). The chain's rule is a statement of its own,
// which a table made before it gains as the store starts.

import { describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { appendAttestation, lastAttestationForPeer, listAttestationsForPeer } from "../../src/storage/peer-attestations.ts";
import {
  dueRetries,
  enqueuePending,
  landAttestation,
  listPendingForPeer,
  writeOf,
} from "../../src/storage/pending-attestations.ts";
import { getMembership, recordMembership } from "../../src/storage/registry-membership.ts";
import { pruneSeenNoncesBefore } from "../../src/storage/seen-nonces.ts";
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

/** `pending_attestations` as the store first made it. */
const FIRST_PENDING = `CREATE TABLE pending_attestations (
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

/** Its index as first made: it left out a row whose five retries were spent. */
const FIRST_PENDING_INDEX = `CREATE INDEX pending_attestations_next_retry
  ON pending_attestations(next_retry_at)
  WHERE attempts < 5`;

/** `registry_blob_membership` as the store first made it. */
const FIRST_MEMBERSHIP = `CREATE TABLE registry_blob_membership (
  repo        TEXT NOT NULL,
  digest      TEXT NOT NULL,
  kind        TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  recorded_by TEXT,
  PRIMARY KEY (repo, digest, kind)
)`;

/** `seen_nonces` as the store first made it. */
const FIRST_LEDGER = `CREATE TABLE seen_nonces (
  cert_fp TEXT NOT NULL,
  nonce   TEXT NOT NULL,
  ts_ms   INTEGER NOT NULL,
  PRIMARY KEY (cert_fp, nonce)
)`;

const PEER = "sha256:abc123";
const HASH = "a".repeat(64);
const REQUEST = asDigest("b".repeat(64));
const SCOPE = "tool:bead_create:/r/foo";
const CERT = new Uint8Array([0xCA, 0xFE]);
const SIG = new Uint8Array([0xBA, 0xBE]);

/** The columns a new `pending_attestations` has, in its order. */
const PENDING_COLUMNS = [
  "peer_fp", "content_hash", "scope", "cert", "sig", "attempts",
  "next_retry_at", "created_at", "last_attempt_at",
  "request_hash", "content_type", "bead_id", "origins", "prev_peer_ref",
];

/** The columns a new `registry_blob_membership` has. */
const MEMBERSHIP_COLUMNS = ["repo", "digest", "kind", "recorded_at", "recorded_by", "media_type"];

/** The columns a new `seen_nonces` has. */
const LEDGER_COLUMNS = ["cert_fp", "nonce", "ts_ms", "ephemeral_pubkey"];

/** A table's columns, in the table's order. */
const columns = (sql: SqlStorage, table: string): string[] =>
  sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((column) => column.name);

/** The names of a table's indexes that a statement made. */
const indexes = (sql: SqlStorage, table: string): string[] =>
  sql.exec<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name", table,
  ).toArray().map((index) => index.name);

/** The names of a table's triggers. */
const triggers = (sql: SqlStorage, table: string): string[] =>
  sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name", table)
    .toArray().map((trigger) => trigger.name);

/** The triggers that hold the chain's rule. */
const CHAIN_RULE = ["peer_attestations_follow_the_last", "peer_attestations_never_change"];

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
      expect(columns(sql, "pending_attestations")).toEqual(PENDING_COLUMNS);
      expect(columns(sql, "registry_blob_membership")).toEqual(MEMBERSHIP_COLUMNS);
      expect(columns(sql, "seen_nonces")).toEqual(LEDGER_COLUMNS);
      expect(indexes(sql, "peer_attestations")).toEqual(["peer_attestations_bead_id", "peer_attestations_content"]);
      expect(indexes(sql, "pending_attestations")).toEqual(["pending_attestations_due"]);
      expect(indexes(sql, "seen_nonces")).toEqual(["seen_nonces_request"]);
      expect(triggers(sql, "peer_attestations")).toEqual(CHAIN_RULE);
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

  it("peer_attestations as first made gains the chain's rule: its rows stay as they are, and the next follows them", async () => {
    const stub = trustStore("added-chain-rule");
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE peer_attestations");
      sql.exec(FIRST_ATTESTATIONS);
      const insert = (seq: number, link: string | null, hash: string) => sql.exec(
        "INSERT INTO peer_attestations (peer_fingerprint, seq, prev_self_ref, content_hash, content_type, scope, cert, sig, created_at) " +
        "VALUES (?, ?, ?, ?, 'bead/v1', ?, ?, ?, 1000)",
        PEER, seq, link, hash, SCOPE, CERT, SIG,
      );
      const second = "c".repeat(64);
      insert(1, null, HASH);
      insert(2, HASH, second);
      expect(triggers(sql, "peer_attestations")).toEqual([]);

      instance["initSchema"]();

      expect(triggers(sql, "peer_attestations")).toEqual(CHAIN_RULE);
      expect(() => insert(3, HASH, "d".repeat(64))).toThrow("prev_self_ref is not the content_hash of the peer's last row");
      expect(() => insert(4, second, "d".repeat(64))).toThrow("seq does not follow the peer's last row");
      expect(() => sql.exec("UPDATE peer_attestations SET scope = 'another' WHERE seq = 1")).toThrow("a row never changes");
      const next = appendAttestation(sql, {
        peerFingerprint: PEER, contentHash: "d".repeat(64), contentType: "bead/v1", scope: SCOPE,
        cert: CERT, sig: SIG, requestHash: REQUEST, prevPeerRef: null, nowMs: 2_000,
      });
      expect([next.seq, next.prev_self_ref]).toEqual([3, second]);
      expect(listAttestationsForPeer(sql, PEER).map((row) => [row.seq, row.content_hash, row.scope])).toEqual([
        [1, HASH, SCOPE], [2, second, SCOPE], [3, "d".repeat(64), SCOPE],
      ]);
    });
  });

  it("pending_attestations as first made gains each column and the index over every row, and a row enqueued before them lands as a bead's", async () => {
    const stub = trustStore("added-columns-pending");
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE pending_attestations");
      sql.exec(FIRST_PENDING);
      sql.exec(FIRST_PENDING_INDEX);
      expect(indexes(sql, "pending_attestations")).toEqual(["pending_attestations_next_retry"]);
      sql.exec(
        "INSERT INTO pending_attestations VALUES (?, ?, ?, ?, ?, 0, 31000, 1000, NULL)",
        PEER, HASH, SCOPE, CERT, SIG,
      );

      instance["initSchema"]();

      expect(columns(sql, "pending_attestations")).toEqual(PENDING_COLUMNS);
      expect(indexes(sql, "pending_attestations")).toEqual(["pending_attestations_due"]);
      const kept = (row: ReturnType<typeof listPendingForPeer>[number]) =>
        [row.content_hash, row.request_hash, row.content_type, row.bead_id, row.origins, row.prev_peer_ref];
      expect(listPendingForPeer(sql, PEER).map(kept)).toEqual([[HASH, null, "bead/v1", null, null, null]]);

      // A row enqueued after them holds its whole write.
      const other = "c".repeat(64);
      enqueuePending(sql, {
        peerFingerprint: PEER, contentHash: other, contentType: "note/v1", scope: SCOPE,
        cert: CERT, sig: SIG, requestHash: REQUEST, beadId: "bead-1", origins: "[]", prevPeerRef: HASH, nowMs: 2_000,
      });
      const whole = [other, REQUEST, "note/v1", "bead-1", "[]", HASH];
      expect(listPendingForPeer(sql, PEER).map(kept)).toEqual([[HASH, null, "bead/v1", null, null, null], whole]);

      // Each lands as the row it stands for.
      for (const row of dueRetries(sql, 32_000, 2)) landAttestation(sql, writeOf(row, 32_000));
      expect(listAttestationsForPeer(sql, PEER).map((row) =>
        [row.content_hash, row.request_hash, row.content_type, row.bead_id, row.origins, row.prev_peer_ref]))
        .toEqual([[HASH, null, "bead/v1", null, null, null], whole]);
      expect(listPendingForPeer(sql, PEER)).toEqual([]);
    });
  });

  it("pending_attestations with some of the columns gains the rest, and keeps what its rows hold", async () => {
    const stub = trustStore("added-columns-pending-partial");
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      // The table as the store made it once a pending row named its request.
      sql.exec("DROP TABLE pending_attestations");
      sql.exec(FIRST_PENDING);
      sql.exec("ALTER TABLE pending_attestations ADD COLUMN request_hash TEXT");
      sql.exec(
        "INSERT INTO pending_attestations VALUES (?, ?, ?, ?, ?, 2, 31000, 1000, 9000, ?)",
        PEER, HASH, SCOPE, CERT, SIG, REQUEST,
      );

      instance["initSchema"]();

      expect(columns(sql, "pending_attestations")).toEqual(PENDING_COLUMNS);
      expect(listPendingForPeer(sql, PEER)).toMatchObject([{
        content_hash: HASH, scope: SCOPE, attempts: 2, next_retry_at: 31_000, created_at: 1_000, last_attempt_at: 9_000,
        request_hash: REQUEST, content_type: "bead/v1", bead_id: null, origins: null, prev_peer_ref: null,
      }]);
    });
  });

  it("registry_blob_membership as first made gains the media type, and a manifest recorded before it names none", async () => {
    const stub = trustStore("added-columns-membership");
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE registry_blob_membership");
      sql.exec(FIRST_MEMBERSHIP);
      sql.exec("INSERT INTO registry_blob_membership VALUES ('notme', ?, 'manifest', 1000, NULL)", HASH);

      instance["initSchema"]();

      expect(columns(sql, "registry_blob_membership")).toEqual(MEMBERSHIP_COLUMNS);
      expect(indexes(sql, "registry_blob_membership")).toEqual(["idx_membership_digest"]);
      expect(getMembership(sql, "notme", HASH, "manifest")).toEqual({ mediaType: null });

      // Pushed again, it has the type it was pushed as.
      const mediaType = "application/vnd.oci.image.index.v1+json";
      recordMembership(sql, "notme", HASH, { kind: "manifest", mediaType }, 2_000);
      expect(getMembership(sql, "notme", HASH, "manifest")).toEqual({ mediaType });
    });
  });

  it("seen_nonces as first made gains the signing key and its index, and a request recorded before them is refused by its certificate", async () => {
    const stub = trustStore("added-columns-ledger");
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE seen_nonces");
      sql.exec(FIRST_LEDGER);
      // Two requests of two certificates, with one nonce: neither row holds a key.
      sql.exec("INSERT INTO seen_nonces VALUES ('cert-a', 'nonce-1', 1000), ('cert-b', 'nonce-1', 1000)");

      instance["initSchema"]();

      expect(columns(sql, "seen_nonces")).toEqual(LEDGER_COLUMNS);
      expect(indexes(sql, "seen_nonces")).toEqual(["seen_nonces_request"]);
      const replayed = async (certFp: string, ephemeralPubkey: string) =>
        (await instance.verifyLeaseAndAdvanceChain({
          peerFp: PEER, certFp, ephemeralPubkey, nonce: "nonce-1", signedTs: 2_000, nowMs: 2_000,
        })).replayed;
      expect([await replayed("cert-a", "key-a"), await replayed("cert-b", "key-b")]).toEqual([true, true]);
      // A request recorded since is known by its key, under any certificate.
      expect([await replayed("cert-c", "key-c"), await replayed("cert-c-renewed", "key-c")]).toEqual([false, true]);

      // The rows made before the column are swept as the others are.
      expect(pruneSeenNoncesBefore(sql, 2_000)).toBe(2);
      expect(sql.exec("SELECT * FROM seen_nonces").toArray()).toEqual([
        { cert_fp: "cert-c", nonce: "nonce-1", ts_ms: 2_000, ephemeral_pubkey: "key-c" },
      ]);
    });
  });

  it("a store that starts again on its own tables changes none of them", async () => {
    const stub = trustStore("added-columns-again");
    await stub.getLeaseCounter(PEER);
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      // Every table, index and trigger, as the statement that made it.
      const made = () =>
        sql.exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").toArray();
      const before = made();
      expect(before.map((each) => each["name"])).toEqual(expect.arrayContaining(["peer_attestations", ...CHAIN_RULE]));
      instance["initSchema"]();
      instance["initSchema"]();
      expect(made()).toEqual(before);
    });
  });
});
