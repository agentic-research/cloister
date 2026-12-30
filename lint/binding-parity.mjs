#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:binding-parity — a binding the gateway's code reads is declared on BOTH
// deployment paths, as the kind the code reads it as (cloister-9aeb3f).
//
// CLAUDE.md says config.capnp and wrangler.toml "must stay in sync"; ADR-0001
// recorded it as a known weakness ("kept in sync manually — two sources of
// truth for bindings"). Nothing enforced it, and it had drifted: six bindings
// existed in wrangler.toml, were READ in src/, and were absent from
// config.capnp — including INTERLACE_ROOT_PUBKEY, the lease-gate authority.
//
// The consequence was not an auth bypass (ADR-0053 fails closed on absent
// authority) but a testability hole: the lease gate and receipt signing
// could not be exercised under workerd at all, so
// `task serve:local` and `task smoke` structurally could not cover the
// surface the threat model treats as the contract.
//
// ── What this checks ──────────────────────────────────────────────────────
//
// What the code reads is read by TypeScript's checker (lint/lib/env-reads.mjs,
// ADR-0090 §8, amended 2026-12-09): every read, in src/ and vault/src/, of a
// property `CoreEnv` or `Env` declares, with the kind of value the property's
// type is (a text, a Durable Object namespace, a service). It took the names
// from the text by a pattern until then, which counted a name written in a
// comment and missed every read through a value that had lost those types.
// Such a value is refused, except in `bindingNamed` (src/core-env.ts), the one
// reader of a binding whose name the code computes.
//
// Every name read must be declared on both paths, as the kind it is read as,
// or carry a declared asymmetry, which holds only while the code reads the
// name and one path declares it, as that kind. A name declared on neither is
// refused too: no deployment can set it, and code reading it reads nothing
// wherever it runs. The names of dev mode are the exception, and the only one:
// no shipped configuration declares them, and only a dev run supplies them
// (`isDevModeName`). Each path is read from what it deploys, by its parser:
//
//   - workerd: the config the gateway's host serves, gateway/config.capnp,
//     which `cloister cluster generate` renders from config.capnp, the
//     template, and cluster.toml (ADR-0090 §2), evaluated by capnp with the
//     code a build of this checkout writes (`evalGatewayConfig`, ADR-0090
//     §8). The bindings are the gateway's Worker's: those the template
//     declares, one for each connection and input (ADR-0075 §14), and the
//     three the render writes (ADR-0090 §6). It reads the file as committed,
//     which is what the image serves (`cluster:emit:check-drift` holds it to
//     what cluster.toml renders).
//   - Cloudflare: wrangler.toml, parsed: its [vars], [durable_objects] and
//     [[services]], at the top and in each [env.*]. A secret the code reads by
//     name (SECRET_BINDINGS, src/core-env.ts) is in none of them: a deployment
//     gives it with `wrangler secret put`, and a deploy replaces it with a
//     [vars] entry of its name (ADR-0090 §5, amended 2026-12-29).
//
// A name the code computes (a backend's binding or URL var, the actor's public
// key, a tenant's binding) is read through `bindingNamed`, so it is not one of
// these reads. The declaration gives those names: each field that holds one is
// typed `BindingName<K, P>` (src/core-env.ts), `K` the kind its reader takes and
// `P` the deployment paths that bind it, and lint/lib/env-reads.mjs refuses a
// name that reaches a reader from anywhere else. So the names are read from the
// declarations, gateway/gateway.json, as the gateway's type reads them, and
// each is held on each path its field's type names, as its kind, in every
// cluster directory: this checkout's, on both paths, and each recipe's, on
// workerd where its cluster.toml renders a config (a recipe ships no
// wrangler.toml). A field the declaration leaves out names nothing a path can
// bind, so it is refused on those paths, unless its type admits it (`| ""`):
// its reader takes no name as the binding unset (ADR-0090 §8, amended
// 2026-12-09).
//
// The converse holds as well (`unreadBindingViolations`, amended a third
// time): each binding a path declares, in every cluster directory, is one the
// code reads by name, or one the directory's declaration names in a field
// whose type names that path. Any other is refused. Nothing reads it, so a
// value a deployment gives it changes nothing, and the name a reader takes is
// another. One more is read: on workerd, the variable the gateway's host
// names as the vault's key, in a literal `env://NAME` key source, which the
// render binds and the vault reads by the name the source gives
// (`keySourceVariable`, ADR-0090 §5, amended 2026-12-20).
//
// A Durable Object binding binds one class (`namespaceClassViolations`, ADR-0090
// §8, amended 2026-12-21, a second time). Each path names it by the name the
// module that path runs exports it under: wrangler.toml's `main`, and on
// workerd WORKER_ENTRY, which the image's build bundles into the gateway's
// Worker's first module. The rail follows that name through the module's
// exports to the class's declaration, so two names are one class only where
// they reach one declaration. Where the code's type writes the class
// (`DurableObjectNamespace<TrustStore>`), each path binds that class: the
// code's stubs are typed by it, and lint:vault-id-source reads a namespace of
// another class than the vault's as no way to the vault. Where it writes none,
// the paths of a directory that all declare the binding bind one class.
//
// Exit 0 clean, 1 on violations, 2 when a path or the code cannot be read.

