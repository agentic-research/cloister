/**
 * BeadStore — Durable Object with native SQLite.
 *
 * One instance per repo, keyed by stable DO name (hash of repo path).
 * Schema matches rosary's bead model so cross-tool reads are trivial.
 *
 * Local dev:  `wrangler dev` runs workerd on-disk SQLite.
 * Prod:        Cloudflare Durable Objects built-in SQLite.
 */

import { DurableObject } from "cloudflare:workers";

import type { Bead, BeadState, BeadPriority, Env, JsonRpcRequest, JsonRpcResponse } from "./types.ts";
import { okResponse, errResponse } from "./types.ts";
import type { Digest } from "./storage/types.ts";
import { hexEncode } from "./wire/hex.ts";

// ── TEST-ONLY — DO NOT USE IN PRODUCTION ─────────────────────────────────
//
// Fault-injection seam for the cross-DO recovery test
// (`test/security/cross-do-recovery.test.ts`, cloister-3dd355). Mirrors
// the seam in `src/trust-store.ts` (cloister-fff647) for the middle hop
// of the BlobStore → BeadStore → TrustStore pipeline. Same shape, same
// safety argument:
//
//   - `globalThis.__cloisterTestFaults` is `undefined` at runtime in a
//     deployed worker. The Map.get below short-circuits to `undefined`
//     and the production path proceeds unchanged.
//   - The seam is reachable ONLY when a test explicitly installs the
//     map + the fault key. Tests install + remove the fault in
//     `beforeEach`/`afterEach` so cross-test bleed is impossible.
//   - A `globalThis` Map check is unambiguously test-only (production
//     code never reads from it).
//
// We trip the fault inside `writeBead()` only — the cross-DO recovery
// audit (§13.4) is concerned with `bead_create` as the entry point to
// the multi-hop pipeline, whose step 2 is that write. The JSON-RPC
// methods (`bead_create` called with no lease, `update`, `close`,
// `comment`) are intra-DO single-SQL-statement writes per §13.4 and
// don't participate in the cross-DO retry contract; no seam needed.
//
// Reviewers: if you see code reading from `__cloisterTestFaults`
// anywhere outside this seam-check site, that is a bug.
type FaultKey = "applyAttestation" | "blobStorePut" | "beadStoreWrite";
type FaultInjectionMap = Map<FaultKey, { failOnce: boolean }>;
function checkAndConsumeFault(key: FaultKey): boolean {
  const faults = (globalThis as { __cloisterTestFaults?: FaultInjectionMap })
    .__cloisterTestFaults;
  if (faults === undefined) return false;
  const entry = faults.get(key);
  if (entry === undefined) return false;
  if (entry.failOnce) {
    faults.delete(key);
    return true;
  }
  return false;
}

// BeadStore is BUNDLE-LAYER per ADR-0011's three-criterion test (per-repo,
// idFromName(repo) — many instances per cluster, not singleton). It holds
// only work-item state — beads + comments. Trust state (peer_attestations,
// peer_lease_counters, future vault) lives in `TrustStore` (hypervisor-
// layer, singleton per cluster) at `src/trust-store.ts`. The 2026-05-09
// adversarial review identified that putting trust state here violated the
// boundary criteria; the fix moved peer_lease_counters out and reserved
// the same DO class (TrustStore) for future peer_attestations + vault.
//
// ── `content_hash` column (cloister-492c08, wrangler v5) ─────────────────
//
// Per ADR-0012's content-addressed handoff: when a bead is created via the
// production orchestrator, the canonical bytes are written to BlobStore
// FIRST (idempotent CAS), then the resulting digest is stored on the bead
// row. The disclosure endpoint + future readers can use the digest to
// retrieve the canonical bytes the attestation chain references.
//
// Backfill: existing rows (created before the orchestrator landed) have
// `content_hash = NULL`. That's the legacy state — disclosure / verification
// flag them as "predates the attestation regime". The orchestrator is the
// only writer of a digest, through `writeBead`, which writes the bead it
// hashed whole (ADR-0003, amended 2026-12-22). The JSON-RPC `bead_create`,
// which a call reaches only when the lease gate is off, takes neither an id
// nor a digest from its caller, and leaves the column unset.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS beads (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL DEFAULT 'open',
  priority    INTEGER NOT NULL DEFAULT 0,
  labels      TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  created_by  TEXT,
  repo        TEXT NOT NULL DEFAULT '',
  notes       TEXT,
  content_hash TEXT
);

CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bead_id    TEXT NOT NULL REFERENCES beads(id),
  body       TEXT NOT NULL,
  author     TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

