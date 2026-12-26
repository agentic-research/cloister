// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An `httpProxy` route: a path of the gateway's that another server answers,
// at a URL an operator sets.
//
// The request goes to that server alone (ADR-0002, amended 2026-12-25). The
// URL it is made at is the operator's with the client's path and query
// beneath it, written by the function that writes every URL the vault's
// proxy asks (`upstreamUrl`), so a client chooses neither the server nor a
// path above the one the operator's URL names.

import { upstreamUrl } from "../../vault/src/inject.ts";
import { bindingText, type BindingName, type HttpEndpoint } from "../core-env.ts";
import { beneath, pathBeneath, type PathClaim } from "../manifest/route-claims.ts";
import { parsedUrl } from "../wire/url.ts";
import { logEvent } from "../obs/log.ts";
import { claimMatcher, type EdgeRoute } from "../router.ts";
import type { Env } from "../types.ts";
import { notFound } from "./not-found.ts";
import { relayed } from "./relay.ts";

/** The Worker's own way out, which an upstream named by a URL is reached by. */
const OUTBOUND: HttpEndpoint = { fetch: (request) => fetch(request) };

export class HttpProxyRoute implements EdgeRoute {
  private readonly urlBinding:  BindingName<"text", "cloudflare">;
  private readonly stripPrefix: string;
  /** The path and every path beneath it, segment by segment. */
  readonly claims: readonly PathClaim[];
  readonly match:  (request: Request) => boolean;

  constructor(
    path:        string,
    urlBinding:  BindingName<"text", "cloudflare">,
    stripPrefix: string,
  ) {
    this.urlBinding  = urlBinding;
    this.stripPrefix = stripPrefix;
    this.claims      = beneath(path);
    this.match       = claimMatcher(this.claims);
  }

  async handle(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = pathBeneath(url.pathname, this.stripPrefix);
    if (path === undefined) return notFound();

    const text = bindingText(env, this.urlBinding);
    const upstream = text === undefined ? undefined : upstreamAt(text);
    if (upstream === undefined) {
      logEvent("error", {
        target: "http_proxy",
        op: "read_upstream",
        outcome: "misconfigured",
        binding: this.urlBinding,
        reason: text === undefined
          ? "the binding holds no text"
          : "its text is not an http or https URL with no username, password, query or fragment",
      });
      return new Response(`manifest: ${this.urlBinding} not configured`, { status: 503 });
    }
    return relayed(this.urlBinding, OUTBOUND, upstreamUrl(upstream, path, url.search), request);
  }
}

/**
 * The upstream `text` names, as a URL parser writes it, or undefined when it
 * names none a request's path and query can go beneath: an http or https URL
 * with no username or password, no query and no fragment.
 */
function upstreamAt(text: string): string | undefined {
  const url = parsedUrl(text);
  if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
  return url.href === `${url.origin}${url.pathname}` ? url.href : undefined;
}
