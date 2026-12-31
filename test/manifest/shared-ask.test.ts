/**
 * An ask of an upstream's that several requests need the outcome of, made once
 * (`SharedAsk`, src/manifest/backends/shared-ask.ts; ADR-0006, amended
 * 2026-12-31).
 *
 * No request here has a client that can leave.
 * `gen/test/emit-workerd-code.test.mjs` has one leave the gateway the image
 * runs, and another wait for what the first one's request began.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHARED_ASK_MS, SharedAsk } from "../../src/manifest/backends/shared-ask.ts";
import { STAYING, heldToTheEnd } from "../helpers/after-answer.ts";

interface Begun { readonly given: (outcome: string) => void; readonly refused: (why: Error) => void }

/** One shared ask, and each time it was begun, which comes to what the test says. */
function shared() {
  const begun: Begun[] = [];
  const session = new SharedAsk<string>("the upstream opened no session");
  const ask = () => new Promise<string>((given, refused) => { begun.push({ given, refused }); });
  return { begun, outcome: (ctx = STAYING) => session.outcome(ask, ctx) };
}

const LATE = new Error("the upstream opened no session in 30 s");

describe("an ask several requests need", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("is made once for the requests that come while it is in flight, and each is given what it comes to", async () => {
    const { begun, outcome } = shared();
    const waiting = [outcome(), outcome(), outcome()];
    expect(begun).toHaveLength(1);
    begun[0].given("a session");
    expect(await Promise.all(waiting)).toEqual(["a session", "a session", "a session"]);

    // It has ended, so the next request's is another.
    const next = outcome();
    expect(begun).toHaveLength(2);
    begun[1].given("another");
    expect(await next).toBe("another");
  });

  it("is the runtime's to see through for the request that began it, and for no other", async () => {
    const { begun, outcome } = shared();
    const [first, second] = [heldToTheEnd(), heldToTheEnd()];
    const waiting = [outcome(first.afterAnswer), outcome(second.afterAnswer)];
    expect([first.held.length, second.held.length]).toEqual([1, 0]);
    let ended = false;
    const held = first.held[0].then(() => { ended = true; });
    await Promise.resolve();
    expect(ended).toBe(false);
    begun[0].given("a session");
    await held;
    await Promise.all(waiting);
  });

  it("fails each request that waits for it with what failed it, which the runtime is not told, and the next request begins another", async () => {
    const { begun, outcome } = shared();
    const { afterAnswer, held } = heldToTheEnd();
    const waiting = Promise.allSettled([outcome(afterAnswer), outcome()]);
    const refusal = new Error("upstream initialize returned HTTP 503");
    begun[0].refused(refusal);
    expect((await waiting).map((each) => each.status === "rejected" && each.reason)).toEqual([refusal, refusal]);
    expect(await Promise.all(held)).toEqual([undefined]);

    const next = outcome();
    expect(begun).toHaveLength(2);
    begun[1].given("a session");
    expect(await next).toBe("a session");
  });

  it("is waited for 30 seconds after it began and no longer, by the request that began it and by each that came since, and the next one begins another", async () => {
    vi.useFakeTimers();
    const { begun, outcome } = shared();
    const { afterAnswer, held } = heldToTheEnd();
    const settled: string[] = [];
    const watch = (who: string, waiting: Promise<string>) =>
      waiting.then((value) => settled.push(`${who}: ${value}`), (why: Error) => settled.push(`${who}: ${why.message}`));
    const waiting = [watch("the first", outcome(afterAnswer))];
    await vi.advanceTimersByTimeAsync(10_000);
    waiting.push(watch("one that came since", outcome()));
    await vi.advanceTimersByTimeAsync(SHARED_ASK_MS - 10_001);
    expect(settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(waiting);
    expect(settled).toEqual([`the first: ${LATE.message}`, `one that came since: ${LATE.message}`]);
    // The runtime is let go of it too.
    expect(await Promise.all(held)).toEqual([undefined]);

    const next = outcome();
    expect(begun).toHaveLength(2);
    // What the first comes to at last is nobody's, and the next is still in flight.
    begun[0].given("too late");
    await vi.advanceTimersByTimeAsync(0);
    const last = outcome();
    expect(begun).toHaveLength(2);
    begun[1].given("a session");
    expect(await Promise.all([next, last])).toEqual(["a session", "a session"]);
    expect(vi.getTimerCount(), "a wait that has ended keeps no timer").toBe(0);
  });
});