/**
 * Idempotent column-add for `content_hash`. Existing `beads` tables that
 * predate cloister-492c08 won't get the column from `CREATE TABLE IF NOT
 * EXISTS` (the table already exists). This statement adds the column when
 * missing; on already-migrated DOs it's a no-op (SQLite-specific:
 * `ADD COLUMN IF NOT EXISTS` isn't standard, so we use a defensive PRAGMA
 * check via the catch). For new DOs the CREATE TABLE above already
 * includes the column so this is a redundant no-op.
 *
 * Why two-statement schema init: workerd's DO SQLite has no top-level
 * migration runner (we don't get the wrangler `[[migrations]]` block run
 * automatically — that's only for `new_sqlite_classes`). So we issue the
 * ALTER inside the DO constructor and swallow "duplicate column" errors.
 */
const ADD_CONTENT_HASH = `ALTER TABLE beads ADD COLUMN content_hash TEXT`;

/** What `BeadStore.writeBead` did: the row is written, or why it is not. */
export type WriteBeadResult = { ok: true } | { ok: false; message: string };

/**
 * A repository's BeadStore, reached by the name every caller uses, the
 * repository, and typed by this class, so its methods are the class's own.
 * Env does not type BEAD_STORE so: this class is a feature's, and the
 * workerd driver that declares Env imports no feature (lint/layers.mjs).
 */
export function beadStoreStub(env: Env, repo: string): DurableObjectStub<BeadStore> {
  return env.BEAD_STORE.get(env.BEAD_STORE.idFromName(repo)) as DurableObjectStub<BeadStore>;
}

