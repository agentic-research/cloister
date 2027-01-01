// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/gateway-config.mjs — the gateway's code and its cluster's
// config, written from config.capnp, the template of the gateway's Worker
// (ADR-0090 §1, §2, §6).
//
// The image carries code and nothing a cluster declares. Its build writes
// code.capnp (`codeCapnp`, through gen/emit-workerd-code.mjs): the fields of
// the gateway's Worker that come from its code, as constants. Those are the
// modules wrangler built (ADR-0017: wrangler names a wasm module by its
// content hash, and workerd has no module glob), and the compatibility date,
// the compatibility flags and the Durable Object namespaces the template
// writes. With them goes the digest of the template the code was built with.
//
// `cloister cluster generate` renders the template for one cluster directory
// into gateway/config.capnp (`renderGatewayConfig`). The config takes the
// code's fields from the image (`Code.modules`, after
// `using Code = import "/cloister/code.capnp"`), and writes what the cluster
// declares: the gateway's declaration, as the `json` binding CLOISTER_GATEWAY
// embedding gateway/gateway.json beside it; each connection's binding and
// external service (workerd-bindings.mjs, ADR-0075 §14); a socket for each
// port the host declares, serving its own Worker; where the Worker's requests go
// when they name no binding, workerd's `internet` or no network, from whether
// the host calls hosts outside the cluster (ADR-0078 §10); each configuration value
// the host gives, bound to its environment (§5), and so the text binding the
// declaration names for the actor's public key (§8), and the variable the
// host's key source names, the vault's key (§5, amended 2026-12-20); and the
// digest of the template it was rendered with. The gateway compares the two
// digests when it starts and refuses to start when they differ (§6): a
// binding the code reads comes from the template, and so does a Durable
// Object namespace a binding names. It binds two values no cluster declares,
// too, which every placement sets in the host's environment (ADR-0075 §18):
// CLOISTER_AUTHORITIES, the authority the host dials each binding at, from the
// addresses the placement gives, and CLOISTER_NAMES, the name its network
// gives the host.
//
// Both read the template as text (capnp-text.mjs), at places it marks, so
// neither needs a capnp compiler. Their tests evaluate what they write.

import { createHash } from "node:crypto";

import { SECRET_BINDINGS } from "../../../src/core-env.ts";
import { isRecord } from "../../../src/wire/json-object.ts";
import { CODE, COMMENT, STRING, enclosingStruct, lex, lineOf, lineStart, listStructs, markerLines, plainString, structFields } from "./capnp-text.mjs";
import { GATEWAY_BINDINGS, GATEWAY_DIRECTORY, GATEWAY_FILES, GATEWAY_IMPORT_PATH, GATEWAY_MOUNT, GATEWAY_WORKER, gatewayHost } from "./gateway-host.mjs";
import { envSource } from "./connections.mjs";
import { BINDING_PROTOCOLS, gatewayValueRows } from "./hosts.mjs";
import { callsOutside } from "./outside.mjs";
import { bindingNameProblem } from "./worker-connections.mjs";
import { BINDINGS_MARKER, SERVICES_MARKER, configConnections, emitConnectionBindings, inputBindings } from "./workerd-bindings.mjs";
import { NO_NETWORK_SERVICE, capnpString } from "./workerd-no-network.mjs";
import { helperScheme } from "../../../vault/src/kek-source.ts";

/** The line inside the `modules` list of the Worker the build writes (ADR-0017). */
export const BUILT_MODULES_MARKER = "# @cloister:built-modules";

/** code.capnp as a config imports it: under the import path the image's command gives workerd. */
export const CODE_IMPORT = "/cloister/code.capnp";

/** code.capnp's Cap'n Proto file ID. An imported file needs one; it names the file, so it never changes. */
export const CODE_FILE_ID = "@0xca5c114460e86137";

/** The bindings the render writes onto the gateway's Worker (gateway-host.mjs). The workerd entry reads them. */
export { GATEWAY_BINDINGS };

/** The rendered config, as a cluster directory carries it: the file the image's command serves, from GATEWAY_MOUNT. */
export const GATEWAY_CONFIG_FILE = `${GATEWAY_DIRECTORY}/${GATEWAY_FILES.config}`;

/** The fields of the gateway's Worker that come from its code, each a constant of code.capnp of the same name (§1). */
export const CODE_FIELDS = Object.freeze(["modules", "compatibilityDate", "compatibilityFlags", "durableObjectNamespaces"]);

/** The service config.capnp declares for public addresses, which `lint:bundle-isolation` Inv 22 holds to workerd's own. */
const INTERNET_SERVICE = "internet";

/** The module wrangler bundles from src/, as the Worker registers it, and the file wrangler writes it to, beside code.capnp. */
export const WORKER_MODULE = Object.freeze({ name: "worker", file: "index.js" });

/**
 * The source wrangler bundles into WORKER_MODULE: the gateway's entry on
 * workerd, which the image runs (§1). A class a binding of the gateway's Worker
 * names is one this module exports (lint:binding-parity).
 */
export const WORKER_ENTRY = "src/index.ts";

const USING_WORKERD = 'using Workerd = import "/workerd/workerd.capnp";';

const digestOf = (/** @type {string} */ text) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

/**
 * The digest the gateway compares: SHA-256 of the template's bytes, as
 * `sha256:<hex>`. Every byte counts, a comment's too, so any edit to the
 * template is a new template.
 *
 * @param {string} template config.capnp's text
 * @returns {string}
 */
export function templateDigest(template) {
  return digestOf(template);
}

/**
 * The digest of what a gateway serves: the two files of gateway/, which it reads
 * as it starts and never again. Whatever starts one records it where the
 * gateway's platform makes the gateway anew once it has changed (ADR-0090 §4,
 * amended 2027-01-01).
 *
 * @param {{gateway: string, gatewayConfig: string}} files their texts, as `renderGateway` gives them
 * @returns {string}
 */
export const servedDigest = ({ gateway, gatewayConfig }) => digestOf(JSON.stringify([gateway, gatewayConfig]));

