// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint/trust-env-locality.mjs — cloister-21e42e rail. The cases are
// files of a checkout read as the rail reads this one, through the gateway's
// program (lint/test/fixtures/gateway-checkout.mjs), against entries of the
// rail's own table. No regex assertions per operator request — structural
// checks only.
//
// Run with: node --test lint/test/trust-env-locality.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";

import { OWNED, collectViolations } from "../trust-env-locality.mjs";
import { ownedReadViolations } from "../lib/env-locality.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const root = gatewayCheckout(after, {
  env: [...OWNED.map((entry) => entry.name), "ROSARY_MCP_URL"],
  files: {
    "src/vault-store.ts": lines(
      'import type { Env } from "./types.ts";',
      "export const keySource = (env: Env): string | undefined => env.VAULT_KEK_SOURCE;",
    ),
    "src/routes/lease-gate.ts": lines(
      'import type { Env } from "../types.ts";',
      "export const devMaster = (env: Env): string | undefined => env.DEV_CA_MASTER;",
    ),
    "src/storage/ca-bundle-source.ts": lines(
      'import type { Env } from "../types.ts";',
      "export function master(env: Env): string | undefined {",
      "  const { DEV_CA_MASTER } = env;",
      "  return DEV_CA_MASTER;",
      "}",
    ),
    "src/routes/somewhere-else.ts": lines(
      'import type { Env } from "../types.ts";',
      'export const m = (env: Env): string | undefined => env["DEV_CA_MASTER"];',
    ),
    "src/routes/mcp.ts": lines(
      'import type { Env } from "../types.ts";',
      "export function skip(env: Env): boolean {",
      "  if (!env.VAULT_KEK_SOURCE) return true;",
      "  return false;",
      "}",
    ),
    "src/routes/tenant.ts": lines(
      'import type { Env } from "../types.ts";',
      "// env.VAULT_KEK_SOURCE, in a comment",
      "export const scoped = (env: Env): string | undefined => env.VAULT_KEK_TENANT_SCOPED;",
      'export const upstream = (env: Env): string => env.ROSARY_MCP_URL ?? "";',
    ),
  },
});

const entry = (name) => OWNED.filter((owned) => owned.name === name);
const sites = (name, problem) => ownedReadViolations(root, entry(name)).filter((v) => v.problem === problem).map((v) => v.at);

test("flags a trust-secret read outside its resolver, and not the resolver's own", () => {
  assert.deepEqual(sites("VAULT_KEK_SOURCE", "outside"), ["src/routes/mcp.ts:3"]);
  assert.deepEqual(sites("VAULT_KEK_SOURCE", "unread"), []);
});

test("DEV_CA_MASTER has two owners (gate + bundle source), each read however it is written", () => {
  assert.deepEqual(sites("DEV_CA_MASTER", "outside"), ["src/routes/somewhere-else.ts:2"]);
  assert.deepEqual(sites("DEV_CA_MASTER", "unread"), []);
});

test("a read is the binding the checker resolves: another binding, or the name in a comment, is no read of it", () => {
  assert.ok(!sites("VAULT_KEK_SOURCE", "outside").some((at) => at.startsWith("src/routes/tenant.ts")));
  assert.deepEqual(sites("VAULT_KEK_TENANT_SCOPED", "outside"), ["src/routes/tenant.ts:3"]);
});

test("a resolver that reads its binding nowhere is refused: the table names where each is read", () => {
  assert.deepEqual(sites("RECEIPT_SIGNING_KEY", "unread"), ["src/routes/receipt-emitter.ts"]);
});

test("the OWNED table covers the receipt + vault + dev-CA + dev-overlay + disclosure secrets, and the actor's fingerprint", () => {
  const names = new Set(OWNED.map((o) => o.name));
  for (const expected of ["RECEIPT_SIGNING_KEY", "VAULT_KEK_SOURCE", "DEV_CA_MASTER", "DEV_PASSTHROUGH_SERVICES", "INTERLACE_DISCLOSURE_HMAC_KEY", "INTERLACE_ACTOR_FP"]) {
    assert.ok(names.has(expected), `OWNED should cover ${expected}`);
  }
});

test("the shipped src/ tree satisfies trust-env locality (no scatter)", () => {
  // The live guard: every trust-secret env var is read only in its resolver. If
  // this fails, a scattered read landed — exactly where an empty-value-means-off
  // footgun would next hide (cloister-21e42e).
  assert.deepEqual(collectViolations(), []);
});
