#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/lowered-gateway.mjs — place this checkout's gateway on a Kubernetes
// cluster, as an operator does, and have it serve what cluster.toml declares,
// before an edit of it and after (ADR-0090 §4).
//
// dev/lowered-kind.sh applies what cloister lowers of bundles that run a test
// image. This is the bundle that runs the gateway, beside an authority of this
// script's in notme's place, its key pinned as an operator pins one:
//
//   1. `cluster lower` writes the manifest of each. The gateway's port is
//      published at a node port (dev/publish-node-port.mjs), and `cluster k8s
//      --fail-on unknown` writes what is applied
//   2. a kind cluster is created from the kind.conf written beside that, the
//      gateway's image, which no registry holds, is loaded into it, and
//      apply.sh applies the rest
//   3. the gateway relays the CA bundle of its authority, at the address that
//      lowering wrote. A caller with no lease is refused, and one that its
//      lease admits is listed the tools that are declared, and writes a bead
//   4. with nothing changed, writing and applying all of it again leaves the
//      gateway its pod
//   5. while the authority is gone, the gateway relays nothing, and once it is
//      there again, at another address, the gateway finds it, by the same pod
//      (ADR-0075 §24)
//   6. once a route is taken out of cluster.toml, one apply ends that pod and
//      starts another, which serves that route no more and finds the bead that
//      the first one wrote (ADR-0078 §4)
//
// Needs kind (0.32 or newer), kubectl, docker, and the gateway's image: `task
// image:load` first. Run from the repository root: `task
// smoke:lowered-gateway`. KEEP_CLUSTER=1 leaves the kind cluster up.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { COMPOSE_ENV } from "../cli/lib/cluster/connections.mjs";
import { runsGateway } from "../cli/lib/cluster/hosts.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { testAuthority } from "../test/helpers/lease-cert.ts";
import { cloisterIn, reportOf, until } from "./live-check.mjs";
import { publishNodePort } from "./publish-node-port.mjs";
import { BEADS, callerOf, namesIn, page, withAuthority } from "./real-gateway.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KIND = "cloister-lowered-gateway";
const CONTEXT = `kind-${KIND}`;
/** The environment of cluster.toml that the kind cluster is. */
export const ENV = "kind";
/** The node port that kind.conf publishes on this host's loopback. */
export const NODE_PORT = 30087;
const GATEWAY = `http://127.0.0.1:${NODE_PORT}`;

/** The routes the gateway is given, by kind: what its other routes reach is not placed here. */
const ROUTES = ["health", "wellKnownMcpRegistry", "serviceBindingProxy", "mcp"];

/**
 * This checkout's declaration, `document`, with the bundle that runs the
 * gateway and its notme alone, each placed on Kubernetes, and an authority in
 * notme's place (`withAuthority`). What holds the edge between them there is a
 * NetworkPolicy, so that is what the connection asks for (ADR-0070 §3).
 *
 * @returns {{document: object, gateway: string, identity: string}} the
 *   declaration, and the names of the two bundles
 */
export function onKubernetes(document, pinned) {
  const gateway = document.bundles.find(runsGateway);
  withAuthority(document, gateway.name, pinned);
  const given = ["NOTME", "INTERLACE_ROOT_PUBKEY"];
  gateway.external.env = gateway.external.env.filter(({ name }) => given.includes(name));
  const { connection } = gateway.external.env.find(({ name }) => name === "NOTME");
  const edge = document.connections.find(({ from, name }) => from === gateway.name && name === connection);
  const target = edge.targets.find(({ env }) => env === COMPOSE_ENV);
  const identity = document.bundles.find(({ name }) => name === target.bundle);
  for (const bundle of [gateway, identity]) bundle.placements = [{ env: ENV, kind: "kubernetes", manifest: `${bundle.name}.yaml` }];
  const routes = document.routes.filter(({ kind }) => ROUTES.includes(kind));
  for (const { mcp } of routes.filter(({ kind }) => kind === "mcp")) {
    const own = mcp.backends.flatMap(({ durableObject }) => (durableObject?.tools ?? []).map(({ name }) => name));
    mcp.attests = mcp.attests.filter(({ tool }) => own.includes(tool));
  }
  return {
    document: {
      metadata: document.metadata, bundles: [gateway, identity], routes,
      connections: [{ ...edge, minStrength: "policy", targets: [{ ...target, env: ENV }] }],
      gateway: { metadata: document.gateway.metadata },
    },
    gateway: gateway.name, identity: identity.name,
  };
}

/** The names of the tools that the routes of a declaration name, sorted. */
export const toolsOf = ({ routes }) => routes.flatMap(({ mcp }) => (mcp?.backends ?? []).flatMap(({ durableObject }) => durableObject.tools.map(({ name }) => name))).sort();

