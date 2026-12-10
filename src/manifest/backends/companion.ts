/**
 * The gateway's connection to the companion (ADR-0005), resolved once for the
 * two backend kinds that send through it: `udsForward` and `leylineNet`.
 *
 * One name per connection (ADR-0075 §13). The gateway reads its connection to
 * the companion as `COMPANION`, the env row cluster.toml binds to that
 * connection on cloister-router, and the config `cloister cluster generate`
 * renders for the gateway's host binds the same name as a service binding,
 * generated from that connection (ADR-0075 §14, ADR-0090 §2). workerd dials a service binding's address itself, so the
 * request is not subject to the Worker's `globalOutbound`. The Worker's own
 * `fetch()` is: config.capnp gives it `internet`, which allows public
 * addresses only, so a loopback URL is refused there
 * (`connect() blocked by restrictPeers()`).
 *
 * Cloudflare has no `external` services, so wrangler.toml declares no binding
 * and the gateway reaches the companion over HTTP through a URL var:
 * `COMPANION_URL` for `udsForward`, the backend's `companionUrlBinding` for
 * `leylineNet`. The binding wins when both are present, as `mcpProxy`'s
 * `serviceBinding` wins over its `urlBinding`.
 */

import type { Env } from "../../types.js";
import { addressed } from "../../core-env.js";

/** The env row, and the binding, that names the gateway's connection to the companion. */
export const COMPANION_BINDING = "COMPANION";

/**
 * The path a request through the binding is sent to: the one a declared
 * companion URL ends in (`COMPANION_URL` in wrangler.toml), so the companion
 * sees the same request line on both paths. workerd routes the request by the
 * binding and sends its URL's authority as its `Host`, so the URL names the
 * authority the gateway's host dials the companion at (`addressed`,
 * ADR-0075 §18).
 */
const BINDING_REQUEST_PATH = "/mcp";

/** Sends one request to the companion. */
export type CompanionSend = (init: RequestInit) => Promise<Response>;

/**
 * How to reach the companion from `env`: the `COMPANION` binding when it is a
 * Fetcher, else `url`, the companion URL the calling backend read. Null when
 * neither is configured.
 */
export function companionSender(
  env: Env,
  url: string | undefined,
  fetchImpl: typeof fetch,
): CompanionSend | null {
  const binding = env.COMPANION;
  if (binding && typeof binding.fetch === "function") {
    const at = addressed(env, COMPANION_BINDING, BINDING_REQUEST_PATH);
    return (init) => binding.fetch(new Request(at, init));
  }
  if (url === undefined) return null;
  return (init) => fetchImpl(url, init);
}

/** The error a backend raises when `companionSender` found nothing to send through. */
export function companionUnconfigured(urlBinding: string): string {
  return `neither the ${COMPANION_BINDING} binding nor ${urlBinding} is configured`;
}
