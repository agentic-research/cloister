#!/usr/bin/env node
// lint/tenant-docs.mjs
//
// Each tenant of this repository's gateway has a page in docs/tenants/, and
// each page there is a tenant's (cloister-c9df61).
//
// A tenant is what the gateway serves that is not its own machinery:
//
//   - an MCP server: an input whose server.json gives the gateway backends
//     (each a `[[generatedBackends]]` row of cluster.lock.toml that names its
//     input), or a backend cluster.toml declares on a `/mcp` route. Its page
//     is named for it, `<name>-mcp.md`, so an input that brings ten backends
//     has one;
//   - what a kind of route serves at paths of its own (`TENANT_ROUTES`).
//
// Two tables are held beside them, each read with a Markdown parser:
//
//   - the index's, headed `Kind`, has a row for each other kind of route the
//     schema declares, the gateway's own, and for nothing else. So a new kind
//     fails here until someone has said which it is;
//   - a page's, headed `Group`, has a row for each backend its input brings,
//     and for nothing else. So an upgrade that brings another fails here until
//     the page says what it does.
//
// A page of something this repository's cluster does not declare is listed in
// `KEPT` with why, and is refused there once the page goes or the cluster
// declares it. That the index has a row for each page is
// lint/test/readme-files.test.mjs's to hold, and what a page says is for its
// reviewer.
//
// Exits 0 when all of it holds, 1 when it does not, and 2 when the cluster
// directory cannot be read, a lock that is not its cluster.toml's included.

import { readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readResolvedCluster } from "../cli/lib/cluster/cluster-lock.mjs";
import { capnpSchema, resolve as definition, taggedUnion } from "../cli/lib/cluster/toml-shape.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { readMarkdown, textOf } from "./lib/markdown.mjs";
import { trackedFiles } from "./lib/tracked-files.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The pages, from the repository's root, and their index. */
const PAGES = "docs/tenants";
const INDEX = "README.md";

/** Each kind of route that serves a tenant at paths of its own, and that tenant's page. */
const TENANT_ROUTES = Object.freeze({ wellKnownIdentityBridge: "identity-bridge.md" });

/** Each page of a tenant this repository's cluster does not declare, and why it is kept. */
const KEPT = Object.freeze({
  "notme-proxy-mcp.md": "a cluster with a udsForward or leylineNet backend declares this companion as its page says (ADR-0005), and none this repository ships has one",
});

/** The page of the MCP server cluster.toml calls `name`. */
const pageOf = (name) => `${name}-mcp.md`;

/** Every kind of route the schema declares. */
function routeKinds() {
  const schema = capnpSchema();
  return taggedUnion(definition(schema.$defs.Route.properties.kind, schema)).map(({ tag }) => tag);
}

/**
 * What does not hold of a cluster's tenant pages.
 *
 * @param {object} has
 * @param {{ routes: { kind: object }[] }} has.cluster
 * @param {{ generatedBackends: { input: string, name: string }[] } | null} has.lock
 * @param {string[]} has.kinds every kind of route there is
 * @param {Map<string, string>} has.pages each page's text by its name, the index's included
 * @param {{ routes?: Record<string, string>, kept?: Record<string, string> }} [lists]
 * @returns {string[]}
 */
export function tenantProblems({ cluster, lock, kinds, pages }, { routes = TENANT_ROUTES, kept = KEPT } = {}) {
  const needed = new Map();
  const groups = new Map();
  for (const { input, name } of lock?.generatedBackends ?? []) {
    needed.set(pageOf(input), `[inputs.${input}]`);
    groups.set(pageOf(input), [...(groups.get(pageOf(input)) ?? []), name]);
  }
  for (const { kind } of cluster.routes) {
    for (const { name } of kind.mcp?.backends ?? []) needed.set(pageOf(name), `the backend "${name}"`);
    const [tag] = Object.keys(kind);
    if (Object.hasOwn(routes, tag)) needed.set(routes[tag], `a route of kind ${tag}`);
  }

  const found = [];
  for (const [page, declaredBy] of needed) {
    if (!pages.has(page)) found.push(`${declaredBy} has no page: ${PAGES}/${page}`);
    if (Object.hasOwn(kept, page)) found.push(`KEPT names ${page}, which ${declaredBy} needs`);
  }
  for (const page of pages.keys()) {
    if (page !== INDEX && !needed.has(page) && !Object.hasOwn(kept, page)) {
      found.push(`${PAGES}/${page} is the page of nothing cluster.toml declares`);
    }
  }
  for (const page of Object.keys(kept)) {
    if (!pages.has(page)) found.push(`KEPT names ${page}, and there is no such page`);
  }
  for (const kind of Object.keys(routes)) {
    if (!kinds.includes(kind)) found.push(`TENANT_ROUTES names ${kind}, which is no kind of route`);
  }

  // The `/mcp` route's tenants are its backends.
  const own = kinds.filter((kind) => kind !== "mcp" && !Object.hasOwn(routes, kind));
  found.push(...rowProblems(INDEX, tablesHeaded(pages.get(INDEX) ?? "", "Kind"), own, "a kind of route of the gateway's own"));
  for (const [page, text] of pages) {
    const tables = tablesHeaded(text, "Group");
    if (tables.length > 0) found.push(...rowProblems(page, tables, groups.get(page) ?? [], "a group its input brings"));
  }
  return found;
}

/** A page's tables whose first column is headed `heading`. */
function tablesHeaded(text, heading) {
  return readMarkdown(text).tables.filter((table) => textOf(table.header[0].pieces) === heading);
}

/**
 * How a page's tables fall short of one row for each of `names`, each of which
 * is `what`. A row's first cell is its name.
 */
function rowProblems(page, tables, names, what) {
  const found = [];
  const lineOf = new Map();
  for (const [cell] of tables.flatMap((table) => table.rows)) {
    const name = textOf(cell.pieces);
    const at = `${PAGES}/${page}:${cell.line}`;
    if (!names.includes(name)) found.push(`${at}: ${name} is not ${what}`);
    else if (lineOf.has(name)) found.push(`${at}: ${name} has a row on line ${lineOf.get(name)} too`);
    else lineOf.set(name, cell.line);
  }
  for (const name of names) {
    if (!lineOf.has(name)) found.push(`${PAGES}/${page} has no row for ${name}, ${what}`);
  }
  return found;
}

/** The pages `root` tracks, by name, each with its text. */
function trackedPages(root) {
  return new Map(trackedFiles(root, PAGES).map((path) => [posix.relative(PAGES, path), readFileSync(join(root, path), "utf8")]));
}

/**
 * Say what does not hold of `root`'s tenant pages, and return the exit status.
 *
 * @param {string} root
 * @returns {Promise<number>}
 */
export async function main(root) {
  let resolved;
  try {
    resolved = await readResolvedCluster(root);
  } catch (error) {
    console.error(`lint:tenant-docs: ${error.message}`);
    return 2;
  }
  const pages = trackedPages(root);
  const found = tenantProblems({ ...resolved, kinds: routeKinds(), pages });
  for (const problem of found) console.error(`  ✗ ${problem}`);
  if (found.length > 0) {
    console.error(`lint:tenant-docs: ${found.length} problem(s). ${PAGES}/${INDEX} says how a tenant is added.`);
    return 1;
  }
  console.log(`lint:tenant-docs: OK — each tenant of the gateway's has its page, of the ${pages.size - 1} in ${PAGES}/`);
  return 0;
}

if (startedAsScript(import.meta)) process.exitCode = await main(REPO_ROOT);