import { readFileSync, existsSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { GATEWAY_BINDINGS, GATEWAY_CONFIG_FILE, WORKER_ENTRY, WORKER_MODULE, keySourceVariable } from "../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_DIRECTORY, GATEWAY_FILES, GATEWAY_WORKER, gatewayHost } from "../cli/lib/cluster/gateway-host.mjs";
import { parseTomlToCluster } from "../cli/lib/cluster/toml-to-cluster.mjs";
import { SECRET_BINDINGS } from "../src/core-env.ts";
import { clusterDirectories } from "./lib/clusters.mjs";
import { COMPUTED_READER, CONFIGURED_READS, NAME_TYPES, envReads } from "./lib/env-reads.mjs";
import { evalGatewayConfig } from "./lib/workerd-config.mjs";
import { isDevInput, MODE } from "./no-dev-mode.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Whether `name` is one of dev mode's (ADR-0042, ADR-0053): CLOISTER_MODE,
 * which turns it on, or one of its inputs, DEV_*, as lint:no-dev-mode reads
 * them. The code reads them, and no deployment path declares them: a dev run
 * supplies them (`cloister run`, which names `wrangler dev` a file of the
 * run's own, cli/lib/harness/launch.mjs), and lint:no-dev-mode keeps
 * every configuration this repository ships from turning dev mode on. Unset,
 * they read as a deployment.
 */
export const isDevModeName = (name) => name === MODE || isDevInput(name);

/**
 * Bindings that legitimately exist on ONE path only, with the reason.
 *
 * These are differences in binding MECHANISM, not missing bindings: workerd
 * wires in-process peers as service bindings, while the CF path reaches the
 * same peer over HTTP via a `*_URL` var. They are declared rather than
 * suppressed — the exemption is explicit, reasoned, and greppable, matching
 * the `lint-allow-*` convention used elsewhere in this tree. Each holds only
 * while the code reads the name, one path declares it, and, where the code's
 * type names a kind, declares it as that kind: an entry that stops holding is
 * refused, so the list carries none that is stale.
 */
export const DECLARED_ASYMMETRY = {
  KEK_HELPER:    "workerd-only: the key helper is a program of the operator's machine (ADR-0014 / ADR-0019), which a Worker on Cloudflare cannot reach; there the vault's key is the secret an env:// VAULT_KEK_SOURCE names",
  // The five the render writes onto the gateway's Worker (ADR-0090 §2, §6,
  // ADR-0075 §18). Only the workerd entry, src/index.ts, reads the first
  // three (renderedDeclaration, src/gateway.ts). The Cloudflare entry,
  // src/cloudflare.ts, builds gateway/gateway.json into the Worker with its
  // code, so a template's digest has nothing to be compared with there.
  [GATEWAY_BINDINGS.declaration]: "workerd-only: the gateway's declaration, which `cloister cluster generate` embeds in the config it renders (ADR-0090 §2); the Cloudflare entry imports gateway/gateway.json instead",
  [GATEWAY_BINDINGS.rendered]: "workerd-only: the digest of the template the config was rendered from, which the workerd entry compares with its code's (ADR-0090 §6); the Cloudflare entry is built with its declaration, and compares nothing",
  [GATEWAY_BINDINGS.built]: "workerd-only: the digest of the template the image's code was built from, written by the render from code.capnp (ADR-0090 §6); the Cloudflare entry is built with its declaration, and compares nothing",
  [GATEWAY_BINDINGS.authorities]: "workerd-only: the authority the gateway's host dials each binding at, which every placement sets from the addresses it gives workerd (ADR-0075 §18); a Cloudflare service binding is dialled at no address, so a request through one is addressed to localhost",
  [GATEWAY_BINDINGS.names]: "workerd-only: the name the gateway's host has on its placement's network, which every placement that starts it sets (ADR-0075 §18); Cloudflare gives a Worker no name on a network, and the public one is ALLOWED_HOSTS's",
  // Inverse direction from those above: CF-only, not workerd-only.
  NOTME_RECEIPTS: "wrangler-path-only: an RPC entrypoint binding (notme's ReceiptSigner, ADR-014). Same mechanism as NOTME_JWT below. `task dev` reaches it; `task serve:local` (raw workerd) falls back to RECEIPT_SIGNING_KEY, the Phase-1 env path",
  NOTME_JWT:     "wrangler-path-only: an RPC entrypoint binding (notme's JwtSigner, ADR-015). Under workerd, NOTME is a binding to an external service, the gateway's connection to notme over HTTP (ADR-0075 §14), and an RPC entrypoint binds only to a Worker in the same process, so `task serve:local` has no delegated signing. `task dev` DOES — wrangler's dev registry wires named entrypoints between separately-running `wrangler dev` sessions. VERIFIED, after this comment first claimed CF-only and was wrong: with notme's worker running, cloister's dev session prints `env.NOTME_JWT (notme-bot#JwtSigner) Worker local [connected]`",
};

/** The kind of value each member of workerd's `Worker.Binding` this rail reads gives the code. */
const WORKERD_KINDS = Object.freeze({
  text: "text",
  fromEnvironment: "text",
  json: "json",
  durableObjectNamespace: "namespace",
  service: "service",
});

/** The file each deployment path (`DeploymentPath`, src/core-env.ts) is read from, in a cluster directory. */
export const PATH_FILES = Object.freeze({ workerd: GATEWAY_CONFIG_FILE, cloudflare: "wrangler.toml" });

/** The declaration in a cluster directory, gateway/gateway.json, the gateway reads (ADR-0090 §2). */
const DECLARATION_FILE = `${GATEWAY_DIRECTORY}/${GATEWAY_FILES.declaration}`;

/**
 * Every binding on the workerd path, with its kind: the bindings of the
 * gateway's Worker in the config the gateway's host serves,
 * gateway/config.capnp, evaluated (ADR-0090 §2, §8). That is the template's,
 * one for each connection a Worker of the config reads and each input that
 * runs in no bundle (ADR-0075 §14), and the five the render writes onto the
 * gateway's Worker (GATEWAY_BINDINGS).
 *
 * A binding's kind is the member of workerd's `Worker.Binding` it sets, read
 * through WORKERD_KINDS; a member the rail does not read keeps its own name,
 * which no read's kind is, so the rail refuses a read of it rather than guess.
 *
 * The file is read as committed, which is what the gateway's image serves.
 * `cluster:emit:check-drift` holds it to what cluster.toml renders, so a
 * binding the template declares and this file lacks is one the gateway does
 * not have until `cloister cluster generate` writes the file again.
 *
 * Throws when the file is missing, and when it declares no Worker of the
 * gateway's name, or two: without the one, the workerd path's bindings are
 * not known, and parity would be checked against a guess.
 *
 * @param {string} [root] the checkout, whose build the config's code is
 * @param {string} [directory] the cluster directory, relative to `root`: the checkout's own, or a recipe's
 * @returns {Map<string, string>} each binding's name, and its kind
 */
export function bindingsOnWorkerd(root = ROOT, directory = ".") {
  return workerdPath(root, directory).bindings;
}

/**
 * Where a path's Durable Object binding names its class: the name the module
 * that path runs exports the class under; that module, a path in the
 * checkout, or null with the reason the rail cannot say which it is; the
 * Worker that defines the class, where the binding names another (workerd's
 * `serviceName`, wrangler's `script_name`); and the file, and the scope in
 * it, that declares the binding.
 *
 * @typedef {{ name: string | null, entry: string | null, noEntry: string | null, elsewhere: string | null, where: string }} NamedClass
 */

/**
 * The workerd path of the cluster directory `directory`: each binding's kind
 * (`bindingsOnWorkerd`), and the class each Durable Object binding names. The
 * gateway's Worker exports a class from its first module, and the image's
 * build bundles that module, WORKER_MODULE, from WORKER_ENTRY.
 *
 * @returns {{ bindings: Map<string, string>, classes: Map<string, NamedClass[]> }}
 */
function workerdPath(root, directory) {
  const name = posix.join(directory, GATEWAY_CONFIG_FILE);
  const file = resolve(root, name);
  if (!existsSync(file)) {
    throw new Error(
      `lint-binding-parity: ${name} not found. It is the workerd config the gateway's host serves, which ` +
      `\`cloister cluster generate\` renders from cluster.toml and config.capnp (ADR-0090 §2); without it the workerd path's bindings are not known`,
    );
  }
  const gateway = (evalGatewayConfig(file, root).services ?? []).filter((service) => service.name === GATEWAY_WORKER && service.worker);
  if (gateway.length !== 1) {
    throw new Error(`lint-binding-parity: ${name} declares ${gateway.length} Worker services named "${GATEWAY_WORKER}", the gateway's, and the rail reads the bindings of one`);
  }
  const { bindings: declared = [], modules = [] } = gateway[0].worker;
  const [first] = modules;
  const runs = first?.name === WORKER_MODULE.name && typeof first.esModule === "string";
  const noEntry = runs
    ? null
    : `the gateway's Worker in ${name} runs ${first === undefined ? "no module" : `the module "${first.name}"`} first, ` +
      `not the ES module "${WORKER_MODULE.name}", which the image's build bundles from ${WORKER_ENTRY}`;
  const bindings = new Map();
  const classes = new Map();
  for (const binding of declared) {
    const member = Object.keys(binding).find((key) => key !== "name") ?? "nothing";
    bindings.set(binding.name, Object.hasOwn(WORKERD_KINDS, member) ? WORKERD_KINDS[member] : member);
    if (member !== "durableObjectNamespace") continue;
    const { className, serviceName } = binding.durableObjectNamespace ?? {};
    classes.set(binding.name, [{
      name: typeof className === "string" ? className : null,
      entry: runs ? WORKER_ENTRY : null,
      noEntry,
      elsewhere: typeof serviceName === "string" ? serviceName : null,
      where: name,
    }]);
  }
  return { bindings, classes };
}

/**
 * Every binding on the Cloudflare path, with its kind: what wrangler.toml
 * declares in [vars] (a string is a text, any other value json), in
 * [durable_objects] (a namespace) and in [[services]] (a service), at the top
 * and in each [env.*].
 *
 * PARSED, not regexed. The first attempt matched `name = "X"` line-anchored
 * and silently missed every Durable Object binding, because wrangler declares
 * them as INLINE tables:
 *
 *   bindings = [ { name = "BEAD_STORE", class_name = "BeadStore" }, ... ]
 *
 * The rail then reported four false violations — a lint that invents findings
 * is worse than no lint, since the fix for a phantom is to weaken the rail.
 * TOML has a parser; use it.
 *
 * A binding wrangler.toml declares anywhere else is not read, so a read of one
 * is reported missing from this path, never matched by a guess. Throws when
 * two of the scopes declare one name as two kinds.
 *
 * @returns {Map<string, string>} each binding's name, and its kind
 */
export function bindingsInWrangler(root = ROOT) {
  return wranglerPath(root).bindings;
}

/**
 * The Cloudflare path: each binding's kind (`bindingsInWrangler`), and the
 * class each Durable Object binding names, in each scope that declares it. A
 * scope's class is one its `main` exports, and an [env.*] scope that names no
 * `main` takes the top's, as wrangler does.
 *
 * @returns {{ bindings: Map<string, string>, classes: Map<string, NamedClass[]> }}
 */
function wranglerPath(root) {
  const doc = parseToml(readFileSync(resolve(root, "wrangler.toml"), "utf8"));
  const bindings = new Map();
  const classes = new Map();
  const add = (name, kind) => {
    if (typeof name !== "string") return;
    const before = bindings.get(name);
    if (before !== undefined && before !== kind) throw new Error(`lint-binding-parity: wrangler.toml declares ${name} as ${before} and as ${kind}`);
    bindings.set(name, kind);
  };
  const addFrom = (scope, where, main) => {
    if (!scope || typeof scope !== "object") return;
    for (const [name, value] of Object.entries(scope.vars ?? {})) add(name, typeof value === "string" ? "text" : "json");
    for (const row of scope.durable_objects?.bindings ?? []) {
      add(row?.name, "namespace");
      if (typeof row?.name !== "string") continue;
      const entry = typeof main === "string" ? main : null;
      const named = classes.get(row.name) ?? classes.set(row.name, []).get(row.name);
      named.push({
        name: typeof row.class_name === "string" ? row.class_name : null,
        entry,
        noEntry: entry === null ? `${where} names no \`main\`, the module that exports it` : null,
        elsewhere: typeof row.script_name === "string" ? row.script_name : null,
        where,
      });
    }
    for (const row of scope.services ?? []) add(row?.binding, "service");
  };
  addFrom(doc, "wrangler.toml", doc.main);
  for (const [name, envScope] of Object.entries(doc.env ?? {})) addFrom(envScope, `wrangler.toml [env.${name}]`, envScope?.main ?? doc.main);
  return { bindings, classes };
}

/**
 * The cluster directories of the checkout at `root`, each with the deployment
 * paths it has (PATH_FILES): this checkout's, on workerd (the config its
 * cluster.toml renders) and on Cloudflare (wrangler.toml), and each recipe's,
 * on workerd where its cluster.toml renders a config, as it does for a
 * cluster whose gateway runs in a bundle. A recipe ships no wrangler.toml, so
 * no Cloudflare path.
 *
 * @returns {{ directory: string, paths: { path: string, file: string, bindings: Map<string, string>, classes: Map<string, NamedClass[]> }[] }[]}
 */
export function directoryPaths(root = ROOT) {
  const own = {
    directory: ".",
    paths: [
      { path: "workerd", file: PATH_FILES.workerd, ...workerdPath(root, ".") },
      { path: "cloudflare", file: PATH_FILES.cloudflare, ...wranglerPath(root) },
    ],
  };
  return clusterDirectories(root).map((directory) => {
    if (directory === ".") return own;
    const file = posix.join(directory, PATH_FILES.workerd);
    return { directory, paths: existsSync(resolve(root, file)) ? [{ path: "workerd", file, ...workerdPath(root, directory) }] : [] };
  });
}

/**
 * What the declaration of the cluster directory `directory` names
 * (`declaredNames`), and the file it is read from; null for a directory with
 * no declaration and no path. Throws for one with a path and no declaration.
 */
function namesGiven(root, directory, paths, declaredNames) {
  const file = posix.join(directory, DECLARATION_FILE);
  if (!existsSync(resolve(root, file))) {
    if (paths.length === 0) return null;
    throw new Error(`lint-binding-parity: ${file} not found. It is the declaration the gateway reads (ADR-0090 §2), which names the bindings ${paths.map((p) => p.file).join(" and ")} must declare`);
  }
  return { file, given: declaredNames(JSON.parse(readFileSync(resolve(root, file), "utf8")), file) };
}

/**
 * What each cluster directory's declaration names, held on each of its paths
 * that the name's field's type names, as the kind its reader takes. A secret
 * is held as each secret is (`secretProblem`). A name given at several places
 * is reported once, at the first.
 *
 * @param {string} root
 * @param {ReturnType<typeof directoryPaths>} directories
 * @param {(value: unknown, file: string) => import("./lib/env-reads.mjs").DeclaredName[]} declaredNames
 * @returns {{ violations: { name: string, problem: string }[], held: number }} `held` counts each
 *   name once on each path's file that has it as its kind asks
 */
export function declaredNameViolations(root, directories, declaredNames) {
  const violations = [];
  const held = new Set();
  for (const { directory, paths } of directories) {
    const declared = namesGiven(root, directory, paths, declaredNames);
    if (declared === null) continue;
    const { file } = declared;
    const found = new Map();
    for (const given of declared.given) {
      const unread = given.paths.filter((p) => !Object.hasOwn(PATH_FILES, p));
      if (unread.length > 0) {
        throw new Error(`lint-binding-parity: ${given.field} names the deployment path ${unread.join(", ")}, which the rail reads from no file (PATH_FILES)`);
      }
      for (const path of paths) {
        if (!given.paths.includes(path.path)) continue;
        let problem;
        if (given.name === "") {
          if (given.leftOut) continue;
          problem = `gives ${given.field} no name, which ${path.path} reads as a ${given.kind}: ${path.file} can bind none, so its reader there reads nothing, ` +
            `and its type does not admit leaving it out (\`| ""\`)`;
        } else if (given.kind === "secret") {
          const wrong = secretProblem(path, given.name);
          if (wrong === null) {
            held.add(`${path.file}\0${given.name}`);
            continue;
          }
          problem = `names ${given.name} as ${given.field}, a secret, and it is ${wrong}`;
        } else if (!path.bindings.has(given.name)) {
          problem = `names ${given.name} as ${given.field}, which ${path.path} reads as a ${given.kind}, and ${path.file} declares no binding of that name`;
        } else if (path.bindings.get(given.name) !== given.kind) {
          problem = `names ${given.name} as ${given.field}, which ${path.path} reads as a ${given.kind}, and ${path.file} declares it as ${path.bindings.get(given.name)}`;
        } else {
          held.add(`${path.file}\0${given.name}`);
          continue;
        }
        const at = found.get(problem) ?? found.set(problem, []).get(problem);
        at.push(given.at);
      }
    }
    for (const [problem, at] of found) {
      violations.push({ name: `${file} at ${at[0]}${at.length > 1 ? ` and ${at.length - 1} more` : ""}`, problem });
    }
  }
  return { violations, held: held.size };
}

/**
 * The variable each cluster directory's gateway host names as the vault's
 * key, by directory: NAME, where the host declares its key source as the
 * literal `env://NAME` (`keySourceVariable`). The render binds it on the
 * workerd path, and the vault reads it by the name the key source gives
 * (`ConfiguredName`), so the code reads no binding of its name (ADR-0090 §5,
 * amended 2026-12-20). A directory whose host names none is left out.
 *
 * @param {string} root
 * @param {ReturnType<typeof directoryPaths>} directories
 * @returns {Promise<Map<string, string>>}
 */
export async function keyVariables(root, directories) {
  const out = new Map();
  for (const { directory, paths } of directories) {
    if (!paths.some((p) => p.path === "workerd")) continue;
    const cluster = await parseTomlToCluster(readFileSync(resolve(root, posix.join(directory, "cluster.toml")), "utf8"));
    const name = keySourceVariable(gatewayHost(cluster));
    if (name !== null) out.set(directory, name);
  }
  return out;
}

/**
 * Each binding each cluster directory's paths declare that no code reads by
 * name, the directory's declaration names in no field whose type names that
 * path (ADR-0090 §8, amended a third time), and, on workerd, is not the text
 * the vault reads its key from (`keyVariables`). A name a field gives for
 * another path alone is no reason to declare it on this one: a backend's URL
 * var bound under workerd is refused there.
 *
 * @param {string} root
 * @param {ReturnType<typeof directoryPaths>} directories
 * @param {ReadonlyMap<string, unknown>} reads the names the code reads by name (`envReads`)
 * @param {(value: unknown, file: string) => import("./lib/env-reads.mjs").DeclaredName[]} declaredNames
 * @param {ReadonlyMap<string, string>} [keys] the vault's key variable of each directory (`keyVariables`)
 * @returns {{ violations: { name: string, problem: string }[], held: number }} `held` counts each
 *   binding on each path's file that is read by name or named
 */
export function unreadBindingViolations(root, directories, reads, declaredNames, keys = new Map()) {
  const violations = [];
  let held = 0;
  for (const { directory, paths } of directories) {
    const declared = namesGiven(root, directory, paths, declaredNames);
    for (const path of paths) {
      const named = new Set((declared?.given ?? []).filter((g) => g.name !== "" && g.paths.includes(path.path)).map((g) => g.name));
      for (const name of [...path.bindings.keys()].sort()) {
        const key = path.path === "workerd" && keys.get(directory) === name && path.bindings.get(name) === "text";
        if (reads.has(name) || named.has(name) || key) {
          held += 1;
          continue;
        }
        violations.push({
          name: `${name} in ${path.file}`,
          problem: `is a binding the ${path.path} path declares, which no code reads by name and ${declared.file} names in no field that path binds, ` +
            `so nothing reads it: a value given to it changes nothing. Remove it, or name it where its reader takes it`,
        });
      }
    }
  }
  return { violations, held };
}

/** Where a name is read, as a violation says it: its first read, and how many more there are. */
const readAt = (at) => `read at ${at[0]}${at.length > 1 ? ` and ${at.length - 1} more` : ""}`;

/** The class a binding binds, as a violation names it: the class, where it is declared, and the name its module exports it under, where that is another. */
const boundClass = (bound) =>
  `the class ${bound.class.name} (${bound.class.at})${bound.name === bound.class.name ? "" : `, which ${bound.entry} exports as ${bound.name}`}`;

/**
 * The class `named` names, followed to its declaration (`exportedClass`), or
 * why the rail cannot follow it: it names none, or a class of another Worker,
 * or its path's module is not known, or that module exports no class of that
 * name.
 *
 * @param {NamedClass} named
 * @param {ReturnType<typeof envReads>["exportedClass"]} exportedClass
 */
function followClass(named, exportedClass) {
  if (named.name === null) return { problem: "is a Durable Object binding that names no class" };
  if (named.elsewhere !== null) {
    return { problem: `binds the class ${named.name} of the Worker ${named.elsewhere}, which the rail does not read: it follows a class through the module this Worker runs` };
  }
  if (named.entry === null) return { problem: `binds the class ${named.name}, and ${named.noEntry}` };
  const followed = exportedClass(named.entry, named.name);
  return followed.problem === undefined ? followed : { problem: `binds the class ${named.name}, and ${followed.problem}` };
}

/**
 * Each Durable Object binding that binds another class than it should (ADR-0090
 * §8, amended 2026-12-21, a second time). A path names a binding's class by the
 * name the module it runs exports the class under (NamedClass), which the rail
 * follows to the class's declaration, so two names are one class only where
 * they reach one declaration.
 *
 * Where the code's type writes the class (`DurableObjectNamespace<TrustStore>`),
 * each path that declares the binding binds that class, in every cluster
 * directory: the code's stubs are typed by it, and lint:vault-id-source reads a
 * namespace of another class than the vault's as no way to the vault. A type
 * that writes no one class is refused, since there is no class to hold a path
 * to. Where the type writes none, or no code reads the binding by name (a
 * durableObject backend's, which its declaration names), a binding every path
 * of a directory declares binds one class on all of them. A class the rail
 * compares and cannot follow is refused.
 *
 * @param {ReturnType<typeof directoryPaths>} directories
 * @param {ReturnType<typeof envReads>["reads"]} reads
 * @param {ReturnType<typeof envReads>["exportedClass"]} exportedClass
 * @returns {{ violations: { name: string, problem: string }[], held: number }} `held` counts each
 *   binding on each path, and in each scope of it, whose class is the one it should be
 */
export function namespaceClassViolations(directories, reads, exportedClass) {
  const violations = [];
  let held = 0;
  for (const [name, { kind, class: written, at }] of [...reads].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (kind !== "namespace" || written === null || written.id !== null) continue;
    violations.push({
      name,
      problem: `${readAt(at)} as a Durable Object namespace of \`${written.name}\`, which is no class: ` +
        "a binding's type writes the class each path binds, or none",
    });
  }
  for (const { paths } of directories) {
    for (const name of [...new Set(paths.flatMap((path) => [...path.classes.keys()]))].sort()) {
      const read = reads.get(name);
      const written = read?.kind === "namespace" ? read.class : null;
      if (written === null ? !(paths.length > 1 && paths.every((path) => path.classes.has(name))) : written.id === null) continue;
      const named = paths.flatMap((path) => path.classes.get(name) ?? []);
      const bound = [];
      for (const each of named) {
        const followed = followClass(each, exportedClass);
        if (followed.problem !== undefined) violations.push({ name: `${name} in ${each.where}`, problem: followed.problem });
        else bound.push({ ...each, class: followed.class });
      }
      if (written !== null) {
        for (const each of bound) {
          if (each.class.id === written.id) {
            held += 1;
            continue;
          }
          violations.push({
            name: `${name} in ${each.where}`,
            problem: `binds ${boundClass(each)}, and the code reads it as a namespace of the class ${written.name} (${written.at}), ${readAt(read.at)}`,
          });
        }
      } else if (bound.length === named.length) {
        if (new Set(bound.map((each) => each.class.id)).size === 1) held += bound.length;
        else violations.push({ name, problem: `binds ${bound.map((each) => `${boundClass(each)} in ${each.where}`).join(", and ")}: a binding binds one class on every path` });
      }
    }
  }
  return { violations, held };
}

/**
 * What is wrong with how `path` declares the secret `name`, or null (ADR-0090
 * §5, amended 2026-12-29). The workerd path binds it as a text, from its
 * host's environment. The Cloudflare path has no entry of its name: a
 * deployment gives a secret with `wrangler secret put`, and a deploy replaces
 * it with a [vars] entry of its name.
 */
function secretProblem(path, name) {
  const kind = path.bindings.get(name);
  if (path.path !== "cloudflare") {
    if (kind === undefined) return `missing from ${path.file}`;
    return kind === "text" ? null : `declared as ${kind} in ${path.file}, where a secret is a text`;
  }
  return kind === undefined ? null : (
    `declared in ${path.file}: a deploy replaces the secret of that name with the entry, an empty one too. ` +
    "Remove the entry, and give the secret with `wrangler secret put`"
  );
}

/**
 * Every violation in the checkout at `root`, whose one-sided bindings are
 * `asymmetry`'s keys and whose secrets are `secrets`, but for a binding
 * nothing reads, which `unreadBindingViolations` reports.
 *
 * @returns {{ name: string, problem: string }[]} `name` is a binding's name;
 *   for a value of the environment's types that loses them, or a name that
 *   comes from somewhere other than a declaration, its `file:line`; and for a
 *   name a declaration gives, the declaration and the place in it
 */
export function findViolations(root = ROOT, asymmetry = DECLARED_ASYMMETRY, secrets = SECRET_BINDINGS) {
  const { reads, erasures, names, declaredNames, exportedClass } = envReads(root);
  const directories = directoryPaths(root);
  const own = directories.find((d) => d.directory === ".");
  const paths = [...own.paths].reverse();
  const out = [];
  for (const erasure of erasures) {
    if (erasure.allowed) continue;
    out.push({
      name: erasure.at,
      problem: `\`${erasure.text}\` gives a value of CoreEnv or Env to the type ${erasure.to}, which loses their properties: ` +
        `a read past it names no binding this rail can hold to a path. Read a binding by its name, or, when the code computes the name, through ${COMPUTED_READER.name} (${COMPUTED_READER.file})`,
    });
  }
  for (const [name, { kind, at }] of [...reads].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const where = readAt(at);
    const declared = paths.filter(({ bindings }) => bindings.has(name));
    const as = (path) => `declared as ${path.bindings.get(name)} in ${path.file}`;
    if (secrets.includes(name)) {
      for (const path of paths) {
        const problem = secretProblem(path, name);
        if (problem !== null) out.push({ name, problem: `${where}, is a secret, and ${problem}` });
      }
      if (Object.hasOwn(asymmetry, name)) out.push({ name, problem: "carries a declared asymmetry, and is a secret, which is held as one: delete the entry" });
      continue;
    }
    if (Object.hasOwn(asymmetry, name)) {
      if (declared.length !== 1) {
        out.push({ name, problem: `${where}, carries a declared asymmetry, and is declared on ${declared.length === 0 ? "neither path" : "both paths: delete the entry"}` });
      } else if (kind !== null && declared[0].bindings.get(name) !== kind) {
        out.push({ name, problem: `${where} as ${kind}, and ${as(declared[0])}` });
      }
      continue;
    }
    if (declared.length === 0) {
      if (!isDevModeName(name)) out.push({ name, problem: `${where}, and declared on neither path, so no deployment can set it` });
      continue;
    }
    if (declared.length === 1) {
      const missing = paths.find((path) => !path.bindings.has(name));
      out.push({ name, problem: `${where}, ${as(declared[0])}, and missing from ${missing.file}` });
      continue;
    }
    if (kind === null) {
      out.push({ name, problem: `${where} as a type that is no kind this rail reads (a text, a Durable Object namespace, a service), so it cannot hold the two paths to it` });
      continue;
    }
    for (const path of declared) {
      if (path.bindings.get(name) !== kind) out.push({ name, problem: `${where} as ${kind}, and ${as(path)}` });
    }
  }
  for (const name of Object.keys(asymmetry).sort()) {
    if (!reads.has(name)) out.push({ name, problem: "carries a declared asymmetry, and the code reads no binding of that name: delete the entry" });
  }
  for (const { at, problem } of names) out.push({ name: at, problem });
  out.push(...declaredNameViolations(root, directories, declaredNames).violations);
  out.push(...namespaceClassViolations(directories, reads, exportedClass).violations);
  return out;
}

async function main() {
  let violations;
  let keys;
  try {
    const { reads, declaredNames } = envReads(ROOT);
    const directories = directoryPaths(ROOT);
    keys = await keyVariables(ROOT, directories);
    violations = [...findViolations(), ...unreadBindingViolations(ROOT, directories, reads, declaredNames, keys).violations];
  } catch (e) {
    // A config capnp would not evaluate says why on its stderr.
    const stderr = e.stderr?.toString?.() ?? "";
    console.error(stderr === "" ? e.message : `${e.message}\n${stderr}`);
    return 2;
  }
  if (violations.length === 0) {
    const { reads, erasures, configured, declaredNames, exportedClass } = envReads(ROOT);
    const devMode = [...reads.keys()].filter(isDevModeName);
    const directories = directoryPaths(ROOT);
    const { held } = declaredNameViolations(ROOT, directories, declaredNames);
    const unread = unreadBindingViolations(ROOT, directories, reads, declaredNames, keys);
    const classes = namespaceClassViolations(directories, reads, exportedClass);
    console.log("lint-binding-parity: clean ✓");
    console.log(`  ${reads.size - devMode.length} binding(s) the code reads by name are held on both deployment paths: each declared as the kind it is read as, a secret on workerd's alone, or under a declared asymmetry`);
    console.log(`  ${Object.keys(DECLARED_ASYMMETRY).length} declared asymmetr(ies), each read and declared on one path`);
    console.log(`  ${devMode.length} name(s) of dev mode read and declared on neither path, which only a dev run supplies`);
    console.log(`  ${erasures.length} place(s) a value of CoreEnv or Env loses their properties, each in ${COMPUTED_READER.name}`);
    console.log(`  ${held} binding(s) the declarations of ${directories.length} cluster director(ies) name, each declared on each path that binds it as the kind it is read as, a secret on workerd's alone`);
    console.log(`  ${unread.held} binding(s) those directories' paths declare, each read by name, named by its directory's declaration for that path, or the variable its gateway's key source names (${keys.size})`);
    console.log(`  ${classes.held} Durable Object binding(s) on those paths, each binding the class the code's type writes, or one class on every path where it writes none`);
    console.log(`  ${configured.length} read(s) of a name a configuration value gives (${NAME_TYPES.configured}), each in ${CONFIGURED_READS.join(", ")}`);
    return 0;
  }
  console.error(`lint-binding-parity: ${violations.length} violation(s)\n`);
  for (const v of violations) {
    console.error(`  ${v.name}`);
    console.error(`    ${v.problem}`);
  }
  console.error(`\n  A binding absent from a path means code reading it gets a value in`);
  console.error(`  one deployment and undefined in the other, or, absent from both, in`);
  console.error(`  none: no deployment can set it. Declare it on both, as the kind the code`);
  console.error(`  reads: in wrangler.toml, and on the workerd path in config.capnp (a value`);
  console.error(`  of one deployment is taken fromEnvironment, ADR-0090 §5) or as a`);
  console.error(`  connection in cluster.toml, then run \`cloister cluster generate\`, which`);
  console.error(`  renders ${GATEWAY_CONFIG_FILE}. Or add it to DECLARED_ASYMMETRY with the`);
  console.error(`  reason it is legitimately one-sided.`);
  console.error(`\n  A name a declaration gives is bound on each path its field's type names`);
  console.error(`  (${NAME_TYPES.declared}<K, P>, ${NAME_TYPES.file}): name it in cluster.toml (for a`);
  console.error(`  generated backend, its input's urlBinding or serviceBinding, then`);
  console.error(`  \`cloister cluster resolve\`), and declare it on that path as above.`);
  console.error(`\n  A binding nothing reads, by name or by a name its declaration gives for`);
  console.error(`  that path, is removed from the path that declares it (ADR-0090 §8).`);
  console.error(`\n  A Durable Object binding binds the class its type writes, on every path,`);
  console.error(`  or one class on every path where its type writes none: the class the`);
  console.error(`  module each path runs exports under the name it gives (wrangler.toml's`);
  console.error(`  \`main\`, ${WORKER_ENTRY} on workerd).`);
  return 1;
}

if (startedAsScript(import.meta)) {
  process.exit(await main());
}
