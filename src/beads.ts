/**
 * BeadStore — Durable Object with native SQLite.
 *
 * It answers MCP's `tools/call` for the bead tools (ADR-0015, amended
 * 2026-12-22). One instance per repo, keyed by stable DO name (hash of repo
 * path).
 * Schema matches rosary's bead model so cross-tool reads are trivial.
 *
 * Local dev:  `wrangler dev` runs workerd on-disk SQLite.
 * Prod:        Cloudflare Durable Objects built-in SQLite.
 */

import { DurableObject } from "cloudflare:workers";

import type { Bead, BeadState, BeadPriority, Env, JsonRpcId, JsonRpcResponse } from "./types.ts";
import { okResponse, errResponse } from "./types.ts";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  JsonRpcInvocationError,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  toolErrorResult,
  valueResult,
  type CallToolResult,
} from "./backends.ts";
import { logEvent } from "./obs/log.ts";
import { bringAlarmForward, runAlarm } from "./storage/alarm.ts";
import type { AttestationWrite } from "./storage/peer-attestations.ts";
import {
  PENDING_BATCH,
  SCHEMA_PENDING_ATTESTATIONS,
  backoffNextRetry,
  commitPending,
  dueRetries,
  earliestRetryAt,
  enqueuePending,
  recordFailedAttempt,
  tellApartByRequest,
  writeOf,
} from "./storage/pending-attestations.ts";
import { isServedTool, toolArguments } from "./tool-schemas/arguments.ts";
import type { ArgsOf } from "./tool-schemas/index.ts";
import { attest } from "./trust-store.ts";

/** The most beads one `bead_list` result holds; a client reads the rest a page at a time (`BeadStore.page`). */
const LIST_PAGE = 100;

/** The most beads one `bead_search` result holds. */
const SEARCH_PAGE = 50;

// BeadStore is BUNDLE-LAYER per ADR-0011's three-criterion test (per-repo,
// idFromName(repo) — many instances per cluster, not singleton). It holds
// work-item state — beads + comments. Trust state (peer_attestations,
// peer_lease_counters) lives in `TrustStore` (hypervisor-layer, singleton
// per cluster) at `src/trust-store.ts`: the 2026-05-09 adversarial review
// found that putting it here violated the boundary criteria.
//
// ── A bead is staged, then shown (ADR-0012, amended 2026-12-26) ──────────
//
// A bead `writeBead` writes is owed an attestation, which is TrustStore's to
// keep, and no transaction spans two stores. So the bead waits in
// `staged_beads`, which no tool reads, and its write in this store's
// `pending_attestations`, until TrustStore has the write. Then the bead moves
// to `beads`, where the tools read it. What this store holds of the
// attestation is the write on its way, never its place in a peer's chain.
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
//
// One definition makes both tables, so a row `beads` would refuse is refused
// when it is staged, before anything attests it.
const beadTable = (name: "beads" | "staged_beads"): string => `
CREATE TABLE IF NOT EXISTS ${name} (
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
`;

const SCHEMA = `
${beadTable("beads")}
CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bead_id    TEXT NOT NULL REFERENCES beads(id),
  body       TEXT NOT NULL,
  author     TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
${beadTable("staged_beads")}
${SCHEMA_PENDING_ATTESTATIONS}
`;

/** The columns of a bead's row, as every statement that writes one names them. */
const BEAD_COLUMNS =
  "id, title, description, state, priority, labels, created_at, updated_at, created_by, repo, notes, content_hash";

/**
 * The one column the `beads` table gained after stores held it:
 * `content_hash` (cloister-492c08); the table's other columns are the ones it
 * was made with. `CREATE TABLE IF NOT EXISTS` leaves a table that exists as
 * it is, so the store reads its table's columns as SQLite lists them
 * (`PRAGMA table_info`) and adds this one where they do not name it, as
 * TrustStore does for `peer_attestations`. A Durable Object's SQLite has no
 * migration runner (wrangler's `[[migrations]]` declare classes, not tables),
 * so the store reads its table when it starts.
 */
