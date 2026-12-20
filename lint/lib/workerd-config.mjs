// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A workerd config as workerd reads it: `capnp eval` of a file's `config`
// constant, as JSON. The rails read the evaluated config rather than its
// text, because capnp resolves what the text only spells: constants and
// references such as `worker = .cloisterWorker`.
//
// It does not resolve every default. `capnp eval` prints a number, a boolean,
// an enum and a union's active member whether or not the config sets them,
// and prints any other field that holds a struct, a list or text only when
// the config sets it. workerd reads such a field's default from the schema
// all the same. In the pinned schema three fields have a default of that
// kind:
//
//   Worker.globalOutbound = "internet"     written in by evalWorkerdConfig
//   Network.allow = ["public"]             left out: see networkAllow
//   WrappedBinding.entrypoint = "default"  left out: no rail reads it
//
// A test holds this list to the schema's text, so a workerd that adds one
// fails here and not in a rail that reads "absent" as "empty".
//
// The schema it is evaluated against is the one in the workerd package this
// repository depends on, found by Node's own resolution from the repository's
// package.json. pnpm can hold more than one workerd (a tool's own dependency
// beside ours); picking one from the store by its name could pick a schema the
// binary that runs the config does not have.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { CODE_IMPORT, WORKER_MODULE, codeCapnp } from "../../cli/lib/cluster/gateway-config.mjs";

/**
 * The directory to give capnp as `-I`, in which `/workerd/workerd.capnp` is
 * the schema of the workerd that `root`'s package.json depends on.
 *
 * @param {string} root the repository root
 * @returns {string}
 */
export function workerdSchemaDir(root) {
  let pkg;
  try {
    pkg = createRequire(join(root, "package.json")).resolve("workerd/package.json");
  } catch (e) {
    throw new Error(`the workerd package is not installed under ${root} (run pnpm install): ${e.message}`, { cause: e });
  }
  return dirname(dirname(pkg));
}

/**
 * The service workerd defines itself when the config does not: "If you do not
 * define any service called "internet", one is defined implicitly,
 * representing the ability to access public internet servers" (workerd.capnp,
 * on Config.services). It is prose there and not a value capnp can give, so
 * it is written here, and a test holds it to that sentence.
 */
export const IMPLICIT_SERVICE = "internet";

/**
 * How that service checks the certificate of a server it reaches over TLS,
 * as the schema writes it: against the authorities "that browsers normally
 * trust". The pinned workerd reads those from the place it runs in
 * (TRUSTED_CERTIFICATES), and a network service that sets no `tlsOptions`
 * has no TLS at all (lint/test/workerd-outbound-tls.test.mjs runs both).
 */
export const IMPLICIT_TLS = "( trustBrowserCas = true )";

/**
 * Where the pinned workerd reads the certificates `trustBrowserCas` trusts:
 * one file of them, and one directory it asks for a file named by a hash of
 * the subject it is looking for. The two are built into its TLS library, and
 * each is replaced by the one its variable names, in workerd's environment.
 * The schema says none of this, so lint/test/workerd-outbound-tls.test.mjs
 * watches workerd open each. The image names its file by the variable
 * (apko.yaml), and `task serve:local` passes both from the shell
 * (dev/serve-local.mjs).
 */
export const TRUSTED_CERTIFICATES = Object.freeze({
  file: "/etc/ssl/cert.pem",
  directory: "/etc/ssl/certs",
  fileVariable: "SSL_CERT_FILE",
  directoryVariable: "SSL_CERT_DIR",
});

/**
 * The service workerd defines itself, written out. "An explicit definition
 * would look like" this, in the schema's words on Config.services, with the
 * schema's own comment on the allow list left out. A test holds it to that
 * text. Inv 22 holds a config's "internet" to it, evaluated
 * (`evalWorkerdValue`).
 */
export const IMPLICIT_SERVICE_TEXT = `( name = "${IMPLICIT_SERVICE}", network = ( allow = ["public"], tlsOptions = ${IMPLICIT_TLS} ) )`;

