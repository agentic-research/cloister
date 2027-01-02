#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/lowered-cloud-run.mjs — apply what `cloister cluster lower` writes for Cloud Run
// (ADR-0070 §2), with OpenTofu and Terraform's provider for Google, to a stand-in for
// Google's API (dev/google-stand-in.mjs), and hold what it was sent to cluster.toml.
//
// It needs no account and no Google Cloud project, and touches none: it shows what the
// provider asks Google for, and not what Google makes of it. Of the cluster in
// test/e2e/lowered-cloud-run it holds that:
//
//   - the files are laid out as `tofu fmt` lays them out, and the module is valid;
//   - `cloister inspect` finds nothing in the plan that cluster.toml rules out or does not
//     declare, and nothing once it is applied. It finds each variable to be its bundle's: in
//     the plan all but those with an address that Google has yet to give, then every one;
//   - one apply makes all of it, each object after what it needs, and a second plan has
//     nothing to change;
//   - each service and job is what its bundle declares: its image by digest, its command, its
//     arguments and variables character for character, its secrets, limits and port, who may
//     reach it, and the network that it reaches the others and its database by;
//   - each account may read the secrets and call the services that cluster.toml gives its
//     bundle, and there is no other grant.
//
// Run: `task smoke:lowered-cloud-run`, with `tofu` on PATH, or TOFU=<path>.

import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readCluster } from "../cli/lib/cluster/cluster-directory.mjs";
import {
  addressPieces, envSource, isBundleTarget, isCloudRunTarget, isCloudSqlTarget, isExposed, listenAddresses, placementFor, placementManifest, placementName, portsFor, secretIn,
} from "../cli/lib/cluster/connections.mjs";
import { importFacts } from "../cli/lib/facts/import.mjs";
import { buildReport } from "../cli/lib/facts/report.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { tofu } from "../gen/facts-sources.mjs";
import { testAuthority } from "../lint/lib/x509.mjs";
import { HOSTS, PROJECTS, READS_SECRETS, hostsOf, standIn } from "./google-stand-in.mjs";
import { cloisterIn, reportOf } from "./live-check.mjs";
import { quoted } from "./process-values.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CLUSTER = join(ROOT, "test/e2e/lowered-cloud-run");
export const ENV = "prod";
/** The project that main.tf names, and the region and subnetwork it is given. */
const [PROJECT, REGION, SUBNETWORK] = ["example-project", "us-central1", "inside"];

const CALLS = "roles/run.invoker";
/** What Cloud Run names a port, by the protocol it carries. */
const WIRES = { "art.http": "http1", "art.http2": "h2c", "art.grpc": "h2c" };

/** Rows by their names. The provider keeps a container's variables as a set, which has no order. */
const byName = (rows) => [...rows].sort((a, b) => (a.name < b.name ? -1 : 1));
const account = (email) => `serviceAccount:${email}`;
const objectName = (kind, name) => `projects/${PROJECT}/locations/${REGION}/${kind}/${name}`;
const secretName = (secret) => (secret.startsWith("projects/") ? secret : `projects/${PROJECT}/secrets/${secret}`);

/** The bundles placed on Cloud Run in `env`, each with what its service or job is called there, and whether `cluster lower` writes it. */
function placedIn({ bundles }, env) {
  return bundles.filter((bundle) => placementFor(bundle, env) === "cloudRun").map((bundle) => ({
    bundle, object: objectName(bundle.kind.external.runs === "job" ? "jobs" : "services", placementName(bundle, env)), lowered: placementManifest(bundle, env) !== "",
  }));
}

/** Each connection that has a target in `env`, with that target. */
const targetsIn = ({ connections }, env) => connections.flatMap(({ from, name, targets }) => targets.filter((t) => t.env === env).map((target) => ({ from, name, target })));

/** A service that cloister does not place, in words, whichever name of its project cluster.toml has. */
const elsewhere = ({ name, region, project }) => `${name} in ${region} of ${PROJECTS[project] ?? project}`;

/**
 * What is there before the module is applied: the services that `cluster lower`
 * writes no file for, and the databases that Cloud SQL runs, each at an address
 * of its own.
 */
export function madeElsewhere(cluster, env) {
  const instances = new Set(targetsIn(cluster, env).filter(({ target }) => isCloudSqlTarget(target)).map(({ target }) => target.cloudSql.instance));
  return {
    services: placedIn(cluster, env).filter(({ lowered }) => !lowered).map(({ object }) => object),
    databases: [...instances].map((instance, i) => ({ instance, address: `10.20.0.${i + 3}` })),
  };
}

