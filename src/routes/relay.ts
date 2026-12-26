// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A request handed on whole, and its peer's answer (ADR-0002, amended
// 2026-12-25 and 2026-12-26).
//
// A tenant's row, the proxy to notme and an httpProxy each hand a request to
// one peer, and what that peer answers is the answer. The request goes there
// alone: a peer that names another place gives that answer (a 3xx), and the
// client may follow it. A peer may give no answer: one with no address, one
// that refuses the connection or ends it. The failure would leave the route,
// and workerd ends the client's connection with nothing sent, so the client
// could not tell a peer that is down from a gateway that is. It is answered
// 502 (RFC 9110 §15.6.3), as Go's `httputil.ReverseProxy` answers.
//
// Whole is every line of the message but those of the connection it came on,
// either way (vault/src/relayed-fields.ts): what the client says of its
// connection to the gateway is not so of the gateway's to the peer. The one
// change of protocol workerd carries from end to end is a WebSocket's, so a
// request for one asks the peer for one.
//
// The answer names no peer. The log names the binding the request went
// through, and the error by its type alone: its message can name the URL,
// whose query is the client's.

import type { HttpEndpoint } from "../core-env.ts";
import { describeError, logEvent } from "../obs/log.ts";
import { returnedResponse } from "../../vault/src/inject.ts";
import { connectionFields } from "../../vault/src/relayed-fields.ts";

/**
 * The answer `peer`, which `binding` names, gives the client's `request` made
 * at `url` (`returnedResponse`: the credential it carries is the client's
 * own), or a 502 when it gives none.
 */
export async function relayed(binding: string, peer: HttpEndpoint, url: string, request: Request): Promise<Response> {
  // The client's method, headers and body, at the peer's URL.
  const handedOn = new Request(new Request(url, request), { redirect: "manual" });
  for (const name of connectionFields(request.headers)) handedOn.headers.delete(name);
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") handedOn.headers.set("upgrade", "websocket");
  try {
    return await returnedResponse(await peer.fetch(handedOn), "caller");
  } catch (err) {
    logEvent("error", {
      target: "relay",
      op: "request",
      outcome: "unreached",
      binding,
      err_type: describeError(err).type,
    });
    return new Response("bad gateway", { status: 502 });
  }
}
