// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:tenant-docs holds docs/tenants/ to what this repository's gateway
// serves (lint/tenant-docs.mjs).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { trackedFiles } from "../lib/tracked-files.mjs";
import { main, tenantProblems } from "../tenant-docs.mjs";
import { repository } from "./fixtures/repository.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** What `main` answers for `root`, and what it says on standard error. */
async function run(t, root) {
  const said = t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
  const status = await main(root);
  return { status, said: said.mock.calls.map(({ arguments: [line] }) => line).join("\n") };
}

/** This repository's cluster directory and its tenant pages, `change`d, as a repository of the test's own. */
function shipped(t, change = {}) {
  const paths = ["cluster.toml", "cluster.lock.toml", ...trackedFiles(REPO_ROOT, "docs/tenants")];
  const files = { ...Object.fromEntries(paths.map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")])), ...change };
  return repository(t, Object.fromEntries(Object.entries(files).filter(([, text]) => text !== null)));
}

test("each tenant of this repository's gateway has a page, and each page is a tenant's", async (t) => {
  assert.deepEqual(await run(t, REPO_ROOT), { status: 0, said: "" });
  // It holds them: with none, each is asked for.
  const none = Object.fromEntries(trackedFiles(REPO_ROOT, "docs/tenants").map((path) => [path, null]));
  const { status, said } = await run(t, shipped(t, { ...none, "docs/tenants/README.md": "" }));
  assert.equal(status, 1);
  const asked = [...said.matchAll(/ has no page: docs\/tenants\/(\S+)$/gm)].map(([, page]) => page);
  // One of each sort: an input's, a backend's of the gateway's own, a route's.
  for (const page of ["llo-mcp.md", "bead-mcp.md", "identity-bridge.md"]) assert.ok(asked.includes(page), said);
});

test("a cluster directory that cannot be read is no answer", async (t) => {
  const { status, said } = await run(t, shipped(t, { "cluster.toml": "no toml" }));
  assert.equal(status, 2);
  assert.match(said, /^lint:tenant-docs: .*cluster\.toml/);
});

/** A page with one table, whose first column is headed `heading` and holds `cells`. */
const page = (heading, ...cells) =>
  [`| ${heading} | What it is |`, "|---|---|", ...cells.map((cell) => `| ${cell} | … |`), ""].join("\n");

const LISTS = { routes: { bridge: "bridge.md" }, kept: { "elsewhere.md": "a cluster of another's" } };

/** A gateway with a tenant of each sort, each with its page. */
const held = (over = {}) => ({
  cluster: { routes: [{ kind: { health: null } }, { kind: { bridge: null } }, { kind: { mcp: { backends: [{ name: "own" }] } } }] },
  lock: { generatedBackends: [{ input: "server", name: "read" }, { input: "server", name: "write" }, { input: "other", name: "other" }] },
  kinds: ["health", "mcp", "bridge", "relay"],
  ...over,
  pages: new Map(Object.entries({
    "README.md": page("Kind", "`health`", "`relay`"),
    "bridge.md": "",
    "elsewhere.md": "",
    "other-mcp.md": "",
    "own-mcp.md": "",
    "server-mcp.md": page("Group", "`read`", "`write`"),
    ...over.pages,
  }).filter(([, text]) => text !== null)),
});

test("a tenant with no page, and a page of no tenant, are each named", () => {
  assert.deepEqual(tenantProblems(held(), LISTS), []);
  assert.deepEqual(tenantProblems(held({ lock: null, pages: { "server-mcp.md": null, "other-mcp.md": null } }), LISTS), []);
  assert.deepEqual(tenantProblems(held({ pages: { "bridge.md": null, "own-mcp.md": null, "server-mcp.md": null, "stale.md": "" } }), LISTS), [
    "[inputs.server] has no page: docs/tenants/server-mcp.md",
    "a route of kind bridge has no page: docs/tenants/bridge.md",
    'the backend "own" has no page: docs/tenants/own-mcp.md',
    "docs/tenants/stale.md is the page of nothing cluster.toml declares",
  ]);
});

test("a page kept for another's cluster is refused once it goes, or once this one declares it", () => {
  assert.deepEqual(tenantProblems(held({ pages: { "elsewhere.md": null } }), LISTS), ["KEPT names elsewhere.md, and there is no such page"]);
  assert.deepEqual(tenantProblems(held(), { ...LISTS, kept: { "own-mcp.md": "stale" } }), [
    'KEPT names own-mcp.md, which the backend "own" needs',
    "docs/tenants/elsewhere.md is the page of nothing cluster.toml declares",
  ]);
});

test("the index says of each kind of route that serves no tenant what it serves", () => {
  assert.deepEqual(tenantProblems(held({ kinds: ["health", "mcp", "relay", "new"] }), LISTS), [
    "TENANT_ROUTES names bridge, which is no kind of route",
    "docs/tenants/README.md has no row for new, a kind of route of the gateway's own",
  ]);
  assert.deepEqual(tenantProblems(held({ pages: { "README.md": page("Kind", "`health`", "`mcp`", "`bridge`", "`health`", "`relay`") } }), LISTS), [
    "docs/tenants/README.md:4: mcp is not a kind of route of the gateway's own",
    "docs/tenants/README.md:5: bridge is not a kind of route of the gateway's own",
    "docs/tenants/README.md:6: health has a row on line 3 too",
  ]);
});

test("a page's table of groups has a row for each backend its input brings", () => {
  assert.deepEqual(tenantProblems(held({ pages: { "server-mcp.md": page("Group", "`read`", "`gone`"), "own-mcp.md": page("Group", "`own`") } }), LISTS), [
    "docs/tenants/own-mcp.md:3: own is not a group its input brings",
    "docs/tenants/server-mcp.md:4: gone is not a group its input brings",
    "docs/tenants/server-mcp.md has no row for write, a group its input brings",
  ]);
});
