// SPDX-License-Identifier: AGPL-3.0-or-later
//
// accepted-ca-bundles — the newest CA bundle the gateway has accepted from
// each root (ADR-0007, amended 2026-12-23), in TrustStore (ADR-0012). These
// are the authority's bundles, which the lease gate verifies certificates
// with; the actor's own, which `actor-ca-bundle.ts` keeps, are another table.
//
// notme issues a bundle every few minutes, each with a seqno one higher than
// the last, and serves it from an eventually consistent store, so a fetch can
// return an older bundle with no attacker in the way. A verifier takes no
// bundle older than one it has accepted: signet's `CABundleChecker` (signet
// `pkg/revocation/checker.go`), under the pinned root's name, and notme's
// `RevocationAuthority`, under its issuer's, keep the highest seqno they have
// seen. This table keeps the bundle itself, so the gateway reads the newer
// bundle in place of an older one, as a TUF client offered older metadata
// keeps the metadata it trusts, rather than refusing leases until the store
// catches up.

import type { CABundle } from "./ca-bundle-cache.ts";
import type { SqlExecutor } from "./peer-lease-counters.ts";

// STRICT, so the table refuses a seqno that is not an integer.
export const SCHEMA_ACCEPTED_CA_BUNDLES = `
CREATE TABLE IF NOT EXISTS accepted_ca_bundles (
  anchor TEXT    NOT NULL PRIMARY KEY,
  seqno  INTEGER NOT NULL,
  bundle TEXT    NOT NULL
) STRICT;
`;

/**
 * Offer `offered`, a current bundle that verified under the root `anchor`
 * names, and answer with the bundle held for that root afterward. One with a
 * higher seqno than `offered` is kept, and is the answer. Otherwise `offered`
 * is kept, in place of any held, and is the answer: at an equal seqno too.
 * The authority gives each bundle a seqno of its own, so an equal one is the
 * held bundle fetched again, which signet's checker and notme's
 * `RevocationAuthority` both take. It awaits nothing, so a Durable Object
 * that calls it runs no other call between its read and its write.
 */
export function admitAuthorityBundle(sql: SqlExecutor, anchor: string, offered: CABundle): CABundle {
  const held = sql
    .exec("SELECT seqno, bundle FROM accepted_ca_bundles WHERE anchor = ?", anchor)
    .toArray()[0] as { seqno: number; bundle: string } | undefined;
  if (held !== undefined && held.seqno > offered.seqno) return JSON.parse(held.bundle) as CABundle;
  sql.exec(
    "INSERT INTO accepted_ca_bundles (anchor, seqno, bundle) VALUES (?, ?, ?) " +
      "ON CONFLICT (anchor) DO UPDATE SET seqno = excluded.seqno, bundle = excluded.bundle",
    anchor,
    offered.seqno,
    JSON.stringify(offered),
  );
  return offered;
}
