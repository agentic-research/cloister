// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A request the gateway relays whole: a tenant's, to the tenant's gateway
// (./tenant-dispatch.ts), one for notme (./notme-identity.ts), and an
// httpProxy route's (../manifest/runtime.ts). The peer it reaches answers it.
// Where none does, the gateway says so: 502 (RFC 9110 §15.6.3; ADR-0002,
// amended 2026-12-25).

import { describeError, logEvent } from "../obs/log.ts";

/**
 * The gateway's answer to a request it relayed through `binding`: `answer`,
 * the peer's, as it came, or a 502 when the request failed before one.
 *
 * A failed fetch must not leave the route: workerd ends the client's
 * connection with no answer when the peer's was lost, so the client could not
 * tell a peer that is down from a gateway that is.
 *
 * The failure is logged by its type alone, as the vault logs its own
 * (`requestUpstream`, ./vault-proxy.ts): a fetch error's message can name the
 * URL, and a relayed URL's query is its client's.
 */
export async function relayed(binding: string, answer: Promise<Response>): Promise<Response> {
  try {
    return await answer;
  } catch (err) {
    logEvent("error", {
      target:   "relay",
      op:       "request",
      outcome:  "unreached",
      binding,
      err_type: describeError(err).type,
    });
    return new Response("bad gateway", { status: 502 });
  }
}
