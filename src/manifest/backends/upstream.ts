/**
 * How a backend reaches its upstream: by one of the two names its declaration
 * gives, one for each deployment path. `mcpProxy` finds its MCP server here,
 * and the two kinds that reach a tool through a companion find the companion
 * (`companion.ts`). An `mcpProxy` backend may name a vault service instead,
 * which makes its requests (`vaulted-upstream.ts`, ADR-0092), so what the proxy
 * asks of either way is stated here too (`UpstreamWay`).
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
import { upstreamOrigins, type OriginSet } from "../../wire/origin.ts";
import type { BoundForwardBackend } from "../types.ts";

/**
 * Who a request to an MCP server is made for, and counts for where the vault
 * makes it (ADR-0092 §4): the peer whose own request causes it, or the backend,
 * where it asks for the listing that every client shares.
 */
export type MadeFor = { readonly peerFp: string } | "backend";

/** An `mcpProxy` backend's upstream, as one request's environment gives it. */
export interface Upstream {
  /** Send one request, and get its answer, or a throw that says why none came. */
  fetch: (init: RequestInit, madeFor: MadeFor) => Promise<Response>;
}

/** The way an `mcpProxy` backend's declaration gives to its upstream. */
export interface UpstreamWay {
  /** The upstream, or null when `env` does not bind what the way goes through. */
  upstream: (env: Env) => Upstream | null;
  /** What `env` lacks when there is none, by the names the declaration gives. */
  readonly missing: string;
  /** What names the upstream in a record: the declaration's names, and never an address a binding holds. */
  readonly named: Readonly<Record<string, string>>;
  /** The origins of what the upstream answers (`upstreamOrigins`), or none when there is no upstream to ask. */
  origins: (env: Env) => OriginSet;
}

/**
 * The way by the two names `spec` gives (`boundUpstream`). A request goes the
 * same way whoever it is made for.
 */
export function boundWay(spec: BoundForwardBackend, fetchImpl: typeof fetch): UpstreamWay {
  return {
    upstream(env: Env): Upstream | null {
      const send = boundUpstream(env, spec.serviceBinding, spec.urlBinding, fetchImpl);
      return send === null ? null : { fetch: send };
    },
    missing: unboundUpstream(spec.serviceBinding, spec.urlBinding),
    named:   { serviceBinding: spec.serviceBinding, urlBinding: spec.urlBinding },
    // The service binding is given as the BINDING, not as the URL the request is
    // addressed to. That URL's authority is where the gateway's host dials the
    // binding in one placement (ADR-0075 §18), and `localhost` in another, so it
    // says where this placement reached the peer, not what the peer is; the
    // binding is the name the declaration gives the peer in every placement.
    origins(env: Env): OriginSet {
      if (bindingEndpoint(env, spec.serviceBinding)) return upstreamOrigins(`cloister:service-binding/${spec.serviceBinding}`);
      const url = bindingText(env, spec.urlBinding);
      return url === undefined ? [] : upstreamOrigins(url);
    },
  };
}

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
  serviceBinding: BindingName<"service", "workerd">,
  urlBinding: BindingName<"text", "cloudflare">,
  fetchImpl: typeof fetch,
): Send | null {
  const endpoint = bindingEndpoint(env, serviceBinding);
  if (endpoint !== undefined) {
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
  serviceBinding: BindingName<"service", "workerd">,
  urlBinding: BindingName<"text", "cloudflare">,
): string {
  const variable = `URL var "${urlBinding}"`;
  if (serviceBinding === "") return `no ${variable} configured`;
  const service = `service binding "${serviceBinding}"`;
  return urlBinding === "" ? `no ${service} configured` : `neither ${service} nor ${variable} configured`;
}
