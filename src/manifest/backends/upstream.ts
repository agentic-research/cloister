/**
 * How a backend reaches its upstream: by one of the two names its declaration
 * gives, one for each deployment path. `mcpProxy` finds its MCP server here,
 * and the two kinds that reach a tool through a companion find the companion
 * (`companion.ts`).
 *
 * Under workerd the name is a service binding's: the env row the gateway's
 * host binds to its connection to the upstream (ADR-0075 §13), or the
 * `serviceBinding` of an input that runs in no bundle (§17).
 * `cloister cluster generate` writes either into the config the host serves
 * (§14). workerd dials the binding's address itself, so the request is not
 * subject to the Worker's `globalOutbound`. The Worker's own `fetch()` is:
 * config.capnp gives it `internet`, which allows public addresses only, so a
 * loopback URL is refused there (`connect() blocked by restrictPeers()`).
 *
 * Cloudflare has no `external` services, so the name there is a variable's,
 * which holds the upstream's URL.
 */

import type { Env } from "../../types.ts";
import { addressed, bindingEndpoint, bindingText, type BindingName } from "../../core-env.ts";

/** Sends one request to the upstream. */
export type Send = (init: RequestInit) => Promise<Response>;

/**
 * The path a request through a binding is sent to: the one a declared URL
 * ends in, so the upstream sees the same request line on both paths. workerd
 * routes the request by the binding and sends its URL's authority as its
 * `Host`, so the URL names the authority the gateway's host dials the binding
 * at (`addressed`, ADR-0075 §18).
 */
const BINDING_REQUEST_PATH = "/mcp";

/**
 * How to reach an upstream from `env`: the service binding, when `env` binds
 * an endpoint at its name, else the URL its variable holds. The binding wins
 * when both are present. Null when neither is.
 */
export function boundUpstream(
  env: Env,
  serviceBinding: BindingName<"service", "workerd"> | undefined,
  urlBinding: BindingName<"text", "cloudflare">,
  fetchImpl: typeof fetch,
): Send | null {
  const endpoint = bindingEndpoint(env, serviceBinding);
  if (endpoint !== undefined && serviceBinding !== undefined) {
    const at = addressed(env, serviceBinding, BINDING_REQUEST_PATH);
    return (init) => endpoint.fetch(new Request(at, init));
  }
  const url = bindingText(env, urlBinding);
  return url === undefined ? null : (init) => fetchImpl(url, init);
}

/**
 * What a declaration that names these lacks when `boundUpstream` finds
 * nothing. It gives the names, so an operator can tell which was not wired.
 */
export function unboundUpstream(
  serviceBinding: BindingName<"service", "workerd"> | undefined,
  urlBinding: BindingName<"text", "cloudflare">,
): string {
  const service = serviceBinding === undefined || serviceBinding === "" ? undefined : `service binding "${serviceBinding}"`;
  const variable = `URL var "${urlBinding}"`;
  if (service === undefined) return `no ${variable} configured`;
  return urlBinding === "" ? `no ${service} configured` : `neither ${service} nor ${variable} configured`;
}
