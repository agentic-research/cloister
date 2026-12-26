/**
 * Workerd-substrate BlobStore + RefStore — DO SQLite-backed.
 *
 * Each instance lives inside a Durable Object, which gives us linearizability
 * for free: a DO is single-threaded per instance, so the whole BlobStore +
 * RefStore inside it sees serial operations. No locks, no Raft.
 *
 * Tables (created on first use, idempotent):
 *
 *   <prefix>_blobs       (digest TEXT PRIMARY KEY, bytes BLOB NOT NULL)
 *   <prefix>_blob_chunks (digest TEXT, seq INTEGER, bytes BLOB NOT NULL,
 *                         PRIMARY KEY (digest, seq))
 *   <prefix>_refs        (name   TEXT PRIMARY KEY, digest TEXT NOT NULL)
 *
 * The prefix exists so multiple stores can coexist in one DO (e.g. test
 * isolation, or future per-namespace storage in a single bead DO). A blob on
 * its way in over several calls is held in tables of its own (blob-uploads.ts).
 */

import { type Content, algorithmOf, digestBytes } from "./canonical.ts";
import {
  type BlobStore,
  type Digest,
  type RefStore,
  asDigest,
  isDigest,
} from "./types.ts";

/**
 * Thin wrapper over a workerd `SqlStorage` so the rest of this module talks
 * to a small private API rather than the workerd binding directly.
 */
class Sql {
  private readonly s: SqlStorage;

  constructor(s: SqlStorage) {
    this.s = s;
  }

  run<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): SqlStorageCursor<T> {
    return this.s.exec<T>(query, ...bindings);
  }
}

/** Force-execute a cursor and count its result rows. Used with RETURNING. */
function countRows(cursor: SqlStorageCursor<Record<string, SqlStorageValue>>): number {
  let n = 0;
  for (const _ of cursor) n++;
  return n;
}

/**
 * Workers expects `SqlStorageValue` for blob bindings. Older workers-types
 * accept Uint8Array directly; newer ones want ArrayBuffer. Be explicit.
 */