/**
 * The Worker the template marks as the one the build writes, read as text:
 * its fields, the name its bindings marker gives it, and the place of that
 * marker. Throws, naming the template's line, for a template that marks no
 * such Worker, marks two, or leaves out a field of its code or its bindings.
 */
function builtWorker(template, kind) {
  const marks = markerLines(template, kind, BUILT_MODULES_MARKER);
  if (marks.length !== 1) {
    throw new Error(
      `config.capnp has ${marks.length} "${BUILT_MODULES_MARKER}" line(s), and needs one, inside the \`modules = [ ... ]\` ` +
        `list of the Worker the image builds: its code is written from there (ADR-0017, ADR-0090 §1)`,
    );
  }
  const open = enclosingStruct(template, kind, marks[0].at);
  const fields = open < 0 ? [] : structFields(template, kind, open);
  /** Why the Worker must set a field of the render's, by its name. */
  const rendered = {
    bindings: "the render writes the gateway's bindings into it (ADR-0090 §2)",
    globalOutbound: "the render writes there where the gateway's requests go when they name no binding (ADR-0078 §10)",
  };
  const field = (name) => {
    const found = fields.filter((f) => f.name === name);
    if (found.length !== 1) {
      throw new Error(
        `config.capnp line ${lineOf(template, marks[0].at)}: the Worker that holds "${BUILT_MODULES_MARKER}" sets "${name}" ` +
          `${found.length} times, and must set it once: ${rendered[name] ?? "it is a field of the gateway's code, which the image carries (ADR-0090 §1)"}`,
      );
    }
    return found[0];
  };
  const byName = Object.fromEntries([...CODE_FIELDS, ...Object.keys(rendered)].map((name) => [name, field(name)]));
  const within = (f, at) => f.valueStart < at && at < f.valueEnd;
  if (template[byName.modules.valueStart] !== "[" || !within(byName.modules, marks[0].at)) {
    throw new Error(
      `config.capnp line ${lineOf(template, marks[0].at)}: "${BUILT_MODULES_MARKER}" is inside no \`modules = [ ... ]\` ` +
        `list. Write it on a line inside the list of the Worker the image builds (ADR-0017)`,
    );
  }
  const named = markerLines(template, kind, BINDINGS_MARKER).filter((m) => within(byName.bindings, m.at));
  if (named.length !== 1 || named[0].rest === "") {
    throw new Error(
      `config.capnp: the bindings of the Worker that holds "${BUILT_MODULES_MARKER}" hold ${named.length} ` +
        `"${BINDINGS_MARKER} <worker>" line(s), and need one that names the Worker: its connections are written there (ADR-0075 §14)`,
    );
  }
  return { fields: byName, worker: named[0].rest, bindingsMarker: named[0].at, modulesMarker: marks[0].at };
}

/**
 * The fields of the gateway's Worker that come from its code, as the template
 * writes them (§1): each value's text, and the Worker's name.
 *
 * @param {string} template config.capnp's text
 * @returns {{worker: string, compatibilityDate: string, compatibilityFlags: string, durableObjectNamespaces: string}}
 */
export function templateCode(template) {
  const { fields, worker } = builtWorker(template, lex(template));
  const text = (name) => template.slice(fields[name].valueStart, fields[name].valueEnd);
  return {
    worker,
    compatibilityDate: text("compatibilityDate"),
    compatibilityFlags: text("compatibilityFlags"),
    durableObjectNamespaces: text("durableObjectNamespaces"),
  };
}

/**
 * The image's code.capnp: the gateway Worker's code as constants (§1). The
 * modules are the one wrangler bundles from src/ and each wasm module it
 * imports, each named and embedded as wrangler wrote it into the directory
 * code.capnp is written to. The module is registered with a bare name: the
 * bundle imports `./<file>`, and workerd resolves that against an importer
 * with no path of its own to `<file>`.
 *
 * @param {string} template config.capnp's text
 * @param {string[]} wasm the wasm modules' file names, beside code.capnp
 * @returns {string}
 */
export function codeCapnp(template, wasm) {
  const code = templateCode(template);
  const modules = [
    `  ( name = ${capnpString(WORKER_MODULE.name)}, esModule = embed ${capnpString(WORKER_MODULE.file)} ),`,
    ...wasm.map((file) => `  ( name = ${capnpString(file)}, wasm = embed ${capnpString(file)} ),`),
  ];
  return [
    `# code.capnp — the gateway's code, as the image carries it (ADR-0090 §1).`,
    `#`,
    `# Written by gen/emit-workerd-code.mjs from config.capnp, the template of the`,
    `# gateway's Worker, and the modules wrangler built, which lie beside it. A`,
    `# config \`cloister cluster generate\` renders takes the Worker's code from`,
    `# here (\`using Code = import "${CODE_IMPORT}"\`, with -I${GATEWAY_IMPORT_PATH}).`,
    `# Do not edit it: edit config.capnp or src/, and build the image.`,
    `${CODE_FILE_ID};`,
    ``,
    USING_WORKERD,
    ``,
    `const modules :List(Workerd.Worker.Module) = [`,
    ...modules,
    `];`,
    ``,
    `const compatibilityDate :Text = ${code.compatibilityDate};`,
    ``,
    `const compatibilityFlags :List(Text) = ${code.compatibilityFlags};`,
    ``,
    `const durableObjectNamespaces :List(Workerd.Worker.DurableObjectNamespace) = ${code.durableObjectNamespaces};`,
    ``,
    `# The template the code was built with. The gateway refuses to start on a`,
    `# config rendered from another (ADR-0090 §6).`,
    `const templateDigest :Text = ${capnpString(templateDigest(template))};`,
    ``,
  ].join("\n");
}

/**
 * The sockets the gateway's host serves: one for each port it declares,
 * named for the port, serving the host's own Worker. A workerd socket's
 * `http = ()` speaks HTTP/1.1, what a service binding carries
 * (BINDING_PROTOCOLS).
 */
