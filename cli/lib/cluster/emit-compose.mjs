/**
 * Emit a docker-compose.yaml (containerd/podman/nerdctl-compatible)
 * from a parsed cluster. First deployment-shape emitter for
 * cloister-be0607a; tenancy-aware per ADR-0030 §A1 + §A5 (cloister-0ecb6c).
 *
 * `cloister cluster generate` (generate.mjs) is what writes the file: it
 * parses cluster.toml, reads the pins of the cluster.lock.toml beside it, and
 * writes cluster.compose.yaml with the directory's other projections. It
 * renders them all before it writes one, so a failure writes none.
 *
 * Where inputs run (ADR-0030 §A5, ADR-0089 §5):
 *   - An input runs in the bundle its `tenancy.host` names, or else in
 *     the bundle of its own name; with neither, it runs outside the
 *     cluster. `inputHosts` (hosts.mjs) is the one reading, and refuses
 *     a host that is no bundle.
 *   - The emitter labels each compose service with the inputs that run in
 *     it (`cloister.colocated-inputs`), and derives an image-less
 *     bundle's image from them (ADR-0038).
 *   - Multi-instantiation (one workerd per declared tenant under
 *     `mode = "per-tenant"`) is deferred to vault-1 (cloister-0ffb3f)
 *     which lands the first concrete per-tenant Worker.
 *
 * Targets the OCI compose spec — no docker-specific directives. Works
 * with:
 *   nerdctl compose up    (containerd directly)
 *   podman compose up     (daemonless)
 *   docker compose up     (Docker Desktop / colima / docker)
 */