/**
 * What a bundle's service or job is by cluster.toml, a label and a text for each
 * part. The host of a service is written as its bundle's name, that of a
 * database as its instance's, and that of a service cloister does not place as
 * `elsewhere` has it, in angle brackets.
 */
function declaredParts({ bundle }, cluster, env) {
  const { external } = bundle.kind;
  const calls = new Map(targetsIn(cluster, env).filter(({ from }) => from === bundle.name).map(({ name, target }) => [name, target]));
  const forms = (target) => {
    const [to, port] = isCloudSqlTarget(target) ? [target.cloudSql.instance, target.cloudSql.port] : [isCloudRunTarget(target) ? elsewhere(target.cloudRun) : target.bundle, 443];
    return { URL: `https://<${to}>`, HOST: `<${to}>`, PORT: String(port), ADDR: `<${to}>:${port}` };
  };
  const addresses = listenAddresses(bundle, env);
  const text = (declared, what) => addressPieces(declared, what, addresses).map((piece) => (typeof piece === "string" ? piece : forms(calls.get(piece.connection))[piece.form])).join("");
  const inside = (target) => isBundleTarget(target) && !portsFor(cluster.bundles.find((b) => b.name === target.bundle), env).some(({ expose }) => expose === "edge");
  const called = [...calls.values()];
  const [port] = portsFor(bundle, env).filter(isExposed);
  return [
    ["image", external.image.replace(/:[^:/@]+@/, "@")],
    ...(external.entryPoint ? [["command[0]", external.entryPoint]] : []),
    ...(external.args ?? []).map((arg, i) => [`args[${i}]`, text(arg, `args[${i}]`)]),
    // Cloud Run sets PORT itself.
    ...byName((external.env ?? []).filter(({ name }) => name !== "PORT")).map((row) => {
      const by = envSource(row, bundle, env);
      const { secret, key } = by === "secret" ? secretIn(row, bundle, env) : {};
      return [`env ${row.name}`, by === "secret" ? `version ${key} of ${secret}` : by === "connection" ? `${forms(calls.get(row.connection)).URL}${row.path ?? ""}` : text(row.value ?? "", `env ${row.name}`)];
    }),
    ...["cpu", "memory"].filter((field) => external.limits?.[field]).map((field) => [`${field} limit`, external.limits[field]]),
    ...(port ? [["port", `${WIRES[port.appProtocol]} ${port.listen}`], ["reached by", port.expose === "edge" ? "INGRESS_TRAFFIC_ALL, by anyone" : "INGRESS_TRAFFIC_INTERNAL_ONLY, by its callers"]] : []),
    ["leaves by", called.some(inside) ? `ALL_TRAFFIC through ${SUBNETWORK}` : called.some(isCloudSqlTarget) ? `PRIVATE_RANGES_ONLY through ${SUBNETWORK}` : "Cloud Run's own network"],
  ];
}

/** What was made, as `declaredParts` gives it, with each of `hosts` as what it is the host of. */
function madeParts(made, hosts) {
  const { containers: [container, ...others], vpcAccess } = made.template.template ?? made.template;
  const text = (sent) => hosts.reduce((all, [host, name]) => all.replaceAll(host, () => `<${name}>`), sent);
  const [port] = container.ports ?? [];
  return [
    ["image", container.image],
    ...(container.command ?? []).map((part, i) => [`command[${i}]`, part]),
    ...(container.args ?? []).map((arg, i) => [`args[${i}]`, arg === null ? "nothing at all" : text(arg)]),
    // An empty value is not sent, and a variable with none is empty.
    ...byName(container.env ?? []).map(({ name, value = "", valueSource }) => [`env ${name}`, valueSource ? `version ${valueSource.secretKeyRef.version} of ${valueSource.secretKeyRef.secret}` : text(value)]),
    ...Object.entries(container.resources?.limits ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)).map(([field, limit]) => [`${field} limit`, limit]),
    ...(port ? [["port", `${port.name} ${port.containerPort}`], ["reached by", `${made.ingress}, by ${made.invokerIamDisabled ? "anyone" : "its callers"}`]] : []),
    ["leaves by", vpcAccess ? `${vpcAccess.egress} through ${vpcAccess.networkInterfaces.map(({ subnetwork }) => subnetwork).join(" and ")}` : "Cloud Run's own network"],
    ...others.map(({ name }) => ["another container", name]),
  ];
}

