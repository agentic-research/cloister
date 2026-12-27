// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What an operator is told of a gateway that can check no lease
// (cli/lib/cluster/lease-authority.mjs; ADR-0053, amended 2026-12-27): read
// from this repository's own cluster and each recipe's, and from the cluster
// changed one way at a time.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { linksAndIds } from "../../../lint/lib/markdown.mjs";
import { noLeaseAdmitted } from "../../lib/cluster/lease-authority.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { bundleIn, editToml } from "../fixtures/parsed.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HOST = "cloister-router";
const PAGE = "docs/deployment/cluster-in-a-pod.md";
const HEADING = "ca-bundle-unavailable-503-from-mcp";
const GUIDE = `See https://github.com/agentic-research/cloister/blob/main/${PAGE}#${HEADING} (ADR-0053)`;
const PATHS = "/interlace/peers, /oauth/token, /v2, /vault/proxy, /mcp";
const NO_KEY = `"${HOST}" declares no INTERLACE_ROOT_PUBKEY, the public key of the authority that signs its leases`;
const NO_NOTME = "the cluster gives it no NOTME, the service it asks for that authority's certificates";

const read = (...path) => readFileSync(join(REPO, ...path), "utf8");
const declarationOf = (where) => JSON.parse(read(where, "gateway", "gateway.json"));

/** What the operator of this repository's cluster, changed by `change`, is told. */
const told = async (change = () => {}) => noLeaseAdmitted(await parseTomlToCluster(editToml(read("cluster.toml"), change)), declarationOf("."));
/** The cluster's change that gives its gateway `row` of the key's name. */
const keyed = (row) => (doc) => { bundleIn(doc, HOST).external.env.push({ name: "INTERLACE_ROOT_PUBKEY", ...row }); };
/** The change that takes the gateway's connection to notme away. */
const withoutNotme = (doc) => {
  const host = bundleIn(doc, HOST).external;
  host.env = host.env.filter(({ name }) => name !== "NOTME");
  doc.connections = doc.connections.filter(({ from, name }) => !(from === HOST && name === "notme"));
};

test("a gateway given no authority's key is said to refuse every request that needs a lease, and where", async () => {
  assert.equal(await told(), `the gateway refuses every request that needs a lease (${PATHS}): ${NO_KEY}. ${GUIDE}`);
  assert.equal(await told(keyed({ value: "" })), await told(), "an empty value gives none");
});

test("the guide it names is a page of this repository, at a heading it has", () => {
  assert.ok(linksAndIds(readFileSync(join(REPO, PAGE), "utf8")).ids.has(HEADING));
});

test("nothing is said once it is given one, as a value or as a secret", async () => {
  assert.equal(await told(keyed({ value: randomBytes(32).toString("base64") })), null);
  assert.equal(await told(keyed({ secret: "notme-root", secretKey: "pubkey" })), null);
});

test("a value that is no Ed25519 public key gives it none, and is named by what is wrong with it", async () => {
  const says = (what) => `the gateway refuses every request that needs a lease (${PATHS}): "${HOST}" declares a key it cannot read: INTERLACE_ROOT_PUBKEY ${what}. ${GUIDE}`;
  assert.equal(await told(keyed({ value: "not base64!" })), says("is not base64 (RFC 4648 §4 or §5)"));
  assert.equal(await told(keyed({ value: randomBytes(31).toString("base64") })), says("is 31 bytes, and an Ed25519 public key is 32"));
});

test("a gateway that reaches no notme is told so, with a key or without", async () => {
  const key = keyed({ value: randomBytes(32).toString("base64") });
  assert.equal(await told((doc) => { key(doc); withoutNotme(doc); }), `the gateway refuses every request that needs a lease (${PATHS}): ${NO_NOTME}. ${GUIDE}`);
  assert.equal(await told(withoutNotme), `the gateway refuses every request that needs a lease (${PATHS}): ${NO_KEY}, and ${NO_NOTME}. ${GUIDE}`);
});

test("nothing is said of a gateway none of whose routes asks for a lease, or that no bundle of the cluster runs", async () => {
  const cluster = await parseTomlToCluster(read("cluster.toml"));
  assert.equal(noLeaseAdmitted(cluster, { routes: [{ path: "/health", kind: { health: {} } }] }), null);
  const elsewhere = { ...cluster, bundles: cluster.bundles.filter(({ name }) => name !== HOST) };
  assert.equal(noLeaseAdmitted(elsewhere, declarationOf(".")), null);
});

// None of them can declare the key: each cluster's notme makes its own.
test("each recipe whose gateway asks for a lease is told, and the one that dispatches to its tenants is not", async () => {
  const said = {};
  for (const recipe of ["agent-cluster", "multi-tenant-smoke", "oss-launch-minimal", "rosary-dev"]) {
    const what = noLeaseAdmitted(await parseTomlToCluster(read("recipes", recipe, "cluster.toml")), declarationOf(join("recipes", recipe)));
    said[recipe] = what === null ? null : [what.includes(NO_KEY), what.includes(NO_NOTME)];
  }
  assert.deepEqual(said, { "agent-cluster": [true, false], "multi-tenant-smoke": null, "oss-launch-minimal": [true, true], "rosary-dev": [true, false] });
});
