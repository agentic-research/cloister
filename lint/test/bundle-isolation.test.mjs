// lint/test/bundle-isolation.test.mjs
//
// Run with:  node --test lint/test/bundle-isolation.test.mjs
//
// Synthesizes a bad/good cluster+config pair in a tmpdir, points the
// lint script at it, asserts exit code + violation messages. The real
// project manifests are checked by a separate regression test that
// runs the lint script against the live cwd.
//
// Lives in a node:test directory (not test/) because vitest pool-workers
// runs the workerd vitest pool, which has no `node:child_process` and
// can't spawn the lint script. The plugin-hooks tests do the same.
//
// Post-ADR-0025 / cloister-cf519b: the lint reads cluster shape from
// `src/generated/cluster.ts` (the canonical derived artifact), not
// from `cluster.capnp`. Tests synthesize a TypeScript module exporting
// the `cluster` const, which Node loads as the lint imports it.
//
// ADR-0090 §8: the lint reads the config the gateway's host serves, the
// gateway/config.capnp `cloister cluster generate` renders from config.capnp
// for the cluster. A fixture's config.capnp is that template, and the harness
// renders it with the function generate runs (renderGatewayConfig).

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, dirname, join as tmpResolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stringify as stringifyToml } from "smol-toml";

import { BUILT_MODULES_MARKER, GATEWAY_CONFIG_FILE, renderGatewayConfig } from "../../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_DIRECTORY, GATEWAY_FILES, GATEWAY_WORKER, gatewayHost } from "../../cli/lib/cluster/gateway-host.mjs";
import { readLock } from "../../cli/lib/cluster/lockfile.mjs";
import { BINDINGS_MARKER, SERVICES_MARKER } from "../../cli/lib/cluster/workerd-bindings.mjs";
import { NO_NETWORK_SERVICE, noNetworkServiceLines, noNetworkServiceValue } from "../../cli/lib/cluster/workerd-no-network.mjs";
import { IMPLICIT_SERVICE, IMPLICIT_SERVICE_TEXT, IMPLICIT_TLS } from "../lib/workerd-config.mjs";
import { dateProblems, flagsAt } from "../lib/workerd-flags.mjs";
import { EARLY_DATE, WORKERD_VERSION, compatibilityDate } from "../lib/workerd-run.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const LINT_SCRIPT = resolve(REPO_ROOT, "lint/bundle-isolation.mjs");

// ── Test harness ──────────────────────────────────────────────────────────

/**
 * Build a tmpdir containing:
 *
 *   <tmp>/work/src/generated/cluster.ts  ← test's cluster shape (TS const)
 *   <tmp>/work/config.capnp              ← test's template of the gateway's
 *                                          workerd config
 *   <tmp>/work/gateway/config.capnp      ← what cluster.toml renders from it
 *                                          (renderGatewayConfig, the function
 *                                          `cloister cluster generate` runs),
 *                                          which the lint reads as the
 *                                          gateway's host serves it
 *   <tmp>/work/gateway/gateway.json      ← the declaration that config embeds
 *   <tmp>/work/node_modules              ← symlink to real node_modules
 *                                          (so the lint script's
 *                                          workerd schema lookup works)
 *
 * A cluster no bundle of which runs the gateway renders nothing, and the lint
 * reads no Worker of it: a test of such a cluster says `noGateway`, so a test
 * of a Worker cannot pass because nothing read it. A render that refuses
 * writes nothing either: a test of the refusal names it as `renderRefused`, a
 * pattern of what the render says, and any other refusal fails the test.
 * `renderedEdit` changes the rendered text before it is written, for a file
 * the render did not write, and `renderedFromTs` renders it from another
 * cluster.ts than the one the lint reads, for a file cluster.toml no longer
 * renders.
 *
 * Returns { dir, workDir, clusterTsPath }. Caller invokes the lint
 * with cwd=workDir and env.CLUSTER_TS=clusterTsPath.
 */
function makeScenario({ clusterTs, configCapnp, omitClusterTs = false, noGateway = false, renderedEdit, renderRefused, renderedFromTs }) {
  const dir = mkdtempSync(resolve(tmpdir(), "lint-bundle-isolation-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const workDir = resolve(dir, "work");
  const generatedDir = resolve(workDir, "src/generated");
  const clusterTsPath = resolve(generatedDir, "cluster.ts");
  try {
    mkdirSync(generatedDir, { recursive: true });

    // Symlink node_modules so workerd.capnp is reachable.
    symlinkSync(
      resolve(REPO_ROOT, "node_modules"),
      resolve(workDir, "node_modules"),
    );

    writeFileSync(resolve(workDir, "config.capnp"), configCapnp);
    if (!omitClusterTs) {
      writeFileSync(clusterTsPath, clusterTs);
      renderFixture(workDir, configCapnp, clusterOf(renderedFromTs ?? clusterTs), { noGateway, renderedEdit, renderRefused });
    }
  } catch (e) {
    // The test that asked for the scenario fails, and never holds its
    // cleanup: the directory is removed here.
    cleanup();
    throw e;
  }

  return { dir, workDir, clusterTsPath, cleanup };
}

/** The cluster a fixture's cluster.ts exports, as clusterTs() wrote it. */
function clusterOf(text) {
  const prefix = "export const cluster = ";
  assert.ok(text.startsWith(prefix) && text.endsWith(";\n"), "a fixture's cluster.ts is written by clusterTs()");
  return JSON.parse(text.slice(prefix.length, -2));
}

/**
 * gateway/config.capnp and gateway.json, as `cloister cluster generate` writes
 * them for a cluster that runs the gateway (ADR-0090 §2). The lint reads the
 * config; the declaration is embedded in it, and the lint does not read it.
 * It is the empty one, which names no binding the render writes.
 */
function renderFixture(workDir, template, cluster, { noGateway, renderedEdit, renderRefused }) {
  const declaration = {};
  // The render finds the gateway's host first, and refuses two.
  let host;
  let rendered;
  try {
    host = gatewayHost(cluster);
    if (host !== null) rendered = renderGatewayConfig(template, cluster, declaration);
  } catch (e) {
    if (renderRefused === undefined) throw new Error(`the render refused this fixture: ${e.message}`);
    assert.match(e.message, renderRefused);
    return;
  }
  assert.equal(renderRefused, undefined, `the render did not refuse this fixture, which says it does (${renderRefused})`);
  assert.equal(host === null, noGateway, host === null
    ? "no bundle of this cluster runs the gateway, so the lint reads no Worker of it: say noGateway if that is what the test holds"
    : `bundle "${host?.name}" runs the gateway, and the test says noGateway`);
  if (host === null) return;
  const directory = resolve(workDir, GATEWAY_DIRECTORY);
  mkdirSync(directory, { recursive: true });
  writeFileSync(resolve(directory, GATEWAY_FILES.declaration), `${JSON.stringify(declaration)}\n`);
  writeFileSync(resolve(workDir, GATEWAY_CONFIG_FILE), renderedEdit ? renderedEdit(rendered) : rendered);
}

/**
 * A renderedEdit: the rendered config with `sockets` in place of the list the
 * render wrote. A socket is { name, address, service }: `address: null`
 * writes none, and `service` is a service's name.
 */
function renderedSockets(sockets) {
  return (text) => {
    const open = "\n  sockets = [\n";
    const at = text.indexOf(open);
    assert.ok(at !== -1 && text.indexOf(open, at + 1) === -1, "the rendered config writes one sockets list");
    const close = text.indexOf("\n  ],", at + open.length - 1);
    const lines = sockets.map((s) => `    ( name = "${s.name}",${s.address === null ? "" : ` address = "${s.address}",`} http = (), service = "${s.service}" ),`);
    return `${text.slice(0, at + open.length)}${lines.join("\n")}${text.slice(close)}`;
  };
}

/** A renderedEdit: the rendered config with `from`, which it holds once, replaced by `to`. */
function renderedReplace(from, to) {
  return (text) => {
    assert.equal(text.split(from).length, 2, `the rendered config holds ${JSON.stringify(from)} once`);
    return text.replace(from, () => to);
  };
}

function runLint(workDir, clusterTsPath, lockfilePath) {
  // CLUSTER_TS env-var pins the synthesized fixture; without it the
  // script would default-resolve to <cwd>/src/generated/cluster.ts
  // which is also fine here, but the explicit env-var keeps the
  // contract visible.
  const env = { ...process.env, CLUSTER_TS: clusterTsPath ?? "" };
  // ADR-0038 Inv 10: point at a fixture lockfile so the test controls which
  // inputs carry oci — never the repo's real cluster.lock.toml. Unset →
  // Inv 10 reads the repo lockfile (fine: existing fixtures set bundle
  // images, so Inv 10 stays silent on them regardless).
  if (lockfilePath !== undefined) env.CLOISTER_LOCKFILE = lockfilePath;
  const r = spawnSync(process.execPath, [LINT_SCRIPT], {
    cwd: workDir,
    env,
    encoding: "utf8",
  });
  return r;
}

// ── Fixture builders ──────────────────────────────────────────────────────

// Test fixture builder. Each bundle takes:
//   name                — required
//   tier                — required ("hypervisor" | "cluster")
//   workerdServiceName  — optional, defaults to "" (most bundles don't have one)
//   holdsCredential     — optional, defaults to [] (cluster bundles must leave empty)
//   hypervisorRationale — optional, but REQUIRED-non-empty for tier=hypervisor
//                         (lint Inv 3 enforces). Defaults to "test hypervisor
//                         rationale" for hypervisor tier, "" for cluster tier
//                         — tests can override either.
//   host                — optional. Set, the bundle is a Worker inside that
//                         bundle's workerd (kind `workerd`, ADR-0089 §3):
//                         it has no image, mode or socket, and a port it is
//                         reached on takes no number. Unset, the bundle is
//                         `external`, a process of its own.
//   ports               — optional. Port rows of the bundle's own, beside
//                         the "rpc" one a connection to it adds (Inv 19 reads
//                         a host's sockets against them). The bundle that runs
//                         the gateway serves at least one, so its default is
//                         "http", at 8787; any other bundle's is none.
//   ipcSocket, httpPort — optional, "" and 0 by default. An external bundle's
//                         listeners beside its port rows: Inv 19 (d) holds a
//                         host's to the sockets its config serves, so a
//                         fixture declares one only when its config serves it.
//   env                 — optional. Env rows of the bundle's own, after the
//                         one each connection from it adds. On the bundle
//                         that runs the gateway, a row bound to no connection
//                         is a configuration value, which the render keeps
//                         as a binding from the environment (ADR-0090 §5).
//
// Returns a TS module string exporting `cluster`. Same shape as the
// real src/generated/cluster.ts that toml-to-cluster.mjs emits.
//
// ADR-0075 §9: an edge is a [[connections]] row, and the name its source
// reads the address under is an env row bound to it — what a [[wires]] row's
// `binding` was. Each `connections` entry { from, to, binding } declares all
// three, the way this repository's own wires were rewritten:
//   - on `to`, a port "rpc" served on a unix socket of its own (ADR-0075 §9, §11);
//   - a connection from `from`, named for the binding (lowercased, "_" → "-"),
//     to that port for env "compose";
//   - on `from`, an env row named `binding` bound to that connection.
const connectionName = (binding) => binding.toLowerCase().replaceAll("_", "-");
// The env rows of bundle `name`: one per connection it dials, named for the binding.
const envRows = (connections, name) => connections
  .filter((c) => c.from === name)
  .map((c) => ({ name: c.binding, connection: connectionName(c.binding) }));
function clusterTs({ bundles, connections = [], inputs = [], routes = [] }) {
  const cluster = {
    metadata: { name: "test", version: "0.0.1" },
    // ADR-0034 / Inv 7: routes optionally include tenantDispatch. Each
    // entry takes { kind: { tenantDispatch: { tenants: [...] } } }; the
    // tenants list is operator-declared rows pairing tenant names with
    // routing predicates + service-binding targets.
    routes: routes.map((r) => ({
      path: r.path ?? "/",
      kind: r.kind ?? { health: null },
    })),
    bundles: bundles.map(({
      name,
      tier,
      workerdServiceName = "",
      holdsCredential = [],
      hypervisorRationale,
      perTenant = false,
      confinement,
      image = `${name}:test`,
      // Inv 13 (cloister-54b834) requires every external bundle to declare a
      // mode. Defaulted here so the ~30 fixtures that predate the invariant
      // stay valid manifests without each restating an unrelated field — the
      // helper's job is to produce a well-formed cluster unless a test is
      // deliberately malforming one. Tests exercising Inv 13 pass "" or a bogus
      // value explicitly.
      executionMode = "process",
      // ADR-0062: "process" now requires a rationale, and the helper's default
      // mode IS "process" — so ~30 fixtures that predate the rule would all
      // start failing on a field none of them is about. Defaulted for the same
      // reason executionMode is. Tests exercising the rule pass "" explicitly.
      executionModeRationale = "test exemption rationale (cloister-000000)",
      host,
      ports,
      ipcSocket = "",
      httpPort = 0,
      // ADR-0078 §4: the state the bundle keeps across runs, or "" for none.
      state = "",
      env = [],
    }) => ({
      name,
      description: `${name} test bundle`,
      tier,
      workerdServiceName,
      holdsCredential,
      hypervisorRationale: hypervisorRationale ?? (tier === "hypervisor"
        ? "test hypervisor rationale"
        : ""),
      // cloister-cedcf3 Phase 1: perTenant defaults false; tests override
      // by passing perTenant: true on a bundle in the fixture.
      perTenant,
      // cloister-a34edc: the confinement facet, which Inv 11 holds, as the
      // confinement/v1 document it means, to the pinned schema.
      ...(confinement ? { confinement } : {}),
      // A hosted Worker has no listener: its port is its default entrypoint.
      ports: [
        ...(connections.some((c) => c.to === name)
          ? [{ name: "rpc", port: 0, socket: host === undefined ? `/run/cloister-uds/${name}.sock` : "", appProtocol: "art.http", expose: "cluster" }]
          : []),
        ...(ports ?? (host === undefined && workerdServiceName === GATEWAY_WORKER ? [{ name: "http", port: 8787 }] : []))
          .map((p) => ({ port: 0, socket: "", appProtocol: "art.http", expose: "cluster", ...p })),
      ],
      kind: host === undefined
        ? {
          external: {
            image,
            executionMode,
            executionModeRationale,
            ipcSocket,
            httpPort,
            args: [],
            env: [...envRows(connections, name), ...env],
            state,
          },
        }
        : { workerd: { entryPoint: "", host, env: [...envRows(connections, name), ...env] } },
    })),
    wires: [],
    connections: connections.map(({ from, to, binding, appProtocol = "art.http" }) => ({
      from,
      name: connectionName(binding),
      appProtocol,
      minStrength: "",
      targets: [{ env: "compose", bundle: to, port: "rpc" }],
    })),
    // ADR-0030 §A5 inputs with optional tenancy. Pass {host: "..."} to name
    // the bundle an input runs in (ADR-0089 §5); without it the input runs in
    // the bundle of its name, or outside the cluster. workerdId and
    // sharesWorkerdWith are retired, and passed through only to be refused.
    inputs: inputs.map((i) => ({
      name: i.name,
      ref: i.ref ?? `github://test/${i.name}@main`,
      version: i.version ?? "^0.1",
      digest: "",
      from: "",
      provides: [],
      requires: [],
      urlBinding: "",
      serviceBinding: i.serviceBinding ?? "",
      tenancy: {
        mode: i.mode ?? "",
        workerdId: i.workerdId ?? "",
        trustedTier: i.trustedTier ?? false,
        sharesWorkerdWith: i.sharesWorkerdWith ?? [],
        host: i.host ?? "",
        sharesHostWith: i.sharesHostWith ?? [],
      },
    })),
  };
  // Pure data, no type annotations or imports.
  return `export const cluster = ${JSON.stringify(cluster, null, 2)};\n`;
}

// capnp identifiers must be camelCase / no hyphens; the service NAME
// (the string) can have hyphens. Map the service name to a sanitized
// identifier for the matching `const <ident>Worker` declaration.
function ident(name) {
  return name.replace(/-([a-zA-Z])/g, (_, c) => c.toUpperCase());
}

// The template of the gateway's workerd config, config.capnp, as the render
// reads it (ADR-0090 §2, renderGatewayConfig):
//   - the gateway's Worker ("cloister") is the one the image builds: its
//     modules list holds the built-modules marker, and it sets each field of
//     its code once (compatibilityDate, compatibilityFlags,
//     durableObjectNamespaces), which the render reads from the image;
//   - every other Worker's code is written in the template (`source`, one
//     inline module by default): only the built Worker's modules may embed a
//     file, since the rendered config is read from the cluster directory;
//   - each Worker's bindings hold the marker the render writes its
//     connections at, but for one written `marked: false`, which no bundle
//     may name: the render refuses a marker for a Worker no bundle is;
//   - the services list holds the marker the render writes its services at;
//   - the config's sockets list is empty: the render writes one socket there
//     for each port of the gateway's host, and refuses one written by hand;
//   - any further field of workerd's Config follows, as Cap'n Proto text
//     (`configFields`, `autogates = ["…"]`), which the render passes through;
//   - it declares "internet", where a hypervisor-tier Worker's requests go
//     when they name no binding, as workerd's schema writes the service it
//     defines itself (INTERNET), which Inv 22 holds every config to. A test
//     of that service names its own in `services`, and one of a config that
//     declares none says `internet: false`.
function configCapnp({ workers, services = [], configFields = [], internet = true }) {
  const socketBlock = `
  sockets = [],${configFields.map((field) => `\n  ${field},`).join("")}`;
  const svcBlock = workers.map((w) => `    ( name = "${w.name}", worker = .${ident(w.name)}Worker ),`).join("\n");
  // After the fixture's own services, so that a path a test reads
  // (`services[2].name`) counts from the Workers and the services it names.
  const own = internet && !services.some((s) => s.name === IMPLICIT_SERVICE) ? [INTERNET] : [];
  const extraSvcBlock = [...services, ...own].map((s) => {
    // An entry already written as Cap'n Proto text, such as the no-network Worker's.
    if (s.capnp !== undefined) return s.capnp;
    // `network: {}` declares no allow list, which workerd reads as its default.
    if (s.network) return s.network.allow === undefined
      ? `    ( name = "${s.name}", network = () ),`
      : `    ( name = "${s.name}", network = ( allow = [${s.network.allow.map(a => `"${a}"`).join(", ")}] ) ),`;
    // Every external address in an image is unwired (Inv 16 (e)); a test of
    // (e) passes its own `address`, or `address: null` for none at all.
    if (s.address === null) return `    ( name = "${s.name}", external = ( http = () ) ),`;
    return `    ( name = "${s.name}", external = ( address = "${s.address ?? "127.0.0.1:0"}", http = () ) ),`;
  }).join("\n");
  const workerBlocks = workers.map((w) => {
    const built = w.name === GATEWAY_WORKER;
    const bindings = (w.bindings ?? []).map((b) => {
      // A binding of any kind, its member written as Cap'n Proto text
      // (`kvNamespace = "store"`), or "" for one that sets none.
      if (b.capnp !== undefined) return `    ( name = "${b.name}"${b.capnp === "" ? "" : `, ${b.capnp}`} ),`;
      if (b.service) return `    ( name = "${b.name}", service = "${b.service}" ),`;
      if (b.text !== undefined) return `    ( name = "${b.name}", text = "${b.text}" ),`;
      if (b.durableObjectNamespace) {
        // Either a bare class-name string (common case — same-Worker DO
        // class) or an object { className, serviceName } exercising the
        // discouraged-but-legal cross-worker designator form (Inv 12 test
        // coverage for the serviceName escape hatch).
        const don = b.durableObjectNamespace;
        if (typeof don === "string") {
          return `    ( name = "${b.name}", durableObjectNamespace = "${don}" ),`;
        }
        const svcLine = don.serviceName ? `, serviceName = "${don.serviceName}"` : "";
        return `    ( name = "${b.name}", durableObjectNamespace = ( className = "${don.className}"${svcLine} ) ),`;
      }
      throw new Error(`unknown binding kind in test fixture: ${JSON.stringify(b)}`);
    }).concat(w.marked === false ? [] : [`    ${BINDINGS_MARKER} ${w.name}`]).join("\n");
    const bindingsBlock = bindings ? `\n  bindings = [\n${bindings}\n  ],` : "";
    // A service's name, or `{ name, entrypoint }` for a designator that names one.
    const designator = (d) => typeof d === "string" ? `"${d}"` : `( name = "${d.name}", entrypoint = "${d.entrypoint}" )`;
    const goLine = w.globalOutbound ? `\n  globalOutbound = ${designator(w.globalOutbound)},` : "";
    // Any further field of workerd's Worker, as Cap'n Proto text (`tails = ["t"]`).
    const fieldLines = (w.fields ?? []).map((field) => `\n  ${field},`).join("");
    // What the Worker runs: the gateway's is the image's, from the module the
    // build writes; another's is one inline module unless a test names
    // another member of the schema's union (`serviceWorkerScript`, `inherit`).
    if (built && w.source !== undefined) throw new Error(`Worker "${GATEWAY_WORKER}" runs the code the image builds, and takes no source`);
    const source = built
      ? `modules = [\n    ${BUILT_MODULES_MARKER}\n    ( name = "worker", esModule = embed "dist/cloister/index.js" ),\n  ]`
      : w.source ?? `modules = [ ( name = "worker", esModule = "export default {};" ) ]`;
    // Inv 12 fixture support: durableObjectNamespaces = [ { className, uniqueKey } ].
    const namespaces = (w.durableObjectNamespaces ?? []).map(
      (ns) => `    ( className = "${ns.className}", uniqueKey = "${ns.uniqueKey ?? `${ns.className}-v1`}", enableSql = true ),`,
    ).join("\n");
    const namespacesBlock = namespaces
      ? `\n  durableObjectNamespaces = [\n${namespaces}\n  ],`
      : built ? `\n  durableObjectNamespaces = [],` : "";
    // The gateway's flags are its code's (none); another Worker sets them as a
    // field (`fields`).
    const flagsLine = built ? `\n  compatibilityFlags = [],` : "";
    // Its compatibility date, as Cap'n Proto text: one from before the pinned
    // workerd's unless a test names another (`date`), or none (`date: null`).
    const dateLine = w.date === null ? "" : `\n  compatibilityDate = "${w.date ?? "2025-01-01"}",`;
    return `const ${ident(w.name)}Worker :Workerd.Worker = (${dateLine}${flagsLine}
  ${source},${bindingsBlock}${namespacesBlock}${goLine}${fieldLines}
);`;
  }).join("\n\n");

  return `
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${svcBlock}
${extraSvcBlock}
    ${SERVICES_MARKER}
  ],${socketBlock}
);

${workerBlocks}
`;
}

// Where a hypervisor-tier Worker's requests go when they name no binding: the
// service workerd defines itself, written as its schema writes it. Inv 22
// holds every config to this entry, so configCapnp() writes it into each
// fixture that names none of its own.
const INTERNET = { name: IMPLICIT_SERVICE, capnp: `    ${IMPLICIT_SERVICE_TEXT},` };

// The one global outbound Inv 1 lets a cluster-tier Worker have is the
// no-network Worker, which the emitter writes into every config: a fixture's
// cluster-tier Worker names it (NO_NETWORK.name), and the fixture declares no
// service for it. This is the entry written by hand into config.capnp, which
// Inv 16 (a) refuses.
const NO_NETWORK = { name: NO_NETWORK_SERVICE, capnp: noNetworkServiceLines("    ").join("\n") };

// The no-network Worker's entry with `from` replaced by `to`: a service of its
// name that is not it.
function alteredNoNetwork(from, to) {
  const entry = noNetworkServiceValue("    ");
  assert.ok(entry.includes(from), `the entry no longer holds ${JSON.stringify(from)}, so this fixture alters nothing`);
  return { name: NO_NETWORK_SERVICE, capnp: `    ${entry.replace(from, () => to)},` };
}

// The bundle that runs the gateway, as this repository's does: hypervisor-tier,
// its own Worker the gateway's (ADR-0090 §2). Every config the lint reads is
// its host's.
const GATEWAY = { name: "cloister-router", tier: "hypervisor", workerdServiceName: GATEWAY_WORKER };
// A cluster-tier bundle whose Worker runs inside the gateway's workerd (ADR-0089 §3).
const TOOL_X = { name: "tool-x", tier: "cluster", workerdServiceName: "tool-x", host: GATEWAY.name };
const VIOLATIONS = /✗ lint-bundle-isolation: (\d+) violation\(s\)/;

// ── Tests ─────────────────────────────────────────────────────────────────

test("clean baseline — single hypervisor bundle with no extra bindings", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{
        name: "cloister-router",
        tier: "hypervisor",
        workerdServiceName: "cloister",
      }],
      connections: [],
    }),
    configCapnp: configCapnp({
      workers: [{
        name: "cloister",
        bindings: [],
        globalOutbound: "internet",
      }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected clean lint pass, got: ${r.stderr}\nstdout:${r.stdout}`);
    assert.match(r.stdout, /clean ✓/);
    // The gateway's Worker and the no-network Worker, which the render writes.
    assert.match(r.stdout, /services and sockets, the fields of workerd's Config the rails read, and no other set in gateway\/config\.capnp, whose 2 Worker\(s\) its process runs, for Inv 21/);
  } finally {
    scenario.cleanup();
  }
});

// Every field of the pinned schema's Config beside `services` and `sockets`,
// each as a config would write it. Each acts on every Worker in the process,
// the gateway's own included, and the rail holds no such list: it refuses
// whatever the config sets beyond the two fields the rails read.
const UNREAD_CONFIG_FIELDS = [
  // Flags for V8 itself.
  ["v8Flags", `v8Flags = ["--expose-gc"]`],
  // Modules given to every Worker.
  ["extensions", `extensions = [ ( modules = [ ( name = "ext:one", esModule = "export default 1;" ) ] ) ]`],
  // Code paths in workerd itself. A list written empty is a field set, as
  // it is on a Worker.
  ["autogates", `autogates = ["workerd-autogate-test"]`],
  ["autogates", `autogates = []`],
  // How workerd writes its logs.
  ["structuredLogging", `structuredLogging = true`],
  ["logging", `logging = ( stdoutPrefix = "out: " )`],
];

test("Inv 21 — a config that sets a field of workerd's Config beside its services and sockets is refused, by the field's name", () => {
  for (const [field, text] of UNREAD_CONFIG_FIELDS) {
    // A config whose only Workers are the gateway's and the no-network one:
    // the rule is the process's, whatever the tier of the Workers in it.
    const r = lintScenario({
      cluster: { bundles: [GATEWAY] },
      config: { workers: [{ name: GATEWAY_WORKER, bindings: [] }], configFields: [text] },
    });
    assert.equal(r.status, 1, `${field}: expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.ok(r.stderr.includes(`lint-bundle-isolation: gateway/config.capnp sets ${field} (`), `${field}:\n${r.stderr}`);
    assert.ok(r.stderr.includes(`a field of workerd's Config this rail does not read. It acts on every Worker in the process`), `${field}:\n${r.stderr}`);
    assert.ok(r.stderr.includes(`Remove ${field} from config.capnp.`), `${field}:\n${r.stderr}`);
    assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "1", `${field}:\n${r.stderr}`);
  }
  // Written as the schema has it unset, a field is not set.
  const unset = lintScenario({
    cluster: { bundles: [GATEWAY] },
    config: { workers: [{ name: GATEWAY_WORKER, bindings: [] }], configFields: [`structuredLogging = false`] },
  });
  assert.equal(unset.status, 0, unset.stderr);
});

