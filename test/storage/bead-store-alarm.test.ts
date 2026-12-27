/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A repository's bead store shows a bead once TrustStore has the attestation
// it is owed (ADR-0012, amended 2026-12-26). Until then the bead is staged,
// where no tool reads it, with the write it is owed beside it. A hand-over
// that did not end leaves both, and the store's alarm takes them up again, by
// the waits TrustStore's own queue has, until the bead is shown.
//
// The tests work a day ahead of the machine's clock, as the trust store's
// alarm tests do, so the pool, which runs an alarm by that clock, runs none
// of theirs.

import { abortAllDurableObjects, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { beadStoreStub, type BeadStore } from "../../src/beads.ts";
import { PENDING_BATCH, RETRY_BACKOFF_MS, dueRetries } from "../../src/storage/pending-attestations.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Bead, Env } from "../../src/types.ts";
import {
  attestationOf, stagedBeads, storeToolCall, storeToolValue, storedBeads, type StoreToolResult,
} from "../helpers/bead-store.ts";
import { REFUSED, refuseRemoval, refuseRows, takeRows } from "../helpers/refuse-rows.ts";

const gatewayEnv = env as unknown as Env;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const FIRST_RETRY = RETRY_BACKOFF_MS[0]!;

/** The time the stores' clocks read. */
let now = 0;
/** A peer of the test's own: the trust store is every test's. */
let peer = "";

beforeEach(() => {
  now = Date.now() + DAY;
  peer = `sha256:bead-store-alarm-${crypto.randomUUID()}`;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await attestAgain();
});

/** Move the stores' clocks on. */
function later(ms: number): void {
  now += ms;
  vi.setSystemTime(now);
}

/** A repository of its own for one test. */
const repoOf = (name: string): string => `/repos/bead-store-alarm/${name}`;
const beadStore = (name: string): DurableObjectStub<BeadStore> => beadStoreStub(gatewayEnv, repoOf(name));

/**
 * Stop every store and reach `name`'s again, so its next call starts it on
 * what it stored. A stub from before the stop reaches nothing.
 */
async function restarted(name: string): Promise<DurableObjectStub<BeadStore>> {
  await abortAllDurableObjects();
  return beadStore(name);
}

/** A bead as the orchestrator makes one for `name`'s store. */
function beadIn(name: string, title: string): Bead {
  return {
    id: crypto.randomUUID(), title, description: "", state: "open", priority: 0, labels: [],
    created_at: "2020-09-13 12:26:40", updated_at: "2020-09-13 12:26:40", repo: repoOf(name),
  };
}

/** Have TrustStore take nothing of `whose`, in its chain or among the writes that wait. */
async function attestNothing(whose = peer): Promise<void> {
  await refuseRows(trustStoreStub(gatewayEnv), "peer_attestations", `NEW.peer_fingerprint = '${whose}'`);
  await refuseRows(trustStoreStub(gatewayEnv), "pending_attestations", `NEW.peer_fp = '${whose}'`);
}

/** Have TrustStore take every row again. */
async function attestAgain(): Promise<void> {
  await takeRows(trustStoreStub(gatewayEnv), "peer_attestations");
  await takeRows(trustStoreStub(gatewayEnv), "pending_attestations");
}

/** Give `name`'s store a bead while TrustStore takes nothing of it, so the store is left with it staged. */
async function leaveStaged(name: string, title: string, whose = peer): Promise<Bead> {
  const bead = beadIn(name, title);
  await attestNothing(whose);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(async () => { await beadStore(name).writeBead(bead, await attestationOf(bead, whose)); })
    .rejects.toThrow(`bead ${bead.id} is staged, and not shown yet`);
  warn.mockRestore();
  await attestAgain();
  return bead;
}

/** What the store's alarm is set for. */
function alarmOf(stub: DurableObjectStub<BeadStore>): Promise<number | null> {
  return runInDurableObject(stub, (_, state) => state.storage.getAlarm());
}

/** The writes the store has yet to hand over: each one's bead, its failed retries and its next. */
function waiting(name: string): Promise<[bead: string | null, failed: number, next: number][]> {
  return runInDurableObject(beadStore(name), (_, state) =>
    dueRetries(state.storage.sql, Number.MAX_SAFE_INTEGER, 1000)
      .map((row): [string | null, number, number] => [row.bead_id, row.attempts, row.next_retry_at]));
}

/** The columns that tell one row of the store's queue from another. */
function queueKey(name: string): Promise<string[]> {
  return runInDurableObject(beadStore(name), (_, state) =>
    state.storage.sql.exec<{ name: string; pk: number }>("PRAGMA table_info(pending_attestations)").toArray()
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name));
}

