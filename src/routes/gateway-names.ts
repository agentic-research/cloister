// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The names a gateway answers to (ADR-0002, amended 2026-12-26 and 2027-01-01;
// threat model §6.7).
//
// A request says which host it is for. Whoever holds a name chooses what it
// resolves to, so a request that reached the gateway under a name does not say
// that the gateway goes by it. The ones who name a gateway are its placement
// and its operator, each in a setting, and this file is the one reader of both
// (`lint:trust-env-locality`). A host the declaration names is a tenant's.
//
// The Router asks here before it looks for a route (src/router.ts), so none of
// the gateway's routes answers for another host, and the pages the gateway
// publishes of itself, which name the host they were asked by, name one of its
// own.

import { boundText } from "../core-env.ts";
import { hostProblem } from "../manifest/route-claims.ts";
import type { Env } from "../types.ts";
import { parsedUrl } from "../wire/url.ts";

/** What a URL parser reads as the end of a host or as what stands before one, or leaves out of one. */
const MORE_THAN_A_HOST = /[/\\?#@\t]/;

/**
 * The host `request` is for, as a URL parser writes it, or undefined when it
 * names none: its URL cannot be read, or its `Host` says more than a host and a
 * port (RFC 9110 §7.2).
 *
 * workerd writes a request's URL from that field's text, the text of both when
 * there are two, and reads none of it. So a path, a query or a user in the field
 * would be read as the URL's.
 */
export function requestedHost(request: Request): string | undefined {
  if (MORE_THAN_A_HOST.test(request.headers.get("host") ?? "")) return undefined;
  return parsedUrl(request.url)?.hostname;
}

/** What a request says it is for, when that is none of the gateway's names. */
export interface UnnamedHost {
  /** The host, as ALLOWED_HOSTS would name it, or null when the request names none. */
  readonly host: string | null;
  /** The entries of the settings that are no host, when they hold any: they name nothing. */
  readonly not_hosts?: readonly string[];
}

/**
 * What a request for `host` says it is for when that is none of the gateway's
 * names, or undefined when it is one. `host` is the one the request is for
 * (`requestedHost`), or undefined when it names none.
 *
 * An address and `localhost` are every gateway's: neither is anyone's to point
 * somewhere. The rest are CLOISTER_NAMES, the name the gateway's host has on
 * its placement's network, and ALLOWED_HOSTS, the operator's. An entry of
 * either is one host, by the rule a tenant row's is held to (`hostProblem`).
 */
export function unnamedHost(host: string | undefined, env: Env): UnnamedHost | undefined {
  if (host === undefined) return { host: null };
  if (isAddress(host) || host === "localhost") return undefined;
  const allowed = entriesOf(env.ALLOWED_HOSTS);
  if (allowed.length === 1 && allowed[0] === "*") return undefined;
  const entries = [...entriesOf(env.CLOISTER_NAMES), ...allowed];
  const notHosts = entries.filter((entry) => hostProblem(entry) !== undefined);
  if (entries.includes(host) && !notHosts.includes(host)) return undefined;
  return notHosts.length === 0 ? { host } : { host, not_hosts: notHosts };
}

/**
 * The origin the gateway names itself by in what it answers `request` with, as
 * the pages it publishes of itself do: the one it was asked by, whose host the
 * Router has held to the gateway's names.
 */
export function ownOrigin(request: Request): string {
  return new URL(request.url).origin;
}

/**
 * Whether `host`, as a URL parser writes it, is an address. IPv6 is written in
 * brackets, which no name holds, and IPv4 as four numbers: the parser reads a
 * host that ends in a number as an address, or refuses it.
 */
function isAddress(host: string): boolean {
  return host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host);
}

/** The entries of a setting, comma-separated. An unset one has none. */
function entriesOf(setting: string | null | undefined): string[] {
  return (boundText(setting) ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}
