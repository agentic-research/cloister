// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the gateway's Worker keeps for several requests to wait for is kept in
// one place (ADR-0006, amended 2026-12-31).
//
// The runtime cancels what a request started once its client leaves, and a
// promise of it then comes to nothing: nobody who waits for it is told. So a
// promise that one request makes and others wait for is a `SharedAsk`'s
// (src/manifest/backends/shared-ask.ts), which has the runtime see it through
// and lets nobody wait for it without end, and the gateway's Worker keeps none
// anywhere else.
//
// A Durable Object keeps its own: what an object starts runs on when the caller
// of the RPC that had it start goes away, which
// lint/test/workerd-caller-departure.test.mjs holds the pinned workerd to. So
// does the harness shim, a program Node runs, which cancels nothing of a
// request's when its client leaves.
//
// Each file of the gateway's code is read through its program
// (lint/lib/gateway-program.mjs). What outlives a request is a variable outside
// every function and a property of a class, and TypeScript's checker says
// whether what its type admits holds a promise, at any depth: a value with a
// `then`, which is what `await` waits for. A function holds none, since each
// call of it makes its own. What a variable that only a closure reaches keeps
// is not read, nor what a type that says nothing of its value (`unknown`) may
// hold.
//
// Run with: node --test lint/test/kept-promises.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { gatewayCode, isGatewayPath, relativePath } from "../lib/gateway-program.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The harness shim's directory: a program of Node's, among the gateway's code. */
const SHIM = "src/harness-shim/";

/** Whether a class or function of the gateway's code declares `symbol`. */
const isOwn = (symbol, root) =>
  symbol?.declarations?.some((declared) => {
    const source = declared.getSourceFile();
    return ts.isClassLike(declared) && !source.isDeclarationFile && isGatewayPath(relativePath(root, source.fileName));
  }) ?? false;

/** Whether a value of `type` may be a promise or hold one. A class of the gateway's code is read where it is declared. */
function holdsPromise(type, checker, root, met = new Set()) {
  if (met.has(type)) return false;
  met.add(type);
  const holds = (each) => holdsPromise(each, checker, root, met);
  if (type.isUnionOrIntersection()) return type.types.some(holds);
  if ((type.flags & ts.TypeFlags.Object) === 0) return false;
  if (checker.getPropertyOfType(type, "then") !== undefined) return true;
  if (type.getCallSignatures().length > 0) return false;
  if (checker.getTypeArguments(type).some(holds)) return true;
  if (isOwn(type.getSymbol(), root)) return false;
  return checker.getPropertiesOfType(type).some((property) => holds(checker.getTypeOfSymbol(property)));
}

/** Whether `type` is of the platform's class `DurableObject`, or of one that extends it. */
function isDurableObject(type, root) {
  const symbol = type.getSymbol();
  if (symbol?.getName() === "DurableObject" && !isOwn(symbol, root)) return true;
  return (type.getBaseTypes() ?? []).some((base) => isDurableObject(base, root));
}

/** The class that has the property `node` declares, in its body or as a parameter of its constructor, or null when `node` declares none. */
function classOf(node) {
  if (ts.isPropertyDeclaration(node)) return node.parent;
  return ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent) ? node.parent.parent : null;
}

/**
 * Where the gateway's code in the checkout at `root` keeps what may hold a
 * promise for longer than a request, each as `<file> <name>`, or
 * `<file> <class>.<name>`: in a Durable Object, and in the Worker. And each
 * script there its program does not hold.
 */
function keptPromises(root) {
  const { checker, files, unread } = gatewayCode(root);
  const byObject = [];
  const byWorker = [];
  for (const { rel, sourceFile } of files.filter(({ rel }) => !rel.startsWith(SHIM))) {
    const visit = (node, inFunction) => {
      const owner = classOf(node);
      const isVariable = !inFunction && (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name);
      if ((owner !== null || isVariable) && holdsPromise(checker.getTypeAtLocation(node), checker, root)) {
        const isStatic = (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static) !== 0;
        const objects = owner !== null && !isStatic && isDurableObject(checker.getTypeAtLocation(owner), root);
        (objects ? byObject : byWorker).push(`${rel} ${owner === null ? "" : `${owner.name?.text ?? "class"}.`}${node.name.getText()}`);
      }
      ts.forEachChild(node, (child) => visit(child, inFunction || ts.isFunctionLike(node)));
    };
    visit(sourceFile, false);
  }
  return { byObject, byWorker, unread };
}

