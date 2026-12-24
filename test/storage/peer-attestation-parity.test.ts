/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// peer_attestations parity vs. Interlace 0.1.0 spec test vectors
// (cloister-fff647 / threat-model §7.7).
//
// The lease-counter chain is verified against the spec at
// `test-vectors/lease-counter.json` by the existing parity test in
// `test/trust-store.test.ts` (cloister-ee51b8). The peer-attestation
// chain needs the same rigor against `test-vectors/peer-attestation.json`
// — different chain, same byte-level contract.
//
// What the spec pins for peer_attestations (per the vector's
// `$comment` + `chain[]` rows):
//
//   1. PRIMARY KEY (peer_fingerprint, seq) — sequence is per-peer
//      monotonic. genesis_row.seq == 1; second_row.seq == 2; third_row.seq == 3.
//      Each row's seq is the prior row's seq + 1.
//
//   2. prev_self_ref invariant — row N's prev_self_ref MUST equal row
//      (N-1)'s content_hash exactly. genesis has prev_self_ref = null.
//      A row that breaks it MUST NOT be written (`rejection_cases[0]`).
//
//      The store computes both as it writes a row (`appendAttestation`), so
//      the replay below gives it neither and compares what it wrote; and the
//      table refuses a row that breaks either, whatever writes it
//      (ADR-0012, amended 2026-12-24), so the rejection cases are INSERTs.
//
//   3. content_hash is opaque to the attestation step — the spec uses
//      placeholders (0x1111..., 0x2222..., 0x3333...) because the
//      digest comes from the upstream state-write encoder
//      (bead-canonical.ts in cloister), not from the chain step.
//      The attestation chain's job is to PRESERVE these bytes
//      faithfully across (peer, seq) rows.
//
//   4. per-peer scoping — prev_self_ref MUST chain over the same peer's
//      prior row only. A "globally chained" prev_self_ref across all
//      peers is an `implementation_bug` per the vector's
//      `rejection_cases[1]`, and the table refuses it as it does the first.
//
// What the spec does NOT pin: the cert + sig bytes. Those are
// placeholder strings in the vector ("cert_full DER, base64-std" /
// "Ed25519 sig"). A full byte-exact vector for those would require an
// Ed25519 signing oracle (the spec defers that to the ref-impl). The
// chain-layout vectors are still load-bearing for the chain machinery
// itself; the signing-oracle vectors are a separate concern.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  appendAttestation,
  listAttestationsForPeer,
  type AttestationWrite,
  type PeerAttestation,
} from "../../src/storage/peer-attestations.ts";
import peerAttestationSpec from "../../interlace-spec/0.1.0/test-vectors/peer-attestation.json";

interface SpecRow {
  peer_fingerprint: string;
  seq:              number;
  prev_self_ref:    string | null;
  prev_peer_ref:    string | null;
  content_hash:     string;
  content_type:     string;
  scope:            string;
  created_at:       number;
}

interface SpecChainStep {
  seq:         number;
  name:        string;
  description: string;
  row:         SpecRow;
}

const SPEC = peerAttestationSpec as {
  chain:           SpecChainStep[];
  rejection_cases: { name: string; expected_outcome: string }[];
};

// Spec stand-ins for the placeholder cert + sig bytes. The vector
// elides those because byte-exact cert/sig would require an Ed25519
// signing oracle; the chain-layout invariants are independent of
// those bytes. We use deterministic stand-ins so the cloister-side
// row reads back stable.
const CERT_STANDIN = new Uint8Array([0xCA, 0xFE, 0xBE, 0xEF]);
const SIG_STANDIN  = new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF]);

let counter = 0;
function freshStub() {
  return env.TRUST_STORE.get(
    env.TRUST_STORE.idFromName(`peer-attestation-parity-${counter++}-${Math.random()}`),
  );
}

/**
 * The write one of the vector's rows is made from: what its caller knows,
 * which is not the row's place in the chain (`seq`, `prev_self_ref`).
 */
function writeOf(row: SpecRow): AttestationWrite {
  return {
    peerFingerprint: row.peer_fingerprint,
    contentHash:     row.content_hash,
    contentType:     row.content_type,
    scope:           row.scope,
    cert:            CERT_STANDIN,
    sig:             SIG_STANDIN,
    requestHash:     null,
    prevPeerRef:     row.prev_peer_ref,
    nowMs:           row.created_at,
  };
}

/** The columns the vector pins, of a row it gives or one the store wrote. */
function pinned(row: SpecRow | PeerAttestation): SpecRow {
  return {
    peer_fingerprint: row.peer_fingerprint,
    seq:              row.seq,
    prev_self_ref:    row.prev_self_ref,
    prev_peer_ref:    row.prev_peer_ref,
    content_hash:     row.content_hash,
    content_type:     row.content_type,
    scope:            row.scope,
    created_at:       row.created_at,
  };
}

