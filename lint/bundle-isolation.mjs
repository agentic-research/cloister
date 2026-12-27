#!/usr/bin/env node
// lint/bundle-isolation.mjs
//
// Substrate-property lint for ADR-0013 (slice-grant enforcement via V8
// isolate + service-binding-as-syscall). Companion to
// lint-timing-invariants.mjs (security class). Per
// cloister-ac30e7 — the prevention layer that makes db99cd (notme
// co-location) safe.
//
// Background: ADR-0013 ratifies that a workerd-bundle Worker in cloister
// is held by V8 isolate boundary + workerd binding restriction. A
// "compromised" cluster-tier bundle gets ONLY the bindings its manifest
// declares — nothing else. This lint enforces that invariant at the
// manifest level so a misconfigured config.capnp can't silently widen
// the sandbox.
//
// ── Invariants checked ────────────────────────────────────────────────────
//
//   Inv 1 — What a cluster-tier Worker requests without a binding reaches
//           no network. workerd sends a Worker's global fetch() and
//           connect() to the service its `globalOutbound` names, and the
//           schema names "internet" for a Worker that sets none: a
//           service workerd defines itself, with access to public
//           addresses, when the config does not. So no Worker is without
//           a global outbound, and the config is read with that default
//           written in (lint/lib/workerd-config.mjs). One target carries
//           no network: the no-network Worker, the service entry that
//           cli/lib/cluster/workerd-no-network.mjs writes, which answers
//           every request itself. The emitter writes that entry into
//           every config, and the rail reads the config with it written
//           in (Inv 16 (a) refuses one config.capnp declares), so a Worker
//           names it and declares nothing. Any other target is refused
//           by what it is: a `network` service, whatever it allows,
//           because workerd looks a hostname up before it applies the
//           allow list; an `external` server (math-friend ADR-0018
//           review gap 4: `globalOutbound = "mache-mcp"` would reach an
//           upstream the lint never blessed); another Worker or a disk,
//           which every unbound fetch() would then reach with no binding
//           of the bundle's naming it; a service the config does not
//           declare.
//           A Worker has other fields that send something of its somewhere
//           without a binding, store it on the host, or make the Worker a
//           copy of another (`cacheApiOutbound`, `tails`, `moduleFallback`,
//           `inherit` and the Durable Object declarations among them;
//           ADR-0013's 2026-12-05 amendment has the ones the schema had
//           that day). The rail does not list them. A cluster-tier Worker
//           sets the fields CLUSTER_WORKER_FIELDS names, and any other
//           must be as capnp prints it for a Worker that sets nothing, so
//           a field a later workerd adds is refused when set. Its
//           compatibility flags are among the others: a flag turns an API
//           on, changes one, or has workerd do something of its own, and
//           a Worker sets none.
//           Its compatibility date turns flags on without naming them,
//           and workerd starts no Worker without one. So a date is read
//           by what it turns on: the rail asks the pinned workerd which
//           flags are on for a Worker of that date, once for each date,
//           and admits the date when every one of them has been read for
//           what it reaches (lint/lib/workerd-flags.mjs holds those, each
//           with what it changes and why that leaves the Worker held). A
//           date that turns on one more is refused, as is a date workerd
//           will not start a Worker of, in workerd's words, and a Worker
//           with none.
//           Its modules are of the kinds the rail has read, code and data:
//           an ES or CommonJS module, text, data, Wasm or JSON, each with
//           its name and, for CommonJS, its named exports. A Python module
//           runs only under `python_workers`, which a cluster-tier Worker
//           cannot be given, and workerd installs a Python requirement
//           before the Worker runs, in the schema's words. Neither is read
//           as code, nor is the kind the schema keeps for an obsolete one.
//           The kinds are not listed either: a kind or a field of a module
//           that a later workerd adds is refused when set.
//           tier=hypervisor is exempt, and Inv 22 holds where its own
//           global fetch() goes.
//
//   Inv 2 — Vault / credential bindings only on declared tenants.
//           The allow-list is read from `cluster.toml` bundles[].
//           holdsCredential (per math-friend gap 2). NO hand-edited JS
//           table — bindings that grant credential material live in
//           the manifest, audited as part of the same review that
//           tier-promotes a bundle. The variable the gateway host's key
//           source names, which the render binds on its Worker as the
//           vault's key, is one: the host lists it (ADR-0014, ADR-0090
//           §5, amended 2026-12-20). So is the caller token the vault
//           sends the key helper, KEK_HELPER_TOKEN, when the host declares
//           it (ADR-0019, amended 2026-12-23).
//
//   Inv 3 — Every bundle in cluster.toml MUST declare a tier AND, if
//           tier=hypervisor, a non-empty hypervisorRationale per math-
//           friend gap 1. The capnp schema enforces tier presence; the
//           rationale gate makes tier promotion a code-review event.
//
//   Inv 4 — Cluster-tier bundles' service bindings MUST resolve to one
//           of two legitimate targets:
//             (a) an env row of the bundle's, of the binding's name,
//                 bound to a connection (cross-bundle topology,
//                 ADR-0075 §9), or
//             (b) an `external` service entry in config.capnp (workerd
//                 ExternalServer — terminates at a workerd-declared
//                 address inside the same bundle, not a cluster edge).
//           Orphan bindings — those that resolve to neither — are
//           footguns: they grant capability the topology never
//           authorized. The (b) carve-out was added by cloister-b65a20
//           when the MCP upstreams moved from URL vars to
//           `external`-backed Service bindings; those bindings live
//           entirely inside config.capnp's `services[]` list and
//           don't need a connection because there's no other
//           bundle on the other end (the upstream is a non-workerd
//           process reachable at the declared address).
//
//   Inv 5 — Hypervisor-to-hypervisor service bindings MUST be env rows
//           bound to connections. Per math-friend ADR-0018 review
//           gap 5: once notme-identity lands as a second hypervisor
//           tier bundle, inter-hypervisor topology becomes the next
//           ungoverned seam — a hypervisor bundle could grant itself
//           a service binding to another hypervisor without ever
//           appearing in the declared graph. Inv 5 closes that.
//
// The four checks that read edges (Inv 4, 5, 7, 9) read connections and
// the env rows bound to them. Those were `[[wires]]` rows until ADR-0075
// §9 wrote every wire as a connection: a wire's `binding` is the env row.
//
// Hypervisor-tier bundles get a pass on Inv 1, 2, 4 and 17 because they
// are the bundles ADR-0011's three-criterion test puts in charge of
// mediating trust. Inv 5 binds them — every hypervisor-to-hypervisor
// edge must be in the declared graph. Inv 22 binds them too: what one
// requests without a binding goes to one service, which is read.
//
// Inv 16 (one name per connection, bound; ADR-0075 §13, §14, §17) binds every
// Worker, hypervisor-tier included. A Worker's connections are bound by
// generation, not by hand: each env row bound to a connection is written into
// the config `cloister cluster generate` renders for the host (ADR-0090 §2) as
// a service binding of that name, and so is the
// `serviceBinding` of each input that runs in no bundle, onto the host's own
// Worker. This lint reads config.capnp with those bindings written in. No
// such name is declared by hand, each binding to an `external` or `network`
// service is named in cluster.toml, no external service is bound under two
// names, and the config carries no address of its own, as an external
// service's or as a URL. Inv 6-18 are described where they are checked.
//
// A Worker is joined to a bundle by host and name (ADR-0089 §2): the config
// is one bundle's workerd, and holds that bundle's own Worker and the Workers
// it hosts. Inv 18 holds each of those bundles to a Worker the config
// declares. Inv 19 holds the config to what `cloister cluster graph` says of
// an edge inside that workerd: a hosted Worker is named nowhere but as its
// service, and every socket is the host's own.
//
// Inv 20 holds what that workerd writes to disk to the state its host keeps
// across runs (ADR-0078 §4): every writable disk lies at or beneath the path
// each placement gives a declared state at, and the host declares state.
//
// Inv 21 holds what workerd applies to every Worker in its process, the
// gateway's own included, to what the rails read (ADR-0013, amended
// 2026-12-09). The config sets `services` and `sockets`, which the other
// invariants read, and leaves every other field of workerd's `Config` as the
// schema has it unset: `v8Flags`, `extensions`, `autogates` and the logging
// fields today. They are not listed, so a field a later workerd adds is
// refused when set. workerd also turns every autogate on when its environment
// holds WORKERD_ALL_AUTOGATES, whatever the value. A placement gives the
// gateway's host as variables only the values its config takes (ADR-0090
// §5), and the config takes only what the gateway's code reads
// (lint:binding-parity), so no declaration sets it.
//
// Inv 22 holds where a hypervisor-tier Worker's requests go when they name no
// binding, which Inv 1 leaves to the Worker (ADR-0013, amended 2026-12-20).
// The gateway asks for URLs of its own, the upstream a credential was stored
// for among them (ADR-0082), and workerd sends each to the service the
// Worker's `globalOutbound` names. That is "internet", or the no-network
// Worker, and the config declares "internet" once, as workerd's schema writes
// the service it defines itself: public addresses, and `tlsOptions =
// (trustBrowserCas = true)`. It is compared whole, evaluated, so the service
// sets nothing else: no private address, no authority of the config's own, no
// client certificate, no older protocol version, no cipher list. Until then
// the config declared it with no `tlsOptions`, and a network service without
// them has no TLS: every https:// URL the gateway asked for failed before it
// was dialled. lint/test/workerd-outbound-tls.test.mjs runs workerd both ways.
//
// ── Scope: structural, not semantic ───────────────────────────────────────
//
// Per math-friend ADR-0018 review gap 6: this lint inspects binding
// NAMES + TARGET shapes, not VALUES. A text binding like
//
//     ( name = "INNOCUOUS_CONFIG", text = "keychain://com.cloister/master" )
//
// will pass this lint — there is no regex that reliably distinguishes
// "innocuous URL" from "secret-shaped URL." Detecting secrets in text-
// binding values is an arms race the lint deliberately stays out of;
// REVIEWERS MUST inspect text-binding VALUES during human review of
// config.capnp edits. The lint enforces the perimeter shape; humans
// enforce the content.
//
// ── Scope: config-time bindings only ──────────────────────────────────────
//
// Per math-friend ADR-0018 review gap 7: this lint relies on the
// property that all workerd bindings are declared in config.capnp at
// process start and immutable thereafter. Today this is enforced by
// the only two binding-injection paths:
//
//   - cli/lib/cluster/gateway-config.mjs (the render of the config the
//     gateway's host serves, `cloister cluster generate`, ADR-0090 §2)
//   - cli/lib/cluster/toml-to-cluster.mjs     (the cluster-manifest compiler — ADR-0025)
//
// (src/generated/cluster.ts, which this rail reads, is the second's output:
// gen/cluster-ts.mjs writes it, and `task cluster:ts:check-drift` holds it to
// cluster.toml.)
//
// If a future runtime-binding-injection path is added (e.g. dynamic
// `env.X = Y` assignment at request time, or a wasm-component-model
// FFI that exposes binding mutation), THIS LINT MUST BE RE-VERIFIED.
// The structural perimeter only works against config-time bindings.
// workerd has one such path: a `workerLoader` binding runs code with the
// bindings it is given at runtime. Inv 17 refuses it on a cluster-tier
// Worker, and no shipped Worker has one.
//
// ── Cluster source (post-ADR-0025) ────────────────────────────────────────
//
// Reads `src/generated/cluster.ts` (the typed derived artifact) via
// dynamic import. cluster.toml is the authoritative operator source
// (ADR-0025); cluster.ts is this repository's typed module of it, which its
// rails, tests and cluster:dev launcher read (ADR-0087). The drift gate
// `task cluster:ts:check-drift` ensures cluster.toml ↔ cluster.ts agreement.
//
// Per cloister-cf519b (skeptic N3 follow-up from cloister-ae06f3).
//
// Exit codes:
//   0 — invariants hold
//   1 — violation found; details on stderr
//   2 — toolchain error (capnp eval / dynamic import failed, source unreadable, etc.)

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isCanonicalAbsolutePath, isCanonicalPrefix } from "../cli/lib/canonical-path.mjs";
import { declaredDimensions } from "../cli/lib/cluster/confinement.mjs";
import { CONFINEMENT_VERSION } from "../cli/lib/harness/confinement-lattice.mjs";
import { UnsupportedSchemaError, validate as validateJsonSchema } from "../cli/lib/runtime/json-schema-subset.mjs";
import { linkedImages, ociPins } from "../cli/lib/oci-artifact.mjs";
import { assertHosts, envRowsOf, gatewayValueRows, hostNameIn, inputHosts, insideHost, isHosted } from "../cli/lib/cluster/hosts.mjs";
import { isServiceTarget } from "../cli/lib/cluster/connections.mjs";
import { STATE_PATH, stateName } from "../cli/lib/cluster/state.mjs";
import { GATEWAY_CONFIG_FILE, HELPER_TOKEN_BINDING, KEY_SOURCE_BINDING, keySourceVariable } from "../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_WORKER, gatewayHost } from "../cli/lib/cluster/gateway-host.mjs";
import { lockedGeneratedBackends } from "../cli/lib/cluster/emit-gateway.mjs";
import { clusterLock } from "../cli/lib/cluster/cluster-lock.mjs";
import { readLock } from "../cli/lib/cluster/lockfile.mjs";
import { renderGateway } from "../cli/lib/cluster/generate.mjs";
import { parseTomlToCluster } from "../cli/lib/cluster/toml-to-cluster.mjs";
import { UNWIRED_ADDRESS, configConnections, configHost, inputBindings } from "../cli/lib/cluster/workerd-bindings.mjs";
import { NO_NETWORK_SERVICE, noNetworkServiceValue } from "../cli/lib/cluster/workerd-no-network.mjs";
import { recipeNames } from "../gen/recipes.mjs";
import { namedExits, retiredLabel, staleCitations } from "./lib/citations.mjs";
import { trackedFiles } from "./lib/tracked-files.mjs";
import { dateProblems, flagsAt } from "./lib/workerd-flags.mjs";
import { WORKERD_VERSION } from "./lib/workerd-run.mjs";
import {
  IMPLICIT_SERVICE,
  IMPLICIT_SERVICE_TEXT,
  defaultGlobalOutbound,
  evalCheckoutConfig,
  evalGatewayConfig,
  evalWorkerdValue,
  fieldsSetOutside,
  networkAllow,
  unsetValue,
} from "./lib/workerd-config.mjs";

const REPO = process.cwd();
// The repository this rail ships in. A file a rationale cites is resolved
// against it rather than against the working directory, which a test sets to
// a scratch tree (Inv 15).
const SOURCE_REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The schema of the confinement/v1 release cloister pins, which every facet's
// document is held to (Inv 11). gen/vendor-llo-spec.mjs vendors it, and CI's
// llo-checked job holds it to LLO at the tag.
const CONFINEMENT_SCHEMA = resolve(SOURCE_REPO, "test/fixtures/llo-confinement-v1/confinement.schema.json");

// What a service of the evaluated config is: the member of workerd's Service
// union it sets ("worker", "network", "external", "disk"), or "unspecified".
function serviceKind(serviceEntry) {
  return Object.keys(serviceEntry ?? {}).find((key) => key !== "name") ?? "unspecified";
}

// Load the cluster object from `src/generated/cluster.ts` via dynamic
// import. cluster.ts is the canonical derived artifact (ADR-0025); the
// drift gate `task cluster:ts:check-drift` ensures it matches the
// authoritative cluster.toml.
//
// Node strips the file's types as it imports it.
//
// CLUSTER_TS env-var overrides the default path — used by the test
// harness to point at a synthesized fixture.
async function loadCluster() {
  const clusterTsPath = process.env.CLUSTER_TS ?? resolve(REPO, "src/generated/cluster.ts");
  if (!existsSync(clusterTsPath)) {
    throw new Error(
      `cluster source not found at ${clusterTsPath} — run \`task cluster:ts\` ` +
        `(or set CLUSTER_TS to point at a generated cluster.ts)`,
    );
  }
  try {
    const mod = await import(pathToFileURL(clusterTsPath).href);
    if (!mod.cluster) {
      throw new Error(`${clusterTsPath} does not export 'cluster'`);
    }
    return mod.cluster;
  } catch (e) {
    throw new Error(
      `failed to load cluster source from ${clusterTsPath}: ${e.message}`,
    );
  }
}

/** A failure of the toolchain the rail runs on, not of what it reads: exit 2. */
class ToolchainError extends Error {}

/** What capnp said when it would not evaluate a file. */
function evalError(e) {
  const stderr = e.stderr?.toString?.() ?? "";
  return stderr !== "" ? stderr : `${e.code ?? ""} ${e.message ?? String(e)}`.trim();
}

// Eval `config.capnp`, the template of the gateway's Worker, as written.
// workerd's `embed "dist/cloister/index.js"` won't exist before a build, so
// evalCheckoutConfig stubs it. The lint cares about the bindings +
// globalOutbound shape, not the module bytes. The rail reads it for what is
// written there by hand (Inv 16 (a), Inv 19 (a)); what runs is the config
// rendered from it (evalRendered).
function evalConfig() {
  try {
    return evalCheckoutConfig(REPO);
  } catch (e) {
    throw new ToolchainError(`capnp eval config.capnp failed:\n${evalError(e)}`);
  }
}

// Eval a cluster directory's gateway/config.capnp: the config its
// cluster.toml renders from config.capnp (ADR-0090 §2), which the gateway's
// host serves. It imports the image's code, so it is evaluated with the code
// a build of this checkout writes (evalGatewayConfig).
function evalRendered(file) {
  try {
    return evalGatewayConfig(file, REPO);
  } catch (e) {
    throw new ToolchainError(`capnp eval ${relative(REPO, file)} failed:\n${evalError(e)}`);
  }
}

// ── Manifest-derived indexes (built once, consulted by all invariants) ───