// ── Inv 22: where a hypervisor-tier Worker's unbound requests go ───────────
//
// Inv 1 exempts the hypervisor tier, so until Inv 22 nothing read where the
// gateway's own fetch() went, or what the service there was. Every config
// shipped "internet" with no `tlsOptions`, and a network service without them
// has no TLS (lint/test/workerd-outbound-tls.test.mjs runs workerd on one).

const INV22 = "(Inv 22, ADR-0013 as amended 2026-12-20)";
/** The lint over a config whose one bundle Worker is the gateway's, with `config` beside it or in its place. */
const gatewayAlone = (config = {}, scenario = {}) =>
  lintScenario({ cluster: { bundles: [GATEWAY] }, config: { workers: [{ name: GATEWAY_WORKER, bindings: [] }], ...config }, ...scenario });
/** "internet", with `network` as its network member, in Cap'n Proto text. */
const internetAs = (network) => ({ name: IMPLICIT_SERVICE, capnp: `    ( name = "${IMPLICIT_SERVICE}", network = ${network} ),` });

test("Inv 22 — the gateway's way out is \"internet\", declared as workerd's schema writes the service it defines itself", () => {
  const r = gatewayAlone();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 hypervisor-tier Worker\(s\), each sending what it requests without a binding to "internet" or to the no-network Worker, and "internet" declared once, as workerd's schema writes the service it defines itself: public addresses, over TLS that trusts the authorities of the place it runs in, for Inv 22/);
  // A field written as the schema has it unset is not set: the two are
  // compared as capnp evaluates them, not as text.
  const spelled = gatewayAlone({
    services: [internetAs(`( allow = ["public"], tlsOptions = ( trustBrowserCas = true, requireClientCerts = false, minVersion = goodDefault ) )`)],
  });
  assert.equal(spelled.status, 0, spelled.stderr);
});

test("Inv 22 — \"internet\" with no tlsOptions, as every config declared it until 2026-12-20, is refused: it has no TLS", () => {
  const r = gatewayAlone({ services: [{ name: "internet", network: { allow: ["public"] } }] });
  assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  assert.ok(r.stderr.includes(
    `lint-bundle-isolation: gateway/config.capnp declares service "internet" as {"name":"internet","network":{"allow":["public"]}}, ` +
    `which is not the service workerd defines itself: the two differ at network.tlsOptions ${INV22}.`,
  ), r.stderr);
  assert.ok(r.stderr.includes(
    `A network service that sets no tlsOptions has no TLS: every https:// URL asked of it fails before it is dialled ` +
    `(lint/test/workerd-outbound-tls.test.mjs).`,
  ), r.stderr);
  assert.ok(r.stderr.includes(
    `The render copies config.capnp's services as written: declare it there, once, as workerd's schema writes the service it ` +
    `defines itself, ${IMPLICIT_SERVICE_TEXT}.`,
  ), r.stderr);
  assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "1", r.stderr);
});

// Each way the service can be more than workerd's own, or other than it, with
// the path the rail names. The rail lists none of them: it compares the
// service whole, so a field a later workerd adds is refused when set.
const NOT_WORKERDS_OWN = [
  ["a private address allowed", `( allow = ["public", "private"], tlsOptions = ( trustBrowserCas = true ) )`, "network.allow"],
  ["loopback allowed", `( allow = ["public", "local"], tlsOptions = ( trustBrowserCas = true ) )`, "network.allow"],
  // workerd reads an unset list as the schema's default, which capnp gives
  // as text only. The config says what it allows.
  ["the allow list left to the schema's default", `( tlsOptions = ( trustBrowserCas = true ) )`, "network.allow"],
  ["a deny list", `( allow = ["public"], deny = ["203.0.113.0/24"], tlsOptions = ( trustBrowserCas = true ) )`, "network.deny"],
  ["TLS that trusts no authority", `( allow = ["public"], tlsOptions = () )`, "network.tlsOptions.trustBrowserCas"],
  ["an authority of the config's own", `( allow = ["public"], tlsOptions = ( trustBrowserCas = true, trustedCertificates = ["an authority's certificate"] ) )`, "network.tlsOptions.trustedCertificates"],
  ["a client certificate", `( allow = ["public"], tlsOptions = ( trustBrowserCas = true, keypair = ( privateKey = "placeholder", certificateChain = "placeholder" ) ) )`, "network.tlsOptions.keypair"],
  ["an older protocol version", `( allow = ["public"], tlsOptions = ( trustBrowserCas = true, minVersion = tls1Dot0 ) )`, "network.tlsOptions.minVersion"],
  ["a cipher list", `( allow = ["public"], tlsOptions = ( trustBrowserCas = true, cipherList = "ALL" ) )`, "network.tlsOptions.cipherList"],
];

test("Inv 22 — \"internet\" that is more than workerd's own, or other than it, is refused at the path where the two differ", () => {
  for (const [what, network, path] of NOT_WORKERDS_OWN) {
    const r = gatewayAlone({ services: [internetAs(network)] });
    assert.equal(r.status, 1, `${what}: expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.ok(r.stderr.includes(`which is not the service workerd defines itself: the two differ at ${path} ${INV22}.`), `${what}:\n${r.stderr}`);
    assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "1", `${what}:\n${r.stderr}`);
  }
  // Not a network at all: one address, which every unbound request would be sent to.
  const address = gatewayAlone({ services: [{ name: IMPLICIT_SERVICE, capnp: `    ( name = "${IMPLICIT_SERVICE}", external = ( address = "127.0.0.1:0", http = () ) ),` }] });
  assert.equal(address.status, 1, `expected violation, got status=${address.status}\nstdout:${address.stdout}\nstderr:${address.stderr}`);
  assert.ok(address.stderr.includes(`which is not the service workerd defines itself: the two differ at external, network ${INV22}.`), address.stderr);
});

test("Inv 22 — a config that declares no \"internet\", or two, is refused", () => {
  const none = gatewayAlone({ internet: false });
  assert.equal(none.status, 1, `expected violation, got status=${none.status}\nstdout:${none.stdout}\nstderr:${none.stderr}`);
  assert.ok(none.stderr.includes(
    `lint-bundle-isolation: gateway/config.capnp declares no service named "internet" ${INV22}. workerd defines one itself for a ` +
    `config that declares none, so what the gateway reaches without a binding would be for the workerd that runs the file to ` +
    `say, and not for the file. The render copies config.capnp's services as written: declare it there, once`,
  ), none.stderr);
  assert.equal(VIOLATIONS.exec(none.stderr)?.[1], "1", none.stderr);

  const two = gatewayAlone({ services: [INTERNET, INTERNET] });
  assert.equal(two.status, 1, `expected violation, got status=${two.status}\nstdout:${two.stdout}\nstderr:${two.stderr}`);
  assert.ok(two.stderr.includes(`lint-bundle-isolation: gateway/config.capnp declares 2 services named "internet" ${INV22}.`), two.stderr);
  assert.equal(VIOLATIONS.exec(two.stderr)?.[1], "1", two.stderr);
});

test("Inv 22 — a rendered config whose \"internet\" is not the template's is not what cluster.toml renders", () => {
  // The template is right, and the file the host serves was changed after the render.
  const r = gatewayAlone({}, { renderedEdit: renderedReplace(IMPLICIT_TLS, "()") });
  assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  assert.ok(r.stderr.includes(`the two differ at network.tlsOptions.trustBrowserCas ${INV22}.`), r.stderr);
  assert.ok(r.stderr.includes(
    "config.capnp declares it so, and gateway/config.capnp is not what cluster.toml renders from it: run `cloister cluster generate`.",
  ), r.stderr);
  assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "1", r.stderr);
});

test("Inv 22 — a hypervisor-tier Worker's global outbound is \"internet\", named plainly, or the no-network Worker", () => {
  const gateway = (globalOutbound) => ({ name: GATEWAY_WORKER, bindings: [], globalOutbound });
  const refused = (r, worker, designator) => {
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.ok(r.stderr.includes(
      `lint-bundle-isolation: Worker "${worker}" (tier=hypervisor) sends what it requests without a binding to ${designator} ${INV22}.`,
    ), r.stderr);
    assert.ok(r.stderr.includes(`set globalOutbound = "internet", with no entrypoint and no props`), r.stderr);
    assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "1", r.stderr);
  };
  // Another network, which reaches private addresses and which nothing reads.
  const wide = { name: "wide", network: { allow: ["public", "private"] } };
  refused(gatewayAlone({ workers: [gateway("wide")], services: [wide] }), GATEWAY_WORKER, `{"name":"wide","props":{"empty":null}}`);
  // An address: a server that every unbound request would pass through, a credential's upstream included.
  refused(gatewayAlone({ workers: [gateway("through")], services: [{ name: "through" }] }), GATEWAY_WORKER, `{"name":"through","props":{"empty":null}}`);
  // "internet" by an entrypoint is not the service as (a) reads it.
  refused(
    gatewayAlone({ workers: [gateway({ name: "internet", entrypoint: "other" })] }),
    GATEWAY_WORKER,
    `{"name":"internet","entrypoint":"other","props":{"empty":null}}`,
  );
  // Every hypervisor-tier Worker of the config, not the gateway's alone.
  const hosted = { name: "router-b", tier: "hypervisor", workerdServiceName: "router-b", host: GATEWAY.name };
  refused(
    lintScenario({
      cluster: { bundles: [GATEWAY, hosted] },
      config: { workers: [{ name: GATEWAY_WORKER, bindings: [] }, { name: "router-b", bindings: [], globalOutbound: "wide" }], services: [wide] },
    }),
    "router-b",
    `{"name":"wide","props":{"empty":null}}`,
  );

  // The no-network Worker, for a Worker that asks for no URL of its own.
  const none = gatewayAlone({ workers: [gateway(NO_NETWORK.name)] });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /1 hypervisor-tier Worker\(s\), each sending what it requests without a binding to "internet" or to the no-network Worker/);
  // And one that sets none: workerd's default is "internet".
  const unset = lintScenario({
    cluster: { bundles: [GATEWAY, hosted] },
    config: { workers: [{ name: GATEWAY_WORKER, bindings: [] }, { name: "router-b", bindings: [] }] },
  });
  assert.equal(unset.status, 0, unset.stderr);
  assert.match(unset.stdout, /2 hypervisor-tier Worker\(s\), each sending what it requests without a binding to "internet" or to the no-network Worker/);
});

// Inv 11 reads each facet as the confinement/v1 document it means and holds
// that document to the pinned schema. The facets are written as the parser
// writes them: every dimension, its absence a default.
const DENY_ALL = { fs: { allow: [] }, network: { allowHosts: [] }, port: { bind: 0, address: "" }, credentialSource: "" };
const facet = (dimensions) => ({ ...DENY_ALL, ...dimensions });
const lintFacets = (facets) => lintScenario({
  cluster: { bundles: [GATEWAY, ...Object.entries(facets).map(([name, confinement]) => ({ name, tier: "cluster", confinement }))] },
  config: { workers: [{ name: GATEWAY_WORKER, bindings: [] }] },
});

test("Inv 11 — a facet that means a valid confinement/v1 document passes, every dimension declared", () => {
  // The check accepts what the schema admits, or it would only ban the facet:
  // a bare read-only path, a canonical rw prefix, a leading "*." host, a port
  // with an address, and a §5 scheme with a remainder.
  const r = lintFacets({
    alpha: facet({
      fs: { allow: [{ path: "/workspace/", mode: "rw" }, { path: "/etc/hosts", mode: "" }] },
      network: { allowHosts: ["*.example.com", "api.example.com"] },
      port: { bind: 8443, address: "0.0.0.0" },
      credentialSource: "keychain://alpha-creds",
    }),
    beta: facet({}),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /2 confinement facet\(s\), each the confinement\/v1 document it means accepted by the pinned schema, 1 of them declaring a grant, for Inv 11/);
});

test("Inv 11 — each refusal is the pinned schema's, in its words", () => {
  const r = lintFacets({
    // §5: cloister-d2ba07's vault:// scheme, a scheme with no remainder, and
    // a remainder that runs onto a second line, which the hand list passed.
    vault: facet({ credentialSource: "vault://alpha" }),
    bare: facet({ credentialSource: "keychain://" }),
    newline: facet({ credentialSource: "keychain://a\nb" }),
    // §3: a wildcard away from the leading label, and two hosts that are no
    // pattern at all, which the hand rule passed.
    hosts: facet({ network: { allowHosts: ["api.*.example.com", "host:443", "a..b"] } }),
    // §2: a relative path, a traversal, and a mode the schema does not name.
    paths: facet({ fs: { allow: [{ path: "relative/not-absolute", mode: "rw" }, { path: "/run/../etc", mode: "" }] } }),
    mode: facet({ fs: { allow: [{ path: "/srv/", mode: "ro" }] } }),
    // §4: a privileged port, and an address with no port to bind, which means
    // a grant to bind port 0.
    privileged: facet({ port: { bind: 80, address: "" } }),
    addressed: facet({ port: { bind: 0, address: "0.0.0.0" } }),
    // A value of the wrong type is carried as written, for the schema to refuse.
    typed: facet({ port: { bind: "8443", address: "" } }),
    untabled: facet({ network: "api.example.com" }),
  });
  assert.equal(r.status, 1, r.stderr);
  const linesFor = (bundle) => r.stderr.split("\n").filter((line) => line.includes(`bundle "${bundle}" confinement`));
  // Each bundle's refusals, each the start of one line: a pattern the schema
  // states is not repeated here, so it is read from the schema alone.
  const expect = {
    vault: [`$.credentialSource: "vault://alpha" does not match `],
    bare: [`$.credentialSource: "keychain://" does not match `],
    newline: [`$.credentialSource: ${JSON.stringify("keychain://a\nb")} does not match `],
    hosts: [
      `$.network.allowHosts[0]: "api.*.example.com" does not match `,
      `$.network.allowHosts[1]: "host:443" does not match `,
      `$.network.allowHosts[2]: "a..b" does not match `,
    ],
    paths: [
      `$.fs.allow[0].path: "relative/not-absolute" does not match `,
      `$.fs.allow[1]: "/run/../etc" does not match `,
    ],
    mode: [`$.fs.allow[0].mode: "ro" not in ["rw"]`],
    privileged: [`$.port.bind: 80 below minimum 1024`],
    addressed: [`$.port.bind: 0 below minimum 1024`],
    typed: [`$.port.bind: expected integer, got string`],
    untabled: [`$.network: expected object, got string`],
  };
  for (const [bundle, errors] of Object.entries(expect)) {
    const refusals = linesFor(bundle).filter((line) => line.includes("means a confinement/v1 document the pinned schema refuses"));
    assert.equal(refusals.length, errors.length, `${bundle}:\n${refusals.join("\n")}`);
    errors.forEach((error, i) => assert.ok(
      refusals[i].includes(`bundle "${bundle}" confinement means a confinement/v1 document the pinned schema refuses: ${error}`),
      `${bundle}: expected ${JSON.stringify(error)}, got\n${refusals[i]}`,
    ));
  }
  // The two paths that are not absolute canonical prefixes are refused by §2's
  // prose too, and nothing else is.
  const canonical = r.stderr.split("\n").filter((line) => line.includes("is not an absolute canonical prefix"));
  assert.deepEqual(canonical.map((line) => line.trim()), [
    `bundle "paths" confinement: fs.allow "relative/not-absolute" is not an absolute canonical prefix (Inv 11, confinement/v1 §2).`,
    `bundle "paths" confinement: fs.allow "/run/../etc" is not an absolute canonical prefix (Inv 11, confinement/v1 §2).`,
  ]);
});

test("Inv 11 — a \".\" segment is refused by §2's prose, which the schema does not state", () => {
  // AbsolutePath refuses ".." and a relative path, not ".": the schema passes
  // this facet, so only the canonical-path check can refuse it.
  const r = lintFacets({ dot: facet({ fs: { allow: [{ path: "/run/./etc", mode: "" }] } }) });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /bundle "dot" confinement: fs\.allow "\/run\/\.\/etc" is not an absolute canonical prefix \(Inv 11, confinement\/v1 §2\)\./);
  assert.doesNotMatch(r.stderr, /the pinned schema refuses/);
});

test("Inv 11 — an empty segment is refused, and a directory's trailing slash is the spec's spelling", () => {
  // AbsolutePath passes both. "/run//etc" is "/run/etc" written another way,
  // which a digest that commits to the path as written tells apart; the
  // spec's canonical vector writes a directory as "/var/lib/bundle-X/".
  const r = lintFacets({
    doubled: facet({ fs: { allow: [{ path: "/run//etc", mode: "" }] } }),
    directory: facet({ fs: { allow: [{ path: "/var/lib/bundle-X/", mode: "rw" }] } }),
  });
  assert.equal(r.status, 1, r.stderr);
  const canonical = r.stderr.split("\n").filter((line) => line.includes("is not an absolute canonical prefix"));
  assert.deepEqual(canonical.map((line) => line.trim()), [
    `bundle "doubled" confinement: fs.allow "/run//etc" is not an absolute canonical prefix (Inv 11, confinement/v1 §2).`,
  ]);
  assert.doesNotMatch(r.stderr, /the pinned schema refuses/);
});

test("Inv 11 — a facet field it does not read is refused, at any depth", () => {
  // A field the document leaves out would be checked by nothing. §6 is not in
  // the facet (cloister-d303b2), and a dimension that declares nothing still
  // has its fields read.
  const r = lintFacets({
    extra: {
      ...facet({ fs: { allow: [{ path: "/srv/", mode: "", recursive: true }] } }),
      unixSocket: { allow: [] },
      network: { allowHosts: [], connectLocal: 8080 },
    },
  });
  assert.equal(r.status, 1, r.stderr);
  for (const field of ["unixSocket", "network.connectLocal", "fs.allow[0].recursive"]) {
    assert.ok(
      r.stderr.includes(`bundle "extra" confinement: confinement.${field} is a field Inv 11 does not read, so no check of the document it means covers it (Inv 11).`),
      `${field}\n${r.stderr}`,
    );
  }
});

test("Inv 1 — cluster-tier worker with internet-bound globalOutbound is rejected", () => {
  const scenario = inv1Scenario({ globalOutbound: "internet" }, []);
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Inv 1/);
    assert.match(r.stderr, /Worker "tool-x" \(tier=cluster\) wires globalOutbound to network service "internet", which allows "public"/);
    assert.match(r.stderr, /set globalOutbound = "no-network", the service the emitter writes into every config \(cli\/lib\/cluster\/workerd-no-network\.mjs\)/);
  } finally {
    scenario.cleanup();
  }
});

/**
 * The gateway, running cluster-tier Worker "tool-x" for a bundle of its own
 * (TOOL_X), written as `worker` says, beside `services`. `render` passes
 * `renderedEdit` or `renderRefused` to the scenario, and `config` anything
 * further to configCapnp() (`internet: false`).
 */
function inv1Scenario(worker, services, render = {}, config = {}) {
  return makeScenario({
    clusterTs: clusterTs({ bundles: [GATEWAY, TOOL_X] }),
    configCapnp: configCapnp({ workers: [{ name: GATEWAY_WORKER, bindings: [] }, { name: "tool-x", bindings: [], ...worker }], services, ...config }),
    ...render,
  });
}

// The default. workerd's schema gives `globalOutbound` the service
// "internet", so a Worker that sets none still has a global fetch(), and it
// goes there. lint/test/workerd-global-outbound.test.mjs runs workerd to show
// it. ADR-0013 said the opposite until 2026-12-05.

test("Inv 1 — a cluster-tier worker that sets no globalOutbound is given workerd's default, and refused", () => {
  // No service called "internet" is declared: workerd defines one itself.
  // Inv 22 refuses that config too, for the gateway's own way out.
  const implicit = inv1Scenario({}, [], {}, { internet: false });
  try {
    const r = runLint(implicit.workDir, implicit.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Worker "tool-x" \(tier=cluster\) sends its global fetch\(\) to service "internet", which the config does not declare/);
    assert.match(r.stderr, /workerd defines that service itself, with access to public addresses/);
    assert.match(r.stderr, /gateway\/config\.capnp declares no service named "internet" \(Inv 22/);
    assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "2", r.stderr);
  } finally {
    implicit.cleanup();
  }
  // One is declared: the default names it, and the rail reads what that one
  // allows. Inv 22 refuses the service itself, which is not workerd's own.
  const declared = inv1Scenario({}, [{ name: "internet", network: { allow: ["public", "private"] } }]);
  try {
    const r = runLint(declared.workDir, declared.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /wires globalOutbound to network service "internet", which allows "public", "private"/);
    assert.match(r.stderr, /declares service "internet" as .*the two differ at network\.allow, network\.tlsOptions \(Inv 22/);
    assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "2", r.stderr);
  } finally {
    declared.cleanup();
  }
});

test("Inv 1 — a network service that declares no allow list is workerd's default, not an empty one", () => {
  const scenario = inv1Scenario({ globalOutbound: "bare" }, [{ name: "bare", network: {} }]);
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /network service "bare", which declares no allow list, so workerd applies its default/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 1 — any address a network service allows is a network: loopback, a unix socket, a CIDR", () => {
  for (const allow of [["local"], ["unix"], ["10.0.0.0/8"], ["network"]]) {
    const scenario = inv1Scenario({ globalOutbound: "some" }, [{ name: "some", network: { allow } }]);
    try {
      const r = runLint(scenario.workDir, scenario.clusterTsPath);
      assert.equal(r.status, 1, `allow = ${JSON.stringify(allow)}: expected violation, got status=${r.status}\nstderr:${r.stderr}`);
      assert.ok(r.stderr.includes(`network service "some", which allows ${JSON.stringify(allow[0])}`), r.stderr);
    } finally {
      scenario.cleanup();
    }
  }
});

test("Inv 1 — a cluster-tier globalOutbound to a Worker is refused: no binding of the bundle's names it", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({ bundles: [GATEWAY, TOOL_X] }),
    configCapnp: configCapnp({
      workers: [
        { name: "tool-x", bindings: [], globalOutbound: GATEWAY_WORKER },
        { name: GATEWAY_WORKER, bindings: [], globalOutbound: "internet" },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Worker "tool-x" \(tier=cluster\) wires globalOutbound to "cloister", a worker service/);
    assert.doesNotMatch(r.stderr, /Worker "cloister"/, "the hypervisor Worker is exempt");
  } finally {
    scenario.cleanup();
  }
});

test("Inv 1 — a network service that allows nothing is refused: workerd looks a name up before it applies the list", () => {
  const scenario = inv1Scenario({ globalOutbound: "closed" }, [{ name: "closed", network: { allow: [] } }]);
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Worker "tool-x" \(tier=cluster\) wires globalOutbound to network service "closed", which allows no address\. workerd still looks up each hostname/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 1 — a cluster-tier worker whose globalOutbound is the no-network Worker passes, and its config declares no service for it", () => {
  // The emitter writes the no-network Worker into every config the render
  // writes, and the rail reads that config.
  const scenario = inv1Scenario({ globalOutbound: NO_NETWORK.name }, []);
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected clean lint, got status=${r.status}\nstderr:${r.stderr}\nstdout:${r.stdout}`);
    assert.match(r.stdout, /1 cluster-tier Worker\(s\) held to the no-network Worker as their global outbound and to the fields Inv 1 reads, and 1 hypervisor-tier Worker\(s\) exempt/);
    // The no-network Worker is no bundle's, and is not walked as one.
    assert.match(r.stdout, /2 workerd Worker\(s\) in gateway\/config\.capnp, the config "cloister-router" serves/);
    assert.doesNotMatch(r.stderr, /workerd service "no-network" has no matching bundle/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 1 — the config the host runs has the emitter's no-network Worker, and no other service of its name", () => {
  // Each cluster-tier Worker's unbound fetch() goes to the service of that
  // name in the rendered config. A file with none, with another service of
  // the name, or with a second one is not what cluster.toml renders.
  const written = `    ${noNetworkServiceValue("    ")},`;
  // A Worker of the name that answers what the emitter's refuses.
  const other = alteredNoNetwork("status: 403", "status: 200").capnp;
  const lint = (renderedEdit) => lintScenario({
    cluster: { bundles: [GATEWAY, TOOL_X] },
    config: { workers: [{ name: GATEWAY_WORKER, bindings: [] }, { name: "tool-x", bindings: [], globalOutbound: NO_NETWORK.name }] },
    renderedEdit,
  });
  const missing = `gateway/config.capnp declares no service "${NO_NETWORK_SERVICE}" that is the no-network Worker the emitter writes (cli/lib/cluster/workerd-no-network.mjs)`;
  for (const [what, edit, said, count] of [
    ["removed", renderedReplace(written, ""), missing, "1"],
    // It is also walked as the Worker it is, which no bundle names.
    ["another service of its name", renderedReplace(written, other), missing],
    ["a second one", renderedReplace(written, `${written}\n${written}`), `gateway/config.capnp declares 2 services named "${NO_NETWORK_SERVICE}", the emitter's and 1 more, and config.capnp declares 0`, "1"],
  ]) {
    const r = lint(edit);
    assert.equal(r.status, 1, `${what}: expected a violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    if (count) assert.equal(r.stderr.match(VIOLATIONS)?.[1], count, `${what}\n${r.stderr}`);
    assert.ok(
      r.stderr.includes(`${said}. Every cluster-tier Worker sends what it requests without a binding to the service of that name (Inv 1, ADR-0013). The file is not what cluster.toml renders: run \`cloister cluster generate\`.`),
      `${what}\n${r.stderr}`,
    );
  }
});

