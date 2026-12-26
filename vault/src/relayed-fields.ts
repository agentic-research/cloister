// SPDX-License-Identifier: AGPL-3.0-or-later
//
// vault/src/relayed-fields.ts — which header fields of a message a relay hands
// on (RFC 9110 §7.6.1; ADR-0040 and ADR-0002, amended 2026-12-26).
//
// A relay stands between two connections, and some of a message's fields say
// something of one of them alone: how its content is framed there, how long the
// connection is kept, what its two ends may change it to. Said of the next
// connection it is false, and the server or client there refuses it or acts on
// it. So a relay hands on every other field, and says of its own connections
// what is so.
//
// Every relay reads a message's fields by this rule, either way: the vault
// (`forwardedHeaders` and `returnedResponse`, ./inject.ts), the gateway's own
// relays (src/routes/relay.ts) and the harness shim (src/harness-shim/index.ts).
// It is written here since vault/src imports nothing from src/ (../NOTICE says
// why), and src/ may import it.

/** The fields that are one connection's in any message, by lowercase name. */
const ONE_CONNECTIONS: ReadonlySet<string> = new Set([
  // `Connection` itself, and the fields known to belong with it (§7.6.1).
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "transfer-encoding",
  "upgrade",
  // The names of the fields that follow a message's content (§6.6.2), which no
  // relay here hands on.
  "trailer",
  // A client that waits to be told to send its content (§10.1.1). The server
  // it asked tells it so, and the relay sends the content with the request.
  "expect",
  // A proxy's challenge, and the credentials for it (§11.7).
  "proxy-authenticate",
  "proxy-authorization",
]);

/**
 * The names, in lowercase, of the fields of `fields`, a message's header
 * section, that a relay leaves behind: the ones that belong to the connection
 * the message came on, which are those above and each one the message's own
 * `Connection` names. A name the message has no field of is not among them.
 */
export function connectionFields(fields: Iterable<readonly [string, string]>): Set<string> {
  const lines = Array.from(fields, ([name, value]): [string, string] => [name.toLowerCase(), value]);
  const named = new Set(
    lines
      .filter(([name]) => name === "connection")
      .flatMap(([, value]) => value.split(","))
      .map((option) => option.trim().toLowerCase()),
  );
  return new Set(lines.map(([name]) => name).filter((name) => ONE_CONNECTIONS.has(name) || named.has(name)));
}

/**
 * The fields of `fields`, a message's header section, that a relay hands on:
 * each line in its order, by its lowercase name, less the ones it leaves
 * behind (`connectionFields`).
 */
export function relayedFields(fields: Iterable<readonly [string, string]>): Array<[string, string]> {
  const lines = Array.from(fields, ([name, value]): [string, string] => [name.toLowerCase(), value]);
  const left = connectionFields(lines);
  return lines.filter(([name]) => !left.has(name));
}
