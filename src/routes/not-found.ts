// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's one 404, which says nothing of why (ADR-0002, amended
// 2026-12-25 and 2026-12-26; threat model §9.2, §13.7.1).
//
// interlace-spec 0.1.0 §5.3 writes it for a disclosure that is refused, or
// whose peer has no row, so that no answer says which. A request the gateway
// has nothing for gets it too: one for a host that is none of the gateway's
// names (./gateway-names.ts), one for a path no route takes (src/router.ts),
// and one for a tenant whose binding is not wired (./tenant-dispatch.ts). A
// tenant that is a gateway runs this code too, so a disclosure it refuses
// reads as one asked where no tenant is.
//
// A path some route takes by another method is answered 405, which names it
// (./method-not-allowed.ts). A route that has more to say of what it does not
// hold says it in its own 404: the registry's is the OCI distribution API's
// error body.

/** The content interlace-spec 0.1.0 §5.3 writes: 256 ASCII zeros. */
const CONTENT = "0".repeat(256);

/** The answer, the same whatever the reason, and not one a cache may keep. */
export function notFound(): Response {
  return new Response(CONTENT, {
    status:  404,
    headers: {
      "content-type":   "application/octet-stream",
      "content-length": String(CONTENT.length),
      "cache-control":  "no-store",
    },
  });
}
