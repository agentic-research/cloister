// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which web pages the gateway serves (ADR-0015 and ADR-0053, amended
// 2026-12-26).
//
// A browser sends what the page it shows asks for, whoever wrote the page, and
// writes whose page that is: `Origin`, on every request but a GET or a HEAD,
// and on one of those when a page of another origin is to read the answer. A
// program that shows no page has none to name. So a request that carries
// `Origin` is a page's, and the operator names the pages the gateway serves, by
// their origins, in ALLOWED_ORIGINS. This file is its one reader
// (`lint:trust-env-locality`).
//
// Two ask it. The MCP edge asks before it reads anything else of a request
// (./mcp.ts), and the lease gate asks while it is off (`gateAndVerify`,
// ./lease-middleware.ts): with no lease to say what a caller may do, whose
// request it is is all there is to go by.

import { boundText, type CoreEnv } from "../core-env.ts";
import { parsedUrl } from "../wire/url.ts";

/** A web page that asked for a request, and that the operator does not name. */
export interface UnnamedPage {
  /** Its origin, as its browser wrote it. */
  readonly origin: string;
  /** The entries of ALLOWED_ORIGINS that are no origin, when it holds any: they name nothing. */
  readonly not_origins?: readonly string[];
}

/** Why an unnamed page's request is refused. */
export const UNNAMED_PAGE = "a web page asked, and ALLOWED_ORIGINS does not name its origin";

/** The page that asked for `request`, or undefined when the operator names it or no page did. */
export function unnamedPage(request: Request, env: CoreEnv): UnnamedPage | undefined {
  const origin = request.headers.get("origin");
  if (origin === null) return undefined;
  const entries = (boundText(env.ALLOWED_ORIGINS) ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 1 && entries[0] === "*") return undefined;
  const read = entries.map((entry) => ({ entry, names: originsOf(entry) }));
  if (read.some(({ names }) => names?.(origin))) return undefined;
  const notOrigins = read.filter(({ names }) => names === undefined).map(({ entry }) => entry);
  return notOrigins.length === 0 ? { origin } : { origin, not_origins: notOrigins };
}

/**
 * Which origins an entry of the setting names: the one it is, or with `*` for
 * its port each port of its scheme and host. Undefined when it is no origin,
 * and `*` anywhere else in it, which a URL parser reads as a character of the
 * host's name, makes it none.
 */
function originsOf(entry: string): ((origin: string) => boolean) | undefined {
  const everyPort = entry.endsWith(":*");
  const named = originUrl(everyPort ? entry.slice(0, -":*".length) : entry);
  if (named === undefined || named.host.includes("*")) return undefined;
  if (!everyPort) return (origin) => origin === entry;
  if (named.port !== "") return undefined;
  return (origin) => {
    const asked = originUrl(origin);
    return asked?.protocol === named.protocol && asked.hostname === named.hostname;
  };
}

/**
 * `text` read as a URL, when it is that URL's origin as a browser writes one:
 * its scheme, its host, and its port where that is not the scheme's own.
 */
function originUrl(text: string): URL | undefined {
  const url = parsedUrl(text);
  return url !== undefined && `${url.protocol}//${url.host}` === text ? url : undefined;
}
