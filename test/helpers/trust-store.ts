// A trust store of a test's own. The pool keeps a test file's Durable Object
// storage for the whole file, so what one test writes to the cluster's trust
// store (`trustStoreStub`, src/trust-store.ts, which names it "cluster") the
// next test in the file reads: the epochs the gateway records its receipt
// keys at among it (ADR-0007, amended 2026-12-24). A test that must start
// from a store no other test has written, as a new deployment does, runs
// with an env this gives.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { vi } from "vitest";
import type { TrustStore } from "../../src/trust-store.ts";
import type { AttestationWrite } from "../../src/storage/peer-attestations.ts";
import type { BeadStore } from "../../src/beads.ts";
import { enqueuePending, listPendingForPeer, recordFailedAttempt } from "../../src/storage/pending-attestations.ts";
import type { SqlExecutor } from "../../src/storage/sql.ts";
import type { Env } from "../../src/types.ts";
import { refuseRows, takeRows } from "./refuse-rows.ts";

let stores = 0;

/**
 * `base` with a TRUST_STORE of its own: each name reaches a store under a
 * prefix no other call gives. It has the two members the gateway reads the
 * namespace by (`trustStoreStub`), `idFromName` and `get`, and no other, so a
 * caller of another fails where it calls rather than reach the file's store.
 */
export function withTrustStoreOfItsOwn<E extends Env>(base: E): E {
  const prefix = `store-of-its-own-${++stores}/`;
  const namespace = base.TRUST_STORE;
  const own = {
    idFromName: (name: string) => namespace.idFromName(prefix + name),
    get: (id: DurableObjectId) => namespace.get(id),
  } as unknown as Env["TRUST_STORE"];
  return Object.assign({}, base, { TRUST_STORE: own });
}

// The store's alarm lands a pending attestation at its retry (ADR-0012,
// amended 2026-12-24), and the pool runs an alarm when its time comes by the
// machine's clock. So a test decides when a pending row lands, with these
// three, and leaves no alarm about to run behind it.

/**
 * Put a pending attestation in a store and leave its alarm where it is, for
 * a test of what reads a pending row. The store sets its alarm for the retry
 * of a write it keeps (`TrustStore.applyAttestation`), so one it keeps at a
 * time long past lands at once, under the test.
 */
export function holdPending(stub: DurableObjectStub<TrustStore>, write: AttestationWrite): Promise<void> {
  return runInDurableObject(stub, (_, state) => enqueuePending(state.storage.sql, write));
}

/**
 * Hand a store a write its chain does not take, so the store keeps it pending
 * as it does any, its alarm set for the row's retry. The chain takes rows
 * again after it.
 */
export async function leavePending(stub: DurableObjectStub<TrustStore>, write: AttestationWrite): Promise<void> {
  await refuseRows(stub, "peer_attestations");
  const row = await stub.applyAttestation(write);
  await takeRows(stub, "peer_attestations");
  if (row !== null) throw new Error("leavePending: the chain took the write");
}

/**
 * Count a retry that failed at `nowMs` of the write of `contentHash` a store
 * holds pending for `peerFp`, as the store's alarm counts one of a row it has
 * read.
 */
export function retryFailed(sql: SqlExecutor, peerFp: string, contentHash: string, nowMs: number): void {
  const row = listPendingForPeer(sql, peerFp).find((held) => held.content_hash === contentHash);
  if (row === undefined) throw new Error(`retryFailed: ${peerFp} has no write of ${contentHash} pending`);
  recordFailedAttempt(sql, row, nowMs);
}

/**
 * Run a store's alarm as it runs `ms` from now: the clock the store reads is
 * moved on for the run and put back after it. A write enqueued a moment ago
 * is due `RETRY_BACKOFF_MS[0]` on. The run leaves the alarm set past that
 * time, so the pool does not run it under a later test. Answers whether an
 * alarm was set, as `runDurableObjectAlarm` does.
 */
export async function runAlarmAfter<T extends TrustStore | BeadStore>(
  stub: DurableObjectStub<T>, ms: number,
): Promise<boolean> {
  if (vi.isFakeTimers()) {
    throw new Error("runAlarmAfter: the test's clock is faked already; move it and call runDurableObjectAlarm");
  }
  const at = Date.now() + ms;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  try {
    return await runDurableObjectAlarm(stub);
  } finally {
    vi.useRealTimers();
  }
}
