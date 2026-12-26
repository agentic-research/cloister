// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Durable Object's alarm, kept set (ADR-0012, amended 2026-12-26).
//
// An object has one alarm, and one with periodic work sets it for when there
// is next some. The platform runs an alarm that failed again a few times and
// then no more: workerd runs one seven times over about two and a half
// minutes, and a store that starts again finds none set. So a run here is not
// left to it. Work that fails is logged, and the run sets the next one itself.
// `lint/test/object-alarms.test.mjs` holds each object's alarm to this module.

import { logEvent } from "../obs/log.ts";

/** How long after a run whose work failed the next one is. */
export const RUN_AGAIN_MS = 60_000;

/** What of an object's storage its alarm is set through. */
export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

/**
 * Set the alarm for `at`, unless it is set for sooner. Null asks for none.
 * While an object's alarm runs none is set, so a run sets it for whenever
 * there is more, and a start or a call that adds work only brings it forward.
 */
export async function bringAlarmForward(storage: AlarmStorage, at: number | null): Promise<void> {
  if (at === null) return;
  const set = await storage.getAlarm();
  if (set === null || at < set) await storage.setAlarm(at);
}

/**
 * One run of the alarm of the object `target` names. `work` is given the time,
 * does what is due, and answers when there is more, or null for none, which
 * the alarm is set for. Work that awaits lets other calls run in between, so
 * it reads when there is more last. Work that throws is logged, and the next
 * run is `RUN_AGAIN_MS` on, however many have failed.
 */
export async function runAlarm(
  storage: AlarmStorage,
  target: string,
  work: (nowMs: number) => number | null | Promise<number | null>,
): Promise<void> {
  const now = Date.now();
  let next: number | null;
  try {
    next = await work(now);
  } catch (error) {
    logEvent("error", { target, op: "alarm", outcome: "run_failed", err: error });
    next = now + RUN_AGAIN_MS;
  }
  await bringAlarmForward(storage, next);
}
