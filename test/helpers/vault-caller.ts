// SPDX-License-Identifier: AGPL-3.0-or-later
//
// vault-caller — who a call of the vault is by, for a test of what the vault's
// route does with one. It stands in for the lease gate, which
// `test/routes/vault-proxy-lease-gate.test.ts` and
// `test/routes/vault-proxy-dev-mode.test.ts` run.

import type { LeaseVerifier } from "../../src/routes/vault-proxy-route.ts";
import { NOT_AFTER } from "../wire/fixtures/cert-chain.ts";

/** Admits every call as `peerFp`'s, with the body it brings, as the gate reads one. */
export function admitsAs(peerFp: string): LeaseVerifier {
  return async (request) => ({
    ok: true,
    lease: {
      peerFp,
      scope:        "vault:proxy:*",
      epoch:        1,
      notAfter:     NOT_AFTER,
      certFp:       "test-cert-fp",
      nonce:        new Uint8Array(16),
      requestCanon: new Uint8Array(0),
      certDer:      new Uint8Array(0),
      sig:          new Uint8Array(64),
    },
    body: new Uint8Array(await request.arrayBuffer()),
  });
}

/** Admits no call. */
export const admitsNone: LeaseVerifier = async () => ({ ok: false, status: 401 });
