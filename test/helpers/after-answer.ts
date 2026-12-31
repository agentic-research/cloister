// A request's `waitUntil` (`AfterAnswer`, src/router.ts), for a test that calls
// a route or a backend itself.

import type { RequestContext } from "../../src/backends.ts";
import type { AfterAnswer } from "../../src/router.ts";
import { ANONYMOUS_PEER } from "../../src/routes/roots-state.ts";

/** A request's `waitUntil`, and what it was given: the work the runtime is to see to its end. */
export function heldToTheEnd(): { afterAnswer: AfterAnswer; held: Promise<unknown>[] } {
  const held: Promise<unknown>[] = [];
  return { afterAnswer: { waitUntil: (promise) => { held.push(promise); } }, held };
}

/** That of a request whose client stays for its answer, so nothing it asks for has to go on without one. */
export const STAYING: AfterAnswer = { waitUntil: () => {} };

/** A request of the peer `peerFp`'s, whose client stays for its answer. */
export const requestOf = (peerFp: string): RequestContext => ({ peerFp, ctx: STAYING });

/** One of no peer that a lease names. */
export const ANONYMOUS_REQUEST = requestOf(ANONYMOUS_PEER);