// ── Inv 1: the compatibility date ─────────────────────────────────────────
//
// workerd starts no Worker without a date, and a date turns flags on without
// naming them. The rail asks the pinned workerd what each cluster-tier
// Worker's date turns on, and admits the date when every flag of those has
// been read (lint/lib/workerd-flags.mjs, which lint/test/workerd-flags.test.mjs
// holds to the binary).

/** The rail's line for the dates it asked workerd about. */
const datesAsked = (count) =>
  `\n  ${count} compatibility date(s) of cluster-tier Worker(s), each turning on only flags that have been read, by what workerd ${WORKERD_VERSION} said when asked, for Inv 1\n`;

/** Run the rail on the gateway hosting cluster-tier Workers "tool-a", "tool-b", ..., one for each of `dates`. */
function lintDated(dates) {
  const tools = dates.map((date, i) => ({ name: `tool-${"abcd"[i]}`, date }));
  return lintScenario({
    cluster: { bundles: [GATEWAY, ...tools.map(({ name }) => ({ name, tier: "cluster", workerdServiceName: name, host: GATEWAY.name }))] },
    config: {
      // The gateway's own Worker is hypervisor-tier. Its date is one workerd
      // would not start it with, and the rail does not ask about it.
      workers: [{ name: "cloister", bindings: [], date: "2999-12-31" }, ...tools.map(({ name, date }) => ({ name, bindings: [], globalOutbound: NO_NETWORK.name, date }))],
    },
  });
}

test("Inv 1 — a cluster-tier worker's date is admitted by what workerd turns on at it, and workerd is asked once for a date", () => {
  // The date the workerd package names, which the tests' Workers are written
  // on, and one from before any flag's.
  const one = lintDated([compatibilityDate]);
  assert.equal(one.status, 0, `${one.stdout}\n${one.stderr}`);
  assert.ok(one.stdout.includes(datesAsked(1)), one.stdout);

  const three = lintDated([compatibilityDate, EARLY_DATE, compatibilityDate]);
  assert.equal(three.status, 0, three.stderr);
  assert.ok(three.stdout.includes(datesAsked(2)), three.stdout);
  assert.match(three.stdout, /\n {2}3 cluster-tier Worker\(s\) held to the no-network Worker as their global outbound and to the fields Inv 1 reads, and 1 hypervisor-tier Worker\(s\) exempt\n/);

  // A config with no cluster-tier Worker has no date to ask about, whatever
  // its hypervisor-tier Worker's is.
  const none = lintDated([]);
  assert.equal(none.status, 0, none.stderr);
  assert.ok(none.stdout.includes(datesAsked(0)), none.stdout);
});

test("Inv 1 — a cluster-tier worker with no compatibility date is refused", () => {
  const r = lintDated([null]);
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.ok(
    r.stderr.includes(
      `Worker "tool-a" (tier=cluster) has no compatibility date. workerd starts no Worker without one, and Inv 1 reads a cluster-tier ` +
        `Worker's date by the flags it turns on (ADR-0013). Give it one: the date the workerd package names turns on only flags that ` +
        `have been read (lint/lib/workerd-flags.mjs).`,
    ),
    r.stderr,
  );
  assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "1", r.stderr);
});

test("Inv 1 — a date workerd will not start a Worker of is refused, in workerd's words, and each Worker of that date is named", () => {
  const r = lintDated(["2999-12-31", compatibilityDate, "2999-12-31", "not-a-date"]);
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  for (const name of ["tool-a", "tool-c"]) {
    assert.ok(
      r.stderr.includes(
        `Worker "${name}" (tier=cluster) is dated "2999-12-31", and workerd ${WORKERD_VERSION} does not start a Worker of that date (Inv 1, ADR-0013). ` +
          `Asked with one, it wrote:\nservice probe: This Worker requires compatibility date "2999-12-31", but the newest date supported by this server binary is "`,
      ),
      r.stderr,
    );
  }
  assert.ok(
    r.stderr.includes(
      `Worker "tool-d" (tier=cluster) is dated "not-a-date", and workerd ${WORKERD_VERSION} does not start a Worker of that date (Inv 1, ADR-0013). ` +
        `Asked with one, it wrote:\nservice probe: Invalid compatibility date: not-a-date\n`,
    ),
    r.stderr,
  );
  assert.doesNotMatch(r.stderr, /Worker "tool-b"/);
  assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "3", r.stderr);
});

test("Inv 1 — a date that cannot be written into a config to ask workerd about is refused, and nothing is said of its flags", () => {
  const r = lintDated(["2026-05-11\u00e9"]);
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.ok(
    r.stderr.includes(`Worker "tool-a" (tier=cluster) is dated "2026-05-11\u00e9", which could not be written into a config to ask workerd ${WORKERD_VERSION} what it turns on (Inv 1, ADR-0013): `),
    r.stderr,
  );
  assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "1", r.stderr);
});

test("Inv 1 — the rail says of the newest date the pinned workerd names what workerd's report for it says", async () => {
  // workerd names the newest date it was built to take when it refuses a
  // later one. That date is later than the workerd package's, so it is where
  // a flag nobody has read turns on, when the binary has one: the rail's
  // answer for a Worker of that date is then a refusal that names each. Which
  // flags, and whether the clock has reached the date at all, is the pinned
  // workerd's to say, so what is held here is that the rail says what
  // `dateProblems` makes of workerd's own report, and passes only when that
  // is nothing.
  const later = await flagsAt("2999-12-31");
  const newest = /the newest date supported by this server binary is "(\d{4}-\d{2}-\d{2})"\.$/.exec(later.refused ?? "")?.[1];
  assert.ok(newest, `workerd did not name its newest date when it refused a later one: ${JSON.stringify(later)}`);
  const problems = dateProblems(await flagsAt(newest));
  const r = lintDated([newest]);
  assert.equal(r.status, problems.length === 0 ? 0 : 1, `${r.stdout}\n${r.stderr}`);
  for (const problem of problems) assert.ok(r.stderr.includes(`Worker "tool-a" (tier=cluster) ${problem}\n`), r.stderr);
  if (problems.length > 0) assert.equal(VIOLATIONS.exec(r.stderr)?.[1], String(problems.length), r.stderr);
});

test("Inv 16 (a) — a service named no-network in config.capnp is refused, whatever it is: the emitter writes it", () => {
  const refusal = `config.capnp declares a service named "no-network". The emitter writes the no-network Worker under that name into every config (cli/lib/cluster/workerd-no-network.mjs), so this one would be a second service of the name (Inv 16 (a), ADR-0013)`;
  const cases = [
    // The entry itself, copied in. Nothing else is wrong with this config.
    ["the entry itself", NO_NETWORK, "1"],
    // Another kind of service under the name.
    ["a network service", { name: NO_NETWORK.name, network: { allow: [] } }, "1"],
    // A Worker that answers something else, one given a binding, and one with
    // a global outbound of its own. Each is also walked as the Worker it is.
    ["a Worker that answers 200", alteredNoNetwork("status: 403", "status: 200")],
    ["a Worker with a binding", alteredNoNetwork(`globalOutbound = "no-network",`, `globalOutbound = "no-network", bindings = [ ( name = "X", text = "y" ) ],`)],
    ["a Worker sent elsewhere", alteredNoNetwork(`globalOutbound = "no-network",`, `globalOutbound = "elsewhere",`)],
  ];
  for (const [what, service, count] of cases) {
    const scenario = inv1Scenario({ globalOutbound: NO_NETWORK.name }, [service]);
    try {
      const r = runLint(scenario.workDir, scenario.clusterTsPath);
      assert.equal(r.status, 1, `${what}: expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
      assert.ok(r.stderr.includes(refusal), `${what}:\n${r.stderr}`);
      if (count) assert.equal(VIOLATIONS.exec(r.stderr)?.[1], count, `${what}:\n${r.stderr}`);
    } finally {
      scenario.cleanup();
    }
  }
});

test("Inv 1 — the no-network Worker named with an entrypoint is refused", () => {
  const scenario = inv1Scenario({ globalOutbound: { name: NO_NETWORK.name, entrypoint: "Other" } }, []);
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Worker "tool-x" \(tier=cluster\) names the no-network Worker as \{"name":"no-network","entrypoint":"Other"/);
  } finally {
    scenario.cleanup();
  }
});

// Every field of the pinned schema's Worker that sends something of the
// Worker's somewhere without a binding, stores it on the host, or gives the
// Worker another Worker's configuration. The rail holds no such list: it
// refuses whatever a cluster-tier Worker sets beyond the fields it reads.
// These are the ones a config can set today, each as a config would write it.
const UNREAD_WORKER_FIELDS = [
  // Durable Objects, and where they are stored. ADR-0013: "No SQLite. No DO."
  ["durableObjectNamespaces", { fields: [`durableObjectNamespaces = [ ( className = "Store", uniqueKey = "store-v1" ) ]`] }],
  ["durableObjectUniqueKeyModifier", { fields: [`durableObjectUniqueKeyModifier = "modifier"`] }],
  ["durableObjectStorage", { fields: [`durableObjectStorage = ( inMemory = void )`] }],
  ["durableObjectStorage", { fields: [`durableObjectStorage = ( localDisk = "do-disk" )`] }],
  // Where workerd sends the cache API's requests.
  ["cacheApiOutbound", { fields: [`cacheApiOutbound = "internet"`] }],
  ["cacheApiOutbound", { fields: [`cacheApiOutbound = "${NO_NETWORK_SERVICE}"`] }],
  // Services that receive this Worker's tail events.
  ["tails", { fields: [`tails = ["${NO_NETWORK_SERVICE}"]`] }],
  ["tails", { fields: [`tails = []`] }],
  ["streamingTails", { fields: [`streamingTails = ["${NO_NETWORK_SERVICE}"]`] }],
  // An address workerd asks for a module the Worker imports and does not
  // have (under --experimental; without it workerd will not start).
  ["moduleFallback", { fields: [`moduleFallback = "localhost:8888"`] }],
  // The local Docker daemon, for container operations.
  ["containerEngine", { fields: [`containerEngine = ( localDocker = ( socketPath = "/var/run/docker.sock" ) )`] }],
  // Another Worker's code and configuration, its bindings included.
  ["inherit", { source: `inherit = "cloister"` }],
  // A flag turns an API on, changes one, or has workerd do something of its
  // own, and none has been read for what it reaches (ADR-0013, 2026-12-06).
  // A list written empty is a field set, as `tails` is.
  ["compatibilityFlags", { fields: [`compatibilityFlags = ["nodejs_compat"]`] }],
  ["compatibilityFlags", { fields: [`compatibilityFlags = []`] }],
];

test("Inv 1 — a cluster-tier worker that sets a field the rail does not read is refused, by the field's name", () => {
  for (const [field, worker] of UNREAD_WORKER_FIELDS) {
    const scenario = inv1Scenario({ globalOutbound: NO_NETWORK.name, ...worker }, []);
    try {
      const r = runLint(scenario.workDir, scenario.clusterTsPath);
      assert.equal(r.status, 1, `${field}: expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
      assert.ok(r.stderr.includes(`Worker "tool-x" (tier=cluster) sets ${field} (`), `${field}:\n${r.stderr}`);
      assert.ok(r.stderr.includes(`Leave ${field} unset.`), `${field}:\n${r.stderr}`);
      // The one thing wrong with this Worker: its global outbound is held.
      assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "1", `${field}:\n${r.stderr}`);
    } finally {
      scenario.cleanup();
    }
  }
});

// Every member of the pinned schema's module union beside the kinds the rail
// reads, each as a config would write it. The rail holds no such list: it
// refuses a module of any kind but those.
const UNREAD_MODULE_KINDS = [
  // Python, which runs only under a flag a cluster-tier Worker cannot be
  // given, and a package workerd installs before the Worker runs.
  ["pythonModule", `pythonModule = "def on_fetch(request): pass"`],
  ["pythonRequirement", `pythonRequirement = ""`],
  // The place the schema keeps for a kind it retired.
  ["obsolete", `obsolete = "module.exports = {};"`],
];

