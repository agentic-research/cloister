// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint/lease-gate-source.mjs — the ADR-0053 single-source guard
// (cloister-220c9d) and cloister-bd7210 Phase 1 rail. The cases are files of
// a checkout the rail reads as it reads this one, through the gateway's
// program (lint/test/fixtures/gateway-checkout.mjs). No regex assertions per
// operator request — structural checks only.
//
// Run with: node --test lint/test/lease-gate-source.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";

import { OWNED, collectViolations } from "../lease-gate-source.mjs";
import { describeViolation, ownedReadViolations } from "../lib/env-locality.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const NAME = "INTERLACE_ROOT_PUBKEY";

const root = gatewayCheckout(after, {
  env: [NAME, "ROSARY_MCP_URL"],
  files: {
    "src/routes/lease-gate.ts": lines(
      'import type { Env } from "../types.ts";',
      `export const hasAuthority = (env: Env): boolean => !!env.${NAME};`,
    ),
    "src/storage/ca-bundle-source.ts": lines(
      'import type { Env } from "../types.ts";',
      `export const authority = (env: Env): string | undefined => env.${NAME};`,
    ),
    "src/routes/mcp.ts": lines(
      'import type { Env } from "../types.ts";',
      `// env.${NAME} in a comment is no read`,
      `const note = "env.${NAME} in a string is no read";`,
      "export function gate(env: Env): string | undefined {",
      `  if (env.${NAME}) return note;`,
      `  const { ${NAME}: key } = env;`,
      `  return env["${NAME}"] ?? key;`,
      "}",
    ),
    "src/routes/health.ts": lines(
      'import type { Env } from "../types.ts";',
      'export const upstream = (env: Env): string => env.ROSARY_MCP_URL ?? "";',
    ),
    "gateway/gateway.json": `${JSON.stringify({ actor: { pubkeyBinding: NAME } })}\n`,
  },
});

const violations = collectViolations(root);
const outside = violations.filter((v) => v.problem === "outside").map((v) => v.at);

test("flags each read outside the two homes, however written: a property, a destructured name, an element access", () => {
  assert.deepEqual(outside, ["src/routes/mcp.ts:5", "src/routes/mcp.ts:6", "src/routes/mcp.ts:7"]);
});

test("the two homes read it, and a read of another binding is not one of it", () => {
  for (const home of OWNED[0].allow) assert.ok(!violations.some((v) => v.at.startsWith(home)), home);
  assert.ok(!violations.some((v) => v.at.startsWith("src/routes/health.ts")));
});

test("a home that no longer reads it is refused: the table names where it is read", () => {
  const table = [{ name: NAME, allow: ["src/routes/lease-gate.ts", "src/routes/health.ts"] }];
  const unread = ownedReadViolations(root, table).filter((v) => v.problem === "unread");
  assert.deepEqual(unread.map((v) => v.at), ["src/routes/health.ts"]);
  assert.ok(describeViolation(unread[0]).includes(NAME));
});

test("a declaration that names it is refused, since bindingNamed would read it anywhere", () => {
  const declared = violations.filter((v) => v.problem === "declared");
  assert.deepEqual(
    declared.map(({ at, field }) => ({ at, field })),
    [{ at: "gateway/gateway.json", field: "GatewayActor.pubkeyBinding" }],
  );
  assert.ok(describeViolation(declared[0]).includes("bindingNamed"));
});

test("a refusal names the file, the binding and its homes, and the table how to fix it", () => {
  const [first] = violations.filter((v) => v.problem === "outside");
  const line = describeViolation(first);
  for (const part of ["src/routes/mcp.ts:5", NAME, ...OWNED[0].allow]) assert.ok(line.includes(part), part);
  assert.ok(OWNED[0].fix.includes("resolveLeaseGate"), "fix should point at the resolver");
});

test("the shipped tree satisfies the invariant (220c9d holds)", () => {
  // The whole point of the rail: the live code has a single source of truth for
  // the lease-gate decision. If this ever fails, a re-scattered gate check landed.
  assert.deepEqual(collectViolations(), []);
});
