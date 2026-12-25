// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a test asks a gateway by: every kind of route there is, and a path a
// claim answers.

import { claimSegments, FIXED_MOUNTS, type KindName } from "../../src/manifest/route-claims.ts";

/** Every kind of route there is: a list without one does not type-check. */
export const ROUTE_KINDS: ReadonlySet<string> = new Set(
  Object.keys({ ...FIXED_MOUNTS, httpProxy: null, tenantDispatch: null } satisfies Record<KindName, unknown>),
);

/** A path that `pathname`, a claim's, takes: its own, each of its parameters written "x". */
export const claimedPath = (pathname: string): string =>
  `/${claimSegments(pathname).map((s) => (s.kind === "literal" ? s.text : "x")).join("/")}`;
