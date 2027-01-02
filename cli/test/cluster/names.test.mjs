// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a cluster, and a bundle of it, may be called (ADR-0078 §7). Which names
// compose takes is asked of a real one by dev/compose-up-images.mjs.
//
// Run with: node --test cli/test/cluster/names.test.mjs

import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { clusterDirectories } from "../../../lint/lib/clusters.mjs";
import { readCluster } from "../../lib/cluster/cluster-directory.mjs";
import {
  cloudRunNameProblem, clusterNameProblem, dnsLabelProblem, instanceNameProblem, isProjectNumber, projectProblem, regionProblem, serviceNameProblem,
} from "../../lib/cluster/names.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

const cluster = (name, ...bundles) => `[metadata]\nname = ${JSON.stringify(name)}\nversion = "0.0.1"\n\n${bundles.join("\n")}`;
const bundle = (name, ...rows) => `[[bundles]]\nname = ${JSON.stringify(name)}\ntier = "cluster"\n${rows.join("\n")}\n`;
const image = '\n[bundles.external]\nimage = "example.com/tool:1"\n';
const tool = (name) => bundle(name, 'kind = "external"', image);

test("a cluster's name is one compose takes as it is written, and any other is refused, saying why (ADR-0078 §7)", async () => {
  for (const name of ["shop", "my_shop", "my-shop", "shop-", "shop_", "0shop", "x".repeat(70)]) {
    assert.equal((await parseTomlToCluster(cluster(name, tool("tool")))).metadata.name, name);
  }
  const refused = {
    Shop: 'contains "S" (allowed: a-z, 0-9, hyphen, underscore)',
    "my shop": 'contains " " (allowed: a-z, 0-9, hyphen, underscore)',
    "a.b": 'contains "." (allowed: a-z, 0-9, hyphen, underscore)',
    "caf\u00e9": 'contains "\u00e9" (allowed: a-z, 0-9, hyphen, underscore)',
    "-shop": 'starts with "-", not a letter or a digit',
    _shop: 'starts with "_", not a letter or a digit',
  };
  for (const [name, why] of Object.entries(refused)) {
    await assert.rejects(parseTomlToCluster(cluster(name, tool("tool"))), new Error(
      `metadata.name ${JSON.stringify(name)} ${why}. Compose runs a cluster as the project of its name, and keeps its state ` +
        "under it (ADR-0078 §7). If this cluster has run, name it as compose did, and it keeps its state: `docker compose ls --all` lists the name",
    ));
  }
});

test("a bundle's name is a DNS label, whatever runs it and whether or not a connection touches it (ADR-0078 §7)", async () => {
  const rows = {
    "one nothing places or touches": tool,
    // `cluster k8s` writes it to a directory of its name: "../escape" would be one outside --out.
    "one placed kubernetes": (name) => bundle(name, 'kind = "external"', image, '[[bundles.placements]]\nenv = "prod"\nkind = "kubernetes"\nmanifest = "tool.yaml"\n'),
    "a Worker inside another's workerd": (name) =>
      `${bundle("edge", 'kind = "external"', 'workerdServiceName = "edge"', image.replace("\nimage", () => '\nargs = ["serve", "/etc/edge/config.capnp"]\nimage'))}\n` +
      bundle(name, 'kind = "workerd"', 'workerdServiceName = "tool"', '\n[bundles.workerd]\nhost = "edge"\n'),
  };
  const refused = {
    "../escape": 'contains "." (allowed: a-z, 0-9, hyphen)',
    "a/b": 'contains "/" (allowed: a-z, 0-9, hyphen)',
    Tool: 'contains "T" (allowed: a-z, 0-9, hyphen)',
    "a b": 'contains " " (allowed: a-z, 0-9, hyphen)',
    a_b: 'contains "_" (allowed: a-z, 0-9, hyphen)',
    "a$(id)": 'contains "$" (allowed: a-z, 0-9, hyphen)',
    "-tool": "starts or ends with a hyphen",
    "tool-": "starts or ends with a hyphen",
    ["x".repeat(64)]: "is 64 characters (at most 63)",
  };
  for (const [what, declare] of Object.entries(rows)) {
    for (const name of ["tool", "0-tool", "x".repeat(63)]) {
      const read = await parseTomlToCluster(cluster("shop", declare(name)));
      assert.ok(read.bundles.some((b) => b.name === name), `${what}: ${name}`);
    }
    for (const [name, why] of Object.entries(refused)) {
      await assert.rejects(parseTomlToCluster(cluster("shop", declare(name))), new Error(
        `bundle ${JSON.stringify(name)}: its name ${why}. A bundle's name is a DNS label, since each placement names what ` +
          "it makes for the bundle after it: a service, a socket, a directory, a namespace (ADR-0078 §7)",
      ), `${what}: ${name}`);
    }
  }
});