function socketsOf(host, worker) {
  const where = `bundle "${host.name}" runs the gateway`;
  const ports = host.ports ?? [];
  if (ports.length === 0) {
    throw new Error(`${where} and declares no port, so its config would serve nothing. Declare the port it serves in [[bundles.ports]] (ADR-0090 §2)`);
  }
  const sockets = ports.map((p) => {
    if (!BINDING_PROTOCOLS.includes(p.appProtocol)) {
      throw new Error(
        `${where}, and its port "${p.name}" speaks ${JSON.stringify(p.appProtocol)}. Its config serves each port with a ` +
          `workerd socket, which speaks HTTP/1.1: ${BINDING_PROTOCOLS.map((x) => `"${x}"`).join(" or ")} (ADR-0090 §2)`,
      );
    }
    const socket = typeof p.socket === "string" ? p.socket : "";
    const port = Number.isInteger(p.port) ? p.port : 0;
    if (socket === "" && port <= 0) {
      throw new Error(`${where}, and its port "${p.name}" has no number and no socket, so its config cannot serve it (ADR-0090 §2)`);
    }
    return { name: p.name, address: socket !== "" ? `unix:${socket}` : `*:${port}`, socket, port };
  });
  return sockets.map((s) => ({ ...s, worker }));
}

/**
 * The bindings of the built Worker the template takes from the environment of
 * the process that runs it (§5), each written `( name = "X", fromEnvironment =
 * "X" )`: as its name and its `fromEnvironment` field. The host gives each
 * value as an env row of the binding's name, and a placement sets the
 * variable of the row's name, so the two names are one.
 *
 * Throws, by line: for one whose name or variable is not a plain string, or
 * differs from the other; and for `fromEnvironment` anywhere else in the
 * template, where the render could not hold it to the host's rows.
 */
function environmentBindings(template, kind, bindings) {
  const out = [];
  for (const open of listStructs(template, kind, bindings.valueStart)) {
    const fields = structFields(template, kind, open);
    const from = fields.find((f) => f.name === "fromEnvironment");
    if (from === undefined) continue;
    const nameField = fields.find((f) => f.name === "name");
    const name = nameField === undefined ? null : plainString(template, kind, nameField);
    const variable = plainString(template, kind, from);
    if (name === null || variable === null || name !== variable) {
      throw new Error(
        `config.capnp line ${lineOf(template, from.at)}: a binding the gateway's Worker takes from its host's environment ` +
          `is written \`( name = "X", fromEnvironment = "X" )\`, a plain string naming the binding's own name, since the ` +
          `host gives it as the env row of that name in cluster.toml (ADR-0090 §5)`,
      );
    }
    out.push({ name, field: from });
  }
  const read = new Set(out.map((b) => b.field.at));
  for (let at = template.indexOf("fromEnvironment"); at !== -1; at = template.indexOf("fromEnvironment", at + 1)) {
    const word = kind[at] === CODE && !/[A-Za-z0-9_]/.test(template[at - 1] ?? "") && !/[A-Za-z0-9_]/.test(template[at + 15] ?? "");
    if (!word || read.has(at)) continue;
    throw new Error(
      `config.capnp line ${lineOf(template, at)} takes a value from the environment, and only a binding in the list of ` +
        `the built Worker's bindings may: the render binds each to the empty text unless the gateway's host declares ` +
        `the value, and cannot do that anywhere else (ADR-0090 §5)`,
    );
  }
  return out;
}

/**
 * The bindings of the built Worker the template writes, each as its name (null
 * for one that is not a plain string), the member of workerd's
 * `Worker.Binding` it sets ("nothing" for none), that member's value when it
 * is a plain string (null otherwise; for a `service` binding, the service it
 * designates by name), and where it opens.
 */
function templateBindings(template, kind, bindings) {
  return listStructs(template, kind, bindings.valueStart).map((open) => {
    const fields = structFields(template, kind, open);
    const name = fields.find((f) => f.name === "name");
    const member = fields.find((f) => f.name !== "name");
    return {
      name: name === undefined ? null : plainString(template, kind, name),
      member: member?.name ?? "nothing",
      value: member === undefined ? null : plainString(template, kind, member),
      at: open,
    };
  });
}

/**
 * The service bindings the cluster gives the gateway's Worker, each as the
 * binding's name and the name of the service it designates: one for each
 * connection of the Worker (ADR-0075 §14), then one for each input that runs
 * in no bundle (§17).
 */
export const clusterServices = (cluster, worker) =>
  [...configConnections(cluster, [worker]).filter((r) => r.worker === worker), ...inputBindings(cluster, [worker])].map(({ name, service }) => ({ name, service }));

/**
 * The service bindings of the gateway's Worker in the config the render
 * writes for `cluster` from `template`, each as the binding's name and the
 * name of the service it designates: the template's own (`KEK_HELPER`), then
 * the ones the cluster gives it (`clusterServices`). A run that gives a service an
 * address names its authority in each request through the binding that
 * designates it (§18). dev/test/serve-local.test.mjs holds this to the
 * root's rendered config, evaluated.
 *
 * Throws for a service binding the template writes whose name or service is
 * not a plain string, which this could not name.
 *
 * @param {string} template config.capnp's text
 * @param {object} cluster a parsed cluster
 * @returns {Array<{name: string, service: string}>}
 */
export function gatewayServiceBindings(template, cluster) {
  const kind = lex(template);
  const built = builtWorker(template, kind);
  const own = templateBindings(template, kind, built.fields.bindings).filter((b) => b.member === "service");
  for (const b of own) {
    if (b.name !== null && b.value !== null) continue;
    throw new Error(
      `config.capnp line ${lineOf(template, b.at)}: a service binding of the gateway's Worker is written ` +
        `\`( name = "X", service = "Y" )\`, its name and its service plain strings, so that a run that gives the ` +
        `service an address knows the binding that reaches it (ADR-0075 §18)`,
    );
  }
  return [...own.map((b) => ({ name: b.name, service: b.value })), ...clusterServices(cluster, built.worker)];
}

