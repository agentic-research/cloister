/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// What sets an object's alarm (`src/storage/alarm.ts`; ADR-0012, amended
// 2026-12-26), over storage that is one time or none. The stores' own tests
// run their alarms where the stores are (`trust-store-alarm.test.ts`,
// `blob-store-alarm.test.ts`, `bead-store-alarm.test.ts`).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUN_AGAIN_MS, bringAlarmForward, runAlarm, type AlarmStorage } from "../../src/storage/alarm.ts";

const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Storage whose alarm is set for `at`, and every time it is then set for. */
function alarmSetFor(at: number | null): AlarmStorage & { at: number | null; sets: number[] } {
  return {
    at,
    sets: [],
    async getAlarm() { return this.at; },
    async setAlarm(time) { this.at = time; this.sets.push(time); },
  };
}

describe("bringAlarmForward", () => {
  it("sets an alarm that is not set, or set for later, and leaves one set for sooner or for the same time", async () => {
    for (const [set, sets] of [[null, [500]], [501, [500]], [500, []], [499, []]] as const) {
      const storage = alarmSetFor(set);
      await bringAlarmForward(storage, 500);
      expect([set, storage.sets]).toEqual([set, sets]);
    }
  });

  it("sets none for no time", async () => {
    const storage = alarmSetFor(null);
    await bringAlarmForward(storage, null);
    expect(storage.sets).toEqual([]);
  });
});

describe("runAlarm", () => {
  it("gives the work the time, and sets the alarm for when the work says there is more", async () => {
    const storage = alarmSetFor(null);
    const times: number[] = [];
    await runAlarm(storage, "a_store", (nowMs) => { times.push(nowMs); return nowMs + 5; });
    expect([times, storage.sets]).toEqual([[NOW], [NOW + 5]]);
  });

  it("waits for work that takes time, and reads when there is more once it has ended", async () => {
    const storage = alarmSetFor(null);
    const steps: string[] = [];
    await runAlarm(storage, "a_store", async (nowMs) => {
      steps.push("begun");
      await new Promise((resolve) => setTimeout(resolve, 5));
      steps.push("ended", `alarm set ${storage.sets.length} times`);
      return nowMs + 5;
    });
    expect([steps, storage.sets]).toEqual([["begun", "ended", "alarm set 0 times"], [NOW + 5]]);
  });

  it("sets none when the work says there is no more", async () => {
    const storage = alarmSetFor(null);
    await runAlarm(storage, "a_store", () => null);
    expect(storage.sets).toEqual([]);
  });

  it("leaves an alarm that a call has set for sooner while the work was under way", async () => {
    const storage = alarmSetFor(null);
    await runAlarm(storage, "a_store", () => { storage.at = NOW + 1; return NOW + 5; });
    expect([storage.at, storage.sets]).toEqual([NOW + 1, []]);
  });

  it("logs work that fails under the object's name, and sets the alarm for another run", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const storage = alarmSetFor(null);
    await runAlarm(storage, "a_store", () => { throw new TypeError("no work today"); });
    storage.at = null;
    await runAlarm(storage, "a_store", () => Promise.reject(new TypeError("nor later")));
    expect(storage.sets).toEqual([NOW + RUN_AGAIN_MS, NOW + RUN_AGAIN_MS]);
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { target: "a_store", op: "alarm", outcome: "run_failed", err: { type: "TypeError", message: "no work today" } },
      { target: "a_store", op: "alarm", outcome: "run_failed", err: { type: "TypeError", message: "nor later" } },
    ]);
  });

  it("ends with the error when the alarm cannot be set, for the platform to run it again", async () => {
    const storage: AlarmStorage = { getAlarm: async () => null, setAlarm: async () => { throw new Error("no alarm"); } };
    await expect(runAlarm(storage, "a_store", (nowMs) => nowMs)).rejects.toThrow(new Error("no alarm"));
  });
});
