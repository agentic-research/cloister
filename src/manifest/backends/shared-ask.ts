/**
 * An ask of an upstream's that several requests need the outcome of, made
 * once: for its list of tools, and for a session with it (ADR-0006, amended
 * 2026-12-31).
 *
 * The request that finds none in flight begins one, and each that comes while
 * it is in flight waits for that one, which is then another client's request
 * to end. The runtime cancels what a request started once its client leaves,
 * and what it cancels comes to nothing, so nobody who waits for it is ever
 * told. So:
 *
 *  - The request that begins an ask has the runtime see it through, though
 *    its client leaves (`AfterAnswer`).
 *  - No request waits for one longer than `SHARED_ASK_MS` after it began, and
 *    one that comes later begins another. So an upstream that does not answer
 *    is given up on, and so is an ask that was cut off with the request that
 *    began it, whatever ended that request.
 *
 * What a request asks for its own client alone is not shared, and ends when
 * that client leaves (`lint/test/workerd-caller-departure.test.mjs`).
 */

import type { AfterAnswer } from "../../router.ts";

/**
 * How long a shared ask is waited for. The gateway answers a `tools/list` once
 * each upstream has listed its tools or failed to, so an upstream that does
 * not answer keeps the others' tools from the client for this long, and no
 * longer. It is half of what a client on MCP's TypeScript SDK waits for an
 * answer unless it is told otherwise: 60 seconds, the
 * `DEFAULT_REQUEST_TIMEOUT_MSEC` of @modelcontextprotocol/sdk 1.32.3.
 */
export const SHARED_ASK_MS = 30_000;

export class SharedAsk<T> {
  /** What a request that waited its time is told, as "the upstream opened no session". */
  private readonly unanswered: string;

  private begun: { readonly at: number; readonly outcome: Promise<T> } | null = null;

  constructor(unanswered: string) {
    this.unanswered = unanswered;
  }

  /**
   * What the ask in flight comes to. With none in flight, `ask` is begun, for
   * the request `ctx` is of.
   */
  outcome(ask: () => Promise<T>, ctx: AfterAnswer): Promise<T> {
    const now = Date.now();
    if (this.begun !== null) {
      const left = this.begun.at + SHARED_ASK_MS - now;
      if (left > 0) return this.within(left, this.begun.outcome);
    }
    const begun = { at: now, outcome: ask() };
    this.begun = begun;
    const ended = (): void => { if (this.begun === begun) this.begun = null; };
    begun.outcome.then(ended, ended);
    const outcome = this.within(SHARED_ASK_MS, begun.outcome);
    // What fails it is told to those who wait for it.
    ctx.waitUntil(outcome.then(() => undefined, () => undefined));
    return outcome;
  }

  /** What `outcome` comes to, or the refusal of who has waited `ms` for it. */
  private within(ms: number, outcome: Promise<T>): Promise<T> {
    return new Promise((given, refused) => {
      const late = setTimeout(() => refused(new Error(`${this.unanswered} in ${SHARED_ASK_MS / 1000} s`)), ms);
      outcome.then(given, refused).finally(() => clearTimeout(late));
    });
  }
}