/** What TrustStore has of a peer: its chain, and the writes that wait there, each by its bead. */
async function attested(whose = peer) {
  const trustStore = trustStoreStub(gatewayEnv);
  return {
    chain:   (await trustStore.listAttestationsForPeer(whose)).map((row) => [row.seq, row.bead_id, row.content_hash]),
    pending: (await trustStore.listPendingForPeer(whose)).map((row) => row.bead_id),
  };
}

const NOTHING_ATTESTED = { chain: [], pending: [] };

/** The bead store's structured lines a spy on one console method caught. */
function linesOf(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return spy.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((line) => line["target"] === "bead_store");
}

const titles = (beads: readonly { title: string }[]): string[] => beads.map((bead) => bead.title).sort();

describe("a bead is shown once TrustStore has its attestation", () => {
  it("shows a bead whose attestation is in its peer's chain, as it was given, and holds nothing of it back", async () => {
    const bead = beadIn("lands", "landed");
    const attestation = await attestationOf(bead, peer, 1_600_000_000_000);
    await beadStore("lands").writeBead(bead, attestation);

    expect(await storedBeads(gatewayEnv, bead.repo!)).toEqual([{ ...bead, content_hash: attestation.contentHash }]);
    expect(await stagedBeads(gatewayEnv, bead.repo!)).toEqual([]);
    expect(await waiting("lands")).toEqual([]);
    const rows = await trustStoreStub(gatewayEnv).listAttestationsForPeer(peer);
    // The row is dated by the call, as the bead is, not by the store's clock.
    expect(rows.map((row) => [row.bead_id, row.content_hash, row.created_at]))
      .toEqual([[bead.id, attestation.contentHash, 1_600_000_000_000]]);
  });

  it("shows a bead whose attestation the chain did not take and TrustStore keeps", async () => {
    await refuseRows(trustStoreStub(gatewayEnv), "peer_attestations", `NEW.peer_fingerprint = '${peer}'`);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bead = beadIn("waits", "waits there");
    await beadStore("waits").writeBead(bead, await attestationOf(bead, peer));

    expect(titles(await storedBeads(gatewayEnv, bead.repo!))).toEqual(["waits there"]);
    expect(await stagedBeads(gatewayEnv, bead.repo!)).toEqual([]);
    expect(await waiting("waits")).toEqual([]);
    expect(await attested()).toEqual({ chain: [], pending: [bead.id] });
  });

  it("holds a bead back while TrustStore takes neither row: the call says so, and no tool finds the bead", async () => {
    await attestNothing();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bead = beadIn("held-back", "held back");
    const attestation = await attestationOf(bead, peer, 1_600_000_000_000);
    await expect(() => beadStore("held-back").writeBead(bead, attestation))
      .rejects.toThrow(`bead ${bead.id} is staged, and not shown yet: ${REFUSED}. The store tries again until it is`);

    expect(linesOf(warn)).toEqual([{
      target: "bead_store", op: "write_bead", outcome: "left_staged",
      bead_id: bead.id, content_hash: attestation.contentHash, err: { type: "Error", message: REFUSED },
    }]);
    expect(await attested()).toEqual(NOTHING_ATTESTED);
    expect(await stagedBeads(gatewayEnv, bead.repo!))
      .toEqual([{ id: bead.id, title: "held back", content_hash: attestation.contentHash }]);
    // Its next try is counted from now, whenever the call says it was made.
    expect(await waiting("held-back")).toEqual([[bead.id, 0, now + FIRST_RETRY]]);

    const repo = bead.repo!;
    expect(await storedBeads(gatewayEnv, repo)).toEqual([]);
    expect(await storeToolValue(gatewayEnv, repo, "bead_search", { repo, query: "held" })).toEqual({ beads: [] });
    for (const [tool, args] of [
      ["bead_close", {}], ["bead_comment", { body: "hello" }], ["bead_update", { title: "renamed" }],
    ] as const) {
      const answer = await storeToolCall(gatewayEnv, repo, tool, { repo, id: bead.id, ...args });
      expect([tool, (answer.result as StoreToolResult).isError]).toEqual([tool, true]);
    }
    expect((await stagedBeads(gatewayEnv, repo)).map((row) => row.title)).toEqual(["held back"]);
  });

  it("stages a bead and the write it is owed in one step: where either is refused, neither is held and nothing is attested", async () => {
    for (const table of ["staged_beads", "pending_attestations"]) {
      const name = `stage/${table}`;
      const bead = beadIn(name, "refused");
      await refuseRows(beadStore(name), table);
      await expect(async () => { await beadStore(name).writeBead(bead, await attestationOf(bead, peer)); })
        .rejects.toThrow(REFUSED);
      expect(await stagedBeads(gatewayEnv, bead.repo!)).toEqual([]);
      expect(await waiting(name)).toEqual([]);
      expect(await storedBeads(gatewayEnv, bead.repo!)).toEqual([]);
    }
    expect(await attested()).toEqual(NOTHING_ATTESTED);
  });

  it("a queue that told a peer's writes apart by their content gains its key as the store starts, and the bead that waits is shown", async () => {
    const name = "older-queue";
    const bead = await leaveStaged(name, "waits through a new key");
    const held = await waiting(name);
    expect(held.map(([id]) => id)).toEqual([bead.id]);
    // The queue as the store first made it, with the row that waits in it.
    await runInDurableObject(beadStore(name), (_, state) => {
      const sql = state.storage.sql;
      const { sql: made } = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'pending_attestations'").one();
      sql.exec("ALTER TABLE pending_attestations RENAME TO newer");
      sql.exec(made.replace("PRIMARY KEY (peer_fp, content_hash, sig)", "PRIMARY KEY (peer_fp, content_hash)"));
      sql.exec("INSERT INTO pending_attestations SELECT * FROM newer");
      sql.exec("DROP TABLE newer");
    });
    expect(await queueKey(name)).toEqual(["peer_fp", "content_hash"]);

    const again = await restarted(name);
    expect(await queueKey(name)).toEqual(["peer_fp", "content_hash", "sig"]);
    expect(await waiting(name)).toEqual(held);

    later(FIRST_RETRY);
    expect(await runDurableObjectAlarm(again)).toBe(true);
    expect((await storedBeads(gatewayEnv, bead.repo!)).map((row) => row.title)).toEqual(["waits through a new key"]);
    expect(await waiting(name)).toEqual([]);
  });

  it("shows a bead in one step: where one of its statements is refused, the bead stays staged with its write", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const refusals: [name: string, refuse: (stub: DurableObjectStub<BeadStore>) => Promise<void>][] = [
      ["the bead's row", (stub) => refuseRows(stub, "beads")],
      ["the end of its staging", (stub) => refuseRemoval(stub, "staged_beads")],
      ["the end of its write's wait", (stub) => refuseRemoval(stub, "pending_attestations")],
    ];
    for (const [name, refuse] of refusals) {
      const bead = beadIn(`show/${name}`, name);
      await refuse(beadStore(`show/${name}`));
      await expect(async () => { await beadStore(`show/${name}`).writeBead(bead, await attestationOf(bead, peer)); })
        .rejects.toThrow(`bead ${bead.id} is staged, and not shown yet: ${REFUSED}`);
      expect([name, titles(await storedBeads(gatewayEnv, bead.repo!))]).toEqual([name, []]);
      expect([name, titles(await stagedBeads(gatewayEnv, bead.repo!))]).toEqual([name, [name]]);
      expect([name, await waiting(`show/${name}`)]).toEqual([name, [[bead.id, 0, now + FIRST_RETRY]]]);
    }
  });

  it("refuses a bead whose id it holds, shown or staged, and leaves the one it holds", async () => {
    const shown = beadIn("twice", "shown");
    await beadStore("twice").writeBead(shown, await attestationOf(shown, peer));
    const staged = await leaveStaged("twice", "staged");
    const before = await attested();

    for (const [held, reason] of [
      [shown, `the store holds a bead ${shown.id}`],
      [staged, "UNIQUE constraint failed: staged_beads.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)"],
    ] as const) {
      const other = { ...held, title: "another" };
      await expect(async () => { await beadStore("twice").writeBead(other, await attestationOf(other, peer)); })
        .rejects.toThrow(reason);
    }
    expect(titles(await storedBeads(gatewayEnv, repoOf("twice")))).toEqual(["shown"]);
    expect(titles(await stagedBeads(gatewayEnv, repoOf("twice")))).toEqual(["staged"]);
    expect((await waiting("twice")).map(([bead]) => bead)).toEqual([staged.id]);
    expect(await attested()).toEqual(before);
  });
});