/**
 * The text bindings `declaration` names that the gateway's Worker reads under
 * workerd, each as the field that names it, the name, and whether what it
 * holds is a secret (ADR-0090 §8, amended a third time and 2026-12-29): the
 * fields typed `BindingName<"text", P>` or `BindingName<"secret", P>` with
 * "workerd" in `P` (src/core-env.ts). They are the actor's public key, and
 * the credential of each of the vault's services, a secret. A field of those
 * types this leaves out is refused by lint:binding-parity, which holds each
 * name such a field gives to the config the render writes.
 *
 * Throws for a declaration that is not an object, and for a name that is not
 * a string a binding can have.
 *
 * @param {unknown} declaration gateway/gateway.json, parsed
 * @returns {Array<{field: string, name: string, secret: boolean}>} a name two services give is given twice
 */
function declaredTextNames(declaration) {
  if (!isRecord(declaration)) {
    throw new TypeError(
      `the render takes the declaration its config embeds, gateway/gateway.json, as an object, and binds the names it gives; ` +
        `it was given ${declaration === null ? "null" : Array.isArray(declaration) ? "an array" : typeof declaration} (ADR-0090 §8)`,
    );
  }
  const named = [
    { field: "actor.pubkeyBinding", name: declaration.actor?.pubkeyBinding ?? "", secret: false },
    ...(declaration.vaultProxyServices ?? []).map((s) => ({ field: `the credentialBinding of the vault's service "${s.name}"`, name: s.credentialBinding ?? "", secret: true })),
  ].filter(({ name }) => name !== "");
  for (const { field, name } of named) {
    const problem = typeof name === "string" ? bindingNameProblem(name) : `it is ${JSON.stringify(name)}, not a string`;
    if (problem) throw new Error(`gateway.json names ${JSON.stringify(name)} as ${field}, and a binding is read as env.<name>, and ${problem} (ADR-0090 §8)`);
  }
  return named;
}

/**
 * The field each kind of backend that asks a peer names its service in, and the
 * one it names a URL var in, if it has one. A backend that gives the field
 * `instead` names neither: an `mcpProxy` one whose requests the vault makes, at
 * the URL of the vault service it names (ADR-0092).
 */
const BACKEND_PEER = {
  mcpProxy: { service: "serviceBinding", url: "urlBinding", instead: "vaultService" },
  serviceBinding: { service: "binding" },
  udsForward: { service: "companionBinding", url: "companionUrlBinding" },
  leylineNet: { service: "companionBinding", url: "companionUrlBinding" },
};

/**
 * Each service binding `declaration` names that the gateway's Worker asks
 * under workerd: the name, empty where the field is left out, the field that
 * gives it, what declares that, the URL var named beside it, and the field that
 * would stand in place of both (ADR-0090 §8). They are the fields typed
 * `BindingName<"service", P>` with "workerd" in `P` (src/core-env.ts), to which
 * cli/test/cluster/gateway-config.test.mjs holds this list.
 *
 * @param {object} declaration gateway/gateway.json, parsed
 * @returns {Array<{at: string, by: string, field: string, name: string, url: string, instead?: string}>}
 */
export function declaredServiceNames(declaration) {
  return (declaration.routes ?? []).flatMap(({ path, kind = {} }, i) => {
    const route = `the route "${path}"`;
    const named = (at, by, field, spec, url = "") => ({ at: `routes[${i}].kind.${at}.${field}`, by, field, name: spec[field] ?? "", url: spec[url] ?? "" });
    const { serviceBindingProxy, tenantDispatch, mcp } = kind;
    return [
      ...(serviceBindingProxy === undefined ? [] : [named("serviceBindingProxy", route, "binding", serviceBindingProxy)]),
      ...(tenantDispatch?.tenants ?? []).map((tenant, j) => named(`tenantDispatch.tenants[${j}]`, `tenant "${tenant.name}" of ${route}`, "binding", tenant)),
      ...(mcp?.backends ?? []).flatMap(({ name, kind: backend = {} }, j) =>
        Object.entries(BACKEND_PEER)
          .filter(([member, { instead }]) => backend[member] !== undefined && (instead === undefined || (backend[member][instead] ?? "") === ""))
          .map(([member, { service, url, instead }]) =>
            ({ ...named(`mcp.backends[${j}].kind.${member}`, `backend "${name}" of ${route}`, service, backend[member], url), instead })),
      ),
    ];
  });
}

/**
 * The binding the vault reads its key source from (ADR-0014): a URL spec,
 * which `kekSourceSpec` reads (src/vault-store.ts), and which the template
 * takes from the environment (§5). lint/test/binding-parity.test.mjs holds
 * the name to the code's read.
 */
export const KEY_SOURCE_BINDING = "VAULT_KEK_SOURCE";

/** The scheme of a key source that names a variable (`buildKekSource`, vault/src/kek-source.ts). */
const VARIABLE_SCHEME = "env://";

/**
 * The variable the vault reads its key from, when the gateway's host declares
 * its key source as a literal that names one, `env://NAME` (ADR-0014): NAME,
 * read as the vault reads it, from the spec trimmed (`kekSourceSpec`,
 * src/vault-store.ts). The render binds it from the host's environment
 * (ADR-0090 §5, amended 2026-12-20). Null when the host declares no key
 * source, a secret one, or one of another scheme: no file says which
 * variable those name, so the render binds none.
 *
 * Throws for a literal whose name the vault refuses (`EnvKekSource`: empty,
 * or a character that is not a letter, digit or "_"), and for one no env row
 * can have: under workerd it names nothing the render could bind.
 *
 * @param {object | null} host the gateway's host (`gatewayHost`)
 * @returns {string | null}
 */