/** The workerd schema `root`'s configs are read against. */
export function workerdSchemaFile(root) {
  return join(workerdSchemaDir(root), "workerd", "workerd.capnp");
}

/** `capnp eval` of `name` in `file`, as JSON text, with `importPaths` on capnp's import path after the workerd schema's. */
function capnpEval(root, file, name, importPaths = []) {
  const imports = [workerdSchemaDir(root), ...importPaths].flatMap((dir) => ["-I", dir]);
  return execFileSync("capnp", ["eval", "--no-standard-import", ...imports, file, name, "-o", "json"], {
    encoding: "utf8",
    // The JSON carries every embedded module's bytes. A built index.js is
    // over 1 MB, and execFileSync's default 1 MB buffer ended the eval with
    // ENOBUFS and no stderr.
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * The constant `name` of the capnp file `file`, evaluated and parsed: a value
 * capnp resolves, as `evalWorkerdConfig` reads a config's `config`.
 *
 * @param {string} file
 * @param {string} name
 * @param {string} root the repository whose workerd schema it is read against
 * @param {string[]} [importPaths] directories an absolute import in the file is found under
 * @returns {any}
 */
export function evalConstant(file, name, root, importPaths = []) {
  return JSON.parse(capnpEval(root, file, name, importPaths));
}

/**
 * The service a Worker's global `fetch()` goes to when its config names none:
 * the default the schema gives `Worker.globalOutbound`. capnp prints a
 * field's default when asked to evaluate the field itself, so this is read
 * from the schema and written nowhere else.
 *
 * Throws when the schema gives the field no default service. What workerd
 * does with a Worker that names none would then be a different question from
 * the one this module answers.
 *
 * @param {string} root the repository whose workerd schema is read
 * @returns {{name: string}} a ServiceDesignator
 */
export function defaultGlobalOutbound(root) {
  const designator = JSON.parse(capnpEval(root, workerdSchemaFile(root), "Worker.globalOutbound"));
  if (typeof designator?.name !== "string" || designator.name === "") {
    throw new Error(
      `workerd's schema gives Worker.globalOutbound no default service (it evaluates to ${JSON.stringify(designator)}). ` +
        `lint/lib/workerd-config.mjs writes that default into a Worker that names none: read the schema's comment on ` +
        `the field, and say there what such a Worker's global fetch() reaches`,
    );
  }
  return designator;
}

/**
 * The `allow` list a `network` service declares, or null when it declares
 * none. With none, workerd applies the schema's default, which is not empty
 * and which capnp gives as text only. So a reader must not take null for an
 * empty list: it means "what workerd allows by default".
 *
 * @param {{network?: {allow?: string[]}}} service a service of an evaluated config
 * @returns {string[] | null}
 */
export function networkAllow(service) {
  return Array.isArray(service?.network?.allow) ? service.network.allow : null;
}

/**
 * A value of workerd's schema, as `capnp eval` prints it: `text`, read as a
 * `Workerd.<type>`. A rail that must find one exact value in a config
 * evaluates the value it expects this way and compares the two, so neither
 * side is a hand copy of what capnp prints for a field left unset.
 *
 * @param {string} root the repository whose workerd schema it is read against
 * @param {string} type a struct of workerd.capnp, e.g. "Service"
 * @param {string} text the value, in Cap'n Proto's text form
 * @returns {any}
 */
export function evalWorkerdValue(root, type, text) {
  const dir = mkdtempSync(join(tmpdir(), "workerd-value-"));
  try {
    const file = join(dir, "value.capnp");
    writeFileSync(file, `using Workerd = import "/workerd/workerd.capnp";\n\nconst value :Workerd.${type} = ${text};\n`);
    return JSON.parse(capnpEval(root, file, "value"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A value of workerd's schema that sets nothing, as `capnp eval` prints it:
 * the numbers, booleans, enums and union members the schema gives one left
 * unset, and no other field.
 *
 * @param {string} root the repository whose workerd schema it is read against
 * @param {string} type a struct of workerd.capnp: "Worker", "Config", "Worker.Module"
 * @returns {Record<string, any>}
 */
export function unsetValue(root, type) {
  return evalWorkerdValue(root, type, "()");
}

/**
 * The fields of an evaluated value of workerd's schema (a Worker, the config
 * itself, a Worker's module), outside `permitted`, that its config set: those
 * that are not as `unset` (`unsetValue` of its type) holds them.
 *
 * A rail that lets a value set only the fields it reads asks this, and so
 * needs no list of the others. A field a later workerd adds is in neither the
 * value nor `unset` until a config sets it, or is in both with the schema's
 * value, and is named here the moment a config sets it to anything else. A
 * union's member is printed as a field, so a member a later workerd adds is
 * named the same way when a config sets it.
 *
 * @param {Record<string, any>} value a value of an evaluated config
 * @param {Record<string, any>} unset a value of its type that sets nothing
 * @param {string[]} permitted the fields that are not asked about
 * @returns {string[]} field names, sorted
 */
export function fieldsSetOutside(value, unset, permitted) {
  return [...new Set([...Object.keys(value), ...Object.keys(unset)])]
    .filter((field) => !permitted.includes(field) && !isDeepStrictEqual(value[field], unset[field]))
    .sort();
}

/**
 * `capnp eval` of `file`'s `config` constant, parsed, with each Worker's
 * `globalOutbound` written in where the config leaves it to the schema.
 *
 * A config that embeds a module (`esModule = embed "dist/cloister/index.js"`)
 * needs that file beside it to evaluate. Its bytes are in the result.
 *
 * @param {string} file the config to evaluate
 * @param {string} root the repository whose workerd schema it is read against
 * @param {string[]} [importPaths] directories an absolute import in the config is found under, as workerd's `-I`
 * @returns {any}
 */
export function evalWorkerdConfig(file, root, importPaths = []) {
  const config = JSON.parse(capnpEval(root, file, "config", importPaths));
  let fallback;
  for (const service of config.services ?? []) {
    if (!service.worker || service.worker.globalOutbound !== undefined) continue;
    fallback ??= defaultGlobalOutbound(root);
    service.worker.globalOutbound = structuredClone(fallback);
  }
  return config;
}

/**
 * The checkout's own config.capnp, evaluated (`evalWorkerdConfig`). It embeds
 * `dist/cloister/index.js`, which a build writes. Before one, an empty stub stands in:
 * the rails read the config's services and bindings, not the module's bytes.
 * The stub is left where the build replaces it, so two rails that read the
 * config at once never take it from each other.
 *
 * @param {string} root the repository root
 * @returns {any}
 */
export function evalCheckoutConfig(root) {
  const module = join(root, "dist", "cloister", "index.js");
  if (!existsSync(module)) {
    mkdirSync(dirname(module), { recursive: true });
    writeFileSync(module, "/* stub: config.capnp embeds dist/cloister/index.js, which a build writes */");
  }
  return evalWorkerdConfig(join(root, "config.capnp"), root);
}

/**
 * A config `cloister cluster generate` rendered (a cluster directory's
 * gateway/config.capnp, ADR-0090 §2), evaluated (`evalWorkerdConfig`). It
 * imports the image's code (`CODE_IMPORT`), so it is evaluated with the code
 * a build of `root` writes: code.capnp from root's config.capnp, the template
 * the render read, with an empty stub of the module it embeds and no wasm
 * module. The rails read a config's services and bindings, not the module's
 * bytes. The config embeds gateway.json, from beside it.
 *
 * @param {string} file the rendered config
 * @param {string} root the checkout whose template the config was rendered from
 * @returns {any}
 */
export function evalGatewayConfig(file, root) {
  const dir = mkdtempSync(join(tmpdir(), "gateway-code-"));
  try {
    const code = join(dir, ...CODE_IMPORT.split("/").filter((part) => part !== ""));
    mkdirSync(dirname(code), { recursive: true });
    writeFileSync(code, codeCapnp(readFileSync(join(root, "config.capnp"), "utf8"), []));
    writeFileSync(join(dirname(code), WORKER_MODULE.file), "/* stub: code.capnp embeds the module a build writes */");
    return evalWorkerdConfig(file, root, [dir]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
