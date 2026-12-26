/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The trust store's alarm (ADR-0012, amended 2026-12-24 and 2026-12-26). Each
// run sweeps the nonce ledger and lands the pending attestations that are
// due, then sets itself for when it next has work: a sweep interval on, or
// the soonest retry. An enqueue and a start bring it forward, and only a run
// moves it later. A run that fails is followed by another.
//
// The pool runs an alarm when its time comes by the machine's clock. Each
// test works a day ahead of that clock (`vi.setSystemTime`, which the store's
// `Date.now()` reads), so no alarm a test sets comes due while it runs, and a
// test runs the alarm itself (`runDurableObjectAlarm`).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abortAllDurableObjects, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { PENDING_BATCH, type TrustStore } from "../../src/trust-store.ts";
import { RUN_AGAIN_MS } from "../../src/storage/alarm.ts";
import { recordSeenNonce, type SeenRequest } from "../../src/storage/seen-nonces.ts";
import {
  RETRY_BACKOFF_MS,
  enqueuePending,
  listPendingForPeer,
} from "../../src/storage/pending-attestations.ts";
import { listAttestationsForPeer, type AttestationWrite } from "../../src/storage/peer-attestations.ts";
import { asDigest } from "../../src/storage/types.ts";
import { declaredOrigin, serializeOrigins } from "../../src/wire/origin.ts";
import { refuseRows, takeRows } from "../helpers/refuse-rows.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const FIRST_RETRY = RETRY_BACKOFF_MS[0]!;

const PEER = "sha256:abc123";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const SCOPE = "tool:bead_create:/r/foo";
const CERT = new Uint8Array([0xCA, 0xFE]);
const SIG = new Uint8Array([0xBA, 0xBE]);
const REQUEST = asDigest("1".repeat(64));
const ORIGINS = serializeOrigins([declaredOrigin("https://example.test/a-source", PEER)]);

/** The time the store's clock reads. */
let now = 0;