// Build the credential allow-list FROM the cluster manifest, not from a
// hand-edited JS constant. Per math-friend gap 2. Output shape mirrors
// the old CREDENTIAL_BINDINGS map: { bindingName: [bundleName, ...] }.
function buildCredentialAllowList(cluster) {
  const allow = Object.create(null);
  for (const b of cluster.bundles ?? []) {
    for (const bindingName of b.holdsCredential ?? []) {
      if (!allow[bindingName]) allow[bindingName] = [];
      allow[bindingName].push(b.name);
    }
  }
  return allow;
}

// Build the Worker → bundle index FROM bundles[].workerdServiceName, for the
// config's host. Per math-friend gap 3: the prior alias map
// { cloister: "cloister-router" } was hand-edited and one rename away from
// silent mis-classification.
//
// A Worker's name is private to its host (ADR-0089 §2): two bundles that
// each run workerd may each have a Worker of one name, each in its own
// config. One config is one process, so the Workers a cluster claims in it
// belong to one host, and `configHost` refuses a config whose Workers two
// hosts claim. The index holds that host's own Worker and the Workers it
// hosts. A Worker in another bundle's workerd is in a config this rail does
// not read, and is not joined to this one by its name.
//
// The rail reads the cluster as given, so it holds the host link first, by
// the parser's own rule (`assertHosts`): every hosted Worker names a declared
// host, and a Worker's name is one bundle's within its host. Two bundles
// claiming one Worker of one workerd would have no one tier, and that rule
// refuses them rather than this index picking one.
//
// `names` is the Worker services config.capnp declares.
function buildServiceToBundleIndex(cluster, names) {
  assertHosts(cluster.bundles ?? []);
  const byName = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  const host = configHost(cluster, names);
  const idx = Object.create(null);
  for (const b of cluster.bundles ?? []) {
    const svc = b.workerdServiceName;
    if (!svc || host === null || hostNameIn(b, byName) !== host) continue;
    idx[svc] = b.name;
  }
  return { host, idx };
}

// Inv 18 — a Worker cluster.toml puts in this workerd is one its config
// declares (ADR-0089 §2, §3). A bundle names its Worker in
// `workerdServiceName`: its own, when its image runs workerd, or one inside
// the workerd of the bundle it names as host. config.capnp declares each
// Worker by hand, the render copies it into gateway/config.capnp, and the
// bundle claims it. A claim the config does not answer is a bundle that runs
// nowhere: `cloister cluster graph` would draw its edges, and nothing would
// serve them. Returns how many bundles it held.
function checkInvariant18(cluster, host, template, config, violations) {
  const byName = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  const workers = new Set(workersIn(config).map((s) => s.name));
  const declared = new Set(workersIn(template).map((s) => s.name));
  let held = 0;
  for (const b of cluster.bundles ?? []) {
    const worker = b.workerdServiceName ?? "";
    if (worker === "" || hostNameIn(b, byName) !== host) continue;
    held += 1;
    if (workers.has(worker)) continue;
    violations.push(
      `lint-bundle-isolation: bundle "${b.name}" names "${worker}" as ` +
      (isHosted(b) ? `a Worker inside "${host}"'s workerd` : "its own Worker") +
      `, and ${GATEWAY_CONFIG_FILE} declares no Worker service of that name (Inv 18, ADR-0089 §3). ` +
      (declared.has(worker)
        ? `config.capnp declares it, and the render copies it as written: the file is not what cluster.toml renders. ` +
          `Run \`cloister cluster generate\`.`
        : `Declare the Worker in config.capnp, which the render copies into it, or correct workerdServiceName.`),
    );
  }
  return held;
}

// Inv 19 — an edge inside this workerd is held by its binding (ADR-0089 §4).
//
// A connection between two bundles of one host is a service binding in that
// host's config. `cloister cluster graph` reads it `capability` when its
// target is a Worker the gateway's host runs for another bundle: only a
// declared caller can name that Worker. The graph reads cluster.toml and not
// this config (`insideHostHold`), so this rail holds the config to what the
// graph says:
//
//   (a) config.capnp names a hosted Worker once, as its service. The bindings
//       to it are generated from the connections declared to it (Inv 16), so
//       a reference written by hand is a caller cluster.toml does not declare.
//       Nothing held one from a hypervisor-tier Worker to a cluster-tier one:
//       Inv 4 reads cluster-tier Workers, Inv 5 a hypervisor-tier target, and
//       Inv 16 (b) a target that is not a Worker. The fields that designate a
//       service are not listed here (a binding of several kinds, a global
//       outbound, a tail, `inherit`, a socket). The rail refuses the Worker's
//       name anywhere else in the evaluated config, so a field a later workerd
//       adds is read too. A text that designates nothing and equals the name
//       is refused with the rest, by its path;
//   (b) every socket serves the host's own Worker, at an address that is a
//       port the host declares in `[[bundles.ports]]`. A hosted Worker has no
//       listener, and a caller outside the host dials the host's ports;
//   (c) an edge inside a host whose config this rail does not read is
//       refused. The graph reads it `none`, since nothing renders the config
//       its binding would be in, so it is declared and carried by nothing;
//   (d) every listener the host declares is a socket the config serves: each
//       `[[bundles.ports]]` row, its `ipcSocket` and its `httpPort`. A caller
//       sent to one the config does not serve reaches nothing, and a
//       placement gives it what the process never uses: compose mounts an
//       `ipcSocket`'s directory into the container. (b) holds the config to
//       the declaration, and (d) the declaration to the config, so the two
//       name the same listeners.
//
// What the process opens beside its config (workerd's `--debug-port`, for
// one) is on its command line, which cluster.toml declares and the graph
// reads.

/** Every string in `value`, with the path it is at. */
function stringsIn(value, path = "", out = []) {
  if (typeof value === "string") out.push({ path, value });
  else if (Array.isArray(value)) value.forEach((item, i) => stringsIn(item, `${path}[${i}]`, out));
  else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) stringsIn(item, path === "" ? key : `${path}.${key}`, out);
  }
  return out;
}

/**
 * What a socket's address names, of the forms workerd's schema lists for
 * `Socket.address`: a unix socket's path, or a TCP port. An address with no
 * port ("the default port for the protocol"), an abstract socket, and no
 * address at all (workerd then takes one from its command line) are not read,
 * and each is said.
 *
 * @returns {{path: string} | {port: number} | {problem: string}}
 */
function socketAddress(address) {
  if (typeof address !== "string" || address === "") {
    return { problem: "has no address, so workerd takes one from its command line (--socket-addr, --socket-fd), which this config does not state" };
  }
  const said = `listens at "${address}"`;
  if (address.startsWith("unix:")) return { path: address.slice("unix:".length) };
  if (address.startsWith("unix-abstract:")) return { problem: `${said}, an abstract socket, which no port row declares` };
  // "<host>:<port>", the host with no colon of its own, or "[<IPv6>]:<port>".
  const at = address.lastIndexOf(":");
  const host = at < 0 ? "" : address.slice(0, at);
  const digits = at < 0 ? "" : address.slice(at + 1);
  const hostRead = host !== "" && (host.includes(":") ? host.startsWith("[") && host.endsWith("]") : !host.includes("[") && !host.includes("]"));
  const port = Number(digits);
  if (!hostRead || !Number.isInteger(port) || String(port) !== digits) {
    return { problem: `${said}, which names no port this rail reads. The forms read are "<host>:<port>", "[<IPv6>]:<port>" and "unix:<path>" (workerd.capnp, Socket.address)` };
  }
  return { port };
}

/**
 * @param {string | null} host the bundle whose workerd gateway/config.capnp is
 * @param {object} template config.capnp as written, evaluated: (a) reads what
 *   is written there by hand
 * @param {object} config gateway/config.capnp, evaluated: (b) and (d) read the
 *   sockets the host serves, which the render writes from its ports
 * @returns {{edges: number, hosted: number, sockets: number, listeners: number}} what was held
 */
function checkInvariant19(cluster, host, template, config, violations) {
  const byName = new Map((cluster.bundles ?? []).map((b) => [b.name, b]));
  const cite = "(Inv 19, ADR-0089 §4)";

  // (c) every edge inside a host is inside the one this config is.
  let edges = 0;
  for (const c of cluster.connections ?? []) {
    if (!insideHost(c, byName)) continue;
    const inside = hostNameIn(byName.get(c.from), byName);
    if (inside === host) {
      edges += 1;
      continue;
    }
    violations.push(
      `lint-bundle-isolation: connection "${c.name}" (from "${c.from}") stays inside "${inside}"'s workerd, and the one ` +
      `config cluster.toml renders, ${GATEWAY_CONFIG_FILE}, is ` +
      (host === null ? `no bundle's: no bundle runs the gateway's Worker "${GATEWAY_WORKER}"` : `"${host}"'s, which runs the gateway`) +
      `. \`cloister cluster graph\` reads an edge inside a host from cluster.toml, and this rail holds the host's config to ` +
      `what it says. It reads that config alone, so nothing holds this edge ${cite}. An edge inside a host is declared in ` +
      `the gateway's host until a second host's config is rendered (ADR-0090, "Not decided here").`,
    );
  }
  if (host === null) return { edges, hosted: 0, sockets: 0, listeners: 0 };

  // (a) a hosted Worker is named once, as its service. The render replaces
  // the template's sockets with the host's own (b), so a socket there serves
  // nothing that runs, and is not read.
  const strings = stringsIn(template);
  const isSocketService = (path) => (template.sockets ?? []).some((_, i) => path === `sockets[${i}].service.name`);
  const isServiceName = (path) => (template.services ?? []).some((_, i) => path === `services[${i}].name`);
  const hostedBundles = (cluster.bundles ?? []).filter((b) => isHosted(b) && (b.workerdServiceName ?? "") !== "" && hostNameIn(b, byName) === host);
  for (const b of hostedBundles) {
    const worker = b.workerdServiceName;
    const named = strings.filter((s) => s.value === worker);
    const entries = named.filter((s) => isServiceName(s.path));
    if (entries.length > 1) {
      violations.push(
        `lint-bundle-isolation: config.capnp declares ${entries.length} services named "${worker}", the Worker of bundle "${b.name}" ` +
        `(${entries.map((s) => s.path).join(", ")}). A binding to that name would not say which ${cite}. Declare it once.`,
      );
    }
    // A socket's service is held to one value below, and said once, there.
    for (const s of named.filter((x) => !isServiceName(x.path) && !isSocketService(x.path))) {
      const index = /^services\[(\d+)\]/.exec(s.path)?.[1];
      const within = index === undefined ? "" : `, in service "${template.services[Number(index)].name}"`;
      violations.push(
        `lint-bundle-isolation: config.capnp names "${worker}", the Worker "${host}" runs for bundle "${b.name}", at ${s.path}${within} ` +
        `${cite}. A Worker inside a host is reached through the bindings generated from the connections declared to it, and ` +
        `through nothing else, so config.capnp names it once, as its service. Declare a connection to "${b.name}" and ` +
        `remove this reference. If this text designates nothing, rename one of the two: the rail reads the name wherever it is.`,
      );
    }
  }

  // (b) every socket is the host's own, at a port it declares. The render
  // writes one for each port, so a socket that is not is a file the render did
  // not write, or wrote for another cluster.toml.
  const sockets = config.sockets ?? [];
  const regenerate = `The file is not what cluster.toml renders: run \`cloister cluster generate\`.`;
  const own = byName.get(host);
  const ports = own.ports ?? [];
  const declaredPorts = ports.length === 0
    ? "no port"
    : ports.map((p) => `"${p.name}" (${(p.socket ?? "") !== "" ? `socket ${p.socket}` : p.port})`).join(", ");
  sockets.forEach((socket, i) => {
    const what = `lint-bundle-isolation: socket ${JSON.stringify(socket.name ?? "")} (sockets[${i}]) in ${GATEWAY_CONFIG_FILE}`;
    const serves = typeof socket.service === "string" ? socket.service : socket.service?.name;
    if (serves !== own.workerdServiceName) {
      violations.push(
        `${what} serves ${typeof serves === "string" && serves !== "" ? `"${serves}"` : "no service"}, and "${host}"'s own Worker is ` +
        `"${own.workerdServiceName}" ${cite}. A socket serves the host's own Worker: a Worker the host runs for another bundle ` +
        `has no listener, and a caller outside dials the host's ports. ${regenerate}`,
      );
    }
    const address = socketAddress(socket.address);
    const held = "path" in address
      ? ports.some((p) => (p.socket ?? "") !== "" && p.socket === address.path)
      : "port" in address && ports.some((p) => (p.socket ?? "") === "" && p.port === address.port);
    if (held) return;
    violations.push(
      `${what} ` +
      ("problem" in address
        ? address.problem
        : `listens at "${socket.address}", and "${host}" declares no port there: it declares ${declaredPorts}`) +
      ` ${cite}. What "${host}" listens on is what [[bundles.ports]] says, and the render writes a socket for each port ` +
      `it declares. ${regenerate}`,
    );
  });

  // (d) every listener the host declares is a socket the config serves. A
  // listener is a path or a port number, compared as written, as in (b).
  const ext = own.kind?.external ?? {};
  const listeners = new Map();
  const listen = (key, field) => listeners.set(key, [...(listeners.get(key) ?? []), field]);
  for (const p of ports) {
    if ((p.socket ?? "") !== "") listen(`unix:${p.socket}`, `port "${p.name}" (socket ${p.socket})`);
    else listen(`tcp:${p.port}`, `port "${p.name}" (${p.port})`);
  }
  if ((ext.ipcSocket ?? "") !== "") listen(`unix:${ext.ipcSocket}`, `ipcSocket ${JSON.stringify(ext.ipcSocket)}`);
  if ((ext.httpPort ?? 0) > 0) listen(`tcp:${ext.httpPort}`, `httpPort ${ext.httpPort}`);
  const served = new Set(sockets.flatMap((socket) => {
    const address = socketAddress(socket.address);
    return "path" in address ? [`unix:${address.path}`] : "port" in address ? [`tcp:${address.port}`] : [];
  }));
  for (const [key, fields] of listeners) {
    if (served.has(key)) continue;
    violations.push(
      `lint-bundle-isolation: "${host}" declares ${fields.join(" and ")}, and no socket in ${GATEWAY_CONFIG_FILE} listens there ${cite}. ` +
      `A caller sent there reaches nothing. What "${host}" declares it listens on is what its config serves: the render ` +
      `writes a socket for each [[bundles.ports]] row, and refuses an ipcSocket or httpPort that is none of them. ${regenerate}`,
    );
  }
  return { edges, hosted: hostedBundles.length, sockets: sockets.length, listeners: listeners.size };
}

/**
 * Inv 20 — what the config writes to disk is kept across runs (ADR-0078 §4).
 *
 * workerd keeps what its Workers write, their Durable Objects among it, in the
 * `disk` service the config makes writable: config.capnp's do-storage, which
 * the render copies into gateway/config.capnp. A
 * placement keeps nothing of a run but the state the bundle declares, which it
 * gives at STATE_PATH. So every writable disk lies at or beneath STATE_PATH,
 * and the bundle whose workerd this config is declares state. Without either,
 * each run starts on an empty store, and the gateway on a master key it has
 * never had (ADR-0018), with nothing to say so.
 *
 * A disk the config does not write keeps nothing, and is not held.
 *
 * @param {string} host the bundle whose workerd gateway/config.capnp is
 * @param {object} template config.capnp as written, evaluated: what it
 *   declares is changed there
 * @param {object} config gateway/config.capnp, evaluated
 * @returns {number} the writable disks held
 */
function checkInvariant20(cluster, host, template, config, violations) {
  const cite = "(Inv 20, ADR-0078 §4)";
  const writable = (config.services ?? []).filter((s) => s.disk?.writable === true);
  const declared = new Set((template.services ?? []).map((s) => s.name));
  for (const s of writable) {
    const path = s.disk.path ?? "";
    const inState = isCanonicalAbsolutePath(path) && (path === STATE_PATH || path.startsWith(`${STATE_PATH}/`));
    if (inState) continue;
    violations.push(
      `lint-bundle-isolation: service "${s.name}" in ${GATEWAY_CONFIG_FILE} writes to ${JSON.stringify(path)}, which is not at or ` +
      `beneath ${STATE_PATH} ${cite}. A placement keeps nothing of a run but the state a bundle declares, which it gives at ` +
      `${STATE_PATH}, so what workerd writes there would end with the run. ` +
      (declared.has(s.name)
        ? `config.capnp declares it, and the render copies it as written: write it there at or beneath ${STATE_PATH}, as a canonical path.`
        : `config.capnp does not declare it, and the render writes no disk: the file is not what cluster.toml renders. ` +
          `Run \`cloister cluster generate\`.`),
    );
  }
  if (writable.length === 0) return 0;
  const bundle = (cluster.bundles ?? []).find((b) => b.name === host);
  if (stateName(bundle) === "") {
    violations.push(
      `lint-bundle-isolation: ${GATEWAY_CONFIG_FILE} is "${host}"'s workerd config and writes to ` +
      `${writable.map((s) => `"${s.name}" (${JSON.stringify(s.disk.path ?? "")})`).join(", ")}, and bundle "${host}" declares no state ` +
      `${cite}. A placement keeps nothing of a run but the state a bundle declares, so each run would start on an empty store. ` +
      `Declare state = "<name>" in "${host}"'s [bundles.external] table.`,
    );
  }
  return writable.length;
}

/**
 * Inv 21 — what workerd applies to every Worker in its process is read
 * (ADR-0013, amended 2026-12-09).
 *
 * workerd's Config holds, beside its services and its sockets, what the
 * process does to every Worker in it: flags for V8, extensions that give each
 * Worker modules, autogates that turn on code paths in workerd itself, and how
 * it writes its logs. No Worker's fields, flags or date name any of them, so
 * no other invariant sees them, and the gateway's own Worker runs under them
 * as a cluster-tier one would. The config sets the two fields the rails read,
 * and leaves every other as the schema has it unset. A list written empty is
 * a field set, as it is on a Worker.
 *
 * @param {object} config gateway/config.capnp, evaluated
 * @param {object} unset a Config that sets nothing, evaluated (`unsetValue`)
 * @returns {number} the fields of Config it set beside services and sockets
 */