/** Where two lists of parts differ, a line each. */
function partsThatDiffer(name, declared, made) {
  const lines = [];
  for (let i = 0; i < Math.max(declared.length, made.length); i++) {
    const [[label, text], [as, sent]] = [declared[i] ?? [], made[i] ?? []];
    if (label === as && text === sent) continue;
    lines.push(`"${name}" ${label === undefined ? "declares nothing more" : `declares ${label} ${quoted(text)}`}, and Google is sent ${as === undefined ? "nothing more" : `${as} ${quoted(sent)}`}`);
    // What comes after another label is compared with the wrong one.
    if (label !== as) break;
  }
  return lines;
}

/**
 * How what Google was asked for differs from what cluster.toml declares in
 * `env`, a line each: none when it is the same.
 *
 * @param {object} cluster as `readCluster` gives it
 * @param {string} env
 * @param {{asked: object[], made: Map<string, object>, policies: Map<string, object>}} google as `standIn` gives it
 * @returns {string[]}
 */
export function differences(cluster, env, { asked, made, policies }) {
  const placed = placedIn(cluster, env);
  const lowered = placed.filter((p) => p.lowered);
  // A longer host first: another may end with the whole of a shorter one.
  const hosts = [
    ...placed.flatMap(({ bundle, object }) => hostsOf(object.split("/").at(-1), REGION, PROJECT).map((host) => [host, bundle.name])),
    ...targetsIn(cluster, env).filter(({ target }) => isCloudRunTarget(target)).map(({ target: { cloudRun } }) => [hostsOf(cloudRun.name, cloudRun.region, cloudRun.project)[0], elsewhere(cloudRun)]),
    ...madeElsewhere(cluster, env).databases.map(({ instance, address }) => [address, instance]),
  ].sort(([a], [b]) => b.length - a.length);
  const lines = [];

  const accounts = new Map();
  for (const { bundle, object } of lowered) {
    const own = made.get(object);
    if (!own) {
      lines.push(`"${bundle.name}" has no ${object}`);
      continue;
    }
    lines.push(...partsThatDiffer(bundle.name, declaredParts({ bundle }, cluster, env), madeParts(own, hosts)));
    const { serviceAccount } = own.template.template ?? own.template;
    if ([...accounts.values()].includes(serviceAccount)) lines.push(`"${bundle.name}" runs as ${serviceAccount}, and so does another`);
    accounts.set(bundle.name, serviceAccount);
  }

  // Each grant that cluster.toml calls for: who has which role on what.
  const grants = new Map();
  const grant = (from, role, object, says) => accounts.has(from) && grants.set(`${account(accounts.get(from))} ${role} ${object}`, says);
  const calls = targetsIn(cluster, env).filter(({ target }) => isBundleTarget(target)).map(({ from, target }) => ({ from, to: target.bundle }));
  for (const { from, to } of calls) grant(from, CALLS, placed.find(({ bundle }) => bundle.name === to).object, `"${from}" may call "${to}"`);
  for (const { bundle } of lowered) {
    for (const row of bundle.kind.external.env ?? []) {
      if (envSource(row, bundle, env) !== "secret") continue;
      const { secret } = secretIn(row, bundle, env);
      grant(bundle.name, READS_SECRETS, secretName(secret), `"${bundle.name}" may read ${secret}`);
    }
  }
  const given = new Set([...policies].flatMap(([object, { bindings = [] }]) => bindings.flatMap(({ role, members }) => members.map((member) => `${member} ${role} ${object}`))));
  for (const [key, says] of grants) if (!given.has(key)) lines.push(`cluster.toml has it that ${says}, and nothing grants that`);
  for (const key of given) if (!grants.has(key)) lines.push(`cluster.toml has no use for a grant that is made: ${key}`);

  // A caller starts once it may call, unless the two call each other: then
  // neither is there before the other.
  const nth = (enough) => asked.findIndex(({ method, status, ...request }) => method === "POST" && status === 200 && enough(request));
  for (const { from, to } of calls) {
    if (!accounts.has(from) || calls.some((c) => c.from === to && c.to === from)) continue;
    const object = placed.find(({ bundle }) => bundle.name === to).object;
    const own = placed.find(({ bundle }) => bundle.name === from).object;
    const granted = nth(({ path, body }) => path === `/v2/${object}:setIamPolicy` && body.policy.bindings.some(({ role, members }) => role === CALLS && members.includes(account(accounts.get(from)))));
    const started = nth(({ path, query }) => `${path}/${query.serviceId ?? query.jobId}` === `/v2/${own}`);
    if (granted > started) lines.push(`"${from}" is made before it may call "${to}"`);
  }
  return lines;
}