describe("the bead store's alarm: when it runs", () => {
  it("a store with nothing staged sets none, and a run with nothing to do sets no other", async () => {
    expect(await storedBeads(gatewayEnv, repoOf("nothing"))).toEqual([]);
    expect(await alarmOf(beadStore("nothing"))).toBeNull();

    const bead = beadIn("nothing", "shown at once");
    await beadStore("nothing").writeBead(bead, await attestationOf(bead, peer));
    later(FIRST_RETRY);
    expect(await runDurableObjectAlarm(beadStore("nothing"))).toBe(true);
    expect(await alarmOf(beadStore("nothing"))).toBeNull();
  });

  it("a write sets it for the bead's first retry before it stages the bead, and never moves it later", async () => {
    // Set though the stage is refused, so no staged bead can be without one,
    // and by the store's clock, whatever time the write was made at.
    await refuseRows(beadStore("first"), "staged_beads");
    const refused = beadIn("first", "refused");
    await expect(async () => { await beadStore("first").writeBead(refused, await attestationOf(refused, peer, now + HOUR)); })
      .rejects.toThrow(REFUSED);
    const set = now + FIRST_RETRY;
    expect(await alarmOf(beadStore("first"))).toBe(set);

    await takeRows(beadStore("first"), "staged_beads");
    later(10_000);
    await leaveStaged("first", "staged");
    expect(await alarmOf(beadStore("first"))).toBe(set);
  });

  it("a start on a staged bead brings it forward to the bead's retry", async () => {
    const bead = await leaveStaged("start", "staged");
    const retry = now + FIRST_RETRY;
    await runInDurableObject(beadStore("start"), (_, state) => state.storage.setAlarm(now + HOUR));
    const store = await restarted("start");
    expect(await alarmOf(store)).toBe(retry);
    expect(await waiting("start")).toEqual([[bead.id, 0, retry]]);
  });
});