function checkInvariant21(config, unset, violations) {
  const set = fieldsSetOutside(config, unset, CONFIG_FIELDS);
  for (const field of set) {
    violations.push(
      `lint-bundle-isolation: ${GATEWAY_CONFIG_FILE} sets ${field} (${JSON.stringify(config[field])}), a field of workerd's Config ` +
        `this rail does not read. It acts on every Worker in the process, the gateway's own included, and no Worker's ` +
        `fields, flags or date name it. The config sets its services and its sockets, and leaves every other field as ` +
        `workerd's schema has it unset (Inv 21, ADR-0013 as amended 2026-12-09). Remove ${field} from config.capnp.`,
    );
  }
  return set.length;
}

/**
 * The paths at which two evaluated values differ: a field one holds and the
 * other does not, or holds otherwise. A list is compared whole.
 *
 * @param {any} a
 * @param {any} b
 * @param {string} [at] the path of the two values
 * @returns {string[]}
 */
function differingPaths(a, b, at = "") {
  const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isRecord(a) || !isRecord(b)) return isDeepStrictEqual(a, b) ? [] : [at];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .sort()
    .flatMap((key) => differingPaths(a[key], b[key], at === "" ? key : `${at}.${key}`));
}

/**
 * Inv 22 — what a hypervisor-tier Worker requests without a binding goes to
 * one service, and that service is read (ADR-0013, amended 2026-12-20).
 *
 * Inv 1 holds a cluster-tier Worker's global outbound to the no-network
 * Worker and exempts the hypervisor tier: the gateway asks for URLs of its
 * own, the upstream a credential was stored for among them (ADR-0082). Until
 * this invariant nothing read where those went.
 *
 * (a) The config declares "internet" once, as workerd's schema writes the
 *     service it defines itself (IMPLICIT_SERVICE_TEXT): public addresses,
 *     over TLS that trusts the authorities of the place workerd runs in. The
 *     two are compared evaluated and whole, so the service sets nothing
 *     else, whatever a later workerd lets a network service set.
 * (b) A hypervisor-tier Worker's global outbound is that service, named with
 *     no entrypoint and no props, or the no-network Worker. So what (a)
 *     reads is what the Worker's fetch() reaches.
 *
 * The service is declared, and not left to workerd, which defines the same
 * one for a config that declares none: what the gateway reaches is then
 * written in the file its host serves.
 *
 * @param {object} config gateway/config.capnp, evaluated
 * @param {{wsvc: {name: string, worker: object}, tier: string}[]} walked each
 *   Worker of the config that is a bundle's, with its tier
 * @param {object} template config.capnp as written, evaluated: what it
 *   declares is changed there
 * @param {object} internet IMPLICIT_SERVICE_TEXT, evaluated
 * @param {object} plainly the designator that names that service and nothing
 *   more, evaluated
 * @param {{name: string, worker: object}} noNetwork the no-network Worker's
 *   service entry, evaluated
 * @returns {number} the hypervisor-tier Workers whose global outbound it held
 */
function checkInvariant22(config, walked, template, internet, plainly, noNetwork, violations) {
  const cite = "(Inv 22, ADR-0013 as amended 2026-12-20)";
  const declared = (config.services ?? []).filter((s) => s.name === IMPLICIT_SERVICE);
  const byHand = (template.services ?? []).filter((s) => s.name === IMPLICIT_SERVICE);
  // The render copies config.capnp's services as written, so that is where
  // one is changed. A rendered file that differs from a template that is
  // right is not what cluster.toml renders.
  const remedy = byHand.length === 1 && isDeepStrictEqual(byHand[0], internet)
    ? `config.capnp declares it so, and ${GATEWAY_CONFIG_FILE} is not what cluster.toml renders from it: run \`cloister cluster generate\`.`
    : `The render copies config.capnp's services as written: declare it there, once, as workerd's schema writes the service it ` +
      `defines itself, ${IMPLICIT_SERVICE_TEXT}.`;
  if (declared.length !== 1) {
    violations.push(
      `lint-bundle-isolation: ${GATEWAY_CONFIG_FILE} declares ${declared.length === 0 ? "no service" : `${declared.length} services`} ` +
      `named "${IMPLICIT_SERVICE}" ${cite}. ` +
      (declared.length === 0
        ? `workerd defines one itself for a config that declares none, so what the gateway reaches without a binding would be ` +
          `for the workerd that runs the file to say, and not for the file. `
        : "") +
      remedy,
    );
  } else if (!isDeepStrictEqual(declared[0], internet)) {
    violations.push(
      `lint-bundle-isolation: ${GATEWAY_CONFIG_FILE} declares service "${IMPLICIT_SERVICE}" as ${JSON.stringify(declared[0])}, which is ` +
      `not the service workerd defines itself: the two differ at ${differingPaths(declared[0], internet).join(", ")} ${cite}. ` +
      `What a hypervisor-tier Worker requests without a binding goes there, the upstream a credential was stored for included ` +
      `(ADR-0082), so it is held to public addresses, to TLS that trusts the authorities of the place workerd runs in, and to ` +
      `nothing else. ` +
      (declared[0].network !== undefined && declared[0].network.tlsOptions === undefined
        ? `A network service that sets no tlsOptions has no TLS: every https:// URL asked of it fails before it is dialled ` +
          `(lint/test/workerd-outbound-tls.test.mjs). `
        : "") +
      remedy,
    );
  }
  let held = 0;
  for (const { wsvc, tier } of walked) {
    if (tier !== "hypervisor") continue;
    const gob = globalOutboundOf(wsvc);
    if (isDeepStrictEqual(gob, plainly) || isDeepStrictEqual(gob, noNetwork.worker.globalOutbound)) {
      held += 1;
      continue;
    }
    violations.push(
      `lint-bundle-isolation: Worker "${wsvc.name}" (tier=hypervisor) sends what it requests without a binding to ` +
      `${JSON.stringify(gob)} ${cite}. Inv 1 leaves a hypervisor-tier Worker's global outbound to the Worker, and this invariant ` +
      `holds it to a service that is read: set globalOutbound = "${IMPLICIT_SERVICE}", with no entrypoint and no props, which the ` +
      `config declares as workerd's schema writes the service it defines itself, or "${noNetwork.name}" for a Worker that asks ` +
      `for no URL of its own. A peer is reached through a service binding bound to a connection.`,
    );
  }
  return held;
}

// ── Walk: per-Worker analysis ────────────────────────────────────────────

function workersIn(config) {
  return (config.services ?? []).filter((s) => s.worker);
}

function tierForWorker(workerName, cluster, serviceToBundle, warnings) {
  // The workerdServiceName field in cluster.capnp is the canonical join
  // key, within the config's host (buildServiceToBundleIndex). A workerd
  // service that isn't claimed by any bundle of that host is treated
  // as cluster-tier (the strictest default — orphans don't get
  // hypervisor privileges), but a WARNING surfaces because that's the
  // alias-miss case math-friend gap 3 highlighted: silent default is
  // either an unmapped bundle or a typo.
  const bundleName = serviceToBundle[workerName];
  if (!bundleName) {
    warnings.push(
      `lint-bundle-isolation: workerd service "${workerName}" has no ` +
      `matching bundle in cluster.toml (no bundle in this config's workerd ` +
      `names it in workerdServiceName). Treating as cluster-tier ` +
      `(strict default). If this Worker is a bundle's, write ` +
      `workerdServiceName = "${workerName}" on the bundle whose image runs ` +
      `this config, or on a \`workerd\` bundle that names that bundle as its ` +
      `host (ADR-0089 §2, §3). If it's an auxiliary service with no bundle ` +
      `counterpart, this warning is informational.`,
    );
    return { tier: "cluster", bundleName: null };
  }
  const bundle = (cluster.bundles ?? []).find((b) => b.name === bundleName);
  return { tier: bundle?.tier ?? "cluster", bundleName: bundle?.name ?? null };
}

function bindingsOf(workerSvc) {
  return workerSvc.worker?.bindings ?? [];
}

// The service a Worker's global fetch() goes to. evalWorkerdConfig writes the
// schema's default in, so every Worker of a config it read has one.
function globalOutboundOf(workerSvc) {
  return workerSvc.worker?.globalOutbound ?? null;
}

// ── Invariants ───────────────────────────────────────────────────────────

// Where the one global outbound that carries no network is written.
const NO_NETWORK_SOURCE = "cli/lib/cluster/workerd-no-network.mjs";
const NO_NETWORK_REMEDY = `set globalOutbound = "${NO_NETWORK_SERVICE}", the service the emitter writes into every config (${NO_NETWORK_SOURCE})`;

// The fields of workerd's Worker a cluster-tier Worker may set: what it runs
// (its code and its compatibility date), what it is bound to (Inv 2, 4, 16 and
// 17 read its bindings), and where what it requests without a binding goes
// (held below).
//
// Its compatibility flags are not among them. A flag turns an API on, changes
// what one does, or has workerd do something of its own: with `python_workers`
// set, the pinned workerd looked a name up as it started, whatever the
// Worker's global outbound (ADR-0013, 2026-12-06 amendment). What a flag
// reaches is known only by reading the flag, and a Worker sets none.
//
// The date is among them, and is read: workerd refuses a Worker without one,
// and a date turns on every flag whose date it has reached. A date is
// admitted when each flag it turns on has been read (checkInvariant1 below;
// lint/lib/workerd-flags.mjs holds the flags). That is also how a Worker
// comes to run under a flag: by a date that turns it on, once it is read.
//
// The Durable Object fields are not among them either. ADR-0013's Decision
// gives a tool bundle's Worker no storage ("No SQLite. No DO."), and nothing
// held that until this list did.
const CLUSTER_WORKER_FIELDS = [
  "modules",
  "serviceWorkerScript",
  "compatibilityDate",
  "bindings",
  "globalOutbound",
];
const CLUSTER_WORKER_FIELDS_SAID = "its code, its compatibility date, its bindings and its globalOutbound";

// The kinds of workerd's Worker.Module a cluster-tier Worker's code is made
// of, with the two fields beside them: what the module is imported as, and
// the names a CommonJS module exports. Each kind is code the Worker runs or a
// value it imports, and importing one has workerd do nothing else.
//
// The Python kinds are not among them. A Python module runs only under the
// flag `python_workers`, which a cluster-tier Worker cannot be given (it sets
// no flag, and no date it may run on turns that one on). A Python
// requirement, in the schema's words, "will be installed prior to the
// execution of the worker": the pinned workerd takes one beside JavaScript
// and dials nothing (ADR-0013's 2026-12-06 amendment on dates, item 8), and
// that is what one workerd does, not what the kind is. Nor is `obsolete`, the
// place the schema keeps for a kind it retired.
const CLUSTER_MODULE_FIELDS = ["name", "namedExports", "esModule", "commonJsModule", "text", "data", "wasm", "json"];
const CLUSTER_MODULE_KINDS_SAID = "code and data: an ES module, a CommonJS module, text, data, Wasm or JSON";

// The fields of workerd's Config the rails read: the services, each read by
// the invariants above for what it is, and the sockets, which Inv 19 reads.
// Every other field acts on every Worker in the process (Inv 21).
const CONFIG_FIELDS = ["services", "sockets"];

/**
 * @param {{name: string, worker: object}} noNetwork the no-network Worker's
 *   service entry, evaluated: the one global outbound that carries no network.
 *   `services` holds it, because the emitter writes it into every config
 * @param {string} defaultOutbound the service workerd's schema names for a
 *   Worker that sets no globalOutbound (`defaultGlobalOutbound`)
 * @param {object} unset a Worker that sets nothing, evaluated (`unsetValue`)
 * @param {object} unsetModule a Worker's module that sets nothing, evaluated
 * @param {Map<string, Awaited<ReturnType<typeof flagsAt>>>} flagsByDate what
 *   the pinned workerd said of each date a cluster-tier Worker is written on
 */
function checkInvariant1(workerSvc, tier, services, noNetwork, defaultOutbound, unset, unsetModule, flagsByDate, violations) {
  if (tier === "hypervisor") return;
  const who = `lint-bundle-isolation: Worker "${workerSvc.name}" (tier=${tier})`;
  const rule = `What a cluster-tier Worker requests without a binding must reach no network (Inv 1, ADR-0013)`;

  // Its date, by what the date turns on. workerd was asked before this walk.
  const date = workerSvc.worker?.compatibilityDate;
  if (typeof date !== "string") {
    violations.push(
      `${who} has no compatibility date. workerd starts no Worker without one, and Inv 1 reads a cluster-tier ` +
      `Worker's date by the flags it turns on (ADR-0013). Give it one: the date the workerd package names turns on ` +
      `only flags that have been read (lint/lib/workerd-flags.mjs).`,
    );
  } else {
    for (const problem of dateProblems(flagsByDate.get(date))) violations.push(`${who} ${problem}`);
  }

  // Every way out that is not a binding or the global outbound. The fields
  // are not listed: what the rail does not read must be unset.
  for (const field of fieldsSetOutside(workerSvc.worker ?? {}, unset, CLUSTER_WORKER_FIELDS)) {
    violations.push(
      `${who} sets ${field} (${JSON.stringify(workerSvc.worker[field])}), a field of workerd's Worker this rail does not read. ` +
      `ADR-0013 gives a cluster-tier Worker no storage and no way out but its bindings: it sets ` +
      `${CLUSTER_WORKER_FIELDS_SAID}, and leaves every other field as workerd's schema has it unset (Inv 1). ` +
      `Leave ${field} unset.`,
    );
  }

  // What its code is made of. A module's kind is a member of the schema's
  // union, printed as a field, so a kind is held as a field is: one the rail
  // has not read is named, with no list of them.
  for (const module of workerSvc.worker?.modules ?? []) {
    for (const field of fieldsSetOutside(module, unsetModule, CLUSTER_MODULE_FIELDS)) {
      violations.push(
        `${who} has a module ${JSON.stringify(module.name ?? "")} that sets ${field}, which this rail does not read as code. ` +
        `A cluster-tier Worker's modules are ${CLUSTER_MODULE_KINDS_SAID} (Inv 1, ADR-0013 as amended 2026-12-09). ` +
        `Write the module as one of those.`,
      );
    }
  }

  const gob = globalOutboundOf(workerSvc);
  // gob has shape {name: "...", props: ...} for a ServiceDesignator
  const target = typeof gob === "string" ? gob : gob?.name;
  if (typeof target !== "string" || target === "") {
    // Not a config evalWorkerdConfig read, or a designator with no name. What
    // workerd would do is not this rail's to guess.
    violations.push(
      `${who} names no service as its globalOutbound, so this rail cannot say what its global fetch() reaches. ` +
      `${rule}: ${NO_NETWORK_REMEDY}.`,
    );
    return;
  }
  if (target === noNetwork.name) {
    // The name is the no-network Worker's: the emitter writes that service
    // into every config, and Inv 16 (a) refuses one config.capnp declares.
    if (!isDeepStrictEqual(gob, noNetwork.worker.globalOutbound)) {
      violations.push(
        `${who} names the no-network Worker as ${JSON.stringify(gob)}. It has one entrypoint and takes no props: ` +
        `${NO_NETWORK_REMEDY} (Inv 1, ADR-0013).`,
      );
    }
    return;
  }
  const svc = services.find((s) => s.name === target);
  if (!svc) {
    violations.push(
      `${who} sends its global fetch() to service "${target}", which the config does not declare ` +
      `(Inv 1 — orphan global outbound).` +
      (target === defaultOutbound ? ` It is the service workerd's schema names for a Worker that sets no globalOutbound.` : "") +
      (target === IMPLICIT_SERVICE ? ` workerd defines that service itself, with access to public addresses, when the config does not.` : "") +
      ` ${rule}: ${NO_NETWORK_REMEDY}.`,
    );
    return;
  }
  const kind = serviceKind(svc);
  if (kind === "network") {
    const allow = networkAllow(svc);
    violations.push(
      `${who} wires globalOutbound to network service "${target}", which ` +
      (allow === null
        ? `declares no allow list, so workerd applies its default and the Worker reaches what that allows`
        : allow.length === 0
          ? `allows no address. workerd still looks up each hostname the Worker names before it applies the list, so ` +
            `the Worker can hand names of its choosing to the host's resolver`
          : `allows ${allow.map((a) => JSON.stringify(a)).join(", ")}`) +
      `. ${rule}. Either re-tier the bundle to hypervisor, or ${NO_NETWORK_REMEDY} ` +
      `and reach each peer through a service binding bound to a connection.`,
    );
    return;
  }
  // Per math-friend gap 4: an external-server-backed service is also a
  // network-reachable upstream. A cluster-tier bundle pointing
  // globalOutbound at one bypasses Inv 4's connection/external discipline by
  // making ALL unbound fetch() egress reach that target.
  if (kind === "external") {
    violations.push(
      `${who} wires globalOutbound to external-server service "${target}" — ` +
      `cluster-tier bundles MUST route external upstreams through an ` +
      `explicit service binding, not via globalOutbound (Inv 1, ADR-0013, ` +
      `gap 4 of the ADR-0018 lint review). This shape would let unbound ` +
      `fetch() in the worker reach "${target}" without an authorized ` +
      `binding name on this bundle's manifest.`,
    );
    return;
  }
  // Another Worker, a disk, or a kind of service this rail does not know.
  // Each is something every unbound fetch() would reach with no binding of
  // the bundle's naming it.
  violations.push(
    `${who} wires globalOutbound to "${target}", a ${kind} service. Every unbound fetch() in the Worker would ` +
    `reach it, with no binding on this bundle's manifest that names it (Inv 1, ADR-0013). Reach it through a ` +
    `service binding bound to a connection, and ${NO_NETWORK_REMEDY}.`,
  );
}

