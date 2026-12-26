// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A server a script of this repository starts says where it listens, and one
// that runs on its operator's machine listens on that machine's loopback
// (ADR-0078 §5, amended 2026-12-26). Under `wrangler dev` a Worker is given the
// host each request names (ADR-0002, amended 2026-12-26).
//
// Node's `listen`, given a port and no host, listens at every address of the
// machine, and nothing in the call says so. So each call of a member named
// `listen` in a tracked script, read with TypeScript's parser, writes where it
// listens where a reader sees it, by what Node reads: a `host` in the object
// literal that is its first argument, with nothing after it that may replace
// it; there, a `path`, a unix socket's, with no `port`, which Node reads
// first; or a host written as text after the port. In a script that is no
// test's, the host is 127.0.0.1: written so, or a constant of the script's own
// that TypeScript's checker says holds it. A test's server runs while its test
// does, and a test of a busy port listens elsewhere on purpose, so of a test's
// only the first half is held.
//
// `wrangler dev` listens where its config's `[dev]` says, `ip` for the Worker
// and `inspector_ip` for its debugger, and on this machine alone where it says
// nothing, by the pinned wrangler's own schema. So a tracked config names no
// address off this machine, and a launcher tells a Worker whose config is another
// repository's where to listen (`listenArgs`, cli/lib/dev/wrangler-listen.mjs).
// Wrangler writes a host of its own into each request where its config gives it
// one, `[dev] host` or else the first route's, and the Worker reads that one
// whatever the request named. So a tracked config gives none: a gateway under it
// would find each request sent to a name of its own.
//
// What is not read here: a member named `listen` that is read and not called
// (a port's number has that name too), a program a script writes as text for
// another process to run, and a server that is another program. What
// `task serve:local` gives workerd, the ports `task image:run` and the
// integration matrix publish of a container, and what each launcher tells
// `wrangler dev` are held by tests of each (dev/test/,
// cli/test/harness/run-ends.test.mjs).
//
// Run with:
//   node --test lint/test/server-addresses.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";
import ts from "typescript";

import { LOOPBACK } from "../../cli/lib/cluster/connections.mjs";
import { parseScript, trackedScripts } from "../lib/scripts.mjs";
import { isTestFile, trackedFiles } from "../lib/tracked-files.mjs";
import { lineOf } from "../lib/trust-surface.mjs";
import { repository } from "./fixtures/repository.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Each script that is no test's and listens elsewhere than on loopback, and why. An entry no call needs is refused. */
const ELSEWHERE = Object.freeze({
  "cli/lib/ports.mjs":
    "it asks whether a port is free, and binds it for as long as that takes at each address a server might hold it at, the wildcard ones among them; it closes what connects",
});

/** Whether `node` calls a member named `listen`, however the member is written. */
function callsListen(node) {
  if (!ts.isCallExpression(node)) return false;
  let callee = node.expression;
  while (ts.isParenthesizedExpression(callee) || ts.isNonNullExpression(callee)) callee = callee.expression;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text === "listen";
  return ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) && callee.argumentExpression.text === "listen";
}

