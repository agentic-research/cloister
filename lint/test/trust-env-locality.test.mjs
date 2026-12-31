// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:trust-env-locality: a setting that a trust decision rests on is read in
// its resolver alone (lint/trust-env-locality.mjs). The cases are whole
// checkouts, small ones, whose reads TypeScript's checker finds.

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { resolve } from "node:path";

import { SECRET_BINDINGS } from "../../src/core-env.ts";
import { envReads } from "../lib/env-reads.mjs";
import { OWNED, problems } from "../trust-env-locality.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const SHIPPED = resolve(import.meta.dirname, "../..");
const ROOT_KEY = "INTERLACE_ROOT_PUBKEY";

const root = gatewayCheckout(after, {
  env: [...OWNED.map((entry) => entry.name), "ROSARY_MCP_URL"],
  files: {
    "src/routes/lease-gate.ts": lines(
      'import type { Env } from "../types.ts";',
      `export const hasAuthority = (env: Env): boolean => !!env.${ROOT_KEY};`,
    ),
    "src/storage/ca-bundle-source.ts": lines(
      'import type { Env } from "../types.ts";',
      "export function authority(env: Env): string | undefined {",
      `  const { ${ROOT_KEY}: key } = env;`,
      "  return key;",
      "}",
    ),
    "src/routes/mcp.ts": lines(
      'import type { Env } from "../types.ts";',
      `// env.${ROOT_KEY} in a comment is no read`,
      `const note = "env.${ROOT_KEY} in a string is no read";`,
      "export function gate(env: Env): string | undefined {",
      `  if (env.${ROOT_KEY}) return note;`,
      `  const { ${ROOT_KEY}: key } = env;`,
      `  return env["${ROOT_KEY}"] ?? key;`,
      "}",
      'export const upstream = (env: Env): string => env.ROSARY_MCP_URL ?? "";',
    ),
    "gateway/gateway.json": `${JSON.stringify({ actor: { pubkeyBinding: ROOT_KEY } })}\n`,
  },
});

const HOMES = ["src/routes/lease-gate.ts", "src/storage/ca-bundle-source.ts"];
const DECLARED = `gateway/gateway.json: names ${ROOT_KEY} for GatewayActor.pubkeyBinding, so bindingNamed reads it wherever that field is used: give that field a binding of its own`;

test("a read outside a setting's resolvers is refused, however it is written, and so is a declaration that names the setting", () => {
  const outside = `reads ${ROOT_KEY}, which only ${HOMES.join(" and ")} read: ask there for what it means`;
  assert.deepEqual(problems(root, [{ name: ROOT_KEY, allow: HOMES }]), [
    `src/routes/mcp.ts:5: ${outside}`,
    `src/routes/mcp.ts:6: ${outside}`,
    `src/routes/mcp.ts:7: ${outside}`,
    DECLARED,
  ]);
});

test("a file listed as a setting's resolver that reads it nowhere is refused", () => {
  assert.deepEqual(problems(root, [{ name: ROOT_KEY, allow: [...HOMES, "src/routes/mcp.ts", "src/vault-store.ts"] }]), [
    `src/vault-store.ts is listed as reading ${ROOT_KEY}, and reads it nowhere: correct the table in lint/trust-env-locality.mjs`,
    DECLARED,
  ]);
});

test("each secret the gateway's code reads by name is in the table, and so are the lease gate's authority and what a run gives in dev mode", () => {
  const listed = OWNED.map((entry) => entry.name);
  const aRunGives = [...envReads(SHIPPED).reads.keys()].filter((name) => name.startsWith("DEV_"));
  assert.ok(aRunGives.length > 0);
  assert.deepEqual([ROOT_KEY, ...SECRET_BINDINGS, ...aRunGives].filter((name) => !listed.includes(name)), []);
});

test("the shipped tree reads each setting in its resolver alone", () => {
  assert.deepEqual(problems(), []);
});
