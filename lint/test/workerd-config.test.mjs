// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/lib/workerd-config.mjs reads a workerd config "as workerd reads it".
// `capnp eval` leaves out a field that holds a struct, a list or text unless
// the config sets it, and workerd reads that field's default from the schema.
// These tests hold the module to the pinned schema on exactly that.
//
// Run with:
//   node --test lint/test/workerd-config.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  IMPLICIT_SERVICE,
  IMPLICIT_SERVICE_TEXT,
  IMPLICIT_TLS,
  defaultGlobalOutbound,
  evalWorkerdConfig,
  evalWorkerdValue,
  fieldsSetOutside,
  networkAllow,
  unsetValue,
  workerdSchemaFile,
} from "../lib/workerd-config.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The schema's text, without its comments. */
function schemaCode() {
  return readFileSync(workerdSchemaFile(ROOT), "utf8").split("\n").map((line) => {
    const at = line.indexOf("#");
    return at < 0 ? line : line.slice(0, at);
  }).join("\n");
}

/** The schema's comments, as one line of text. */
function schemaComments() {
  return readFileSync(workerdSchemaFile(ROOT), "utf8").split("\n").map((line) => {
    const at = line.indexOf("#");
    return at < 0 ? "" : line.slice(at + 1).trim();
  }).filter((line) => line !== "").join(" ");
}

