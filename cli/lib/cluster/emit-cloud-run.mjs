// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lower a bundle placed on Cloud Run to Terraform (ADR-0070 §2, amendment of
// 2027-01-01): a service, or a job when the bundle runs to completion, under a
// service account of its own, with what lets that account read its secrets and
// call the bundles it calls. One file a bundle, for its operator to read, keep
// with their own and apply. Nothing here runs Terraform, and nothing reads the
// file again: `inspect --env` holds the plan that it renders to cluster.toml.
//
// A service's address is known once Google has made the service. So where a
// bundle calls another of its module, the address is a reference to the
// other's resource, and Terraform makes that one first. Of two bundles that
// call each other neither can be first, and a service that is described
// elsewhere is no resource here. Their address is the one that Google says it
// gives a service of that name. The number of its project is in that one, so the
// file looks the project up. So is the address of a service that cloister does
// not place, whose project cluster.toml names, by its ID or by that number.
//
// A database that Cloud SQL runs is dialled at the address it has in a network
// of its operator's. The same module may make that database, and no variable can
// hold what the module makes. So the address is a local value, which can.
//
// What else the module is given, such as its region, is a variable. The file's
// header names each, for the operator to write.

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { httpVersionsOf } from "../app-protocol.mjs";
import { isLocalBuild, parseImageRef } from "../oci-artifact.mjs";
import {
  CLOUD_RUN_PORT, addressPieces, cloudRunNamed, cloudSqlOf, connectionsNamedIn, envSource, instanceLabel, isBundleTarget, isCloudRunTarget, isCloudSqlTarget, isExposed, listenAddresses,
  placementFor, placementManifest, placementName, portsFor, secretIn, targetLabel,
} from "./connections.mjs";
import { placedEnvRows } from "./hosts.mjs";
import { addressInSecret, addressesOf, boundTo, headerOf, limitsOf, requireWorkload, workloadImage } from "./lowered-file.mjs";
import { cloudRunNameProblem, dnsLabelProblem, serviceNameProblem } from "./names.mjs";
import { callsOutside } from "./outside.mjs";
import { needsRoot } from "./privileges.mjs";
import { expression, template, terraformText, textProblem } from "./terraform-text.mjs";

/** What Cloud Run names a service's one port, by the version of HTTP it serves there. */
const WIRES = Object.freeze({ "art.http": "http1", "art.http2": "h2c" });

/**
 * The variables Cloud Run sets in a container itself, and takes from no
 * workload ("The environment variables defined in the container runtime
 * contract are reserved and cannot be set"). A test holds them to the ones
 * `inspect` knows as the platform's (facts/mappings/google.json).
 */
export const SET_BY_CLOUD_RUN = Object.freeze({
  service: ["PORT", "K_SERVICE", "K_REVISION", "K_CONFIGURATION"],
  job: ["CLOUD_RUN_JOB", "CLOUD_RUN_EXECUTION", "CLOUD_RUN_TASK_INDEX", "CLOUD_RUN_TASK_ATTEMPT", "CLOUD_RUN_TASK_COUNT"],
});

/** A secret of Secret Manager, in the service's own project or a named one, and a version of it. */
const SECRET = /^(?:projects\/[A-Za-z0-9.:-]+\/secrets\/)?[A-Za-z0-9_-]{1,255}$/;
const VERSION = /^(?:latest|[1-9][0-9]*)$/;