// Inv 17 — a cluster-tier Worker's bindings are of the kinds this rail reads
// (ADR-0013, 2026-12-05 amendment).
//
// Inv 1 leaves a cluster-tier Worker no way out but its bindings, so each
// binding has to be one an invariant reads for that tier. Two kinds are: a
// `service` binding (Inv 4 and Inv 16 hold what it names) and a `text`
// binding (Inv 16 (e)). workerd's schema has many more, and several are ways
// out in themselves: a KV, R2, queue or analytics binding names a service,
// `fromEnvironment` reads the host's environment, `wrapped` carries bindings
// of its own, `workerLoader` runs code with bindings it is given at runtime,
// and `workerdDebugPort` connects to an address the Worker chooses. The rail
// lists none of them. A binding of any kind but the two is refused, so a
// kind a later workerd adds is refused too.
//
// A `durableObjectNamespace` binding is one of the refused, though Inv 12
// reads it on every Worker: a cluster-tier Worker declares no Durable Objects
// (Inv 1), so such a binding could only name another Worker's.
const CLUSTER_BINDING_KINDS = ["service", "text"];

/** The member of workerd's Binding union a binding sets: its one key besides `name`, or null when it has not exactly one. */
function bindingKind(binding) {
  const members = Object.keys(binding ?? {}).filter((key) => key !== "name");
  return members.length === 1 ? members[0] : null;
}

/** @returns {number} how many bindings were read */
function checkInvariant17(workerSvc, tier, violations) {
  if (tier === "hypervisor") return 0;
  const who = `lint-bundle-isolation: Worker "${workerSvc.name}" (tier=${tier})`;
  const read = CLUSTER_BINDING_KINDS.map((kind) => `\`${kind}\``).join(" or ");
  for (const b of bindingsOf(workerSvc)) {
    const kind = bindingKind(b);
    if (!CLUSTER_BINDING_KINDS.includes(kind)) {
      violations.push(
        `${who} has binding "${b.name}", ` +
        (kind === null ? `which sets ${JSON.stringify(Object.keys(b))} and so is of no one kind` : `a \`${kind}\` binding`) +
        `. A cluster-tier Worker's bindings are its only way out (Inv 1), so each is of a kind an invariant of this ` +
        `rail reads: ${read} (Inv 17, ADR-0013). Reach a peer through a service binding bound to a connection.`,
      );
    }
  }
  return bindingsOf(workerSvc).length;
}

function checkInvariant2(workerSvc, bundleName, credentialAllowList, violations) {
  for (const b of bindingsOf(workerSvc)) {
    const allow = credentialAllowList[b.name];
    if (!allow) continue;
    // Resolve the workerd service name back through the workerdServiceName
    // index — but at this point the caller already has the bundle name in
    // hand, so use it directly. If bundleName is null (no manifest match)
    // the lint already flagged the orphan; treat null as a separate
    // failure surface (orphan worker can't hold credentials).
    if (bundleName === null) {
      violations.push(
        `lint-bundle-isolation: Worker "${workerSvc.name}" has credential ` +
        `binding "${b.name}" but is not mapped to any cluster bundle ` +
        `(no bundle declares workerdServiceName = "${workerSvc.name}"). ` +
        `Add the bundle to cluster.toml with holdsCredential = [..., ` +
        `"${b.name}", ...] OR remove the binding from the workerd config.`,
      );
      continue;
    }
    if (!allow.includes(bundleName)) {
      violations.push(
        `lint-bundle-isolation: Worker "${workerSvc.name}" (bundle ` +
        `"${bundleName}") has binding "${b.name}" but is not on the ` +
        `credential-binding allow-list (allowed: ${allow.join(", ")}) — ` +
        `Inv 2, ADR-0013. To grant this binding, add "${b.name}" to the ` +
        `bundle's holdsCredential list in cluster.toml.`,
      );
    }
  }
}

// The vault's key is the variable a literal `env://NAME` key source of the
// gateway's host names, which the render binds on the host's Worker from its
// environment (keySourceVariable, ADR-0014, ADR-0090 §5, amended 2026-12-20).
// It is a credential binding, which the declaration states by name as it
// states the key source and the helper: the host lists it in holdsCredential,
// and the allow-list then keeps it off every other bundle's Worker. Returns
// the name, or null when the host's key source names none.
function checkInvariant2Key(host, violations) {
  let name;
  try {
    name = keySourceVariable(host);
  } catch (e) {
    violations.push(`lint-bundle-isolation: ${e.message} (Inv 2)`);
    return null;
  }
  if (name === null) return null;
  if (!(host.holdsCredential ?? []).includes(name)) {
    violations.push(
      `lint-bundle-isolation: bundle "${host.name}" runs the gateway, and its ${KEY_SOURCE_BINDING} names "${name}", the ` +
        `variable the vault reads its key from, which the render binds on its Worker (ADR-0014, ADR-0090 §5). "${name}" is ` +
        `a credential binding: add it to the bundle's holdsCredential list in cluster.toml (Inv 2, ADR-0013).`,
    );
  }
  return name;
}

// The caller token the vault sends the key helper is a credential binding
// too (ADR-0019, amended 2026-12-23). When the gateway's host declares its env
// row, the render binds it on the host's Worker from the environment, so the
// host lists it in holdsCredential, and the allow-list then keeps it off every
// other bundle's Worker. A host that declares none binds the empty text, which
// holds nothing. Returns whether the host declares it.
function checkInvariant2Token(host, violations) {
  const declared = gatewayValueRows(host).some((r) => r?.name === HELPER_TOKEN_BINDING);
  if (declared && !(host.holdsCredential ?? []).includes(HELPER_TOKEN_BINDING)) {
    violations.push(
      `lint-bundle-isolation: bundle "${host.name}" runs the gateway and declares ${HELPER_TOKEN_BINDING}, the caller token ` +
        `the vault sends the key helper, which the render binds on its Worker (ADR-0019, amended 2026-12-23). ` +
        `${HELPER_TOKEN_BINDING} is a credential binding: add it to the bundle's holdsCredential list in cluster.toml (Inv 2, ADR-0013).`,
    );
  }
  return declared;
}

function checkInvariant3(cluster, violations) {
  for (const b of cluster.bundles ?? []) {
    if (!b.tier) {
      violations.push(
        `lint-bundle-isolation: bundle "${b.name}" in cluster.toml missing ` +
        `tier classification — Inv 3, ADR-0011.`,
      );
      continue;
    }
    if (b.tier !== "hypervisor" && b.tier !== "cluster") {
      violations.push(
        `lint-bundle-isolation: bundle "${b.name}" has unknown tier ` +
        `"${b.tier}" — must be "hypervisor" or "cluster" (Inv 3, ADR-0011).`,
      );
      continue;
    }
    // Per math-friend gap 1: tier=hypervisor inherits Inv 1 / Inv 2 /
    // Inv 4 exemptions, so promotion to hypervisor needs an explicit
    // justification visible in code review.
    if (b.tier === "hypervisor") {
      const rationale = b.hypervisorRationale ?? "";
      if (rationale.trim().length === 0) {
        violations.push(
          `lint-bundle-isolation: bundle "${b.name}" is tier=hypervisor ` +
          `but hypervisorRationale is empty — Inv 3, ADR-0011 three-` +
          `criterion test. Promotion to hypervisor inherits the Inv 1/2/4 ` +
          `exemptions and must be explicitly justified in the manifest. ` +
          `Add a non-empty hypervisorRationale = "..." field explaining ` +
          `(a) the trust-mediation role, (b) the multi-bundle blast ` +
          `radius, and (c) the singleton property.`,
        );
      }
    }
  }
}

/**
 * Invariant 6 (ADR-0030 §A5, ADR-0089 §5): every input's host is read by
 * the parser's own function, `inputHosts`: the bundle its `tenancy.host`
 * names, or else the bundle of its own name. An input with neither runs
 * outside the cluster, and nothing places it on the gateway (§5, amended
 * 2026-12-08). This rail reads the cluster as given, so what that function
 * refuses (a retired key with a value, a host that is no bundle, inputs that
 * say they share a host and do not run in one) is a violation here too.
 *
 * An input's trusted tier is its host's:
 *
 *   - tenancy.trustedTier = true   → the input runs in a hypervisor-tier
 *                                    bundle (trusted-tier bundles carry
 *                                    hypervisor-layer bindings per
 *                                    ADR-0013). An input that runs in no
 *                                    bundle of the cluster has no tier to be
 *                                    trusted with.
 *   - tenancy.trustedTier = false  → the input does not run in a
 *                                    hypervisor-tier bundle (tool-bundle
 *                                    workers are sandboxed per the
 *                                    slice-grant model).
 *
 * Every input is held to it however its host was read: declared, by name,
 * or shared with another input. None is exempt.
 *
 * Skipped (no-op) when the cluster has no inputs declared.
 */
function checkInvariant6(cluster, violations) {
  const bundles = cluster.bundles ?? [];
  const bundleByName = new Map(bundles.map((b) => [b.name, b]));
  const { hosts, problems } = inputHosts(cluster.inputs ?? [], bundles);
  for (const p of problems) violations.push(`lint-bundle-isolation: ${p}. Inv 6, ADR-0030 §A5.`);

  for (const input of cluster.inputs ?? []) {
    const trustedTier = input.tenancy?.trustedTier === true;
    const host = hosts.get(input.name);
    if (host === undefined) {
      if (trustedTier) {
        violations.push(
          `lint-bundle-isolation: input "${input.name}" declares ` +
          `tenancy.trustedTier=true but runs in no bundle of the cluster ` +
          `(no tenancy.host, and no bundle named "${input.name}"). The tier ` +
          `is its host's: name a hypervisor-tier host, or remove trustedTier. ` +
          `Inv 6, ADR-0030 §A5.`,
        );
      }
      continue;
    }
    const tier = bundleByName.get(host)?.tier;
    if (trustedTier && tier !== "hypervisor") {
      violations.push(
        `lint-bundle-isolation: input "${input.name}" declares ` +
        `tenancy.trustedTier=true but runs in "${host}", whose tier is ` +
        `"${tier}". Trusted-tier inputs MUST run in a hypervisor-tier ` +
        `bundle per ADR-0013 / threat-model §13.7.4. Inv 6, ADR-0030 §A5.`,
      );
    }
    if (!trustedTier && tier === "hypervisor") {
      violations.push(
        `lint-bundle-isolation: input "${input.name}" runs in "${host}" ` +
        `(a hypervisor-tier bundle) but tenancy.trustedTier is not true. ` +
        `Either flip trustedTier to acknowledge the trust grant, or move ` +
        `the input to a cluster-tier bundle. Its host is ${
          (input.tenancy?.host ?? "") !== "" ? "declared (tenancy.host)" : "the bundle of its name"
        }. Inv 6, ADR-0030 §A5.`,
      );
    }
  }
}

/**
 * The names bundles read through connections (ADR-0075 §9): every env row
 * bound to a connection, with the connection. What a `[[wires]]` row's
 * `binding` was. The parser holds each such row to a connection its own
 * bundle declares (`connections.mjs`, `assertEnvBindings`); a row that names
 * none is a violation here too, rather than a name that grants nothing.
 *
 * @returns {Array<{from: string, binding: string, connection: string, to: string[]}>}
 *   `to` is every bundle the connection targets, in any env, in target order.
 */
function connectionBindings(cluster, violations) {
  const connections = cluster.connections ?? [];
  const out = [];
  for (const b of cluster.bundles ?? []) {
    // A Worker inside another bundle's workerd declares its rows too.
    for (const row of envRowsOf(b)) {
      if (!row.connection) continue;
      const c = connections.find((x) => x.from === b.name && x.name === row.connection);
      if (!c) {
        violations.push(
          `lint-bundle-isolation: bundle "${b.name}" env row "${row.name}" is bound to ` +
          `connection "${row.connection}", which "${b.name}" does not declare (ADR-0075 §9).`,
        );
        continue;
      }
      // A Service cloister does not place is no bundle: it hosts no Worker
      // and no tenant, so it is not one of the bundles a binding reaches.
      const to = (c.targets ?? []).filter((t) => !isServiceTarget(t)).map((t) => t.bundle);
      out.push({ from: b.name, binding: row.name, connection: c.name, to: [...new Set(to)] });
    }
  }
  return out;
}

/** The names `bundleName` reads through a connection, from its env rows. */
function connectionBindingNames(bindings, bundleName) {
  return new Set(bindings.filter((x) => x.from === bundleName).map((x) => x.binding));
}

/** What to declare for a service binding no connection grants. */
function bindingRemedy(cluster, bundleName, binding, target) {
  const bundle = (cluster.bundles ?? []).find((b) => b.name === bundleName);
  // Where the bundle's kind keeps its env rows (ADR-0089 §3).
  const table = isHosted(bundle) ? "[bundles.workerd]" : "[bundles.external]";
  return `Either declare a [[connections]] row from "${bundleName}" and, under its ` +
    `${table}, an env row name = "${binding}" bound to it (ADR-0075 §9), ` +
    `declare an external service named "${target}" in config.capnp, or remove the binding.`;
}

/**
 * Invariant 7 (ADR-0034 / cloister-ce936e): every `TenantDispatchRow`
 * in a `tenantDispatch` route MUST resolve, through an env row of its
 * `binding`'s name bound to a connection, to the bundles the connection
 * targets, and each such bundle must be the host of an input, under the
 * row's `name` (tenant name == bundle name == host), or run an instance for
 * each tenant (`perTenant`), named for its row by construction. This is the
 * tenant-dispatch ↔ host alignment invariant — without it, an operator can
 * declare routing to a tenant that has no bundle running its input.
 *
 * Per `docs/reference/tenancy-model.md`. The substrate's two tenancy
 * primitives (`InputSpec.tenancy` per-input + `TenantDispatchRow`
 * per-route) compose via this invariant: the row's `binding` resolves
 * a connection to a bundle; inputs run in that bundle (`inputHosts`, ADR-0089
 * §5); and the bundle's name MUST be the row's `name`, unless it runs once
 * per tenant (ADR-0075 §20).
 *
 * A wire's binding was unique across the cluster; an env row's name is
 * unique only within its bundle. So a binding may resolve to more than one
 * bundle, and then EVERY one must host the tenant: which env row the
 * dispatcher reads is not something this rail guesses.
 *
 * Skipped (no-op) when no tenantDispatch route is declared (pre-ADR-0034
 * single-tenant deployments are back-compat by construction).
 */
function checkInvariant7(cluster, bindings, violations) {
  const routes = cluster.routes ?? [];
  const tenantDispatchRoutes = routes.filter((r) => r.kind?.tenantDispatch);
  if (tenantDispatchRoutes.length === 0) return; // no-op: single-tenant

  const bundles  = cluster.bundles ?? [];
  const inputs   = cluster.inputs ?? [];

  // Index: binding name → every bundle a connection bound to it targets
  const bindingToBundles = new Map();
  for (const x of bindings) {
    const set = bindingToBundles.get(x.binding) ?? new Set();
    for (const to of x.to) set.add(to);
    bindingToBundles.set(x.binding, set);
  }
  const perTenant = new Set(bundles.filter((b) => b.perTenant === true).map((b) => b.name));
  // The bundles inputs run in, read as the parser reads them (`inputHosts`,
  // ADR-0089 §5). Inv 6 reports what that reading refuses.
  const { byHost } = inputHosts(inputs, bundles);

  for (const route of tenantDispatchRoutes) {
    const tenants = route.kind.tenantDispatch.tenants ?? [];
    for (const row of tenants) {
      if (!row.binding) continue; // operator error caught elsewhere
      const targetBundles = [...(bindingToBundles.get(row.binding) ?? [])];
      if (targetBundles.length === 0) {
        violations.push(
          `lint-bundle-isolation: tenantDispatch row "${row.name}" ` +
          `(binding=${JSON.stringify(row.binding)}) does not resolve to any ` +
          `connection — Inv 7, ADR-0034 / cloister-ce936e. Declare an env row ` +
          `named ${JSON.stringify(row.binding)} bound to a connection to the ` +
          `tenant's bundle (ADR-0075 §9) OR remove the tenant row.`,
        );
        continue;
      }
      // Soft check: when no inputs are declared (pre-ADR-0026 cluster.toml),
      // skip the alignment check — the recipe demonstrates the routing
      // primitive without requiring a full inputs declaration.
      if (inputs.length === 0) continue;
      for (const targetBundle of targetBundles) {
        // The row aligns when the bundle it reaches is the row's, named for
        // it or running an instance for each row, and an input runs there.
        const own = targetBundle === row.name || perTenant.has(targetBundle);
        if (own && byHost.has(targetBundle)) continue;
        const via = `tenantDispatch row "${row.name}" routes to bundle "${targetBundle}" (via binding ${JSON.stringify(row.binding)})`;
        violations.push(
          !own
            ? `lint-bundle-isolation: ${via}, and a tenant row is named for the bundle it reaches ` +
              `(inputs in "${targetBundle}": ${(byHost.get(targetBundle) ?? []).join(", ") || "none"}). ` +
              `Rename the row "${targetBundle}", bind it to a connection to a bundle named "${row.name}", or have ` +
              `"${targetBundle}" run an instance for each tenant (perTenant = true, ADR-0075 §20) — Inv 7, ADR-0034.`
            : `lint-bundle-isolation: ${via}, and no input runs there. A tenant's input runs in its ` +
              `bundle: set tenancy.host = "${targetBundle}" on it, or name the input "${targetBundle}" (ADR-0089 §5) — Inv 7, ADR-0034.`,
        );
      }
    }
  }
}

/**
 * Invariant 8 (ADR-0034 / cloister-cedcf3 Phase 2): a bundle declaring
 * `perTenant = true` MUST have a `tenantDispatch` route declared in
 * `cluster.routes`. Otherwise the per-tenant declaration is a no-op —
 * the operator asked for tenant-scoped instances but provided no way to
 * route external traffic to them.
 *
 * Stricter sub-check: if a `tenantDispatch` route exists, at least ONE
 * of its tenants' `binding` values SHOULD reach the perTenant bundle.
 * This invariant implements only the existence check; Inv 9 walks the
 * binding → connection → bundle chain.
 *
 * Per `docs/reference/tenancy-model.md`. The substrate's `perTenant`
 * field (cluster.capnp Bundle.perTenant @8) signals to emit-compose
 * Phase 2 that one container per tenant should be emitted; this lint
 * catches the typo / forgotten-route case at the manifest layer instead
 * of surfacing as silent absence at boot.
 *
 * Skipped (no-op) when no perTenant bundles exist (pre-cedcf3
 * deployments are back-compat by construction).
 */
