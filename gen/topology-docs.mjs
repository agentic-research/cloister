#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// docs/reference/bundle-topology.md, rendered from cluster.toml (ADR-0087).
//
//   node gen/topology-docs.mjs           write the page
//   node gen/topology-docs.mjs --check   fail if it is stale (the gate)
//
// The page was written by hand and called itself the source of truth. It
// drifted: it listed four bundles where cluster.toml declared five, said mache
// and notme-identity were reached over a unix socket where cluster.toml gives
// them TCP ports, and keyed the credential vault by cluster where the code keys
// it by bundle. cluster.toml is the source (ADR-0074). This renders the page
// from it: the bundles as the parser reads them, the kind and tier wording
// from the published schema, and each environment's connections as
// `cloister cluster graph` prints them. The two cannot disagree.
//
// Prose that states no declared fact (what is not a bundle, what a new bundle
// must state first) is written here, as gen/cli-docs.mjs writes its own.

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeGeneratedFile } from "../cli/lib/atomic-write.mjs";
import { checkableBundle, environmentsOf, placementFor, STRENGTHS } from "../cli/lib/cluster/connections.mjs";
import { clusterGraph, renderGraph } from "../cli/lib/cluster/graph.mjs";
import { hostNameIn, isHosted } from "../cli/lib/cluster/hosts.mjs";
import { tomlSchema } from "../cli/lib/cluster/toml-schema.mjs";
import { resolve as resolveRef } from "../cli/lib/cluster/toml-shape.mjs";
import { parseTomlToCluster } from "../cli/lib/cluster/toml-to-cluster.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = resolve(ROOT, "cluster.toml");
const OUTPUT = resolve(ROOT, "docs/reference/bundle-topology.md");

/**
 * A table cell's text. GitHub splits a row on every `|`, inside a code span
 * too, so it is escaped. A line break would end the row, and no escape keeps
 * it in the cell, so one is refused, naming where it is.
 */
function cell(text, where) {
  const s = String(text);
  if (/[\r\n]/.test(s)) throw new Error(`gen-topology-docs: ${where} holds a line break, which a table cell cannot`);
  return s.replaceAll("|", "\\|");
}

const code = (text) => `\`${text}\``;

/** The kind a parsed bundle is: the one variant its `kind` union holds. */
function kindOf(bundle) {
  return checkableBundle(bundle).kind;
}

/**
 * One port, as the bundle declares it. A Worker inside another bundle's
 * workerd has no listener: its port is its default entrypoint (ADR-0089 §3).
 */
function portText(port, bundle) {
  const where = isHosted(bundle)
    ? "the Worker's default entrypoint, reached through a service binding"
    : port.socket ? `socket ${code(port.socket)}` : `TCP ${port.port}`;
  const facts = [where];
  if (port.appProtocol) facts.push(code(port.appProtocol));
  facts.push(`exposed ${code(port.expose || "none")}`);
  return `${code(port.name)}: ${facts.join(", ")}`;
}

/**
 * What each field of a placement row adds to its cell, in the order a cell
 * states them. A field a row leaves unset adds nothing. `env` is the column
 * the cell is in.
 *
 * Every field of the schema's PlacementSpec is here: `unwordedPlacementFields`
 * names one that is not, and `render` refuses to build the page while there
 * is one. A row was once shown without its `container` and its `secrets`,
 * under a comment that said every field was stated.
 */
