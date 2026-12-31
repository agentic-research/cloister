/**
 * The text of a cluster's compose file, `cluster.compose.yaml`, from a parsed
 * cluster. Tenancy-aware per ADR-0030 §A1 + §A5 (cloister-0ecb6c).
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
 *   - A bundle that declares `perTenant = true` runs once per tenant: one
 *     service for each `tenantDispatch` row that reaches it
 *     (`tenantInstances`, connections.mjs; ADR-0034).
 *
 * Targets the Compose specification — no docker-specific directives. `cloister
 * cluster up` has Docker Compose run it, by podman or docker, and no other
 * compose (ADR-0009).
 */

import { existsSync } from "node:fs";
import { linkedImages, parseImageRef, resolveBundleImage } from "../oci-artifact.mjs";
import { NO_HOST_ADDRESS, PUBLISH_ADDRESS, attachedAs, connectionEdgeOf, edgePortsOf, publishedPort, networkPlan, networksFor } from "./http-networks.mjs";
import { composeView, secretVariableLines, secretVariables } from "./compose-placement.mjs";
import { COMPOSE_ENV, STRENGTHS, envSource, isExposed, isSocketPort, listenAddresses, placedTenants, rowValue, startOf } from "./connections.mjs";
import { hostNameOf, inputHosts, placedEnvRows } from "./hosts.mjs";
import { hostStart } from "./worker-connections.mjs";
import { bindPath, connectionSocketExposure, socketMountsFor, socketPlan } from "./socket-dirs.mjs";
import { WORKSPACE_PATH, WORKSPACE_USER_VARIABLE, WORKSPACE_VARIABLE, workspaceAccess } from "./workspace.mjs";
import { BUNDLE_LABEL } from "./compose-containers.mjs";
import { ComposeMap, Interpolation, Required, composeText, joined, quoted } from "./compose-file.mjs";
import { STATE_PATH } from "./state.mjs";
import { GATEWAY_DIRECTORY, GATEWAY_MOUNT, gatewayHost } from "./gateway-host.mjs";
import { composeStateMount } from "./compose-state.mjs";
import { ROOT, heldTo } from "./compose-privileges.mjs";
import { relayService } from "./compose-relay.mjs";
import { CPU_PERIOD_US, bundleLimits, cpuQuotaUs } from "./limits.mjs";
import { needsRoot, rightsOf } from "./privileges.mjs";
import { inStartOrder } from "./start-order.mjs";

/**
 * Every connection with a target in the compose env is one this emitter
 * lowers, or it says why not, by name. Nothing is left as an env row with no
 * network, or no mounted socket directory, behind it.
 */
function assertConnectionsLowered(netPlan, udsPlan, view) {
  for (const edge of netPlan.edges) {
    const where = `emit-compose: connection "${edge.connection}" (${edge.from} → ${edge.to}) for env "${COMPOSE_ENV}"`;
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
          `Add \`[[bundles.placements]] env = "${COMPOSE_ENV}", kind = "compose"\` to "${edge.missing}"` +
          (gone.kind === null ? "" : `, or remove the connection's target in env "${COMPOSE_ENV}": ${broker.charAt(0).toLowerCase()}${broker.slice(1)}`),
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
    // Any other edge is a network of its two ends and no one else, which holds
    // it as strongly as an edge is held (ADR-0075 §6), so it is below no floor.
  }
}

/**
 * The hosts whose Workers dial one another have an order they can be started
 * in (ADR-0075 §23), which compose would refuse the file without.
 *
 * @param {Map<string, string[]>} after the services each host is started after
 */
function assertStartOrder(after) {
  const found = inStartOrder([...after.keys()], (service) => after.get(service) ?? []);
  if (!("cycle" in found)) return;
  throw new Error(
    `emit-compose: ${found.cycle.join(" → ")}: each of these is started after the next, whose name its workerd looks up once, as it starts, ` +
      "so there is no order to start them in (ADR-0075 §23). A port served on a unix socket (`socket` on its [[bundles.ports]] row) is dialled by its path, and is waited for by nothing",
  );
}

/** What compose prints when it refuses to start without a secret's variable. */
const SECRET_MESSAGE = "set it to the secret this file's header names";

/**
 * The secret rows of the bundles compose runs, each as the variable of
 * compose's environment that holds its value, or a refusal by name
 * (`secretVariables`, ADR-0074 §4). The row is written `NAME=${variable:?…}`,
 * so the file holds the variable's name and never its value, and compose
 * refuses to start while the variable is unset or empty.
 *
 * @returns {Map<string, {variable: string, secret: string, key: string, bundle: string, row: string}>}
 *   keyed `bundle\0row`
 */