function checkInvariant8(cluster, violations) {
  const bundles = cluster.bundles ?? [];
  const perTenantBundles = bundles.filter((b) => b.perTenant === true);
  if (perTenantBundles.length === 0) return; // no-op for non-multi-tenant

  const routes = cluster.routes ?? [];
  const hasTenantDispatch = routes.some((r) => r.kind?.tenantDispatch);
  if (!hasTenantDispatch) {
    for (const b of perTenantBundles) {
      violations.push(
        `lint-bundle-isolation: bundle "${b.name}" declares perTenant = true but ` +
        `cluster.routes has NO tenantDispatch route — Inv 8, ADR-0034 / cloister-cedcf3. ` +
        `Add a [[routes]] entry with kind = "tenantDispatch" OR remove the ` +
        `perTenant flag from this bundle.`,
      );
    }
  }
}

/**
 * Invariant 9 (ADR-0034 / cloister-cedcf3 Phase 2 piece 3): each
 * perTenant=true bundle must be the target of at least one connection
 * bound to an env row whose name appears as a `tenantDispatch` row's
 * `binding`. Otherwise the perTenant declaration is reachable only via
 * direct in-cluster bindings — external traffic can't dispatch to a
 * per-tenant instance of the bundle.
 *
 * The chain Inv 9 enforces:
 *
 *   tenantDispatch row.binding ──► an env row of that name, bound to a connection
 *                                   └─► a target of that connection == this perTenant bundle
 *
 * Without this chain, an operator might declare `perTenant=true` and a
 * tenantDispatch route, but point their tenantDispatch rows at a
 * DIFFERENT bundle. Inv 8 catches the no-route case; Inv 9 catches the
 * wrong-route case.
 *
 * Skipped (no-op) when there are no perTenant bundles OR no
 * tenantDispatch routes (Inv 8 covers those edges).
 */
function checkInvariant9(cluster, bindings, violations) {
  const bundles    = cluster.bundles ?? [];
  const routes     = cluster.routes ?? [];
  const perTenantBundles = bundles.filter((b) => b.perTenant === true);
  const tenantDispatchRoutes = routes.filter((r) => r.kind?.tenantDispatch);

  // Both sides empty → Inv 8 handles edges; here just no-op.
  if (perTenantBundles.length === 0) return;
  if (tenantDispatchRoutes.length === 0) return; // Inv 8 already flagged

  // Build the set of bindings referenced by any tenantDispatch row.
  const dispatchedBindings = new Set();
  for (const route of tenantDispatchRoutes) {
    const tenants = route.kind.tenantDispatch.tenants ?? [];
    for (const row of tenants) {
      if (row.binding) dispatchedBindings.add(row.binding);
    }
  }

  // For each perTenant bundle, find at least one connection that targets
  // it AND is bound to an env row named in dispatchedBindings.
  for (const b of perTenantBundles) {
    const incoming = bindings.filter((x) => x.to.includes(b.name));
    const matching = incoming.find((x) => dispatchedBindings.has(x.binding));
    if (!matching) {
      const tenantBindingsList = Array.from(dispatchedBindings).sort().join(", ");
      const incomingBindingsList = incoming.map((x) => x.binding).sort().join(", ") || "(none)";
      violations.push(
        `lint-bundle-isolation: perTenant=true bundle "${b.name}" is the target of no connection ` +
        `bound to an env row named by a tenantDispatch row's binding — Inv 9, ADR-0034 / cloister-cedcf3. ` +
        `tenantDispatch bindings: [${tenantBindingsList}]; env rows bound to connections to this bundle: [${incomingBindingsList}]. ` +
        `Either point a tenantDispatch row's binding at one of those env rows, or add a connection ` +
        `to this bundle and an env row bound to it named as a tenantDispatch row's binding (ADR-0075 §9).`,
      );
    }
  }
}

function checkInvariant4(workerSvc, tier, bundleName, cluster, services, bindings, violations) {
  if (tier !== "cluster") return;
  if (!bundleName) return; // already flagged by tier defaulting + Inv 3
  const connected = connectionBindingNames(bindings, bundleName);
  // External-server-backed bindings (cloister-b65a20). A service binding
  // whose target is a config.capnp service with `external = (...)` lands
  // entirely inside this workerd config — no connection is required
  // because no other bundle is on the other end. Build the allow-set
  // once for every service binding scan below.
  const externalServices = new Set(
    services.filter((s) => s.external).map((s) => s.name),
  );
  for (const b of bindingsOf(workerSvc)) {
    // Only service bindings need connections — text / DO-namespace / kv
    // bindings are intra-bundle declarations, not cross-bundle topology.
    if (!b.service) continue;
    if (connected.has(b.name)) continue;                   // (a) connected
    const target = typeof b.service === "string" ? b.service : b.service.name;
    if (externalServices.has(target)) continue;            // (b) external
    violations.push(
      `lint-bundle-isolation: Worker "${workerSvc.name}" (cluster-tier ` +
      `bundle "${bundleName}") has service binding "${b.name}" (→ "${target}") ` +
      `but "${bundleName}" has no env row of that name bound to a connection AND ` +
      `config.capnp has no \`external\` service entry for it — orphan binding ` +
      `(Inv 4, ADR-0013). ${bindingRemedy(cluster, bundleName, b.name, target)}`,
    );
  }
}

// Inv 5 — Hypervisor-to-hypervisor service bindings MUST be env rows bound
// to connections (ADR-0075 §9). Per math-friend ADR-0018 review gap 5.
//
// The check: for a hypervisor-tier Worker, every service binding whose
// target maps to ANOTHER hypervisor-tier bundle (via workerdServiceName
// or a `service` entry whose name matches a bundle) must be an env row of
// the Worker's bundle bound to a connection. External-server-backed
// bindings still get the (b) carve-out — those don't address a bundle.
function checkInvariant5(workerSvc, tier, bundleName, cluster, services, serviceToBundle, bindings, violations) {
  if (tier !== "hypervisor") return;
  if (!bundleName) return;
  const externalServices = new Set(
    services.filter((s) => s.external).map((s) => s.name),
  );
  // Build set of hypervisor-tier bundle names for quick lookup.
  const hypervisorBundles = new Set(
    (cluster.bundles ?? []).filter((b) => b.tier === "hypervisor").map((b) => b.name),
  );
  const connected = connectionBindingNames(bindings, bundleName);
  for (const b of bindingsOf(workerSvc)) {
    if (!b.service) continue;
    const target = typeof b.service === "string" ? b.service : b.service.name;
    if (externalServices.has(target)) continue;  // external upstream, not a bundle
    // Does this service binding's target name map to a hypervisor-tier
    // bundle? Two paths:
    //   (1) the target IS a workerdServiceName claimed by a hypervisor
    //       bundle (e.g. service "cloister" → bundle "cloister-router")
    //   (2) the target name EQUALS a hypervisor bundle's name directly
    //       (e.g. a `service = "notme-identity"` binding)
    const mappedBundle = serviceToBundle[target];
    const targetBundle = mappedBundle ?? target;
    if (!hypervisorBundles.has(targetBundle)) continue;
    // Self-binding (hypervisor bundle binding to itself) — no connection
    // required; intra-bundle plumbing.
    if (targetBundle === bundleName) continue;
    if (connected.has(b.name)) continue;          // connected ✓
    violations.push(
      `lint-bundle-isolation: hypervisor-tier bundle "${bundleName}" has ` +
      `service binding "${b.name}" (→ hypervisor "${targetBundle}") but no ` +
      `env row of that name bound to a connection — Inv 5, ADR-0018 review gap 5. ` +
      `Inter-hypervisor topology must be in the declared graph even when ` +
      `both ends are hypervisor-tier. ${bindingRemedy(cluster, bundleName, b.name, targetBundle)}`,
    );
  }
}

// Inv 16 — one name per connection, bound (ADR-0075 §13, §14).
//
// A source reads each of its connections under one name: the env row
// cluster.toml binds to that connection. Under workerd that name is a service
// binding on the source's Worker. Until §13 the env row, the binding and the
// name the gateway's code reads could each say something else, and nothing
// compared them. The gateway's connection to rosary was read as ROSARY_BUNDLE
// and bound as ROSARY_MCP, so under workerd the rosary backend fell back to a
// loopback URL that the Worker's `internet` service refuses, and rosary's
// tools never listed.
//
// Since §14 nobody writes that binding by hand. The render writes it into the
// config the gateway's host serves (cli/lib/cluster/gateway-config.mjs,
// ADR-0090 §2): for each env row of a Worker's bundle bound
// to a connection, an external service and a service binding of the row's
// name (cli/lib/cluster/worker-connections.mjs says which rows, and refuses
// one a binding cannot carry). It writes the same for each input that runs in
// no bundle and declares a `serviceBinding` (inputBindings), onto the host's
// own Worker. It writes one more service into every config, the no-network
// Worker (Inv 1). This lint reads that config, each cluster directory's
// gateway/config.capnp, so the checks below read what the host runs, and the
// placement gives each address on workerd's command line. It holds each
// binding the render writes to being there, on its Worker, to its service:
// the file is committed, so one the render did not write is held by what it
// lacks.
//
// Per cluster, over config.capnp as written:
//   (a) no name the emitter writes is declared by hand: a name a connection
//       or an input is bound under, as a service or as a binding on its
//       Worker, and the no-network Worker's, as a service. It would be a
//       second declaration of one name.
// Per cluster, over the config the host runs, which carries what the
// template writes:
//   (e) every external service's address is UNWIRED_ADDRESS (127.0.0.1:0),
//       where nothing can listen. An address in the config is dialed
//       wherever it runs, and under compose whatever listens there in the
//       gateway's network namespace answers; the placement's address comes
//       on the command line. An external service with no address at all
//       stops workerd from starting a run that gives no flags. No text
//       binding of a Worker is an http(s) URL either: that is the config's
//       own address for a peer, which Cloudflare's URL vars give there.
// Per Worker mapped to a bundle (workerdServiceName), and for an unmapped
// Worker with nothing of a bundle's to account for its bindings, over the
// config the host runs:
//   (b) every service binding on the Worker to a service that is not a
//       Worker (an `external` or `network` service) is named in cluster.toml:
//       by an env row of the bundle bound to a connection (a peer that is a
//       bundle), by the `serviceBinding` of an input that runs in no bundle
//       (a peer that is not), or by the bundle's `holdsCredential` (a binding
//       that reaches credential material). The first two are generated, so
//       only the third is written by hand. An input that runs in a bundle
//       names the env row of a connection to that bundle (ADR-0089 §5), so
//       its name does not authorize a binding by hand either. config.capnp
//       no longer authorizes a binding by itself: Inv 4's external carve-out
//       let ROSARY_MCP and COMPANION_MCP sit bound and read by nothing;
//   (c) no two service bindings on the Worker reach one `external` service.
//       An external service is one address, so two names for it are two
//       names for one connection. A `network` service is an egress policy,
//       not one peer, so (c) does not apply to it.
// Per cluster, over the config the host runs:
//   (d) every input's `serviceBinding` is a service binding to an `external`
//       service on a Worker of the config, which is what cluster.capnp says
//       the field names. One that runs in no bundle is generated; one that
//       runs in a bundle is the env row of a connection to it.
// And the no-network Worker in that config is the one the emitter writes, of
// which config.capnp declares no second (checkNoNetwork).
//
// Whether the address a placement gives is the connection target's is not
// checked here: the compose emitter writes it from the edge (ADR-0075 §14).

function serviceNameOf(binding) {
  return typeof binding.service === "string" ? binding.service : binding.service?.name;
}


/**
 * Inv 16 (a) and (e), and the bindings the render writes, held in the config
 * the host runs.
 *
 * (a) reads config.capnp as written (`template`): a name the render writes,
 * declared there by hand, would be a second declaration of it. (e) and the
 * rest read the config the host runs (`config`): the directory's
 * gateway/config.capnp, which `cloister cluster generate` renders from
 * config.capnp for its cluster.toml (ADR-0090 §2), and which carries each
 * service and binding the template writes. Each binding the render writes for
 * a connection, and for an input that runs in no bundle, is in that config,
 * on its Worker, to its service: the rail reads the file the host serves, so
 * a file the render did not write, or wrote for another cluster.toml, is held
 * by what it lacks as well as by what it has.
 *
 * When a row cannot be bound, its refusal is the violation, and no row is read.
 *
 * @param {object} template config.capnp as written, evaluated
 * @param {object} config gateway/config.capnp, evaluated
 * @param {string[]} names the Worker services of `config`
 * @returns {{rows: Array<object>, inputRows: Array<{inputs: string[], worker: string, host: string, name: string, service: string}>}}
 *   the connections bound in the config (`configConnections`), and the
 *   bindings written in for inputs that run in no bundle (`inputBindings`)
 */
function checkInvariant16Declared(cluster, template, config, names, noNetwork, violations) {
  let rows = [];
  let inputRows = [];
  try {
    rows = configConnections(cluster, names);
    inputRows = inputBindings(cluster, names);
  } catch (e) {
    violations.push(`lint-bundle-isolation: Inv 16: ${e.message}`);
  }
  const inputsDeclare = (row) =>
    `${row.inputs.length === 1 ? "input" : "inputs"} ${row.inputs.map((i) => `"${i}"`).join(", ")} ` +
    `declare${row.inputs.length === 1 ? "s" : ""} serviceBinding "${row.name}" and run${row.inputs.length === 1 ? "s" : ""} in no bundle`;

  // (a) no generated name is declared by hand.
  const declaredServices = new Set((template.services ?? []).map((s) => s.name));
  if (declaredServices.has(noNetwork.name)) {
    violations.push(
      `lint-bundle-isolation: config.capnp declares a service named "${noNetwork.name}". The emitter writes the no-network ` +
      `Worker under that name into every config (${NO_NETWORK_SOURCE}), so this one would be a second service of the name ` +
      `(Inv 16 (a), ADR-0013). Remove the one in config.capnp: a Worker names "${noNetwork.name}" as its globalOutbound and ` +
      `declares nothing.`,
    );
  }
  for (const row of rows) {
    const reads = `bundle "${row.bundle}" reads connection "${row.connection}" as "${row.name}"`;
    // A row inside its host binds a Worker config.capnp declares; one that
    // leaves it generates an external service, named for its Worker and row.
    if (row.external && declaredServices.has(row.service)) {
      violations.push(
        `lint-bundle-isolation: config.capnp declares a service named "${row.service}", and ${reads}, ` +
        `which generates that service (Inv 16 (a), ADR-0075 §14). Remove the one in config.capnp: ` +
        `a connection's external service and binding are written from cluster.toml.`,
      );
    }
    const worker = workersIn(template).find((w) => w.name === row.worker);
    if (worker && bindingsOf(worker).some((b) => b.name === row.name)) {
      violations.push(
        `lint-bundle-isolation: Worker "${row.worker}" in config.capnp declares a binding named ` +
        `"${row.name}", and ${reads}, which generates that binding (Inv 16 (a), ADR-0075 §14). ` +
        `Remove the one in config.capnp: a connection's binding is written from cluster.toml.`,
      );
    }
  }
  for (const row of inputRows) {
    const declares = inputsDeclare(row);
    if (declaredServices.has(row.service)) {
      violations.push(
        `lint-bundle-isolation: config.capnp declares a service named "${row.service}", and ${declares}, ` +
        `which generates that service (Inv 16 (a), ADR-0075 §14). Remove the one in config.capnp: ` +
        `an input's external service and binding are written from cluster.toml.`,
      );
    }
    const worker = workersIn(template).find((w) => w.name === row.worker);
    if (worker && bindingsOf(worker).some((b) => b.name === row.name)) {
      violations.push(
        `lint-bundle-isolation: Worker "${row.worker}" in config.capnp declares a binding named ` +
        `"${row.name}", and ${declares}, which generates that binding (Inv 16 (a), ADR-0075 §14). ` +
        `Remove the one in config.capnp: an input's binding is written from cluster.toml.`,
      );
    }
  }

  // Each binding the render writes is in the config the host runs: on its
  // Worker, to its service, which is an external one for a connection that
  // leaves the host and for an input, and the Worker the edge reaches for one
  // that stays inside it. A Worker the config lacks, at either end of the
  // edge, is Inv 18's to say.
  const services = config.services ?? [];
  const written = [
    ...rows.map((r) => ({ ...r, reads: `bundle "${r.bundle}" reads connection "${r.connection}" as "${r.name}"` })),
    ...inputRows.map((r) => ({ ...r, external: true, reads: inputsDeclare(r) })),
  ];
  for (const row of written) {
    const worker = workersIn(config).find((w) => w.name === row.worker);
    if (!worker) continue;
    const targets = services.filter((s) => s.name === row.service);
    if (!row.external && !targets.some((s) => s.worker)) continue;
    const bound = bindingsOf(worker).some((b) => b.service && serviceNameOf(b) === row.service && b.name === row.name);
    if (bound && (!row.external || targets.some((s) => s.external))) continue;
    violations.push(
      `lint-bundle-isolation: ${row.reads}, and ${GATEWAY_CONFIG_FILE} does not bind it as the render writes it: a service binding ` +
      `"${row.name}" on Worker "${row.worker}", to ${row.external ? "the external service" : "the Worker"} "${row.service}" ` +
      `(Inv 16, ADR-0075 §14). The file is not what cluster.toml renders: run \`cloister cluster generate\`.`,
    );
  }

  // (e) the config carries no address of its own. What the template writes
  // reaches the config as written, so config.capnp is where it is changed;
  // the render writes each service it adds at the unwired address.
  for (const s of config.services ?? []) {
    if (!s.external || s.external.address === UNWIRED_ADDRESS) continue;
    const address = s.external.address;
    const why = typeof address === "string" && address !== ""
      ? `address "${address}". An address in the config is dialed wherever it runs: under ` +
        `compose, whatever listens there in the gateway's network namespace answers`
      : `no address, so workerd will not start a run that gives no flags`;
    violations.push(
      `lint-bundle-isolation: external service "${s.name}" in ${GATEWAY_CONFIG_FILE} has ${why} ` +
      `(Inv 16 (e), ADR-0075 §14). ` +
      (declaredServices.has(s.name)
        ? `config.capnp declares it, and the render copies it as written: write address = "${UNWIRED_ADDRESS}" there, ` +
          `where nothing can listen, and give the real address where it runs, on workerd's command line: ` +
          `--external-addr=${s.name}=<address>.`
        : `config.capnp does not declare it, and the render writes each service it adds at "${UNWIRED_ADDRESS}": the ` +
          `file is not what cluster.toml renders. Run \`cloister cluster generate\`.`),
    );
  }

  // (e) and no URL either: a text binding that is an http(s) URL is the
  // config's own address for a peer, the same wherever it runs. The render
  // writes no URL, so one config.capnp does not declare is a file it did not
  // write.
  for (const w of workersIn(config)) {
    const declaredOn = workersIn(template).find((x) => x.name === w.name);
    for (const b of bindingsOf(w)) {
      if (typeof b.text !== "string" || !URL.canParse(b.text)) continue;
      const { protocol } = new URL(b.text);
      if (protocol !== "http:" && protocol !== "https:") continue;
      violations.push(
        `lint-bundle-isolation: text binding "${b.name}" on Worker "${w.name}" in ${GATEWAY_CONFIG_FILE} is the URL ` +
        `"${b.text}" (Inv 16 (e), ADR-0075 §14). A URL in the config is its own address for a peer, the same ` +
        `wherever it runs. ` +
        (declaredOn && bindingsOf(declaredOn).some((x) => x.name === b.name)
          ? `config.capnp declares it, and the render copies it as written: write text = "" there. Under workerd a ` +
            `peer is reached through a binding whose address the placement gives (--external-addr=<service>=<address>); ` +
            `on Cloudflare, through the URL wrangler.toml gives.`
          : `config.capnp does not declare it, and the render writes no URL: the file is not what cluster.toml ` +
            `renders. Run \`cloister cluster generate\`.`),
      );
    }
  }
  return { rows, inputRows };
}