/** Every call of a member named `listen` in `source`. */
function listenCalls(source) {
  const calls = [];
  const visit = (node) => {
    if (callsListen(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

/** The name of an object literal's property as it is written there, or null for a spread or a computed name, which may be any. */
function writtenName(property) {
  const { name } = property;
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : null;
}

/**
 * Where `call` says its server listens, by what Node's `listen` reads: a unix
 * socket's path, the expression of the host it names, or null where it says
 * neither, or something in it may say otherwise.
 */
function named(call, checker) {
  const [first, second] = call.arguments;
  if (first !== undefined && ts.isObjectLiteralExpression(first)) {
    const names = first.properties.map(writtenName);
    // Options that hold a port listen at it, whatever path they hold.
    if (names.includes("path") && !names.includes("port") && !names.includes(null)) return { path: true };
    // The last property of a name is the one the object has.
    const host = names.lastIndexOf("host");
    return host === -1 || names.includes(null, host) ? null : { host: first.properties[host] };
  }
  if (second === undefined || !ts.isStringLiteralLike(second)) return null;
  // A first argument that is an object is the options, and no host follows it.
  return checker.getTypeAtLocation(first).flags & ts.TypeFlags.Object ? null : { host: second };
}

/** The text the checker says `host` is: an argument, or an object literal's property. Null for a value it cannot say. */
function hostText(checker, host) {
  if (ts.isShorthandPropertyAssignment(host)) {
    const type = checker.getTypeOfSymbolAtLocation(checker.getShorthandAssignmentValueSymbol(host), host);
    return type.isStringLiteral() ? type.value : null;
  }
  const type = checker.getTypeAtLocation(ts.isPropertyAssignment(host) ? host.initializer : host);
  return type.isStringLiteral() ? type.value : null;
}

/**
 * What is refused of where the servers of the checkout at `root` listen, each
 * as `<file>:<line>: <why>`, and the scripts that start one.
 */
function readServers(root, elsewhere = ELSEWHERE) {
  const starting = trackedScripts(root).filter((file) => listenCalls(parseScript(file, readFileSync(join(root, file), "utf8"))).length > 0);
  // Each script is read alone: a constant another file holds is no text to
  // whoever reads this one.
  const program = ts.createProgram({ rootNames: starting.map((file) => join(root, file)), options: { allowJs: true, noEmit: true, noLib: true, noResolve: true } });
  const checker = program.getTypeChecker();
  const refused = [];
  const used = new Set();
  for (const file of starting) {
    for (const call of listenCalls(program.getSourceFile(join(root, file)))) {
      const at = `${file}:${lineOf(call)}`;
      const where = named(call, checker);
      if (where === null) {
        refused.push(`${at}: names no host and no path, and Node listens at every address where it is given neither: write { host, port } or { path }`);
        continue;
      }
      if (where.host === undefined || isTestFile(file)) continue;
      const text = hostText(checker, where.host);
      if (text === LOOPBACK) continue;
      if (Object.hasOwn(elsewhere, file)) used.add(file);
      else refused.push(`${at}: listens at ${text === null ? "a host this reads no text of" : JSON.stringify(text)}, and what runs on its operator's machine listens at ${LOOPBACK}`);
    }
  }
  for (const file of Object.keys(elsewhere)) {
    if (!used.has(file)) refused.push(`${file}: is listed as listening elsewhere, and no call there does: remove its entry`);
  }
  return { refused, starting };
}

test("the tree passes: every server a tracked script starts says where it listens, and each that is no test's listens on this machine's loopback", () => {
  const { refused, starting } = readServers(ROOT);
  assert.deepEqual(refused, []);
  // The reading finds servers: the harness shim's, the companion stub's, and
  // this repository's tests' own.
  const missed = ["src/harness-shim/index.ts", "dev/stub-companion.mjs", "gen/test/emit-workerd-code.test.mjs"].filter((file) => !starting.includes(file));
  assert.deepEqual(missed, [], "a script that starts a server was not read as starting one");
});

/** A checkout holding `files`, and what is refused of it. */
const refusedIn = (t, files, elsewhere = {}) => readServers(repository(t, files), elsewhere).refused;

test("a call that names neither a host nor a path is refused, in a test too, however listen is written", (t) => {
  const calls = [
    "server.listen(PORT, ready);",
    "server.listen(PORT);",
    "server.listen();",
    "server.listen({ port: PORT }, ready);",
    "server.listen({ ...address }, ready);",
    "server.listen(address, ready);",
    'server["listen"](PORT);',
    "server?.listen(PORT, 128, ready);",
    "createServer(answer).listen(PORT);",
    "(server.listen)(PORT);",
    // What may give another host than the one a reader sees, or a port.
    'server.listen({ host: "127.0.0.1", port: PORT, ...address });',
    'server.listen({ host: "127.0.0.1", port: PORT, [key]: "0.0.0.0" });',
    "server.listen({ path, port: undefined });",
    "server.listen({ ...address, path });",
    'const everywhere = { port: PORT }; server.listen(everywhere, "127.0.0.1");',
  ];
  // Not a server's: a member of the name that is read, and a function's own.
  const others = ["number = port.listen;", "listen(PORT);"];
  const unsaid = (file, lines) => lines.map((_, i) => `${file}:${i + 1}: names no host and no path, and Node listens at every address where it is given neither: write { host, port } or { path }`);
  const inTests = { "dev/test/server.test.mjs": ["server.listen(0, done);", "server.listen({ port: 0 });"], "test/server.test.ts": ["server.listen(0);", "server.listen!(0);"] };
  const files = { "dev/server.mjs": [...calls, ...others], ...inTests };
  assert.deepEqual(
    refusedIn(t, Object.fromEntries(Object.entries(files).map(([file, lines]) => [file, `${lines.join("\n")}\n`]))),
    [...unsaid("dev/server.mjs", calls), ...Object.entries(inTests).flatMap(([file, lines]) => unsaid(file, lines))],
  );
});

test("a host is read where the call writes it, or from a constant of its own file, and outside a test it is loopback", (t) => {
  const unread = "a host this reads no text of";
  // Each call, and where it listens when that is not this machine's loopback.
  const calls = [
    ['server.listen({ host: "127.0.0.1", port: PORT }, ready);'],
    ['server.listen({ port: PORT, "host": `127.0.0.1` });'],
    ['server.listen(PORT, "127.0.0.1", ready);'],
    ["server.listen({ host: HOST, port: PORT }, ready);"],
    ["server.listen({ host, port: PORT }, ready);"],
    ['server.listen({ ...address, host: "127.0.0.1" });'],
    ["server.listen({ path }, ready);"],
    ['server.listen({ path: "/run/x.sock", host: "0.0.0.0" });'],
    ['server.listen({ host: "0.0.0.0", port: PORT }, ready);', '"0.0.0.0"'],
    ['server.listen({ path, host: "0.0.0.0", port: PORT });', '"0.0.0.0"'],
    ['server.listen({ host: "127.0.0.1", port: PORT, host: "0.0.0.0" });', '"0.0.0.0"'],
    ['server.listen(PORT, "::");', '"::"'],
    ['server.listen({ host: "localhost", port: PORT });', '"localhost"'],
    ["server.listen({ host: EVERYWHERE, port: PORT });", '"0.0.0.0"'],
    ["server.listen({ host: IMPORTED, port: PORT });", unread],
    ["server.listen({ host: process.env.HOST, port: PORT });", unread],
    ['server.listen({ host: PORT ? "127.0.0.1" : "0.0.0.0", port: PORT });', unread],
    ["server.listen({ host() {}, port: PORT });", unread],
  ];
  const before = ['import { IMPORTED } from "./addresses.mjs";', 'const HOST = "127.0.0.1", host = "127.0.0.1", EVERYWHERE = "0.0.0.0";'];
  const script = [...before, ...calls.map(([call]) => call), ""].join("\n");
  assert.deepEqual(
    refusedIn(t, { "dev/server.mjs": script, "dev/addresses.mjs": 'export const IMPORTED = "127.0.0.1";\n' }),
    calls.flatMap(([, where], i) => (where === undefined ? [] : [`dev/server.mjs:${before.length + i + 1}: listens at ${where}, and what runs on its operator's machine listens at 127.0.0.1`])),
  );
  // The same calls in a test's file each say where they listen, which is all
  // that is asked of one.
  assert.deepEqual(refusedIn(t, { "dev/test/server.test.mjs": script }), []);
});

test("a constant a nearer declaration shadows is read as that declaration's", (t) => {
  assert.deepEqual(
    refusedIn(t, {
      "dev/server.mjs": ['const HOST = "127.0.0.1";', 'export function serve(server, HOST = "0.0.0.0") {', "  server.listen({ host: HOST, port: 0 });", "}", "server.listen({ host: HOST, port: 0 });", ""].join("\n"),
    }),
    ["dev/server.mjs:3: listens at a host this reads no text of, and what runs on its operator's machine listens at 127.0.0.1"],
  );
});

test("a listed script may listen elsewhere, and says where all the same, and an entry no call needs is refused", (t) => {
  const elsewhere = { "dev/probe.mjs": "a probe", "dev/quiet.mjs": "no longer" };
  assert.deepEqual(
    refusedIn(t, { "dev/probe.mjs": 'server.listen({ host: "0.0.0.0", port: 0 });\nserver.listen(0);\n', "dev/quiet.mjs": 'server.listen({ host: "127.0.0.1", port: 0 });\n' }, elsewhere),
    [
      "dev/probe.mjs:2: names no host and no path, and Node listens at every address where it is given neither: write { host, port } or { path }",
      "dev/quiet.mjs: is listed as listening elsewhere, and no call there does: remove its entry",
    ],
  );
});

// ── wrangler dev ──────────────────────────────────────────────────────────

/** The settings of a config's `[dev]` that say where `wrangler dev` listens. */
const DEV_ADDRESSES = Object.freeze(["ip", "inspector_ip"]);

/** Whether `host` names this machine alone, as wrangler and Node resolve it. */
const isLoopback = (host) => host === LOOPBACK || host === "localhost" || host === "::1";

/** Each address a wrangler config's text gives `wrangler dev` that is not this machine's loopback, as `<setting> = <value>`. */
function devElsewhere(text) {
  const dev = parseToml(text).dev ?? {};
  return DEV_ADDRESSES.filter((name) => dev[name] !== undefined && !isLoopback(dev[name])).map((name) => `${name} = ${JSON.stringify(dev[name])}`);
}

/** The settings that publish a Worker to a route, whose host `wrangler dev` writes into each request. */
const ROUTES = Object.freeze(["route", "routes"]);

/** Each setting of a wrangler config's text that gives `wrangler dev` a host to write into a request, by its key: a route's, the config's own and each environment's, and `[dev] host`. */
function devHosts(text) {
  const config = parseToml(text);
  const tables = [["", config], ...Object.entries(config.env ?? {}).map(([name, table]) => [`env.${name}.`, table])];
  return [
    ...tables.flatMap(([at, table]) => ROUTES.filter((name) => table[name] !== undefined).map((name) => `${at}${name}`)),
    ...(config.dev?.host === undefined ? [] : ["dev.host"]),
  ];
}

/** What `read` finds in the text of each tracked wrangler config, after the file's path. */
function inConfigs(read) {
  const configs = trackedFiles(ROOT).filter((file) => basename(file) === "wrangler.toml");
  assert.ok(configs.includes("wrangler.toml"), `the root's wrangler.toml is not among ${JSON.stringify(configs)}`);
  return configs.flatMap((file) => read(readFileSync(join(ROOT, file), "utf8")).map((said) => `${file}: ${said}`));
}

/** The pinned wrangler's own schema of its config: each table's settings, by the table's name there. */
const wranglerTables = () => createRequire(import.meta.url)("wrangler/config-schema.json").definitions;

test("no tracked wrangler.toml has wrangler dev listen anywhere but this machine's loopback, where the pinned wrangler listens when a config names no address", () => {
  assert.deepEqual(inConfigs((text) => devElsewhere(text).map((said) => `[dev] ${said}`)), []);

  // What wrangler says of its own defaults, for the config it reads here.
  const { ip, inspector_ip: inspector, ...rest } = wranglerTables().RawDevConfig.properties;
  assert.deepEqual([ip.default, inspector.default].map(isLoopback), [true, true], "the pinned wrangler's defaults listen elsewhere: name an address in each config");
  // A setting it gains that names an address is one this test must read.
  assert.deepEqual(Object.keys(rest).filter((name) => /(^|_)ip$/.test(name)), []);
});

test("an address in a config's [dev] is read, the Worker's and its debugger's", () => {
  assert.deepEqual(devElsewhere('name = "x"\n'), []);
  assert.deepEqual(devElsewhere('[dev]\nport = 8787\nip = "localhost"\ninspector_ip = "::1"\n'), []);
  assert.deepEqual(devElsewhere('[dev]\nip = "0.0.0.0"\ninspector_ip = "*"\n'), ['ip = "0.0.0.0"', 'inspector_ip = "*"']);
});

test("no tracked wrangler.toml gives wrangler dev a host to write into a request, so a Worker under it reads the host each request names (ADR-0002, amended 2026-12-26)", () => {
  assert.deepEqual(inConfigs(devHosts), [], "a deploy is given its route on the command line: wrangler deploy --routes, or --domains");

  // Where wrangler reads each: one it moves is one this test must follow.
  const { RawConfig, RawEnvironment, RawDevConfig } = wranglerTables();
  const reads = (table, ...names) => names.filter((name) => name in table.properties);
  assert.deepEqual([reads(RawConfig, ...ROUTES, "dev", "env"), reads(RawEnvironment, ...ROUTES, "dev"), reads(RawDevConfig, "host")], [
    [...ROUTES, "dev", "env"], [...ROUTES], ["host"],
  ]);
});

test("a host a config gives wrangler dev is read, a route's of any environment among them", () => {
  assert.deepEqual(devHosts('name = "x"\nworkers_dev = true\n[dev]\nport = 8787\n[env.staging]\nname = "y"\n'), []);
  assert.deepEqual(devHosts('route = "a.example/*"\n[dev]\nhost = "b.example"\n[env.staging]\nroutes = ["d.example/*"]\n[env.production]\nroute = { pattern = "c.example", custom_domain = true }\n'), [
    "route", "env.staging.routes", "env.production.route", "dev.host",
  ]);
});