function composeSecrets(cluster) {
  try {
    return secretVariables(cluster.bundles);
  } catch (error) {
    throw new Error(`emit-compose: ${error.message}`, { cause: error });
  }
}

/** The header lines naming each variable compose takes a secret from, and what reads it. */
function secretsHeader(secrets) {
  const lines = secretVariableLines(secrets);
  if (lines.length === 0) return [];
  return [
    "",
    "Secrets. Compose takes each from the environment it runs in, or the .env file",
    "beside this one, and refuses to start while one is unset or empty. This file",
    "names each and holds no value (ADR-0074 §4):",
    ...lines.map((l) => `  ${l.text}`),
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
  const view = composeView(declared);
  const cluster = view.cluster;
  const warn = opts.warn ?? console.warn;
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

  // The image each bundle runs, as the lock pins it, and each image this file
  // cannot pin, with the services that run it, which its header names
  // (ADR-0083). A bundle's image is resolved once, so one that has none is
  // said once, however many of its instances run.
  const pins = { ociByInput, ociByBundle: opts.ociByBundle ?? new Map(), images: opts.images ?? new Map() };
  const images = new Map();
  const unpinned = new Map();
  const imageOf = (b, service) => {
    if (!images.has(b.name)) images.set(b.name, resolveBundleImageOrWarn(b, colocation.get(b.name) ?? [], pins, warn));
    const image = images.get(b.name);
    if (image && !parseImageRef(image).digest) unpinned.set(image, [...(unpinned.get(image) ?? []), service]);
    return image;
  };

  // One volume per socket directory, mounted only into the bundles that bind
  // in it or have a connection to one that does (ADR-0075 §5, §11).
  const udsPlan = socketPlan(cluster);
  // One network per pair of bundles a connection joins, holding its two ends
  // and no one else; no service is left on compose's shared `default`
  // (ADR-0075 §6, §7).
  const netPlan = networkPlan(cluster);
  assertConnectionsLowered(netPlan, udsPlan, view);
  // The variable that holds each secret a bundle reads, or a refusal by name.
  const secrets = composeSecrets(cluster);
  // A relay runs the image the gateway's host runs, by the same reference
  // (ADR-0091): it is where cloister's own programs are.
  const relayImage = (b, relay) => {
    const host = gatewayHost(declared);
    if (host === null) {
      throw new Error(
        `emit-compose: bundle "${b.name}" serves port "${relay.name}" on loopback alone (loopbackOnly), and compose presents it with a relay ` +
          `that runs the image of the bundle that runs the gateway's Worker. No bundle of this cluster does (ADR-0091)`,
      );
    }
    return imageOf(host, relay.service);
  };

  // The file is one document, built here and written by compose-file.mjs,
  // which escapes every value compose would otherwise interpolate.
  const header = [
    "AUTO-GENERATED by cloister cluster generate. Do NOT edit by hand.",
    "Regenerate via `cloister cluster generate` after editing cluster.toml.",
    "",
    `Cluster: ${cluster.metadata.name} v${cluster.metadata.version}`,
    `${cluster.bundles.length} bundle(s), ${netPlan.edges.length} connection(s) for env "${COMPOSE_ENV}"`,
  ];
  if ((cluster.inputs ?? []).length > 0) {
    header.push(`${cluster.inputs.length} input(s); each runs in its tenancy host, in the bundle of its name, or outside the cluster (ADR-0089 §5)`);
  }
  header.push("", `Runs the bundles placed "compose" for env "${COMPOSE_ENV}".`);
  for (const s of view.skipped) header.push(`Not run: ${s.name} — ${s.reason}.`);
  header.push(...secretsHeader(secrets));

  const root = new ComposeMap().set("name", cluster.metadata.name);
  const services = new ComposeMap();
  root.set("services", services, { spaceBefore: true });

  // The state each service keeps, by name, in emission order (ADR-0078 §4):
  // the `volumes:` section at the end of the file declares each one, and no
  // name is kept by two services.
  const stateVolumes = new Map();

  // The services each host of a Worker is started after (ADR-0075 §23).
  const after = new Map();

  const file = { declared, services, after, stateVolumes, doBindPath, exists, colocation, udsPlan, netPlan, secrets, imageOf, relayImage };
  for (const b of cluster.bundles) {
    if (!("external" in b.kind)) {
      // A Worker inside another bundle's workerd has no service: it runs in
      // its host's container (ADR-0089 §3).
      continue;
    }
    // A perTenant bundle runs one container per tenant, and has one at least.
    const tenants = b.perTenant === true ? placedTenants(b.name, cluster) : [null];
    for (const tenant of tenants) emitBundleContainer(b, tenant, file);
  }
  assertStartOrder(after);
  header.push(...unpinnedHeader(unpinned));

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
  // either — rosary and cloister-router are 65532, notme's images are 1000,
  // mache uses a named user. So there is no single owner to chown to.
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
    for (const n of netPlan.networks) {
      const network = new ComposeMap().note(n.for).set("driver", "bridge");
      if (n.internal) {
        network.set("internal", true).set("enable_ipv6", false)
          .set("driver_opts", new ComposeMap().set(NO_HOST_ADDRESS, "true"));
      }
      networks.set(n.name, network);
    }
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
 *   4. else warn loudly and return an empty one — `compose up` fails, not
 *      this emitter, and a blank image is never shipped silently.
 */
function resolveBundleImageOrWarn({ name: bundleName, kind: { external } }, colocatedInputs, { ociByInput, ociByBundle, images }, warn) {
  const image = resolveBundleImage(external.image, colocatedInputs, ociByInput, bundleName, ociByBundle, images);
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
  return "";
}

/**
 * Write the compose service of one bundle instance into the file's `services`.
 * If `tenant` is non-null, this is a perTenant fanout instance — the
 * service name gets the `-<tenant.name>` suffix, the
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
 *
 * @param {object} b the bundle
 * @param {{name: string, mode: string, matchValue: string} | null} tenant
 * @param {object} file what every service of the file is written from: what
 *   `emitCompose` read or worked out of the cluster, and the parts of the file
 *   this adds to
 */
function emitBundleContainer(b, tenant, { declared, services, after, stateVolumes, doBindPath, exists, colocation, udsPlan, netPlan, secrets, imageOf, relayImage }) {
  const ext = b.kind.external;
  const colocatedInputs = colocation.get(b.name) ?? [];
  const serviceName = tenant ? `${b.name}-${tenant.name}` : b.name;
  const image = imageOf(b, serviceName);

  // No `container_name`: compose names the container within the file's
  // project, as it names each volume and network the file declares, so two
  // clusters on one engine whose bundles share a name both run (ADR-0078 §7).
  const svc = new ComposeMap()
    .set("image", image)
    .set("pull_policy", "never");
  // A description is free text, and compose interpolates a label as it does
  // every value: compose-file.mjs writes each as it reads (cloister-cb735c).
  const labels = [
    quoted(`${BUNDLE_LABEL}=${b.name}`),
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

  // The program keeps the rights its bundle declares, and those its ports ask
  // for, and no others (ADR-0078 §11).
  if (needsRoot(b)) {
    svc.note("Started as root, whose rights it keeps over the files and users of its container (needsRoot, ADR-0078 §11).");
    svc.set("user", ROOT);
  }
  heldTo(svc, rightsOf(b, COMPOSE_ENV));

  // A bundle that is a Worker reads its connections as service bindings, not
  // variables (ADR-0075 §14). Compose gives the address of each one that
  // leaves its workerd on workerd's command line, after the bundle's args,
  // and the gateway's host the authority of each in its environment, with the
  // name its networks give it (`hostStart`, §18); one to a Worker in the same
  // workerd needs neither. The address is the edge's from here: a socket's
  // path, or a host and port. The name is the service's, by which every
  // container on a network of the host finds it.
  const dialled = new Set();
  const { flags, environment: hostEnvironment } = hostStart(declared, b, (r) => {
    const edge = connectionEdgeOf(r.bundle, r.connection, netPlan);
    if (!edge) throw new Error(`emit-compose: bundle "${r.bundle}" reads connection "${r.connection}" as "${r.name}", which has no target for env "${COMPOSE_ENV}"`);
    if (edge.kind === "socket") return `unix:${edge.path}`;
    dialled.add(attachedAs(edge.service, netPlan));
    return edge.hostPort;
  }, serviceName);
  // workerd looks up each name on its command line once, as it starts, and
  // dials the address it found from then on. So the host is started after each
  // service that answers to one, and `cluster up` makes it anew whenever it
  // makes one of those anew (`leftBehind`, compose-containers.mjs; ADR-0075
  // §23).
  if (dialled.size > 0) {
    after.set(serviceName, [...dialled].sort());
    svc.note("Started after these, whose names its workerd looks up once, as it starts (ADR-0075 §23).");
    svc.set("depends_on", after.get(serviceName));
  }
  // What the bundle starts with, as every placement lowers it (`startOf`):
  // its entryPoint is compose's `entrypoint`, which also drops the image's
  // own command, and its args are compose's `command`. Each argument reaches
  // the process as declared: compose-file.mjs escapes what compose would
  // interpolate. An address token in args, or in an env row's value below,
  // becomes where compose gives the port: 0.0.0.0 on the container's own
  // networks, 127.0.0.1 for a port nothing may reach or its program serves on
  // loopback alone (ADR-0078 §5, ADR-0091).
  const addresses = listenAddresses(b, COMPOSE_ENV);
  const start = startOf(ext, addresses);
  if (start.command.length > 0) svc.set("entrypoint", start.command.map(quoted));
  if (start.args.length > 0) svc.set("command", [...start.args, ...flags].map(quoted));

  // A container is on the networks of its own connections, and on one of its
  // own with a way out if it calls hosts outside the cluster or its port is
  // published (ADR-0078 §10). It is on no others. The first relay of a bundle
  // with a port its program serves on loopback alone holds the namespace the
  // others and the bundle's own container join, and is on those networks under
  // the bundle's name (ADR-0091).
  const holder = attachedAs(serviceName, netPlan);
  const relays = (netPlan.relays.get(serviceName) ?? []).map((relay) => [relay.service, relayService(relay, b.name, relayImage(b, relay))]);
  for (const [name, service] of [[serviceName, svc], ...relays]) {
    if (name !== holder) service.set("network_mode", quoted(`service:${holder}`));
  }
  const attached = relays[0]?.[1] ?? svc;
  const networks = networksFor(holder, netPlan);
  attached.set("networks", relays.length === 0
    ? networks
    : networks.reduce((map, name) => map.set(name, new ComposeMap().set("aliases", [serviceName])), new ComposeMap()));

  // A port reaches the host only if the bundle declares it with
  // `expose = "edge"` (ADR-0069 §2: the one value that means "also from
  // outside"), and the file says of each other TCP port that it does not.
  //
  // Published on the host's loopback only, as `cluster up` does for an
  // `edge` port. A port published on every interface is reachable from
  // EVERY container through the host's address, whatever network that
  // container is on, which would undo the per-connection networks above. An
  // operator who wants the port on the LAN says so in a compose overlay. The
  // host port is the port's own number unless the bundle's placement row
  // names another (ADR-0069 §2, amendment 2026-12-09); the container's stays.
  const edge = edgePortsOf(b);
  if (edge.length > 0 && tenant) {
    // Every tenant's instance would ask for the same host port. Publishing
    // none of them, with a comment, would drop the need the declaration
    // states (ADR-0078).
    throw new Error(`emit-compose: bundle "${b.name}" is perTenant and declares ${edge.map((p) => `port "${p.name}"`).join(", ")} with expose = "edge", and one host port cannot serve every tenant's instance. Reach the tenants through the bundle that dispatches to them, or declare the port expose = "cluster" (ADR-0078)`);
  }
  if (edge.length > 0) attached.set("ports", edge.map((p) => quoted(publishedPort(p.hostPort, p.port))));
  for (const p of (b.ports ?? []).filter((port) => !isSocketPort(port) && port.expose !== "edge")) {
    svc.note(
      `not published: port "${p.name}" (${p.port}) is exposed ` +
        (isExposed(p) ? `"${p.expose}", so it is reached through the connections to this bundle only` : `"none", so no connection reaches it`) +
        `. expose = "edge" publishes it on ${PUBLISH_ADDRESS}`,
    );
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
  // A declared workspace is given here, at the path every placement uses, to
  // a bundle that runs as the user its variable names (ADR-0078 §3).
  const workspace = workspaceAccess(b);
  if (workspace !== "") {
    svc.set("user", new Interpolation(WORKSPACE_USER_VARIABLE, ""));
    mounts.push(workspaceMount(workspace));
  }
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
      if (!edge) throw new Error(`${where} is bound to connection "${e.connection}", which has no target for env "${COMPOSE_ENV}"`);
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
    // Its own value reaches the process as declared: compose-file.mjs
    // escapes each `$`, which compose would read as a variable.
    envVars.push(`${e.name}=${rowValue(e, addresses)}`);
  }
  if (envVars.length > 0) svc.set("environment", envVars.map((entry) => (typeof entry === "string" ? quoted(entry) : entry)));
  composeLimits(svc, b);
  for (const [name, service] of [[serviceName, svc], ...relays]) services.set(name, service, { spaceBefore: services.size > 0 });
}

/**
 * The volume entry that gives a service its workspace (ADR-0078): the
 * directory WORKSPACE_VARIABLE names, else the compose file's own, bound at
 * WORKSPACE_PATH. Long syntax, so no reader splits the variable's `:-`
 * default on its colon.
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

// ── The file `cluster generate` writes ───────────────────────────────────

/**
 * The cluster.compose.yaml `cloister cluster generate` writes: from a parsed
 * cluster.toml, the pins of the lock beside it (`ociPins` of the lock
 * `readLock` reads, ../oci-artifact.mjs and ./lockfile.mjs), and one setting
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
