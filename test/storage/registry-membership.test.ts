/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Unit tests for the registry_blob_membership storage helpers
// (cloister-7c0a0b, ADR-0029). Borrows a BEAD_STORE DO's real
// SqlStorage as the substrate so we exercise actual workerd SQL
// semantics (PRIMARY KEY, ON CONFLICT, ORDER BY, etc.) — mirrors
// the pattern in test/storage/workerd.test.ts.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  SCHEMA_REGISTRY_BLOB_MEMBERSHIP,
  getMembership,
  listNotHeld,
  recordMembership,
  listReposWithMembership,
  type MembershipKind,
  type SqlExecutor,
} from "../../src/storage/registry-membership.ts";

let counter = 0;
function freshStub() {
  const id = env.BEAD_STORE.idFromName(`membership-test-${counter++}-${Math.random()}`);
  return env.BEAD_STORE.get(id);
}

/**
 * Adapt workerd's `SqlStorage` to our pure-function helper's `SqlExecutor`
 * shape. The helper module is workerd-agnostic; the test gives it the real
 * thing via this thin adapter.
 */
function adapt(sql: SqlStorage): SqlExecutor {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const cursor = sql.exec(query, ...(bindings as SqlStorageValue[]));
      return { toArray: () => cursor.toArray() as Record<string, unknown>[] };
    },
  };
}

async function withFreshSubstrate<T>(
  fn: (sqlExec: SqlExecutor) => T,
): Promise<T> {
  const stub = freshStub();
  return await runInDurableObject(stub, async (_inst, state) => {
    // Run the schema migration first — the helper assumes the table exists.
    for (const stmt of SCHEMA_REGISTRY_BLOB_MEMBERSHIP.split(";")) {
      const trimmed = stmt.trim();
      if (trimmed) state.storage.sql.exec(trimmed);
    }
    return fn(adapt(state.storage.sql));
  });
}

