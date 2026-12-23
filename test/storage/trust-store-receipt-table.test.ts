/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The receipt table earlier versions of the trust store made
// (`retireReceiptTable`, `src/trust-store.ts`). A receipt is kept by the peer
// it is sent to (RECEIPTS.md §2.5; ADR-0007, amended 2026-12-23), and none is
// sent to the gateway, so the store makes no table for one, drops the one an
// earlier version made when it holds no row, and keeps one that holds a row,
// saying so as it starts.

import { afterEach, describe, expect, it, vi } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { retireReceiptTable } from "../../src/trust-store.ts";

/** A trust store of its own for one test. */
function trustStore(name: string) {
  return env.TRUST_STORE.get(env.TRUST_STORE.idFromName(name));
}

/** The table as earlier versions of the store made it. */
const EARLIER_TABLE = `CREATE TABLE peer_receipts (
  actor_fp         TEXT NOT NULL,
  request_hash     TEXT NOT NULL,
  direction        TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  epoch            INTEGER NOT NULL,
  peer_fp          TEXT,
  status           INTEGER NOT NULL,
  timestamp_ms     INTEGER NOT NULL,
  envelope_b64u    TEXT NOT NULL,
  observed_at_ms   INTEGER NOT NULL,
  PRIMARY KEY (actor_fp, request_hash, direction)
)`;

/** Whether the store's database holds the table. */
const held = (sql: SqlStorage): boolean => sql.exec("PRAGMA table_info(peer_receipts)").toArray().length > 0;

describe("the receipt table earlier versions of the trust store made", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is no table a trust store makes", async () => {
    const stub = trustStore("receipt-table-absent");
    await stub.getLeaseCounter("peer");
    await runInDurableObject(stub, (_, state) => {
      expect(held(state.storage.sql)).toBe(false);
      expect(retireReceiptTable(state.storage.sql)).toBe("absent");
    });
  });

  it("is dropped as the store starts, when it holds no row", async () => {
    const stub = trustStore("receipt-table-empty");
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      sql.exec(EARLIER_TABLE);
      expect(held(sql)).toBe(true);
      // The schema step the store runs as it starts. The method is private,
      // and TypeScript checks a private member named in brackets.
      instance["initSchema"]();
      expect(held(sql)).toBe(false);
    });
  });

  it("is kept as the store starts, when it holds a row, and the start says so", async () => {
    const stub = trustStore("receipt-table-held");
    await stub.getLeaseCounter("peer");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      sql.exec(EARLIER_TABLE);
      sql.exec("INSERT INTO peer_receipts VALUES ('actor', 'request', 'out', 1, NULL, 200, 1, 'envelope', 2)");
      instance["initSchema"]();
      expect(sql.exec<{ rows: number }>("SELECT count(*) AS rows FROM peer_receipts").one().rows).toBe(1);
      expect(retireReceiptTable(sql)).toBe("kept");
    });
    const logged = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
    const kept = {
      target: "trust_store", op: "init_schema",
      outcome: "retired_table_kept", table: "peer_receipts", rows: 1,
    };
    expect(logged).toEqual([kept, kept]);
  });
});
