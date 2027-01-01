// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What an upstream is sent, as the test Worker's outbound network says it back
// (`ECHO_HOSTS`, vitest.config.ts).

/** One request an echo host received. */
export interface Echoed {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: string;
}

/**
 * Headers the runtime gives every request that leaves, which no proxy chooses:
 * the host, the body's length, and the two Miniflare writes over whatever the
 * Worker sent. `CF-Worker` is Cloudflare's own in production too, and
 * `Accept-Encoding` is what Miniflare asks an origin for.
 */
const TRANSPORT_HEADERS = new Set(["host", "content-length", "cf-worker", "accept-encoding"]);

/** A request's headers as an upstream sees them: names in lower case, the runtime's own set aside, sorted. */
export function upstreamHeaders(headers: Iterable<[string, string]>): Array<[string, string]> {
  return [...headers]
    .map(([name, value]): [string, string] => [name.toLowerCase(), value])
    .filter(([name]) => !TRANSPORT_HEADERS.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
