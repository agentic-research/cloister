// SPDX-License-Identifier: AGPL-3.0-or-later
//
// registry_blob_membership — per-repo membership index for the OCI
// registry pull surface. Maps `(repo, digest, kind)` -> exists, gating
// cross-tenant blob/manifest reads against the cluster-singleton
// BlobStore.
//
// Per ADR-0029 (cloister-7c0a0b, surfaced by cloister-667ea6
// adversarial review): BlobStore is deliberately a cluster singleton
// (load-bearing for ADR-0003's content-addressed monoid axiom), so
// the cross-tenant boundary lives ORTHOGONAL to storage — a membership
// index the OCI pull surface consults before serving bytes.
//
// Why TrustStore (not BlobStore, not a new DO):
//   - BlobStore is the immutable content-addressed monoid (ADR-0003).
//     A per-repo table there would muddy the algebra and contradict
//     the singleton design.
//   - TrustStore is the hypervisor-tier singleton already, with the
//     same SQL+blockConcurrencyWhile semantics; registry_tags lives
//     there for these reasons. This is a sibling table.
//   - A separate RegistryIndex DO would add config surface for no
//     gain at the size we ship today.
//
// Schema (repo, digest, kind) PK prevents duplicates; an UPSERT
// on-conflict writes the other columns again so re-pushes stay
// current. The digest column holds bare hex (caller strips the
// "sha256:" prefix to match BlobStore's internal addressing).
// media_type holds what a manifest was pushed as, which its bytes
// need not say (ADR-0029, amended 2026-12-24).
//
// Mirrors src/storage/registry-tags.ts: pure-function helpers over
// an injected SQL executor; DO surface in src/trust-store.ts.

/** SQL DDL for the table. Included in TrustStore's schema migration. */
export const SCHEMA_REGISTRY_BLOB_MEMBERSHIP = `
CREATE TABLE IF NOT EXISTS registry_blob_membership (
  repo        TEXT NOT NULL,
  digest      TEXT NOT NULL,
  kind        TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  recorded_by TEXT,
  media_type  TEXT,
  PRIMARY KEY (repo, digest, kind)
);
CREATE INDEX IF NOT EXISTS idx_membership_digest
  ON registry_blob_membership(digest);
`;

/** What a repository holds a content as: a blob, or a manifest of the media type it was pushed as. */
export type HeldAs =
  | { readonly kind: "blob" }
  | { readonly kind: "manifest"; readonly mediaType: string };

/** Two membership kinds, matching the two OCI GET shapes. */
export type MembershipKind = HeldAs["kind"];

/** What a repository records of a content it holds. */
export interface Membership {
  /**
   * What a manifest was pushed as. Null on a blob, which has no type of
   * its own, and on a manifest recorded before the table had the column.
   */
  readonly mediaType: string | null;
}

/**
 * SQL executor shape — matches workerd's `SqlStorage` API. Same shape
 * as src/storage/registry-tags.ts's SqlExecutor.
 */
export interface SqlExecutor {
  exec(query: string, ...bindings: unknown[]): {
    toArray(): Record<string, unknown>[];
  };
}

/**
 * UPSERT a membership row. Idempotent on (repo, digest, kind); a
 * re-push writes the other columns again in place. `digest` MUST
 * be the bare hex (no "sha256:" prefix). `peerFp` is the verified
 * Interlace lease subject when available, null otherwise (dev mode
 * or pre-lease-wiring callers).
 */
export function recordMembership(
  sql:     SqlExecutor,
  repo:    string,
  digest:  string,
  held:    HeldAs,
  nowMs:   number,
  peerFp?: string | null,
): void {
  sql.exec(
    `INSERT INTO registry_blob_membership (repo, digest, kind, recorded_at, recorded_by, media_type)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo, digest, kind) DO UPDATE SET
       recorded_at = excluded.recorded_at,
       recorded_by = excluded.recorded_by,
       media_type  = excluded.media_type`,
    repo, digest, held.kind, nowMs, peerFp ?? null, held.kind === "manifest" ? held.mediaType : null,
  );
}

/**
 * Membership probe: what `repo` records of `digest` (under `kind`), or null
 * when it has no access to it.
 *
 * The OCI pull surface calls this BEFORE BlobStore.get/size — a null
 * return means the route MUST return constant-shape 404 (matching the
 * §9.4 "exists but not yours" precedent from threat-model.md / ADR-0024).
 * The response is indistinguishable from "digest doesn't exist anywhere"
 * — that's the point. An attacker probing cross-repo namespace cannot
 * differentiate "blob exists in some other tenant" from "blob doesn't
 * exist" on a 404.
 */
export function getMembership(
  sql:    SqlExecutor,
  repo:   string,
  digest: string,
  kind:   MembershipKind,
): Membership | null {
  const rows = sql.exec(
    `SELECT media_type FROM registry_blob_membership
     WHERE repo = ? AND digest = ? AND kind = ? LIMIT 1`,
    repo, digest, kind,
  ).toArray() as { media_type: string | null }[];
  return rows.length === 0 ? null : { mediaType: rows[0].media_type };
}

/** A content a manifest names, and what its repository may hold it as: where there are two, either will do. */
export interface NamedContent {
  readonly digest: string;
  readonly kinds:  readonly MembershipKind[];
}

/**
 * Those of `named` that `repo` holds as none of their kinds, in the order
 * given: what a manifest pushed to `repo` may not name yet. Each is asked as
 * a pull asks it (`getMembership`), so a manifest the registry takes is one
 * whose contents its repository's pulls are given.
 */
export function listNotHeld(sql: SqlExecutor, repo: string, named: readonly NamedContent[]): NamedContent[] {
  return named.filter(({ digest, kinds }) => kinds.every((kind) => getMembership(sql, repo, digest, kind) === null));
}

/**
 * List repos with membership of a digest. Diagnostic helper — NOT used
 * on the pull path. Useful for GC reachability scans (a digest with
 * zero memberships is a sweep candidate) and operator forensics.
 */
export function listReposWithMembership(
  sql:    SqlExecutor,
  digest: string,
): string[] {
  const rows = sql.exec(
    `SELECT DISTINCT repo FROM registry_blob_membership
     WHERE digest = ? ORDER BY repo`,
    digest,
  ).toArray() as { repo: string }[];
  return rows.map((r) => r.repo);
}
