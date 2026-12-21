// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint/vault-id-source.mjs: a vault is reached by its name
// (ADR-0021; ADR-0030 §A3, amended 2026-12-21; cloister-93b0c2). Each case is
// a checkout the rail reads as it reads this one, through the gateway's
// program (lint/test/fixtures/gateway-checkout.mjs), with a platform that
// declares a Durable Object namespace as @cloudflare/workers-types does.
//
// Run with: node --test lint/test/vault-id-source.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { collectVaultIdSources, NAMESPACE_MEMBERS } from "../vault-id-source.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The namespace's members, as workers-types declares them, with `extra` added and `without` left out. */
function platform({ extra = [], without = [] } = {}) {
  const members = {
    newUniqueId: "newUniqueId(): DurableObjectId;",
    idFromName: "idFromName(name: string): DurableObjectId;",
    idFromString: "idFromString(id: string): DurableObjectId;",
    get: "get(id: DurableObjectId): DurableObjectStub<T>;",
    getByName: "getByName(name: string): DurableObjectStub<T>;",
    jurisdiction: "jurisdiction(jurisdiction: string): DurableObjectNamespace<T>;",
  };
  return lines(
    "interface DurableObjectId {",
    "  toString(): string;",
    "  readonly name?: string;",
    "}",
    "type DurableObjectStub<T extends object | undefined> = { readonly id: DurableObjectId } & (T extends object ? T : {});",
    "declare abstract class DurableObjectNamespace<T extends object | undefined = undefined> {",
    ...Object.entries(members).filter(([name]) => !without.includes(name)).map(([, line]) => `  ${line}`),
    ...extra.map((line) => `  ${line}`),
    "}",
  );
}

/** The files each checkout holds: the platform, the two classes, and the environment that binds the vault. */
function base({ env = '  VAULT_STORE?: DurableObjectNamespace<CredentialVault>;', ...options } = {}) {
  return {
    "src/durable-objects.d.ts": platform(options),
    "src/vault-store.ts": lines("export class CredentialVault {", "  #key = 1;", "  seal(): number {", "    return this.#key;", "  }", "}"),
    "src/trust-store.ts": lines("export class TrustStore {", "  #counter = 0;", "  attest(): number {", "    return this.#counter;", "  }", "}"),
    "src/types.ts": lines(
      'import type { CoreEnv } from "./core-env.ts";',
      'import type { CredentialVault } from "./vault-store.ts";',
      'import type { TrustStore } from "./trust-store.ts";',
      "export interface Env extends CoreEnv {",
      env,
      "  TRUST_STORE: DurableObjectNamespace<TrustStore>;",
      "  BLOB_STORE: DurableObjectNamespace;",
      "}",
    ),
  };
}

const root = gatewayCheckout(after, {
  files: {
    ...base(),
    "src/routes/mints.ts": lines(
      'import type { Env } from "../types.ts";',
      'import type { CredentialVault } from "../vault-store.ts";',
      "export function mints(env: Env, typed: DurableObjectNamespace<CredentialVault>): unknown[] {",
      "  const ns = env.VAULT_STORE!;",
      "  const made: unknown[] = [ns.newUniqueId()];",
      '  made.push(env.VAULT_STORE?.idFromString("x"));',
      '  made.push(ns["idFromString"]("x"));',
      '  const name = "newUniqueId" as const;',
      "  made.push(ns[name]());",
      "  const { newUniqueId } = ns;",
      "  const { idFromString: fromString } = env.BLOB_STORE;",
      "  let assigned: unknown;",
      "  ({ newUniqueId: assigned } = ns);",
      "  made.push(typed.newUniqueId.call(typed), newUniqueId, fromString, assigned);",
      "  return made;",
      "}",
      "export function mint<T extends object | undefined>(namespace: DurableObjectNamespace<T>): DurableObjectId {",
      "  return namespace.newUniqueId();",
      "}",
      "export function viaShape(shape: { newUniqueId(): DurableObjectId }): DurableObjectId {",
      "  return shape.newUniqueId();",
      "}",
      "interface Extended extends DurableObjectNamespace<CredentialVault> {",
      "  readonly extra: 1;",
      "}",
      "export function viaExtended(extended: Extended): DurableObjectId {",
      '  return extended.idFromString("x");',
      "}",
      "export function viaKey<K extends keyof DurableObjectNamespace<CredentialVault>>(ns: DurableObjectNamespace<CredentialVault>, key: K): unknown {",
      "  return ns[key];",
      "}",
      "export function viaJurisdiction(ns: DurableObjectNamespace<CredentialVault>): DurableObjectId {",
      '  return ns.jurisdiction("eu").newUniqueId();',
      "}",
      "export function viaGeneric<N extends { idFromString(id: string): DurableObjectId }>(ns: N): DurableObjectId {",
      '  return ns.idFromString("x");',
      "}",
    ),
    "src/routes/by-name.ts": lines(
      'import type { Env } from "../types.ts";',
      'import type { CredentialVault } from "../vault-store.ts";',
      'import type { TrustStore } from "../trust-store.ts";',
      "export function byName(env: Env, both: DurableObjectNamespace<TrustStore> & { extra: 1 }): unknown[] {",
      "  const ns = env.VAULT_STORE!;",
      "  type Minted = typeof ns.newUniqueId;",
      '  const named: unknown[] = [ns.get(ns.idFromName("bundle")), ns.getByName("bundle"), ns.jurisdiction("eu")];',
      "  named.push(env.TRUST_STORE.newUniqueId(), both.idFromString(\"x\"));",
      "  const minted: Minted | undefined = undefined;",
      "  return [...named, minted];",
      "}",
      "export function mintTrust<T extends TrustStore>(namespace: DurableObjectNamespace<T>): DurableObjectId {",
      "  return namespace.newUniqueId();",
      "}",
      'export function named<K extends "idFromName" | "getByName">(ns: DurableObjectNamespace<CredentialVault>, key: K): unknown {',
      "  return ns[key];",
      "}",
      "export function other(shape: { newUniqueId(): string }): string {",
      "  return shape.newUniqueId();",
      "}",
    ),
    "vault/src/__tests__/unique.test.ts": lines(
      'import type { CredentialVault } from "../../../src/vault-store.ts";',
      "export function unique(ns: DurableObjectNamespace<CredentialVault>): DurableObjectId {",
      "  return ns.newUniqueId();",
      "}",
    ),
    "src/routes/module.mts": lines("export const unread = true;"),
  },
});

