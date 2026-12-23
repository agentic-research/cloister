/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Tests for the TrustStore DO alarm scaffolding (cloister-0719da).
//
// The alarm runs hourly and sweeps the nonce ledger (seen_nonces). These
// tests pin three invariants:
//
//   1. **Bootstrap** — the alarm is scheduled on first DO method call
//      (via blockConcurrencyWhile in the constructor).
//   2. **Sweep** — triggering the alarm via `runDurableObjectAlarm`
//      deletes expired seen_nonces. Recent nonces survive.
//   3. **Reschedule** — after the alarm body runs, `getAlarm()` is
//      non-null again so the hourly cadence continues.
//
// Sweep detection uses the ledger's own function rather than peeking at
// SQL directly: `recordSeenNonce` returns `{ fresh: true }` if the nonce
// was pruned (no longer in the ledger).

import { describe, expect, it } from "vitest";
import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { recordSeenNonce } from "../../src/storage/seen-nonces.ts";

/**
 * A trust store of its own for one test. The gateway's `Env` types the
 * namespace by its class, so a call the class does not answer fails the type
 * check.
 */
function trustStore(name: string) {
  return env.TRUST_STORE.get(env.TRUST_STORE.idFromName(name));
}

describe("TrustStore DO alarm (cloister-0719da)", () => {
  it("bootstraps an alarm on first method call (constructor's ensureAlarmScheduled)", async () => {
    const stub = trustStore("alarm-bootstrap");
    // Touch any method so the DO is instantiated. The constructor's
    // blockConcurrencyWhile defers this call until the bootstrap
    // resolves, so an alarm is guaranteed scheduled by the time we
    // observe `getAlarm()`.
    await stub.getLeaseCounter("dummy-peer");
    await runInDurableObject(stub, async (_, state) => {
      const alarmAt = await state.storage.getAlarm();
      expect(alarmAt).not.toBeNull();
      expect(typeof alarmAt).toBe("number");
      expect(alarmAt).toBeGreaterThan(Date.now());
    });
  });

  it("alarm() prunes ancient seen_nonces; recent nonces survive", async () => {
    const stub = trustStore("alarm-sweep-nonces");
    const now = Date.now();
    await runInDurableObject(stub, async (_, state) => {
      // Recent nonce (within retention window).
      recordSeenNonce(state.storage.sql, "cert-a", "nonce-recent", now - 1_000);
      // Ancient nonce (well past the 1-hour SEEN_NONCES_RETENTION_MS).
      recordSeenNonce(state.storage.sql, "cert-b", "nonce-ancient", now - (24 * 60 * 60 * 1000));
    });
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);
    // Ledger probe: recordSeenNonce returns fresh:true if the
    // nonce is no longer in the ledger (i.e. it was pruned and the
    // re-record is the first observation). The recent nonce was kept,
    // so re-recording it returns fresh:false.
    await runInDurableObject(stub, async (_, state) => {
      const recentResult = recordSeenNonce(state.storage.sql, "cert-a", "nonce-recent", now);
      expect(recentResult.fresh).toBe(false);  // still there → not fresh
      const ancientResult = recordSeenNonce(state.storage.sql, "cert-b", "nonce-ancient", now);
      expect(ancientResult.fresh).toBe(true);  // pruned → fresh again
    });
  });

  it("alarm() reschedules itself so the hourly cadence continues", async () => {
    const stub = trustStore("alarm-reschedule");
    // Trigger one run.
    await stub.getLeaseCounter("dummy");
    await runDurableObjectAlarm(stub);
    // After the alarm body returns, `setAlarm` should have re-armed.
    await runInDurableObject(stub, async (_, state) => {
      const alarmAt = await state.storage.getAlarm();
      expect(alarmAt).not.toBeNull();
      expect(typeof alarmAt).toBe("number");
      expect(alarmAt).toBeGreaterThan(Date.now());
    });
  });

  it("ensureAlarmScheduled is idempotent — pre-existing alarm is preserved", async () => {
    const stub = trustStore("alarm-idempotent");
    let firstAlarmAt: number | null = null;
    await runInDurableObject(stub, async (_, state) => {
      firstAlarmAt = await state.storage.getAlarm();
    });
    // A subsequent ensure call must NOT shift the deadline. The method is
    // private, and TypeScript checks a private member named in brackets, so
    // the test stops compiling if the method goes, where an optional call
    // would call nothing and pass.
    await runInDurableObject(stub, async (instance, state) => {
      await instance["ensureAlarmScheduled"]();
      const secondAlarmAt = await state.storage.getAlarm();
      expect(secondAlarmAt).toBe(firstAlarmAt);
    });
  });
});