describe("registry-membership helpers", () => {
  const DIGEST = "bfc7feb1382c50dfc6e389aa9b4c6608ca9a18d004b84b6959c624450da52f6a";
  const REPO_A = "tenant-a/cache";
  const REPO_B = "tenant-b/cache";
  const NOW    = 1_748_345_600_000;
  const BLOB   = { kind: "blob" } as const;
  const IMAGE  = { kind: "manifest", mediaType: "application/vnd.oci.image.manifest.v1+json" } as const;
  const INDEX  = { kind: "manifest", mediaType: "application/vnd.oci.image.index.v1+json" } as const;

  it("recordMembership + getMembership round-trip (same repo, same digest, same kind)", async () => {
    await withFreshSubstrate((sql) => {
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW);
      expect(getMembership(sql, REPO_A, DIGEST, "blob")).toEqual({ mediaType: null });
    });
  });

  it("getMembership returns null when no row has been recorded (the fresh-substrate case)", async () => {
    await withFreshSubstrate((sql) => {
      expect(getMembership(sql, REPO_A, DIGEST, "blob")).toBeNull();
    });
  });

  it("CROSS-TENANT GUARANTEE: recording under REPO_A does NOT grant REPO_B membership", async () => {
    // This is the core ADR-0029 invariant. If this test ever passes by
    // accident (membership leaks across repos), the constant-shape 404
    // story is broken and the build-cache/v1 substrate isn't
    // multi-tenant-safe.
    await withFreshSubstrate((sql) => {
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW);
      expect(getMembership(sql, REPO_A, DIGEST, "blob")).toEqual({ mediaType: null });
      expect(getMembership(sql, REPO_B, DIGEST, "blob")).toBeNull();
    });
  });

  it("blob and manifest kinds are independent — recording one does NOT grant the other", async () => {
    await withFreshSubstrate((sql) => {
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW);
      expect(getMembership(sql, REPO_A, DIGEST, "blob")).toEqual({ mediaType: null });
      expect(getMembership(sql, REPO_A, DIGEST, "manifest")).toBeNull();
    });
  });

  it("recordMembership is idempotent on (repo, digest, kind) — no duplicate-row error", async () => {
    await withFreshSubstrate((sql) => {
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW);
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW + 1000);
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW + 2000);
      // Membership still holds, no exception.
      expect(getMembership(sql, REPO_A, DIGEST, "blob")).toEqual({ mediaType: null });
    });
  });

  it("listNotHeld is the contents a repository holds as none of their kinds, as they are given and in that order", async () => {
    const [D, B, C, A] = ["d", "b", "c", "a"].map((digit) => digit.repeat(64)) as [string, string, string, string];
    const as = (kinds: readonly MembershipKind[], ...digests: string[]) => digests.map((digest) => ({ digest, kinds }));
    await withFreshSubstrate((sql) => {
      recordMembership(sql, REPO_A, B, BLOB, NOW);
      recordMembership(sql, REPO_A, C, IMAGE, NOW);
      recordMembership(sql, REPO_B, D, BLOB, NOW);
      expect(listNotHeld(sql, REPO_A, as(["blob"], D, B, C, A))).toEqual(as(["blob"], D, C, A));
      expect(listNotHeld(sql, REPO_A, as(["manifest"], D, B, C, A))).toEqual(as(["manifest"], D, B, A));
      for (const either of [["blob", "manifest"], ["manifest", "blob"]] as const) {
        expect(listNotHeld(sql, REPO_A, as(either, D, B, C, A))).toEqual(as(either, D, A));
      }
      expect(listNotHeld(sql, REPO_B, as(["blob"], D, B, C, A))).toEqual(as(["blob"], B, C, A));
      expect(listNotHeld(sql, REPO_A, [...as(["blob"], B), ...as(["manifest"], C)])).toEqual([]);
      expect(listNotHeld(sql, REPO_A, [])).toEqual([]);
    });
  });

  it("a manifest's row holds what it was pushed as: each repository's its own, and a re-push's the last", async () => {
    await withFreshSubstrate((sql) => {
      recordMembership(sql, REPO_A, DIGEST, INDEX, NOW);
      recordMembership(sql, REPO_B, DIGEST, IMAGE, NOW);
      expect(getMembership(sql, REPO_A, DIGEST, "manifest")).toEqual({ mediaType: INDEX.mediaType });
      expect(getMembership(sql, REPO_B, DIGEST, "manifest")).toEqual({ mediaType: IMAGE.mediaType });
      // The blob of those bytes is held apart, and has no type of its own.
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW);
      expect(getMembership(sql, REPO_A, DIGEST, "blob")).toEqual({ mediaType: null });

      recordMembership(sql, REPO_A, DIGEST, IMAGE, NOW + 1000);
      expect(getMembership(sql, REPO_A, DIGEST, "manifest")).toEqual({ mediaType: IMAGE.mediaType });
    });
  });

  it("recordMembership UPSERT refreshes recorded_at + recorded_by", async () => {
    await withFreshSubstrate((sql) => {
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW, "peerfp1");
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW + 5000, "peerfp2");
      // Verify the latest values stuck by reading directly.
      const rows = sql.exec(
        "SELECT recorded_at, recorded_by FROM registry_blob_membership WHERE repo = ? AND digest = ? AND kind = ?",
        REPO_A, DIGEST, "blob",
      ).toArray() as { recorded_at: number; recorded_by: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0].recorded_at).toBe(NOW + 5000);
      expect(rows[0].recorded_by).toBe("peerfp2");
    });
  });

  it("recordMembership without peerFp stores NULL (dev mode / pre-lease-wiring)", async () => {
    await withFreshSubstrate((sql) => {
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW);
      const rows = sql.exec(
        "SELECT recorded_by FROM registry_blob_membership WHERE repo = ? AND digest = ?",
        REPO_A, DIGEST,
      ).toArray() as { recorded_by: string | null }[];
      expect(rows[0].recorded_by).toBeNull();
    });
  });

  it("listReposWithMembership returns repos sorted lexicographically", async () => {
    await withFreshSubstrate((sql) => {
      recordMembership(sql, "zebra/cache", DIGEST, BLOB, NOW);
      recordMembership(sql, "alpha/cache", DIGEST, BLOB, NOW);
      recordMembership(sql, "mango/cache", DIGEST, BLOB, NOW);
      expect(listReposWithMembership(sql, DIGEST))
        .toEqual(["alpha/cache", "mango/cache", "zebra/cache"]);
    });
  });

  it("listReposWithMembership does not double-count when the same repo holds blob + manifest kinds", async () => {
    await withFreshSubstrate((sql) => {
      recordMembership(sql, REPO_A, DIGEST, BLOB, NOW);
      recordMembership(sql, REPO_A, DIGEST, IMAGE, NOW);
      expect(listReposWithMembership(sql, DIGEST)).toEqual([REPO_A]);
    });
  });

  it("listReposWithMembership returns empty when nobody has membership", async () => {
    await withFreshSubstrate((sql) => {
      expect(listReposWithMembership(sql, DIGEST)).toEqual([]);
    });
  });
});