export function keySourceVariable(host) {
  const row = gatewayValueRows(host).find((r) => r?.name === KEY_SOURCE_BINDING);
  if (row === undefined || envSource(row) !== "value" || typeof row.value !== "string") return null;
  const spec = row.value.trim();
  if (!spec.startsWith(VARIABLE_SCHEME)) return null;
  const name = spec.slice(VARIABLE_SCHEME.length);
  const where = `bundle "${host.name}" declares ${KEY_SOURCE_BINDING} as ${JSON.stringify(row.value)}, a key source the vault reads from the variable it names (ADR-0014)`;
  if (name === "" || /[^A-Za-z0-9_]/.test(name)) {
    throw new Error(`${where}, and the vault refuses ${name === "" ? "an empty name" : JSON.stringify(name)}: a name is letters, digits and "_" (vault/src/kek-source.ts)`);
  }
  const problem = bindingNameProblem(name);
  if (problem !== null) throw new Error(`${where}, and no env row can be named ${JSON.stringify(name)}: ${problem}`);
  return name;
}

/**
 * The binding the vault reads the caller token it sends the key helper from
 * (`kekHelperToken`, src/vault-store.ts; ADR-0019, amended 2026-12-23).
 * config.capnp takes it from the environment, and the gateway's host
 * declares it as a secret.
 */
export const HELPER_TOKEN_BINDING = "KEK_HELPER_TOKEN";

/**
 * The scheme of the key helper's that a literal key source of the gateway's
 * host names, read as the vault reads it: the spec trimmed (`kekSourceSpec`,
 * src/vault-store.ts), and its scheme by `helperScheme`
 * (vault/src/kek-source.ts). Null when the host declares no key source, a
 * secret one, or one the helper does not read.
 *
 * @param {object | null} host the gateway's host (`gatewayHost`)
 * @returns {string | null}
 */
export function keySourceHelperScheme(host) {
  const row = gatewayValueRows(host).find((r) => r?.name === KEY_SOURCE_BINDING);
  if (row === undefined || envSource(row) !== "value" || typeof row.value !== "string") return null;
  return helperScheme(row.value.trim());
}

/** The indentation of the line `offset` is on. */
function indentAt(src, offset) {
  const start = lineStart(src, offset);
  return /^[ \t]*/.exec(src.slice(start))[0];
}

/**
 * The template's header: the comment lines before its first line of code,
 * as the offset one past them. The render writes its own in their place.
 */
function headerEnd(src, kind) {
  let i = 0;
  while (i < src.length && (kind[i] === COMMENT || /\s/.test(src[i]))) i += 1;
  return lineStart(src, i);
}

/**
 * gateway/config.capnp for `cluster`, rendered from `template` (§2): the
 * workerd config of the bundle that runs the gateway, which a placement gives
 * it at /etc/cloister beside gateway.json, `declaration`, which it embeds.
 *
 * A binding the template takes from the environment (§5) stays so when the
 * host declares an env row of its name bound to no connection, which every
 * placement sets as a variable of the host's process. Each other one is bound
 * to the empty text, so the Worker reads no variable the declaration does
 * not name.
 *
 * A text binding the declaration names (`declaredTextNames`, §8) is the
 * declaration's, so the template writes none: the render writes it, taken
 * from the environment when the host declares the value and the empty text
 * when it does not, as the template's are. It writes none for a name the
 * template binds as a text, whose binding stands.
 *
 * The variable a literal `env://NAME` key source of the host's names
 * (`keySourceVariable`) is the vault's key, which a deployment names (§5,
 * amended 2026-12-20). The render writes it as a binding of its own, taken
 * from the environment, and the host declares it as a secret.
 *
 * Throws, by name: for a cluster no bundle of which runs the gateway; for a
 * template whose built Worker is not the gateway's, that embeds a file
 * anywhere but in that Worker's modules (a path in the rendered config is
 * read from gateway/, not from the checkout), that writes a socket (the
 * render writes the list, so one written there would serve nothing), or that
 * takes a value from the environment other than as `environmentBindings`
 * reads one; for a configuration value of the host's that neither the
 * template, the declaration nor its key source takes; for a name the
 * declaration gives a text that the config binds as something else (the
 * template, a connection, an input, or the render itself); for a key source
 * whose variable the vault refuses, that the config binds as something else,
 * that the host does not declare, or declares as a literal, which would write
 * the key into cluster.toml; for the caller token the vault sends the key
 * helper declared as a literal, which would write it into cluster.toml, and
 * for a literal key source the helper reads with no token declared, which
 * the vault would refuse (ADR-0019, amended 2026-12-23); for an `httpProxy`
 * route, whose URL var a workerd config cannot hold (§5); for a route, a
 * tenant or a backend that names no service the cluster gives the gateway
 * (§8, amended 2026-12-27), whose peer no request would reach; for a port its
 * socket cannot serve; and
 * for a connection the bindings cannot carry (emitConnectionBindings).
 *
 * @param {string} template config.capnp's text
 * @param {object} cluster a parsed cluster
 * @param {object} declaration the declaration the config embeds, gateway/gateway.json, parsed
 * @returns {string}
 */