/** A character of each kind a rule names, and the ones beside each range. */
const characters = [..."`az{/09:-_.AZ@[ \u00e9"];

test("each rule takes the names its pattern does, of every one of up to three characters", () => {
  const rules = [
    [dnsLabelProblem, /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/],
    [serviceNameProblem, /^[a-z]([a-z0-9-]*[a-z0-9])?$/],
    [cloudRunNameProblem, /^[a-z]([a-z0-9-]*[a-z0-9])?$/],
    [regionProblem, /^[a-z]+-[a-z0-9-]*[a-z0-9]$/],
    [projectProblem, /^[a-z0-9.-]+(:[a-z0-9.-]+)*$/],
    [clusterNameProblem, /^[a-z0-9][a-z0-9_-]*$/],
  ];
  let names = [""];
  for (let length = 0; length <= 3; length++) {
    for (const [problem, pattern] of rules) {
      for (const name of names) assert.equal(problem(name) === null, pattern.test(name), `${problem.name}(${JSON.stringify(name)})`);
    }
    for (const name of names) assert.equal(isProjectNumber(name), /^[0-9]+$/.test(name), `isProjectNumber(${JSON.stringify(name)})`);
    names = names.flatMap((name) => characters.map((ch) => name + ch));
  }
});

test("a service on Cloud Run has a name of at most 49 characters, in one region of Google Cloud's, and of a project that says which it is", () => {
  assert.deepEqual([49, 50, 64].map((length) => cloudRunNameProblem("r".repeat(length))), [null, "is 50 characters (at most 49)", "is 64 characters (at most 63)"]);
  for (const region of ["us-central1", "europe-west12", "northamerica-northeast2", "me-central2"]) assert.equal(regionProblem(region), null, region);
  const none = "is not the name of a region, such as us-central1";
  // Where a service of several regions is said to be, a place of several, and an area whose name has a digit.
  assert.deepEqual(["global", "us", "us1-central"].map(regionProblem), [none, none, none]);
  assert.deepEqual(["", ":shop", "example.com:", "example.com::shop", "my_shop"].map(projectProblem), [
    "is empty", ...Array(3).fill("has nothing on one side of a colon"), 'contains "_" (allowed: a-z, 0-9, hyphen)',
  ]);
});

test("a Cloud SQL instance's connection name is taken as its pattern does, of two to four parts of at most a character", () => {
  const parts = ["", ...characters];
  const pattern = /^([a-z0-9.-]+:)+[a-z0-9-]+:[a-z][a-z0-9-]*$/;
  let names = parts;
  for (let more = 1; more <= 3; more++) {
    names = names.flatMap((name) => parts.map((part) => `${name}:${part}`));
    for (const name of names) assert.equal(instanceNameProblem(name) === null, pattern.test(name), JSON.stringify(name));
  }
  // An instance's ID is held to its end.
  assert.deepEqual(["shop:us-central1:orders-2", "shop:us-central1:orders_db"].map(instanceNameProblem), [null, 'contains "_" (allowed: a-z, 0-9, hyphen)']);
});

// Two clusters of one name are one project to compose: an `up` of either acts on both.
test("this repository's own cluster and each recipe's have a name of their own (ADR-0078 §7)", async () => {
  const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const directories = clusterDirectories(repository);
  assert.ok(directories.length > 1);
  const names = await Promise.all(directories.map(async (dir) => (await readCluster(join(repository, dir))).metadata.name));
  assert.deepEqual([...new Set(names)], names);
});
