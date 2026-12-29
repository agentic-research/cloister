// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Bead canonical-bytes encoder — `bead/v1` digest shape per ADR-0003 +
// ADR-0012's content-addressed handoff requirement.
//
// A bead's `content_hash` is the SHA-256 of these bytes, as the blob store
// names what it is given. `bead_create` puts them there once, and the bead's
// row and its `peer_attestations` row each name them by that digest. A reader
// of either row can write them anew from the bead as it was created, and
// compare. The canonicalization MUST be:
//
//   1. **Byte-stable** — same struct → same bytes, on every host, every
//      version. No floating-point drift, no key-ordering ambiguity, no
//      timezone games. Reuses `canonical()` from canonical.ts which sorts
//      object keys + encodes UTF-8 + uses JSON-without-whitespace.
//
//   2. **Versioned** — the `v: 1` preamble pins this shape. Future schema
//      changes (e.g. a new field on Bead) MUST increment the version,
//      because adding a field to v1 silently changes every bead's
//      canonical bytes and would invalidate every prior content_hash.
//
//   3. **Strict** — every field is explicitly listed; we don't `JSON.parse`
//      the Bead and serialize whatever's there. Optional fields
//      (`created_by`, `notes`) normalize `undefined` → `null` so the
//      shape stays uniform across beads with and without the field set.
//
//   4. **Includes `updated_at`** — the digest commits to the bead's STATE
//      at write time, not just its identity. ADR-0012 wants the
//      attestation to bind the witnessed state, so a re-write produces a
//      new digest and a new attestation. (Same bead id, different content,
//      different rows.)
//
// Labels are sorted lexicographically before encoding because they're
// semantically a set — order of insertion shouldn't change the digest.

import type { Bead } from "../types.ts";
import { canonical } from "./canonical.ts";

/** Canonical-bytes encoding tag for the bead/v1 shape. */
export const BEAD_CANONICAL_VERSION = 1;

/**
 * Canonical bytes for a Bead struct. See file header for the invariants
 * this encoding maintains. Throws if any required field is missing or
 * non-canonicalizable (matches `canonical()`'s contract).
 */
export function beadCanonicalBytesV1(bead: Bead): Uint8Array {
  const body = {
    v:           BEAD_CANONICAL_VERSION,
    type:        "bead",
    id:          bead.id,
    title:       bead.title,
    description: bead.description,
    state:       bead.state,
    priority:    bead.priority,
    labels:      [...bead.labels].sort(),
    created_at:  bead.created_at,
    updated_at:  bead.updated_at,
    created_by:  bead.created_by ?? null,
    repo:        bead.repo,
    notes:       bead.notes ?? null,
  };
  return canonical(body);
}
