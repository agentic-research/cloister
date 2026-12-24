// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which of the gateway's stores a call reaches, and in what order: the
// gateway's env, with each call a store gets through it written down.

import type { Env } from "../../src/types.ts";

/**
 * `base`, and each call a store gets through it, by the store's binding and
 * the method, in order. A store that is not among them is one the call never
 * reached.
 */
export function watchedStores(base: Env): { callEnv: Env; calls: string[] } {
  const calls: string[] = [];
  const watch = (binding: "BLOB_STORE" | "BEAD_STORE" | "TRUST_STORE") => {
    const real = base[binding] as DurableObjectNamespace;
    return {
      idFromName: (name: string) => real.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = real.get(id) as unknown as Record<string, (...args: unknown[]) => unknown>;
        return new Proxy({}, {
          get: (_, method) => (...args: unknown[]) => {
            calls.push(`${binding}.${String(method)}`);
            return stub[String(method)]!(...args);
          },
        });
      },
    };
  };
  const callEnv = Object.assign({}, base, {
    BLOB_STORE: watch("BLOB_STORE"), BEAD_STORE: watch("BEAD_STORE"), TRUST_STORE: watch("TRUST_STORE"),
  }) as unknown as Env;
  return { callEnv, calls };
}