function asBlob(bytes: Uint8Array): ArrayBuffer {
  // Slice into a fresh ArrayBuffer that owns exactly bytes.byteLength bytes.
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

/**
 * A BLOB column's bytes. workerd may return either an ArrayBuffer or a
 * Uint8Array view depending on version; the static type says ArrayBuffer, the
 * runtime sometimes returns Uint8Array. Normalize.
 */
function blobBytes(raw: unknown): Uint8Array {
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
}

/**
 * The bytes of `bytes` from `from` up to `to`, or to its end, in a buffer of
 * their own: a view crosses a call to another object as the whole buffer it
 * looks into. All of `bytes` is that already.
 */
function owned(bytes: Uint8Array, from: number, to: number): Uint8Array {
  return from === 0 && to >= bytes.byteLength ? bytes : bytes.slice(from, to);
}

/** `parts`, one after the other, as one. */
export function joined(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

// cloister-f193d3: chunk size for oversized blobs. 1 MiB stays well under
// workerd DO-SQLite's ~2 MB per-value ceiling (SQLITE_TOOBIG).
export const BLOB_CHUNK_SIZE = 1 << 20;

/** How many rows of a blob one call to its store reads. */
const PART_CHUNKS = 8;

/**
 * The most of a blob one call to its store carries, in either direction, when
 * the blob crosses in parts. workerd refuses a call that carries more than
 * 32 MiB (ADR-0003, amended 2026-12-25). A whole number of chunks, so each
 * part a reader asks for after its first begins where a row does.
 */
export const BLOB_PART_SIZE = PART_CHUNKS * BLOB_CHUNK_SIZE;

/** `bytes` as content in parts of BLOB_CHUNK_SIZE, the last holding what is left. */
export function chunksOf(bytes: Uint8Array): Content {
  return {
    length: bytes.byteLength,
    *parts() {
      for (let at = 0; at < bytes.byteLength; at += BLOB_CHUNK_SIZE) {
        yield bytes.subarray(at, at + BLOB_CHUNK_SIZE);
      }
    },
  };
}

/**
 * Content held by name in the rows of a table: BLOB_CHUNK_SIZE bytes to a
 * row, numbered from 0, and what is left in the last. A blob too large for
 * one row is held so, and so is an upload (blob-uploads.ts).
 */
export class ChunkTable {
  private readonly sql: Sql;
  private readonly table: string;
  private readonly key: string;

  /** The table's name and its key column's are written into its statements, so neither is ever a caller's text. */
  constructor(sqlStorage: SqlStorage, table: string, key: string) {
    this.sql = new Sql(sqlStorage);
    this.table = table;
    this.key = key;
    this.sql.run(
      `CREATE TABLE IF NOT EXISTS ${table} (
         ${key} TEXT NOT NULL,
         seq    INTEGER NOT NULL,
         bytes  BLOB NOT NULL,
         PRIMARY KEY (${key}, seq)
       )`,
    );
  }

  /** How many bytes `name` holds, by its last row, since each before it is full; null when it has no row. */
  length(name: string): number | null {
    const [last] = this.sql.run<{ seq: number; n: number }>(
      `SELECT seq, length(bytes) AS n FROM ${this.table} WHERE ${this.key} = ? ORDER BY seq DESC LIMIT 1`,
      name,
    ).toArray();
    return last === undefined ? null : last.seq * BLOB_CHUNK_SIZE + last.n;
  }

  /**
   * The rows of `name` from `first` up to `end`, or up to its last, in order.
   * Each is read by a statement of its own when it is asked for, so a caller
   * may hold one at a time, and write to another table between two.
   */
  *rows(name: string, first: number, end: number): Iterable<Uint8Array> {
    for (let seq = first; seq < end; seq++) {
      const [row] = this.sql.run<{ bytes: ArrayBuffer }>(
        `SELECT bytes FROM ${this.table} WHERE ${this.key} = ? AND seq = ?`,
        name,
        seq,
      ).toArray();
      if (row === undefined) return;
      yield blobBytes(row.bytes);
    }
  }

  /** Write `chunks` as the rows of `name` from `first` on. A row it already has is left. */
  write(name: string, first: number, chunks: Iterable<Uint8Array>): void {
    let seq = first;
    for (const chunk of chunks) {
      this.sql.run(
        `INSERT OR IGNORE INTO ${this.table} (${this.key}, seq, bytes) VALUES (?, ?, ?)`,
        name,
        seq,
        asBlob(chunk),
      );
      seq += 1;
    }
  }

  /** Remove the rows of `name` from `first` on. */
  remove(name: string, first: number): void {
    this.sql.run(`DELETE FROM ${this.table} WHERE ${this.key} = ? AND seq >= ?`, name, first);
  }
}

/** What a blob store needs of its Durable Object: its SQLite, and a transaction over several statements. */
export type BlobStorage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

/** Part of a blob, and how many bytes the whole holds. */
export interface BlobPart {
  readonly size: number;
  readonly bytes: Uint8Array;
}

export class WorkerdBlobStore implements BlobStore {
  private readonly storage: BlobStorage;
  private readonly sql: Sql;
  private readonly blobs: string;
  private readonly chunks: ChunkTable;

  constructor(storage: BlobStorage, prefix: string = "store") {
    assertSafePrefix(prefix);
    this.storage = storage;
    this.sql = new Sql(storage.sql);
    this.blobs = `${prefix}_blobs`;
    this.sql.run(
      `CREATE TABLE IF NOT EXISTS ${this.blobs} (
         digest TEXT PRIMARY KEY,
         bytes  BLOB NOT NULL
       )`,
    );
    // cloister-f193d3: blobs larger than one DO-SQLite value (~2 MB) are
    // split across this table and rejoined on read. Small blobs stay in
    // the single-row table above (back-compat — untouched).
    this.chunks = new ChunkTable(storage.sql, `${prefix}_blob_chunks`, "digest");
  }

  async put(bytes: Uint8Array, key?: Digest): Promise<Digest> {
    const digest = key ?? (await digestBytes(bytes));
    const content = chunksOf(bytes);
    // A key the caller gives is held to the bytes (cloister-7e631b).
    if (key !== undefined && algorithmOf(key, content) === null) {
      throw new Error(`BlobStore.put: digest mismatch: ${key} names other bytes`);
    }
    this.store(digest, content);
    return digest;
  }

  /**
   * Write `content`, whose parts are chunks (`chunksOf`), as the blob
   * `digest` names. The caller has checked that it does (`algorithmOf`).
   *
   * INSERT OR IGNORE: the same digest is the same rows, so writing a blob
   * twice changes nothing. cloister-f193d3: one at or under the chunk size
   * takes the single row, and a larger one the chunks table, since a single
   * DO-SQLite value over ~2 MB throws SQLITE_TOOBIG. A digest's content is
   * always small or always large, so the two never collide. The chunks are
   * written in one transaction, so a write that fails leaves none of the
   * blob.
   */
  store(digest: Digest, content: Content): void {
    if (content.length > BLOB_CHUNK_SIZE) {
      this.storage.transactionSync(() => this.chunks.write(digest, 0, content.parts()));
      return;
    }
    this.sql.run(
      `INSERT OR IGNORE INTO ${this.blobs} (digest, bytes) VALUES (?, ?)`,
      digest,
      asBlob(joined([...content.parts()])),
    );
  }

  async get(digest: Digest): Promise<Uint8Array | null> {
    const row = this.row(digest);
    if (row !== null) return row;
    const chunks = [...this.chunks.rows(digest, 0, Infinity)];
    return chunks.length === 0 ? null : joined(chunks);
  }

  /**
   * The part of a blob that begins at its byte `at`: its bytes up to `end`,
   * none from the blob's own end on, and at most what the PART_CHUNKS rows
   * from the one `at` is in hold. So a reader that asks for one part after
   * another reads each row once, wherever it began. With the part, how many
   * bytes the whole holds, so a reader learns from the first one how many
   * there are to ask for. Null if absent.
   */
  read(digest: Digest, at: number, end: number = Infinity): BlobPart | null {
    if (at < 0 || !Number.isInteger(at)) {
      throw new RangeError(`BlobStore.read: a part begins at a byte of the blob, not at ${at}`);
    }
    const row = this.row(digest);
    if (row !== null) return { size: row.byteLength, bytes: owned(row, at, end) };
    const size = this.chunks.length(digest);
    if (size === null) return null;
    const first = Math.floor(at / BLOB_CHUNK_SIZE);
    const rows = this.chunks.rows(digest, first, Math.min(first + PART_CHUNKS, Math.ceil(end / BLOB_CHUNK_SIZE)));
    const start = first * BLOB_CHUNK_SIZE;
    return { size, bytes: owned(joined([...rows]), at - start, end - start) };
  }

  /** The bytes of a blob held in the single row, null when it is not. */
  private row(digest: Digest): Uint8Array | null {
    const [row] = this.sql.run<{ bytes: ArrayBuffer }>(
      `SELECT bytes FROM ${this.blobs} WHERE digest = ?`,
      digest,
    ).toArray();
    return row === undefined ? null : blobBytes(row.bytes);
  }

  /**
   * Read the blobs `entries` name, in order, within a bound on their bytes:
   * an entry is read while the bytes then returned are at most `maxBytes`,
   * and the first entry is read whatever its size, so a reader that pages by
   * this always advances (as a Kafka fetch returns its first batch whatever
   * its byte bound). An entry that names no blob (null), and one the store
   * does not hold, are returned as null and count no bytes. Returns one
   * element for each entry it read, so what it left starts at the returned
   * length. One call, so a caller in another object reads a page of blobs
   * with one request and never holds more than the bound, or one blob.
   */
  async getWithin(
    entries: ReadonlyArray<Digest | null>,
    maxBytes: number,
  ): Promise<Array<Uint8Array | null>> {
    const out: Array<Uint8Array | null> = [];
    let total = 0;
    for (const digest of entries) {
      const size = digest === null ? null : await this.size(digest);
      if (out.length > 0 && total + (size ?? 0) > maxBytes) break;
      total += size ?? 0;
      out.push(digest === null || size === null ? null : await this.get(digest));
    }
    return out;
  }

  async size(digest: Digest): Promise<number | null> {
    const single = this.sql.run<{ n: number }>(
      `SELECT length(bytes) AS n FROM ${this.blobs} WHERE digest = ?`,
      digest,
    );
    for (const row of single) return row.n;
    return this.chunks.length(digest);
  }
}

export class WorkerdRefStore implements RefStore {
  private readonly sql: Sql;
  private readonly refs: string;

  constructor(sqlStorage: SqlStorage, prefix: string = "store") {
    assertSafePrefix(prefix);
    this.sql = new Sql(sqlStorage);
    this.refs = `${prefix}_refs`;
    this.sql.run(
      `CREATE TABLE IF NOT EXISTS ${this.refs} (
         name   TEXT PRIMARY KEY,
         digest TEXT NOT NULL
       )`,
    );
  }

  async cas(
    name: string,
    expected: Digest | null,
    next: Digest,
  ): Promise<boolean> {
    if (!isDigest(next)) {
      throw new TypeError(`refStore.cas: 'next' is not a valid digest: ${next}`);
    }

    if (expected === null) {
      // Create-only: succeed iff the row doesn't already exist. RETURNING
      // emits one row when an INSERT actually happens, zero when IGNORE
      // suppressed it. cursor.rowsWritten can lag in workerd if the cursor
      // isn't iterated, so we iterate explicitly via countRows.
      const inserted = countRows(
        this.sql.run(
          `INSERT OR IGNORE INTO ${this.refs} (name, digest) VALUES (?, ?) RETURNING digest`,
          name,
          next,
        ),
      );
      return inserted === 1;
    }

    // Update-only-if-current-matches. RETURNING emits exactly the rows the
    // WHERE clause matched — i.e. 1 if expected matched, 0 if not.
    const updated = countRows(
      this.sql.run(
        `UPDATE ${this.refs} SET digest = ? WHERE name = ? AND digest = ? RETURNING digest`,
        next,
        name,
        expected,
      ),
    );
    return updated === 1;
  }

  async list(prefix: string): Promise<Array<[string, Digest]>> {
    const out: Array<[string, Digest]> = [];
    // SQL LIKE escape: keep '%', '_', '\\' literal so a prefix like
    // "refs/agents/" matches as a literal prefix, not as a glob.
    const escaped = prefix.replace(/[\\%_]/g, "\\$&");
    const cursor = this.sql.run<{ name: string; digest: string }>(
      `SELECT name, digest FROM ${this.refs} WHERE name LIKE ? ESCAPE '\\' ORDER BY name`,
      escaped + "%",
    );
    for (const row of cursor) {
      out.push([row.name, asDigest(row.digest)]);
    }
    return out;
  }
}

// ── helpers ────────────────────────────────────────────────────────────────

/**
 * Reject prefixes that could break the table-name interpolation. We only
 * splice this into DDL/DML at construction time, so an aggressive whitelist
 * is fine — everyday names are a-z / 0-9 / _.
 */
export function assertSafePrefix(prefix: string): void {
  if (!/^[a-z][a-z0-9_]*$/.test(prefix)) {
    throw new Error(
      `storage prefix must match /^[a-z][a-z0-9_]*$/ (got: ${JSON.stringify(prefix)})`,
    );
  }
}