export const PLACEMENT_FACTS = Object.freeze({
  env: () => [],
  kind: (row) => [code(row.kind)],
  name: (row) => (row.name ? [`named ${code(row.name)} there`] : []),
  sharesNetworkOf: (row) => (row.sharesNetworkOf ? [`in ${code(row.sharesNetworkOf)}'s network namespace`] : []),
  manifest: (row) => (row.manifest ? [`manifest ${code(row.manifest)}`] : []),
  extraManifests: (row) => ((row.extraManifests ?? []).length ? [`extra manifests ${row.extraManifests.map(code).join(" and ")}`] : []),
  container: (row) => (row.container ? [`its container is ${code(row.container)}`] : []),
  ports: (row) => (row.ports ?? []).map((p) => {
    const changes = [];
    if (p.port) changes.push(`dialled on ${p.port}`);
    if (p.expose) changes.push(`exposed ${code(p.expose)}`);
    return `port ${code(p.name)} ${changes.join(" and ")}`;
  }),
  secrets: (row) => (row.secrets ?? []).map((s) => {
    const reads = [];
    if (s.secret) reads.push(`secret ${code(s.secret)}`);
    if (s.secretKey) reads.push(`key ${code(s.secretKey)}`);
    return `${code(s.variable)} reads ${reads.join(", ")}`;
  }),
});

/** The fields of the schema's PlacementSpec that `PLACEMENT_FACTS` does not word. */
export function unwordedPlacementFields(schema) {
  return Object.keys(schema.$defs.PlacementSpec.properties).filter((field) => !Object.hasOwn(PLACEMENT_FACTS, field));
}

/** One placement row, every field it sets. */
function placementText(row) {
  return Object.values(PLACEMENT_FACTS).flatMap((facts) => facts(row)).join(", ");
}

/**
 * Where a bundle runs in one environment: its row, or what the graph reads
 * without one. A Worker inside another bundle's workerd runs where that
 * bundle does (ADR-0089 §4).
 */
function placementCell(bundle, env, byName) {
  if (isHosted(bundle)) {
    const host = hostNameIn(bundle, byName);
    return `inside ${code(host)}'s workerd: ${placementCell(byName.get(host), env, byName)}`;
  }
  const rows = bundle.placements ?? [];
  if (rows.length === 0) {
    const kind = placementFor(checkableBundle(bundle), env);
    return kind === null ? "not placed (no placement row)" : `${code(kind)} (no placement row)`;
  }
  const row = rows.find((p) => p.env === env);
  return row ? placementText(row) : "not placed";
}

/** A fence that no run of backticks in `body` can close early (CommonMark). */
export function fenced(info, body) {
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`${fence}${info}`, body, fence];
}

/**
 * docs/reference/bundle-topology.md for a parsed cluster.
 *
 * @param {object} cluster the cluster as parseTomlToCluster returns it
 * @param {object} [schema] the published cluster.toml schema
 */
