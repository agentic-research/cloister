// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:trust-env-locality — a setting that a trust decision rests on is read in
// its resolver alone (ADR-0053, cloister-21e42e).
//
// What the lease gate's authority means when it is absent was decided at five
// places, and not alike (cloister-220c9d): routes read INTERLACE_ROOT_PUBKEY
// for themselves. An empty value that turned a check off hid the same way, as
// `if (env.…)` wherever the value was wanted (cloister-21e42e). So each such
// setting has one resolver, where what its absence or emptiness means is
// decided once and can be reviewed, and a read anywhere else is refused here.
//
// Each setting is a property the environment declares, and its reads are the
// ones TypeScript's checker finds in src/ and vault/src/ (`envReads`,
// lint/lib/env-reads.mjs), whatever the value is called and however the read
// is written; a comment is none. lint:binding-parity refuses each place a
// value of the environment loses those properties, except `bindingNamed`, the
// reader of a name the declaration gives. So the one other way to read a
// setting is to name it in a declaration, and each cluster directory's
// gateway/gateway.json is read for the names it gives (`declaredNames`).

import { existsSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { GATEWAY_DIRECTORY, GATEWAY_FILES } from "../cli/lib/cluster/gateway-host.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { clusterDirectories } from "./lib/clusters.mjs";
import { envReads } from "./lib/env-reads.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Each setting, and the files that read it. Add a row for a new trust secret,
 * or for a setting a trust decision rests on, as ALLOWED_ORIGINS is: which web
 * pages the gateway serves.
 */
export const OWNED = [
  { name: "INTERLACE_ROOT_PUBKEY",    allow: ["src/routes/lease-gate.ts", "src/storage/ca-bundle-source.ts"] },
  { name: "VAULT_KEK_SOURCE",         allow: ["src/vault-store.ts"] },
  { name: "VAULT_KEK_TENANT_SCOPED",  allow: ["src/vault-store.ts"] },
  { name: "KEK_HELPER_TOKEN",         allow: ["src/vault-store.ts"] },
  { name: "RECEIPT_SIGNING_KEY",      allow: ["src/routes/receipt-emitter.ts"] },
  { name: "RECEIPT_EPOCH",            allow: ["src/routes/receipt-emitter.ts"] },
  { name: "DEV_RECEIPT_SIGNER",       allow: ["src/routes/receipt-emitter.ts"] },
  { name: "DEV_RECEIPT_SIGNER_TOKEN", allow: ["src/routes/receipt-emitter.ts"] },
  { name: "DEV_CA_MASTER",            allow: ["src/storage/ca-bundle-source.ts", "src/routes/lease-gate.ts"] },
  { name: "DEV_CA_EPOCH",             allow: ["src/storage/ca-bundle-source.ts"] },
  { name: "DEV_CA_ISSUED_AT_MS",      allow: ["src/routes/receipt-emitter.ts"] },
  { name: "DEV_RUN_SERVICE",          allow: ["src/routes/vault-proxy-route.ts"] },
  { name: "DEV_RUN_PEER",             allow: ["src/routes/vault-proxy-route.ts"] },
  { name: "DEV_RUN_MODE",             allow: ["src/routes/vault-proxy-route.ts"] },
  { name: "INTERLACE_ACTOR_FP",       allow: ["src/routes/actor-fingerprint.ts"] },
  { name: "ALLOWED_ORIGINS",          allow: ["src/routes/web-page.ts"] },
  { name: "ALLOWED_HOSTS",            allow: ["src/routes/gateway-names.ts"] },
  { name: "CLOISTER_NAMES",           allow: ["src/routes/gateway-names.ts"] },
];

/**
 * What is wrong with where the settings of `owned` are read in the checkout at
 * `root`: each read outside a setting's resolvers, each resolver that reads its
 * setting nowhere, which the table then names for nothing, and each
 * declaration that names one.
 *
 * @param {ReadonlyArray<{ name: string, allow: readonly string[] }>} owned
 * @returns {string[]}
 */
export function problems(root = REPO_ROOT, owned = OWNED) {
  const { reads, declaredNames } = envReads(root);
  const said = [];
  for (const { name, allow } of owned) {
    const readers = allow.join(" and ");
    const at = reads.get(name)?.at ?? [];
    for (const site of at) {
      if (!allow.includes(fileOf(site))) said.push(`${site}: reads ${name}, which only ${readers} read${allow.length === 1 ? "s" : ""}: ask there for what it means`);
    }
    for (const file of allow) {
      if (!at.some((site) => fileOf(site) === file)) said.push(`${file} is listed as reading ${name}, and reads it nowhere: correct the table in lint/trust-env-locality.mjs`);
    }
  }
  for (const file of declarationFiles(root)) {
    for (const given of declaredNames(JSON.parse(readFileSync(resolve(root, file), "utf8")), file)) {
      if (owned.some(({ name }) => name === given.name)) {
        said.push(`${file}: names ${given.name} for ${given.field}, so bindingNamed reads it wherever that field is used: give that field a binding of its own`);
      }
    }
  }
  return said;
}

/** The file of a read's `file:line`. */
function fileOf(site) {
  return site.slice(0, site.lastIndexOf(":"));
}

/** The declaration of each cluster directory in the checkout that has one: its own, and each recipe's. */
function declarationFiles(root) {
  return clusterDirectories(root)
    .map((directory) => posix.join(directory, GATEWAY_DIRECTORY, GATEWAY_FILES.declaration))
    .filter((file) => existsSync(resolve(root, file)));
}

if (startedAsScript(import.meta)) {
  const said = problems();
  if (said.length > 0) {
    console.error(`lint-trust-env-locality: ${said.length} problem(s): a setting that a trust decision rests on is read in its resolver alone (ADR-0053, cloister-21e42e):`);
    for (const line of said) console.error(`  ${line}`);
    process.exitCode = 1;
  } else {
    console.log(`lint-trust-env-locality: each of ${OWNED.length} settings that a trust decision rests on is read in its resolver alone ✓`);
  }
}