test("Inv 1 — a cluster-tier worker with a module of a kind the rail does not read is refused, by the kind's name", () => {
  for (const [kind, text] of UNREAD_MODULE_KINDS) {
    const source = `modules = [ ( name = "worker", esModule = "export default {};" ), ( name = "other", ${text} ) ]`;
    const scenario = inv1Scenario({ globalOutbound: NO_NETWORK.name, source }, []);
    try {
      const r = runLint(scenario.workDir, scenario.clusterTsPath);
      assert.equal(r.status, 1, `${kind}: expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
      assert.ok(r.stderr.includes(`Worker "tool-x" (tier=cluster) has a module "other" that sets ${kind}, which this rail does not read as code.`), `${kind}:\n${r.stderr}`);
      assert.ok(r.stderr.includes("Write the module as one of those."), `${kind}:\n${r.stderr}`);
      assert.equal(VIOLATIONS.exec(r.stderr)?.[1], "1", `${kind}:\n${r.stderr}`);
    } finally {
      scenario.cleanup();
    }
  }
});

test("Inv 1 — a cluster-tier worker's modules may be of every kind the rail reads", () => {
  const source = `modules = [
    ( name = "worker", esModule = "export default {};" ),
    ( name = "c", commonJsModule = "module.exports = { a: 1 };", namedExports = ["a"] ),
    ( name = "t", text = "a note" ),
    ( name = "d", data = 0x"00" ),
    ( name = "w", wasm = 0x"0061736d01000000" ),
    ( name = "j", json = "{}" ),
  ]`;
  const r = lintScenario({
    cluster: { bundles: [GATEWAY, TOOL_X] },
    config: { workers: [{ name: GATEWAY_WORKER, bindings: [] }, { name: "tool-x", bindings: [], globalOutbound: NO_NETWORK.name, source }] },
  });
  assert.equal(r.status, 0, `expected clean lint, got status=${r.status}\nstderr:${r.stderr}\nstdout:${r.stdout}`);
  assert.match(r.stdout, /1 cluster-tier Worker\(s\) held to the no-network Worker as their global outbound and to the fields Inv 1 reads/);
});

test("Inv 1 and Inv 17 — a cluster-tier worker may set every field, and bind each kind, the rail reads", () => {
  // Its code either way the schema takes it, its compatibility date (every
  // fixture Worker sets one), a text binding, and a service binding
  // cluster.toml names.
  const read = {
    name: "tool-x",
    globalOutbound: NO_NETWORK.name,
    bindings: [{ name: "NOTE", text: "a note" }, { name: "HELPER", service: "helper" }],
  };
  for (const worker of [read, { ...read, source: `serviceWorkerScript = "addEventListener('fetch', () => {});"` }]) {
    const r = lintScenario({
      cluster: { bundles: [GATEWAY, { ...TOOL_X, holdsCredential: ["HELPER"] }] },
      config: { workers: [{ name: GATEWAY_WORKER, bindings: [] }, worker], services: [{ name: "helper", external: true }] },
    });
    assert.equal(r.status, 0, `expected clean lint, got status=${r.status}\nstderr:${r.stderr}\nstdout:${r.stdout}`);
    assert.match(r.stdout, /1 cluster-tier Worker\(s\) held to the no-network Worker as their global outbound and to the fields Inv 1 reads/);
    assert.match(r.stdout, /2 binding\(s\) of cluster-tier Worker\(s\), each of a kind an invariant reads, for Inv 17/);
  }
});

test("Inv 1 — a hypervisor-tier worker is exempt: its other fields are its own, and Inv 22 holds its global outbound", () => {
  const r = lintScenario({
    cluster: { bundles: [GATEWAY] },
    config: {
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet", fields: [`cacheApiOutbound = "internet"`, `tails = ["cloister"]`] }],
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0 cluster-tier Worker\(s\) held to the no-network Worker as their global outbound and to the fields Inv 1 reads, and 1 hypervisor-tier Worker\(s\) exempt/);
  assert.match(r.stdout, /1 hypervisor-tier Worker\(s\), each sending what it requests without a binding to "internet" or to the no-network Worker/);
});

// Every kind of binding the pinned schema had on 2026-12-05 besides the two
// the rail reads on a cluster-tier Worker, each as a config would write it.
// The rail holds no such list: it refuses any kind but those two.
const UNREAD_BINDING_KINDS = [
  // Read by Inv 12 on every Worker, and refused on this tier, which has no
  // Durable Objects: a class of its own, and another Worker's.
  ["durableObjectNamespace", `durableObjectNamespace = "Store"`],
  ["durableObjectNamespace", `durableObjectNamespace = ( className = "Store", serviceName = "cloister" )`],
  ["unspecified", ""],
  ["parameter", `parameter = ( optional = true )`],
  ["json", `json = "{}"`],
  ["data", `data = "bytes"`],
  ["wasmModule", `wasmModule = "bytes"`],
  ["cryptoKey", `cryptoKey = ( hex = "00", algorithm = ( name = "HMAC" ) )`],
  ["durableObjectClass", `durableObjectClass = "store"`],
  ["kvNamespace", `kvNamespace = "store"`],
  ["r2Bucket", `r2Bucket = "store"`],
  ["obsolete0", `obsolete0 = "store"`],
  ["wrapped", `wrapped = ( moduleName = "wrapper" )`],
  ["queue", `queue = "store"`],
  ["fromEnvironment", `fromEnvironment = "HOME"`],
  ["analyticsEngine", `analyticsEngine = "store"`],
  ["hyperdrive", `hyperdrive = ( designator = "store" )`],
  ["unsafeEval", `unsafeEval = void`],
  ["memoryCache", `memoryCache = ( id = "cache" )`],
  ["workerLoader", `workerLoader = ( id = "loader" )`],
  ["workerdDebugPort", `workerdDebugPort = void`],
];

// A value from the environment is the gateway's own Worker's alone, and the
// render refuses one written for any other Worker in the template (ADR-0090
// §5). A rendered config can still hold one, edited after the render, and the
// rail reads the file as it is: the binding is written there, in place of a
// text binding the render passes through.
function unreadBindingScenario(kind, capnp) {
  const worker = (binding) => ({ globalOutbound: NO_NETWORK.name, bindings: [binding] });
  if (kind !== "fromEnvironment") return inv1Scenario(worker({ name: "OTHER", capnp }), []);
  inv1Scenario(worker({ name: "OTHER", capnp }), [], {
    renderRefused: /takes a value from the environment, and only a binding in the list of the built Worker's bindings may/,
  }).cleanup();
  return inv1Scenario(worker({ name: "OTHER", text: "placeholder" }), [], {
    renderedEdit: renderedReplace(`( name = "OTHER", text = "placeholder" )`, `( name = "OTHER", ${capnp} )`),
  });
}

test("Inv 17 — a cluster-tier worker's binding of a kind no invariant reads is refused, by its kind", () => {
  for (const [kind, capnp] of UNREAD_BINDING_KINDS) {
    const scenario = unreadBindingScenario(kind, capnp);
    try {
      const r = runLint(scenario.workDir, scenario.clusterTsPath);
      assert.equal(r.status, 1, `${kind}: expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
      assert.ok(r.stderr.includes(`Worker "tool-x" (tier=cluster) has binding "OTHER", a \`${kind}\` binding.`), `${kind}:\n${r.stderr}`);
      assert.ok(r.stderr.includes("each is of a kind an invariant of this rail reads: `service` or `text` (Inv 17, ADR-0013)"), `${kind}:\n${r.stderr}`);
      // Nothing else is wrong with this Worker, but for a Durable Object
      // binding: Inv 12 also finds no declaration for its class.
      assert.equal(VIOLATIONS.exec(r.stderr)?.[1], kind === "durableObjectNamespace" ? "2" : "1", `${kind}:\n${r.stderr}`);
    } finally {
      scenario.cleanup();
    }
  }
});

test("Inv 17 — a hypervisor-tier worker's bindings are exempt", () => {
  // The gateway's configuration value, which the render keeps as a binding
  // from the environment because its host declares it (ADR-0090 §5).
  const r = lintScenario({
    cluster: { bundles: [{ ...GATEWAY, env: [{ name: "HOME_DIR", value: "/home" }] }] },
    config: { workers: [{ name: GATEWAY_WORKER, bindings: [{ name: "HOME_DIR", capnp: `fromEnvironment = "HOME_DIR"` }] }] },
    renderedEdit: (text) => {
      assert.match(text, /\( name = "HOME_DIR", fromEnvironment = "HOME_DIR" \)/, "the render keeps the value its host declares");
      return text;
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0 binding\(s\) of cluster-tier Worker\(s\), each of a kind an invariant reads, for Inv 17/);
});

test("Inv 1 (gap 4) — cluster-tier globalOutbound to external-server service is rejected", () => {
  // Per math-friend ADR-0018 review gap 4: a cluster-tier bundle that
  // points globalOutbound at an `external = (...)` service entry
  // bypasses Inv 4's connection/external discipline — any unbound fetch()
  // would reach that target without an authorized binding name.
  const scenario = inv1Scenario({ globalOutbound: "mache-mcp" }, [{ name: "mache-mcp", external: true }]);
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Inv 1/);
    assert.match(r.stderr, /external-server/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 2 — non-vault bundle with VAULT_KEK_SOURCE is rejected", () => {
  // ADR-0014 v2 (cloister-125199): VAULT_KEK_SECRET was the v1 plaintext
  // text binding; it's been deleted. VAULT_KEK_SOURCE (the URL spec) is
  // the credential binding Inv 2 now guards.
  //
  // The allow-list now comes from cluster.capnp bundles[].holdsCredential
  // — we declare a SEPARATE bundle ("cloister-router") that legitimately
  // holds the credential, then ANOTHER bundle ("rogue") that tries to
  // hold it without being on the allow-list. This exercises the gap-2
  // wiring: the lint reads the allow-list from the manifest, not from a
  // JS constant.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { ...GATEWAY, holdsCredential: ["VAULT_KEK_SOURCE"] },
        { name: "rogue", tier: "cluster", workerdServiceName: "rogue", host: GATEWAY.name },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: GATEWAY_WORKER, bindings: [] },
        { name: "rogue", bindings: [{ name: "VAULT_KEK_SOURCE", text: "keychain://leaked" }], globalOutbound: NO_NETWORK.name },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Inv 2/);
    assert.match(r.stderr, /VAULT_KEK_SOURCE/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 2 (gap 2) — credential allow-list sourced from manifest holdsCredential", () => {
  // Positive: when the bundle DOES declare the binding in holdsCredential,
  // the lint passes. This is the legitimate path that the old hardcoded
  // CREDENTIAL_BINDINGS map could only express by JS edit.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ ...GATEWAY, holdsCredential: ["VAULT_KEK_SOURCE", "VAULT_STORE"] }],
    }),
    configCapnp: configCapnp({
      workers: [{
        name: GATEWAY_WORKER,
        bindings: [
          { name: "VAULT_KEK_SOURCE", text: "keychain://test" },
          { name: "VAULT_STORE", durableObjectNamespace: "CredentialVault" },
        ],
        // Inv 12: the VAULT_STORE binding above names class "CredentialVault" —
        // it must resolve to a declared durableObjectNamespaces entry.
        durableObjectNamespaces: [{ className: "CredentialVault" }],
      }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected clean lint, got status=${r.status}\nstderr:${r.stderr}\nstdout:${r.stdout}`);
    assert.match(r.stdout, /1 durableObjectNamespace binding\(s\) checked for Inv 12/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 2 (gap 2) — custom credential binding name is enforceable via manifest", () => {
  // Negative: a NEW credential binding name ("MASTER_SK_SOURCE") can be
  // protected without touching the lint script — declare it in
  // holdsCredential on the legitimate bundle and the lint will reject
  // it on any other bundle. This is the architectural property gap 2
  // unlocks: no more JS-side edits to extend the allow-list.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        GATEWAY,
        { name: "notme-identity", tier: "hypervisor", holdsCredential: ["MASTER_SK_SOURCE"] },
        { name: "thief", tier: "cluster", workerdServiceName: "thief", host: GATEWAY.name },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: GATEWAY_WORKER, bindings: [] },
        { name: "thief", bindings: [{ name: "MASTER_SK_SOURCE", text: "keychain://stolen" }], globalOutbound: NO_NETWORK.name },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Inv 2/);
    assert.match(r.stderr, /MASTER_SK_SOURCE/);
  } finally {
    scenario.cleanup();
  }
});

// The vault's key: the gateway's Worker takes its key source from its host's
// environment, as config.capnp's does, and the host declares the key source
// as the literal env://VAULT_KEK and VAULT_KEK as a secret. The render binds
// VAULT_KEK on the Worker (ADR-0014, ADR-0090 §5, amended 2026-12-20).
const KEY_SOURCE_ENV = { name: "VAULT_KEK_SOURCE", capnp: 'fromEnvironment = "VAULT_KEK_SOURCE"' };
const keyRows = (spec = "env://VAULT_KEK") => [{ name: "VAULT_KEK_SOURCE", value: spec }, { name: "VAULT_KEK", secret: "cloister-kek" }];
const keyed = (holdsCredential, spec) => ({ ...GATEWAY, holdsCredential, env: keyRows(spec) });

// The caller token the vault sends the key helper: config.capnp takes it from
// the environment, and the host declares it as a secret (ADR-0019, amended
// 2026-12-23).
const TOKEN_ENV = { name: "KEK_HELPER_TOKEN", capnp: 'fromEnvironment = "KEK_HELPER_TOKEN"' };
const TOKEN_ROW = { name: "KEK_HELPER_TOKEN", secret: "kek-helper-token" };

test("Inv 2 — the variable the gateway host's key source names is a credential binding, which the host lists", () => {
  const run = (bundles) => {
    const scenario = makeScenario({
      clusterTs: clusterTs({ bundles }),
      configCapnp: configCapnp({ workers: [{ name: GATEWAY_WORKER, bindings: [KEY_SOURCE_ENV, TOKEN_ENV] }] }),
    });
    try {
      return runLint(scenario.workDir, scenario.clusterTsPath);
    } finally {
      scenario.cleanup();
    }
  };
  const listed = run([keyed(["VAULT_KEK_SOURCE", "VAULT_KEK"])]);
  assert.equal(listed.status, 0, `expected clean lint, got status=${listed.status}\nstderr:${listed.stderr}\nstdout:${listed.stdout}`);
  assert.match(listed.stdout, /"VAULT_KEK", the variable "cloister-router"'s VAULT_KEK_SOURCE names, a credential binding "cloister-router" lists, for Inv 2 \(ADR-0014\)/);
  const unlisted = run([keyed(["VAULT_KEK_SOURCE"])]);
  assert.equal(unlisted.status, 1, `expected violation, got status=${unlisted.status}\nstderr:${unlisted.stderr}`);
  assert.match(
    unlisted.stderr,
    /bundle "cloister-router" runs the gateway, and its VAULT_KEK_SOURCE names "VAULT_KEK", the variable the vault reads its key from, which the render binds on its Worker \(ADR-0014, ADR-0090 §5\)\. "VAULT_KEK" is a credential binding: add it to the bundle's holdsCredential list in cluster\.toml \(Inv 2, ADR-0013\)\./,
  );
  // A host that names no key variable is told so. Its key source is one the
  // helper reads, so it declares the caller token the vault sends it too.
  const none = run([
    { ...GATEWAY, holdsCredential: ["VAULT_KEK_SOURCE", "KEK_HELPER_TOKEN"], env: [{ name: "VAULT_KEK_SOURCE", value: "keychain://cloister/kek" }, TOKEN_ROW] },
  ]);
  assert.equal(none.status, 0, `expected clean lint, got status=${none.status}\nstderr:${none.stderr}`);
  assert.match(none.stdout, /no variable named by "cloister-router"'s VAULT_KEK_SOURCE, so no key binding to hold for Inv 2/);
});

test("Inv 2 — the caller token the gateway's host declares for the key helper is a credential binding, which the host lists", () => {
  const run = (bundles) => {
    const scenario = makeScenario({
      clusterTs: clusterTs({ bundles }),
      configCapnp: configCapnp({ workers: [{ name: GATEWAY_WORKER, bindings: [TOKEN_ENV] }] }),
    });
    try {
      return runLint(scenario.workDir, scenario.clusterTsPath);
    } finally {
      scenario.cleanup();
    }
  };
  const listed = run([{ ...GATEWAY, holdsCredential: ["KEK_HELPER_TOKEN"], env: [TOKEN_ROW] }]);
  assert.equal(listed.status, 0, `expected clean lint, got status=${listed.status}\nstderr:${listed.stderr}\nstdout:${listed.stdout}`);
  assert.ok(
    listed.stdout.includes(`KEK_HELPER_TOKEN, the caller token the vault sends the key helper, a credential binding "cloister-router" lists, for Inv 2 (ADR-0019)`),
    listed.stdout,
  );
  const unlisted = run([{ ...GATEWAY, env: [TOKEN_ROW] }]);
  assert.equal(unlisted.status, 1, `expected violation, got status=${unlisted.status}\nstderr:${unlisted.stderr}`);
  assert.ok(
    unlisted.stderr.includes(
      `bundle "cloister-router" runs the gateway and declares KEK_HELPER_TOKEN, the caller token the vault sends the key helper, ` +
        `which the render binds on its Worker (ADR-0019, amended 2026-12-23). KEK_HELPER_TOKEN is a credential binding: add it ` +
        `to the bundle's holdsCredential list in cluster.toml (Inv 2, ADR-0013).`,
    ),
    unlisted.stderr,
  );
  // A host that declares no token binds the empty text, and is told so.
  const none = run([{ ...GATEWAY }]);
  assert.equal(none.status, 0, `expected clean lint, got status=${none.status}\nstderr:${none.stderr}`);
  assert.ok(none.stdout.includes(`no KEK_HELPER_TOKEN row declared by "cloister-router", so no caller token to hold for Inv 2`), none.stdout);
});

test("Inv 2 — once the gateway's host lists the caller token, another bundle's Worker that binds it is refused", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { ...GATEWAY, holdsCredential: ["KEK_HELPER_TOKEN"], env: [TOKEN_ROW] },
        { name: "rogue", tier: "cluster", workerdServiceName: "rogue", host: GATEWAY.name },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: GATEWAY_WORKER, bindings: [TOKEN_ENV] },
        { name: "rogue", bindings: [{ name: "KEK_HELPER_TOKEN", text: "copied" }], globalOutbound: NO_NETWORK.name },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstderr:${r.stderr}`);
    assert.ok(
      r.stderr.includes(`Worker "rogue" (bundle "rogue") has binding "KEK_HELPER_TOKEN" but is not on the credential-binding allow-list (allowed: cloister-router) — Inv 2, ADR-0013`),
      r.stderr,
    );
  } finally {
    scenario.cleanup();
  }
});

test("Inv 2 — once the gateway's host lists its key variable, another bundle's Worker that binds it is refused", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [keyed(["VAULT_KEK_SOURCE", "VAULT_KEK"]), { name: "rogue", tier: "cluster", workerdServiceName: "rogue", host: GATEWAY.name }],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: GATEWAY_WORKER, bindings: [KEY_SOURCE_ENV] },
        { name: "rogue", bindings: [{ name: "VAULT_KEK", text: "copied" }], globalOutbound: NO_NETWORK.name },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Worker "rogue" \(bundle "rogue"\) has binding "VAULT_KEK" but is not on the credential-binding allow-list \(allowed: cloister-router\) — Inv 2, ADR-0013/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 2 — a key source whose variable the vault refuses is refused, though a config rendered before it was declared is there", () => {
  // The config was rendered from a declaration whose key source the vault
  // reads; cluster.toml now declares one it refuses, which renders nothing.
  const scenario = makeScenario({
    clusterTs: clusterTs({ bundles: [keyed(["VAULT_KEK_SOURCE", "VAULT_KEK"], "env://VAULT-KEK")] }),
    renderedFromTs: clusterTs({ bundles: [keyed(["VAULT_KEK_SOURCE", "VAULT_KEK"])] }),
    configCapnp: configCapnp({ workers: [{ name: GATEWAY_WORKER, bindings: [KEY_SOURCE_ENV] }] }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /bundle "cloister-router" declares VAULT_KEK_SOURCE as "env:\/\/VAULT-KEK", a key source the vault reads from the variable it names \(ADR-0014\), and the vault refuses "VAULT-KEK": a name is letters, digits and "_" \(vault\/src\/kek-source\.ts\) \(Inv 2\)/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 3 (gap 1) — tier=hypervisor without hypervisorRationale is rejected", () => {
  // Per math-friend gap 1: tier=hypervisor inherits Inv 1/2/4 exemptions
  // so promotion must be explicitly justified. The fixture builder
  // defaults rationale to a placeholder; explicitly override to "" to
  // trigger the violation.
  const scenario = makeScenario({
    clusterTs: clusterTs({ bundles: [{ ...GATEWAY, hypervisorRationale: "" }] }),
    configCapnp: configCapnp({ workers: [{ name: GATEWAY_WORKER, bindings: [] }] }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Inv 3/);
    assert.match(r.stderr, /hypervisorRationale/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 4 — cluster-tier worker with service binding but no connection is rejected (orphan)", () => {
  // Orphan scenario: the binding's target is a network-egress service —
  // NOT an env row bound to a connection AND NOT an `external` service (which the
  // cloister-b65a20 carve-out would otherwise treat as legitimate). This
  // is the "neither (a) nor (b)" footgun that Inv 4 exists to catch.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        GATEWAY,
        { name: "tool-y", tier: "cluster", workerdServiceName: "tool-y", host: GATEWAY.name },
        { name: "other",  tier: "cluster", workerdServiceName: "" },
      ],
      connections: [], // tool-y → other binding declared in config, and no connection here
    }),
    configCapnp: configCapnp({
      workers: [
        { name: GATEWAY_WORKER, bindings: [] },
        { name: "tool-y", bindings: [{ name: "OTHER_BINDING", service: "other-svc" }], globalOutbound: NO_NETWORK.name },
      ],
      services: [{ name: "other-svc", network: { allow: ["public"] } }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Inv 4/);
    assert.match(r.stderr, /orphan binding/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 4 — cluster-tier worker whose service binding is an env row bound to a connection passes", () => {
  // The binding targets the Worker of the bundle the connection reaches: not
  // an `external` service, so the carve-out does not apply, and the env row
  // bound to the connection is what grants it. Without the connection the
  // same binding, declared by hand, is refused, which is checked first so this
  // test cannot pass through the carve-out. With it, the binding is generated
  // to the target's Worker (ADR-0075 §14), and config.capnp declares none.
  const scenarioFor = (connections, bindings) => makeScenario({
    clusterTs: clusterTs({
      // One workerd, the gateway's, runs both Workers (ADR-0089 §3).
      bundles: [
        GATEWAY,
        { name: "tool-z", tier: "cluster", workerdServiceName: "tool-z", host: GATEWAY.name },
        { name: "other",  tier: "cluster", workerdServiceName: "other", host: GATEWAY.name },
      ],
      connections,
    }),
    configCapnp: configCapnp({
      workers: [
        { name: GATEWAY_WORKER, bindings: [] },
        { name: "tool-z", bindings, globalOutbound: NO_NETWORK.name },
        { name: "other", bindings: [], globalOutbound: NO_NETWORK.name },
      ],
    }),
  });
  const without = scenarioFor([], [{ name: "OTHER_BINDING", service: "other" }]);
  try {
    const r = runLint(without.workDir, without.clusterTsPath);
    assert.equal(r.status, 1, `without the connection the binding is an orphan, got status=${r.status}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Inv 4/);
    assert.match(r.stderr, /OTHER_BINDING/);
  } finally {
    without.cleanup();
  }
  const scenario = scenarioFor([{ from: "tool-z", to: "other", binding: "OTHER_BINDING" }], []);
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected clean lint, got status=${r.status}\nstderr:${r.stderr}\nstdout:${r.stdout}`);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 4 — cluster-tier worker with external-server-backed binding passes (cloister-b65a20)", () => {
  // The cloister-b65a20 carve-out: a service binding whose target has an
  // `external = (...)` entry in config.capnp is legitimate — it
  // terminates at a workerd-declared address, not at another bundle, so no
  // connection is required. Inv 16 (b) still has cluster.toml name it: a
  // binding written by hand is listed in the bundle's holdsCredential. A
  // peer that is an input running in no bundle, as this repository's
  // [inputs.llo] is, is bound the same way, generated onto the host's own
  // Worker (ADR-0075 §17), which here is the gateway's, hypervisor-tier.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [GATEWAY, { name: "tool-w", tier: "cluster", workerdServiceName: "tool-w", host: GATEWAY.name, holdsCredential: ["HELPER"] }],
      connections: [],
      inputs: [{ name: "llo", serviceBinding: "LSP_MCP" }],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: GATEWAY_WORKER, bindings: [] },
        { name: "tool-w", bindings: [{ name: "HELPER", service: "helper" }], globalOutbound: NO_NETWORK.name },
      ],
      services: [{ name: "helper", external: true }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected clean lint, got status=${r.status}\nstderr:${r.stderr}\nstdout:${r.stdout}`);
    assert.match(r.stdout, /1 binding\(s\) of inputs that run in no bundle generated the same way/);
    assert.match(r.stdout, /1 binding\(s\) of cluster-tier Worker\(s\), each of a kind an invariant reads, for Inv 17/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 5 (gap 5) — hypervisor-to-hypervisor service binding without a connection is rejected", () => {
  // Per math-friend ADR-0018 review gap 5: once notme-identity lands as
  // a second hypervisor-tier bundle, hypervisor-to-hypervisor topology
  // must remain in the declared graph. A hypervisor bundle that declares
  // a service binding pointing at another hypervisor bundle without an
  // env row of that name bound to a connection is rejected by Inv 5.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        GATEWAY,
        { name: "router-b", tier: "hypervisor", workerdServiceName: "router-b", host: GATEWAY.name },
      ],
      connections: [], // cloister-router → router-b binding declared in config, and no connection
    }),
    configCapnp: configCapnp({
      // router-b is declared, so the binding names a service workerd can
      // start with; the only gap is the missing connection.
      workers: [
        { name: GATEWAY_WORKER, bindings: [{ name: "PEER_HYPER", service: "router-b" }] },
        { name: "router-b", bindings: [] },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected violation, got status=${r.status}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /Inv 5/);
    assert.match(r.stderr, /hypervisor/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 5 (gap 5) — hypervisor-to-hypervisor with a matching connection passes", () => {
  // Positive case: same shape, but with the connection declared and the
  // env row PEER_HYPER bound to it. This is exactly the topology ADR-0018
  // ships (cloister-router → notme-identity, read as NOTME).
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        GATEWAY,
        { name: "router-b", tier: "hypervisor", workerdServiceName: "router-b", host: GATEWAY.name },
      ],
      connections: [{ from: GATEWAY.name, to: "router-b", binding: "PEER_HYPER" }],
    }),
    configCapnp: configCapnp({
      // The connection's binding is generated, to router-b's Worker, since
      // router-b runs inside the same workerd (ADR-0075 §14): config.capnp
      // declares none, and Inv 5 reads the generated one.
      workers: [
        { name: GATEWAY_WORKER, bindings: [] },
        { name: "router-b", bindings: [] },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected clean lint, got status=${r.status}\nstderr:${r.stderr}\nstdout:${r.stdout}`);
    assert.match(r.stdout, /1 connection binding\(s\) generated onto a Worker/);
    assert.match(r.stdout, /1 edge\(s\) inside "cloister-router"'s workerd/);
  } finally {
    scenario.cleanup();
  }
});

test("hypervisor bundle is exempt from Inv 1 (globalOutbound to internet OK)", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{
        name: "cloister-router",
        tier: "hypervisor",
        workerdServiceName: "cloister",
      }],
    }),
    configCapnp: configCapnp({
      workers: [{
        name: "cloister",
        bindings: [],
        globalOutbound: "internet",
      }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `hypervisor should bypass Inv 1; got: ${r.stderr}`);
  } finally {
    scenario.cleanup();
  }
});

test("workerdServiceName join key — Worker without matching bundle warns + treats as cluster", () => {
  // Per math-friend gap 3: the workerdServiceName field replaces the
  // hand-edited alias map. A workerd service that has no matching
  // bundle declaration is treated as cluster-tier (strict default)
  // AND surfaces a warning, so the alias-miss case can't silently
  // mis-classify a hypervisor bundle as something else.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{
        name: "cloister-router",
        tier: "hypervisor",
        workerdServiceName: "cloister", // service "orphan" is NOT mapped
      }],
    }),
    configCapnp: configCapnp({
      // No bundle names "orphan", so the render writes nothing onto it.
      workers: [
        { name: GATEWAY_WORKER, bindings: [] },
        { name: "orphan", bindings: [], globalOutbound: "internet", marked: false },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    // The orphan service should be flagged by Inv 1 (cluster default
    // + internet egress) — this confirms the strict-default semantics.
    assert.equal(r.status, 1, `expected violation due to strict cluster default; got status=${r.status}\nstderr:${r.stderr}`);
    assert.match(r.stderr, /no matching bundle/);
    assert.match(r.stderr, /Inv 1/);
  } finally {
    scenario.cleanup();
  }
});

test("regression — the live cloister manifests pass the lint", () => {
  // The script imports the real src/generated/cluster.ts (post-ADR-0025).
  const r = spawnSync(process.execPath, [LINT_SCRIPT], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `live manifests should lint clean; stderr:\n${r.stderr}\nstdout:\n${r.stdout}`);
  assert.match(r.stdout, /clean ✓/);
});

// ── cloister-cf519b regression: lint reads cluster.ts, not cluster.capnp ──

test("cloister-cf519b — lint detects a cluster.ts violation even when no cluster.capnp exists at all", () => {
  // The skeptic-flagged scenario: cluster.toml + cluster.ts have a
  // violation, but lint was reading the stale cluster.capnp. Pre-fix,
  // this test would have failed with exit 2 (toolchain error — capnp
  // eval would fail on a missing source). Post-fix, the lint loads
  // cluster.ts and detects the violation (exit 1).
  //
  // makeScenario writes cluster.ts but NO cluster.capnp; the violation
  // is a cluster-tier bundle with a non-empty holdsCredential (Inv 2 —
  // the credential allow-list is built from manifest holdsCredential,
  // but a cluster-tier bundle holding any credential is itself the
  // ADR-0013 violation we're catching via Inv 2 + the workerd binding
  // shape it forces).
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        // legitimate vault holder
        { ...GATEWAY, holdsCredential: ["MASTER_SK_SOURCE"] },
        // a cluster-tier bundle that should NOT hold the credential
        { name: "rogue-tool", tier: "cluster", workerdServiceName: "rogue-tool", host: GATEWAY.name },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: GATEWAY_WORKER, bindings: [] },
        { name: "rogue-tool", bindings: [{ name: "MASTER_SK_SOURCE", text: "keychain://leaked" }], globalOutbound: NO_NETWORK.name },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    // Must be a violation (exit 1), NOT a toolchain error (exit 2).
    // Exit 2 would mean the lint tried to read cluster.capnp and
    // failed — which is exactly what cf519b was filed to prevent.
    assert.equal(
      r.status, 1,
      `lint must detect the violation via cluster.ts (exit 1); ` +
        `exit 2 would mean it tried to read cluster.capnp\n` +
        `status=${r.status}\nstderr:\n${r.stderr}\nstdout:\n${r.stdout}`,
    );
    assert.match(r.stderr, /Inv 2/);
    assert.match(r.stderr, /MASTER_SK_SOURCE/);
  } finally {
    scenario.cleanup();
  }
});

// ── Invariant 6 — ADR-0030 §A5 tenancy / workerd-boundary property ──────
//
// Per cloister-104199 (lint-1). These tests pin the contract added on
// top of the existing 5 ADR-0013 invariants. Skip-by-construction for
// pre-ADR-0030 cluster.toml (no inputs declared).

test("Inv 6 — clusters with no inputs trivially pass (back-compat)", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      connections: [],
      inputs: [], // explicit empty
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected pass; got: ${r.stderr}`);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — an input whose host is no declared bundle fails", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      inputs: [{ name: "ghost", host: "phantom-bundle" }],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Inv 6/);
    assert.match(r.stderr, /\[inputs\.ghost\.tenancy\] host = "phantom-bundle", which is not a declared bundle \(declared: cloister-router\)/);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — an input that names no host runs in the bundle of its name", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "mache", tier: "cluster" },
      ],
      inputs: [{ name: "mache" }], // no host → the bundle named "mache"
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected pass; got: ${r.stderr}`);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — an input with no host and no bundle of its name runs outside the cluster, and the gateway does not take it", () => {
  // Until ADR-0089 §5's amendment (2026-12-08) such an input was placed on the
  // first hypervisor-tier bundle declared, and Inv 6 then exempted it from the
  // tier rule it would have broken. It runs in no bundle: it is reached by a
  // connection or a URL, and the tier rule has nothing to read.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      inputs: [{ name: "llo" }],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected pass; got: ${r.stderr}`);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — trustedTier=true on an input that runs in no bundle is rejected", () => {
  // The tier is its host's. An input with none has no tier to be trusted
  // with, and a hypervisor-tier gateway in the cluster lends it none.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      inputs: [{ name: "llo", trustedTier: true }],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /input "llo" declares tenancy\.trustedTier=true but runs in no bundle of the cluster \(no tenancy\.host, and no bundle named "llo"\)/);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — a retired tenancy key with a value is refused by name", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      inputs: [
        { name: "notme", workerdId: "cloister-router", trustedTier: true },
        { name: "signet", sharesWorkerdWith: ["notme"] },
      ],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /\[inputs\.notme\.tenancy\] sets workerdId, which is retired.*Write host = "cloister-router"/);
    assert.match(r.stderr, /\[inputs\.signet\.tenancy\] sets sharesWorkerdWith, which is retired\. Write sharesHostWith = \["notme"\]/);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — trustedTier=true on non-hypervisor bundle is rejected", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "mache", tier: "cluster" },
      ],
      inputs: [{ name: "evil", host: "mache", trustedTier: true }],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Inv 6/);
    assert.match(r.stderr, /trustedTier=true/);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — a host that is a hypervisor-tier bundle without trustedTier is rejected", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      // host = "cloister-router" (hypervisor) but trustedTier not declared
      inputs: [{ name: "sneaky", host: "cloister-router" }],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Inv 6/);
    assert.match(r.stderr, /input "sneaky" runs in "cloister-router" \(a hypervisor-tier bundle\) but tenancy\.trustedTier is not true/);
    assert.match(r.stderr, /Its host is declared \(tenancy\.host\)/);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — trustedTier=true on hypervisor bundle passes", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      inputs: [{ name: "notme", host: "cloister-router", trustedTier: true }],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected pass; got: ${r.stderr}`);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — sharesHostWith naming no input is rejected", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      inputs: [
        { name: "a", host: "cloister-router", trustedTier: true, sharesHostWith: ["b"] },
        // input "b" never declared
      ],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Inv 6/);
    assert.match(r.stderr, /\[inputs\.a\.tenancy\] sharesHostWith names "b", which is not an input \(declared: a\)/);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — sharesHostWith naming an input that runs in another bundle is rejected", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "side-workerd", tier: "cluster" },
      ],
      inputs: [
        { name: "a", host: "cloister-router", trustedTier: true, sharesHostWith: ["b"] },
        { name: "b", host: "side-workerd" }, // runs elsewhere than a says
      ],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Inv 6/);
    assert.match(r.stderr, /sharesHostWith names "b", but "a" runs in "cloister-router" and "b" runs in "side-workerd"/);
  } finally { scenario.cleanup(); }
});

test("Inv 6 (cloister-93132f / C2) — sharesHostWith places nothing, so it cannot carry a cluster-tier input into a hypervisor host", () => {
  // Adversarial cycle 2026-06-22 caught: an operator declared
  // `sharesWorkerdWith=["notme"]` (notme on the hypervisor bundle) with no
  // workerdId and no trustedTier, and the input was placed where notme was,
  // past the tier check. The check was then made to fire however the host
  // was resolved. Since ADR-0089 §5's amendment (2026-12-08) nothing is
  // resolved through a co-tenant: sharesHostWith is a claim about the host
  // each input declares, held to it, and it places no input anywhere.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      inputs: [
        { name: "notme", host: "cloister-router", trustedTier: true },
        // The attack: evil-tool wants in to the trusted host without
        // declaring a host or trustedTier, and names notme to ride along.
        { name: "evil-tool", sharesHostWith: ["notme"], trustedTier: false },
      ],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Inv 6/);
    assert.match(r.stderr, /\[inputs\.evil-tool\.tenancy\] sharesHostWith names "notme", but "evil-tool" runs in no bundle of the cluster and "notme" runs in "cloister-router"/);
    // And the input was placed nowhere: no tier rule fired for it.
    assert.doesNotMatch(r.stderr, /input "evil-tool" runs in/);
  } finally { scenario.cleanup(); }
});