/** Place the gateway, hold it to what it declares, and give the exit status. */
async function main() {
  const { say, check, failures, ended } = reportOf("lowered-gateway");
  const work = mkdtempSync(join(tmpdir(), "cloister-lowered-gateway-"));
  const [dir, out] = [join(work, "cluster"), join(work, "k8s")];
  const toml = join(dir, "cluster.toml");
  const cloister = cloisterIn(dir);
  const run = (program, ...args) => execFileSync(program, args, { stdio: ["ignore", "inherit", "inherit"] });
  const kubectl = (...args) => execFileSync("kubectl", ["--context", CONTEXT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 }).trim();

  const authority = await testAuthority();
  const pinned = { key: authority.masterPubkeyB64Std, bundle: JSON.stringify(await authority.caBundle()) };
  const { document, gateway, identity } = onKubernetes(parseToml(readFileSync(join(ROOT, "cluster.toml"), "utf8")), pinned);

  /** Write what cluster.toml declares now, and what is applied of it. */
  const written = () => cloister("cluster", "k8s", "--env", ENV, "--out", out, "--fail-on", "unknown");
  /** Apply it, and wait until each bundle has the pod that it asks for, and the gateway answers. */
  async function applied() {
    run("sh", join(out, "apply.sh"), "--context", CONTEXT);
    for (const name of [gateway, identity]) kubectl("rollout", "status", `deployment/${name}`, "-n", name, "--timeout=180s");
    return until(60_000, () => page(GATEWAY, "/health"), ({ status }) => status === 200);
  }
  /** The pods of the gateway's bundle, whose namespace holds no others, that are not being ended: each one's UID. */
  const pods = () => JSON.parse(kubectl("get", "pods", "-n", gateway, "-o", "json")).items
    .filter(({ metadata }) => metadata.deletionTimestamp === undefined).map(({ metadata }) => metadata.uid);
  const caBundle = (enough) => until(60_000, () => page(GATEWAY, `${document.routes.find(({ kind }) => kind === "serviceBindingProxy").path}/internal/ca-bundle`), enough);
  const addressOf = (name) => kubectl("get", "service", name, "-n", name, "-o", "jsonpath={.spec.clusterIP}");

  try {
    mkdirSync(dir);
    writeFileSync(toml, stringifyToml(document));
    cloister("cluster", "lower", "--env", ENV);
    const manifest = join(dir, `${gateway}.yaml`);
    writeFileSync(manifest, publishNodePort(readFileSync(manifest, "utf8"), document.bundles[0].ports[0].name, NODE_PORT));
    written();

    spawnSync("kind", ["delete", "cluster", "--name", KIND], { stdio: "ignore" });
    run("kind", "create", "cluster", "--name", KIND, "--config", join(out, "kind.conf"), "--wait", "120s");
    run("kind", "load", "docker-image", document.bundles[0].external.image, "--name", KIND);
    const health = await applied();
    check(health.status === 200, `the gateway answers /health with ${health.status} ${health.text.slice(0, 200)}`);

    const relayed = await caBundle(({ text }) => text === pinned.bundle);
    check(relayed.text === pinned.bundle, `the gateway relays the CA bundle of ${identity}, at ${addressOf(identity)} (${relayed.status})`);
    const unleased = await fetch(`${GATEWAY}/mcp`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), signal: AbortSignal.timeout(10_000),
    });
    const refusal = JSON.parse(await unleased.text());
    check(unleased.status === 401 && refusal.error?.code === -32001, `a caller with no lease is refused: ${unleased.status} ${JSON.stringify(refusal.error)}`);
    const { ask, does } = callerOf(GATEWAY, authority);
    const declared = toolsOf(document);
    const listing = await ask("tools/list", {});
    check(JSON.stringify(namesIn(listing)) === JSON.stringify(declared), `a caller that its lease admits is listed ${namesIn(listing).join(", ") || JSON.stringify(listing.error)}`);
    for (const row of BEADS) {
      const { ok, line } = await does(row);
      check(ok, line);
    }

    const first = pods();
    check(first.length === 1, `the gateway has ${first.length} pod`);
    const same = (now) => JSON.stringify(now) === JSON.stringify(first);
    written();
    await applied();
    check(same(pods()), "with nothing changed, writing and applying all of it again leaves the gateway its pod");

    const was = addressOf(identity);
    kubectl("delete", "deployment,service", identity, "-n", identity, "--wait=true");
    const gone = await caBundle(({ status }) => status !== 200);
    check(gone.status === 502, `while ${identity} is gone, the gateway answers for it ${gone.status} ${gone.text.slice(0, 200)}`);
    await applied();
    const back = await caBundle(({ text }) => text === pinned.bundle);
    check(back.text === pinned.bundle && same(pods()), `the gateway finds ${identity}, which was at ${was}, at ${addressOf(identity)}, and has the pod it had`);

    const registry = document.routes.find(({ kind }) => kind === "wellKnownMcpRegistry");
    const servers = `${registry.path}/v0.1/servers`;
    const served = await page(GATEWAY, servers);
    writeFileSync(toml, stringifyToml({ ...document, routes: document.routes.filter((route) => route !== registry) }));
    written();
    await applied();
    const [left, now] = [await page(GATEWAY, servers), pods()];
    check(
      served.status === 200 && left.status === 404 && now.length === 1 && !same(now),
      `the gateway answers ${servers} with ${served.status}, and, once its route is taken out and that is applied, with ${left.status}, by another pod`,
    );
    const { ok, line } = await does(BEADS.at(-1));
    check(ok, `that pod has the state of the one before it: ${line}`);
  } catch (error) {
    check(false, error.stack);
  } finally {
    if (failures.length > 0) {
      for (const args of [
        ["get", "pods,services,persistentvolumeclaims", "-A", "-o", "wide"], ["logs", "-n", gateway, `deployment/${gateway}`, "--tail=60"],
        ["get", "events", "-A", "--sort-by=.lastTimestamp"],
      ]) spawnSync("kubectl", ["--context", CONTEXT, ...args], { stdio: ["ignore", "inherit", "inherit"] });
    }
    if (process.env.KEEP_CLUSTER === "1") say(`left running: kind delete cluster --name ${KIND}`);
    else spawnSync("kind", ["delete", "cluster", "--name", KIND], { stdio: "ignore" });
    rmSync(work, { recursive: true, force: true });
  }
  return ended("this checkout's gateway, placed on Kubernetes, serves what cluster.toml declares, before an edit of it and after");
}

if (startedAsScript(import.meta)) process.exitCode = await main();