/** Write a row as it is given, by an INSERT that says its place in the chain itself. */
function insertRow(sql: SqlStorage, row: SpecRow): void {
  sql.exec(
    `INSERT INTO peer_attestations
       (peer_fingerprint, seq, prev_self_ref, prev_peer_ref, content_hash,
        content_type, scope, cert, sig, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.peer_fingerprint, row.seq, row.prev_self_ref, row.prev_peer_ref, row.content_hash,
    row.content_type, row.scope, CERT_STANDIN, SIG_STANDIN, row.created_at,
  );
}

/** What the table says of a row whose link is not to its peer's last row, as workerd writes it. */
const LINK_REFUSED =
  "peer_attestations: prev_self_ref is not the content_hash of the peer's last row: " +
  "SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)";

describe("peer-attestation parity vs interlace-spec/0.1.0/peer-attestation.json", () => {
  it("chain has the expected three steps (genesis -> middle -> late), and the vector's rejection cases are the two run here", () => {
    // Sanity guard: if the spec file ever drops below 3 rows the
    // recursive case isn't exercised. Spec contract — fail loud.
    expect(SPEC.chain.length).toBeGreaterThanOrEqual(3);
    expect(SPEC.chain[0]!.row.seq).toBe(1);
    expect(SPEC.chain[0]!.row.prev_self_ref).toBeNull();
    expect(SPEC.rejection_cases.map((c) => [c.name, c.expected_outcome])).toEqual([
      ["wrong_prev_self_ref", "reject_no_row_written"],
      ["globally_chained_prev_self_ref", "implementation_bug"],
    ]);
  });

  it("replays the spec chain through appendAttestation; the rows it writes are the spec's, seq and link included", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const written = SPEC.chain.map((step) => appendAttestation(sql, writeOf(step.row)));

      // The spec is the load-bearing artifact. If a row differs, do NOT
      // change the spec — it is the Interlace 0.1.0 protocol contract.
      // Investigate which side diverged, file a sub-bead, and stop.
      const expected = SPEC.chain.map((step) => pinned(step.row));
      expect(written.map(pinned)).toEqual(expected);
      // What the store holds is what each write returned.
      expect(listAttestationsForPeer(sql, expected[0]!.peer_fingerprint).map(pinned)).toEqual(expected);
    });
  });

  it("the table takes the spec's own rows, written as the spec gives them", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      for (const step of SPEC.chain) insertRow(sql, step.row);
      const expected = SPEC.chain.map((step) => pinned(step.row));
      expect(listAttestationsForPeer(sql, expected[0]!.peer_fingerprint).map(pinned)).toEqual(expected);
    });
  });

  it("wrong_prev_self_ref rejection_case: the INSERT is refused, naming the link, and writes nothing", async () => {
    // Spec rejection_cases[0]: seq=2 with a prev_self_ref of 0xdead... when
    // the chain head is genesis's content_hash. An implementation MUST
    // refuse the INSERT and surface the mismatch.
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const [genesis, second] = [SPEC.chain[0]!.row, SPEC.chain[1]!.row];
      insertRow(sql, genesis);
      expect(() => insertRow(sql, { ...second, prev_self_ref: "d".repeat(64) })).toThrow(new Error(LINK_REFUSED));
      expect(listAttestationsForPeer(sql, genesis.peer_fingerprint).map(pinned)).toEqual([pinned(genesis)]);
    });
  });

  it("globally_chained_prev_self_ref rejection_case: a peer's first row links to none, whatever another peer's chain holds", async () => {
    // Spec rejection_cases[1]: a chain over every peer's rows would say, in
    // what one peer is disclosed, that another exists.
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const genesis = SPEC.chain[0]!.row;
      const other: SpecRow = { ...genesis, peer_fingerprint: "sha256:another-peer" };
      insertRow(sql, genesis);

      // The store writes the other peer's first row as a first row: seq 1,
      // linked to none, as the vector's genesis is.
      expect(pinned(appendAttestation(sql, writeOf(other)))).toEqual(pinned(other));

      // And the table refuses a third peer's that links to the last row written.
      const third: SpecRow = { ...genesis, peer_fingerprint: "sha256:a-third-peer", prev_self_ref: genesis.content_hash };
      expect(() => insertRow(sql, third)).toThrow(new Error(LINK_REFUSED));
      expect(listAttestationsForPeer(sql, third.peer_fingerprint)).toEqual([]);
    });
  });
});