import { existsSync, readFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { linkedImages, ociPins, parseImageRef, resolveBundleImage } from "../oci-artifact.mjs";
import { PUBLISH_ADDRESS, connectionEdgeOf, edgePortsOf, networkExposure, publishedPort, networkPlan, networksFor } from "./http-networks.mjs";
import { composeView } from "./compose-placement.mjs";
import { DEFAULT_SECRET_KEY, STRENGTHS, envSource, listenAddresses, secretIn, secretKeyOf, startOf, tenantInstances } from "./connections.mjs";
import { hostNameOf, inputHosts, placedEnvRows, runsGateway } from "./hosts.mjs";
import { hostStart } from "./worker-connections.mjs";
import { bindPath, bundleServices, connectionSocketExposure, socketMountsFor, socketPlan } from "./socket-dirs.mjs";
import { WORKSPACE_PATH, WORKSPACE_VARIABLE, workspaceAccess } from "./workspace.mjs";
import { ComposeMap, Interpolation, Required, composeText, isVariableName, joined, quoted } from "./compose-file.mjs";
import { STATE_PATH } from "./state.mjs";
import { GATEWAY_DIRECTORY, GATEWAY_MOUNT, gatewayHost } from "./gateway-host.mjs";
import { composeStateMount } from "./compose-state.mjs";
import { CPU_PERIOD_US, bundleLimits, cpuQuotaUs } from "./limits.mjs";

/**
 * Every connection with a target in the compose env is one this emitter
 * lowers, or it says why not, by name. Nothing is left as an env row with no
 * network, or no mounted socket directory, behind it.
 */
function assertConnectionsLowered(netPlan, udsPlan, view, services) {
  for (const edge of netPlan.edges) {
    const where = `emit-compose: connection "${edge.connection}" (${edge.from} → ${edge.to}) for env "${view.env}"`;
    if (edge.kind === "unjoined") {
      const gone = view.skipped.find((s) => s.name === edge.missing);
      const broker = "An edge across two placements needs a broker that nothing lowers yet";
      if (!gone) {
        // The parser refuses this edge: a target that is a Worker inside
        // another host, which has no listener, or an end that is no bundle.
        // A Worker's own connection out of its host is its host's here.
        const end = view.cluster.bundles.find((b) => b.name === edge.missing);
        const why = end ? `is a Worker inside "${hostNameOf(end)}"'s workerd and has no container of its own` : "is not a declared bundle";
        throw new Error(`${where} has an end compose does not run: "${edge.missing}" ${why}`);
      }
      // With no placement for this env the fix is a row. Placed as another
      // kind, the edge crosses two placements, and the row is one of two fixes.
      throw new Error(
        `${where} has an end compose does not run: "${edge.missing}" is not a service here because ${gone.reason}. ` +
          `Add \`[[bundles.placements]] env = "${view.env}", kind = "compose"\` to "${edge.missing}"` +
          (gone.kind === null ? "" : `, or remove the connection's target in env "${view.env}": ${broker.charAt(0).toLowerCase()}${broker.slice(1)}`),
      );
    }
    if (edge.kind === "unaddressed") throw new Error(`${where} cannot be addressed: ${edge.reason}`);
    if (edge.kind === "socket") {
      // The address handed to the source and the directory mounted into it
      // come from two plans. They agree, or nothing is written.
      const reach = connectionSocketExposure(edge.from, edge.connection, udsPlan);
      if (reach?.path !== edge.path) throw new Error(`${where}: the socket plan mounts no directory for ${edge.path} into "${edge.from}"`);
      if (edge.minStrength === "" || STRENGTHS.indexOf("none") >= STRENGTHS.indexOf(edge.minStrength)) continue;
      if (reach.bound.length === 0) throw new Error(`${where}: minStrength "${edge.minStrength}" is not met. Nothing binds ${edge.path}, so the edge's strength is "none"`);
      if (reach.undeclared.length) {
        throw new Error(`${where}: minStrength "${edge.minStrength}" is not met. ${reach.undeclared.map((s) => `"${s}"`).join(" and ")} also ${reach.undeclared.length === 1 ? "mounts" : "mount"} ${reach.dir}, with no connection to ${edge.path}, which makes the edge's strength "none". A directory of its own would hold it`);
      }
      continue;
    }
    if (edge.minStrength === "") continue;
    // Inside its caller's namespace the target is reached at 127.0.0.1, and
    // who else can reach it is the address it listens on, which compose does
    // not constrain (ADR-0075 §8).
    if (edge.kind === "namespace") {
      if (STRENGTHS.indexOf("none") >= STRENGTHS.indexOf(edge.minStrength)) continue;
      throw new Error(`${where}: minStrength "${edge.minStrength}" is not met. "${edge.to}" runs inside "${edge.from}"'s network namespace, and who else reaches it depends on the address it listens on, which compose does not constrain, so the edge's strength is "none"`);
    }
    const { undeclared, network } = networkExposure(edge, netPlan, services);
    const strength = undeclared.length ? "none" : "capability";
    if (STRENGTHS.indexOf(strength) < STRENGTHS.indexOf(edge.minStrength)) {
      throw new Error(`${where}: minStrength "${edge.minStrength}" is not met. ${undeclared.map((s) => `"${s}"`).join(" and ")} shares the network namespace of an end and so is on network ${network} too, which makes the edge's strength "none"`);
    }
  }
}

/** What compose prints when it refuses to start without a secret's variable. */
const SECRET_MESSAGE = "set it to the secret this file's header names";

/**
 * The secret rows of the bundles compose runs, each as the variable of
 * compose's environment that holds its value (ADR-0074 §4, amendment of
 * 2026-12-09).
 *
 * A secret reaches only the gateway's host. Its configuration holds the
 * platform's own keys, which its config takes from its environment (ADR-0090
 * §5). Any other bundle holds no credential: the vault injects one on the way
 * out (ADR-0081 §2, ADR-0082). So any other bundle's secret row is refused,
 * by name.
 *
 * The variable is what the compose placement calls the secret (`secretIn`):
 * the row's own name for it, or the one a `[[bundles.placements.secrets]]`
 * row gives. The row is written `NAME=${variable:?…}`, so the file holds the
 * variable's name and never its value, and compose refuses to start while
 * the variable is unset or empty. A variable holds one value, with no key or
 * version. So a row that reads a key or version other than the default has
 * its variable named by a placement row, and one variable is read for one
 * secret at one key.
 *
 * @returns {Map<string, {variable: string, secret: string, key: string, bundle: string, row: string}>}
 *   keyed `bundle\0row`
 */
function composeSecrets(cluster, env) {
  const out = new Map();
  const byVariable = new Map();
  const named = `a [[bundles.placements.secrets]] row on its compose placement for env "${env}" names the variable`;
  for (const b of cluster.bundles) {
    if (!("external" in b.kind)) continue;
    for (const row of placedEnvRows(b)) {
      if (envSource(row) !== "secret") continue;
      const where = `emit-compose: bundle "${b.name}" env "${row.name}"`;
      if (!runsGateway(b)) {
        throw new Error(
          `${where} takes its value from secret "${row.secret}". Under compose a secret reaches only the gateway's host, ` +
            "whose configuration holds the platform's own keys (ADR-0090 §5). Any other bundle holds no credential: " +
            "the vault injects one on its way out (ADR-0081 §2, ADR-0082). A value that is not a credential is a literal",
        );
      }
      const { secret: variable, placed } = secretIn(row, b, env);
      const key = secretKeyOf(row);
      if (key !== DEFAULT_SECRET_KEY && !placed.secret) {
        throw new Error(
          `${where} reads key "${key}" of secret "${row.secret}". Compose takes a secret from a variable of the environment ` +
            `it runs in, which holds one value, with no key or version, so ${named} that holds that key's value`,
        );
      }
      if (!isVariableName(variable)) {
        throw new Error(
          `${where} reads secret "${variable}", which compose takes from a variable of the environment it runs in, ` +
            `and "${variable}" is not a variable's name (letters, digits and "_", not starting with a digit)` +
            (placed.secret ? "" : `. If the variable has another name, ${named}`),
        );
      }
      const entry = { variable, secret: row.secret, key, bundle: b.name, row: row.name };
      const first = byVariable.get(variable);
      if (first && (first.secret !== entry.secret || first.key !== entry.key)) {
        const read = (e) => `secret "${e.secret}" at key "${e.key}" (bundle "${e.bundle}" env "${e.row}")`;
        throw new Error(
          `emit-compose: variable "${variable}" is read for ${read(first)} and for ${read(entry)}, and a variable holds one value. ` +
            "A [[bundles.placements.secrets]] row names another variable for one of them",
        );
      }
      if (!first) byVariable.set(variable, entry);
      out.set(`${b.name}\u0000${row.name}`, entry);
    }
  }
  return out;
}

/** The header lines naming each variable compose takes a secret from, and what reads it. */
function secretsHeader(secrets) {
  const byVariable = new Map();
  for (const s of secrets.values()) {
    if (!byVariable.has(s.variable)) byVariable.set(s.variable, { ...s, readers: [] });
    byVariable.get(s.variable).readers.push(`env ${s.row} of "${s.bundle}"`);
  }
  if (byVariable.size === 0) return [];
  return [
    "",
    "Secrets. Compose takes each from the environment it runs in, or the .env file",
    "beside this one, and refuses to start while one is unset or empty. This file",
    "names each and holds no value (ADR-0074 §4):",
    ...[...byVariable.values()].map((v) =>
      `  ${v.variable}: secret ${JSON.stringify(v.secret)}${v.key === DEFAULT_SECRET_KEY ? "" : ` at key ${JSON.stringify(v.key)}`}, read as ${v.readers.join(", ")}`),
  ];
}

// ── Compose YAML emitter ─────────────────────────────────────────────────

/**
 * Emit the cluster.compose.yaml body as a string. Pure function — no
 * I/O, no process.exit. Throws when an input's host cannot be read
 * (`inputHosts`). A bind root (`opts.doBindPath`) is looked up through
 * `opts.exists`, which the caller that reads it gives.
 *
 * Exported for tests.
 */
export function emitCompose(declared, ociByInput = new Map(), opts = {}) {
  // What compose runs: the external bundles placed `compose` in the compose
  // env. Everything below reads this view, not the cluster as declared, so a
  // bundle that is not run is not mounted, attached, or handed an address.
  const view = composeView(declared, opts.env);
  const cluster = view.cluster;
  const ociByBundle = opts.ociByBundle ?? new Map();
  const warn = opts.warn ?? console.warn;
  // ADR-0083: the lock's pins for operator images, and every image this file
  // cannot pin, which its header names.
  const pins = { images: opts.images ?? new Map(), unpinned: new Map() };
  // CLOISTER_DO_BIND: when set to a host directory, each declared state is
  // kept in a directory of its name there, bind-mounted at /data,
  // instead of a named volume: the cluster's state is then an owned,
  // backup-able file tree on the host, which dev:securevol can encrypt
  // (ADR-0039). Unset → named volumes (default). The directory is looked up,
  // so a store the retired rule kept under a bundle's name is moved rather
  // than left beside an empty one (ADR-0078 §4).
  const doBindPath = opts.doBindPath || "";
  if (doBindPath !== "" && typeof opts.exists !== "function") {
    throw new Error("emit-compose: a bind root (doBindPath) is looked up, and the caller gave no exists function");
  }
  const exists = opts.exists;
  // Where each input runs is a statement about the whole cluster: an input
  // may run in a bundle that compose does not run (ADR-0089 §5).
  const { byHost: colocation, problems } = inputHosts(declared.inputs ?? [], declared.bundles ?? []);
  if (problems.length > 0) {
    throw new Error(`emit-compose: ${problems.length} input host problem(s):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }

  // One volume per socket directory, mounted only into the bundles that bind
  // in it or have a connection to one that does (ADR-0075 §5, §11).
  const udsPlan = socketPlan(cluster, view.env);
  // One network per pair of bundles a connection joins, holding its two ends
  // and no one else; no service is left on compose's shared `default`
  // (ADR-0075 §6, §7).
  const netPlan = networkPlan(cluster, view.env);
  assertConnectionsLowered(netPlan, udsPlan, view, bundleServices(cluster, view.env));
  // The variable that holds each secret a bundle reads, or a refusal by name.
  const secrets = composeSecrets(cluster, view.env);

  // The file is one document, built here and written by compose-file.mjs,
  // which escapes every value compose would otherwise interpolate.
  const header = [
    "AUTO-GENERATED by cloister cluster generate. Do NOT edit by hand.",
    "Regenerate via `cloister cluster generate` after editing cluster.toml.",
    "",
    `Cluster: ${cluster.metadata.name} v${cluster.metadata.version}`,
    `${cluster.bundles.length} bundle(s), ${netPlan.edges.length} connection(s) for env "${view.env}"`,
  ];
  if ((cluster.inputs ?? []).length > 0) {
    header.push(`${cluster.inputs.length} input(s); each runs in its tenancy host, in the bundle of its name, or outside the cluster (ADR-0089 §5)`);
  }
  if (view.legacy) {
    header.push("", "No bundle declares a placement, so every external bundle is run here.", `Once one does, only bundles placed "compose" for env "${view.env}" are.`);
  } else {
    header.push("", `Runs the bundles placed "compose" for env "${view.env}".`);
    for (const s of view.skipped) header.push(`Not run: ${s.name} — ${s.reason}.`);
  }
  header.push(...secretsHeader(secrets));

  const root = new ComposeMap().set("name", cluster.metadata.name);
  const services = new ComposeMap();
  root.set("services", services, { spaceBefore: true });

  // The state each service keeps, by name, in emission order (ADR-0078 §4):
  // the `volumes:` section at the end of the file declares each one, and no
  // name is kept by two services.
  const stateVolumes = new Map();

  for (const b of cluster.bundles) {
    if (!("external" in b.kind)) {
      // A Worker inside another bundle's workerd has no service: it runs in
      // its host's container (ADR-0089 §3).
      continue;
    }
    // perTenant=true bundles fan out to one container per matching
    // tenantDispatch row (cedcf3 Phase 2 piece 2). If the chain
    // resolves to zero rows (shouldn't — lint Inv 8 + Inv 9 catch
    // that), fall back to single-emission.
    const tenants = b.perTenant === true ? tenantInstances(b.name, cluster, view.env) : [];
    if (tenants.length > 0) {
      for (const tenant of tenants) {
        emitBundleContainer(services, b, cluster, colocation, tenant, stateVolumes, ociByInput, doBindPath, ociByBundle, warn, udsPlan, netPlan, pins, declared, exists, secrets);
      }
    } else {
      emitBundleContainer(services, b, cluster, colocation, null, stateVolumes, ociByInput, doBindPath, ociByBundle, warn, udsPlan, netPlan, pins, declared, exists, secrets);
    }
  }
  header.push(...unpinnedHeader(pins.unpinned));

  const volumes = new ComposeMap();
  // tmpfs with /tmp semantics (mode 1777), and BOTH halves are load-bearing.
  //
  // The comment here used to say "tmpfs is fine — UDS sockets are ephemeral"
  // while emitting a plain local volume: a stated intent the code did not
  // implement. The consequence was measured (cloister-047b06) — `docker compose
  // up` started all five containers and rosary immediately died:
  //
  //     Error: binding UDS at /run/cloister-uds/rosary.sock
  //     Caused by: Permission denied (os error 13)
  //
  // A default local volume is created root:root 0755. The bundles that must
  // bind sockets in it do not run as root, and they do not agree on a uid
  // either — rosary and cloister-router are 65532, notme and notme-proxy are
  // 1000, mache uses a named user. So there is no single owner to chown to.
  //
  // 1777 is the answer Unix already has for exactly this: a shared directory
  // where any uid may create an entry and only the entry's owner may remove it
  // — /tmp semantics. Preferred over an init container that chowns, because
  // that would need a shell-bearing image (every image here is distroless) and
  // would add an unpinned dependency to a tree whose whole posture is
  // digest-pinned images.
  //
  // tmpfs rather than a disk-backed volume because a socket has no business
  // surviving a restart: a stale socket file from a previous run is a bind
  // failure waiting to happen, not state worth keeping.
  for (const d of udsPlan.dirs) {
    volumes.set(d.volume, new ComposeMap()
      .note(`${d.dir} — held by ${d.holders.join(", ")}`)
      .set("driver", "local")
      .set("driver_opts", new ComposeMap().set("type", "tmpfs").set("device", "tmpfs").set("o", quoted("mode=1777"))));
  }
  // One volume per declared state (ADR-0078 §4). It outlives every container
  // and is the backup target; compose names it `<project>_<state>`, and
  // removing that volume deletes the state. A tenant's is its own, so
  // offboarding one tenant removes one volume. Under CLOISTER_DO_BIND each is
  // a host directory instead, and none is declared here.
  if (!doBindPath) {
    for (const [name, owner] of stateVolumes) {
      volumes.set(name, new ComposeMap().note(`the state ${owner} keeps across runs, at ${STATE_PATH}`).set("driver", "local"));
    }
  }
  // A cluster with no socket and no state in a named volume declares no
  // volume: an empty `volumes:` key is not a mapping, and compose refuses it.
  if (volumes.size > 0) root.set("volumes", volumes, { spaceBefore: true });
  if (netPlan.networks.length > 0) {
    const networks = new ComposeMap();
    for (const n of netPlan.networks) networks.set(n.name, new ComposeMap().note(n.for).set("driver", "bridge"));
    root.set("networks", networks, { spaceBefore: true });
  }

  return composeText(header, root);
}

/**
 * Resolve a bundle's container image (ADR-0038 precedence):
 *   1. non-empty operator `ext.image` wins (mirror, fork, pinned digest);
 *   2. else a multi-image producer's image for this bundle, by name;
 *   3. else derive from the inputs that run in it (their host, ADR-0089 §5),
 *      when their oci packages name one image — `<identifier>@<digest>`
 *      when digest-pinned, else `<identifier>:<version>`, else bare
 *      `<identifier>` (registry default). Two images derive neither;
 *   4. else warn loudly and return the (empty) `ext.image` — `compose up`
 *      fails, not this emitter, and a blank image is never shipped silently.
 */
function resolveBundleImageOrWarn(ext, colocatedInputs, ociByInput, bundleName, ociByBundle = new Map(), warn = console.warn, images = new Map()) {
  const image = resolveBundleImage(ext.image, colocatedInputs, ociByInput, bundleName, ociByBundle, images);
  if (image) return image;
  const linked = linkedImages(colocatedInputs, ociByInput);
  warn(
    linked.size > 1
      ? `emit-compose: bundle "${bundleName}" has no image — no operator ext.image, and the inputs that run in it ` +
        `name ${linked.size} images (${[...linked].map(([ref, names]) => `${names.join(", ")}: ${ref}`).join("; ")}). ` +
        `A bundle runs one image: set image in cluster.toml (ADR-0038, ADR-0089 §5).`
      : `emit-compose: bundle "${bundleName}" has no image — no operator ext.image ` +
        `and no packages[].oci from an input that runs in it (${colocatedInputs.join(", ") || "none"}). ` +
        `Set image in cluster.toml or add an oci package to the input's server.json (ADR-0038).`,
  );
  return ext.image;
}

/**
 * Write the compose service of one bundle instance into `services`. If
 * `tenant` is non-null, this is a perTenant fanout instance — the
 * service + container names get the `-<tenant.name>` suffix, the
 * environment gets `TENANT_ID` + `TENANT_MODE` + `TENANT_MATCH_VALUE`
 * + `TENANT_SOCKET` (Phase 3 piece 1), and, when the bundle declares
 * state, the container mounts its tenant's, `<state>-<tenant>` (ADR-0078
 * §4), which `stateVolumes` records so the top-level `volumes:` section
 * declares it. The bundle's socket directory is still mounted so the
 * router can reach each tenant's per-tenant UDS path.
 *
 * A connection to a tenant's instance hands its source that tenant's
 * socket: the tenant whose dispatch row names the connection's env row
 * (`connectionDial`, ADR-0075 §12).
 *
 * Per cloister-cedcf3 Phase 2 piece 2 + Phase 3 pieces 1, 2, 3.
 */
function emitBundleContainer(services, b, cluster, colocation, tenant, stateVolumes, ociByInput = new Map(), doBindPath = "", ociByBundle = new Map(), warn = console.warn, udsPlan = socketPlan(cluster), netPlan = networkPlan(cluster), pins = { images: new Map(), unpinned: new Map() }, declared = cluster, exists = undefined, secrets = new Map()) {
  const ext = b.kind.external;
  const colocatedInputs = colocation.get(b.name) ?? [];
  const serviceName = tenant ? `${b.name}-${tenant.name}` : b.name;
  const containerName = `cloister-${serviceName}`;
  // ADR-0038: operator ext.image wins; else derive from a linked input's
  // self-declared packages[].oci; else a loud warning + empty image. Either
  // way the lock's digest is what runs when it pins one (ADR-0083 §1).
  const image = resolveBundleImageOrWarn(ext, colocatedInputs, ociByInput, b.name, ociByBundle, warn, pins.images);
  if (image && !parseImageRef(image).digest) {
    pins.unpinned.set(image, [...(pins.unpinned.get(image) ?? []), serviceName]);
  }

  const svc = new ComposeMap()
    .set("image", image)
    .set("pull_policy", "never")
    .set("container_name", containerName);
  // A description is free text, and compose interpolates a label as it does
  // every value: compose-file.mjs writes each as it reads (cloister-cb735c).
  const labels = [
    quoted(`cloister.bundle=${b.name}`),
    quoted(`cloister.tier=${b.tier}`),
    quoted(`cloister.description=${image} — ${b.description}`),
  ];
  if (colocatedInputs.length > 0) labels.push(quoted(`cloister.colocated-inputs=${colocatedInputs.join(",")}`));
  if (b.perTenant === true) labels.push(quoted("cloister.per-tenant=true"));
  if (tenant) {
    labels.push(
      quoted(`cloister.tenant=${tenant.name}`),
      quoted(`cloister.dispatch-mode=${tenant.mode}`),
      quoted(`cloister.dispatch-match=${tenant.matchValue}`),
    );
  }
  svc.set("labels", labels);

  // A bundle that is a Worker reads its connections as service bindings, not
  // variables (ADR-0075 §14). Compose gives the address of each one that
  // leaves its workerd on workerd's command line, after the bundle's args,
  // and the gateway's host the authority of each in its environment
  // (`hostStart`, §18); one to a Worker in the same workerd needs neither.
  // The address is the edge's from here: a socket's path, or a host and port.
  const { flags, environment: hostEnvironment } = hostStart(declared, b, (r) => {
    const edge = connectionEdgeOf(r.bundle, r.connection, netPlan);
    if (!edge) throw new Error(`emit-compose: bundle "${r.bundle}" reads connection "${r.connection}" as "${r.name}", which has no target for env "${netPlan.env}"`);
    return edge.kind === "socket" ? `unix:${edge.path}` : edge.hostPort;
  });
  // What the bundle starts with, as every placement lowers it (`startOf`):
  // its entryPoint is compose's `entrypoint`, which also drops the image's
  // own command, and its args are compose's `command`. Each argument reaches
  // the process as declared: compose-file.mjs escapes what compose would
  // interpolate. An address token in args becomes where compose gives the
  // port: 0.0.0.0 on the container's own networks, 127.0.0.1 inside another's
  // namespace or for a port nothing may reach (ADR-0078 §5).
  const start = startOf(ext, listenAddresses(b, netPlan.env));
  if (start.command.length > 0) svc.set("entrypoint", start.command.map(quoted));
  if (start.args.length > 0) svc.set("command", [...start.args, ...flags].map(quoted));

  // A container is on the networks of its own connections and no others.
  // One that joins another's namespace is on that one's networks instead.
  const nsHost = netPlan.hosts.get(b.name) ?? "";
  if (nsHost) svc.set("network_mode", quoted(`service:${nsHost}`));
  else svc.set("networks", networksFor(serviceName, netPlan));

  // A port reaches the host only if the bundle declares it with
  // `expose = "edge"` (ADR-0069 §2: the one value that means "also from
  // outside"). `httpPort` alone says where the bundle listens and nothing
  // about the host, so it is not published, and the file says so.
  //
  // Published on the host's loopback only, as `cluster up` does for an
  // `edge` port. A port published on every interface is reachable from
  // EVERY container through the host's address, whatever network that
  // container is on, which would undo the per-connection networks above. An
  // operator who wants the port on the LAN says so in a compose overlay. The
  // host port is the port's own number unless the bundle's placement row
  // names another (ADR-0069 §2, amendment 2026-12-09); the container's stays.
  const edge = edgePortsOf(b, netPlan.env);
  if (edge.length > 0 && nsHost) {
    throw new Error(`emit-compose: bundle "${b.name}" declares ${edge.map((p) => `port "${p.name}"`).join(", ")} with expose = "edge", but it runs inside "${nsHost}"'s network namespace and has no ports of its own to publish. Declare the port on "${nsHost}"`);
  }
  if (edge.length > 0 && tenant) {
    // Every tenant's instance would ask for the same host port. Publishing
    // none of them, with a comment, would drop the need the declaration
    // states (ADR-0078).
    throw new Error(`emit-compose: bundle "${b.name}" is perTenant and declares ${edge.map((p) => `port "${p.name}"`).join(", ")} with expose = "edge", and one host port cannot serve every tenant's instance. Reach the tenants through the bundle that dispatches to them, or declare the port expose = "cluster" (ADR-0078)`);
  }
  if (edge.length > 0) svc.set("ports", edge.map((p) => quoted(publishedPort(p.hostPort, p.port))));
  if (ext.httpPort > 0 && !nsHost && !edge.some((p) => p.port === ext.httpPort)) {
    // The bundle's own port row for this listener, when it declares one.
    const row = (b.ports ?? []).find((p) => (p.socket ?? "") === "" && p.port === ext.httpPort);
    svc.note(row
      ? `not published: port "${row.name}" (${ext.httpPort}) is exposed "${row.expose || "none"}", so it is reached through the connections to this bundle only. expose = "edge" publishes it on ${PUBLISH_ADDRESS}`
      : `not published: httpPort ${ext.httpPort} is reached through the connections to this bundle only. A [[bundles.ports]] row for it with expose = "edge" publishes it on ${PUBLISH_ADDRESS}`);
  }

  const mounts = socketMountsFor(serviceName, udsPlan).map((d) => `${d.volume}:${d.dir}`);
  // A declared state is given here, at the path every placement uses
  // (ADR-0078 §4); a tenant's instance is given its tenant's. Nothing else
  // keeps state: a bundle that declares none is given none.
  const state = composeStateMount(b, tenant, serviceName, stateVolumes, doBindPath, exists);
  if (state !== null) mounts.push(state);
  // The gateway's host is given the cluster directory's gateway/, read-only,
  // where the image's command reads its config (ADR-0090 §4). The path is
  // the compose file's own directory's, which compose resolves it against.
  if (gatewayHost(declared)?.name === b.name) mounts.push(`./${GATEWAY_DIRECTORY}:${GATEWAY_MOUNT}:ro`);
  // A declared workspace is given here, at the path every placement uses
  // (ADR-0078).
  const workspace = workspaceAccess(b);
  if (workspace !== "") mounts.push(workspaceMount(workspace));
  if (mounts.length > 0) svc.set("volumes", mounts);

  const envVars = [];
  if (tenant) {
    envVars.push(`TENANT_ID=${tenant.name}`);
    envVars.push(`TENANT_MODE=${tenant.mode}`);
    envVars.push(`TENANT_MATCH_VALUE=${tenant.matchValue}`);
    // TENANT_SOCKET tells this per-tenant container where to bind its
    // UDS: a directory of the tenant's own, mounted into this container
    // and into the bundles whose connection reaches this tenant, and into no
    // other tenant's container (ADR-0075 §5, §12).
    const ownSocket = bindPath(serviceName, udsPlan);
    if (ownSocket) envVars.push(`TENANT_SOCKET=${ownSocket}`);
  }
  // A Worker's rows bound to connections are its bindings, above, and none
  // is a variable. The gateway's host's configuration values are, since its
  // config takes them from its environment (ADR-0090 §5), and so is the
  // authority of each of its bindings' addresses (ADR-0075 §18).
  for (const [name, value] of Object.entries(hostEnvironment)) envVars.push(`${name}=${value}`);
  for (const e of placedEnvRows(b)) {
    const source = envSource(e);
    const where = `emit-compose: bundle "${b.name}" env "${e.name}"`;
    if (source === "secret") {
      // The variable of compose's environment that holds the value
      // (`composeSecrets`, which refused every row it could not name).
      const secret = secrets.get(`${b.name}\u0000${e.name}`);
      if (!secret) throw new Error(`${where} takes its value from secret "${e.secret}", and no variable of compose's environment was named for it`);
      envVars.push(joined(`${e.name}=`, new Required(secret.variable, SECRET_MESSAGE)));
      continue;
    }
    if (source === "connection") {
      const edge = connectionEdgeOf(b.name, e.connection, netPlan);
      if (!edge) throw new Error(`${where} is bound to connection "${e.connection}", which has no target for env "${netPlan.env}"`);
      if (edge.address === "") {
        throw new Error(`${where}: connection "${e.connection}" speaks "${edge.appProtocol}", which has no URL form here. Set the variable with a literal value for this placement (it is reached at ${edge.hostPort})`);
      }
      // A socket's address is its path. toml-to-cluster refuses a `path` on
      // such a row; this keeps the emitter from writing one if handed it.
      if (edge.kind === "socket" && (e.path ?? "") !== "") {
        throw new Error(`${where} appends path "${e.path}" to connection "${e.connection}", whose target is the unix socket ${edge.path}: a socket's address is its path, with nothing to append to`);
      }
      envVars.push(`${e.name}=${edge.address}${e.path ?? ""}`);
      continue;
    }
    // A literal value reaches the process as written: compose-file.mjs
    // escapes each `$`, which compose would read as a variable.
    envVars.push(`${e.name}=${e.value}`);
  }
  if (envVars.length > 0) svc.set("environment", envVars.map((entry) => (typeof entry === "string" ? quoted(entry) : entry)));
  composeLimits(svc, b);
  services.set(serviceName, svc, { spaceBefore: services.size > 0 });
}

/**
 * The volume entry that gives a service its workspace (ADR-0078): the
 * directory WORKSPACE_VARIABLE names, else the compose file's own, bound at
 * WORKSPACE_PATH. Long syntax, so no reader splits the variable's `:-`
 * default on its colon. The one value in the file compose interpolates.
 */
function workspaceMount(access) {
  const mount = new ComposeMap()
    .set("type", "bind")
    .set("source", new Interpolation(WORKSPACE_VARIABLE, "."))
    .set("target", WORKSPACE_PATH);
  if (access === "read") mount.set("read_only", true);
  return mount;
}

/**
 * A service's CPU and memory limits, as the bundle declares them (ADR-0088
 * §3): a CFS quota and period and a byte count, integers the engine applies
 * as given. Not `cpus`, which compose holds as a decimal number, and never a
 * memory suffix, which compose reads in other units than Kubernetes ("512M"
 * is 2^20 bytes to compose and 10^6 to Kubernetes). None when it declares none.
 */
function composeLimits(svc, b) {
  const { cpu, memory } = bundleLimits(b);
  if (!cpu && !memory) return;
  const declared = [cpu ? `cpu ${JSON.stringify(cpu.text)}` : "", memory ? `memory ${JSON.stringify(memory.text)}` : ""].filter(Boolean);
  svc.note(`The bundle's limits, ${declared.join(" and ")}, in the units the engine applies (ADR-0088).`);
  if (cpu) svc.set("cpu_period", CPU_PERIOD_US).set("cpu_quota", cpuQuotaUs(cpu.millicores));
  if (memory) svc.set("mem_limit", quoted(memory.bytes));
}

/**
 * The header lines naming each image this file cannot pin by digest, with the
 * services that run it (ADR-0083 §3). Empty when every image is pinned.
 */
function unpinnedHeader(unpinned) {
  if (unpinned.size === 0) return [];
  return [
    "",
    "Not pinned by digest, so each runs whatever its tag names when compose starts it (ADR-0083):",
    ...[...unpinned].map(([image, services]) => `  - ${image} (${services.join(", ")})`),
    "`cloister cluster resolve` pins an image that names a registry. A bare name is a local build,",
    "which a committed file cannot pin.",
  ];
}

// ── The lock, and the file `cluster generate` writes ─────────────────────

export function parseOciPins(lockText) {
  return ociPins(parseToml(lockText));
}

/**
 * The pins of the cluster.lock.toml at `lockPath`, or none when there is no
 * lock. A lock that does not parse throws, naming the file: it is never read
 * as one with no pins.
 */
export function lockPins(lockPath) {
  if (!existsSync(lockPath)) return { ociByInput: new Map(), ociByBundle: new Map(), images: new Map() };
  try {
    return parseOciPins(readFileSync(lockPath, "utf8"));
  } catch (error) {
    throw new Error(`${lockPath}: ${error.message}`, { cause: error });
  }
}

/**
 * The cluster.compose.yaml `cloister cluster generate` writes: from a parsed
 * cluster.toml, the pins of the lock beside it (`lockPins`), and one setting
 * of the machine, CLOISTER_DO_BIND in `env` (the process environment), which
 * keeps each declared state in a directory under it. `cluster up` renders the
 * file through this before it starts it, so a run starts what generate would
 * write now (ADR-0087).
 */
export function generatedCompose(cluster, pins, { env = process.env, warn = console.warn } = {}) {
  return emitCompose(cluster, pins.ociByInput, {
    ...pins,
    doBindPath: env.CLOISTER_DO_BIND || "",
    exists: existsSync,
    warn,
  });
}