/**
 * The no-network Worker in the config the host runs is the one the emitter
 * writes (Inv 1): a service of its name, as `capnp eval` prints
 * `noNetworkServiceValue()`, and no other of the name but one config.capnp
 * declares, which Inv 16 (a) refuses and the render copies beside it. Every
 * cluster-tier Worker's global outbound is held to that name, so a service of
 * the name that is anything else is where each of their unbound fetch() calls
 * would go.
 *
 * @param {object} config gateway/config.capnp, evaluated
 * @param {object} template config.capnp as written, evaluated
 */
function checkNoNetwork(config, template, noNetwork, violations) {
  const named = (config.services ?? []).filter((s) => s.name === noNetwork.name);
  const byHand = (template.services ?? []).filter((s) => s.name === noNetwork.name).length;
  const emitted = named.some((s) => isDeepStrictEqual(s, noNetwork));
  if (emitted && named.length === byHand + 1) return;
  violations.push(
    `lint-bundle-isolation: ${GATEWAY_CONFIG_FILE} ` +
    (emitted
      ? `declares ${named.length} services named "${noNetwork.name}", the emitter's and ${named.length - 1} more, and config.capnp declares ${byHand}`
      : `declares no service "${noNetwork.name}" that is the no-network Worker the emitter writes (${NO_NETWORK_SOURCE})`) +
    `. Every cluster-tier Worker sends what it requests without a binding to the service of that name (Inv 1, ADR-0013). ` +
    `The file is not what cluster.toml renders: run \`cloister cluster generate\`.`,
  );
}

function checkInvariant16(workerSvc, bundleName, cluster, services, bindings, inputRows, violations) {
  const serviceByName = new Map(services.map((s) => [s.name, s]));
  const bundle = bundleName ? (cluster.bundles ?? []).find((b) => b.name === bundleName) : null;
  const connected = bundleName ? connectionBindingNames(bindings, bundleName) : new Set();
  // The names written onto this Worker for inputs that run in no bundle.
  const forInputs = new Set(inputRows.filter((r) => r.worker === workerSvc.name).map((r) => r.name));
  // An input that runs in a bundle names a connection's env row instead.
  const { hosts } = inputHosts(cluster.inputs ?? [], cluster.bundles ?? []);
  const credentials = new Set(bundle?.holdsCredential ?? []);
  const workerBindings = bindingsOf(workerSvc);
  const where = bundleName
    ? `Worker "${workerSvc.name}" (bundle "${bundleName}")`
    : `Worker "${workerSvc.name}"`;

  // (b) every binding to a service that is not a Worker is named in cluster.toml.
  for (const b of workerBindings) {
    if (!b.service) continue;
    const target = serviceNameOf(b);
    const svc = serviceByName.get(target);
    if (!svc || !(svc.external || svc.network)) continue;
    if (connected.has(b.name) || forInputs.has(b.name) || credentials.has(b.name)) continue;
    const owner = bundleName ? `"${bundleName}"` : "a bundle (this Worker is mapped to none)";
    const inBundle = (cluster.inputs ?? [])
      .filter((i) => i.serviceBinding === b.name && hosts.has(i.name))
      .map((i) => ` Input "${i.name}" declares it as its serviceBinding and runs in bundle "${hosts.get(i.name)}", ` +
        `so it is reached through a connection to "${hosts.get(i.name)}" (ADR-0089 §5).`)
      .join("");
    violations.push(
      `lint-bundle-isolation: ${where} has service binding "${b.name}" (→ ${svc.external ? "external" : "network"} ` +
      `service "${target}"), and cluster.toml names it nowhere: no env row of ${owner} bound to a ` +
      `connection, no serviceBinding of an input that runs in no bundle, no holdsCredential entry ` +
      `(Inv 16, ADR-0075 §13).${inBundle} ` +
      `Declare the peer: if it is a bundle, a connection with an env row named "${b.name}", and ` +
      `remove this binding, since the connection's is generated (ADR-0075 §14); if it is not, an ` +
      `input with serviceBinding = "${b.name}" that runs in no bundle, and remove this binding, since ` +
      `the input's is generated too; or list "${b.name}" in holdsCredential if it reaches credential ` +
      `material. Or remove the binding.`,
    );
  }

  // (c) one name per external service.
  const namesByService = new Map();
  for (const b of workerBindings) {
    if (!b.service) continue;
    const target = serviceNameOf(b);
    if (!serviceByName.get(target)?.external) continue;
    namesByService.set(target, [...(namesByService.get(target) ?? []), b.name]);
  }
  for (const [target, names] of namesByService) {
    if (names.length < 2) continue;
    violations.push(
      `lint-bundle-isolation: ${where} binds external service "${target}" under ${names.length} ` +
      `names (${names.join(", ")}). It is one address, so these are names for one connection ` +
      `(Inv 16, ADR-0075 §13). Keep the name its reader uses and remove the others.`,
    );
  }
}

/**
 * Inv 16 (d): every input's `serviceBinding` is bound, to an external service.
 *
 * @param {string} hostName the bundle whose workerd the config is
 * @param {Set<string>} written the names the render writes onto a Worker
 *   (`configConnections`, `inputBindings`): one of them unbound is a file the
 *   render did not write, which the check of the rows says
 */
function checkInvariant16Inputs(cluster, config, hostName, written, violations) {
  const serviceByName = new Map((config.services ?? []).map((s) => [s.name, s]));
  const { hosts } = inputHosts(cluster.inputs ?? [], cluster.bundles ?? []);
  for (const input of cluster.inputs ?? []) {
    const name = input.serviceBinding;
    if (!name) continue;
    const bound = workersIn(config).flatMap((w) =>
      bindingsOf(w).filter((b) => b.name === name).map((b) => ({ worker: w.name, binding: b })),
    );
    if (bound.length === 0) {
      if (written.has(name)) continue;
      const runsIn = hosts.get(input.name);
      const remedy = runsIn
        ? `It runs in bundle "${runsIn}", so the binding is the env row of a connection to "${runsIn}": give ` +
          `the bundle whose Worker serves its routes a connection to "${runsIn}" with an env row named "${name}", ` +
          `or name that connection's env row as the input's serviceBinding (ADR-0075 §14, ADR-0089 §5).`
        : `It runs in no bundle, so its binding is written onto the Worker of the bundle whose workerd this is, ` +
          `and none was written onto "${hostName}"'s Worker: the refusal above stopped it (ADR-0075 §14).`;
      violations.push(
        `lint-bundle-isolation: input "${input.name}" declares serviceBinding "${name}", and no ` +
        `Worker in ${GATEWAY_CONFIG_FILE} binds that name, so under workerd its backend falls back to its ` +
        `urlBinding through the Worker's own fetch() (Inv 16, ADR-0075 §13). ${remedy}`,
      );
      continue;
    }
    for (const { worker, binding } of bound) {
      const target = binding.service ? serviceNameOf(binding) : null;
      if (target && serviceByName.get(target)?.external) continue;
      violations.push(
        `lint-bundle-isolation: input "${input.name}" declares serviceBinding "${name}", and ` +
        `Worker "${worker}" binds it ${target ? `to service "${target}", which is not an external service` : `as a ${bindingKind(binding) ?? "non-service"} binding`}. ` +
        `cluster.capnp says the field names a binding to an external server entry ` +
        `(Inv 16, ADR-0075 §13).`,
      );
    }
  }
}

// ADR-0038 (Inv 10): load each input's self-declared oci image from the
// cluster directory's lockfile (resolve-inputs records packages[].oci there;
// CLOISTER_LOCKFILE points a test at its own), read as every command reads it
// (`readLock`). Missing lockfile → empty map → Inv 10 treats every
// image-less external bundle as un-derivable. One not read does the same and
// says why, as a warning: the reason is what to fix, and a tracked lock no
// command reads fails the gate in its own test
// (cli/test/cluster/lock-reading.test.mjs).
function loadOci(lockfile, warnings) {
  const byInput = new Map();
  // An input that publishes SEVERAL images names which bundle runs which, in
  // `_meta["art.cloister/v1"].bundles[]`. resolve-inputs records that as
  // `ociBundles`; without it the lockfile's `oci` is merely the FIRST artifact,
  // and a bundle that runs the second one has no derivable image at all.
  const byBundle = new Map();
  try {
    const lock = readLock(lockfile);
    if (lock === null) return { byInput, byBundle };
    // The one reading of the lock's pins, shared with compose and the runtime.
    const { ociByInput, ociByBundle } = ociPins(lock);
    return { byInput: ociByInput, byBundle: ociByBundle };
  } catch (e) {
    // Warn-level invariant: a bad lockfile never fails the substrate lint.
    // The reader's refusal names the file and each row it cannot read.
    warnings.push(`${e.message}\nInv 10 derives no image from it (ADR-0038).`);
  }
  return { byInput, byBundle };
}

/**
 * Inv 10 (ADR-0038, WARN-level) — an external bundle should have a
 * resolvable container image: a non-empty operator `ext.image`, OR the one
 * image the inputs that run in it declare as packages[].oci (recorded in
 * cluster.lock.toml). Neither → warn. Fail-loud, NOT fail-closed: an
 * operator mid-migration who dropped the hand-set image before the producer
 * ships its oci is legitimate, so this must never block.
 */
function checkInvariant10(cluster, ociByInput, warnings, ociByBundle = new Map()) {
  // bundle name → the inputs that run in it, read as the parser reads them
  // (`inputHosts`, ADR-0089 §5). Inv 6 reports what that reading refuses;
  // Inv 10 stays warn-level and uses the hosts it could read.
  const { byHost: inputsByBundle } = inputHosts(cluster.inputs ?? [], cluster.bundles ?? []);
  for (const b of cluster.bundles ?? []) {
    if (!("external" in b.kind)) continue;
    const linked = inputsByBundle.get(b.name) ?? [];

    // The two halves of Inv 10 read different inputs:
    //
    //   DERIVABILITY (no image set) — the inputs that run in the bundle, by
    //     their host. A bundle runs one image, so they derive it only when
    //     their oci packages name one (`linkedImages`): two images derive
    //     neither, and the warning names both, rather than the first declared
    //     winning. An input that names no host and has no bundle of its name
    //     runs outside the cluster, and lends no bundle an image: the gateway
    //     no longer takes one from the inputs it reaches (ADR-0089 §5,
    //     amended 2026-12-08).
    //   AGREEMENT (image set) — ONLY the input of the bundle's own name. An
    //     input another bundle's host names may run inside that bundle's
    //     process (a Worker in its workerd), whose image is the host's own.
    //     The convention mache and rosary follow: a bundle that IS an input's
    //     container carries that input's NAME.
    //
    // A producer's explicit bundle→image declaration outranks BOTH relations
    // below: it is the one statement of the mapping that is not an inference.
    // notme publishes two images and names them per bundle — `notme-identity`
    // shares no name with input `notme`, so the same-name rule below could
    // never have found it (cloister-370eac).
    const declaredForBundle = ociByBundle.get(b.name);
    const images = linkedImages(linked, ociByInput);
    const derivable = Boolean(declaredForBundle?.identifier) || images.size === 1;
    const ownInput = linked.find((n) => n === b.name);
    const ownOci = declaredForBundle?.identifier
      ? declaredForBundle
      : ownInput ? ociByInput.get(ownInput) : undefined;

    if (b.kind.external.image) {
      // The operator hand-set an image. This USED TO `continue` — so setting the
      // field was what turned the invariant OFF, and the one bundle that
      // restated an image by hand was the only one nothing checked.
      //
      // cloister-cb735c measured it: rosary's bundle carried
      // `image = "rosary:0.7.0"` while the lockfile had already resolved
      // ghcr.io/agentic-research/rosary:0.8.1 to a digest, and rosary's real
      // version was 0.10.0 — three disagreeing numbers for one upstream, none
      // reported. mache passes cleanly for the opposite reason: it declares NO
      // image, so ADR-0038 derives it and there is nothing to drift.
      //
      // A hand-set image is still legitimate — a locally-built bundle
      // (`cloister:0.1.0`, `notme:0.1.0`) has no registry to derive from, and no
      // linked input resolves an oci for it. What is NOT legitimate is
      // restating an image the substrate ALREADY resolved, differently.
      if (!ownOci) continue;

      const declared = b.kind.external.image;
      // Compare on identifier+tag, ignoring any digest the operator pinned:
      // `identifier:version` is what emit-compose derives, and a digest the
      // operator added themselves is strictly more pinned, not a disagreement.
      // A per-bundle declaration carries no version of its own (the producer
      // names an identifier, and the digest is the pin) — comparing against
      // `identifier:undefined` would report every hand-set image as drifted
      // for a reason that is an artifact of the message, not of the tree.
      const expected = ownOci.version
        ? `${ownOci.identifier}:${ownOci.version}`
        : ownOci.identifier;
      const declaredNoDigest = ownOci.version
        ? declared.split("@")[0]
        : declared.split("@")[0].replace(/:[^/:]+$/, "");
      if (declaredNoDigest !== expected) {
        warnings.push(
          `bundle "${b.name}" (external) hand-sets image "${declared}" but its linked ` +
          `input (${linked.join(", ")}) already resolved "${expected}"` +
          `${ownOci.digest ? ` @ ${ownOci.digest.slice(0, 19)}…` : ""}. ` +
          `Two statements of one fact, and only the resolved one tracks the ` +
          `upstream. DELETE the image line so ADR-0038 derives it — that is why ` +
          `mache has nothing to drift (Inv 10, ADR-0038, cloister-cb735c).`,
        );
      }
      continue;
    }

    if (!derivable) {
      warnings.push(
        images.size > 1
          ? `bundle "${b.name}" (external) has no image — no operator ext.image, and the inputs ` +
            `that run in it name ${images.size} images (${[...images].map(([ref, names]) => `${names.join(", ")}: ${ref}`).join("; ")}). ` +
            `A bundle runs one image: set image in cluster.toml (Inv 10, ADR-0038, ADR-0089 §5).`
          : `bundle "${b.name}" (external) has no image — no operator ext.image and no ` +
            `packages[].oci from an input that runs in it (${linked.join(", ") || "none"}). Set image in ` +
            `cluster.toml or add an oci package to the input's server.json (Inv 10, ADR-0038).`,
      );
    }
  }
}

/**
 * The confinement/v1 document a bundle's confinement facet means, and the
 * facet's fields it leaves out, which no check of the document covers.
 *
 * The facet mirrors the document field for field (manifest/cluster.capnp) and
 * differs in how it writes absence. capnp has no optional field, so the facet
 * writes "none" as a default: `bind = 0` is no listener, `address = ""` is
 * 127.0.0.1, `mode = ""` is read-only, `credentialSource = ""` is no keystore,
 * and an empty list allows nothing. The document writes each by leaving it
 * out: §2's bare-string entry, §4's omitted `port`, §5's omitted field. So a
 * dimension the facet does not declare (`declaredDimensions`, the reading the
 * round trip omits one by) is left out, and every other value is carried as
 * written, for the schema to judge: a port that names an address and no bind
 * is a grant to bind port 0, which §4 refuses.
 */