test("every way of reading a member that makes a nameless id, from what may be the vault's namespace, is refused", () => {
  const { violations, problems } = collectVaultIdSources(root);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    violations.filter(({ at }) => at.startsWith("src/routes/mints.ts:")).map(({ at }) => at),
    [5, 6, 7, 9, 10, 11, 13, 14, 18, 21, 27, 30, 33, 36].map((line) => `src/routes/mints.ts:${line}`),
  );
});

test("a namespace of another class, a member that makes an id by name, a value the vault's namespace is not, a type, and a unit test are left alone", () => {
  const { violations } = collectVaultIdSources(root);
  assert.deepEqual(
    violations.filter(({ at }) => !at.startsWith("src/routes/mints.ts:")),
    [],
  );
});

test("a script of the gateway's code that its program does not hold is named", () => {
  assert.deepEqual(collectVaultIdSources(root).unread, ["src/routes/module.mts"]);
});

test("a member of the namespace the table does not classify is refused, and so is an entry it no longer declares", () => {
  const added = gatewayCheckout(after, { files: base({ extra: ["newUniqueStub(): DurableObjectStub<T>;"] }) });
  assert.deepEqual(collectVaultIdSources(added).problems, [
    "`DurableObjectNamespace` declares `newUniqueStub`, which NAMESPACE_MEMBERS does not classify: say whether it makes an id or a stub by a name, an id with none, or neither",
  ]);
  const removed = gatewayCheckout(after, { files: base({ without: ["getByName"] }) });
  assert.deepEqual(collectVaultIdSources(removed).problems, [
    "NAMESPACE_MEMBERS classifies `getByName`, which `DurableObjectNamespace` no longer declares",
  ]);
});

test("an environment that does not bind the vault as a namespace of its class is refused", () => {
  const unbound = gatewayCheckout(after, { files: base({ env: "  VAULT_STORE?: string;" }) });
  const { problems, violations } = collectVaultIdSources(unbound);
  assert.deepEqual(violations, []);
  assert.deepEqual(problems, [
    "src/types.ts: `Env.VAULT_STORE` is the vault's binding, and the rail reads it as a Durable Object namespace of the vault's class, " +
      "`DurableObjectNamespace<CredentialVault>`; it found `string`",
  ]);
});

test("the shipped tree makes every vault id by name, and the table classifies every member workers-types declares", () => {
  const { violations, problems, unread, files } = collectVaultIdSources(REPO_ROOT);
  assert.deepEqual({ violations, problems, unread }, { violations: [], problems: [], unread: [] });
  assert.ok(files > 0, "the rail read no file of the gateway's code");
  assert.deepEqual(Object.values(NAMESPACE_MEMBERS).filter((kind) => kind === "nameless").length, 2);
});
