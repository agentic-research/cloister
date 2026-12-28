// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lease-check — a request's lease, checked for a route whose path says what
// the request needs of it. A test names the need and the body, and reads the
// lease or its refusal.

import { assert } from "vitest";
import {
  verifyAndUpsertLease,
  type LeasePolicy,
  type VerifiedLease,
  type VerifyError,
} from "../../src/routes/lease-middleware.ts";
import type { LeaseNeed } from "../../src/routes/lease-scope.ts";
import type { CABundle } from "../../src/storage/ca-bundle-cache.ts";
import type { Env } from "../../src/types.ts";

/** What the lease check makes of `req` when its body is `body`, which the route takes whole. */
export async function leaseCheck({ req, body, need, ...at }: {
  readonly req:    Request;
  readonly body:   Uint8Array;
  readonly need:   LeaseNeed;
  readonly policy: LeasePolicy;
  readonly env:    Env;
  readonly bundle: CABundle;
  readonly nowMs:  number;
}): Promise<VerifiedLease | VerifyError> {
  const verdict = await verifyAndUpsertLease({
    ...at, req: new Request(req, { body }), maxBytes: body.byteLength, asks: { method: "tools/call", need },
  });
  if (verdict.kind === "pass") return verdict.lease;
  assert(verdict.kind === "reject", `the lease check answered "${verdict.kind}"`);
  return { code: verdict.code, message: verdict.message };
}