function confinementDocument(facet) {
  const unread = [];
  const isTable = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const others = (table, prefix, read) => {
    for (const key of Object.keys(table)) if (!read.includes(key)) unread.push(`${prefix}${key}`);
  };
  const declared = new Set(declaredDimensions(facet));
  const document = { version: CONFINEMENT_VERSION };
  others(facet, "", ["fs", "network", "port", "credentialSource"]);
  // A dimension written as anything but a table is carried as written, for
  // the schema to refuse: `declaredDimensions` cannot read it.
  const table = (name, read) => {
    const value = facet[name];
    if (value === undefined) return null;
    if (!isTable(value)) {
      document[name] = value;
      return null;
    }
    others(value, `${name}.`, read);
    return declared.has(name) ? value : null;
  };

  const fs = table("fs", ["allow"]);
  if (fs) {
    document.fs = {
      allow: !Array.isArray(fs.allow) ? fs.allow : fs.allow.map((entry, i) => {
        if (!isTable(entry)) return entry;
        others(entry, `fs.allow[${i}].`, ["path", "mode"]);
        const { path, mode = "" } = entry;
        return mode === "" ? path : { path, mode };
      }),
    };
  }
  const network = table("network", ["allowHosts"]);
  if (network) document.network = { allowHosts: network.allowHosts };
  const port = table("port", ["bind", "address"]);
  if (port) {
    const { bind = 0, address = "" } = port;
    document.port = address === "" ? { bind } : { bind, address };
  }
  if (declared.has("credentialSource")) document.credentialSource = facet.credentialSource;
  return { document, unread };
}

/**
 * Inv 11 (cloister-a34edc, cloister/confinement/v1) — each bundle's
 * confinement facet means a confinement/v1 document a conforming runner
 * accepts. The rail writes the document the facet means
 * (`confinementDocument`) and validates it with ADR-0067's validator against
 * the schema of the release cloister pins (CONFINEMENT_SCHEMA), so each
 * refusal is the schema's, said as the schema says it, and none is restated
 * here: §2's absolute paths and one mode, §3's host patterns, §4's port range,
 * §5's keystore schemes. The deny-all default means `{version}`, which is
 * valid.
 *
 * The rail held §2-§5 by hand until cloister-ca2582: a copy of §5's six
 * schemes, §3's wildcard rule, §2's modes and §4's range, each free to drift
 * from the schema. Two were looser than it: a credentialSource whose remainder
 * held a newline passed, and so did a host that is no pattern at all
 * ("host:443", "a..b", "*.*.example.com").
 *
 * One rule is the prose's alone. §2 says a runner rejects a prefix that is not
 * canonical, with `.` and `..` collapsed, and the schema's AbsolutePath refuses
 * `..` and a relative path but not a `.` or empty segment. So the rail also
 * holds each path to `isCanonicalPrefix`, cloister's one reading of a
 * canonical prefix (`cli/lib/canonical-path.mjs`), which admits the trailing
 * slash the spec's canonical vector writes a directory with.
 *
 * A field `confinementDocument` does not read would be checked by nothing, so
 * it is refused. §6 unixSocket.allow is not in the facet: its grants are
 * derived from the bundle's ports and connections (ADR-0070 §4), and the
 * parser refuses one written by hand. Which of the spec's fields the facet
 * takes, declared or not, is held by lint/test/confinement-fields.test.mjs.
 */
function checkInvariant11(cluster, violations, schema) {
  let facets = 0;
  let declaring = 0;
  for (const b of cluster.bundles ?? []) {
    const facet = b.confinement;
    if (facet === undefined || facet === null) continue;
    const where = `bundle "${b.name}" confinement`;
    if (typeof facet !== "object" || Array.isArray(facet)) {
      violations.push(`${where} is ${JSON.stringify(facet)}, not a table of the dimensions confinement/v1 names (Inv 11).`);
      continue;
    }
    facets += 1;
    if (declaredDimensions(facet).length > 0) declaring += 1;
    const { document, unread } = confinementDocument(facet);
    for (const field of unread) {
      violations.push(`${where}: confinement.${field} is a field Inv 11 does not read, so no check of the document it means covers it (Inv 11).`);
    }
    let errors;
    try {
      errors = validateJsonSchema(document, schema);
    } catch (e) {
      if (e instanceof UnsupportedSchemaError) throw new ToolchainError(`Inv 11 cannot read the pinned confinement/v1 schema: ${e.message}`);
      throw e;
    }
    for (const error of errors) {
      violations.push(`${where} means a confinement/v1 document the pinned schema refuses: ${error} (Inv 11).`);
    }
    const allow = document.fs?.allow;
    for (const entry of Array.isArray(allow) ? allow : []) {
      const path = entry !== null && typeof entry === "object" ? entry.path : entry;
      if (typeof path === "string" && !isCanonicalPrefix(path)) {
        violations.push(`${where}: fs.allow ${JSON.stringify(path)} is not an absolute canonical prefix (Inv 11, confinement/v1 §2).`);
      }
    }
  }
  return { facets, declaring };
}

/**
 * Invariant 12 (cloister-f9d473) — every Durable Object binding declared
 * on a bundle's Worker MUST resolve to a declared `durableObjectNamespaces`
 * entry. `durableObjectNamespaces` is a hardcoded list the HOST (cloister)
 * maintains in config.capnp on behalf of every bundle that binds a Durable
 * Object — but until this rail, nothing checked that a binding naming a DO
 * class actually had that class declared anywhere. Grep for `durableObject`
 * in this file used to return nothing; the chain `tenantDispatch
 * row.binding → connection → bundle ← input.tenancy.host` (Inv 6-9) was enforced,
 * but the parallel chain `bundle DO binding → durableObjectNamespaces
 * entry` was not. A binding whose class isn't declared resolves at
 * config-eval time (capnp doesn't cross-check this) but fails — or
 * behaves unexpectedly — at request time, long after the manifest was
 * reviewed and merged.
 *
 * The deeper reason this class of bug recurs: a host hardcoding a guest's
 * namespace list is the host GUESSING what the guest is. A guest that
 * declares its own namespaces can be checked at manifest-review time; a
 * host's guess about a guest's shape can only be discovered wrong at
 * runtime — the same shape as ADR-0056's "a value that doesn't declare
 * what it is, and a consumer that proceeds on a silently-substituted
 * default." This rail doesn't change the hardcoded-list architecture
 * (that's a separate, undecided design question — see cloister-f9d473);
 * it only makes the existing chain checkable instead of merely assumed.
 *
 * Resolution: for each `durableObjectNamespace` binding on a Worker, the
 * designator's `className` must appear in that SAME Worker's
 * `durableObjectNamespaces[]` — UNLESS the designator names a cross-
 * worker `serviceName` (workerd's discouraged-but-legal escape hatch),
 * in which case the className must be declared on the NAMED Worker
 * instead. A `serviceName` that doesn't resolve to any Worker in
 * config.capnp is itself a violation — an unresolvable cross-worker
 * reference is exactly the "guess that can only be discovered wrong at
 * runtime" this rail exists to catch.
 */
/**
 * Inv 13 (ADR-0048, cloister-54b834) — every external bundle declares an
 * `executionMode`, and it is one the host runtime implements.
 *
 * The sandbox is one of ADR-0048's four tool facets, and the ADR's whole point
 * is that a facet must be declared INSIDE the boundary rather than left
 * ambient. Four of five bundles left it ambient: only mache said `microvm`.
 *
 * Left ambient it is not merely undocumented — it is a deferred hard failure.
 * `cli/commands/runtime-plan.mjs` REQUIRES "microvm" or "process" and
 * throws otherwise, so `task runtime:plan -- <bundle>` could not emit a plan
 * for any of the four, and nothing said so until someone tried. This is the
 * same shape as Inv 10 before cloister-cb735c: the check existed downstream,
 * and no gate reached it.
 *
 * FAIL-level, not warn. Unlike Inv 10 — where an operator mid-migration who
 * dropped a hand-set image before the producer ships its oci is legitimate —
 * there is no legitimate in-between state here. A bundle either runs in a
 * microVM or as a process; "unstated" is not a third option, it is just the
 * answer being kept out of the manifest.
 */
function checkInvariant13(cluster, violations, warnings) {
  // Kept in step with emit-host-launch-plan.mjs, which is the consumer that
  // actually enforces these two values at launch. A third mode added there
  // must be added here, or this rail starts rejecting a mode the runtime
  // accepts.
  const MODES = ["microvm", "process"];
  const exempt = [];
  for (const b of cluster.bundles ?? []) {
    if (!("external" in b.kind)) continue;
    const mode = b.kind.external.executionMode;
    if (mode === "process") {
      exempt.push(b.name);
      // ADR-0062: "process" is an EXEMPTION from the microvm posture, not a
      // peer of it, so it must carry a reason.
      //
      // Inv 13 already forced every bundle to DECLARE a mode, and that worked
      // — before it, four of five left the facet ambient. What they declared
      // is what this catches: the rail accepted "process" exactly as readily
      // as "microvm", so a rail meant to surface the answer instead ratified
      // the wrong one. Two bundles holding the cluster's highest-value secrets
      // (the Signet master CA; the bridge cert) were unisolated with no reason
      // recorded, and nobody had decided that — writing the field is what
      // revealed it.
      //
      // Presence, not prose: a rail cannot judge whether an argument is good,
      // only that someone was made to write one. That is enough here.
      const rationale = b.kind.external.executionModeRationale?.trim() ?? "";
      if (!rationale) {
        violations.push(
          `bundle "${b.name}" (external) declares executionMode "process" with no ` +
          `executionModeRationale. "process" means NO ISOLATION: per ADR-0080 it is a ` +
          `bundle that is not yet a guest, so it must say what it needs that no guest ` +
          `placement gives it yet, and name the work that ends the exemption. Same shape ` +
          `as hypervisorRationale (ADR-0011).`,
        );
      } else {
        // ADR-0080: an exemption is something to finish, so its rationale names
        // the work that finishes it. "Structural" and "permanent" claimed that
        // no such work existed, and both claims turned out wrong.
        if (namedExits(rationale).length === 0) {
          violations.push(
            `bundle "${b.name}" (external) runs as "process" and its executionModeRationale ` +
            `names no exit. Per ADR-0080 a process bundle is not yet a guest, and its ` +
            `rationale names the work that makes it one: a bead (cloister-xxxxxx), an issue ` +
            `in a named repository (repo#N) or an ADR (ADR-NNNN) (Inv 13).`,
          );
        }
        const label = retiredLabel(rationale);
        if (label) {
          violations.push(
            `bundle "${b.name}" (external) executionModeRationale opens with ${JSON.stringify(label)}, ` +
            `a label ADR-0080 retires with STRUCTURAL, PERMANENT, CONTINGENT and UNDECIDED. ` +
            `Say what the bundle needs that no guest placement gives it yet, and name the ` +
            `exit (Inv 13).`,
          );
        }
      }
    }
    if (!mode) {
      violations.push(
        `bundle "${b.name}" (external) declares no executionMode. ADR-0048 makes the ` +
        `sandbox a facet that must be declared, not inferred — and ` +
        `emit-host-launch-plan refuses to launch without it, so leaving it unset ` +
        `defers the failure to \`task runtime:plan\` instead of reporting it here ` +
        `(Inv 13, cloister-54b834).`,
      );
    } else if (!MODES.includes(mode)) {
      violations.push(
        `bundle "${b.name}" (external) declares executionMode "${mode}", which the host ` +
        `runtime does not implement — it selects exactly and never substitutes a weaker ` +
        `backend. Expected one of: ${MODES.join(", ")} (Inv 13).`,
      );
    }
  }

  // Always report the exemption count, even when every one is justified. A
  // cluster where four of five bundles opt out of isolation should say so out
  // loud rather than pass silently — the rail's job is not only to reject bad
  // declarations but to keep the aggregate visible. Silence here read as
  // health for as long as it took someone to look at the manifest by hand.
  const total = (cluster.bundles ?? []).filter((b) => "external" in b.kind).length;
  if (exempt.length) {
    warnings?.push(
      `isolation exemptions: ${exempt.length}/${total} external bundle(s) run as ` +
      `"process" (no isolation) — ${exempt.join(", ")}. Each carries a rationale ` +
      `(ADR-0062). Withdraw an exemption when its cause is removed rather than ` +
      `re-justifying it.`,
    );
  }
}

function checkInvariant12(workerSvc, bundleName, config, violations) {
  const workersByName = new Map(workersIn(config).map((w) => [w.name, w]));
  const bundleLabel = bundleName ? `"${bundleName}"` : "(unmapped)";
  for (const b of bindingsOf(workerSvc)) {
    if (!b.durableObjectNamespace) continue;
    const desig = b.durableObjectNamespace;
    const className = typeof desig === "string" ? desig : desig.className;
    const serviceName = typeof desig === "string" ? undefined : desig.serviceName;

    let targetWorker = workerSvc;
    let targetLabel = workerSvc.name;
    if (serviceName) {
      const found = workersByName.get(serviceName);
      if (!found) {
        violations.push(
          `lint-bundle-isolation: Worker "${workerSvc.name}" (bundle ${bundleLabel}) has ` +
          `durableObjectNamespace binding "${b.name}" naming cross-worker serviceName ` +
          `"${serviceName}", but no Worker of that name exists in config.capnp — Inv 12, ` +
          `cloister-f9d473. Either fix the serviceName typo or declare a \`( name = ` +
          `"${serviceName}", worker = ... )\` service entry.`,
        );
        continue;
      }
      targetWorker = found;
      targetLabel = serviceName;
    }

    const namespaces = targetWorker.worker?.durableObjectNamespaces ?? [];
    const declared = namespaces.some((ns) => ns.className === className);
    if (!declared) {
      violations.push(
        `lint-bundle-isolation: Worker "${workerSvc.name}" (bundle ${bundleLabel}) has binding ` +
        `"${b.name}" naming durable object class "${className}", but Worker "${targetLabel}" ` +
        `has no matching durableObjectNamespaces entry — Inv 12, cloister-f9d473. The bundle ` +
        `DO binding → durableObjectNamespaces chain is broken. Add \`( className = ` +
        `"${className}", uniqueKey = "...", enableSql = true )\` to "${targetLabel}"'s ` +
        `durableObjectNamespaces in config.capnp, or remove the binding if the class is unused.`,
      );
    }
  }
}

/**
 * Inv 14 (cloister-d8e8fb) — a bundle's tier, kind, httpPort and ipcSocket must
 * AGREE with what the producing input declares about it.
 *
 * cluster.toml restates these by hand for notme's two bundles, and until now
 * nothing checked them. That is the exact shape cloister-cb735c measured for
 * images: two statements of one fact, only one of which tracks the upstream.
 * Inv 10 rails the image half; this rails the rest.
 *
 * WARN, and the OPERATOR stays authoritative — deliberately. `tier` is a trust
 * decision under ADR-0011's three-criterion test, so an operator MUST be able to
 * place a bundle at a tier the producer did not ask for; deriving it would let
 * an upstream promote itself to hypervisor by editing its own server.json. So a
 * disagreement is reported, never silently resolved, and the message names which
 * side is which so the operator can decide rather than guess.
 *
 * `rationale` is deliberately NOT compared. Exact prose equality would flap on
 * any rewording, and a rail that cries wolf on a typo fix gets disabled — which
 * costs more than it catches.
 */
function checkInvariant14(cluster, ociByBundle, warnings) {
  for (const b of cluster.bundles ?? []) {
    const declared = ociByBundle.get(b.name);
    if (!declared) continue;
    const ext = "external" in b.kind ? b.kind.external : null;

    const rows = [
      ["tier", b.tier, declared.declaredTier],
      ["kind", "external" in b.kind ? "external" : Object.keys(b.kind)[0], declared.declaredKind],
      ["httpPort", ext?.httpPort ?? null, declared.declaredHttpPort ?? null],
      ["ipcSocket", ext?.ipcSocket || null, declared.declaredIpcSocket || null],
    ];
    for (const [field, ours, theirs] of rows) {
      // Absent on either side is "not stated", not "disagrees" — a producer may
      // legitimately declare fewer facts than the operator configures.
      if (theirs === null || theirs === undefined || theirs === "") continue;
      if (ours === null || ours === undefined || ours === "") continue;
      if (String(ours) === String(theirs)) continue;
      warnings.push(
        `bundle "${b.name}" declares ${field}=${JSON.stringify(ours)} but its producing ` +
        `input declares ${JSON.stringify(theirs)}. Two statements of one fact, and only ` +
        `the producer's tracks the upstream. If the operator's value is deliberate, it ` +
        `stays — this is a warning, not a refusal — but it should be deliberate ` +
        `(Inv 14, cloister-d8e8fb).`,
      );
    }
  }
}

/**
 * Inv 15 (cloister-ca2582) — a bundle's description or rationale that cites a
 * file in this repository names one that exists, at a line it has.
 *
 * An exemption is a work item (ADR-0078), and its rationale is the record of
 * what blocks it. Two of them cited `krunvm.rs:769` as a structural blocker
 * long after #262 deleted krunvm.rs and replaced what it could not do, so
 * both read as justified while justifying nothing. FAIL-level: a rationale
 * whose evidence is gone is a claim nobody can check. Another repository's
 * file is cited `<repo>:<path>` and is not checked here.
 */
function checkInvariant15(cluster, violations) {
  const tracked = trackedFiles(SOURCE_REPO);
  const lines = new Map();
  const lineCount = (file) => {
    if (!lines.has(file)) {
      // lint-allow-rawparse: a citation names a line, which a file of any format has; this counts them.
      const text = readFileSync(resolve(SOURCE_REPO, file), "utf8");
      lines.set(file, text.split("\n").length - (text.endsWith("\n") ? 1 : 0));
    }
    return lines.get(file);
  };
  for (const b of cluster.bundles ?? []) {
    const fields = [
      ["description", b.description],
      ["hypervisorRationale", b.hypervisorRationale],
      ["executionModeRationale", b.kind?.external?.executionModeRationale],
    ];
    for (const [field, text] of fields) {
      if (typeof text !== "string" || text === "") continue;
      for (const problem of staleCitations(text, tracked, lineCount)) {
        violations.push(
          `bundle "${b.name}" ${field} cites ${problem}. A rationale's evidence must ` +
            `exist, or the rationale is a claim nobody can check: say what blocks it now, ` +
            `and cite another repository's file as <repo>:<path> (Inv 15).`,
        );
      }
    }
  }
}

// ── Run ──────────────────────────────────────────────────────────────────