test("Inv 6 — sharesHostWith naming an input with the same host passes", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
      inputs: [
        { name: "notme", host: "cloister-router", trustedTier: true, sharesHostWith: ["identity-bridge"] },
        { name: "identity-bridge", host: "cloister-router", trustedTier: true },
      ],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected pass; got: ${r.stderr}`);
  } finally { scenario.cleanup(); }
});

test("cloister-cf519b — lint exits 2 with helpful error when cluster.ts is missing", () => {
  // Negative: confirm the missing-cluster.ts path produces a clear
  // toolchain error (exit 2), not a silent pass. Operators should see
  // an actionable message pointing at `task cluster:ts`.
  const scenario = makeScenario({
    clusterTs: "", // ignored — omitClusterTs takes precedence
    omitClusterTs: true,
    configCapnp: configCapnp({
      workers: [{ name: "anything", bindings: [] }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 2, `missing cluster.ts should be a toolchain error (exit 2); got ${r.status}`);
    assert.match(r.stderr, /cluster source not found/);
    assert.match(r.stderr, /`task cluster:ts`/);
  } finally {
    scenario.cleanup();
  }
});

// ── ADR-0034 / cloister-ce936e: Inv 7 tenantDispatch ↔ workerd alignment ──

test("Inv 7 — no tenantDispatch route → no-op (back-compat for single-tenant)", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
      ],
      // No routes; pre-ADR-0034 single-tenant shape.
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [] }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `pre-ADR-0034 single-tenant should pass; stderr:\n${r.stderr}`);
    assert.match(r.stdout, /0 tenantDispatch route\(s\)/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 7 — tenantDispatch row whose binding names no env row bound to a connection is rejected", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
      ],
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE_ORPHAN" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [] }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, "orphan tenant-dispatch binding should fail");
    assert.match(r.stderr, /Inv 7/);
    assert.match(r.stderr, /T_ALICE_ORPHAN/);
    assert.match(r.stderr, /does not resolve to any/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 7 — tenantDispatch row whose bundle an input runs in is accepted", () => {
  // alice's binding is an env row bound to a connection to a bundle named
  // "alice", and an input of another name declares tenancy.host = "alice"
  // (a declared bundle, per Inv 6). The chain is well-formed: the row is
  // named for the bundle it reaches, and an input runs there.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "alice",           tier: "cluster" },
      ],
      connections: [
        { from: "cloister-router", to: "alice", binding: "T_ALICE" },
      ],
      inputs: [
        { name: "alice-mcp", host: "alice", trustedTier: false },
      ],
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: "cloister", bindings: [] }, // T_ALICE is generated from the gateway's connection (ADR-0075 §14)
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `well-formed tenant-dispatch chain should pass; stderr:\n${r.stderr}`);
    assert.match(r.stdout, /1 tenantDispatch route\(s\)/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 7 — a tenant row named for another bundle than the one it reaches is rejected", () => {
  // Operator binds alice's binding to a connection to bundle "bob", but the
  // dispatch row says binding T_ALICE for tenant "alice". An input runs in
  // "bob"; the row is named "alice", not for the bundle it reaches.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "bob",             tier: "cluster" },
      ],
      connections: [
        { from: "cloister-router", to: "bob", binding: "T_ALICE" },
      ],
      inputs: [
        // An input runs in "bob".
        { name: "bob", host: "bob", trustedTier: false },
      ],
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: "cloister", bindings: [] },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, "a row named for another bundle should fail");
    assert.match(r.stderr, /Inv 7/);
    assert.match(r.stderr, /tenantDispatch row "alice" routes to bundle "bob" \(via binding "T_ALICE"\), and a tenant row is named for the bundle it reaches \(inputs in "bob": bob\)\. Rename the row "bob", bind it to a connection to a bundle named "alice", or have "bob" run an instance for each tenant \(perTenant = true, ADR-0075 §20\) — Inv 7/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 7 — a tenant row whose bundle runs an instance for each tenant is accepted when an input runs there, and rejected when none does (ADR-0075 §20)", () => {
  for (const [host, status] of [["store", 0], ["other", 1]]) {
    const scenario = makeScenario({
      clusterTs: clusterTs({
        bundles: [
          { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
          { name: "store",           tier: "cluster", perTenant: true },
          { name: "other",           tier: "cluster" },
        ],
        connections: [
          { from: "cloister-router", to: "store", binding: "T_ALICE" },
        ],
        inputs: [
          { name: "tool", host, trustedTier: false },
        ],
        routes: [
          {
            path: "/",
            kind: {
              tenantDispatch: {
                tenants: [
                  { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
                ],
              },
            },
          },
        ],
      }),
      configCapnp: configCapnp({
        workers: [
          { name: "cloister", bindings: [] },
        ],
      }),
    });
    try {
      const r = runLint(scenario.workDir, scenario.clusterTsPath);
      assert.equal(r.status, status, r.stderr);
      if (status === 0) continue;
      assert.match(r.stderr, /tenantDispatch row "alice" routes to bundle "store" \(via binding "T_ALICE"\), and no input runs there\. A tenant's input runs in its bundle: set tenancy\.host = "store" on it, or name the input "store" \(ADR-0089 §5\) — Inv 7/);
    } finally {
      scenario.cleanup();
    }
  }
});

test("Inv 7 — a tenant row whose bundle no input runs in is rejected", () => {
  // The row is named for the bundle it reaches, but the cluster's one input
  // names no host and has no bundle of its name: it runs outside the
  // cluster, and no tenant runs in "alice".
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "alice",           tier: "cluster" },
      ],
      connections: [
        { from: "cloister-router", to: "alice", binding: "T_ALICE" },
      ],
      inputs: [{ name: "elsewhere" }],
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [] }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, "a tenant row with no input in its bundle should fail");
    assert.match(r.stderr, /tenantDispatch row "alice" routes to bundle "alice" \(via binding "T_ALICE"\), and no input runs there\. A tenant's input runs in its bundle: set tenancy\.host = "alice" on it, or name the input "alice"/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 7 — empty inputs[] skips alignment check (recipe demos without full inputs)", () => {
  // recipes/multi-tenant-smoke/ demonstrates the routing primitive
  // without declaring inputs — Inv 7 should be lenient here so the
  // recipe lints clean.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "alice-bundle",    tier: "cluster" },
      ],
      connections: [
        { from: "cloister-router", to: "alice-bundle", binding: "T_ALICE" },
      ],
      // inputs: [] — recipe shape
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: "cloister", bindings: [] }, // T_ALICE is generated from the gateway's connection (ADR-0075 §14)
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `recipe-shape (no inputs) should pass Inv 7; stderr:\n${r.stderr}`);
  } finally {
    scenario.cleanup();
  }
});

// ── ADR-0034 / cloister-cedcf3: Inv 8 perTenant ↔ tenantDispatch ────────

test("Inv 8 — no perTenant bundles → no-op (back-compat for pre-cedcf3 deployments)", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
      ],
      // No perTenant bundles; pre-cedcf3 shape.
    }),
    configCapnp: configCapnp({
      workers: [{ name: "cloister", bindings: [] }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `pre-cedcf3 deployment should pass; stderr:\n${r.stderr}`);
    assert.match(r.stdout, /0 perTenant bundle\(s\)/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 8 — perTenant=true bundle WITHOUT any tenantDispatch route is rejected", () => {
  // Operator declared `perTenant=true` but no [[routes]] kind="tenantDispatch"
  // exists. The perTenant flag is operationally meaningless without a
  // routing layer — lint surfaces the typo / forgotten-route case.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "rosary",          tier: "cluster", perTenant: true },
      ],
      // No tenantDispatch route — the gap Inv 8 catches.
    }),
    configCapnp: configCapnp({
      workers: [
        { name: "cloister", bindings: [] },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, "perTenant without tenantDispatch should fail");
    assert.match(r.stderr, /Inv 8/);
    assert.match(r.stderr, /perTenant = true/);
    assert.match(r.stderr, /rosary/);
    assert.match(r.stderr, /NO tenantDispatch route/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 8 — perTenant=true bundle WITH a tenantDispatch route is accepted", () => {
  // Well-formed: operator declared perTenant=true AND a tenantDispatch
  // route exists. Phase 2 of cedcf3 will add the stricter check that
  // at least one row binds to this bundle; today existence is enough.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "rosary",          tier: "cluster", perTenant: true },
      ],
      connections: [
        { from: "cloister-router", to: "rosary", binding: "T_ROSARY" },
      ],
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ROSARY" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: "cloister", bindings: [] }, // T_ROSARY is generated from the gateway's connection (ADR-0075 §14)
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `well-formed perTenant+tenantDispatch should pass; stderr:\n${r.stderr}`);
    assert.match(r.stdout, /1 perTenant bundle\(s\)/);
  } finally {
    scenario.cleanup();
  }
});

// ── ADR-0034 / cloister-cedcf3: Inv 9 perTenant ↔ tenantDispatch binding chain ──

test("Inv 9 — perTenant bundle with NO incoming connection bound to any tenantDispatch binding is rejected", () => {
  // Operator declared perTenant + tenantDispatch, but the
  // tenantDispatch row's binding is bound to a connection to a DIFFERENT
  // bundle than the perTenant one. Inv 8 passes (route exists); Inv 9
  // catches the wrong-route case.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "rosary",          tier: "cluster", perTenant: true },
        { name: "other",           tier: "cluster" }, // not perTenant
      ],
      connections: [
        // The connection goes to OTHER, not rosary — broken chain.
        { from: "cloister-router", to: "other", binding: "T_ALICE" },
      ],
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        // "other" names no Worker, so the config declares none for it: the
        // render refuses a Worker whose bindings it marks and no bundle names.
        { name: "cloister", bindings: [] },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, "perTenant bundle with no matching dispatch connection should fail");
    assert.match(r.stderr, /Inv 9/);
    assert.match(r.stderr, /rosary/);
    assert.match(r.stderr, /is the target of no connection bound to an env row named by a tenantDispatch row's binding/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 9 — perTenant bundle WITH a connection bound to an env row tenantDispatch names is accepted", () => {
  // Well-formed chain:
  //   tenantDispatch row.binding "T_ROSARY"
  //     ↔ env row "T_ROSARY" on cloister-router, bound to connection "t-rosary"
  //       ↔ that connection's target, perTenant bundle "rosary"
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "rosary",          tier: "cluster", perTenant: true },
      ],
      connections: [
        { from: "cloister-router", to: "rosary", binding: "T_ROSARY" },
      ],
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ROSARY" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: "cloister", bindings: [] }, // T_ROSARY is generated from the gateway's connection (ADR-0075 §14)
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `well-formed chain should pass Inv 9; stderr:\n${r.stderr}`);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 9 — multiple tenantDispatch rows all sharing the same binding to a perTenant bundle is accepted", () => {
  // Operator deploys per-tenant rsry; alice + bob + carol all dispatch
  // to the same binding T_ROSARY (which gets emitted as per-tenant
  // instances by emit-compose Phase 2). Inv 9 checks at-least-one-match
  // semantics, so this aggregated shape is fine.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "rosary",          tier: "cluster", perTenant: true },
      ],
      connections: [
        { from: "cloister-router", to: "rosary", binding: "T_ROSARY" },
      ],
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ROSARY" },
                { name: "bob",   mode: "sni", matchValue: "bob.example",   binding: "T_ROSARY" },
                { name: "carol", mode: "sni", matchValue: "carol.example", binding: "T_ROSARY" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: "cloister", bindings: [] }, // T_ROSARY is generated from the gateway's connection (ADR-0075 §14)
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `multi-tenant dispatching to same perTenant bundle should pass; stderr:\n${r.stderr}`);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 9 — perTenant bundle with NO incoming connections at all is rejected with clear message", () => {
  // Edge case: operator declared perTenant=true but forgot the connection
  // entirely. Without one, the bundle is unreachable from cloister-
  // router. Inv 4 may also flag, but Inv 9 makes the perTenant-specific
  // failure path explicit.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "rosary",          tier: "cluster", perTenant: true },
      ],
      // No connections at all.
      routes: [
        {
          path: "/",
          kind: {
            tenantDispatch: {
              tenants: [
                { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ROSARY" },
              ],
            },
          },
        },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        { name: "cloister", bindings: [] },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, "perTenant bundle with no connections should fail Inv 9");
    assert.match(r.stderr, /Inv 9/);
    assert.match(r.stderr, /env rows bound to connections to this bundle: \[\(none\)\]/); // empty incoming list rendered
  } finally {
    scenario.cleanup();
  }
});

test("Inv 8 — MULTIPLE perTenant bundles all flagged when no tenantDispatch route", () => {
  // If 3 bundles declare perTenant=true and no tenantDispatch route
  // exists, lint emits 3 violations (one per bundle) — operator sees
  // the full set, not just the first.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "rosary",          tier: "cluster", perTenant: true },
        { name: "mache",           tier: "cluster", perTenant: true },
        { name: "llo",             tier: "cluster", perTenant: true },
      ],
    }),
    configCapnp: configCapnp({
      workers: [
        // The three name no Worker, so the config declares none for them.
        { name: "cloister", bindings: [] },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, "3 perTenant bundles with no dispatch route should fail");
    assert.match(r.stderr, /rosary/);
    assert.match(r.stderr, /mache/);
    assert.match(r.stderr, /llo/);
  } finally {
    scenario.cleanup();
  }
});

// ── Inv 13 (ADR-0048): executionMode declared, and implementable ──────────

const INV13_CONFIG = {
  workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
};

test("Inv 13 — an external bundle with NO executionMode is a violation (fail, not warn)", () => {
  // cloister-54b834. Four of five shipped bundles left this ambient, and it was
  // not merely undocumented: emit-host-launch-plan REQUIRES microvm|process and
  // throws otherwise, so `task runtime:plan` could not emit for any of them and
  // nothing said so until someone tried. Fail-level because there is no
  // legitimate in-between — "unstated" is the answer being kept out of the
  // manifest, not a third mode.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "svc", tier: "cluster", image: "svc:1", executionMode: "" },
      ],
    }),
    configCapnp: configCapnp(INV13_CONFIG),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.notEqual(r.status, 0, "a missing executionMode must FAIL");
    assert.match(r.stderr, /Inv 13/);
    assert.match(r.stderr, /declares no executionMode/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 13 — an executionMode the host runtime does not implement is a violation", () => {
  // The runtime "selects exactly and never substitutes a weaker backend", so an
  // unimplemented mode must not silently degrade to process.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "svc", tier: "cluster", image: "svc:1", executionMode: "gvisor" },
      ],
    }),
    configCapnp: configCapnp(INV13_CONFIG),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.notEqual(r.status, 0, "an unknown executionMode must FAIL");
    assert.match(r.stderr, /executionMode "gvisor"/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 13 — both implemented modes are accepted", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister", executionMode: "process" },
        { name: "vm", tier: "cluster", image: "vm:1", executionMode: "microvm" },
        { name: "proc", tier: "cluster", image: "proc:1", executionMode: "process" },
      ],
    }),
    configCapnp: configCapnp(INV13_CONFIG),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.doesNotMatch(r.stderr, /Inv 13/, `both modes must pass:\n${r.stderr}`);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 13 — the SHIPPED tree declares an executionMode on every external bundle", async () => {
  // The rail must hold against the real manifest, not only fixtures — otherwise
  // it could be enforcing a shape nothing conforms to.
  const { cluster } = await import(pathToFileURL(resolve(REPO_ROOT, "src/generated/cluster.ts")).href);
  const external = (cluster.bundles ?? []).filter((b) => "external" in b.kind);
  assert.ok(external.length >= 4, `sanity: expected several external bundles, got ${external.length}`);
  const undeclared = external
    .filter((b) => !["microvm", "process"].includes(b.kind.external.executionMode))
    .map((b) => b.name);
  assert.deepEqual(undeclared, [], `these ship without a usable executionMode: ${undeclared}`);
});

// ── Inv 10 (ADR-0038): bundle image derivable from packages[].oci ─────────

const INV10_CONFIG = {
  workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }],
};

test("Inv 10 — image-less external bundle with no derivable oci → warn (non-fatal)", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "mache", tier: "cluster", image: "" },
      ],
    }),
    configCapnp: configCapnp(INV10_CONFIG),
  });
  try {
    // Nonexistent lockfile → empty oci map → not derivable.
    const r = runLint(scenario.workDir, scenario.clusterTsPath, resolve(scenario.workDir, "no-such.lock.toml"));
    assert.equal(r.status, 0, `Inv 10 is warn-level (non-fatal); got ${r.status}\n${r.stderr}`);
    assert.match(r.stderr, /Inv 10/);
    assert.match(r.stderr, /has no image/);
    assert.match(r.stderr, /"mache"/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 10 — image-less external bundle with a linked input's oci is clean (derivable)", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "mache", tier: "cluster", image: "" },
      ],
      inputs: [{ name: "mache" }], // no host → runs in the bundle named "mache"
    }),
    configCapnp: configCapnp(INV10_CONFIG),
  });
  try {
    const lockfile = resolve(scenario.workDir, "cluster.lock.toml");
    writeFileSync(lockfile,
      'schema = "cloister/lockfile/v2"\ncluster = "test"\nversion = "0.0.1"\n' +
      '[inputs.mache]\nref = "github://test/mache@main"\nresolved = "0.13.0"\n' +
      'sha256 = "sha256:aa"\nfetchedFrom = "file:///x"\nsigner = ""\nbytes = 10\n' +
      '[inputs.mache.oci]\nidentifier = "ghcr.io/agentic-research/mache"\nversion = "0.13.0"\nunresolved = "unauthorized"\n',
    );
    const r = runLint(scenario.workDir, scenario.clusterTsPath, lockfile);
    assert.equal(r.status, 0, `expected clean; got ${r.status}\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /Inv 10/, "an oci-derivable bundle must not warn");
  } finally {
    scenario.cleanup();
  }
});

test("Inv 10 — a hand-set image that DISAGREES with the input's resolved oci warns", () => {
  // cloister-cb735c. Setting `image` used to `continue` past the invariant, so
  // hand-setting the field was what turned the check off — and the one bundle
  // that restated an image was the only one nothing verified. Measured on the
  // real tree: rosary carried "rosary:0.7.0" while the lockfile had resolved
  // ghcr.io/agentic-research/rosary:0.8.1 to a digest and upstream was 0.10.0.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "rosary", tier: "cluster", image: "rosary:0.7.0" },
      ],
      inputs: [{ name: "rosary" }],
    }),
    configCapnp: configCapnp(INV10_CONFIG),
  });
  try {
    const lockfile = resolve(scenario.workDir, "cluster.lock.toml");
    writeFileSync(lockfile,
      'schema = "cloister/lockfile/v2"\ncluster = "test"\nversion = "0.0.1"\n' +
      '[inputs.rosary]\nref = "github://test/rosary@main"\nresolved = "0.8.1"\n' +
      'sha256 = "sha256:aa"\nfetchedFrom = "file:///x"\nsigner = ""\nbytes = 10\n' +
      '[inputs.rosary.oci]\nidentifier = "ghcr.io/agentic-research/rosary"\nversion = "0.8.1"\nunresolved = "unauthorized"\n',
    );
    const r = runLint(scenario.workDir, scenario.clusterTsPath, lockfile);
    assert.equal(r.status, 0, `Inv 10 stays warn-level; got ${r.status}\n${r.stderr}`);
    assert.match(r.stderr, /Inv 10/);
    assert.match(r.stderr, /hand-sets image "rosary:0\.7\.0"/);
    assert.match(r.stderr, /ghcr\.io\/agentic-research\/rosary:0\.8\.1/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 10 — a hand-set image that AGREES with the resolved oci is clean", () => {
  // The check must be about disagreement, not about the field being present.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "rosary", tier: "cluster", image: "ghcr.io/agentic-research/rosary:0.8.1" },
      ],
      inputs: [{ name: "rosary" }],
    }),
    configCapnp: configCapnp(INV10_CONFIG),
  });
  try {
    const lockfile = resolve(scenario.workDir, "cluster.lock.toml");
    writeFileSync(lockfile,
      'schema = "cloister/lockfile/v2"\ncluster = "test"\nversion = "0.0.1"\n' +
      '[inputs.rosary]\nref = "github://test/rosary@main"\nresolved = "0.8.1"\n' +
      'sha256 = "sha256:aa"\nfetchedFrom = "file:///x"\nsigner = ""\nbytes = 10\n' +
      '[inputs.rosary.oci]\nidentifier = "ghcr.io/agentic-research/rosary"\nversion = "0.8.1"\nunresolved = "unauthorized"\n',
    );
    const r = runLint(scenario.workDir, scenario.clusterTsPath, lockfile);
    assert.equal(r.status, 0, `expected clean; got ${r.status}\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /Inv 10/, "an agreeing image must not warn");
  } finally {
    scenario.cleanup();
  }
});

test("Inv 10 — a ROUTER's own image is not compared against the inputs it routes", () => {
  // The false positive the first draft produced. Colocation means "this bundle
  // ROUTES this input", not "this bundle IS this input's container". A router
  // legitimately hand-sets its own locally-built image while hosting inputs
  // whose oci resolves to something else entirely; demanding they match would
  // force cloister's router to claim ley-line-open's image.
  //
  // The discriminator is the convention mache and rosary both follow: a bundle
  // that IS an input's container carries that input's NAME.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "some-router", tier: "cluster", image: "cloister:0.1.0" },
      ],
      inputs: [{ name: "llo", host: "some-router" }],
    }),
    configCapnp: configCapnp(INV10_CONFIG),
  });
  try {
    const lockfile = resolve(scenario.workDir, "cluster.lock.toml");
    writeFileSync(lockfile,
      'schema = "cloister/lockfile/v2"\ncluster = "test"\nversion = "0.0.1"\n' +
      '[inputs.llo]\nref = "github://test/llo@main"\nresolved = "v0.13.0"\n' +
      'sha256 = "sha256:aa"\nfetchedFrom = "file:///x"\nsigner = ""\nbytes = 10\n' +
      '[inputs.llo.oci]\nidentifier = "ghcr.io/agentic-research/ley-line-open"\nversion = "v0.13.0"\nunresolved = "unauthorized"\n',
    );
    const r = runLint(scenario.workDir, scenario.clusterTsPath, lockfile);
    assert.equal(r.status, 0, `expected clean; got ${r.status}\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /hand-sets image/, "a router must not be asked to claim a routed input's image");
  } finally {
    scenario.cleanup();
  }
});

test("Inv 10 — an image-less gateway takes no image from an input that runs outside the cluster", () => {
  // Until ADR-0089 §5's amendment (2026-12-08) an input with no host and no
  // bundle of its name was placed on the first hypervisor-tier bundle, and
  // that bundle then ran the input's image: here, the gateway would have run
  // mache's. The input runs in no bundle, so it lends none an image.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister", image: "" },
      ],
      inputs: [{ name: "mache" }],
    }),
    configCapnp: configCapnp(INV10_CONFIG),
  });
  try {
    const lockfile = resolve(scenario.workDir, "cluster.lock.toml");
    writeFileSync(lockfile,
      'schema = "cloister/lockfile/v2"\ncluster = "test"\nversion = "0.0.1"\n' +
      '[inputs.mache]\nref = "github://test/mache@main"\nresolved = "0.13.0"\n' +
      'sha256 = "sha256:aa"\nfetchedFrom = "file:///x"\nsigner = ""\nbytes = 10\n' +
      '[inputs.mache.oci]\nidentifier = "ghcr.io/agentic-research/mache"\nversion = "0.13.0"\nunresolved = "unauthorized"\n',
    );
    const r = runLint(scenario.workDir, scenario.clusterTsPath, lockfile);
    assert.equal(r.status, 0, `Inv 10 is warn-level (non-fatal); got ${r.status}\n${r.stderr}`);
    assert.match(r.stderr, /bundle "cloister-router" \(external\) has no image — no operator ext\.image and no packages\[\]\.oci from an input that runs in it \(none\)/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 10 — inputs that run in one image-less bundle and name two images derive neither", () => {
  // A bundle runs one image. Two inputs that name different ones used to
  // derive the first declared, so reordering inputs changed what ran.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "tools", tier: "cluster", image: "" },
      ],
      inputs: [{ name: "mache", host: "tools" }, { name: "rosary", host: "tools" }],
    }),
    configCapnp: configCapnp(INV10_CONFIG),
  });
  try {
    const lockfile = resolve(scenario.workDir, "cluster.lock.toml");
    const input = (name, version) =>
      `[inputs.${name}]\nref = "github://test/${name}@main"\nresolved = "${version}"\n` +
      `sha256 = "sha256:aa"\nfetchedFrom = "file:///x"\nsigner = ""\nbytes = 10\n` +
      `[inputs.${name}.oci]\nidentifier = "ghcr.io/agentic-research/${name}"\nversion = "${version}"\nunresolved = "unauthorized"\n`;
    writeFileSync(lockfile,
      'schema = "cloister/lockfile/v2"\ncluster = "test"\nversion = "0.0.1"\n' +
      input("mache", "0.13.0") + input("rosary", "0.8.1"),
    );
    const r = runLint(scenario.workDir, scenario.clusterTsPath, lockfile);
    assert.equal(r.status, 0, `Inv 10 is warn-level (non-fatal); got ${r.status}\n${r.stderr}`);
    assert.match(
      r.stderr,
      /bundle "tools" \(external\) has no image — no operator ext\.image, and the inputs that run in it name 2 images \(mache: ghcr\.io\/agentic-research\/mache:0\.13\.0; rosary: ghcr\.io\/agentic-research\/rosary:0\.8\.1\)\. A bundle runs one image/,
    );
  } finally {
    scenario.cleanup();
  }
});

test("Inv 10 — a lockfile it cannot read is a warning that says why, never a failure", () => {
  // Two producers naming one bundle is refused by the one reading of the lock
  // (readLock). The lint stays warn-level about it, but says so,
  // rather than reporting every image as underivable with no reason given.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "dolt", tier: "cluster", image: "" },
      ],
    }),
    configCapnp: configCapnp(INV10_CONFIG),
  });
  try {
    const lockfile = resolve(scenario.workDir, "cluster.lock.toml");
    writeFileSync(lockfile,
      'schema = "cloister/lockfile/v2"\ncluster = "test"\nversion = "0.0.1"\n' +
      `[[inputs.a.ociBundles]]\nbundle = "dolt"\nidentifier = "ghcr.io/x/dolt"\ndigest = "sha256:${"a".repeat(64)}"\n` +
      `[[inputs.b.ociBundles]]\nbundle = "dolt"\nidentifier = "ghcr.io/y/dolt"\ndigest = "sha256:${"b".repeat(64)}"\n`,
    );
    const r = runLint(scenario.workDir, scenario.clusterTsPath, lockfile);
    assert.equal(r.status, 0, `a bad lockfile must not fail the lint; got ${r.status}\n${r.stderr}`);
    // Refused as every command refuses it (heldLock), naming the file and the row.
    assert.ok(r.stderr.includes(
      `${lockfile} is not read: no writer of the lock writes this row, and every command reads the lock alike (ADR-0083 §2):\n` +
        '  - [[inputs.b.ociBundles]] row 1 (bundle "dolt"): [[inputs.a.ociBundles]] row 1 names the same bundle, and which image runs it would be a guess\n',
    ), r.stderr);
    assert.match(r.stderr, /\nInv 10 derives no image from it \(ADR-0038\)\.\n/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 10 — external bundle with an operator image never warns (image wins, no oci needed)", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "mache", tier: "cluster", image: "mache:0.13.0" },
      ],
    }),
    configCapnp: configCapnp(INV10_CONFIG),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath, resolve(scenario.workDir, "no-such.lock.toml"));
    assert.equal(r.status, 0, `expected clean; got ${r.status}\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /Inv 10/);
  } finally {
    scenario.cleanup();
  }
});

// ── Inv 12 (cloister-f9d473): bundle DO binding → durableObjectNamespaces ──
//
// The bead's grounding scenario: a bundle Worker declares a
// durableObjectNamespace binding naming a class, but config.capnp's
// durableObjectNamespaces list never declares that class — the binding
// resolves at capnp-eval time (capnp doesn't cross-check this) but would
// fail (or misbehave) at request time. Nothing previously checked the
// chain `bundle DO binding → durableObjectNamespaces entry`.

test("Inv 12 — DO binding naming an undeclared class is rejected", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{
        name: "cloister-router",
        tier: "hypervisor",
        workerdServiceName: "cloister",
      }],
    }),
    configCapnp: configCapnp({
      workers: [{
        name: "cloister",
        bindings: [
          { name: "CH_BOARD", durableObjectNamespace: "CanonicalHoursBoardObject" },
        ],
        // durableObjectNamespaces deliberately omitted — the class the
        // binding names above is never declared.
      }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected Inv 12 violation, got status=${r.status}\nstdout:${r.stdout}`);
    assert.match(r.stderr, /Inv 12/);
    assert.match(r.stderr, /CH_BOARD/);
    assert.match(r.stderr, /CanonicalHoursBoardObject/);
    assert.match(r.stderr, /no matching durableObjectNamespaces entry/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 12 — DO binding whose class IS declared in durableObjectNamespaces passes", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{
        name: "cloister-router",
        tier: "hypervisor",
        workerdServiceName: "cloister",
      }],
    }),
    configCapnp: configCapnp({
      workers: [{
        name: "cloister",
        bindings: [
          { name: "BEAD_STORE", durableObjectNamespace: "BeadStore" },
        ],
        durableObjectNamespaces: [{ className: "BeadStore", uniqueKey: "test-beads-v1" }],
      }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected clean lint, got status=${r.status}\nstderr:${r.stderr}`);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 12 — multiple DO bindings, only one undeclared, is flagged precisely", () => {
  // Two bindings on the same worker; only the second names an undeclared
  // class. The violation message must name the RIGHT binding + class,
  // not just fire generically.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{
        name: "cloister-router",
        tier: "hypervisor",
        workerdServiceName: "cloister",
      }],
    }),
    configCapnp: configCapnp({
      workers: [{
        name: "cloister",
        bindings: [
          { name: "BEAD_STORE", durableObjectNamespace: "BeadStore" },
          { name: "CH_DPOP_LEDGER", durableObjectNamespace: "DpopReplayLedgerObject" },
        ],
        durableObjectNamespaces: [{ className: "BeadStore", uniqueKey: "test-beads-v1" }],
      }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected Inv 12 violation, got status=${r.status}`);
    assert.match(r.stderr, /Inv 12/);
    assert.match(r.stderr, /CH_DPOP_LEDGER/);
    assert.match(r.stderr, /DpopReplayLedgerObject/);
    // The well-formed BEAD_STORE binding must NOT also be flagged.
    assert.doesNotMatch(r.stderr, /"BEAD_STORE"[^\n]*no matching durableObjectNamespaces/);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 12 — cross-worker serviceName designator resolves against the NAMED worker's namespaces", () => {
  // workerd's discouraged-but-legal escape hatch: a durableObjectNamespace
  // designator can name a different Worker's service via `serviceName`.
  // Inv 12 must check the class against THAT worker's durableObjectNamespaces,
  // not the binding-declaring worker's.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "other-worker", tier: "hypervisor", workerdServiceName: "other-worker", host: "cloister-router" },
      ],
    }),
    // The named Worker is the host's own. One the host runs for another
    // bundle is named by no hand (Inv 19).
    configCapnp: configCapnp({
      workers: [
        {
          name: "other-worker",
          bindings: [
            {
              name: "REMOTE_DO",
              durableObjectNamespace: { className: "RemoteThing", serviceName: "cloister" },
            },
          ],
        },
        {
          name: "cloister",
          bindings: [],
          durableObjectNamespaces: [{ className: "RemoteThing", uniqueKey: "remote-v1" }],
        },
      ],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 0, `expected clean lint (declared on the named worker), got status=${r.status}\nstderr:${r.stderr}`);
  } finally {
    scenario.cleanup();
  }
});