describe("the bead store's alarm: what a run does", () => {
  it("shows a bead that was left staged, in a store that has started again, with the row its write makes now", async () => {
    const bead = await leaveStaged("finishes", "left staged");
    const store = await restarted("finishes");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    later(FIRST_RETRY);
    expect(await runDurableObjectAlarm(store)).toBe(true);

    const { contentHash } = await attestationOf(bead, peer);
    expect(await storedBeads(gatewayEnv, bead.repo!)).toEqual([{ ...bead, content_hash: contentHash }]);
    expect(await stagedBeads(gatewayEnv, bead.repo!)).toEqual([]);
    expect(await waiting("finishes")).toEqual([]);
    const rows = await trustStoreStub(gatewayEnv).listAttestationsForPeer(peer);
    expect(rows.map((row) => [row.bead_id, row.content_hash, row.created_at])).toEqual([[bead.id, contentHash, now]]);
    expect(linesOf(log)).toEqual([{
      target: "bead_store", op: "alarm", outcome: "staged_bead_shown", bead_id: bead.id, content_hash: contentHash,
    }]);
    expect(await alarmOf(store)).toBeNull();
  });

  it("shows a bead whose attestation had landed, and writes no second row", async () => {
    // The store could not show the bead once TrustStore had its attestation.
    const bead = beadIn("landed-before", "attested, not shown");
    const { contentHash } = await attestationOf(bead, peer);
    await refuseRows(beadStore("landed-before"), "beads");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(async () => { await beadStore("landed-before").writeBead(bead, await attestationOf(bead, peer)); })
      .rejects.toThrow(REFUSED);
    expect(await attested()).toEqual({ chain: [[1, bead.id, contentHash]], pending: [] });

    await takeRows(beadStore("landed-before"), "beads");
    later(FIRST_RETRY);
    await runDurableObjectAlarm(beadStore("landed-before"));
    expect(titles(await storedBeads(gatewayEnv, bead.repo!))).toEqual(["attested, not shown"]);
    expect(await attested()).toEqual({ chain: [[1, bead.id, contentHash]], pending: [] });
  });

  it("counts a hand-over that fails again, says so, and waits longer for the next", async () => {
    const bead = await leaveStaged("fails-again", "still staged");
    const { contentHash } = await attestationOf(bead, peer);
    await attestNothing();
    later(FIRST_RETRY);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runDurableObjectAlarm(beadStore("fails-again"));

    expect(linesOf(warn)).toEqual([{
      target: "bead_store", op: "alarm", outcome: "attempt_failed", bead_id: bead.id, content_hash: contentHash,
      retries_failed: 1, err: { type: "Error", message: REFUSED },
    }]);
    const next = now + RETRY_BACKOFF_MS[1]!;
    expect(await waiting("fails-again")).toEqual([[bead.id, 1, next]]);
    expect(await alarmOf(beadStore("fails-again"))).toBe(next);
    expect(await storedBeads(gatewayEnv, bead.repo!)).toEqual([]);
    expect(titles(await stagedBeads(gatewayEnv, bead.repo!))).toEqual(["still staged"]);
  });

  it("a bead it cannot hand over yet leaves the rest to be shown", async () => {
    const other = `${peer}-other`;
    await leaveStaged("the-rest", "first, refused");
    later(1);
    await leaveStaged("the-rest", "second", other);
    await attestNothing();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    later(FIRST_RETRY);
    await runDurableObjectAlarm(beadStore("the-rest"));
    expect(titles(await storedBeads(gatewayEnv, repoOf("the-rest")))).toEqual(["second"]);
    expect(titles(await stagedBeads(gatewayEnv, repoOf("the-rest")))).toEqual(["first, refused"]);
  });

  it("takes up a batch at a time, the ones due first, and runs again at once when more is due", async () => {
    for (let i = 0; i <= PENDING_BATCH; i++) {
      await leaveStaged("batch", `bead ${String(i).padStart(3, "0")}`);
      later(1);
    }
    vi.spyOn(console, "log").mockImplementation(() => {});
    later(FIRST_RETRY);
    await runDurableObjectAlarm(beadStore("batch"));
    expect(titles(await stagedBeads(gatewayEnv, repoOf("batch")))).toEqual([`bead ${String(PENDING_BATCH).padStart(3, "0")}`]);
    expect((await storedBeads(gatewayEnv, repoOf("batch"))).length).toBe(PENDING_BATCH);
    expect(await alarmOf(beadStore("batch"))).toBeLessThanOrEqual(now);

    await runDurableObjectAlarm(beadStore("batch"));
    expect(await stagedBeads(gatewayEnv, repoOf("batch"))).toEqual([]);
    expect((await storedBeads(gatewayEnv, repoOf("batch"))).length).toBe(PENDING_BATCH + 1);
  });

  it("two hand-overs of one bead under way together show it once, with one row", async () => {
    // As a run may overlap the call that staged the bead.
    const bead = await leaveStaged("together", "once");
    const { contentHash } = await attestationOf(bead, peer);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    later(FIRST_RETRY);
    await runInDurableObject(beadStore("together"), async (store) => { await Promise.all([store.alarm(), store.alarm()]); });
    expect(titles(await storedBeads(gatewayEnv, bead.repo!))).toEqual(["once"]);
    expect(await attested()).toEqual({ chain: [[1, bead.id, contentHash]], pending: [] });
    expect(linesOf(log).map((line) => line["outcome"])).toEqual(["staged_bead_shown"]);
  });
});