export class BeadStore extends DurableObject<Env> {
  // Alias to a clear SQLite context — avoids ambiguity with process exec calls.
  private readonly db: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = ctx.storage.sql;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(SCHEMA);
    // Idempotent ALTER for the content_hash column on existing tables
    // that were created before cloister-492c08. SQLite throws
    // "duplicate column name" if the column already exists; swallow
    // that exact error and re-throw anything else. Per the migration
    // rationale in the SCHEMA header above.
    try {
      this.db.exec(ADD_CONTENT_HASH);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column name/i.test(msg)) throw err;
    }
  }

  private query(sql: string, ...bindings: SqlStorageValue[]): SqlStorageCursor<Record<string, SqlStorageValue>> {
    return this.db.exec(sql, ...bindings);
  }

  /**
   * Write the bead the bead_create orchestrator hashed, with its digest: the
   * per-repo write of ADR-0012's handoff. Every field of the row is the
   * bead's, its timestamps included, so a reader that recomputes
   * `digest(canonical(bead))` from the row gets `contentHash` (ADR-0003,
   * amended 2026-12-22). An id the store already holds is refused by the
   * table's key: a bead is written once.
   *
   * A write that fails is answered, not thrown, as `TrustStore.applyAttestation`
   * answers (cloister-175a3a): a throw across the RPC boundary reaches the
   * test runner as an unhandled rejection, however its caller handles it.
   */
  writeBead(bead: Bead, contentHash: Digest): WriteBeadResult {
    // TEST-ONLY fault-injection seam (cloister-3dd355). The check is
    // inert in production — see header above. It answers BEFORE the
    // INSERT so the assertion "no bead row in BeadStore on faulted
    // write" holds, as a real write failure (a SQL constraint
    // violation) reaches the orchestrator.
    if (checkAndConsumeFault("beadStoreWrite")) {
      return { ok: false, message: "test-injected beadStoreWrite failure (cloister-3dd355)" };
    }
    try {
      this.query(
        `INSERT INTO beads (id, title, description, state, priority, labels, created_at, updated_at, created_by, repo, notes, content_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        bead.id, bead.title, bead.description, bead.state, bead.priority, JSON.stringify(bead.labels),
        bead.created_at, bead.updated_at, bead.created_by ?? null, bead.repo, bead.notes ?? null, contentHash,
      );
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    return { ok: true };
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }
    const req = await request.json<JsonRpcRequest>();
    const res = this.dispatch(req);
    return Response.json(res);
  }

  private dispatch(req: JsonRpcRequest): JsonRpcResponse {
    try {
      switch (req.method) {
        case "bead_create":  return this.create(req);
        case "bead_update":  return this.update(req);
        case "bead_search":  return this.search(req);
        case "bead_list":    return this.list(req);
        case "bead_get":     return this.get(req);
        case "bead_close":   return this.close(req);
        case "bead_comment": return this.addComment(req);
        default:
          return errResponse(req.id, -32601, `unknown method: ${req.method}`);
      }
    } catch (e) {
      return errResponse(req.id, -32603, String(e));
    }
  }

  // ── CRUD ──────────────────────────────────────────────────────────────────

  private create(req: JsonRpcRequest): JsonRpcResponse {
    const p = req.params as Record<string, unknown>;
    // A call reaches this method only when the lease gate is off: with a
    // lease, the edge runs bead_create through the cross-DO orchestrator
    // (src/routes/bead-create-orchestrator.ts), which writes through
    // `writeBead`. So this bead has no digest and no attestation: the store
    // makes its id and leaves `content_hash` unset, whatever the caller
    // sends. Such a row is what the §13.4 audit calls an "orphan row",
    // flagged by the disclosure endpoint.
    const id           = generateId();
    const title        = String(p.title ?? "");
    const description  = String(p.description ?? "");
    const priority     = Number(p.priority ?? 0) as BeadPriority;
    const labels       = JSON.stringify(p.labels ?? []);
    const created_by   = p.created_by != null ? String(p.created_by) : null;
    const repo         = String(p.repo ?? "");

    this.query(
      `INSERT INTO beads (id, title, description, priority, labels, created_by, repo)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, title, description, priority, labels, created_by, repo,
    );

    return okResponse(req.id, { id, title, state: "open" as BeadState, content_hash: null });
  }

  private update(req: JsonRpcRequest): JsonRpcResponse {
    const p   = req.params as Record<string, unknown>;
    const id  = String(p.id ?? "");
    const sets: string[]      = ["updated_at = datetime('now')"];
    const vals: SqlStorageValue[] = [];

    if (p.title != null)       { sets.push("title = ?");       vals.push(String(p.title)); }
    if (p.description != null) { sets.push("description = ?"); vals.push(String(p.description)); }
    if (p.state != null)       { sets.push("state = ?");       vals.push(String(p.state)); }
    if (p.priority != null)    { sets.push("priority = ?");    vals.push(Number(p.priority)); }
    if (p.labels != null)      { sets.push("labels = ?");      vals.push(JSON.stringify(p.labels)); }
    if (p.notes != null)       { sets.push("notes = ?");       vals.push(String(p.notes)); }

    this.query(`UPDATE beads SET ${sets.join(", ")} WHERE id = ?`, ...vals, id);
    return okResponse(req.id, { updated: true });
  }

  private search(req: JsonRpcRequest): JsonRpcResponse {
    const p     = req.params as Record<string, unknown>;
    const query = `%${String(p.query ?? "").toLowerCase()}%`;
    const rows  = this.query(
      `SELECT * FROM beads WHERE LOWER(title) LIKE ? OR LOWER(description) LIKE ?
       ORDER BY updated_at DESC LIMIT 50`,
      query, query,
    );
    return okResponse(req.id, { beads: cursorToBeads(rows) });
  }

  private list(req: JsonRpcRequest): JsonRpcResponse {
    const p     = req.params as Record<string, unknown>;
    const state = p.state != null ? String(p.state) : null;
    const rows  = state != null
      ? this.query(`SELECT * FROM beads WHERE state = ? ORDER BY updated_at DESC LIMIT 100`, state)
      : this.query(`SELECT * FROM beads ORDER BY updated_at DESC LIMIT 100`);
    return okResponse(req.id, { beads: cursorToBeads(rows) });
  }

  private get(req: JsonRpcRequest): JsonRpcResponse {
    const p    = req.params as Record<string, unknown>;
    const id   = String(p.id ?? "");
    const rows = this.query(`SELECT * FROM beads WHERE id = ?`, id);
    const beads = cursorToBeads(rows);
    if (beads.length === 0) return errResponse(req.id, 404, `bead not found: ${id}`);
    return okResponse(req.id, { bead: beads[0] });
  }

  private close(req: JsonRpcRequest): JsonRpcResponse {
    const p  = req.params as Record<string, unknown>;
    const id = String(p.id ?? "");
    this.query(`UPDATE beads SET state = 'done', updated_at = datetime('now') WHERE id = ?`, id);
    return okResponse(req.id, { closed: true });
  }

  private addComment(req: JsonRpcRequest): JsonRpcResponse {
    const p       = req.params as Record<string, unknown>;
    const bead_id = String(p.id ?? "");
    const body    = String(p.body ?? "");
    const author  = String(p.author ?? "unknown");
    this.query(`INSERT INTO comments (bead_id, body, author) VALUES (?, ?, ?)`, bead_id, body, author);
    this.query(`UPDATE beads SET updated_at = datetime('now') WHERE id = ?`, bead_id);
    return okResponse(req.id, { commented: true });
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

function generateId(): string {
  return hexEncode(crypto.getRandomValues(new Uint8Array(4)));
}

function cursorToBeads(cursor: SqlStorageCursor<Record<string, SqlStorageValue>>): Bead[] {
  const results: Bead[] = [];
  for (const row of cursor) {
    results.push({
      id:          String(row["id"]),
      title:       String(row["title"]),
      description: String(row["description"]),
      state:       row["state"] as BeadState,
      priority:    Number(row["priority"]) as BeadPriority,
      labels:      JSON.parse(String(row["labels"] ?? "[]")) as string[],
      created_at:  String(row["created_at"]),
      updated_at:  String(row["updated_at"]),
      created_by:  row["created_by"] != null ? String(row["created_by"]) : undefined,
      repo:        String(row["repo"] ?? ""),
      notes:       row["notes"] != null ? String(row["notes"]) : undefined,
      content_hash: row["content_hash"] != null ? String(row["content_hash"]) : undefined,
    });
  }
  return results;
}