/**
 * The cluster directories this checkout ships, each checked on its own, as
 * each runs on its own (ADR-0090 §8): this checkout's, whose cluster the rail
 * reads from src/generated/cluster.ts (CLUSTER_TS points a test at its own),
 * and each recipe's (`recipeNames`), which `cloister init` copies into a
 * scaffold. Each brings its cluster, the lock beside it (a recipe ships none,
 * so it pins nothing), and the workerd config its cluster.toml renders,
 * gateway/config.capnp.
 */
function clusterDirectories() {
  const own = {
    label: "",
    root: REPO,
    source: "src/generated/cluster.ts",
    load: loadCluster,
    lockfile: process.env.CLOISTER_LOCKFILE ?? resolve(REPO, "cluster.lock.toml"),
  };
  const recipes = resolve(REPO, "recipes");
  if (!existsSync(recipes)) return [own];
  return [
    own,
    ...recipeNames(recipes).map((name) => {
      const root = resolve(recipes, name);
      return {
        label: `recipes/${name}`,
        root,
        source: "cluster.toml",
        load: () => parseTomlToCluster(readFileSync(resolve(root, "cluster.toml"), "utf8")),
        lockfile: resolve(root, "cluster.lock.toml"),
      };
    }),
  ];
}

/**
 * Every invariant, over one cluster directory: its cluster, and the config
 * its cluster.toml renders for the bundle that runs the gateway, which the
 * per-Worker checks read as that host serves it. Returns what it found, and
 * the lines that say what it held.
 *
 * @param {{label: string, root: string, source: string, load: () => Promise<object>, lockfile: string}} directory
 * @param {{template: () => object, noNetwork: object, defaultOutbound: string, internet: object, internetOutbound: object, unset: object, flagsAt: (date: string) => Promise<object>}} shared
 */
async function checkDirectory(directory, shared) {
  const violations = [];
  const warnings = [];
  const held = [];
  const result = () => ({ violations, warnings, held });

  let cluster;
  try {
    cluster = await directory.load();
  } catch (e) {
    // This checkout's cluster.ts is generated, and its loader names the task
    // that writes it. A recipe's cluster.toml is what the recipe ships.
    if (directory.label === "") throw new ToolchainError(e.message);
    violations.push(`lint-bundle-isolation: cluster.toml does not parse: ${e.message}`);
    return result();
  }

  // The host link, by the parser's own rule, before anything reads it
  // (ADR-0089 §3), and the bundle that runs the gateway (ADR-0090 §2).
  let gateway;
  try {
    assertHosts(cluster.bundles ?? []);
    gateway = gatewayHost(cluster);
  } catch (e) {
    violations.push(`lint-bundle-isolation: ${e.message}`);
    return result();
  }

  checkInvariant3(cluster, violations);
  checkInvariant6(cluster, violations);
  const bindings = connectionBindings(cluster, violations);
  checkInvariant7(cluster, bindings, violations);
  checkInvariant8(cluster, violations);
  checkInvariant9(cluster, bindings, violations);
  const oci = loadOci(directory.lockfile, warnings);
  checkInvariant10(cluster, oci.byInput, warnings, oci.byBundle);
  const confinement = checkInvariant11(cluster, violations, shared.confinementSchema);
  checkInvariant14(cluster, oci.byBundle, warnings);
  checkInvariant13(cluster, violations, warnings);
  checkInvariant15(cluster, violations);

  const bundles = cluster.bundles ?? [];
  held.push(`${bundles.length} bundle(s) in ${directory.source}`);
  held.push(`${(cluster.inputs ?? []).length} input(s) whose host was read (inputHosts), for Inv 6, 7 and 10`);
  held.push(`${(cluster.routes ?? []).filter((r) => r.kind?.tenantDispatch).length} tenantDispatch route(s) walked for Inv 7`);
  held.push(`${bundles.filter((b) => b.perTenant === true).length} perTenant bundle(s) walked for Inv 8 + Inv 9`);
  const imageless = bundles.filter((b) => "external" in b.kind && !b.kind.external.image).length;
  held.push(`${imageless} image-less external bundle(s) checked for Inv 10 (ADR-0038 oci derivation)`);
  held.push(`${confinement.facets} confinement facet(s), each the confinement/v1 document it means accepted by the pinned schema, ${confinement.declaring} of them declaring a grant, for Inv 11`);

  // No bundle runs the gateway: cluster.toml renders no workerd config, and
  // no Worker runs to be read. An edge inside a host is then inside one whose
  // config nothing reads, and Inv 19 (c) refuses it.
  if (gateway === null) {
    checkInvariant19(cluster, null, null, null, violations);
    held.push(
      `no bundle names its own Worker "${GATEWAY_WORKER}", so none runs the gateway, cluster.toml renders no ` +
        `${GATEWAY_CONFIG_FILE}, and no Worker is read for Inv 1, 2, 4, 5, 12, 16-18, 20 and 22. No edge stays inside a ` +
        `host, which Inv 19 would refuse here (ADR-0090 §2)`,
    );
    return result();
  }

  // The config the gateway's host runs: what `cloister cluster generate`
  // rendered for this directory, which `cluster:emit:check-drift` and
  // `recipes:check` hold to cluster.toml. When it is not there, the render
  // `cloister cluster generate` runs says why, or that it was never run.
  const file = resolve(directory.root, GATEWAY_CONFIG_FILE);
  if (!existsSync(file)) {
    let refusal = null;
    try {
      const lockfile = resolve(directory.root, "cluster.lock.toml");
      const generatedBackends = await lockedGeneratedBackends(clusterLock(cluster, lockfile) ?? {}, lockfile);
      await renderGateway(cluster, generatedBackends, { template: resolve(REPO, "config.capnp"), warn: () => {} });
    } catch (e) {
      refusal = e.message;
    }
    violations.push(
      `lint-bundle-isolation: bundle "${gateway.name}" runs the gateway, and there is no ${GATEWAY_CONFIG_FILE}, the config it ` +
        `serves (ADR-0090 §2). ` +
        (refusal === null
          ? `Run \`cloister cluster generate\`, which writes it from cluster.toml.`
          : `cluster.toml renders none: ${refusal}`),
    );
    return result();
  }
  const config = evalRendered(file);
  const template = shared.template();
  const names = workersIn(config).map((s) => s.name);
  let host;
  let serviceToBundle;
  try {
    ({ host, idx: serviceToBundle } = buildServiceToBundleIndex(cluster, names));
  } catch (e) {
    violations.push(`lint-bundle-isolation: ${e.message}`);
    return result();
  }
  if (host !== gateway.name) {
    violations.push(
      `lint-bundle-isolation: ${GATEWAY_CONFIG_FILE} is the workerd config of "${gateway.name}", the bundle that runs the ` +
        `gateway (ADR-0090 §2), and ${host === null ? "no bundle names a Worker it declares" : `the Workers it declares are "${host}"'s`}. ` +
        `The file is not what cluster.toml renders: run \`cloister cluster generate\`.`,
    );
    return result();
  }

  checkNoNetwork(config, template, shared.noNetwork, violations);
  checkInvariant21(config, shared.unsetConfig, violations);
  const { rows, inputRows } = checkInvariant16Declared(cluster, template, config, names, shared.noNetwork, violations);
  const services = config.services ?? [];
  const credentialAllowList = buildCredentialAllowList(cluster);
  const keyVariable = checkInvariant2Key(gateway, violations);
  const tokenDeclared = checkInvariant2Token(gateway, violations);
  // The no-network Worker is no bundle's: it is the service the rail holds
  // every other cluster-tier Worker's global outbound to. Any other service
  // of its name is walked as the Worker it is.
  const bundleWorkers = workersIn(config).filter((s) => !isDeepStrictEqual(s, shared.noNetwork));
  // Each Worker with its tier, read once: reading it is what warns of a
  // Worker no bundle names.
  const walked = bundleWorkers.map((wsvc) => ({ wsvc, ...tierForWorker(wsvc.name, cluster, serviceToBundle, warnings) }));
  // What the pinned workerd turns on at each date a cluster-tier Worker is
  // written on (Inv 1).
  const flagsByDate = new Map();
  for (const { wsvc, tier } of walked) {
    const date = wsvc.worker?.compatibilityDate;
    if (tier === "hypervisor" || typeof date !== "string" || flagsByDate.has(date)) continue;
    flagsByDate.set(date, await shared.flagsAt(date));
  }
  let heldToNoNetwork = 0;
  let clusterBindingsRead = 0;
  for (const { wsvc, tier, bundleName } of walked) {
    if (tier !== "hypervisor") heldToNoNetwork += 1;
    checkInvariant1(wsvc, tier, services, shared.noNetwork, shared.defaultOutbound, shared.unset, shared.unsetModule, flagsByDate, violations);
    checkInvariant2(wsvc, bundleName, credentialAllowList, violations);
    checkInvariant4(wsvc, tier, bundleName, cluster, services, bindings, violations);
    checkInvariant5(wsvc, tier, bundleName, cluster, services, serviceToBundle, bindings, violations);
    checkInvariant12(wsvc, bundleName, config, violations);
    checkInvariant16(wsvc, bundleName, cluster, services, bindings, inputRows, violations);
    clusterBindingsRead += checkInvariant17(wsvc, tier, violations);
  }
  checkInvariant16Inputs(cluster, config, host, new Set([...rows, ...inputRows].map((r) => r.name)), violations);
  const claimedWorkers = checkInvariant18(cluster, host, template, config, violations);
  const insideHeld = checkInvariant19(cluster, host, template, config, violations);
  const disksHeld = checkInvariant20(cluster, host, template, config, violations);
  const outboundsHeld = checkInvariant22(config, walked, template, shared.internet, shared.internetOutbound, shared.noNetwork, violations);

  const workerCount = bundleWorkers.length;
  held.unshift(`${workerCount} workerd Worker(s) in ${GATEWAY_CONFIG_FILE}, the config "${host}" serves`);
  held.push(
    `${heldToNoNetwork} cluster-tier Worker(s) held to the no-network Worker as their global outbound and to the fields Inv 1 reads, and ${workerCount - heldToNoNetwork} hypervisor-tier Worker(s) exempt`,
    `${CONFIG_FIELDS.join(" and ")}, the fields of workerd's Config the rails read, and no other set in ${GATEWAY_CONFIG_FILE}, whose ` +
      `${workersIn(config).length} Worker(s) its process runs, for Inv 21`,
    `${flagsByDate.size} compatibility date(s) of cluster-tier Worker(s), each turning on only flags that have been read, by what workerd ${WORKERD_VERSION} said when asked, for Inv 1`,
    `${clusterBindingsRead} binding(s) of cluster-tier Worker(s), each of a kind an invariant reads, for Inv 17`,
    keyVariable === null
      ? `no variable named by "${host}"'s ${KEY_SOURCE_BINDING}, so no key binding to hold for Inv 2`
      : `"${keyVariable}", the variable "${host}"'s ${KEY_SOURCE_BINDING} names, a credential binding "${host}" lists, for Inv 2 (ADR-0014)`,
    tokenDeclared
      ? `${HELPER_TOKEN_BINDING}, the caller token the vault sends the key helper, a credential binding "${host}" lists, for Inv 2 (ADR-0019)`
      : `no ${HELPER_TOKEN_BINDING} row declared by "${host}", so no caller token to hold for Inv 2`,
    `${workersIn(config).reduce((n, w) => n + bindingsOf(w).filter((b) => b.durableObjectNamespace).length, 0)} durableObjectNamespace binding(s) checked for Inv 12 (cloister-f9d473)`,
    `${rows.length} connection binding(s) generated onto a Worker, none declared by hand, ${inputRows.length} binding(s) of inputs that run in no bundle generated the same way, and ` +
      `${(cluster.inputs ?? []).filter((i) => i.serviceBinding).length} input serviceBinding(s) bound, once, for Inv 16 (ADR-0075 §13, §14, §17)`,
    `${services.filter((s) => s.external).length} external service(s) in the config, each unwired until its placement gives the address, and ` +
      `${workersIn(config).reduce((n, w) => n + bindingsOf(w).filter((b) => typeof b.text === "string").length, 0)} text binding(s), none a URL, for Inv 16 (e)`,
    `${claimedWorkers} bundle(s) name a Worker in "${host}"'s workerd, each one ${GATEWAY_CONFIG_FILE} declares, for Inv 18 (ADR-0089)`,
    `${insideHeld.edges} edge(s) inside "${host}"'s workerd, ${insideHeld.hosted} Worker(s) it runs for other bundles, each named in config.capnp only as its service, ` +
      `${insideHeld.sockets} socket(s), each serving its own Worker at a port it declares, and ${insideHeld.listeners} listener(s) it declares, ` +
      `each a socket ${GATEWAY_CONFIG_FILE} serves, for Inv 19 (ADR-0089 §4)`,
    `${disksHeld} writable disk(s) in "${host}"'s workerd, each at or beneath ${STATE_PATH}, ` +
      (disksHeld === 0
        ? `for Inv 20 (ADR-0078 §4)`
        : `where "${host}" is given the state it declares, ${JSON.stringify(stateName(bundles.find((b) => b.name === host)))}, for Inv 20 (ADR-0078 §4)`),
    `${outboundsHeld} hypervisor-tier Worker(s), each sending what it requests without a binding to "${IMPLICIT_SERVICE}" or to the no-network Worker, and ` +
      `"${IMPLICIT_SERVICE}" declared once, as workerd's schema writes the service it defines itself: public addresses, over TLS that trusts the ` +
      `authorities of the place it runs in, for Inv 22 (ADR-0013, amended 2026-12-20)`,
  );
  // Workers this rail does not see: each is in the config of another bundle's
  // workerd, which nothing renders (ADR-0089, "Not decided here").
  const elsewhere = bundles.filter((b) => (b.workerdServiceName ?? "") !== "" && serviceToBundle[b.workerdServiceName] !== b.name);
  if (elsewhere.length > 0) {
    held.push(`${elsewhere.length} bundle(s) name a Worker in another bundle's workerd, whose config this rail does not read: ${elsewhere.map((b) => b.name).join(", ")}`);
  }
  return result();
}

async function main() {
  // What every directory's checks read alike, each read once: workerd's
  // schema says what a Worker that sets nothing is, and where one's global
  // fetch() goes; the emitter's no-network Worker and the service workerd
  // defines itself, as capnp prints them; the template every directory's
  // config is rendered from; the pinned confinement/v1 schema; and what the
  // pinned workerd turns on at each date it is asked about.
  let shared;
  try {
    let template;
    const dates = new Map();
    shared = {
      defaultOutbound: defaultGlobalOutbound(REPO).name,
      noNetwork: evalWorkerdValue(REPO, "Service", noNetworkServiceValue()),
      // The service workerd defines itself, as its schema writes it, and the
      // designator that names it and nothing more (Inv 22).
      internet: evalWorkerdValue(REPO, "Service", IMPLICIT_SERVICE_TEXT),
      internetOutbound: evalWorkerdValue(REPO, "ServiceDesignator", JSON.stringify(IMPLICIT_SERVICE)),
      unset: unsetValue(REPO, "Worker"),
      unsetModule: unsetValue(REPO, "Worker.Module"),
      unsetConfig: unsetValue(REPO, "Config"),
      confinementSchema: JSON.parse(readFileSync(CONFINEMENT_SCHEMA, "utf8")),
      template: () => (template ??= evalConfig()),
      async flagsAt(date) {
        if (!dates.has(date)) {
          try {
            dates.set(date, await flagsAt(date));
          } catch (e) {
            throw new ToolchainError(`workerd ${WORKERD_VERSION} could not be asked what a compatibility date turns on: ${e.message}`);
          }
        }
        return dates.get(date);
      },
    };
  } catch (e) {
    console.error(`lint-bundle-isolation: ${e.message}`);
    process.exit(2);
  }

  const results = [];
  try {
    for (const directory of clusterDirectories()) results.push({ directory, ...(await checkDirectory(directory, shared)) });
  } catch (e) {
    if (!(e instanceof ToolchainError)) throw e;
    console.error(`lint-bundle-isolation: ${e.message}`);
    process.exit(2);
  }

  // What another cluster directory finds is said with its directory.
  const labelled = (label, lines) => lines.map((line) => (label === "" ? line : `[${label}] ${line}`));
  const violations = results.flatMap((r) => labelled(r.directory.label, r.violations));
  const warnings = results.flatMap((r) => labelled(r.directory.label, r.warnings));

  if (warnings.length) {
    for (const w of warnings) console.error(`  ⚠ ${w}`);
    console.error("");
  }

  if (violations.length) {
    console.error(`\n✗ lint-bundle-isolation: ${violations.length} violation(s)\n`);
    for (const v of violations) console.error(`  ${v}`);
    console.error("");
    console.error("These are substrate-level invariants (ADR-0013).");
    console.error("Do NOT relax them without an ADR amendment.");
    console.error("");
    console.error("See docs/adr/0013-slice-grant-enforcement.md and");
    console.error("docs/adr/0011-hypervisor-bundle-boundary.md.");
    process.exit(1);
  }

  console.log(`lint-bundle-isolation: clean ✓`);
  for (const { directory, held } of results) {
    if (directory.label !== "") console.log(`  ${directory.label}:`);
    const indent = directory.label === "" ? "  " : "    ";
    for (const line of held) console.log(`${indent}${line}`);
  }
  console.log(`  violation-level invariants 1–9, 11–13 and 15–22 hold in each of ${results.length} cluster director${results.length === 1 ? "y" : "ies"} (ADR-0013 sandbox + ADR-0030 §A5 tenancy + ADR-0034 dispatch alignment + perTenant routing/wiring + each confinement facet a document the pinned confinement/v1 schema accepts + DO-namespace resolution + ADR-0048 executionMode declared + citations resolve + one name per connection, generated and bound + no address in the config + a cluster-tier Worker's bindings of a kind that is read + each claimed Worker declared + a hosted Worker named only as its service, every socket its host's own, and every listener it declares served + what the workerd writes kept in its host's declared state + no field of its Config beside services and sockets + a hypervisor-tier Worker's way out the service workerd defines itself, declared as its schema writes it)`);
}

await main();