test("Inv 12 — cross-worker serviceName naming a nonexistent worker is rejected", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [{ name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" }],
    }),
    configCapnp: configCapnp({
      workers: [{
        name: "cloister",
        bindings: [
          {
            name: "REMOTE_DO",
            durableObjectNamespace: { className: "RemoteThing", serviceName: "ghost-worker" },
          },
        ],
      }],
    }),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.equal(r.status, 1, `expected Inv 12 violation, got status=${r.status}`);
    assert.match(r.stderr, /Inv 12/);
    assert.match(r.stderr, /ghost-worker/);
  } finally {
    scenario.cleanup();
  }
});

// ── Inv 14: the producer's per-bundle facts vs what cluster.toml restates ──
//
// cloister-d8e8fb. cluster.toml hand-restates tier, kind and the wire fact
// (httpPort / ipcSocket) for notme's two bundles. Nothing checked them, which is
// the same shape cloister-cb735c measured for images — two statements of one
// fact, only one of which tracks the upstream. Inv 10 rails the image half.

test("Inv 14 holds on the SHIPPED tree — not just on fixtures", async () => {
  // Non-vacuity of the useful kind: the invariant is asserted against the real
  // cluster.toml and the real lockfile, so it cannot pass by describing a
  // fixture that agrees by construction.
  const r = spawnSync(process.execPath, [LINT_SCRIPT], {
    cwd: REPO_ROOT, encoding: "utf8",
  });
  assert.equal(r.status, 0, `the shipped tree must satisfy Inv 14:\n${r.stdout}${r.stderr}`);
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, /Inv 14/, "no Inv 14 warning on the shipped tree");
});

test("Inv 14 FIRES when the operator's value disagrees with the producer's", async () => {
  // The falsifier. Without this the test above is satisfied by an invariant
  // that never looks at anything.
  const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(tmpResolve(tmpdir(), "inv14-"));
  try {
    const lockPath = tmpResolve(dir, "cluster.lock.toml");
    // Flip the PRODUCER's side, leaving cluster.toml untouched — so the
    // disagreement is unambiguous and the operator surface is not mutated.
    const lock = readLock(resolve(REPO_ROOT, "cluster.lock.toml"));
    const declaring = Object.values(lock.inputs ?? {}).flatMap((input) => input.ociBundles ?? []).filter((row) => "declaredHttpPort" in row);
    assert.ok(declaring.length > 0, "the fixture must actually contain a declared port to flip");
    declaring[0].declaredHttpPort = 9999;
    writeFileSync(lockPath, stringifyToml(lock));

    const r = spawnSync(process.execPath, [LINT_SCRIPT], {
      cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, CLOISTER_LOCKFILE: lockPath },
    });
    const out = `${r.stdout}${r.stderr}`;
    assert.match(out, /Inv 14/, "a disagreeing fact must be reported");
    assert.match(out, /httpPort/, "…naming the field that disagrees");
    assert.match(out, /9999/, "…and both values, so the operator can decide which is right");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Inv 14 treats an ABSENT fact as not-stated, never as disagreement", async () => {
  // A producer may legitimately declare fewer facts than the operator
  // configures. Reporting that as drift would make the rail fire on every input
  // that declares only an image — noise that gets the rail turned off.
  const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(tmpResolve(tmpdir(), "inv14-absent-"));
  try {
    const lockPath = tmpResolve(dir, "cluster.lock.toml");
    const lock = readLock(resolve(REPO_ROOT, "cluster.lock.toml"));
    const rows = Object.values(lock.inputs ?? {}).flatMap((input) => input.ociBundles ?? []);
    let stripped = 0;
    for (const row of rows) {
      for (const key of Object.keys(row).filter((k) => /^declared[A-Z]/.test(k))) {
        delete row[key];
        stripped += 1;
      }
    }
    assert.ok(stripped > 0, "the fixture must actually have declared facts to strip");
    writeFileSync(lockPath, stringifyToml(lock));

    const r = spawnSync(process.execPath, [LINT_SCRIPT], {
      cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, CLOISTER_LOCKFILE: lockPath },
    });
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /Inv 14/, "absent ≠ disagrees");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── ADR-0062: `process` is an exemption, not a posture ─────────────────────
//
// Inv 13 already forced every external bundle to DECLARE a mode, and that
// worked — before it, four of five left the facet ambient. What they declared
// is what these cover: the rail accepted "process" exactly as readily as
// "microvm", so a rail meant to surface the answer instead ratified the wrong
// one. Two bundles holding the cluster's highest-value secrets (the Signet
// master CA; the bridge cert) ran unisolated with NO reason recorded — and
// nobody had decided that. Being made to write the field is what revealed it.

test("ADR-0062 — `process` with no rationale is a violation", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "svc", tier: "cluster", image: "svc:1", executionMode: "process", executionModeRationale: "" },
      ],
    }),
    configCapnp: configCapnp(INV13_CONFIG),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.notEqual(r.status, 0, "an unjustified exemption must FAIL");
    assert.match(r.stderr, /with no executionModeRationale/);
    // The message has to carry the WHY, or the next reader re-derives it.
    assert.match(r.stderr, /NO ISOLATION/);
  } finally {
    scenario.cleanup();
  }
});

test("ADR-0062 — whitespace is not a rationale", () => {
  // The cheapest way to defeat a presence check is a space. Presence is all a
  // rail can check — it cannot judge an argument — so it must at least not be
  // satisfiable by nothing.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "svc", tier: "cluster", image: "svc:1", executionMode: "process", executionModeRationale: "   " },
      ],
    }),
    configCapnp: configCapnp(INV13_CONFIG),
  });
  try {
    assert.notEqual(runLint(scenario.workDir, scenario.clusterTsPath).status, 0);
  } finally {
    scenario.cleanup();
  }
});

test("ADR-0062 — `microvm` needs no rationale, because it IS the posture", () => {
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "svc", tier: "cluster", image: "svc:1", executionMode: "microvm", executionModeRationale: "" },
      ],
    }),
    configCapnp: configCapnp(INV13_CONFIG),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.doesNotMatch(r.stderr, /executionModeRationale/,
      "requiring a reason to be SAFE would invert the rule");
  } finally {
    scenario.cleanup();
  }
});

