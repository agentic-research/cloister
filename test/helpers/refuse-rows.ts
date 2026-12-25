// A store whose table refuses rows, or their removal, or is gone. A test of
// what follows a write that fails makes the statement that writes fail, with a
// SQLite trigger on the table it writes to (`refuseRows`, `refuseRemoval`),
// and one of what follows a read that fails takes the table away
// (`loseTable`). The store and its
// caller run the code they run anywhere, and see what a failed statement
// gives them, so nothing in `src/` is there for a test.
//
// Called through a stub, the method that writes the rows is not `async`, or
// awaits something before it writes them. The pool's wrapper of a Durable
// Object returns the promise a method gives it with no `await`
// (`getRPCPropertyCallableThenable`, @cloudflare/vitest-pool-workers), so one
// an `async` method has already rejected is without a handler for a
// microtask, and vitest reports it, whatever the caller does with the call's.

import { runInDurableObject } from "cloudflare:test";
import type { DurableObject } from "cloudflare:workers";

/** What a refused write's error says, as workerd writes it. */
export const REFUSED = "refused by the test: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)";

/**
 * From now on `table` takes no row, or none that `when` holds for (an SQL
 * expression over `NEW`): the statement that would write one fails, and writes
 * nothing. A store many tests share is given a `when` of the test's own, and a
 * test undoes it (`takeRows`) before another refuses the same table's rows.
 */
export function refuseRows<O extends DurableObject>(
  stub: DurableObjectStub<O>, table: string, when?: string,
): Promise<void> {
  return refuse(stub, "INSERT", table, when);
}

/** From now on no row of `table` is removed, or none that `when` holds for (over `OLD`): `refuseRows`, of a removal. */
export function refuseRemoval<O extends DurableObject>(
  stub: DurableObjectStub<O>, table: string, when?: string,
): Promise<void> {
  return refuse(stub, "DELETE", table, when);
}

/** Refuse one kind of statement on `table`. The trigger's name is the table's, so `takeRows` drops either. */
async function refuse<O extends DurableObject>(
  stub: DurableObjectStub<O>, statement: "INSERT" | "DELETE", table: string, when?: string,
): Promise<void> {
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec(
      `CREATE TRIGGER refuse_${table} BEFORE ${statement} ON ${table} ${when === undefined ? "" : `WHEN ${when} `}` +
      "BEGIN SELECT RAISE(ABORT, 'refused by the test'); END",
    );
  });
}

/**
 * `table` is gone: every statement that reads it fails from now on, as every
 * one that writes to it does. SQLite fires a trigger on no read, so a test of
 * what follows a read that fails takes the table away. A store that starts
 * again makes its tables anew, so the store is one no other test reads.
 */
export async function loseTable<O extends DurableObject>(stub: DurableObjectStub<O>, table: string): Promise<void> {
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec(`DROP TABLE ${table}`);
  });
}

/** `table` takes every row again, and lets each go. A table that refused none is left as it is. */
export async function takeRows<O extends DurableObject>(stub: DurableObjectStub<O>, table: string): Promise<void> {
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec(`DROP TRIGGER IF EXISTS refuse_${table}`);
  });
}