const ADD_CONTENT_HASH = `ALTER TABLE beads ADD COLUMN content_hash TEXT`;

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
    // No method runs before the alarm is set (blockConcurrencyWhile) for a
    // bead a start finds staged.
    ctx.blockConcurrencyWhile(() => bringAlarmForward(ctx.storage, earliestRetryAt(this.db)));
  }

  private initSchema(): void {
    this.ctx.storage.transactionSync(() => tellApartByRequest(this.db));
    this.db.exec(SCHEMA);
    const columns = this.db.exec<{ name: string }>("PRAGMA table_info(beads)").toArray().map((column) => column.name);
    if (!columns.includes("content_hash")) this.db.exec(ADD_CONTENT_HASH);
  }

  private query(sql: string, ...bindings: SqlStorageValue[]): SqlStorageCursor<Record<string, SqlStorageValue>> {
    return this.db.exec(sql, ...bindings);
  }

  /**
   * Write the bead the bead_create orchestrator hashed, and the attestation it
   * is owed: ADR-0012's handoff from this store on (amended 2026-12-26). Once
   * this answers, the tools show the bead, and TrustStore has its
   * attestation, in its peer's chain or pending.
   *
   * Every field of the row is the bead's, its timestamps included, so a
   * reader that recomputes `digest(canonical(bead))` from the row gets
   * `attestation.contentHash` (ADR-0003, amended 2026-12-22). A bead is
   * written once: an id the store holds, shown or staged, is refused. A stage
   * that fails throws the store's reason, and writes nothing.
   *
   * A handoff that ends after its stage, with the process or because
   * TrustStore took nothing, leaves the bead staged, and the alarm takes it up
   * again until it is shown. This throws then, and names the bead. The bead is
   * not dropped: TrustStore may have its attestation though the answer was
   * lost, and a chain gives no row back.
   */
  async writeBead(bead: Bead, attestation: Omit<AttestationWrite, "beadId">): Promise<void> {
    const write: AttestationWrite = { ...attestation, beadId: bead.id };
    // The alarm first: one set for no bead finds nothing to do, and a staged
    // bead with no alarm waits for a call.
    const now = Date.now();
    await bringAlarmForward(this.ctx.storage, backoffNextRetry(0, now));
    this.stage(bead, { ...write, nowMs: now });
    try {
      await this.handOver(write);
    } catch (error) {
      logEvent("warn", {
        target: "bead_store", op: "write_bead", outcome: "left_staged",
        bead_id: bead.id, content_hash: write.contentHash, err: error,
      });
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`bead ${bead.id} is staged, and not shown yet: ${reason}. The store tries again until it is`, { cause: error });
    }
  }

  /** Hold a bead, and the write it is owed, where no tool reads them: one step. */
  private stage(bead: Bead, write: AttestationWrite): void {
    this.ctx.storage.transactionSync(() => {
      if (this.query("SELECT 1 FROM beads WHERE id = ?", bead.id).toArray().length > 0) {
        throw new Error(`the store holds a bead ${bead.id}`);
      }
      this.query(
        `INSERT INTO staged_beads (${BEAD_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        bead.id, bead.title, bead.description, bead.state, bead.priority, JSON.stringify(bead.labels),
        bead.created_at, bead.updated_at, bead.created_by ?? null, bead.repo, bead.notes ?? null, write.contentHash,
      );
      enqueuePending(this.db, write);
    });
  }

  /**
   * Hand a staged bead's write to TrustStore, then show the bead. Both are
   * made once however often this runs, so a run of the alarm may overlap the
   * call that staged the bead. Answers whether this run showed it.
   */
  private async handOver(write: AttestationWrite): Promise<boolean> {
    await attest(this.env, write);
    return this.show(write);
  }

  /** Move a staged bead to where the tools read it, and end its write's wait: one step. */
  private show(write: AttestationWrite): boolean {
    const id = write.beadId ?? null;
    return this.ctx.storage.transactionSync(() => {
      const shown = this.query(
        `INSERT INTO beads (${BEAD_COLUMNS}) SELECT ${BEAD_COLUMNS} FROM staged_beads WHERE id = ? RETURNING id`, id,
      ).toArray();
      this.query("DELETE FROM staged_beads WHERE id = ?", id);
      commitPending(this.db, write);
      return shown.length > 0;
    });
  }

  /**
   * Take up each staged bead whose next try is due, up to a batch, and say
   * when there is more, which the alarm is set for. A try that fails is
   * logged and counted on the write, which sets its next, and the rest go on.
   */
  override alarm(): Promise<void> {
    return runAlarm(this.ctx.storage, "bead_store", async (now) => {
      for (const row of dueRetries(this.db, now, PENDING_BATCH)) {
        const bead = { bead_id: row.bead_id, content_hash: row.content_hash };
        try {
          const shown = await this.handOver(writeOf(row, Date.now()));
          if (shown) logEvent("info", { target: "bead_store", op: "alarm", outcome: "staged_bead_shown", ...bead });
        } catch (error) {
          logEvent("warn", {
            target: "bead_store", op: "alarm", outcome: "attempt_failed", ...bead,
            retries_failed: row.attempts + 1, err: error,
          });
          recordFailedAttempt(this.db, row, Date.now());
        }
      }
      return earliestRetryAt(this.db);
    });
  }

  /**
   * The store answers MCP's `tools/call` for the tools it serves, which the
   * `durableObject` backend sends it (`upstreamToolCall`). Every answer is a
   * JSON-RPC response: a request that is not one, a method other than
   * `tools/call`, a tool it does not serve and arguments the tool's schema
   * refuses are JSON-RPC errors, with the codes MCP and JSON-RPC give them.
   * A tool that runs answers MCP's `CallToolResult`, its own failure inside
   * it with `isError` set (MCP 2026-07-28; ADR-0015, amended 2026-12-22).
   */
  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }
    return Response.json(this.answer(await request.text()));
  }

  private answer(text: string): JsonRpcResponse {
    let request: unknown;
    try {
      request = JSON.parse(text);
    } catch (error) {
      return errResponse(null, PARSE_ERROR, `parse error: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A request is an object with `jsonrpc: "2.0"` and a method, and an id it
    // carries is a string, a number or null (JSON-RPC 2.0 §4).
    if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" || !isRequestId(request.id)) {
      return errResponse(null, INVALID_REQUEST, 'invalid request: a JSON-RPC 2.0 request has `jsonrpc: "2.0"`, a method, and an id that is a string, a number or null');
    }
    const id: JsonRpcId = request.id ?? null;
    if (request.method !== "tools/call") {
      return errResponse(id, METHOD_NOT_FOUND, `method not found: ${request.method}`);
    }
    const params = request.params;
    if (!isRecord(params) || typeof params.name !== "string") {
      return errResponse(id, INVALID_PARAMS, "tools/call: params name the tool to call");
    }
    try {
      // A call that sends no arguments sends none; any it sends are read by the
      // tool's schema, which refuses a value that is not an object.
      return okResponse(id, this.callTool(params.name, params.arguments === undefined ? {} : params.arguments));
    } catch (error) {
      if (error instanceof JsonRpcInvocationError) return errResponse(id, error.code, error.message);
      return errResponse(id, INTERNAL_ERROR, error instanceof Error ? error.message : String(error));
    }
  }

  /** A call of the tool `name`, its arguments read by the tool's schema first (`toolArguments`). */
  private callTool(name: string, args: unknown): CallToolResult {
    if (!isServedTool(name)) {
      throw new JsonRpcInvocationError(INVALID_PARAMS, `unknown tool: ${name}`);
    }
    switch (name) {
      case "bead_create":  return this.create(toolArguments(name, args));
      case "bead_update":  return this.update(toolArguments(name, args));
      case "bead_search":  return this.search(toolArguments(name, args));
      case "bead_list":    return this.list(toolArguments(name, args));
      case "bead_close":   return this.close(toolArguments(name, args));
      case "bead_comment": return this.addComment(toolArguments(name, args));
    }
  }

  // ── The tools ─────────────────────────────────────────────────────────────

  private create(a: ArgsOf<"bead_create">): CallToolResult {
    // A call reaches this method only when the lease gate is off: with a
    // lease, the edge runs bead_create through the cross-DO orchestrator
    // (src/routes/bead-create-orchestrator.ts), which writes through
    // `writeBead`. So this bead has no digest and no attestation: the store
    // makes its id and leaves `content_hash` unset, and the schema refuses a
    // caller's id or digest. Such a row is what the §13.4 audit calls an
    // "orphan row", flagged by the disclosure endpoint. The origins a call
    // declares are recorded in its attestation, so with none written they are
    // recorded nowhere.
    const id = newBeadId();
    this.query(
      `INSERT INTO beads (id, title, description, priority, labels, created_by, repo)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, a.title, a.description ?? "", a.priority ?? 0, JSON.stringify(a.labels ?? []), a.created_by ?? null, a.repo,
    );
    return valueResult({ id, title: a.title, state: "open" as BeadState, content_hash: null });
  }

  private update(a: ArgsOf<"bead_update">): CallToolResult {
    const sets: string[]          = ["updated_at = datetime('now')"];
    const vals: SqlStorageValue[] = [];
    if (a.title !== undefined)       { sets.push("title = ?");       vals.push(a.title); }
    if (a.description !== undefined) { sets.push("description = ?"); vals.push(a.description); }
    if (a.state !== undefined)       { sets.push("state = ?");       vals.push(a.state); }
    if (a.priority !== undefined)    { sets.push("priority = ?");    vals.push(a.priority); }
    if (a.labels !== undefined)      { sets.push("labels = ?");      vals.push(JSON.stringify(a.labels)); }
    if (a.notes !== undefined)       { sets.push("notes = ?");       vals.push(a.notes); }
    const changed = this.query(`UPDATE beads SET ${sets.join(", ")} WHERE id = ? RETURNING id`, ...vals, a.id).toArray();
    if (changed.length === 0) return noBead("bead_update", a);
    return valueResult({ id: a.id, updated: true });
  }

  /**
   * The beads whose title or description holds the query, the case of ASCII
   * letters aside: SQLite's `lower()` folds those alone, on both sides. The
   * query is text, not a pattern: `%` and `_` are themselves (`instr`, not
   * `LIKE`).
   */
  private search(a: ArgsOf<"bead_search">): CallToolResult {
    return this.page("bead_search", a, SEARCH_PAGE,
      ["(instr(lower(title), lower(?)) > 0 OR instr(lower(description), lower(?)) > 0)"], [a.query, a.query]);
  }

  private list(a: ArgsOf<"bead_list">): CallToolResult {
    return a.state === undefined
      ? this.page("bead_list", a, LIST_PAGE, [], [])
      : this.page("bead_list", a, LIST_PAGE, ["state = ?"], [a.state]);
  }

  /**
   * A page of the beads the conditions hold, newest first: by when each was
   * created, the latest first, and those created in one second by id, the
   * greatest first. Neither changes once a bead is written, and the store
   * deletes no bead, so each bead has one place in this order for good: the
   * pages a client reads by following each result's `nextCursor` hold every
   * bead the conditions held when it read the first, each once, whatever is
   * written in between. (`updated_at`, which these tools ordered by before,
   * changes when a bead is written, so a bead written between two pages moved
   * past the cursor and was on neither.) A cursor is the id of the last bead
   * a page returned, and the next page starts after that bead. A page holds
   * at most `size` beads, and its result carries `nextCursor` only when more
   * remain: the store reads one row past the page to know.
   */
  private page(
    tool: "bead_list" | "bead_search",
    a: { repo: string; cursor?: string | undefined },
    size: number,
    conditions: readonly string[],
    values: readonly SqlStorageValue[],
  ): CallToolResult {
    const where = [...conditions];
    const bound = [...values];
    if (a.cursor !== undefined) {
      const after = this.placeOf(tool, a.repo, a.cursor);
      where.push("(created_at, id) < (?, ?)");
      bound.push(after.created_at, after.id);
    }
    const beads = cursorToBeads(this.query(
      `SELECT * FROM beads${where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...bound, size + 1,
    ));
    if (beads.length <= size) return valueResult({ beads });
    const kept = beads.slice(0, size);
    return valueResult({ beads: kept, nextCursor: kept[size - 1]!.id });
  }

  /**
   * The place in the order of the bead a cursor names. A cursor that names no
   * bead the store holds is none a page returned, so it is refused with
   * `-32602`, as `toolArguments` refuses an argument the tool's schema does
   * not take.
   */
  private placeOf(tool: string, repo: string, cursor: string): { created_at: string; id: string } {
    const [row] = this.query(`SELECT created_at, id FROM beads WHERE id = ?`, cursor).toArray();
    if (row === undefined) {
      throw new JsonRpcInvocationError(INVALID_PARAMS, `${tool}: invalid arguments: cursor: ${repo} holds no bead ${cursor}`);
    }
    return { created_at: String(row["created_at"]), id: String(row["id"]) };
  }

  private close(a: ArgsOf<"bead_close">): CallToolResult {
    const changed = this.query(`UPDATE beads SET state = 'done', updated_at = datetime('now') WHERE id = ? RETURNING id`, a.id).toArray();
    if (changed.length === 0) return noBead("bead_close", a);
    return valueResult({ id: a.id, closed: true });
  }

  /** A comment on a bead the store holds: the comment and the bead's new `updated_at` are one write. */
  private addComment(a: ArgsOf<"bead_comment">): CallToolResult {
    return this.ctx.storage.transactionSync(() => {
      const touched = this.query(`UPDATE beads SET updated_at = datetime('now') WHERE id = ? RETURNING id`, a.id).toArray();
      if (touched.length === 0) return noBead("bead_comment", a);
      this.query(`INSERT INTO comments (bead_id, body, author) VALUES (?, ?, ?)`, a.id, a.body, a.author ?? "unknown");
      return valueResult({ id: a.id, commented: true });
    });
  }
}

/**
 * A call of a tool that names a bead the store does not hold: the tool ran and
 * failed, so its failure is its result (`toolErrorResult`), and nothing is
 * written.
 */
function noBead(tool: string, a: { repo: string; id: string }): CallToolResult {
  return toolErrorResult(`${tool}: ${a.repo} holds no bead ${a.id}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` is an id a request may carry, or no id: a string, a number or null. */
function isRequestId(value: unknown): value is JsonRpcId | undefined {
  return value === undefined || value === null || typeof value === "string" || typeof value === "number";
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * A new bead's id: a version 4 UUID (RFC 9562 §5.4), 122 random bits. A
 * store holds one repository's beads, but an attestation names its bead by id
 * alone, in TrustStore, the one store of every repository's attestations
 * (`attestationsForBead`), so an id made here is no other bead's in the
 * cluster. Both makers of a bead of this store call this: the orchestrator,
 * which hashes the bead with its id, and the store, for a create with no
 * lease. The table's primary key refuses a second row with one id.
 */
export function newBeadId(): string {
  return crypto.randomUUID();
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