test("the tree passes: the gateway's Worker keeps a promise between requests in SharedAsk alone", () => {
  assert.deepEqual(keptPromises(ROOT), {
    byObject: ["src/vault-store.ts CredentialVault.kekPromise"],
    byWorker: ["src/manifest/backends/shared-ask.ts SharedAsk.begun"],
    unread: [],
  });
});

test("a promise kept for longer than a request is found, however it is held, and nothing else is", () => {
  const root = gatewayCheckout(after, {
    files: {
      "src/keeps.ts": lines(
        "export let variable: Promise<string> | null = null;",
        "export const { taken, nested: [first] } = { taken: Promise.resolve(1), nested: [Promise.resolve(2)] };",
        "export const inMap = new Map<string, Promise<string>>();",
        "export const inObject = { open: false, listing: { begun: null as Promise<string> | null } };",
        "interface Held { readonly at: number; readonly outcome: PromiseLike<string> }",
        "export class Keeps {",
        "  private begun: Held | null = null;",
        "  static readonly all: Held[] = [];",
        "  #hidden?: Promise<void>;",
        "  constructor(readonly given: Promise<void>, passed: Promise<void>) { void passed; void this.#hidden; void this.begun; }",
        "}",
        "export const Expression = class { kept?: Promise<void>; };",
        "export const made = new (class { kept?: Promise<void>; })();",
      ),
      "src/keeps-none.ts": lines(
        'import { Keeps } from "./keeps.ts";',
        'export const ask = async () => "an answer";',
        "export const asks = new Map<string, () => Promise<string>>([[ask.name, ask]]);",
        "export class Asks {",
        "  readonly how: (name: string) => Promise<string> = ask;",
        "  readonly keeper = new Keeps(Promise.resolve());",
        "  next: Asks | null = null;",
        "  async outcome(): Promise<string> { const answer: Promise<string> = ask(); return answer; }",
        "}",
      ),
      "src/workers.d.ts": lines('declare module "cloudflare:workers" { export abstract class DurableObject<E = unknown> { protected env: E; } }'),
      "src/objects.ts": lines(
        'import { DurableObject } from "cloudflare:workers";',
        "export class Vault extends DurableObject { key: Promise<string> | null = null; static all: Promise<string>[] = []; }",
        "export class Tenant extends Vault { again?: Promise<void>; }",
      ),
      "src/no-objects.ts": lines("class DurableObject {}", "export class Named extends DurableObject { key?: Promise<string>; }"),
      "src/harness-shim/signer.ts": lines("export const keys = new WeakMap<object, Promise<string>>();"),
      "vault/src/keeps.ts": lines("export let key: Promise<string> | undefined;"),
      "vault/src/__tests__/unit.test.ts": lines("export let key: Promise<string> | undefined;"),
      "src/module.mts": lines("export let key: Promise<string> | undefined;"),
    },
  });
  const { byObject, byWorker, unread } = keptPromises(root);
  assert.deepEqual({ byObject: byObject.sort(), byWorker: byWorker.sort(), unread }, {
    byObject: ["src/objects.ts Tenant.again", "src/objects.ts Vault.key"],
    byWorker: [
      ...["Keeps.#hidden", "Keeps.all", "Keeps.begun", "Keeps.given", "class.kept", "class.kept", "first", "inMap", "inObject", "taken", "variable"].map((name) => `src/keeps.ts ${name}`),
      "src/no-objects.ts Named.key",
      "src/objects.ts Vault.all",
      "vault/src/keeps.ts key",
    ],
    unread: ["src/module.mts"],
  });
});