/** Evaluate `source`, a workerd config, against the repository's workerd schema. */
function evalSource(source) {
  const dir = mkdtempSync(join(tmpdir(), "workerd-config-test-"));
  try {
    const file = join(dir, "config.capnp");
    writeFileSync(file, source);
    return evalWorkerdConfig(file, ROOT);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const WORKER = `compatibilityDate = "2025-01-01", modules = [ ( name = "w.js", esModule = "export default {}" ) ]`;

test("the pinned schema's defaults that capnp eval leaves out are the three this module accounts for", () => {
  // Every field the schema gives a default, as `name @N :Type = value`.
  const declared = [...schemaCode().matchAll(/(\w+)\s+@(\d+)\s*:\s*([^=;]+?)\s*=\s*([^;]+?)\s*;/g)]
    .map(([, name, ordinal, type, value]) => ({ name, ordinal, type, value }));
  assert.ok(declared.length > 0, "found no field with a default, so nothing was compared");
  // A number or a boolean is in the struct's data section, and capnp eval
  // prints it whether or not the config sets it.
  const scalar = /^(Bool|U?Int(8|16|32|64)|Float(32|64))$/;
  const rest = declared.filter((f) => !scalar.test(f.type)).map((f) => `${f.name} @${f.ordinal} :${f.type} = ${f.value}`).sort();
  assert.deepEqual(rest, [
    // Left out by capnp eval. No rail reads a wrapped binding's entrypoint.
    'entrypoint @1 :Text = "default"',
    // Left out by capnp eval. networkAllow gives null for it, never [].
    'allow @0 :List(Text) = ["public"]',
    // Left out by capnp eval. evalWorkerdConfig writes it in.
    'globalOutbound @6 :ServiceDesignator = "internet"',
    // Enums: printed whether or not the config sets them (checked below).
    "minVersion @4 :Version = goodDefault",
    "style @0 :Style = host",
    "tlsMode @9 :TcpTlsMode = implicit",
  ].sort(), "the pinned workerd schema declares a default this module does not account for. Evaluate a config that leaves the field unset: if capnp eval leaves it out, say in lint/lib/workerd-config.mjs what a rail must read for it");
});

test("capnp eval prints an unset number, boolean, enum and union member, and leaves out any other unset text, list or struct", () => {
  const config = evalSource(`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    ( name = "w", worker = ( ${WORKER}, bindings = [ ( name = "W", wrapped = ( moduleName = "m" ) ) ] ) ),
    ( name = "d", disk = ( path = "/x" ) ),
    ( name = "t", external = ( https = ( tlsOptions = () ) ) ),
    ( name = "n", network = () ),
  ],
  sockets = [ ( name = "s", address = "127.0.0.1:0", tcp = (), service = "w" ), ( name = "h", address = "127.0.0.1:0", http = (), service = "w" ) ],
);
`);
  const service = (name) => config.services.find((s) => s.name === name);
  assert.deepEqual(service("d").disk, { path: "/x", writable: false, allowDotfiles: false }, "an unset boolean is printed");
  assert.equal(service("t").external.https.tlsOptions.minVersion, "goodDefault", "an unset enum is printed, as its default");
  assert.deepEqual(config.sockets.map((s) => (s.tcp ?? s.http)[s.tcp ? "tlsMode" : "style"]), ["implicit", "host"], "an unset enum is printed, as its default");
  assert.deepEqual(service("w").worker.bindings[0].wrapped, { moduleName: "m" }, "unset text with a default is left out");
  assert.deepEqual(service("n").network, {}, "an unset list with a default is left out");
  assert.deepEqual(service("w").worker.durableObjectStorage, { none: null }, "a union prints the member it is at");
  assert.equal(service("w").worker.cacheApiOutbound, undefined, "an unset struct with no default is left out");
});

test("a value of the schema evaluates as it does inside a config", () => {
  const text = `( name = "n", network = ( allow = ["local"] ) )`;
  const inConfig = evalSource(`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = ( services = [ ${text} ] );
`).services[0];
  assert.deepEqual(evalWorkerdValue(ROOT, "Service", text), inConfig);
  assert.deepEqual(inConfig, { name: "n", network: { allow: ["local"] } });
});

test("a Worker that sets no globalOutbound is read with the schema's default, and one that sets it is left as written", () => {
  const fallback = defaultGlobalOutbound(ROOT);
  const config = evalSource(`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    ( name = "unset", worker = ( ${WORKER} ) ),
    ( name = "set", worker = ( ${WORKER}, globalOutbound = "elsewhere" ) ),
    ( name = "elsewhere", network = ( allow = [] ) ),
  ],
);
`);
  const worker = (name) => config.services.find((s) => s.name === name).worker;
  assert.deepEqual(worker("unset").globalOutbound, fallback);
  assert.equal(worker("set").globalOutbound.name, "elsewhere");
  assert.equal(config.services.find((s) => s.name === "elsewhere").worker, undefined, "a service that is not a Worker gets no globalOutbound");
});

test("the schema's default global outbound is the service workerd defines itself", () => {
  // Both are "internet" in the pinned workerd. The first is read from the
  // schema; the second is prose there, written into the module.
  assert.equal(defaultGlobalOutbound(ROOT).name, IMPLICIT_SERVICE);
  assert.ok(
    schemaComments().includes(`If you do not define any service called "${IMPLICIT_SERVICE}", one is defined implicitly, representing the ability to access public internet servers.`),
    "the pinned workerd schema no longer says, in these words, that it defines this service itself. Read what it says now, and bring IMPLICIT_SERVICE and Inv 1's message to it",
  );
});

test("the schema writes the service workerd defines itself out, and IMPLICIT_SERVICE_TEXT is that definition", () => {
  // Inv 22 holds a config's "internet" to this text. It is prose in the
  // schema, a comment on Config.services, with a comment of its own inside.
  const note = "# Allows connections to publicly-routable addresses only.";
  const written = `( name = "${IMPLICIT_SERVICE}", network = ( allow = ["public"],   ${note} tlsOptions = (trustBrowserCas = true) ) )`;
  assert.ok(
    schemaComments().includes(`An explicit definition would look like: ${written} The "${IMPLICIT_SERVICE}" service backs the global \`fetch()\` function in a Worker`),
    "the pinned workerd schema no longer writes its own service out in these words. Read what it says now, and bring IMPLICIT_SERVICE_TEXT, IMPLICIT_TLS, config.capnp's service and Inv 22 to it",
  );
  const definition = written.replace(note, () => "");
  assert.deepEqual(evalWorkerdValue(ROOT, "Service", IMPLICIT_SERVICE_TEXT), evalWorkerdValue(ROOT, "Service", definition));
  // The TLS options are the definition's, and nothing beside what they set
  // differs from options that set nothing.
  const service = evalWorkerdValue(ROOT, "Service", IMPLICIT_SERVICE_TEXT);
  assert.deepEqual(service.network.tlsOptions, evalWorkerdValue(ROOT, "TlsOptions", IMPLICIT_TLS));
  assert.deepEqual(fieldsSetOutside(service.network.tlsOptions, unsetValue(ROOT, "TlsOptions"), []), ["trustBrowserCas"]);
  assert.deepEqual(networkAllow(service), ["public"]);
});

test("the schema says a network service looks a hostname up before it applies its allow list", () => {
  // Why Inv 1 accepts no `network` service as a cluster-tier Worker's global
  // outbound, one that allows nothing included: the lookup itself carries the
  // name the Worker chose to the host's resolver. ADR-0013's 2026-12-05
  // amendment records watching workerd do it.
  assert.ok(
    schemaComments().includes("In the case that the Worker specifies a DNS hostname rather than a raw address, these rules are used to filter the addresses returned by the lookup."),
    "the pinned workerd schema no longer says, in these words, that the allow list filters what a lookup returned. Read what it says now. If a network service that allows nothing no longer looks names up, Inv 1 and ADR-0013 can say so; until someone has watched it, they refuse it",
  );
});

test("a Worker's fields set outside a permitted list are named, with no list of the others", () => {
  const unset = unsetValue(ROOT, "Worker");
  // What capnp prints for a Worker that sets nothing: the member each of the
  // schema's three unions starts at, and no other field.
  assert.deepEqual(unset, { modules: [], durableObjectStorage: { none: null }, containerEngine: { none: null } },
    "the pinned workerd schema gives a Worker that sets nothing a field this test has not seen. A cluster-tier Worker that " +
    "sets it to anything else is already refused (lint:bundle-isolation Inv 1). Read what the field does, and say so in ADR-0013");
  const permitted = ["modules", "serviceWorkerScript", "compatibilityDate", "bindings", "globalOutbound"];

  const plain = evalWorkerdValue(ROOT, "Worker", `( ${WORKER}, globalOutbound = "elsewhere", bindings = [ ( name = "A", text = "b" ) ] )`);
  assert.deepEqual(fieldsSetOutside(plain, unset, permitted), []);
  assert.deepEqual(fieldsSetOutside(unset, unset, []), [], "a Worker that sets nothing sets no field");

  // Every other field of the pinned schema's Worker, set.
  const all = evalWorkerdValue(ROOT, "Worker", `(
    inherit = "other",
    compatibilityFlags = ["nodejs_compat"],
    cacheApiOutbound = "c",
    durableObjectNamespaces = [ ( className = "D", uniqueKey = "k" ) ],
    durableObjectUniqueKeyModifier = "m",
    durableObjectStorage = ( inMemory = void ),
    moduleFallback = "localhost:1",
    tails = ["t"],
    streamingTails = ["s"],
    containerEngine = ( localDocker = ( socketPath = "/run/docker.sock" ) ),
  )`);
  assert.deepEqual(fieldsSetOutside(all, unset, permitted), [
    "cacheApiOutbound",
    "compatibilityFlags",
    "containerEngine",
    "durableObjectNamespaces",
    "durableObjectStorage",
    "durableObjectUniqueKeyModifier",
    "inherit",
    "moduleFallback",
    "streamingTails",
    "tails",
  ]);
  // A union left at the member the schema starts it at is not set.
  assert.deepEqual(fieldsSetOutside({ ...plain, containerEngine: { none: null } }, unset, permitted), []);

  // A field a later workerd adds. One that holds a struct is in neither
  // Worker until a config sets it. One that holds a boolean is printed in
  // both, with the schema's value, until a config sets another.
  assert.deepEqual(fieldsSetOutside({ ...plain, laterField: { name: "x" } }, unset, permitted), ["laterField"]);
  const later = { ...unset, laterFlag: false };
  assert.deepEqual(fieldsSetOutside({ ...plain, laterFlag: false }, later, permitted), []);
  assert.deepEqual(fieldsSetOutside({ ...plain, laterFlag: true }, later, permitted), ["laterFlag"]);
});

test("the config's fields set beside its services and sockets are named, with no list of the others", () => {
  const unset = unsetValue(ROOT, "Config");
  // What capnp prints for a config that sets nothing: each field that is
  // neither a struct, a list nor text.
  assert.deepEqual(unset, { structuredLogging: false, shutdownDelayMs: 0 },
    "the pinned workerd schema gives a config that sets nothing a field this test has not seen. A config that sets it to " +
    "anything else is already refused (lint:bundle-isolation Inv 21). Read what the field does, and say so in ADR-0013");
  const permitted = ["services", "sockets"];

  const plain = evalWorkerdValue(ROOT, "Config", `(
    services = [ ( name = "main", worker = ( ${WORKER} ) ) ],
    sockets = [ ( name = "http", address = "127.0.0.1:0", http = (), service = "main" ) ],
  )`);
  assert.deepEqual(fieldsSetOutside(plain, unset, permitted), []);
  assert.deepEqual(fieldsSetOutside(unset, unset, []), [], "a config that sets nothing sets no field");

  // Every other field of the pinned schema's Config, set.
  const all = evalWorkerdValue(ROOT, "Config", `(
    v8Flags = ["--expose-gc"],
    extensions = [ ( modules = [ ( name = "x:y", esModule = "export default 1" ) ] ) ],
    autogates = ["workerd-autogate-test"],
    structuredLogging = true,
    logging = ( stdoutPrefix = "out: " ),
    cluster = ( address = "127.0.0.1:0" ),
    tracing = (),
    shutdownDelayMs = 1,
  )`);
  assert.deepEqual(fieldsSetOutside(all, unset, permitted), [
    "autogates", "cluster", "extensions", "logging", "shutdownDelayMs", "structuredLogging", "tracing", "v8Flags",
  ]);
  // A list written empty is a field set, as it is on a Worker. A boolean
  // written as the schema has it is not.
  assert.deepEqual(fieldsSetOutside(evalWorkerdValue(ROOT, "Config", "( autogates = [] )"), unset, permitted), ["autogates"]);
  assert.deepEqual(fieldsSetOutside(evalWorkerdValue(ROOT, "Config", "( structuredLogging = false )"), unset, permitted), []);
});

test("a module's kind is a member of a union, so a kind outside a permitted list is named, with no list of the others", () => {
  const unset = unsetValue(ROOT, "Worker.Module");
  // What capnp prints for a module that sets nothing: the member the
  // schema's union starts at, and no other field.
  assert.deepEqual(unset, { esModule: "" },
    "the pinned workerd schema gives a module that sets nothing a field this test has not seen. Read what it does, and " +
    "say so in ADR-0013");
  const permitted = ["name", "namedExports", "esModule", "commonJsModule", "text", "data", "wasm", "json"];

  for (const kind of [
    `esModule = "export default {}"`,
    `commonJsModule = "module.exports = {}", namedExports = ["a"]`,
    `text = "t"`,
    `data = 0x"00"`,
    `wasm = 0x"0061736d01000000"`,
    `json = "{}"`,
  ]) {
    assert.deepEqual(fieldsSetOutside(evalWorkerdValue(ROOT, "Worker.Module", `( name = "m", ${kind} )`), unset, permitted), [], kind);
  }
  // Every other member of the pinned schema's union, set. One set to the
  // empty text is set all the same.
  for (const [kind, text] of [
    ["obsolete", `obsolete = "x"`],
    ["pythonModule", `pythonModule = "x = 1"`],
    ["obsoletePythonRequirement", `obsoletePythonRequirement = ""`],
    ["bundled", `bundled = "/workerd/kv.js"`],
  ]) {
    assert.deepEqual(fieldsSetOutside(evalWorkerdValue(ROOT, "Worker.Module", `( name = "m", ${text} )`), unset, permitted), [kind], text);
  }
  // A kind a later workerd adds is a member no list here names.
  assert.deepEqual(fieldsSetOutside({ name: "m", laterKind: "x" }, unset, permitted), ["laterKind"]);
});

test("networkAllow gives a declared list, the empty one included, and null for one left to workerd", () => {
  assert.deepEqual(networkAllow({ name: "n", network: { allow: ["public"] } }), ["public"]);
  assert.deepEqual(networkAllow({ name: "n", network: { allow: [] } }), []);
  assert.equal(networkAllow({ name: "n", network: {} }), null);
  assert.equal(networkAllow({ name: "x", external: { address: "127.0.0.1:0" } }), null);
});
