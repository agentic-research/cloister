// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The SQL a table's helper runs (ADR-0081).
//
// A helper here that owns a table is given its object's SQL, and takes of it
// the one call declared below. A Durable Object's `SqlStorage` answers it, and
// so does a test's stand-in.

/** An object's SQL database, by the one call the helpers make of it. */
export interface SqlExecutor {
  exec(query: string, ...bindings: unknown[]): {
    toArray(): Record<string, unknown>[];
  };
}
