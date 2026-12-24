// A trust store of a test's own. The pool keeps a test file's Durable Object
// storage for the whole file, so what one test writes to the cluster's trust
// store (`trustStoreStub`, src/trust-store.ts, which names it "cluster") the
// next test in the file reads: the epochs the gateway records its receipt
// keys at among it (ADR-0007, amended 2026-12-24). A test that must start
// from a store no other test has written, as a new deployment does, runs
// with an env this gives.

import type { Env } from "../../src/types.ts";

let stores = 0;

/**
 * `base` with a TRUST_STORE of its own: each name reaches a store under a
 * prefix no other call gives. It has the two members the gateway reads the
 * namespace by (`trustStoreStub`), `idFromName` and `get`, and no other, so a
 * caller of another fails where it calls rather than reach the file's store.
 */
export function withTrustStoreOfItsOwn<E extends Env>(base: E): E {
  const prefix = `store-of-its-own-${++stores}/`;
  const namespace = base.TRUST_STORE;
  const own = {
    idFromName: (name: string) => namespace.idFromName(prefix + name),
    get: (id: DurableObjectId) => namespace.get(id),
  } as unknown as Env["TRUST_STORE"];
  return Object.assign({}, base, { TRUST_STORE: own });
}