export function renderGatewayConfig(template, cluster, declaration) {
  const textNames = declaredTextNames(declaration);
  const host = gatewayHost(cluster);
  if (host === null) {
    throw new Error(`no bundle runs the gateway: none names its own Worker "${GATEWAY_WORKER}" (ADR-0090 §2)`);
  }
  const kind = lex(template);
  const built = builtWorker(template, kind);
  if (built.worker !== GATEWAY_WORKER) {
    throw new Error(
      `config.capnp's built Worker is "${built.worker}", and the gateway's Worker is "${GATEWAY_WORKER}" ` +
        `(cli/lib/cluster/gateway-host.mjs): the host that runs it is found by that name. Name the two alike (ADR-0090 §2)`,
    );
  }
  for (const name of Object.values(GATEWAY_BINDINGS)) {
    const quoted = `"${name}"`;
    for (let at = template.indexOf(quoted); at !== -1; at = template.indexOf(quoted, at + 1)) {
      if (kind[at] !== STRING) continue;
      throw new Error(`config.capnp line ${lineOf(template, at)} names "${name}", a binding the render writes onto the gateway's Worker. Remove it (ADR-0090 §2)`);
    }
  }
  // An embed is read beside the file that writes it. The render's file is
  // gateway/config.capnp, so a path the template wrote would be read there.
  const modules = built.fields.modules;
  for (let at = template.indexOf("embed"); at !== -1; at = template.indexOf("embed", at + 1)) {
    const word = kind[at] === CODE && !/[A-Za-z0-9_]/.test(template[at - 1] ?? "") && !/[A-Za-z0-9_]/.test(template[at + 5] ?? "");
    if (!word || (modules.valueStart < at && at < modules.valueEnd)) continue;
    throw new Error(
      `config.capnp line ${lineOf(template, at)} embeds a file, and only the built Worker's modules may: the rendered ` +
        `config is read from the cluster directory's gateway/, where the path would not resolve. A Worker's code is ` +
        `constants of the image that carries it (ADR-0090 §1, "Not decided here")`,
    );
  }

  const services = markerLines(template, kind, SERVICES_MARKER);
  if (services.length !== 1) {
    throw new Error(`config.capnp has ${services.length} "${SERVICES_MARKER}" line(s), and needs one, in its services list (ADR-0075 §14)`);
  }
  const configStruct = enclosingStruct(template, kind, services[0].at);
  const socketFields = configStruct < 0 ? [] : structFields(template, kind, configStruct).filter((f) => f.name === "sockets");
  if (socketFields.length !== 1 || template[socketFields[0].valueStart] !== "[") {
    throw new Error(`config.capnp: the config that holds "${SERVICES_MARKER}" sets "sockets" ${socketFields.length} times, and the render writes one list there (ADR-0090 §2)`);
  }
  for (let at = socketFields[0].valueStart + 1; at < socketFields[0].valueEnd - 1; at += 1) {
    if (kind[at] === COMMENT || /\s/.test(template[at])) continue;
    throw new Error(
      `config.capnp line ${lineOf(template, at)} writes a socket, and the render writes the sockets list: one socket for each ` +
        `port the gateway's host declares in [[bundles.ports]], in place of what the template lists, so a socket written ` +
        `there would serve nothing. Leave the list empty, and declare the port (ADR-0090 §2)`,
    );
  }
  const outbound = built.fields.globalOutbound;
  if (plainString(template, kind, outbound) !== "") {
    throw new Error(
      `config.capnp line ${lineOf(template, outbound.at)} sets the gateway's Worker's globalOutbound to ` +
        `${template.slice(outbound.valueStart, outbound.valueEnd)}, and the render writes it, from whether the gateway's host ` +
        `declares that it calls hosts outside the cluster. Leave it "" (ADR-0078 §10)`,
    );
  }
  const usingAt = template.split("\n").findIndex((line) => line.trim() === USING_WORKERD);
  const usingLines = template.split("\n").filter((line) => line.trim() === USING_WORKERD);
  if (usingLines.length !== 1) {
    throw new Error(`config.capnp has ${usingLines.length} \`${USING_WORKERD}\` line(s), and the render imports the image's code after the one it needs (ADR-0090 §2)`);
  }
  const usingEnd = template.split("\n").slice(0, usingAt + 1).join("\n").length;

  // A route that reaches its upstream by a URL var alone reaches nothing here:
  // a workerd config holds no URL, and an address is a connection's (§5).
  for (const route of declaration.routes ?? []) {
    if (route?.kind?.httpProxy === undefined) continue;
    throw new Error(
      `gateway.json declares the route "${route.path}" as httpProxy, which reaches its upstream by the URL var ` +
        `${JSON.stringify(route.kind.httpProxy?.urlBinding ?? "")}, and a workerd config holds no URL, so under workerd the route ` +
        `would reach nothing (ADR-0090 §5). Declare it as serviceBindingProxy, whose binding a connection of "${host.name}" gives (ADR-0075 §14)`,
    );
  }
  // Nor does one that names a service the cluster gives no binding for (§8).
  const peers = clusterServices(cluster, built.worker).map(({ name }) => name);
  for (const { by, field, name, url, instead } of declaredServiceNames(declaration)) {
    if (peers.includes(name)) continue;
    const says = name !== "" ? `names ${JSON.stringify(name)} as its ${field}, and the cluster gives the gateway no service of that name`
      : `gives no ${field}${url === "" ? "" : `, only the URL var ${JSON.stringify(url)}, and a workerd config holds no URL (ADR-0090 §5)`}`;
    const input = (cluster.inputs ?? []).find((i) => (name !== "" ? i.serviceBinding === name : url !== "" && i.urlBinding === url));
    throw new Error(
      `gateway.json: ${by}${input === undefined ? "" : `, which input "${input.name}" brings,`} ${says}, so under workerd it would reach nothing. A service is bound by an env row of ` +
        `"${host.name}" that names a connection (ADR-0075 §14), or by the serviceBinding of an input that runs in no bundle ` +
        `(§17). ${peers.length === 0 ? "This cluster declares neither" : `This cluster's are ${peers.join(", ")}`} (ADR-0090 §8)` +
        (instead === undefined ? "" : `. A server outside the cluster is asked through the vault service ${input === undefined ? "a backend" : "an input"} names as its ${instead} (ADR-0092)`),
    );
  }

  // §8: a text the declaration names is bound here, as a value of the
  // configuration is, unless the template binds it as a text already. So is
  // the variable the host's key source names (§5, amended 2026-12-20).
  const keyVariable = keySourceVariable(host);
  const written = [];
  let bound = [];
  let generated = new Map();
  if (textNames.length > 0 || keyVariable !== null) {
    bound = templateBindings(template, kind, built.fields.bindings);
    generated = new Map([
      ...Object.values(GATEWAY_BINDINGS).map((name) => [name, "a binding the render writes (ADR-0090 §2, §6)"]),
      ...configConnections(cluster, [built.worker])
        .filter((r) => r.worker === built.worker)
        .map((r) => [r.name, `the binding of connection "${r.connection}", a service (ADR-0075 §14)`]),
      ...inputBindings(cluster, [built.worker]).map((r) => [r.name, `the binding of ${r.inputs.length === 1 ? "input" : "inputs"} ${r.inputs.map((i) => `"${i}"`).join(", ")}, a service (ADR-0075 §17)`]),
    ]);
  }
  for (const { field, name, secret } of textNames) {
    // A text may be one the template binds. A secret is a binding of its own:
    // the vault sends what it holds to an upstream (ADR-0058).
    const inTemplate = bound.find((b) => b.name === name && (secret || (b.member !== "text" && b.member !== "fromEnvironment")));
    const text = secret ? textNames.find((t) => t.name === name && !t.secret) : undefined;
    const taken =
      generated.get(name) ??
      (inTemplate === undefined ? undefined : `a binding config.capnp writes as ${inTemplate.member}`) ??
      (text === undefined ? undefined : `the text it names as ${text.field}`);
    if (taken !== undefined) {
      throw new Error(
        `gateway.json names "${name}" as ${field}, which the gateway's Worker reads as a ${secret ? "secret" : "text"}, and "${name}" is ${taken}. ` +
          `Name another in cluster.toml's ${secret ? "[[gateway.vaultProxyServices]]" : "[gateway.actor]"} (ADR-0090 §8)`,
      );
    }
    if (![...bound, ...written].some((b) => b.name === name)) written.push({ field, name });
  }

  // §5, amended 2026-12-20: the vault's key is the variable a literal env://
  // key source names. It is a secret of the host's, bound as a value is, and
  // a binding of its own.
  const rows = gatewayValueRows(host);
  if (keyVariable !== null) {
    const where = `bundle "${host.name}" declares ${KEY_SOURCE_BINDING} as "env://${keyVariable}", so the vault reads its key from the variable "${keyVariable}"`;
    const inTemplate = bound.find((b) => b.name === keyVariable);
    const declared = textNames.find((t) => t.name === keyVariable);
    const taken =
      generated.get(keyVariable) ??
      (inTemplate === undefined ? undefined : `a binding config.capnp writes as ${inTemplate.member}`) ??
      (declared === undefined ? undefined : `the ${declared.secret ? "secret" : "text"} gateway.json names as ${declared.field}`);
    if (taken !== undefined) {
      throw new Error(`${where}, and "${keyVariable}" is ${taken}. The key is a binding of its own: name another variable (ADR-0014, ADR-0090 §5)`);
    }
    const row = rows.find((r) => r.name === keyVariable);
    if (row === undefined) {
      throw new Error(
        `${where}, and it declares no env row of that name, so the vault would read no key. Declare the row as a secret, ` +
          `\`name = "${keyVariable}"\` with \`secret\` naming the secret that holds the key, which the placement sets (ADR-0014, ADR-0074 §4, ADR-0090 §5)`,
      );
    }
    if (envSource(row) !== "secret") {
      throw new Error(
        `${where}, and it declares "${keyVariable}" as a literal, so the key would be written in cluster.toml and in what is ` +
          `rendered from it. Declare the row as a secret, which the placement sets from its store (ADR-0014, amendment of 2026-05-12; ADR-0074 §4)`,
      );
    }
  }

  // §5, amended 2026-12-29: so is each secret the code reads by its own name,
  // and the credential of each of the vault's services (ADR-0058).
  const secrets = new Set([...SECRET_BINDINGS, ...textNames.filter((t) => t.secret).map((t) => t.name)]);
  for (const { name } of rows.filter((r) => secrets.has(r.name) && envSource(r) !== "secret")) {
    throw new Error(
      `bundle "${host.name}" declares ${name} as a literal, and it is a secret, so it would be written in cluster.toml and in ` +
        `what is rendered from it. Declare the row as a secret, \`name = "${name}"\` with \`secret\` naming the secret that ` +
        `holds it, which the placement sets from its store (ADR-0074 §4, ADR-0090 §5)`,
    );
  }

  // ADR-0019, amended 2026-12-23: the vault asks the key helper with the
  // caller token KEK_HELPER_TOKEN binds, and asks it nothing without one.
  const keyScheme = keySourceHelperScheme(host);
  if (keyScheme !== null && !rows.some((r) => r.name === HELPER_TOKEN_BINDING)) {
    throw new Error(
      `bundle "${host.name}" declares ${KEY_SOURCE_BINDING} as a key the helper resolves (${keyScheme}), and declares no env ` +
        `row ${HELPER_TOKEN_BINDING}, so the vault would refuse it: it asks the helper nothing without a caller token. Declare ` +
        `the row as a secret, \`name = "${HELPER_TOKEN_BINDING}"\` with \`secret\` naming the secret that holds the token, ` +
        `and give the helper the same token (ADR-0019, amended 2026-12-23)`,
    );
  }

  // §5: a configuration value is the host's, and only a declared one is read.
  const environment = environmentBindings(template, kind, built.fields.bindings);
  const given = new Set(rows.map((row) => row.name));
  for (const name of given) {
    if (environment.some((b) => b.name === name) || written.some((w) => w.name === name) || name === keyVariable) continue;
    const takes = [...environment.map((b) => b.name), ...written.map((w) => w.name)];
    const secret = envSource(rows.find((r) => r.name === name)) === "secret";
    throw new Error(
      `bundle "${host.name}" runs the gateway, and its env row "${name}" is bound to no connection, so it is a value of ` +
        `the gateway's configuration, and neither config.capnp nor gateway.json takes one of that name from its environment` +
        (takes.length === 0 ? "" : `: they take ${takes.map((n) => `"${n}"`).join(", ")}`) +
        `. A Worker reads a variable only through a binding (ADR-0090 §5, §8)` +
        (secret && keyVariable === null && environment.some((b) => b.name === KEY_SOURCE_BINDING)
          ? `. If "${name}" holds the vault's key, declare ${KEY_SOURCE_BINDING} as the literal "env://${name}": the render binds the variable a literal key source names (ADR-0014, ADR-0090 §5)`
          : ""),
    );
  }

  const sockets = socketsOf(host, built.worker);
  const socketIndent = indentAt(template, socketFields[0].at);
  const bindingIndent = indentAt(template, built.bindingsMarker);
  const end = headerEnd(template, kind);
  const edits = [
    // The header names this file and what it is written from.
    {
      start: 0,
      end,
      text: [
        `# gateway/config.capnp — the workerd config of "${host.name}", the bundle that runs`,
        `# the gateway (ADR-0090 §2). Written by \`cloister cluster generate\` from`,
        `# cluster.toml and config.capnp, the template of the gateway's Worker, in the`,
        `# checkout it ran from. Do not edit it: edit cluster.toml, and run`,
        `# \`cloister cluster generate\`.`,
        `#`,
        `# The Worker's code is the image's: \`Code\` is its code.capnp, found under`,
        `# workerd's import path (-I${GATEWAY_IMPORT_PATH}). A placement gives this directory to`,
        `# "${host.name}" at ${GATEWAY_MOUNT}, read-only, and the image serves this file`,
        `# from there.`,
        `#`,
        `# A binding the template takes from the environment is a value of the`,
        `# gateway's configuration (ADR-0090 §5). It is taken \`fromEnvironment\` here`,
        `# when "${host.name}" declares the value, which the placement sets in its`,
        `# environment, and is the empty text when it does not.${written.length === 0 ? "" : " So is each"}`,
        ...(written.length === 0 ? [] : [`# text gateway.json names: the actor's public key, or a vault service's credential (§8).`]),
        ...(keyVariable === null
          ? []
          : [
              `# The vault's key is the variable "${host.name}"'s ${KEY_SOURCE_BINDING} names,`,
              `# a secret the placement sets, taken \`fromEnvironment\` too (ADR-0014, §5).`,
            ]),
        ``,
        ``,
      ].join("\n"),
    },
    { start: usingEnd, end: usingEnd, text: `\nusing Code = import "${CODE_IMPORT}";` },
    ...CODE_FIELDS.map((name) => ({ start: built.fields[name].valueStart, end: built.fields[name].valueEnd, text: `Code.${name}` })),
    // Where the Worker's requests go when they name no binding (ADR-0078 §10).
    { start: outbound.valueStart, end: outbound.valueEnd, text: capnpString(callsOutside(host) ? INTERNET_SERVICE : NO_NETWORK_SERVICE) },
    ...environment.filter((b) => !given.has(b.name)).map((b) => ({ start: b.field.at, end: b.field.valueEnd, text: 'text = ""' })),
    {
      start: socketFields[0].valueStart,
      end: socketFields[0].valueEnd,
      text: [
        "[",
        ...sockets.flatMap((s) => [
          `${socketIndent}  # Generated from cluster.toml (ADR-0090 §2): bundle "${host.name}", port "${s.name}".`,
          `${socketIndent}  ( name = ${capnpString(s.name)}, address = ${capnpString(s.address)}, http = (), service = ${capnpString(s.worker)} ),`,
        ]),
        `${socketIndent}]`,
      ].join("\n"),
    },
    {
      start: lineStart(template, built.bindingsMarker),
      end: lineStart(template, built.bindingsMarker),
      text: [
        `${bindingIndent}# Generated by \`cloister cluster generate\` (ADR-0090 §2, §6): the gateway's`,
        `${bindingIndent}# declaration, and the digests of the template this config was rendered`,
        `${bindingIndent}# with and of the one the image's code was built with. The gateway reads`,
        `${bindingIndent}# all three when it starts.`,
        `${bindingIndent}( name = "${GATEWAY_BINDINGS.declaration}", json = embed ${capnpString(GATEWAY_FILES.declaration)} ),`,
        `${bindingIndent}( name = "${GATEWAY_BINDINGS.rendered}", text = ${capnpString(templateDigest(template))} ),`,
        `${bindingIndent}( name = "${GATEWAY_BINDINGS.built}", text = Code.templateDigest ),`,
        `${bindingIndent}# The authority the host dials each binding at, which every placement`,
        `${bindingIndent}# sets in the host's environment from the addresses it gives. The gateway`,
        `${bindingIndent}# reads it when it starts, and names it in each request (ADR-0075 §18).`,
        `${bindingIndent}( name = "${GATEWAY_BINDINGS.authorities}", fromEnvironment = "${GATEWAY_BINDINGS.authorities}" ),`,
        `${bindingIndent}# The name the host has on its placement's network, which the placement`,
        `${bindingIndent}# sets there too, and the gateway answers to (ADR-0002, ADR-0075 §18).`,
        `${bindingIndent}( name = "${GATEWAY_BINDINGS.names}", fromEnvironment = "${GATEWAY_BINDINGS.names}" ),`,
        ...written.flatMap(({ field, name }) => [
          `${bindingIndent}# Named by gateway.json as ${field} (ADR-0090 §8).`,
          `${bindingIndent}# ${given.has(name) ? `"${host.name}" declares its value, which the placement sets (§5).` : `"${host.name}" declares no value of that name, so it is empty (§5).`}`,
          `${bindingIndent}( name = ${capnpString(name)}, ${given.has(name) ? `fromEnvironment = ${capnpString(name)}` : 'text = ""'} ),`,
        ]),
        ...(keyVariable === null
          ? []
          : [
              `${bindingIndent}# The vault's key: "${host.name}" declares ${KEY_SOURCE_BINDING} as "env://${keyVariable}",`,
              `${bindingIndent}# and "${keyVariable}" as a secret, which the placement sets (ADR-0014, ADR-0090 §5).`,
              `${bindingIndent}( name = ${capnpString(keyVariable)}, fromEnvironment = ${capnpString(keyVariable)} ),`,
            ]),
        ``,
      ].join("\n"),
    },
  ].sort((a, b) => b.start - a.start);
  for (let i = 1; i < edits.length; i += 1) {
    if (edits[i].end > edits[i - 1].start) throw new Error(`config.capnp: two places the render writes overlap, at line ${lineOf(template, edits[i - 1].start)}`);
  }
  let out = template;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return emitConnectionBindings(out, cluster);
}