beforeEach(() => {
  now = Date.now() + DAY;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Move the store's clock on. */
function later(ms: number): void {
  now += ms;
  vi.setSystemTime(now);
}

/** A trust store of its own for one test. */
function trustStore(name: string): DurableObjectStub<TrustStore> {
  return env.TRUST_STORE.get(env.TRUST_STORE.idFromName(`trust-store-alarm/${name}`));
}

/**
 * Stop every store and reach `name`'s again, so its next call starts it on
 * what it stored. A stub from before the stop reaches nothing.
 */
async function restarted(name: string): Promise<DurableObjectStub<TrustStore>> {
  await abortAllDurableObjects();
  return trustStore(name);
}

/** A write that failed at the store's time: PEER's write of HASH_A, and `over`. */
function write(over: Partial<AttestationWrite> = {}): AttestationWrite {
  return {
    peerFingerprint: PEER, contentHash: HASH_A, contentType: "bead/v1", scope: SCOPE,
    cert: CERT, sig: SIG, requestHash: null, prevPeerRef: null, nowMs: now,
    ...over,
  };
}

/** What the store's alarm is set for. */
function alarmOf(stub: DurableObjectStub<TrustStore>): Promise<number | null> {
  return runInDurableObject(stub, (_, state) => state.storage.getAlarm());
}

/** A peer's chain and its pending rows, as the store holds them. */
function held(stub: DurableObjectStub<TrustStore>, peer = PEER) {
  return runInDurableObject(stub, (_, state) => ({
    chain: listAttestationsForPeer(state.storage.sql, peer),
    pending: listPendingForPeer(state.storage.sql, peer),
  }));
}

/** Run SQL in the store, as a test does to refuse one of the store's statements. */
function inStore(stub: DurableObjectStub<TrustStore>, statement: string): Promise<void> {
  return runInDurableObject(stub, (_, state) => { state.storage.sql.exec(statement); });
}

/** The trust store's structured lines a spy on one console method caught. */
function linesOf(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return spy.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((line) => line["target"] === "trust_store");
}

describe("the trust store's alarm: when it runs", () => {
  it("a start sets it one sweep interval on", async () => {
    const stub = trustStore("start");
    expect(await alarmOf(stub)).toBe(now + HOUR);
  });

  it("a run sets it one sweep interval on from the run, with no retry to come", async () => {
    const stub = trustStore("run");
    await stub.getLeaseCounter(PEER);
    later(20 * 60_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await alarmOf(stub)).toBe(now + HOUR);
  });

  it("an enqueue brings it forward to the row's first retry, and never moves it later", async () => {
    const stub = trustStore("enqueue");
    const started = now;
    expect(await alarmOf(stub)).toBe(started + HOUR);

    expect(await stub.enqueuePendingAttestation(write())).toEqual({ enqueued: true });
    expect(await alarmOf(stub)).toBe(started + FIRST_RETRY);

    // A write that failed later has a later retry, and the alarm stays.
    later(10_000);
    expect(await stub.enqueuePendingAttestation(write({ contentHash: HASH_B }))).toEqual({ enqueued: true });
    expect(await alarmOf(stub)).toBe(started + FIRST_RETRY);

    // One that failed earlier than both has a sooner retry.
    expect(await stub.enqueuePendingAttestation(write({ contentHash: "c".repeat(64), nowMs: started - 5_000 })))
      .toEqual({ enqueued: true });
    expect(await alarmOf(stub)).toBe(started - 5_000 + FIRST_RETRY);
  });

  it("an enqueue of a write already pending leaves its row and the alarm", async () => {
    const stub = trustStore("enqueue-again");
    const started = now;
    await stub.enqueuePendingAttestation(write());
    later(10_000);
    expect(await stub.enqueuePendingAttestation(write({ scope: "another" }))).toEqual({ enqueued: false });
    expect(await alarmOf(stub)).toBe(started + FIRST_RETRY);
    expect((await held(stub)).pending.map((row) => [row.scope, row.next_retry_at]))
      .toEqual([[SCOPE, started + FIRST_RETRY]]);
  });

  it("a start that finds a retry sooner than its alarm brings the alarm forward", async () => {
    const stub = trustStore("restart");
    const started = now;
    // A row the store holds while its alarm waits on the next sweep.
    await runInDurableObject(stub, (_, state) => { enqueuePending(state.storage.sql, write()); });
    expect(await alarmOf(stub)).toBe(started + HOUR);

    later(5_000);
    expect(await alarmOf(await restarted("restart"))).toBe(started + FIRST_RETRY);

    // A start that finds its alarm set for no later than its work leaves it.
    later(5_000);
    expect(await alarmOf(await restarted("restart"))).toBe(started + FIRST_RETRY);
  });

  it("a start leaves an alarm set for sooner than its work", async () => {
    const stub = trustStore("restart-sooner");
    const sooner = now + 60_000;
    await runInDurableObject(stub, (_, state) => state.storage.setAlarm(sooner));
    later(5_000);
    expect(await alarmOf(await restarted("restart-sooner"))).toBe(sooner);
  });

  it("a start with no alarm set sets one", async () => {
    const stub = trustStore("restart-no-alarm");
    await runInDurableObject(stub, (_, state) => state.storage.deleteAlarm());
    expect(await alarmOf(stub)).toBeNull();
    later(5_000);
    expect(await alarmOf(await restarted("restart-no-alarm"))).toBe(now + HOUR);
  });
});

describe("the trust store's alarm: the nonce ledger", () => {
  /** A request `ephemeralPubkey` signed, as the ledger holds it. */
  const signedBy = (ephemeralPubkey: string, nonce: string, tsMs: number): SeenRequest =>
    ({ ephemeralPubkey, nonce, certFp: `certificate-of-${ephemeralPubkey}`, tsMs });

  it("a run prunes the nonces past their retention and keeps the rest", async () => {
    const stub = trustStore("sweep");
    await runInDurableObject(stub, (_, state) => {
      recordSeenNonce(state.storage.sql, signedBy("key-a", "nonce-recent", now - 1_000));
      recordSeenNonce(state.storage.sql, signedBy("key-b", "nonce-ancient", now - DAY));
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(linesOf(log)).toEqual([{
      target: "trust_store", op: "alarm", outcome: "trust_store_alarm_swept",
      seen_nonces_deleted: 1, pending_landed: 0, pending_already_landed: 0, pending_failed: 0,
    }]);
    // A nonce the ledger holds is not fresh, and one it pruned is.
    await runInDurableObject(stub, (_, state) => {
      expect(recordSeenNonce(state.storage.sql, signedBy("key-a", "nonce-recent", now)).fresh).toBe(false);
      expect(recordSeenNonce(state.storage.sql, signedBy("key-b", "nonce-ancient", now)).fresh).toBe(true);
    });
  });

  it("a sweep that fails is logged, and the run lands what is due and sets the alarm", async () => {
    const stub = trustStore("sweep-fails");
    await stub.enqueuePendingAttestation(write());
    await runInDurableObject(stub, (_, state) => {
      recordSeenNonce(state.storage.sql, signedBy("key-b", "nonce-ancient", now - DAY));
    });
    await inStore(stub,
      "CREATE TRIGGER refuse_prune BEFORE DELETE ON seen_nonces " +
      "BEGIN SELECT RAISE(ABORT, 'refused by the test'); END");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    later(FIRST_RETRY);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(linesOf(error).map((line) => [line["op"], line["outcome"]])).toEqual([["alarm", "seen_nonces_prune_failed"]]);
    expect(linesOf(log).map((line) => [line["seen_nonces_deleted"], line["pending_landed"]])).toEqual([[0, 1]]);
    const { chain, pending } = await held(stub);
    expect([chain.length, pending.length]).toEqual([1, 0]);
    expect(await alarmOf(stub)).toBe(now + HOUR);
  });
});

describe("the trust store's alarm: pending attestations", () => {
  it("lands a row that is due as the row its write would have made, and not before", async () => {
    const stub = trustStore("lands");
    const failedAt = now;
    await stub.enqueuePendingAttestation(write({
      contentType: "note/v1", beadId: "bead-1", origins: ORIGINS, prevPeerRef: HASH_B, requestHash: REQUEST,
    }));

    // A run before the retry is due lands nothing and waits on the retry.
    later(FIRST_RETRY - 1);
    await runDurableObjectAlarm(stub);
    expect((await held(stub)).chain).toEqual([]);
    expect(await alarmOf(stub)).toBe(failedAt + FIRST_RETRY);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    later(1);
    await runDurableObjectAlarm(stub);

    const { chain, pending } = await held(stub);
    expect(pending).toEqual([]);
    expect(chain.map((row) => ({ ...row, cert: Array.from(new Uint8Array(row.cert)), sig: Array.from(new Uint8Array(row.sig)) })))
      .toEqual([{
        peer_fingerprint: PEER, seq: 1, prev_self_ref: null, prev_peer_ref: HASH_B,
        content_hash: HASH_A, content_type: "note/v1", scope: SCOPE,
        cert: Array.from(CERT), sig: Array.from(SIG), created_at: now,
        bead_id: "bead-1", origins: ORIGINS, request_hash: REQUEST,
      }]);
    expect(linesOf(log)).toEqual([{
      target: "trust_store", op: "alarm", outcome: "trust_store_alarm_swept",
      seen_nonces_deleted: 0, pending_landed: 1, pending_already_landed: 0, pending_failed: 0,
    }]);
    expect(await alarmOf(stub)).toBe(now + HOUR);
  });

  it("links a row to the chain's head as it lands, after the rows that landed while it waited", async () => {
    const stub = trustStore("lands-after");
    await stub.enqueuePendingAttestation(write());
    // The peer's next write lands while the first waits.
    await stub.applyAttestation(write({ contentHash: HASH_B, sig: new Uint8Array([7]) }));

    later(FIRST_RETRY);
    await runDurableObjectAlarm(stub);

    expect((await held(stub)).chain.map((row) => [row.seq, row.content_hash, row.prev_self_ref])).toEqual([
      [1, HASH_B, null],
      [2, HASH_A, HASH_B],
    ]);
  });

  it("writes nothing more for a write that is in the chain", async () => {
    const stub = trustStore("already-landed");
    const landedAt = now;
    // The write landed, and its caller, hearing no answer, enqueued it.
    await stub.applyAttestation(write());
    await stub.enqueuePendingAttestation(write());

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    later(FIRST_RETRY);
    await runDurableObjectAlarm(stub);

    const { chain, pending } = await held(stub);
    expect(chain.map((row) => [row.seq, row.content_hash, row.created_at])).toEqual([[1, HASH_A, landedAt]]);
    expect(pending).toEqual([]);
    expect(linesOf(log).map((line) => [line["pending_landed"], line["pending_already_landed"]])).toEqual([[0, 1]]);
  });

  it("lands a batch a run, the row due longest first, and runs at once while more are due", async () => {
    const stub = trustStore("batch");
    const started = now;
    const count = PENDING_BATCH + 3;
    const hashOf = (i: number) => i.toString(16).padStart(64, "0");
    for (let i = 0; i < count; i++) {
      await stub.enqueuePendingAttestation(write({ contentHash: hashOf(i), nowMs: started + i }));
    }

    later(FIRST_RETRY + count);
    await runDurableObjectAlarm(stub);
    let { chain, pending } = await held(stub);
    expect(chain.map((row) => row.content_hash)).toEqual(Array.from({ length: PENDING_BATCH }, (_, i) => hashOf(i)));
    expect(pending.length).toBe(3);
    // The soonest retry left is past, so the alarm is set for a time that has come.
    expect(await alarmOf(stub)).toBe(started + PENDING_BATCH + FIRST_RETRY);

    await runDurableObjectAlarm(stub);
    ({ chain, pending } = await held(stub));
    expect(chain.map((row) => [row.seq, row.content_hash])).toEqual(Array.from({ length: count }, (_, i) => [i + 1, hashOf(i)]));
    expect(pending).toEqual([]);
    expect(await alarmOf(stub)).toBe(now + HOUR);
  });

  it("a row that fails to land counts an attempt, waits out its backoff, and lands at its next retry", async () => {
    const stub = trustStore("fails-then-lands");
    await stub.enqueuePendingAttestation(write());
    await refuseRows(stub, "peer_attestations");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    later(FIRST_RETRY);
    await runDurableObjectAlarm(stub);

    const failedAt = now;
    expect(linesOf(warn)).toEqual([{
      target: "trust_store", op: "land_pending", outcome: "attempt_failed",
      peer_fp: PEER, content_hash: HASH_A, retries_failed: 1,
      err: { type: "Error", message: "refused by the test: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)" },
    }]);
    expect(linesOf(log).map((line) => [line["pending_landed"], line["pending_failed"]])).toEqual([[0, 1]]);
    let { chain, pending } = await held(stub);
    expect(chain).toEqual([]);
    expect(pending.map((row) => [row.attempts, row.last_attempt_at, row.next_retry_at]))
      .toEqual([[1, failedAt, failedAt + RETRY_BACKOFF_MS[1]!]]);
    expect(await alarmOf(stub)).toBe(failedAt + RETRY_BACKOFF_MS[1]!);

    // A run before the backoff is out does not try the row again.
    later(RETRY_BACKOFF_MS[1]! - 1);
    await runDurableObjectAlarm(stub);
    expect((await held(stub)).pending.map((row) => row.attempts)).toEqual([1]);

    await takeRows(stub, "peer_attestations");
    later(1);
    await runDurableObjectAlarm(stub);
    ({ chain, pending } = await held(stub));
    expect(chain.map((row) => [row.seq, row.content_hash, row.created_at])).toEqual([[1, HASH_A, now]]);
    expect(pending).toEqual([]);
  });

  it("a landing that fails after the chain's row is written leaves the chain without it", async () => {
    const stub = trustStore("fails-part-way");
    await stub.enqueuePendingAttestation(write());
    // The landing's last statement, which deletes the pending row, is refused.
    await inStore(stub,
      "CREATE TRIGGER refuse_delete BEFORE DELETE ON pending_attestations " +
      "BEGIN SELECT RAISE(ABORT, 'refused by the test'); END");
    vi.spyOn(console, "warn").mockImplementation(() => {});

    later(FIRST_RETRY);
    await runDurableObjectAlarm(stub);

    const { chain, pending } = await held(stub);
    expect(chain).toEqual([]);
    expect(pending.map((row) => row.attempts)).toEqual([1]);
  });

  it("one row's failure leaves the others to land", async () => {
    const stub = trustStore("one-fails");
    const refused = "sha256:refused";
    await stub.enqueuePendingAttestation(write({ peerFingerprint: refused }));
    await stub.enqueuePendingAttestation(write({ nowMs: now + 1 }));
    await refuseRows(stub, "peer_attestations", `NEW.peer_fingerprint = '${refused}'`);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    later(FIRST_RETRY + 1);
    await runDurableObjectAlarm(stub);

    expect((await held(stub)).chain.map((row) => row.content_hash)).toEqual([HASH_A]);
    const other = await held(stub, refused);
    expect([other.chain.length, other.pending.map((row) => row.attempts)]).toEqual([0, [1]]);
  });

  it("a row is tried until it lands: past the schedule's end each run that is due tries it, at the last wait", async () => {
    const stub = trustStore("until-it-lands");
    await stub.enqueuePendingAttestation(write());
    await refuseRows(stub, "peer_attestations");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const lastWait = RETRY_BACKOFF_MS.at(-1)!;
    const waits = [...RETRY_BACKOFF_MS, lastWait, lastWait, lastWait];
    for (const [failed, wait] of waits.entries()) {
      later(wait);
      await runDurableObjectAlarm(stub);
      const next = now + (RETRY_BACKOFF_MS[failed + 1] ?? lastWait);
      expect((await held(stub)).pending.map((row) => [row.attempts, row.next_retry_at])).toEqual([[failed + 1, next]]);
      // The alarm waits on the row, however many of its retries have failed.
      expect(await alarmOf(stub)).toBe(next);
    }
    expect(linesOf(warn).map((line) => line["retries_failed"])).toEqual(waits.map((_, failed) => failed + 1));

    // The chain takes rows again, and the next retry lands it.
    await takeRows(stub, "peer_attestations");
    later(lastWait);
    await runDurableObjectAlarm(stub);
    const { chain, pending } = await held(stub);
    expect(chain.map((row) => [row.seq, row.content_hash, row.created_at])).toEqual([[1, HASH_A, now]]);
    expect(pending).toEqual([]);
    expect(await alarmOf(stub)).toBe(now + HOUR);
  });

  it("a row an earlier version gave up on is tried again once the store starts", async () => {
    const name = "spent-by-an-earlier-version";
    const before = trustStore(name);
    await before.enqueuePendingAttestation(write());
    // As a run once left a row whose fifth retry had failed, and the alarm
    // with no other row in the queue.
    await inStore(before, "UPDATE pending_attestations SET attempts = 5, next_retry_at = 9007199254740991");
    await runInDurableObject(before, (_, state) => state.storage.setAlarm(now + HOUR));

    later(60_000);
    const stub = await restarted(name);
    // The start makes it due, and brings the alarm forward to it.
    expect((await held(stub)).pending.map((row) => [row.attempts, row.next_retry_at])).toEqual([[5, now]]);
    expect(await alarmOf(stub)).toBe(now);

    await runDurableObjectAlarm(stub);
    const { chain, pending } = await held(stub);
    expect(chain.map((row) => [row.seq, row.content_hash, row.created_at])).toEqual([[1, HASH_A, now]]);
    expect(pending).toEqual([]);
  });

  it("a failure the run cannot count on its row is logged, and a run follows it, however many have failed", async () => {
    const stub = trustStore("cannot-count");
    const failedAt = now;
    await stub.enqueuePendingAttestation(write());
    await refuseRows(stub, "peer_attestations");
    await inStore(stub,
      "CREATE TRIGGER refuse_count BEFORE UPDATE ON pending_attestations " +
      "BEGIN SELECT RAISE(ABORT, 'no count either'); END");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    later(FIRST_RETRY);
    const runs = 10;
    for (let run = 1; run <= runs; run++) {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await alarmOf(stub)).toBe(now + RUN_AGAIN_MS);
      later(RUN_AGAIN_MS);
    }
    expect(linesOf(error)).toEqual(Array.from({ length: runs }, () => ({
      target: "trust_store", op: "alarm", outcome: "run_failed",
      err: { type: "Error", message: "no count either: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)" },
    })));
    // The row is as it was, and the next run lands it once the chain takes rows.
    expect((await held(stub)).pending.map((row) => [row.attempts, row.next_retry_at]))
      .toEqual([[0, failedAt + FIRST_RETRY]]);
    await takeRows(stub, "peer_attestations");
    await runDurableObjectAlarm(stub);
    const { chain, pending } = await held(stub);
    expect(chain.map((row) => [row.seq, row.content_hash, row.created_at])).toEqual([[1, HASH_A, now]]);
    expect(pending).toEqual([]);
    expect(await alarmOf(stub)).toBe(now + HOUR);
  });
});