/** A text that ends where a host begins, in a URL of a scheme that has no TLS. */
const PLAIN_URL = /(?:^|[^a-z0-9+.-])(http|ws):\/\/(?:[^/?#@\s]*@)?$/i;

const TOKENS = "https://docs.cloud.google.com/run/docs/authenticating/service-to-service";
const INGRESS = "https://docs.cloud.google.com/run/docs/securing/ingress";

/** What a bundle's resources are called in the module: its own name, which no other bundle has. */
const localName = (name) => (/^[0-9]/.test(name) ? `_${name}` : name);

const LIST = new Intl.ListFormat("en");
/** Names in words, each quoted. */
const listed = (names) => LIST.format(names.map((name) => `"${name}"`));
/** Services that cloister does not place, in words. */
const services = (of) => `the service${of.length === 1 ? "" : "s"} ${listed(of.map(({ name }) => name))}`;

const comesTo = (items) => (items.length ? [...items, ""] : []);

/**
 * The id of the service account for a workload called `name`. Google takes one
 * of 6 to 30 characters, so a shorter name says where it runs, and a longer one
 * is cut and told from another by eight digits of its SHA-256.
 */
function accountId(name) {
  if (name.length < 6) return `${name}-cloud-run`;
  return name.length <= 30 ? name : `${name.slice(0, 21)}-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
}

/** What the service or job of `bundle` and its account are called in `env`. Throws by name where Google takes no such name, or two bundles would share an account. */
function calledIn(bundle, job, { bundles, env }) {
  const name = placementName(bundle, env);
  const called = `is called ${JSON.stringify(name)} in env "${env}"`;
  const problem = job ? serviceNameProblem(name) : cloudRunNameProblem(name);
  if (problem) {
    throw new Error(`bundle "${bundle.name}" ${called}, and Cloud Run takes no ${job ? "job" : "service"} of that name: it ${problem}. Its placement row's \`name\` says what it is called there`);
  }
  const account = accountId(name);
  const other = bundles.find((b) => b.name !== bundle.name && placementFor(b, env) === "cloudRun" && accountId(placementName(b, env)) === account);
  if (other) {
    throw new Error(
      `bundle "${bundle.name}" ${called} and bundle "${other.name}" ${JSON.stringify(placementName(other, env))}, and both would run as the service account "${account}". ` +
        "Each has an account of its own: give one of the two placement rows another `name`",
    );
  }
  return { name, account };
}

/** The one port a service of `bundle` serves in `env`, with what Cloud Run names it. Throws by name where there is no such port. */
function servedPort(bundle, env) {
  const where = `bundle "${bundle.name}"`;
  const ports = portsFor(bundle, env).filter(isExposed);
  if (ports.length !== 1) throw new Error(`${where} exposes ${ports.length} ports, and a Cloud Run service serves exactly one`);
  const [port] = ports;
  const [version] = httpVersionsOf(port.appProtocol) ?? [];
  if (!version) throw new Error(`${where} port "${port.name}" speaks "${port.appProtocol}", which Cloud Run has no wire for: a service serves HTTP only`);
  if (port.port !== CLOUD_RUN_PORT) {
    throw new Error(
      `${where} port "${port.name}" is dialled on ${port.port} in cluster.toml, but a Cloud Run service is reached on port ${CLOUD_RUN_PORT}. Add a [[bundles.placements.ports]] row to its ` +
        `placement for env "${env}" with name = "${port.name}" and port = ${CLOUD_RUN_PORT}: the bundle's port stays what the workload listens on`,
    );
  }
  return { ...port, wire: WIRES[version] };
}

/** What the bundle called `from` calls in `env`, each with the connection that reaches it. */
const calledBy = (from, { connections, env }) => connections.filter((c) => c.from === from)
  .flatMap((c) => c.targets.filter((t) => t.env === env).map((target) => ({ connection: c.name, target })));

/** The databases that Cloud SQL runs among them. */
const databasesOf = (bundle, at) => calledBy(bundle.name, at).filter(({ target }) => isCloudSqlTarget(target)).map(({ connection, target }) => ({ connection, ...cloudSqlOf(target) }));

/** And the services on Cloud Run that cloister does not place. */
const othersOf = (bundle, at) => calledBy(bundle.name, at).filter(({ target }) => isCloudRunTarget(target))
  .map(({ connection, target }) => ({ connection, ...cloudRunNamed(target), label: targetLabel(target) }));

/**
 * The bundles that `bundle` calls in `env`, each with the connection that
 * reaches it. There is one, since a service has one port and no two connections
 * of a bundle reach the same one:
 *
 *   beside   its file is in the directory of this one, which Terraform reads
 *            as one module, so its service is a resource here
 *   first    it is beside, and does not call `bundle` back, itself or through
 *            another, so Terraform can make it first
 *   inside   it is reached from inside the project's network alone
 */
function calleesOf(bundle, { byName, connections, env }) {
  const moduleOf = (b) => (placementFor(b, env) === "cloudRun" && placementManifest(b, env) !== "" ? posix.dirname(placementManifest(b, env)) : null);
  const called = (name) => calledBy(name, { connections, env }).filter(({ target }) => isBundleTarget(target));
  const home = moduleOf(bundle);
  const reaches = (from, to, seen = new Set([from])) => called(from).some(({ target }) => {
    if (seen.has(target.bundle) || moduleOf(byName.get(target.bundle)) !== home) return false;
    seen.add(target.bundle);
    return target.bundle === to || reaches(target.bundle, to, seen);
  });
  return called(bundle.name).map(({ connection, target }) => {
    const said = `bundle "${bundle.name}": connection "${connection}" reaches ${targetLabel(target)}`;
    const callee = byName.get(target.bundle);
    const kind = placementFor(callee, env);
    if (kind !== "cloudRun") {
      throw new Error(`${said}, which is placed "${kind}" for env "${env}". An address across placements needs LLO's broker, which nothing lowers yet`);
    }
    const beside = moduleOf(callee) === home;
    return {
      connection, bundle: callee.name, name: placementName(callee, env), beside, first: beside && !reaches(callee.name, bundle.name), inside: servedPort(callee, env).expose !== "edge",
    };
  });
}

/**
 * The host of the address that Google says it gives a service by its name, in
 * pieces: of a project with the number `number`, in `region`
 * (https://docs.cloud.google.com/run/docs/triggering/https-request).
 */
export const predictedHost = (name, number, region) => [`${name}-`, number, ".", region, ".run.app"];

/** The address of a service at `host` in each form an address token has (`ADDRESS_FORMS`), in pieces. */
const addressAt = (host, url = ["https://", ...host]) => ({ URL: url, HOST: host, PORT: [String(CLOUD_RUN_PORT)], ADDR: [...host, `:${CLOUD_RUN_PORT}`] });

/** The number of a project that the file looks up as `label`. */
const numberOf = (label) => expression(`data.google_project.${label}.number`);

/** The address of `callee`, in a file that looks its project up as `project`. */
function addressOf({ bundle, name, first }, project) {
  const uri = `google_cloud_run_v2_service.${localName(bundle)}.uri`;
  return first ? addressAt([expression(`trimprefix(${uri}, "https://")`)], [expression(uri)]) : addressAt(predictedHost(name, numberOf(project), expression("var.region")));
}

/** What the file of the bundle whose resources are called `id` looks `project` up as. */
const lookedUpAs = (id, project) => `${id}_${project.replace(/[.:]/g, "_")}`;

/** What the module has of a database's host: a local value that its operator writes, by the instance's connection name. */
const databaseHost = (instance) => `local.cloud_sql_hosts["${instance}"]`;

/** The address of a database, in the same pieces. Its wire has no URL form (`noUrlForm`). */
function databaseAddress({ instance, port }) {
  const host = expression(databaseHost(instance));
  return { HOST: [host], PORT: [String(port)], ADDR: [host, `:${port}`] };
}

/**
 * What the program of `bundle` is started with: its command and arguments, and
 * a block for each variable, with each connection's address as `dialled` has it.
 * `literal`, `bound`, `unset` and `secrets` are what the header says of them.
 * `reads` is the secrets it is given, and `hosts` the connections whose host is
 * in a text of it.
 */
function startOn(bundle, { dialled, env, kind, listen }) {
  const where = `bundle "${bundle.name}"`;
  const { external } = bundle.kind;
  const addresses = listenAddresses(bundle, env);
  const pieces = (declared, what) => addressPieces(declared, `${where} ${what}`, addresses);
  const hosts = new Set();
  const reached = (connection, form, what) => {
    const address = dialled.get(connection);
    if (!address) throw new Error(`${where} ${what}: connection "${connection}" has no target for env "${env}"`);
    if (form !== "PORT") hosts.add(connection);
    return address[form];
  };
  const written = (all, what) => {
    const problem = textProblem(all.map((piece) => (typeof piece === "string" ? piece : "-")).join(""));
    if (problem) throw new Error(`${where} ${what} ${problem}`);
    return template(all);
  };
  const text = (declared, what) => written(pieces(declared, what).flatMap((piece, i, all) => {
    if (typeof piece === "string") return [piece];
    // Of what it dials, a service has a URL.
    const scheme = dialled.get(piece.connection)?.URL && PLAIN_URL.exec(all[i - 1])?.[1].toLowerCase();
    if (scheme) {
      throw new Error(
        `${where} ${what} dials connection "${piece.connection}" by ${scheme}, which has no TLS, and a Cloud Run service is reached by https alone` +
          (scheme === "http" ? `. Write \${CLOISTER_CONNECTION_URL_${piece.connection}} in place of the scheme and the address: it is the whole URL, with each placement's own scheme` : ""),
      );
    }
    return reached(piece.connection, piece.form, what);
  }), what);

  const said = { literal: [], bound: [], unset: [], secrets: [] };
  const tell = (label, named) => (named.length > 0 ? said.bound : said.literal).push(named.length > 0 ? `${label}: ${addressesOf(named)}, in the text cluster.toml gives` : label);
  const args = (external.args ?? []).map((arg, i) => {
    const what = `args[${i}]`;
    if (arg === "") throw new Error(`${where} ${what} is empty, and Terraform's provider for Google leaves out an argument that is`);
    if (connectionsNamedIn(arg).length > 0) tell(what, connectionsNamedIn(arg));
    return text(arg, what);
  });
  const rows = [];
  const reads = new Set();
  for (const row of placedEnvRows(bundle)) {
    const what = `env "${row.name}"`;
    const source = envSource(row, bundle, env);
    const named = connectionsNamedIn(row.value ?? "");
    if (SET_BY_CLOUD_RUN[kind].includes(row.name)) {
      const own = source === "value" ? pieces(row.value ?? "", what) : [];
      if (row.name !== "PORT" || own.length !== 1 || own[0] !== String(listen)) {
        throw new Error(
          `${where} ${what}: Cloud Run sets that variable itself, and takes it from no workload` + (row.name === "PORT" ? `. It is ${listen} there, where the bundle listens, and cluster.toml gives it another value` : ""),
        );
      }
      said.unset.push(`env PORT: Cloud Run sets it itself, to ${listen}`);
    } else if (source === "secret") {
      const { secret, key, placed } = secretIn(row, bundle, env);
      if (!SECRET.test(secret) || !VERSION.test(key)) {
        throw new Error(
          `${where} ${what}: secret "${secret}" version "${key}" cannot name a secret of Secret Manager and a version of it, which is a number or latest` +
            (placed.secret && placed.key ? "" : `. If it goes by another name or version in env "${env}", a [[bundles.placements.secrets]] row says so`),
        );
      }
      rows.push({ type: "env", body: [["name", row.name], { type: "value_source", body: [{ type: "secret_key_ref", body: [["secret", secret], ["version", key]] }] }] });
      reads.add(secret);
      said.secrets.push(
        `env ${row.name}: ${key === "latest" ? "the latest version" : `version ${key}`} of secret "${secret}" in Secret Manager` +
          `${key === "latest" ? ", read when an instance starts" : ""}. Its value is not in cluster.toml${addressInSecret(row, named)}`,
      );
    } else if (source === "connection") {
      rows.push({ type: "env", body: [["name", row.name], ["value", written([...reached(row.connection, "URL", what), row.path ?? ""], what)]] });
      said.bound.push(`env ${row.name}: ${boundTo(row)}`);
    } else {
      rows.push({ type: "env", body: [["name", row.name], ["value", text(row.value ?? "", what)]] });
      tell(`env ${row.name}`, named);
    }
  }
  return { command: external.entryPoint ? [written([external.entryPoint], "entryPoint")] : [], args, rows, reads: [...reads], hosts, said };
}

/**
 * One bundle placed on Cloud Run as the Terraform of its service or job.
 *
 * @param {object} bundle a validated bundle (the zod shape)
 * @param {{bundles: Array, connections: Array, env: string, lock?: object, declared: object}} cluster as
 *   `kubernetesWorkload` takes them (emit-workload.mjs)
 * @returns {string} the file, with a header saying where each part came from
 */
export function cloudRunWorkload(bundle, { bundles, connections, env, lock = {}, declared }) {
  const { external, source } = requireWorkload(bundle, lock, declared);
  const { image, pinnedBy } = workloadImage(source);
  const where = `bundle "${bundle.name}"`;
  if (bundle.workerdServiceName) {
    throw new Error(`${where} names the Worker "${bundle.workerdServiceName}", and a workerd dials its peers by plain HTTP, which no Cloud Run service answers. Nothing lowers one there yet`);
  }
  if (isLocalBuild(image)) {
    throw new Error(`${where} runs the local build "${image}", which names no registry, and Cloud Run pulls each image from one. Push it, and name it there as the bundle's image`);
  }
  const kind = external.runs === "job" ? "job" : "service";
  const { name, account } = calledIn(bundle, kind === "job", { bundles, env });
  const container = (bundle.placements ?? []).find((p) => p.env === env)?.container || bundle.name;
  const unnamed = dnsLabelProblem(container);
  if (unnamed) throw new Error(`${where}: its placement row for env "${env}" calls its container ${JSON.stringify(container)}, and Cloud Run takes a DNS label: it ${unnamed}`);
  const port = kind === "job" ? null : servedPort(bundle, env);
  const id = localName(bundle.name);
  const callees = calleesOf(bundle, { byName: new Map(bundles.map((b) => [b.name, b])), connections, env });
  const databases = databasesOf(bundle, { connections, env });
  const others = othersOf(bundle, { connections, env });
  const dialled = new Map([
    ...callees.map((c) => [c.connection, addressOf(c, id)]),
    ...databases.map((d) => [d.connection, databaseAddress(d)]),
    ...others.map((o) => [o.connection, addressAt(predictedHost(o.name, o.projectNumber || numberOf(lookedUpAs(id, o.project)), o.region))]),
  ]);
  const { command, args, rows, reads, hosts, said } = startOn(bundle, { dialled, env, kind, listen: port?.listen });
  const inward = callees.filter((c) => c.inside).map((c) => c.bundle);
  const numbered = callees.filter((c) => !c.first && hosts.has(c.connection)).map((c) => c.bundle);
  /** Each project of another's whose number is in an address here and not in cluster.toml, with the services it is in the address of. */
  const projects = Map.groupBy(others.filter((o) => o.projectNumber === "" && hosts.has(o.connection)), (o) => o.project);
  const instances = LIST.format(databases.map((d) => instanceLabel(d.instance)));
  const limits = limitsOf(bundle);

  // An image is named by a tag or by a digest there, never by both.
  const { registry, repository, digest } = parseImageRef(image);
  const resource = (type, label, body, note) => ({ type: "resource", labels: [type, label], note, body });
  const member = ["member", expression(`google_service_account.${id}.member`)];
  const run = [
    ["service_account", expression(`google_service_account.${id}.email`)],
    ...(inward.length || databases.length
      ? [{
        type: "vpc_access",
        note: [
          ...(inward.length ? [`${listed(inward)} ${inward.length === 1 ? "answers" : "answer"} only what comes by the project's network.`] : []),
          ...(databases.length ? [`It dials ${instances} at a private address.`] : []),
        ],
        body: [["egress", inward.length ? "ALL_TRAFFIC" : "PRIVATE_RANGES_ONLY"], { type: "network_interfaces", body: [["subnetwork", expression("var.subnetwork")]] }],
      }]
      : []),
    {
      type: "containers",
      body: [
        ["name", container],
        ["image", digest ? `${registry === null ? "" : `${registry}/`}${repository}@${digest}` : image],
        ...(command.length ? [["command", command]] : []),
        ...(args.length ? [["args", args]] : []),
        ...(port ? [{ type: "ports", body: [["name", port.wire], ["container_port", port.listen]] }] : []),
        ...rows,
        ...(Object.keys(limits).length
          ? [{
            type: "resources",
            // "if 'resources' is set, this field must be explicitly set to true to preserve the default behavior"
            ...(port ? { note: ["With cpu_idle it has a CPU only while it answers, as a service with no limits does."] } : {}),
            body: [...(port ? [["cpu_idle", true]] : []), ["limits", limits]],
          }]
          : []),
      ],
    },
  ];
  // The grants that are made before it starts: to read its secrets, and to call
  // each service that is there before it.
  const granted = [
    ...(reads.length ? [`google_secret_manager_secret_iam_member.${id}`] : []),
    ...callees.filter((c) => c.first || !c.beside).map((c) => `google_cloud_run_v2_service_iam_member.${id}_calls_${c.bundle}`),
  ];
  const blocks = [
    ...(numbered.length ? [{ type: "data", labels: ["google_project", id], note: [`Its number is in the address of ${listed(numbered)}.`], body: [] }] : []),
    ...[...projects].map(([project, of]) => ({
      type: "data", labels: ["google_project", lookedUpAs(id, project)], note: [`Its number is in the address of ${services(of)}.`], body: [["project_id", project]],
    })),
    resource("google_service_account", id, [["account_id", account], ["display_name", name]]),
    ...(reads.length
      ? [resource("google_secret_manager_secret_iam_member", id, [
        ["for_each", expression(`toset([${reads.map((secret) => `"${secret}"`).join(", ")}])`)], ["secret_id", expression("each.value")], ["role", "roles/secretmanager.secretAccessor"], member,
      ])]
      : []),
    resource(`google_cloud_run_v2_${kind}`, id, [
      ["name", name],
      ["location", expression("var.region")],
      ...(port ? [["ingress", port.expose === "edge" ? "INGRESS_TRAFFIC_ALL" : "INGRESS_TRAFFIC_INTERNAL_ONLY"]] : []),
      ...(port?.expose === "edge" ? [["invoker_iam_disabled", true]] : []),
      { type: "template", body: port ? run : [{ type: "template", body: run }] },
      ...(granted.length ? [["depends_on", granted.map(expression)]] : []),
    ]),
    ...callees.map((c) => resource("google_cloud_run_v2_service_iam_member", `${id}_calls_${c.bundle}`, [
      ["name", c.beside ? expression(`google_cloud_run_v2_service.${localName(c.bundle)}.name`) : c.name],
      ["location", c.beside ? expression(`google_cloud_run_v2_service.${localName(c.bundle)}.location`) : expression("var.region")],
      ["role", "roles/run.invoker"],
      member,
    ], [`Connection "${c.connection}": it may call "${c.bundle}"${c.inside ? "" : ", as anyone may while the invoker check there is off"}.`])),
  ];

  const callers = [...new Set(connections.filter((c) => c.targets.some((t) => t.env === env && t.bundle === bundle.name)).map((c) => c.from))];
  const header = headerOf({
    name: bundle.name, env, what: `a Cloud Run ${kind}`, external, source, pinnedBy, starts: "when it is deployed",
    declared: [...said.literal, ...Object.keys(limits).map((field) => `its ${field} limit`)],
    written: said.bound,
    unwritten: said.unset,
    provide: [
      "var.region: the region it runs in",
      ...(inward.length || databases.length
        ? [`var.subnetwork: a subnetwork of that region${inward.length ? " with Private Google Access" : ""}${databases.length ? `, in the network that has a private address for ${instances}` : ""}`]
        : []),
      ...databases.filter((d) => hosts.has(d.connection)).map((d) => `${databaseHost(d.instance)}: that instance's address there, or a name for it`),
      ...(numbered.length ? [`the right to read its project, by the Cloud Resource Manager API: the project's number is in the address of ${listed(numbered)}`] : []),
      ...[...projects].map(([project, of]) =>
        `the right to read project "${project}", by the Cloud Resource Manager API: its number is in the address of ${services(of)}. Where you have none, name the project by that number in cluster.toml`),
      ...others.map(({ label }) => `from the owner of ${label}: roles/run.invoker on it for google_service_account.${id}.member, unless anyone may call it`),
      ...callees.filter((c) => !c.beside).map((c) => `the service "${c.name}", which is "${c.bundle}" there, in the same project and region: make it before you apply this`),
      ...said.secrets,
    ],
    tail: [
      ...(kind === "job"
        ? [`Applying this makes the job and does not run it: \`gcloud run jobs execute ${name}\` does.`]
        : port.expose === "edge"
          ? ["Anyone may call it (expose = \"edge\"). To let only the accounts that are granted", "roles/run.invoker on it call it, remove invoker_iam_disabled."]
          : [
            "It is reached from inside the project's network alone (expose = \"cluster\"), by the accounts that",
            `are granted roles/run.invoker on it. Its declared callers: ${callers.length ? listed(callers) : "none"}.`,
          ]),
      "",
      ...comesTo(inward.length || others.length
        ? [
          "Cloud Run answers 403 to a call that carries no ID token, so its program sends one of this",
          `account's with each call of ${[...(inward.length ? [listed(inward)] : []), ...(others.length ? [services(others)] : [])].join(" and ")}:`, TOKENS,
          ...(others.length ? ["A service that anyone may call asks for none."] : []),
        ]
        : []),
      ...comesTo(others.length
        ? [
          `cluster.toml does not say from where ${services(others)} may be reached. One whose ingress is`, "internal takes only what comes by a network that it counts as its own. So a call of such a one has",
          'to leave by that network, through a vpc_access with egress = "ALL_TRAFFIC" and a subnetwork of it:', INGRESS,
        ]
        : []),
      ...comesTo(callsOutside(bundle)
        ? inward.length ? ["It calls hosts outside (outside = \"any\"), and all that it sends leaves by that subnetwork, so its", "network needs a way out, such as a Cloud NAT gateway."] : []
        : ["Nothing here keeps its program from hosts outside, and cluster.toml does not say that it calls any", `${others.length ? "other " : ""}(ADR-0078 §10).`]),
      ...(needsRoot(bundle)
        ? ["It needs root (needsRoot), and it starts as the user that its image names: one that names another", "user than root does not have it there (ADR-0078 §11)."]
        : ["It starts as the user that its image names. Nothing here takes root's rights from an image that", "names none (ADR-0078 §11)."]),
    ],
  });
  return terraformText(header, blocks);
}
