// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's one 405 (ADR-0002, amended 2026-12-25): a path it serves,
// asked by a method it does not serve there, is answered with the methods it
// does (RFC 9110 §15.5.6).
//
// The Router answers with it (src/router.ts), from the routes' claims. So does
// the MCP edge, which takes every method at its path to add the header a
// browser's client reads the answer by (./mcp.ts). It says what the
// declaration says of a path, the same whatever peer, repository or digest the
// path names, so it says nothing of what the gateway holds.

/**
 * The answer, naming the `methods` served at the path. A cache may keep a 405
 * that does not say otherwise (RFC 9110 §15.5.6), and what a path takes
 * changes with the declaration, so it says none may.
 */
export function methodNotAllowed(methods: readonly string[]): Response {
  return new Response("method not allowed", {
    status:  405,
    headers: { "allow": methods.join(", "), "cache-control": "no-store" },
  });
}