/** Apply the module, hold it to what it declares, and give the exit status. */
async function main() {
  const { say, check, ended } = reportOf("lowered-cloud-run");
  const work = mkdtempSync(join(tmpdir(), "cloister-lowered-cloud-run-"));
  const [dir, module] = [join(work, "cluster"), join(work, "cluster/cloud-run")];
  const cloister = cloisterIn(dir);
  let google;
  try {
    mkdirSync(module, { recursive: true });
    for (const file of ["cluster.toml", "cloud-run/main.tf"]) copyFileSync(join(CLUSTER, file), join(dir, file));
    cloister("cluster", "lower", "--env", ENV);
    await tofu(["init", "-input=false", "-no-color"], { cwd: module });

    const cluster = await readCluster(dir);
    const authority = testAuthority("lowered-cloud-run");
    const trusted = join(work, "authority.pem");
    writeFileSync(trusted, authority.certificate);
    google = await standIn(authority.issue([...HOSTS]), madeElsewhere(cluster, ENV));
    const there = google.made.size;
    // What the shell holds stays out of it: an operator's may hold what reaches their own projects.
    const env = {
      PATH: process.env.PATH, HOME: work, TMPDIR: work, HTTPS_PROXY: google.url, SSL_CERT_FILE: trusted, GOOGLE_OAUTH_ACCESS_TOKEN: "placeholder",
      TF_VAR_region: REGION, TF_VAR_subnetwork: SUBNETWORK,
    };
    const run = (...args) => tofu([...args, "-no-color"], { cwd: module, env });
    const answerOf = async (...args) => JSON.parse(await tofu(args, { cwd: module, env, stdout: true }));
    /** Has `inspect` read a plan or a state, and holds each variable to be its bundle's, or not to be known for the reason `but`. */
    const inspected = async (name, file, but) => {
      const document = join(work, `${name}.json`);
      const shown = await answerOf("show", "-json", ...file);
      writeFileSync(document, JSON.stringify(shown));
      cloister("inspect", "--terraform", document, "--dir", dir, "--env", ENV, "--fail-on", "undeclared,contradicted");
      const variables = buildReport(importFacts(shown), cluster, { env: ENV }).findings.filter(({ value }) => value?.field === "env");
      const others = variables.filter(({ kind, reason }) => kind !== "evidenced" && !but?.test(reason)).map(({ kind, value, reason }) => `\n  ${value.bundle} ${value.name}: ${kind}: ${reason}`);
      check(variables.length > 0 && others.length === 0, `the ${name} shows each variable to be its bundle's${but ? ", but for what Google has yet to give" : ""}${others.join("")}`);
    };

    await run("fmt", "-check", "-diff");
    say("ok    the files are laid out as `tofu fmt` lays them out");
    const { valid, diagnostics } = await answerOf("validate", "-json");
    check(valid && diagnostics.length === 0, `the module is valid${diagnostics.map(({ severity, summary, detail }) => `\n  ${severity}: ${summary}: ${detail}`).join("")}`);

    await run("plan", "-input=false", "-out=first.plan");
    await inspected("plan", ["first.plan"], /known only after apply/);
    await run("apply", "-input=false", "first.plan");
    await inspected("state", []);
    await run("plan", "-input=false", "-out=second.plan");
    const again = (await answerOf("show", "-json", "second.plan")).resource_changes.filter(({ change }) => change.actions.some((action) => action !== "no-op"));
    check(again.length === 0, `a second plan has nothing to change${again.map(({ address, change }) => `\n  ${address}: ${change.actions.join(", ")}`).join("")}`);

    const differs = differences(cluster, ENV, google);
    check(differs.length === 0, `Google is asked for what cluster.toml declares${differs.map((line) => `\n  ${line}`).join("")}`);
    check(google.refused.length === 0, `no other host is asked for anything${google.refused.map((host) => `\n  ${host}`).join("")}`);
    return ended(`${google.made.size - there} objects, as cluster.toml declares them`);
  } finally {
    for (const { method, path, status } of google?.asked ?? []) if (status !== 200) say(`      the stand-in answered ${status} to ${method} ${path}`);
    await google?.close();
    rmSync(work, { recursive: true, force: true });
  }
}

if (startedAsScript(import.meta)) process.exit(await main());