export function render(cluster, schema = tomlSchema()) {
  const unworded = unwordedPlacementFields(schema);
  if (unworded.length > 0) {
    throw new Error(
      `gen-topology-docs: a placement row's ${unworded.map((f) => JSON.stringify(f)).join(", ")} has no wording, so the page would show a ` +
      `row without it. Add it to PLACEMENT_FACTS in gen/topology-docs.mjs`,
    );
  }
  const bundles = cluster.bundles ?? [];
  const byName = new Map(bundles.map((b) => [b.name, b]));
  const bundleDef = schema.$defs.Bundle;
  const out = [];

  out.push("<!-- GENERATED by gen/topology-docs.mjs from cluster.toml — do not edit. -->");
  out.push("<!-- Regenerate: task topology:docs   ·   Drift gate: task topology:docs:check -->");
  out.push("");
  out.push("# Bundle topology");
  out.push("");
  out.push(
    "The bundles the default cluster declares in [`cluster.toml`](../../cluster.toml), " +
    "where each runs, and the connections between them. `cluster.toml` is the source " +
    "([ADR-0074](../adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)). This page is " +
    "rendered from it ([ADR-0087](../adr/0087-a-page-that-restates-a-declaration-is-rendered-from-it.md)), " +
    "so a bundle or connection declared there appears here, or `task lint` fails. " +
    "Each recipe declares its own cluster, in `recipes/<name>/cluster.toml`.",
  );
  out.push("");
  out.push(
    "For the commands that start the cluster, see " +
    "[`docs/deployment/cluster-in-a-pod.md`](../deployment/cluster-in-a-pod.md). " +
    "For using its tools through `/mcp`, see " +
    "[`docs/deployment/secure-art-tools.md`](../deployment/secure-art-tools.md). " +
    "The Durable Objects inside the gateway are listed in " +
    "[`docs/ARCHITECTURE.md`](../ARCHITECTURE.md#runtime-model).",
  );
  out.push("");

  out.push("## Bundles");
  out.push("");
  out.push("| Bundle | Tier | Kind | Ports | What it is |");
  out.push("|---|---|---|---|---|");
  for (const b of bundles) {
    // A bundle that names a Worker runs workerd, or runs inside one.
    const kind = isHosted(b)
      ? `${code(kindOf(b))}, the Worker ${code(b.workerdServiceName)} inside ${code(hostNameIn(b, byName))}`
      : b.workerdServiceName
        ? `${code(kindOf(b))}, runs workerd; its own Worker is ${code(b.workerdServiceName)}`
        : code(kindOf(b));
    const ports = (b.ports ?? []).length ? b.ports.map((p) => portText(p, b)).join("<br>") : "none";
    out.push(
      `| ${cell(code(b.name), `bundle "${b.name}"`)} | ${cell(b.tier, `the tier of "${b.name}"`)} ` +
      `| ${cell(kind, `the kind of "${b.name}"`)} | ${cell(ports, `the ports of "${b.name}"`)} ` +
      `| ${cell(b.description || "", `the description of "${b.name}"`)} |`,
    );
  }
  out.push("");

  // The kinds and what each is, as the schema declares them: one variant of
  // Bundle's `kind` union per enum value, each a definition with a description.
  out.push("A bundle's kind, as [`manifest/cluster.capnp`](../../manifest/cluster.capnp) declares it:");
  out.push("");
  for (const kind of bundleDef.properties.kind.enum) {
    const def = resolveRef(bundleDef.properties[kind], schema);
    const here = bundles.filter((b) => kindOf(b) === kind).map((b) => code(b.name));
    out.push(`- ${code(kind)}: ${def.description} ${here.length ? `Here: ${here.join(", ")}.` : "No bundle here is one."}`);
  }
  out.push("");
  out.push(
    "A bundle whose image runs workerd, as the gateway's does, is `external`, and names its own " +
    "Worker in `workerdServiceName`. A `workerd` bundle is a Worker inside such a bundle's " +
    "workerd, and names that bundle as its host. workerd is a program a placed process runs, " +
    "not a place to run one " +
    "([ADR-0089](../adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md)).",
  );
  out.push("");
  out.push(
    `A bundle's tier: ${bundleDef.properties.tier.description} ` +
    "[ADR-0011](../adr/0011-hypervisor-bundle-boundary.md) gives the three-criterion test. " +
    "The slice-grant enforcement that isolates bundles lives at the binding layer " +
    "([ADR-0013](../adr/0013-slice-grant-enforcement.md)).",
  );
  out.push("");

  const hypervisor = bundles.filter((b) => b.tier === "hypervisor");
  if (hypervisor.length) {
    out.push("### Why each hypervisor-tier bundle is one");
    out.push("");
    out.push("Each says so in its `hypervisorRationale`:");
    out.push("");
    for (const b of hypervisor) {
      out.push(`- **${code(b.name)}**: ${(b.hypervisorRationale || "").split(/\r?\n/).join("\n  ")}`);
    }
    out.push("");
  }

  out.push("## Where each bundle runs");
  out.push("");
  const envs = [...environmentsOf(cluster)].sort();
  if (envs.length === 0) {
    out.push("`cluster.toml` names no environment.");
  } else {
    out.push(
      "One column for each environment `cluster.toml` names. A bundle with no placement " +
      "row is placed as `placementFor` in " +
      "[`cli/lib/cluster/connections.mjs`](../../cli/lib/cluster/connections.mjs) reads it, " +
      "which is what `cloister cluster graph` uses.",
    );
    out.push("");
    out.push(`| Bundle | ${envs.map(code).join(" | ")} |`);
    out.push(`|---|${envs.map(() => "---").join("|")}|`);
    for (const b of bundles) {
      out.push(`| ${code(b.name)} | ${envs.map((env) => cell(placementCell(b, env, byName), `the "${env}" placement of "${b.name}"`)).join(" | ")} |`);
    }
  }
  out.push("");

  out.push("## Connections");
  out.push("");
  const targeted = [...new Set((cluster.connections ?? []).flatMap((c) => (c.targets ?? []).map((t) => t.env)))].sort();
  if (targeted.length === 0) {
    out.push("`cluster.toml` declares no connection with a target.");
    out.push("");
  } else {
    out.push(
      "For each environment a connection targets, what `cloister cluster graph` prints. " +
      "An edge's role is read from the tiers of its ends " +
      "([ADR-0075 §9, §10](../adr/0075-one-graph.md)). Its strength is what stops a bundle " +
      `that is not the declared caller, ${STRENGTHS.map(code).join(" < ")} ` +
      "([ADR-0070 §3](../adr/0070-placements-and-channel-strength.md)), as the placement " +
      "writes it today ([ADR-0075 §3](../adr/0075-one-graph.md)).",
    );
    out.push("");
    for (const env of targeted) {
      out.push(`### Env ${code(env)}`);
      out.push("");
      out.push(...fenced("sh", `cloister cluster graph --env ${env}`));
      out.push("");
      out.push(...fenced("text", renderGraph(clusterGraph(cluster, env))));
      out.push("");
    }
  }

  out.push("## Not a bundle");
  out.push("");
  out.push(
    "`agents/work-board` is intentionally not something Cloister starts or confines. " +
    "It is a local web page: `serve.py` serves the page, and `POST /refresh` runs a " +
    "script that reads GitHub data with `gh`. It does not expose tools over MCP and " +
    "has no `server.json` describing how Cloister should start it. You can run the " +
    "board beside Cloister, but it remains a separate user interface unless it later " +
    "adds an explicit Cloister server contract.",
  );
  out.push("");

  out.push("## Adding a bundle");
  out.push("");
  out.push(
    "A new ART tool joins only once its bundle contract is explicit: packaging artifact, " +
    "launch command, transport, auth material, tool prefix, storage, and " +
    "tenant-isolation posture. [`docs/deployment/secure-art-tools.md`](../deployment/secure-art-tools.md) " +
    "names the tools it covers today.",
  );
  out.push("");
  out.push("Declare the bundle in `cluster.toml`, then regenerate this page:");
  out.push("");
  out.push(...fenced("sh", "task topology:docs"));
  return `${out.join("\n")}\n`;
}

/** The page for the cluster.toml at the repository root. */
export async function renderRepository() {
  return render(await parseTomlToCluster(readFileSync(SOURCE, "utf8")));
}

async function main() {
  const body = await renderRepository();
  if (process.argv.includes("--check")) {
    let current = null;
    try {
      current = readFileSync(OUTPUT, "utf8");
    } catch {
      // lint-allow-silent: an absent file is the drift being reported below,
      // and the message there is more useful than a raw ENOENT.
    }
    if (current !== body) {
      process.stderr.write(
        "gen-topology-docs: DRIFT — docs/reference/bundle-topology.md does not match " +
        "cluster.toml.\n  regenerate: task topology:docs\n",
      );
      process.exit(1);
    }
    process.stdout.write("gen-topology-docs: OK — docs/reference/bundle-topology.md matches cluster.toml\n");
    return;
  }
  writeGeneratedFile(OUTPUT, body);
  process.stdout.write("gen-topology-docs: wrote docs/reference/bundle-topology.md\n");
}

if (startedAsScript(import.meta)) await main();