test("ADR-0062 — the exemption COUNT is reported, not just individual failures", () => {
  // A cluster where most bundles opt out of isolation should say so out loud.
  // Silence read as health for as long as it took someone to read the manifest
  // by hand — which is how four-of-five went unnoticed.
  const scenario = makeScenario({
    clusterTs: clusterTs({
      bundles: [
        { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
        { name: "svc", tier: "cluster", image: "svc:1", executionMode: "process", executionModeRationale: "stated (cloister-000000)" },
      ],
    }),
    configCapnp: configCapnp(INV13_CONFIG),
  });
  try {
    const r = runLint(scenario.workDir, scenario.clusterTsPath);
    assert.match(r.stderr, /isolation exemptions:/,
      "a justified exemption is still an exemption and must stay visible");
  } finally {
    scenario.cleanup();
  }
});

// ── Inv 15 (cloister-ca2582): a rationale's citations name files that exist ──

test("Inv 15 — a rationale citing a file that is gone is a violation; one that exists is not", () => {
  // Two exemptions cited krunvm.rs:769 as their structural blocker long after
  // #262 deleted it. A rationale whose evidence is gone reads as justified and
  // justifies nothing.
  const lint = (executionModeRationale) => {
    const scenario = makeScenario({
      clusterTs: clusterTs({
        bundles: [
          { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
          { name: "svc", tier: "cluster", image: "svc:1", executionModeRationale },
        ],
      }),
      configCapnp: configCapnp(INV13_CONFIG),
    });
    try {
      return runLint(scenario.workDir, scenario.clusterTsPath);
    } finally {
      scenario.cleanup();
    }
  };
  const gone = lint("STRUCTURAL: rs/crates/host-runtime/src/krunvm.rs:769 cannot serve it.");
  assert.notEqual(gone.status, 0, "a citation to a deleted file must FAIL");
  assert.match(gone.stderr, /bundle "svc" executionModeRationale cites "rs\/crates\/host-runtime\/src\/krunvm\.rs:769", and no tracked file is at that path/);
  assert.match(gone.stderr, /Inv 15/);
  const pastTheEnd = lint("See lint/bundle-isolation.mjs:999999.");
  assert.notEqual(pastTheEnd.status, 0);
  assert.match(pastTheEnd.stderr, /lint\/bundle-isolation\.mjs has fewer than 999999 lines/);
  // A real file, a bare name that exists, and another repository's file
  // (written repo:path) all pass.
  const fine = lint("See lint/bundle-isolation.mjs:1, cluster.toml and rosary:src/cloister_provider.rs (cloister-000000).");
  assert.equal(fine.status, 0, fine.stderr);
});

// ── ADR-0080: a process bundle is not yet a guest, and names its exit ──────

test("ADR-0080 — a process rationale names its exit, and opens with no retired label", () => {
  // "Structural" and "permanent" claimed no work could end an exemption, and
  // both were wrong for the gateway. An exemption is something to finish, so
  // its rationale names the work that finishes it.
  const lint = (executionModeRationale) => {
    const scenario = makeScenario({
      clusterTs: clusterTs({
        bundles: [
          { name: "cloister-router", tier: "hypervisor", workerdServiceName: "cloister" },
          { name: "svc", tier: "cluster", image: "svc:1", executionMode: "process", executionModeRationale },
        ],
      }),
      configCapnp: configCapnp(INV13_CONFIG),
    });
    try {
      return runLint(scenario.workDir, scenario.clusterTsPath);
    } finally {
      scenario.cleanup();
    }
  };
  const noExit = lint("It cannot be isolated.");
  assert.notEqual(noExit.status, 0, "an exemption with no exit must FAIL");
  assert.match(noExit.stderr, /bundle "svc" \(external\) runs as "process" and its executionModeRationale names no exit/);
  // A bare #262 names a change already made, not work that ends the exemption.
  assert.notEqual(lint("The blocker was removed in #262.").status, 0);
  const labelled = lint("STRUCTURAL and permanent; see cloister-000000.");
  assert.notEqual(labelled.status, 0, "a retired label must FAIL even beside an exit");
  assert.match(labelled.stderr, /opens with "STRUCTURAL", a label ADR-0080 retires/);
  for (const exit of ["a bead (cloister-000000)", "an issue (ley-line-open#600)", "an ADR (ADR-0079)"]) {
    const r = lint(`It needs state across runs: ${exit}.`);
    assert.equal(r.status, 0, `${exit}: ${r.stderr}`);
  }
});

test("ADR-0080 — every shipped process rationale names an exit and opens with no retired label", async () => {
  const { namedExits, retiredLabel } = await import("../lib/citations.mjs");
  const { cluster } = await import(pathToFileURL(resolve(REPO_ROOT, "src/generated/cluster.ts")).href);
  const process = (cluster.bundles ?? []).filter((b) => b.kind?.external?.executionMode === "process");
  assert.ok(process.length > 0, "sanity: the shipped tree still has process bundles to check");
  for (const b of process) {
    const rationale = b.kind.external.executionModeRationale;
    assert.ok(namedExits(rationale).length > 0, `${b.name} names no exit`);
    assert.equal(retiredLabel(rationale), null, `${b.name} opens with a retired label`);
    assert.doesNotMatch(rationale, /\b(structural|permanent)\b/i, `${b.name} still calls itself structural or permanent`);
  }
});

// ── Inv 16 (ADR-0075 §13, §14): one name per connection, generated and bound ──
//
// The gateway reads each connection under one name, the env row bound to it.
// Under workerd that name is a service binding on its Worker, which
// `cloister cluster generate` writes into the config it renders for the host,
// gateway/config.capnp (ADR-0090 §2), and the lint reads that file. These
// fixtures follow this repository's gateway: cloister-router, hypervisor,
// whose Worker is "cloister".

/**
 * Run the lint over one scenario and clean up. `renderedFrom` is the cluster
 * the rendered config was written for, when it is not `cluster`: a file
 * cluster.toml no longer renders.
 */
function lintScenario({ cluster, config, noGateway, renderedEdit, renderRefused, renderedFrom }) {
  const scenario = makeScenario({
    clusterTs: clusterTs(cluster),
    configCapnp: configCapnp(config),
    noGateway,
    renderedEdit,
    renderRefused,
    renderedFromTs: renderedFrom && clusterTs(renderedFrom),
  });
  try {
    return runLint(scenario.workDir, scenario.clusterTsPath);
  } finally {
    scenario.cleanup();
  }
}


test("Inv 16 (a) — a connection's binding is generated, and one declared by hand is refused", () => {
  const cluster = {
    bundles: [GATEWAY, { name: "mache", tier: "cluster" }],
    connections: [{ from: "cloister-router", to: "mache", binding: "MACHE_MCP" }],
  };

  // config.capnp declares nothing for the connection, and the config the
  // host runs binds it: every other check reads the generated binding.
  const generated = lintScenario({ cluster, config: { workers: [{ name: "cloister", bindings: [] }] } });
  assert.equal(generated.status, 0, generated.stderr);
  assert.match(generated.stdout, /1 connection binding\(s\) generated onto a Worker, none declared by hand/);
  assert.match(generated.stdout, /1 external service\(s\) in the config, each unwired/);

  const binding = lintScenario({ cluster, config: {
    workers: [{ name: "cloister", bindings: [{ name: "MACHE_MCP", service: "mache-mcp" }] }],
    services: [{ name: "mache-mcp", external: true }],
  } });
  assert.equal(binding.status, 1, binding.stderr);
  assert.match(binding.stderr, /Worker "cloister" in config\.capnp declares a binding named "MACHE_MCP", and bundle "cloister-router" reads connection "mache-mcp" as "MACHE_MCP", which generates that binding \(Inv 16 \(a\), ADR-0075 §14\)/);

  // The generated external service is named for the Worker and the
  // binding, so a service config.capnp declares under that name is refused,
  // and one under the binding's name alone is not that service.
  const service = lintScenario({ cluster, config: {
    workers: [{ name: "cloister", bindings: [] }],
    services: [{ name: "cloister.MACHE_MCP", external: true }],
  } });
  assert.equal(service.status, 1, service.stderr);
  assert.match(service.stderr, /config\.capnp declares a service named "cloister\.MACHE_MCP", and bundle "cloister-router" reads connection "mache-mcp" as "MACHE_MCP", which generates that service \(Inv 16 \(a\), ADR-0075 §14\)/);
  const bare = lintScenario({ cluster, config: {
    workers: [{ name: "cloister", bindings: [] }],
    services: [{ name: "MACHE_MCP", external: true }],
  } });
  assert.doesNotMatch(bare.stderr, /which generates that service/);
});

test("Inv 16 — a connection to a bundle inside the workerd is bound to its Worker, with no address", () => {
  // ADR-0070 §4: under workerd an edge is a service binding. To a bundle that
  // runs inside the same workerd (it names the dialler's bundle as its host,
  // ADR-0089 §3), the binding is to that Worker; no external service is
  // written for it.
  const cluster = {
    bundles: [GATEWAY, { name: "notme-identity", tier: "hypervisor", workerdServiceName: "notme", host: "cloister-router" }],
    connections: [{ from: "cloister-router", to: "notme-identity", binding: "NOTME" }],
  };
  const inside = lintScenario({ cluster, config: {
    workers: [{ name: "cloister", bindings: [] }, { name: "notme", bindings: [] }],
  } });
  assert.equal(inside.status, 0, inside.stderr);
  assert.match(inside.stdout, /1 connection binding\(s\) generated onto a Worker/);
  assert.match(inside.stdout, /0 external service\(s\) in the config/);

  // The render binds NOTME to "notme" all the same: a Worker the config lacks
  // is Inv 18's to say, once.
  const missing = lintScenario({ cluster, config: { workers: [{ name: "cloister", bindings: [] }] } });
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /bundle "notme-identity" names "notme" as a Worker inside "cloister-router"'s workerd, and gateway\/config\.capnp declares no Worker service of that name \(Inv 18, ADR-0089 §3\)\. Declare the Worker in config\.capnp, which the render copies into it, or correct workerdServiceName\./);
  assert.equal(missing.stderr.match(VIOLATIONS)?.[1], "1", missing.stderr);
});

test("Inv 16 — a row a binding cannot carry is refused, by the rule the generator uses", () => {
  // The render refuses it, so the cluster renders no config, and the rail
  // says why the host has none to serve.
  const cluster = {
    bundles: [GATEWAY, { name: "relay", tier: "cluster" }],
    connections: [{ from: "cloister-router", to: "relay", binding: "RELAY", appProtocol: "art.grpc" }],
  };
  const config = { workers: [{ name: "cloister", bindings: [] }] };
  const r = lintScenario({ cluster, config, renderRefused: /reads connection "relay" as "RELAY", which speaks "art\.grpc"/ });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /bundle "cloister-router" runs the gateway, and there is no gateway\/config\.capnp, the config it serves \(ADR-0090 §2\)\. cluster\.toml renders none: bundle "cloister-router" \(the Worker "cloister" in "cloister-router"'s workerd\) reads connection "relay" as "RELAY", which speaks "art\.grpc"/);

  // A file rendered before the row was declared is read as it is, and the
  // rail refuses the row by the same rule.
  const stale = lintScenario({ cluster, config, renderedFrom: { bundles: cluster.bundles } });
  assert.equal(stale.status, 1, stale.stderr);
  assert.match(stale.stderr, /Inv 16: bundle "cloister-router" \(the Worker "cloister" in "cloister-router"'s workerd\) reads connection "relay" as "RELAY", which speaks "art\.grpc"/);
});

test("Inv 16 (b) — a hypervisor Worker's binding to an external service is named in cluster.toml", () => {
  // Hypervisor-tier Workers were exempt from every orphan-binding check
  // (Inv 4 is cluster-tier only; Inv 5 skips external services), which is
  // how ROSARY_MCP sat bound and read by nothing.
  const config = {
    workers: [{ name: "cloister", bindings: [{ name: "KEK_HELPER", service: "kek-helper" }] }],
    services: [{ name: "kek-helper", external: true }],
  };
  const unnamed = lintScenario({ cluster: { bundles: [GATEWAY] }, config });
  assert.equal(unnamed.status, 1, unnamed.stderr);
  assert.match(unnamed.stderr, /Worker "cloister" \(bundle "cloister-router"\) has service binding "KEK_HELPER" \(→ external service "kek-helper"\), and cluster\.toml names it nowhere/);

  const credential = lintScenario({ cluster: { bundles: [{ ...GATEWAY, holdsCredential: ["KEK_HELPER"] }] }, config });
  assert.equal(credential.status, 0, credential.stderr);

  // A peer that is not a bundle is an input that runs in none, and its
  // binding is generated (ADR-0075 §17): one written by
  // hand is a second declaration of the name.
  const input = lintScenario({
    cluster: { bundles: [GATEWAY], inputs: [{ name: "helper", serviceBinding: "KEK_HELPER" }] },
    config,
  });
  assert.equal(input.status, 1, input.stderr);
  assert.match(input.stderr, /Worker "cloister" in config\.capnp declares a binding named "KEK_HELPER", and input "helper" declares serviceBinding "KEK_HELPER" and runs in no bundle, which generates that binding \(Inv 16 \(a\), ADR-0075 §14\)/);
  assert.equal(input.stderr.match(VIOLATIONS)?.[1], "1", input.stderr);
  const generated = lintScenario({
    cluster: { bundles: [GATEWAY], inputs: [{ name: "helper", serviceBinding: "KEK_HELPER" }] },
    config: { workers: [{ name: "cloister", bindings: [] }] },
  });
  assert.equal(generated.status, 0, generated.stderr);

  // An input that runs in a bundle names the env row of a connection to it
  // (ADR-0089 §5), so its name authorizes no binding by hand, and the
  // refusal says where the input runs.
  const inBundle = lintScenario({
    cluster: { bundles: [GATEWAY, { name: "helper", tier: "cluster" }], inputs: [{ name: "helper", serviceBinding: "KEK_HELPER" }] },
    config,
  });
  assert.equal(inBundle.status, 1, inBundle.stderr);
  assert.match(inBundle.stderr, /has service binding "KEK_HELPER" \(→ external service "kek-helper"\), and cluster\.toml names it nowhere: no env row of "cloister-router" bound to a connection, no serviceBinding of an input that runs in no bundle, no holdsCredential entry \(Inv 16, ADR-0075 §13\)\. Input "helper" declares it as its serviceBinding and runs in bundle "helper", so it is reached through a connection to "helper" \(ADR-0089 §5\)\./);
});

test("Inv 16 (b) — a binding to a network service is named too, and a connection generates its own", () => {
  // NOTME was bound by hand to notme-bot, a network service, and no identity
  // route reached notme under workerd (ADR-0075 §14).
  const bundles = [GATEWAY, { name: "notme-identity", tier: "hypervisor" }];
  const config = {
    workers: [{ name: "cloister", bindings: [{ name: "NOTME", service: "notme-bot" }] }],
    services: [{ name: "notme-bot", network: { allow: ["public"] } }],
  };
  const unnamed = lintScenario({ cluster: { bundles }, config });
  assert.equal(unnamed.status, 1, unnamed.stderr);
  assert.match(unnamed.stderr, /service binding "NOTME" \(→ network service "notme-bot"\), and cluster\.toml names it nowhere/);

  const connections = [{ from: "cloister-router", to: "notme-identity", binding: "NOTME" }];
  const both = lintScenario({ cluster: { bundles, connections }, config });
  assert.equal(both.status, 1, both.stderr);
  assert.match(both.stderr, /Worker "cloister" in config\.capnp declares a binding named "NOTME"/);

  const generated = lintScenario({ cluster: { bundles, connections }, config: { workers: [{ name: "cloister", bindings: [] }] } });
  assert.equal(generated.status, 0, generated.stderr);
});

test("Inv 16 (c) — two names for one external service are refused", () => {
  // Bindings a bundle's holdsCredential names are the ones written by hand:
  // a connection's and an input's are generated, each to a service of its own.
  const r = lintScenario({
    cluster: { bundles: [{ ...GATEWAY, holdsCredential: ["KEK_HELPER", "KEK_LEGACY"] }] },
    config: {
      workers: [{ name: "cloister", bindings: [
        { name: "KEK_HELPER", service: "kek-helper" },
        { name: "KEK_LEGACY", service: "kek-helper" },
      ] }],
      services: [{ name: "kek-helper", external: true }],
    },
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /binds external service "kek-helper" under 2 names \(KEK_HELPER, KEK_LEGACY\)/);
  assert.equal(r.stderr.match(VIOLATIONS)?.[1], "1", r.stderr);
});

test("Inv 16 (d) — an input that runs in no bundle is bound by generation, and nothing is declared for it by hand", () => {
  // The LLO daemon: a peer that is not a bundle (ADR-0075 §17). Its binding
  // and external service are written onto the host's own Worker, named like
  // a connection's.
  const cluster = { bundles: [GATEWAY], inputs: [{ name: "llo", serviceBinding: "LSP_MCP" }] };
  const generated = lintScenario({ cluster, config: { workers: [{ name: "cloister", bindings: [] }] } });
  assert.equal(generated.status, 0, generated.stderr);
  assert.match(generated.stdout, /0 connection binding\(s\) generated onto a Worker, none declared by hand, 1 binding\(s\) of inputs that run in no bundle generated the same way, and 1 input serviceBinding\(s\) bound, once/);
  assert.match(generated.stdout, /1 external service\(s\) in the config, each unwired/);

  // Declared by hand, as a service binding or a text one, the name is
  // declared twice; and so is the external service.
  for (const [binding, services] of [
    [{ name: "LSP_MCP", service: "llo-mcp" }, [{ name: "llo-mcp", external: true }]],
    [{ name: "LSP_MCP", text: "" }, []],
  ]) {
    const hand = lintScenario({ cluster, config: { workers: [{ name: "cloister", bindings: [binding] }], services } });
    assert.equal(hand.status, 1, hand.stderr);
    assert.match(hand.stderr, /Worker "cloister" in config\.capnp declares a binding named "LSP_MCP", and input "llo" declares serviceBinding "LSP_MCP" and runs in no bundle, which generates that binding \(Inv 16 \(a\), ADR-0075 §14\)\. Remove the one in config\.capnp: an input's binding is written from cluster\.toml\./);
  }
  const service = lintScenario({ cluster, config: {
    workers: [{ name: "cloister", bindings: [] }],
    services: [{ name: "cloister.LSP_MCP", external: true }],
  } });
  assert.equal(service.status, 1, service.stderr);
  assert.match(service.stderr, /config\.capnp declares a service named "cloister\.LSP_MCP", and input "llo" declares serviceBinding "LSP_MCP" and runs in no bundle, which generates that service \(Inv 16 \(a\), ADR-0075 §14\)/);
  assert.equal(service.stderr.match(VIOLATIONS)?.[1], "1", service.stderr);

  // Two inputs of one name share the binding, and the refusal names both.
  const two = { bundles: [GATEWAY], inputs: [{ name: "llo", serviceBinding: "LSP_MCP" }, { name: "llo-2", serviceBinding: "LSP_MCP" }] };
  const shared = lintScenario({ cluster: two, config: { workers: [{ name: "cloister", bindings: [{ name: "LSP_MCP", text: "" }] }] } });
  assert.match(shared.stderr, /and inputs "llo", "llo-2" declare serviceBinding "LSP_MCP" and run in no bundle, which generates that binding/);
});

test("Inv 16 (d) — an input that runs in a bundle is bound by a connection to it, to an external service", () => {
  const cluster = { bundles: [GATEWAY, { name: "llo", tier: "cluster" }], inputs: [{ name: "llo", serviceBinding: "LSP_MCP" }] };
  const unbound = lintScenario({ cluster, config: { workers: [{ name: "cloister", bindings: [] }] } });
  assert.equal(unbound.status, 1, unbound.stderr);
  assert.match(unbound.stderr, /input "llo" declares serviceBinding "LSP_MCP", and no Worker in gateway\/config\.capnp binds that name, so under workerd its backend falls back to its urlBinding through the Worker's own fetch\(\) \(Inv 16, ADR-0075 §13\)\. It runs in bundle "llo", so the binding is the env row of a connection to "llo"/);

  const asText = lintScenario({ cluster, config: {
    workers: [{ name: "cloister", bindings: [{ name: "LSP_MCP", text: "" }] }],
  } });
  assert.equal(asText.status, 1, asText.stderr);
  assert.match(asText.stderr, /input "llo" declares serviceBinding "LSP_MCP", and Worker "cloister" binds it as a text binding/);

  const connected = lintScenario({
    cluster: { ...cluster, connections: [{ from: "cloister-router", to: "llo", binding: "LSP_MCP" }] },
    config: { workers: [{ name: "cloister", bindings: [] }] },
  });
  assert.equal(connected.status, 0, connected.stderr);
  assert.match(connected.stdout, /1 connection binding\(s\) generated onto a Worker, none declared by hand, 0 binding\(s\) of inputs that run in no bundle generated the same way/);
});

test("Inv 16 (d) — an input names a binding no connection is read as", () => {
  // The §13 disagreement, after §14: the env row says MACHE_BUNDLE, so the
  // generated binding is MACHE_BUNDLE, and the manifest's input reads
  // MACHE_MCP. Generation cannot make the input agree; (d) names it.
  const r = lintScenario({
    cluster: {
      bundles: [GATEWAY, { name: "mache", tier: "cluster" }],
      connections: [{ from: "cloister-router", to: "mache", binding: "MACHE_BUNDLE" }],
      inputs: [{ name: "mache", serviceBinding: "MACHE_MCP" }],
    },
    config: { workers: [{ name: "cloister", bindings: [] }] },
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /input "mache" declares serviceBinding "MACHE_MCP", and no Worker in gateway\/config\.capnp binds that name/);
  assert.match(r.stderr, /It runs in bundle "mache", so the binding is the env row of a connection to "mache": give the bundle whose Worker serves its routes a connection to "mache" with an env row named "MACHE_MCP", or name that connection's env row as the input's serviceBinding \(ADR-0075 §14, ADR-0089 §5\)\./);
  assert.equal(r.stderr.match(VIOLATIONS)?.[1], "1", r.stderr);
});

test("Inv 16 (e) — an external service in the config carries no address of its own", () => {
  const cluster = { bundles: [{ ...GATEWAY, holdsCredential: ["KEK_HELPER"] }] };
  const config = (address) => ({
    workers: [{ name: "cloister", bindings: [{ name: "KEK_HELPER", service: "kek-helper" }] }],
    services: [{ name: "kek-helper", external: true, address }],
  });

  const loopback = lintScenario({ cluster, config: config("127.0.0.1:8786") });
  assert.equal(loopback.status, 1, loopback.stderr);
  assert.match(loopback.stderr, /external service "kek-helper" in gateway\/config\.capnp has address "127\.0\.0\.1:8786"\. An address in the config is dialed wherever it runs/);
  assert.match(loopback.stderr, /\(Inv 16 \(e\), ADR-0075 §14\)\. config\.capnp declares it, and the render copies it as written: write address = "127\.0\.0\.1:0" there/);
  assert.match(loopback.stderr, /--external-addr=kek-helper=<address>/);

  const none = lintScenario({ cluster, config: config(null) });
  assert.equal(none.status, 1, none.stderr);
  assert.match(none.stderr, /external service "kek-helper" in gateway\/config\.capnp has no address, so workerd will not start a run that gives no flags/);

  const unwired = lintScenario({ cluster, config: config(undefined) });
  assert.equal(unwired.status, 0, unwired.stderr);

  // An address on a service the render wrote is a file it did not write.
  const generated = lintScenario({
    cluster: { bundles: [GATEWAY, { name: "mache", tier: "cluster" }], connections: [{ from: "cloister-router", to: "mache", binding: "MACHE_MCP" }] },
    config: { workers: [{ name: "cloister", bindings: [] }] },
    renderedEdit: (text) => text.replace(/address = "127\.0\.0\.1:0"/, () => `address = "127.0.0.1:7532"`),
  });
  assert.equal(generated.status, 1, generated.stderr);
  assert.match(generated.stderr, /external service "cloister\.MACHE_MCP" in gateway\/config\.capnp has address "127\.0\.0\.1:7532"/);
  assert.match(generated.stderr, /config\.capnp does not declare it, and the render writes each service it adds at "127\.0\.0\.1:0": the file is not what cluster\.toml renders\. Run `cloister cluster generate`\./);
  assert.equal(generated.stderr.match(VIOLATIONS)?.[1], "1", generated.stderr);
});

test("Inv 16 (e) — no text binding in the config is an http(s) URL", () => {
  const cluster = { bundles: [GATEWAY] };
  const config = (text) => ({ workers: [{ name: "cloister", bindings: [{ name: "MACHE_MCP_URL", text }] }] });

  for (const url of ["http://localhost:7532/mcp", "https://mache.internal/mcp"]) {
    const r = lintScenario({ cluster, config: config(url) });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`text binding "MACHE_MCP_URL" on Worker "cloister" in gateway/config\\.capnp is the URL "${url.replace(/[.]/g, "\\.")}" \\(Inv 16 \\(e\\), ADR-0075 §14\\)`));
    assert.match(r.stderr, /config\.capnp declares it, and the render copies it as written: write text = "" there\./);
    assert.equal(r.stderr.match(VIOLATIONS)?.[1], "1", r.stderr);
  }

  // Empty, or a value that is not a URL, is not an address.
  for (const text of ["", "dev"]) {
    const r = lintScenario({ cluster, config: config(text) });
    assert.equal(r.status, 0, `${JSON.stringify(text)}: ${r.stderr}`);
  }
});

test("Inv 16 — the gateway as declared before ADR-0075 §14 is refused, every hand binding and address named", () => {
  // The shape §13 left: each connection bound by hand, to a service at the
  // address of one placement (a host run), and NOTME to a network service.
  const bundles = [
    GATEWAY,
    { name: "mache", tier: "cluster" },
    { name: "rosary", tier: "cluster" },
    { name: "notme-identity", tier: "hypervisor" },
  ];
  const connections = [
    { from: "cloister-router", to: "mache", binding: "MACHE_MCP" },
    { from: "cloister-router", to: "rosary", binding: "ROSARY_BUNDLE" },
    { from: "cloister-router", to: "notme-identity", binding: "NOTME" },
  ];
  const before = lintScenario({
    cluster: { bundles, connections },
    config: {
      workers: [{ name: "cloister", bindings: [
        { name: "MACHE_MCP", service: "mache-mcp" },
        { name: "ROSARY_BUNDLE", service: "rosary-mcp" },
        { name: "NOTME", service: "notme-bot" },
      ] }],
      services: [
        { name: "mache-mcp", external: true, address: "127.0.0.1:7532" },
        { name: "rosary-mcp", external: true, address: "127.0.0.1:8383" },
        { name: "notme-bot", network: { allow: ["public"] } },
      ],
    },
  });
  assert.equal(before.status, 1, before.stderr);
  for (const name of ["MACHE_MCP", "ROSARY_BUNDLE", "NOTME"]) {
    assert.match(before.stderr, new RegExp(`Worker "cloister" in config\\.capnp declares a binding named "${name}"`));
  }
  assert.match(before.stderr, /external service "mache-mcp" in gateway\/config\.capnp has address "127\.0\.0\.1:7532"/);
  assert.match(before.stderr, /external service "rosary-mcp" in gateway\/config\.capnp has address "127\.0\.0\.1:8383"/);
  assert.equal(before.stderr.match(VIOLATIONS)?.[1], "5", before.stderr);

  const after = lintScenario({
    cluster: { bundles, connections },
    config: { workers: [{ name: "cloister", bindings: [] }] },
  });
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /3 connection binding\(s\) generated onto a Worker/);
});

test("Inv 16 holds on the SHIPPED tree, and looked at the gateway's names and addresses", () => {
  // Non-vacuity: a mapping that silently lost the gateway's Worker would
  // check nothing and pass. The count lines say what was checked.
  const r = spawnSync(process.execPath, [LINT_SCRIPT], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, `the shipped tree must satisfy Inv 16:\n${r.stdout}${r.stderr}`);
  const m = r.stdout.match(/(\d+) connection binding\(s\) generated onto a Worker, none declared by hand, (\d+) binding\(s\) of inputs that run in no bundle generated the same way, and (\d+) input serviceBinding\(s\) bound, once, for Inv 16/);
  assert.ok(m, `no Inv 16 count line:\n${r.stdout}`);
  // The llo input runs in no bundle: its binding is the one generated for an input.
  assert.ok(Number(m[1]) > 0 && Number(m[2]) > 0 && Number(m[3]) > 0, `Inv 16 checked nothing on the shipped tree:\n${r.stdout}`);
  const e = r.stdout.match(/(\d+) external service\(s\) in the config, each unwired until its placement gives the address, and (\d+) text binding\(s\), none a URL/);
  assert.ok(e && Number(e[1]) > 0 && Number(e[2]) > 0, `Inv 16 (e) checked no address on the shipped tree:\n${r.stdout}`);
});

// ── The host join and Inv 18 (ADR-0089) ───────────────────────────────────

// A Worker inside the gateway's workerd, as cluster.toml declares one.
const HOSTED_TOOL = { name: "tool", tier: "cluster", workerdServiceName: "tool", host: "cloister-router" };
const TOOL_WORKER = { name: "tool", bindings: [], globalOutbound: NO_NETWORK.name };

test("Inv 18 — a Worker a bundle names in this workerd is one config.capnp declares", () => {
  const cluster = { bundles: [GATEWAY, HOSTED_TOOL] };

  // Both declared: each is held, and counted.
  const config = { workers: [{ name: "cloister", bindings: [] }, TOOL_WORKER] };
  const held = lintScenario({ cluster, config });
  assert.equal(held.status, 0, held.stderr);
  assert.match(held.stdout, /2 bundle\(s\) name a Worker in "cloister-router"'s workerd, each one gateway\/config\.capnp declares, for Inv 18/);

  // A hosted Worker config.capnp lacks: the bundle would run nowhere.
  const hosted = lintScenario({ cluster, config: { workers: [{ name: "cloister", bindings: [] }] } });
  assert.equal(hosted.status, 1, hosted.stderr);
  assert.match(hosted.stderr, /bundle "tool" names "tool" as a Worker inside "cloister-router"'s workerd, and gateway\/config\.capnp declares no Worker service of that name \(Inv 18, ADR-0089 §3\)\. Declare the Worker in config\.capnp, which the render copies into it, or correct workerdServiceName\./);
  assert.equal(hosted.stderr.match(VIOLATIONS)?.[1], "1", hosted.stderr);

  // One config.capnp declares, missing from the file the host serves: the
  // render copies it, so the file is not what cluster.toml renders.
  const dropped = lintScenario({ cluster, config, renderedEdit: renderedReplace(`    ( name = "tool", worker = .toolWorker ),\n`, "") });
  assert.equal(dropped.status, 1, dropped.stderr);
  assert.match(dropped.stderr, /bundle "tool" names "tool" as a Worker inside "cloister-router"'s workerd, and gateway\/config\.capnp declares no Worker service of that name \(Inv 18, ADR-0089 §3\)\. config\.capnp declares it, and the render copies it as written: the file is not what cluster\.toml renders\. Run `cloister cluster generate`\./);
  assert.equal(dropped.stderr.match(VIOLATIONS)?.[1], "1", dropped.stderr);

  // The host's own Worker is the one the image builds: a template without it
  // renders nothing, and the rail says why the host has no config.
  const own = lintScenario({ cluster, config: { workers: [TOOL_WORKER] }, renderRefused: /has 0 "# @cloister:built-modules" line\(s\)/ });
  assert.equal(own.status, 1, own.stderr);
  assert.match(own.stderr, /bundle "cloister-router" runs the gateway, and there is no gateway\/config\.capnp, the config it serves \(ADR-0090 §2\)\. cluster\.toml renders none: config\.capnp has 0 "# @cloister:built-modules" line\(s\)/);
  assert.equal(own.stderr.match(VIOLATIONS)?.[1], "1", own.stderr);
});

test("Inv 18 holds on the SHIPPED tree, and held the gateway's Worker", () => {
  // Non-vacuity: a join that lost the gateway's bundle would hold nothing.
  const r = spawnSync(process.execPath, [LINT_SCRIPT], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, `the shipped tree must satisfy Inv 18:\n${r.stdout}${r.stderr}`);
  const m = r.stdout.match(/(\d+) bundle\(s\) name a Worker in "cloister-router"'s workerd, each one gateway\/config\.capnp declares, for Inv 18/);
  assert.ok(m && Number(m[1]) > 0, `Inv 18 held no Worker on the shipped tree:\n${r.stdout}`);
});

test("Inv 16 — a Worker inside the host whose connection leaves it is given an external service named for it, as the host's own Worker is (ADR-0089 §4)", () => {
  // The host's process dials the edge, through the external service the
  // generator writes for the Worker's binding (cli/lib/cluster/worker-connections.mjs).
  const cluster = {
    bundles: [GATEWAY, HOSTED_TOOL, { name: "mache", tier: "cluster" }],
    connections: [{ from: "tool", to: "mache", binding: "MACHE_MCP" }],
  };
  const config = { workers: [{ name: "cloister", bindings: [] }, TOOL_WORKER] };
  const generated = lintScenario({ cluster, config });
  assert.equal(generated.status, 0, generated.stderr);
  assert.match(generated.stdout, /1 connection binding\(s\) generated onto a Worker, none declared by hand/);
  assert.match(generated.stdout, /1 external service\(s\) in the config, each unwired/);

  // Named for the Worker that binds it: one config.capnp declares under that
  // name is refused, and the binding written by hand on that Worker too.
  const service = lintScenario({ cluster, config: { ...config, services: [{ name: "tool.MACHE_MCP", external: true }] } });
  assert.equal(service.status, 1, service.stderr);
  assert.match(service.stderr, /config\.capnp declares a service named "tool\.MACHE_MCP", and bundle "tool" reads connection "mache-mcp" as "MACHE_MCP", which generates that service \(Inv 16 \(a\), ADR-0075 §14\)/);
  const binding = lintScenario({ cluster, config: {
    workers: [{ name: "cloister", bindings: [] }, { ...TOOL_WORKER, bindings: [{ name: "MACHE_MCP", service: "mache-mcp" }] }],
    services: [{ name: "mache-mcp", external: true }],
  } });
  assert.equal(binding.status, 1, binding.stderr);
  assert.match(binding.stderr, /Worker "tool" in config\.capnp declares a binding named "MACHE_MCP", and bundle "tool" reads connection "mache-mcp" as "MACHE_MCP", which generates that binding \(Inv 16 \(a\), ADR-0075 §14\)/);
});

test("a hosted Worker takes its tier from its own bundle, joined through its host", () => {
  // The Worker "tool" is the cluster-tier bundle's, though the config's host
  // is hypervisor-tier: it is held to the no-network Worker, and the host's
  // own Worker is exempt.
  const cluster = { bundles: [GATEWAY, HOSTED_TOOL] };
  const open = lintScenario({ cluster, config: {
    workers: [{ name: "cloister", bindings: [], globalOutbound: "internet" }, { name: "tool", bindings: [], globalOutbound: "internet" }],
  } });
  assert.equal(open.status, 1, open.stderr);
  assert.match(open.stderr, /Worker "tool" \(tier=cluster\) wires globalOutbound to network service "internet"/);
  assert.doesNotMatch(open.stderr, /Worker "cloister" \(tier=/, "the hypervisor Worker is exempt");
});

test("a config whose Workers two hosts claim is refused, each claim named (ADR-0089)", () => {
  // The render refuses it, so the rail says why the gateway's host has no
  // config; and a file rendered before the second host claimed a name is
  // refused when it is read, by the same function.
  const refused = (bundles, workers, claims, renderedFrom) => {
    const said = `config.capnp's Workers are claimed in 2 hosts: ${claims}.`;
    const rendered = lintScenario({ cluster: { bundles }, config: { workers }, renderRefused: /claimed in 2 hosts/ });
    assert.equal(rendered.status, 1, rendered.stderr);
    assert.ok(rendered.stderr.includes(`there is no gateway/config.capnp, the config it serves (ADR-0090 §2). cluster.toml renders none: ${said}`), rendered.stderr);
    const stale = lintScenario({ cluster: { bundles }, config: { workers }, renderedFrom: { bundles: renderedFrom } });
    assert.equal(stale.status, 1, stale.stderr);
    assert.ok(stale.stderr.includes(`lint-bundle-isolation: ${said}`), stale.stderr);
    for (const r of [rendered, stale]) {
      assert.match(r.stderr, /Give each host's Workers names the other does not use \(ADR-0089, "Not decided here"\)/);
      assert.equal(r.stderr.match(VIOLATIONS)?.[1], "1", r.stderr);
    }
  };
  // Two bundles that each run workerd, and one config that declares both Workers.
  refused(
    [GATEWAY, { name: "edge", tier: "hypervisor", workerdServiceName: "edge" }],
    [{ name: "cloister", bindings: [] }, { name: "edge", bindings: [] }],
    `"cloister-router" claims "cloister" (bundle "cloister-router"); "edge" claims "edge" (bundle "edge")`,
    [GATEWAY, { name: "edge", tier: "hypervisor", workerdServiceName: "edge", host: GATEWAY.name }],
  );
  // A Worker's name is private to its host, so another host may host a Worker
  // called "cloister" too. Nothing then says whose config this is.
  refused(
    [GATEWAY, { name: "edge", tier: "hypervisor", workerdServiceName: "edge" }, { name: "edge-tool", tier: "cluster", workerdServiceName: "cloister", host: "edge" }],
    [{ name: "cloister", bindings: [] }],
    `"cloister-router" claims "cloister" (bundle "cloister-router"); "edge" claims "cloister" (bundle "edge-tool")`,
    [GATEWAY],
  );
});

test("a cluster with no lock of its own renders no config, and the rail says so in the render's words (ADR-0026)", () => {
  const cluster = { bundles: [GATEWAY], inputs: [{ name: "tools" }] };
  const { workDir, clusterTsPath, cleanup } = makeScenario({
    clusterTs: clusterTs(cluster),
    configCapnp: configCapnp({ workers: [{ name: "cloister", bindings: [] }] }),
  });
  try {
    rmSync(resolve(workDir, GATEWAY_CONFIG_FILE));
    const r = runLint(workDir, clusterTsPath);
    assert.equal(r.status, 1, r.stderr);
    assert.ok(
      r.stderr.includes(
        "there is no gateway/config.capnp, the config it serves (ADR-0090 §2). cluster.toml renders none: " +
        `there is no ${resolve(realpathSync(workDir), "cluster.lock.toml")}, and cluster.toml declares an input (tools)`,
      ),
      r.stderr,
    );
    assert.equal(r.stderr.match(VIOLATIONS)?.[1], "1", r.stderr);
  } finally {
    cleanup();
  }
});

test("a Worker in another bundle's workerd is not joined to this config, and is reported", () => {
  // "edge" runs a workerd of its own, with its own Worker and one it hosts.
  // Neither is a Worker of config.capnp: the rail takes no tier from them,
  // and says so.
  const bundles = [
    GATEWAY,
    { name: "edge", tier: "cluster", workerdServiceName: "edge-main" },
    { name: "edge-tool", tier: "cluster", workerdServiceName: "tool", host: "edge" },
  ];
  const config = { workers: [{ name: "cloister", bindings: [] }] };
  const r = lintScenario({ cluster: { bundles }, config });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 bundle\(s\) name a Worker in "cloister-router"'s workerd, each one gateway\/config\.capnp declares, for Inv 18/);
  assert.match(r.stdout, /2 bundle\(s\) name a Worker in another bundle's workerd, whose config this rail does not read: edge, edge-tool/);

  // Inv 19 (c): an edge inside that workerd is one `cluster graph` credits
  // from cluster.toml, and its binding is in a config this rail does not
  // read. Reporting it would leave the graph's word held by nothing.
  const edge = lintScenario({ cluster: { bundles, connections: [{ from: "edge", to: "edge-tool", binding: "TOOL" }] }, config });
  assert.equal(edge.status, 1, edge.stderr);
  assert.match(edge.stderr, /connection "tool" \(from "edge"\) stays inside "edge"'s workerd, and the one config cluster\.toml renders, gateway\/config\.capnp, is "cloister-router"'s, which runs the gateway\./);
  assert.match(edge.stderr, /It reads that config alone, so nothing holds this edge \(Inv 19, ADR-0089 §4\)\. An edge inside a host is declared in the gateway's host until a second host's config is rendered/);
  assert.equal(edge.stderr.match(VIOLATIONS)?.[1], "1", edge.stderr);
});

test("the rail holds the host link by the parser's rule before it reads a config (ADR-0089 §3)", () => {
  const worker = { workers: [{ name: "cloister", bindings: [] }] };
  // A hosted Worker whose host is not declared, whether or not this config names its Worker.
  const undeclared = lintScenario({
    cluster: { bundles: [GATEWAY, { name: "tool", tier: "cluster", workerdServiceName: "tool", host: "nowhere" }] },
    config: worker,
    renderRefused: /bundle "tool" names host "nowhere", which is not a declared bundle \(ADR-0089 §3\)/,
  });
  assert.equal(undeclared.status, 1, undeclared.stderr);
  assert.match(undeclared.stderr, /bundle "tool" has kind "workerd", a Worker inside another bundle's workerd, and its host "nowhere" is not a declared bundle \(declared: cloister-router, tool\) \(ADR-0089 §3\)/);

  // Two bundles naming one Worker of one workerd: no one tier is that Worker's.
  const twice = lintScenario({
    cluster: { bundles: [GATEWAY, { name: "also", tier: "cluster", workerdServiceName: "cloister", host: "cloister-router" }] },
    config: worker,
  });
  assert.equal(twice.status, 1, twice.stderr);
  assert.match(twice.stderr, /bundles "cloister-router" and "also" both name the Worker "cloister" in the workerd of "cloister-router"/);
});

test("the remedy for an orphan binding names the table the bundle's kind keeps its env rows in", () => {
  // A hosted Worker's rows are under [bundles.workerd]; a host's, under [bundles.external].
  const hosted = lintScenario({
    cluster: { bundles: [GATEWAY, HOSTED_TOOL] },
    config: {
      workers: [{ name: "cloister", bindings: [] }, { ...TOOL_WORKER, bindings: [{ name: "PEER", service: "cloister" }] }],
    },
  });
  assert.equal(hosted.status, 1, hosted.stderr);
  assert.match(hosted.stderr, /Inv 4/);
  assert.match(hosted.stderr, /declare a \[\[connections\]\] row from "tool" and, under its \[bundles\.workerd\], an env row name = "PEER" bound to it/);

  const host = lintScenario({
    cluster: { bundles: [{ ...GATEWAY, tier: "cluster" }, { ...HOSTED_TOOL }] },
    config: {
      workers: [{ name: "cloister", bindings: [{ name: "PEER", service: "tool" }], globalOutbound: NO_NETWORK.name }, TOOL_WORKER],
    },
  });
  assert.equal(host.status, 1, host.stderr);
  assert.match(host.stderr, /declare a \[\[connections\]\] row from "cloister-router" and, under its \[bundles\.external\], an env row name = "PEER" bound to it/);
});

// ── Inv 19: an edge inside the workerd is held by its binding (ADR-0089 §4) ──
//
// `cloister cluster graph` reads an edge inside a host `capability` from
// cluster.toml. These hold config.capnp to what it says: a Worker the host
// runs for another bundle is named once, as its service, and every socket is
// the host's own.

// The gateway with the port its socket listens on, as cluster.toml declares it.
const LISTENING = { ...GATEWAY, ports: [{ name: "mcp", port: 8787, expose: "edge" }] };
/** The socket the render writes for LISTENING's port, as a file written by hand would hold it. */
const HTTP_SOCKET = { name: "http", address: "*:8787", service: "cloister" };
/** A config of the gateway's Worker and the Worker it hosts, "tool". */
const hostingConfig = ({ gateway = {} } = {}) => ({
  workers: [{ name: "cloister", bindings: [], ...gateway }, TOOL_WORKER],
});
const INV19 = "(Inv 19, ADR-0089 §4)";
const REGENERATE = "The file is not what cluster.toml renders: run `cloister cluster generate`.";

test("Inv 19 (a) — the binding to a hosted Worker is generated from a connection, and one written by hand is refused", () => {
  const cluster = { bundles: [LISTENING, HOSTED_TOOL], connections: [{ from: "cloister-router", to: "tool", binding: "TOOL" }] };
  const held = lintScenario({ cluster, config: hostingConfig() });
  assert.equal(held.status, 0, held.stderr);
  assert.match(
    held.stdout,
    /1 edge\(s\) inside "cloister-router"'s workerd, 1 Worker\(s\) it runs for other bundles, each named in config\.capnp only as its service, 1 socket\(s\), each serving its own Worker at a port it declares, and 1 listener\(s\) it declares, each a socket gateway\/config\.capnp serves, for Inv 19/,
  );

  // With no connection, the same binding written by hand is a caller
  // cluster.toml does not declare. From a hypervisor-tier Worker to a
  // cluster-tier one no other invariant reads it, so the count is the proof
  // that this one does.
  const byHand = lintScenario({
    cluster: { bundles: [LISTENING, HOSTED_TOOL] },
    config: hostingConfig({ gateway: { bindings: [{ name: "TOOL", service: "tool" }] } }),
  });
  assert.equal(byHand.status, 1, byHand.stdout);
  assert.ok(
    byHand.stderr.includes(
      `config.capnp names "tool", the Worker "cloister-router" runs for bundle "tool", at services[0].worker.bindings[0].service.name, in service "cloister" ${INV19}`,
    ),
    byHand.stderr,
  );
  assert.match(byHand.stderr, /Declare a connection to "tool" and remove this reference\./);
  assert.equal(byHand.stderr.match(VIOLATIONS)?.[1], "1", byHand.stderr);

  // A second name for the Worker, beside the generated one, is a second caller's.
  const beside = lintScenario({ cluster, config: hostingConfig({ gateway: { bindings: [{ name: "SIDE", service: "tool" }] } }) });
  assert.equal(beside.status, 1, beside.stdout);
  assert.ok(beside.stderr.includes(`at services[0].worker.bindings[0].service.name, in service "cloister" ${INV19}`), beside.stderr);
  assert.equal(beside.stderr.match(VIOLATIONS)?.[1], "1", beside.stderr);
});

// Each way a config names a service, on the gateway's Worker and naming the
// Worker it hosts. The rail lists none of them: it reads the name wherever
// the evaluated config holds it. `also` is another invariant that reads the
// same line.
const NAMED_BY_HAND = [
  ["a service binding to a named entrypoint", { bindings: [{ name: "SIDE", capnp: `service = ( name = "tool", entrypoint = "admin" )` }] }, "services[0].worker.bindings[0].service.name"],
  // Inv 22 refuses it too: the gateway's unbound requests would go to the tool.
  ["the global outbound", { globalOutbound: "tool" }, "services[0].worker.globalOutbound.name", /Worker "cloister" \(tier=hypervisor\) sends what it requests without a binding to \{"name":"tool","props":\{"empty":null\}\} \(Inv 22/],
  ["the cache API's outbound", { fields: [`cacheApiOutbound = "tool"`] }, "services[0].worker.cacheApiOutbound.name"],
  ["a tail", { fields: [`tails = ["${NO_NETWORK_SERVICE}", "tool"]`] }, "services[0].worker.tails[1].name"],
  ["a Durable Object namespace of its", { bindings: [{ name: "REMOTE", durableObjectNamespace: { className: "Thing", serviceName: "tool" } }] }, "services[0].worker.bindings[0].durableObjectNamespace.serviceName", /Inv 12/],
  // Not a designator. The rail does not tell, and says what to do.
  ["a text that is its name", { bindings: [{ name: "LABEL", text: "tool" }] }, "services[0].worker.bindings[0].text"],
];

test("Inv 19 (a) — a hosted Worker's name anywhere else in config.capnp is refused, by its path", () => {
  for (const [what, gateway, path, also] of NAMED_BY_HAND) {
    const r = lintScenario({ cluster: { bundles: [LISTENING, HOSTED_TOOL] }, config: hostingConfig({ gateway }) });
    assert.equal(r.status, 1, `${what}: expected a violation\n${r.stdout}${r.stderr}`);
    assert.ok(r.stderr.includes(`config.capnp names "tool", the Worker "cloister-router" runs for bundle "tool", at ${path}, in service "cloister" ${INV19}`), `${what}:\n${r.stderr}`);
    assert.match(r.stderr, /If this text designates nothing, rename one of the two/, what);
    if (also) assert.match(r.stderr, also, what);
    assert.equal(r.stderr.match(VIOLATIONS)?.[1], also ? "2" : "1", `${what}:\n${r.stderr}`);
  }

  // Its configuration, inherited: `inherit` stands in place of a Worker's
  // code, and the gateway's Worker runs the code the image builds, so another
  // Worker of the host inherits.
  const copy = { name: "copy", tier: "hypervisor", workerdServiceName: "copy", host: "cloister-router" };
  const inherited = lintScenario({
    cluster: { bundles: [LISTENING, HOSTED_TOOL, copy] },
    config: { workers: [...hostingConfig().workers, { name: "copy", bindings: [], source: `inherit = "tool"` }] },
  });
  assert.equal(inherited.status, 1, inherited.stdout);
  assert.ok(inherited.stderr.includes(`config.capnp names "tool", the Worker "cloister-router" runs for bundle "tool", at services[2].worker.inherit, in service "copy" ${INV19}`), inherited.stderr);
  assert.equal(inherited.stderr.match(VIOLATIONS)?.[1], "1", inherited.stderr);
});

test("Inv 19 (a) — the host's own Worker may be named: it is what the sockets serve, and its edges read none", () => {
  // A Worker the host runs names the host's own in a tail. The graph credits
  // no edge to that Worker, so there is nothing for this rail to hold.
  const r = lintScenario({
    cluster: { bundles: [LISTENING, { ...HOSTED_TOOL, tier: "hypervisor" }] },
    config: { workers: [{ name: "cloister", bindings: [] }, { name: "tool", bindings: [], fields: [`tails = ["cloister"]`] }] },
  });
  assert.equal(r.status, 0, r.stderr);
});

test("Inv 19 (a) — two services of a hosted Worker's name are refused: a binding would not say which", () => {
  const r = lintScenario({
    cluster: { bundles: [LISTENING, HOSTED_TOOL] },
    config: { ...hostingConfig(), services: [{ name: "tool", external: true }] },
  });
  assert.equal(r.status, 1, r.stdout);
  assert.ok(r.stderr.includes(`config.capnp declares 2 services named "tool", the Worker of bundle "tool" (services[1].name, services[2].name). A binding to that name would not say which ${INV19}`), r.stderr);
});

test("Inv 19 (b) — every socket serves the host's own Worker", () => {
  // The render writes each socket for a port of the host's, serving its own
  // Worker: each of these is a file it did not write.
  const cluster = { bundles: [LISTENING, HOSTED_TOOL] };
  // A socket on the Worker the host runs for another bundle: a listener the
  // declaration says it does not have. Said once, as the socket's.
  const hosted = lintScenario({ cluster, config: hostingConfig(), renderedEdit: renderedSockets([HTTP_SOCKET, { name: "side", address: "*:8787", service: "tool" }]) });
  assert.equal(hosted.status, 1, hosted.stdout);
  assert.ok(hosted.stderr.includes(`socket "side" (sockets[1]) in gateway/config.capnp serves "tool", and "cloister-router"'s own Worker is "cloister" ${INV19}`), hosted.stderr);
  assert.ok(hosted.stderr.includes(REGENERATE), hosted.stderr);
  assert.equal(hosted.stderr.match(VIOLATIONS)?.[1], "1", hosted.stderr);

  // Any service that is not the host's own Worker, a Worker or not.
  const other = lintScenario({ cluster, config: hostingConfig(), renderedEdit: renderedSockets([{ name: "http", address: "*:8787", service: NO_NETWORK_SERVICE }]) });
  assert.equal(other.status, 1, other.stdout);
  assert.ok(other.stderr.includes(`socket "http" (sockets[0]) in gateway/config.capnp serves "${NO_NETWORK_SERVICE}", and "cloister-router"'s own Worker is "cloister" ${INV19}`), other.stderr);
});

test("Inv 19 (b) — a socket listens at a port the host declares, read from the forms workerd lists", () => {
  // A file rendered for LISTENING, its sockets written by hand, read against
  // the ports of the host the lint reads: the render writes a socket for each
  // port, and refuses a host that declares none.
  const withSockets = (sockets, ports = LISTENING.ports) => lintScenario({
    cluster: { bundles: [{ ...GATEWAY, ports }, HOSTED_TOOL] },
    config: hostingConfig(),
    renderedFrom: { bundles: [LISTENING, HOSTED_TOOL] },
    renderedEdit: renderedSockets(sockets),
  });
  const socket = (address) => ({ name: "http", address, service: "cloister" });

  // Each form that names a port, against the port row of that number.
  for (const address of ["*:8787", "127.0.0.1:8787", "[::1]:8787", "gateway.internal:8787"]) {
    const r = withSockets([socket(address)]);
    assert.equal(r.status, 0, `${address}:\n${r.stderr}`);
  }
  // A unix socket, against the port row that names its path.
  const unix = withSockets([socket("unix:/run/cloister-uds/router.sock")], [{ name: "rpc", socket: "/run/cloister-uds/router.sock" }]);
  assert.equal(unix.status, 0, unix.stderr);

  // A port the host does not declare, by number and by path.
  const undeclared = withSockets([HTTP_SOCKET, socket("*:9229")]);
  assert.equal(undeclared.status, 1, undeclared.stdout);
  assert.ok(
    undeclared.stderr.includes(`socket "http" (sockets[1]) in gateway/config.capnp listens at "*:9229", and "cloister-router" declares no port there: it declares "mcp" (8787) ${INV19}`),
    undeclared.stderr,
  );
  assert.equal(undeclared.stderr.match(VIOLATIONS)?.[1], "1", undeclared.stderr);
  const elsewhere = withSockets([socket("unix:/run/other.sock")], [{ name: "rpc", socket: "/run/cloister-uds/router.sock" }]);
  assert.ok(elsewhere.stderr.includes(`listens at "unix:/run/other.sock", and "cloister-router" declares no port there: it declares "rpc" (socket /run/cloister-uds/router.sock) ${INV19}`), elsewhere.stderr);
  // A number is not a path's: a TCP socket is not held by a socket row, nor the other way.
  assert.equal(withSockets([socket("*:8787")], [{ name: "rpc", socket: "/run/cloister-uds/router.sock" }]).status, 1);
  const none = withSockets([socket("*:8787")], []);
  assert.ok(none.stderr.includes(`declares no port there: it declares no port ${INV19}`), none.stderr);

  // The forms that name no port to read, each said. The host declares no
  // port here, so (d) has no listener to hold to them.
  const UNREAD = [
    ["1.2.3.4", `listens at "1.2.3.4", which names no port this rail reads. The forms read are "<host>:<port>", "[<IPv6>]:<port>" and "unix:<path>" (workerd.capnp, Socket.address)`],
    ["1234:5678::abcd", `listens at "1234:5678::abcd", which names no port this rail reads`],
    ["[::1]", `listens at "[::1]", which names no port this rail reads`],
    ["*:http", `listens at "*:http", which names no port this rail reads`],
    ["*:08787", `listens at "*:08787", which names no port this rail reads`],
    ["unix-abstract:router", `listens at "unix-abstract:router", an abstract socket, which no port row declares`],
    [null, "has no address, so workerd takes one from its command line (--socket-addr, --socket-fd), which this config does not state"],
  ];
  for (const [address, said] of UNREAD) {
    const r = withSockets([socket(address)], []);
    assert.equal(r.status, 1, `${address}: expected a violation\n${r.stdout}`);
    assert.ok(r.stderr.includes(`socket "http" (sockets[0]) in gateway/config.capnp ${said}`), `${address}:\n${r.stderr}`);
    assert.equal(r.stderr.match(VIOLATIONS)?.[1], "1", `${address}:\n${r.stderr}`);
  }
});

test("Inv 19 (d) — every listener the host declares is a socket the config serves", () => {
  // As the render writes it, or, given `sockets`, a file rendered for
  // LISTENING with those sockets written by hand: the render writes a socket
  // for each port, and refuses an ipcSocket or httpPort that is none.
  const withListeners = (gateway, sockets) => lintScenario({
    cluster: { bundles: [{ ...LISTENING, ...gateway }, HOSTED_TOOL] },
    config: hostingConfig(),
    ...(sockets === undefined ? {} : { renderedFrom: { bundles: [LISTENING, HOSTED_TOOL] }, renderedEdit: renderedSockets(sockets) }),
  });
  const socket = (name, address) => ({ name, address, service: "cloister" });
  const ROUTER_SOCK = "/run/cloister-uds/router.sock";
  const unserved = (what) => `"cloister-router" declares ${what}, and no socket in gateway/config.capnp listens there ${INV19}`;

  // A port row, an ipcSocket and an httpPort, each one the config serves.
  // Fields that name one listener count once.
  const served = withListeners({ ipcSocket: ROUTER_SOCK, httpPort: 8787, ports: [...LISTENING.ports, { name: "ipc", socket: ROUTER_SOCK }] });
  assert.equal(served.status, 0, served.stderr);
  assert.match(served.stdout, /2 socket\(s\), each serving its own Worker at a port it declares, and 2 listener\(s\) it declares, each a socket gateway\/config\.capnp serves, for Inv 19/);
  // (d) holds an ipcSocket, and (b) holds a socket to port rows only: a
  // connection's target is a port (ADR-0075 §9). So a host that serves its
  // ipcSocket declares a port row for it too, and (b) says so.
  const noRow = withListeners({ ipcSocket: ROUTER_SOCK }, [HTTP_SOCKET, socket("ipc", `unix:${ROUTER_SOCK}`)]);
  assert.equal(noRow.status, 1, noRow.stdout);
  assert.ok(noRow.stderr.includes(`socket "ipc" (sockets[1]) in gateway/config.capnp listens at "unix:${ROUTER_SOCK}", and "cloister-router" declares no port there`), noRow.stderr);
  assert.equal(noRow.stderr.match(VIOLATIONS)?.[1], "1", noRow.stderr);

  // Each kind of listener the config does not serve, refused by its field.
  const port = withListeners({ ports: [...LISTENING.ports, { name: "metrics", port: 9090 }] }, [HTTP_SOCKET]);
  assert.equal(port.status, 1, port.stdout);
  assert.ok(port.stderr.includes(unserved(`port "metrics" (9090)`)), port.stderr);
  assert.equal(port.stderr.match(VIOLATIONS)?.[1], "1", port.stderr);
  const ipc = withListeners({ ipcSocket: ROUTER_SOCK }, [HTTP_SOCKET]);
  assert.equal(ipc.status, 1, ipc.stdout);
  assert.ok(ipc.stderr.includes(unserved(`ipcSocket "${ROUTER_SOCK}"`)), ipc.stderr);
  assert.ok(ipc.stderr.includes(`the render writes a socket for each [[bundles.ports]] row, and refuses an ipcSocket or httpPort that is none of them. ${REGENERATE}`), ipc.stderr);
  assert.equal(ipc.stderr.match(VIOLATIONS)?.[1], "1", ipc.stderr);
  const http = withListeners({ httpPort: 9000 }, [HTTP_SOCKET]);
  assert.equal(http.status, 1, http.stdout);
  assert.ok(http.stderr.includes(unserved("httpPort 9000")), http.stderr);
  assert.equal(http.stderr.match(VIOLATIONS)?.[1], "1", http.stderr);

  // Two fields that name one listener are one listener, said once.
  const one = withListeners({ httpPort: 8787 }, []);
  assert.ok(one.stderr.includes(unserved(`port "mcp" (8787) and httpPort 8787`)), one.stderr);
  assert.equal(one.stderr.match(VIOLATIONS)?.[1], "1", one.stderr);
  const sameSocket = withListeners({ ipcSocket: ROUTER_SOCK, ports: [...LISTENING.ports, { name: "ipc", socket: ROUTER_SOCK }] }, [HTTP_SOCKET]);
  assert.ok(sameSocket.stderr.includes(unserved(`port "ipc" (socket ${ROUTER_SOCK}) and ipcSocket "${ROUTER_SOCK}"`)), sameSocket.stderr);
  assert.equal(sameSocket.stderr.match(VIOLATIONS)?.[1], "1", sameSocket.stderr);

  // A path is not a number's, nor the other way, and a socket whose address
  // names nothing this rail reads serves no listener: (b) says why, and (d)
  // names the listener left unserved.
  const crossed = withListeners({ ports: [{ name: "ipc", socket: ROUTER_SOCK }] }, [HTTP_SOCKET]);
  assert.ok(crossed.stderr.includes(unserved(`port "ipc" (socket ${ROUTER_SOCK})`)), crossed.stderr);
  const unread = withListeners({}, [socket("http", null)]);
  assert.ok(unread.stderr.includes("has no address, so workerd takes one from its command line"), unread.stderr);
  assert.ok(unread.stderr.includes(unserved(`port "mcp" (8787)`)), unread.stderr);
  assert.equal(unread.stderr.match(VIOLATIONS)?.[1], "2", unread.stderr);
});

test("with no bundle running the gateway, cluster.toml renders no config: no Worker is read, and an edge inside a host is refused (Inv 19 (c))", () => {
  const config = { workers: [{ name: "cloister", bindings: [] }] };
  const none = lintScenario({ cluster: { bundles: [{ name: "mache", tier: "cluster" }] }, config, noGateway: true });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /no bundle names its own Worker "cloister", so none runs the gateway, cluster\.toml renders no gateway\/config\.capnp, and no Worker is read for Inv 1, 2, 4, 5, 12, 16-18, 20 and 22/);

  // An edge inside a host is then inside one whose config nothing renders.
  const bundles = [
    { name: "edge", tier: "hypervisor", workerdServiceName: "edge-main" },
    { name: "edge-tool", tier: "cluster", workerdServiceName: "tool", host: "edge" },
  ];
  const edge = lintScenario({ cluster: { bundles, connections: [{ from: "edge", to: "edge-tool", binding: "TOOL" }] }, config, noGateway: true });
  assert.equal(edge.status, 1, edge.stdout);
  assert.match(edge.stderr, /connection "tool" \(from "edge"\) stays inside "edge"'s workerd, and the one config cluster\.toml renders, gateway\/config\.capnp, is no bundle's: no bundle runs the gateway's Worker "cloister"\./);
  assert.equal(edge.stderr.match(VIOLATIONS)?.[1], "1", edge.stderr);
});

// ── Inv 20 (ADR-0078 §4): what the workerd writes is kept in its host's state ──

/** A disk service of config.capnp's, as it declares the gateway's Durable Object store. */
const doStorage = (path, writable = true) => ({ capnp: `    ( name = "do-storage", disk = ( path = "${path}", writable = ${writable} ) ),` });
const CLOISTER_WORKER = { name: "cloister", bindings: [] };
const STATEFUL_GATEWAY = { ...GATEWAY, state: "cloister-do" };

test("Inv 20 — a writable disk lies at or beneath /data, where its host is given its state", () => {
  for (const path of ["/data", "/data/do"]) {
    const held = lintScenario({ cluster: { bundles: [STATEFUL_GATEWAY] }, config: { workers: [CLOISTER_WORKER], services: [doStorage(path)] } });
    assert.equal(held.status, 0, `${path}:\n${held.stderr}`);
    assert.match(held.stdout, /1 writable disk\(s\) in "cloister-router"'s workerd, each at or beneath \/data, where "cloister-router" is given the state it declares, "cloister-do", for Inv 20/);
  }
  // Anywhere else, what workerd writes ends with the run.
  for (const path of ["/var/lib/cloister/do", "/database", "/data/../etc"]) {
    const r = lintScenario({ cluster: { bundles: [STATEFUL_GATEWAY] }, config: { workers: [CLOISTER_WORKER], services: [doStorage(path)] } });
    assert.equal(r.status, 1, `${path}:\n${r.stdout}`);
    assert.ok(
      r.stderr.includes(`service "do-storage" in gateway/config.capnp writes to "${path}", which is not at or beneath /data (Inv 20, ADR-0078 §4)`),
      `${path}:\n${r.stderr}`,
    );
    assert.ok(r.stderr.includes("config.capnp declares it, and the render copies it as written: write it there at or beneath /data, as a canonical path."), r.stderr);
    assert.equal(r.stderr.match(VIOLATIONS)?.[1], "1", r.stderr);
  }
  // A disk config.capnp does not declare is one the render did not write.
  const added = lintScenario({
    cluster: { bundles: [STATEFUL_GATEWAY] },
    config: { workers: [CLOISTER_WORKER] },
    renderedEdit: renderedReplace("  services = [\n", `  services = [\n${doStorage("/srv/do").capnp}\n`),
  });
  assert.equal(added.status, 1, added.stdout);
  assert.ok(added.stderr.includes(`service "do-storage" in gateway/config.capnp writes to "/srv/do", which is not at or beneath /data (Inv 20, ADR-0078 §4)`), added.stderr);
  assert.ok(added.stderr.includes("config.capnp does not declare it, and the render writes no disk: the file is not what cluster.toml renders. Run `cloister cluster generate`."), added.stderr);
  assert.equal(added.stderr.match(VIOLATIONS)?.[1], "1", added.stderr);
  // A disk the workerd only reads keeps nothing, and is not held.
  const read = lintScenario({ cluster: { bundles: [STATEFUL_GATEWAY] }, config: { workers: [CLOISTER_WORKER], services: [doStorage("/etc/cloister", false)] } });
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stdout, /0 writable disk\(s\) in "cloister-router"'s workerd, each at or beneath \/data, for Inv 20/);
});

test("Inv 20 — the bundle whose workerd writes to disk declares state", () => {
  const r = lintScenario({ cluster: { bundles: [GATEWAY] }, config: { workers: [CLOISTER_WORKER], services: [doStorage("/data")] } });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /gateway\/config\.capnp is "cloister-router"'s workerd config and writes to "do-storage" \("\/data"\), and bundle "cloister-router" declares no state \(Inv 20, ADR-0078 §4\)/);
  assert.match(r.stderr, /Declare state = "<name>" in "cloister-router"'s \[bundles\.external\] table/);
  assert.equal(r.stderr.match(VIOLATIONS)?.[1], "1", r.stderr);
  // A workerd that writes nothing to disk needs none.
  const none = lintScenario({ cluster: { bundles: [GATEWAY] }, config: { workers: [CLOISTER_WORKER] } });
  assert.equal(none.status, 0, none.stderr);
});

test("Inv 20 holds on the SHIPPED tree, and held the gateway's Durable Object store", () => {
  // Non-vacuity: a rail that lost the config's disks would hold nothing and pass.
  const r = spawnSync(process.execPath, [LINT_SCRIPT], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, `the shipped tree must satisfy Inv 20:\n${r.stdout}${r.stderr}`);
  const m = r.stdout.match(/(\d+) writable disk\(s\) in "cloister-router"'s workerd, each at or beneath \/data, where "cloister-router" is given the state it declares, "cloister-do", for Inv 20/);
  assert.ok(m && Number(m[1]) > 0, `Inv 20 held no disk on the shipped tree:\n${r.stdout}`);
});

test("Inv 22 holds on the SHIPPED tree, and read the gateway's way out in every config it read", () => {
  // Non-vacuity: a rail that lost a config's Workers or their tiers would
  // hold no global outbound and pass.
  const r = spawnSync(process.execPath, [LINT_SCRIPT], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, `the shipped tree must satisfy Inv 22:\n${r.stdout}${r.stderr}`);
  const read = [...r.stdout.matchAll(/workerd Worker\(s\) in gateway\/config\.capnp, the config "/g)].length;
  const held = [...r.stdout.matchAll(/(\d+) hypervisor-tier Worker\(s\), each sending what it requests without a binding to "internet" or to the no-network Worker, and "internet" declared once, as workerd's schema writes the service it defines itself/g)];
  assert.ok(read > 0, `the rail read no config on the shipped tree:\n${r.stdout}`);
  assert.equal(held.length, read, `Inv 22 said nothing of a config the rail read:\n${r.stdout}`);
  for (const m of held) assert.ok(Number(m[1]) > 0, `Inv 22 held no Worker's global outbound in a config on the shipped tree:\n${r.stdout}`);
});

test("Inv 19 holds on the SHIPPED tree, and read the gateway's socket against its port, both ways", () => {
  // Non-vacuity: a rail that lost the config's host, its sockets or the
  // host's listeners would hold nothing and pass.
  const r = spawnSync(process.execPath, [LINT_SCRIPT], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, `the shipped tree must satisfy Inv 19:\n${r.stdout}${r.stderr}`);
  const m = r.stdout.match(/(\d+) edge\(s\) inside "cloister-router"'s workerd, (\d+) Worker\(s\) it runs for other bundles, each named in config\.capnp only as its service, (\d+) socket\(s\), each serving its own Worker at a port it declares, and (\d+) listener\(s\) it declares, each a socket gateway\/config\.capnp serves, for Inv 19/);
  assert.ok(m, `no Inv 19 count line:\n${r.stdout}`);
  assert.ok(Number(m[3]) > 0, `Inv 19 read no socket on the shipped tree:\n${r.stdout}`);
  assert.ok(Number(m[4]) > 0, `Inv 19 read no listener of the gateway's on the shipped tree:\n${r.stdout}`);
});
