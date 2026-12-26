/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The blob store's alarm (ADR-0003, amended 2026-12-25). An upload nothing
// has written to for a day is removed with its bytes, one to a run, and each
// run sets the alarm for the next, one that fails too (ADR-0012, amended
// 2026-12-26). Opening an upload sets it, and so does a start that finds one.
//
// The pool runs an alarm when its time comes by the machine's clock. Each
// test works a day ahead of that clock (`vi.setSystemTime`, which the store's
// `Date.now()` reads), so no alarm a test sets comes due while it runs, and a
// test runs the alarm itself (`runDurableObjectAlarm`).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abortAllDurableObjects, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { BlobStore } from "../../src/blob-store.ts";
import { RUN_AGAIN_MS } from "../../src/storage/alarm.ts";
import { UPLOAD_KEPT_MS } from "../../src/storage/blob-uploads.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import { REFUSED, refuseRemoval, takeRows } from "../helpers/refuse-rows.ts";

const HOUR = 60 * 60 * 1000;
const REPO = "alarm/app";

/** The time the store's clock reads. */
let now = 0;

beforeEach(() => {
  now = Date.now() + 24 * HOUR;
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

/** A blob store of its own for one test. */
const blobStore = (name: string): DurableObjectStub<BlobStore> =>
  env.BLOB_STORE.get(env.BLOB_STORE.idFromName(`blob-store-alarm/${name}`)) as DurableObjectStub<BlobStore>;

/** Stop every store and reach `name`'s again, so its next call starts it on what it stored. */
async function restarted(name: string): Promise<DurableObjectStub<BlobStore>> {
  await abortAllDurableObjects();
  return blobStore(name);
}

/** What the store's alarm is set for. */
const alarmOf = (stub: DurableObjectStub<BlobStore>): Promise<number | null> =>
  runInDurableObject(stub, (_, state) => state.storage.getAlarm());

/** The uploads the store holds, the longest left first, and how many rows of bytes. */
const held = (stub: DurableObjectStub<BlobStore>): Promise<{ uploads: unknown[]; chunks: number }> =>
  runInDurableObject(stub, (_, { storage: { sql } }) => ({
    uploads: sql.exec("SELECT id FROM store_uploads ORDER BY touched_at").toArray().map((row) => row["id"]),
    chunks: sql.exec("SELECT id FROM store_upload_chunks").toArray().length,
  }));

/** Sends `text` to an upload, as one request. */
async function send(stub: DurableObjectStub<BlobStore>, upload: string, text: string): Promise<void> {
  const bytes = new TextEncoder().encode(text);
  const write = { upload, repo: REPO, writer: crypto.randomUUID(), length: bytes.byteLength, begins: null, maxBytes: 1024 };
  expect((await stub.appendUpload(write, 0, bytes)).kind).toBe("appended");
}

/** The blob store's structured lines a spy on one console method caught. */
const linesOf = (spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] =>
  spy.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((line) => line["target"] === "blob_store");

describe("the blob store's alarm", () => {
  it("is set by an upload that is opened, for a day on, and by none before it", async () => {
    const stub = blobStore("open");
    await stub.put(new TextEncoder().encode("a blob is no upload"));
    expect(await alarmOf(stub)).toBeNull();

    const opened = now;
    await stub.openUpload(REPO);
    expect(await alarmOf(stub)).toBe(opened + UPLOAD_KEPT_MS);
    later(HOUR);
    await stub.openUpload(REPO);
    expect(await alarmOf(stub)).toBe(opened + UPLOAD_KEPT_MS);
  });

  it("removes an upload nothing has written to for a day, with its bytes, and says so", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const stub = blobStore("abandoned");
    const upload = await stub.openUpload(REPO);
    await send(stub, upload, "abandoned");

    later(UPLOAD_KEPT_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(linesOf(info)).toEqual([
      { target: "blob_store", op: "alarm", outcome: "abandoned_upload_removed", repo: REPO, bytes: 9 },
    ]);
    expect(await held(stub)).toEqual({ uploads: [], chunks: 0 });
    expect(await alarmOf(stub)).toBeNull();
  });

  it("keeps an upload a request has written to within the day, and runs again a day after that", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const stub = blobStore("written");
    const upload = await stub.openUpload(REPO);
    later(23 * HOUR);
    const written = now;
    await send(stub, upload, "in time");

    later(HOUR);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(linesOf(info)).toEqual([]);
    expect(await held(stub)).toEqual({ uploads: [upload], chunks: 1 });
    expect(await alarmOf(stub)).toBe(written + UPLOAD_KEPT_MS);
  });

  it("removes one upload to a run, the longest left first, and is due again at once while another is", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const stub = blobStore("several");
    const uploads: string[] = [];
    for (const _ of [1, 2, 3]) {
      uploads.push(await stub.openUpload(REPO));
      later(HOUR);
    }
    const lastOpened = now - HOUR;
    later(UPLOAD_KEPT_MS - 2 * HOUR);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await held(stub)).uploads).toEqual(uploads.slice(1));
    expect(await alarmOf(stub)).toBe(lastOpened - HOUR + UPLOAD_KEPT_MS);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await held(stub)).uploads).toEqual(uploads.slice(2));
    expect(await alarmOf(stub)).toBe(lastOpened + UPLOAD_KEPT_MS);
  });

  it("logs a removal that fails and runs again, however many have failed, until one ends the upload", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const stub = blobStore("removal-fails");
    const upload = await stub.openUpload(REPO);
    await send(stub, upload, "abandoned");
    await refuseRemoval(stub, "store_uploads");

    later(UPLOAD_KEPT_MS);
    const runs = 10;
    for (let run = 1; run <= runs; run++) {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await alarmOf(stub)).toBe(now + RUN_AGAIN_MS);
      later(RUN_AGAIN_MS);
    }
    expect(linesOf(error).map(({ err, ...line }) => line)).toEqual(
      Array.from({ length: runs }, () => ({ target: "blob_store", op: "alarm", outcome: "run_failed" })));
    for (const line of linesOf(error)) expect((line["err"] as { message: string }).message).toContain(REFUSED);
    expect(await held(stub)).toEqual({ uploads: [upload], chunks: 1 });

    await takeRows(stub, "store_uploads");
    await runDurableObjectAlarm(stub);
    expect(await held(stub)).toEqual({ uploads: [], chunks: 0 });
    expect(await alarmOf(stub)).toBeNull();
  });

  it("finds nothing of an upload that was committed and ended", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const stub = blobStore("committed");
    const upload = await stub.openUpload(REPO);
    const bytes = new TextEncoder().encode("a whole push");
    const write = { upload, repo: REPO, writer: crypto.randomUUID(), length: bytes.byteLength, begins: null, maxBytes: 1024 };
    const digest = await digestBytes(bytes);
    expect(await stub.commitUpload(write, 0, bytes, digest)).toEqual({ kind: "stored", algorithm: "sha256" });
    await stub.dropUpload(upload, REPO);

    later(UPLOAD_KEPT_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(linesOf(info)).toEqual([]);
    expect(await stub.get(digest)).toEqual(bytes);
    expect(await alarmOf(stub)).toBeNull();
  });

  it("is set by a start that finds an upload and no alarm, or one set for later, and by none that finds one set for sooner", async () => {
    const stub = blobStore("start");
    const opened = now;
    await stub.openUpload(REPO);
    // What a store that ended between the upload's row and its alarm holds.
    await runInDurableObject(stub, (_, state) => state.storage.deleteAlarm());
    expect(await alarmOf(stub)).toBeNull();

    const again = await restarted("start");
    expect(await alarmOf(again)).toBe(opened + UPLOAD_KEPT_MS);

    // One set for later is a store's whose release kept uploads for longer.
    await runInDurableObject(again, (_, state) => state.storage.setAlarm(opened + UPLOAD_KEPT_MS + HOUR));
    const third = await restarted("start");
    expect(await alarmOf(third)).toBe(opened + UPLOAD_KEPT_MS);

    await runInDurableObject(third, (_, state) => state.storage.setAlarm(opened + HOUR));
    expect(await alarmOf(await restarted("start"))).toBe(opened + HOUR);
  });
});
