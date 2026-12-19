// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference path="../bundle-globals.d.ts" />
//
// gateway/gateway.json, the gateway's declaration (ADR-0090 §2): the
// `Cloister.Gateway` value of manifest/cloister.capnp in capnp's JSON form,
// rendered from cluster.toml's [[routes]] and [gateway] and the lock's
// [[generated_backends]] rows. `cloister cluster generate` writes it into a
// cluster directory, and the gateway reads it when it starts: on workerd from
// gateway/config.capnp beside it, which embeds it, and on Cloudflare from the
// import built into the Worker (src/cloudflare.ts).
//
// It is checked before it is written, by the function the gateway reads it
// with (`readGatewayDeclaration`, src/manifest/declaration.ts), so a
// declaration the gateway would refuse is refused where it is made.
//
// The file holds the declaration's minimal form: an object key whose value is
// its type's zero ("", 0, false, []) is left out, and a reader takes the
// schema's default for it. Every default manifest/cloister.capnp declares is
// its type's zero, and the render refuses a declaration whose minimal form
// reads back different, so it fails if one ever is not. A field reaches the
// file only when it is set, so a file a newer `cloister` writes stays
// readable by an older gateway unless it uses what the older one lacks.

import { existsSync, readFileSync } from "node:fs";

import { parse as parseToml } from "smol-toml";

import { loadClusterSchema } from "./cluster-schema.mjs";
import { GATEWAY_DIRECTORY, GATEWAY_FILES } from "./gateway-host.mjs";

/** Where a cluster directory keeps the gateway's declaration. */
export const GATEWAY_DECLARATION = `${GATEWAY_DIRECTORY}/${GATEWAY_FILES.declaration}`;

// ── The gateway's code, as the CLI runs it ────────────────────────────────

/**
 * @typedef {{
 *   parseGatewayDeclaration: typeof import("../../../src/manifest/declaration.ts").parseGatewayDeclaration,
 *   readGatewayDeclaration: typeof import("../../../src/manifest/declaration.ts").readGatewayDeclaration,
 *   toolSchemas: Readonly<Record<string, unknown>>,
 * }} GatewayCode
 */

/** @type {Promise<GatewayCode> | null} */
let loading = null;

/**
 * The function the gateway reads its declaration with, and the tool schemas
 * its code registers, loaded once per process.
 *
 * @returns {Promise<GatewayCode>}
 */
export function loadGatewayCode() {
  // A load that failed is tried again by the next caller, not remembered.
  loading ??= load().catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

async function load() {
  const [declaration, schemas] = await Promise.all([
    loadDeclaration(),
    // Generated, so Node loads it by itself, as it does the cluster schema (cluster-schema.mjs).
    import("../../../src/generated/tool-schemas.ts"),
  ]);
  return {
    parseGatewayDeclaration: declaration.parseGatewayDeclaration,
    readGatewayDeclaration: declaration.readGatewayDeclaration,
    toolSchemas: schemas.toolSchemas,
  };
}

/**
 * src/manifest/declaration.ts, the gateway's own source. It names the files
 * it imports `.js`, as all of src/ does, where each is a `.ts` file, and Node
 * finds no such file. So a checkout loads it through tsx, which reads all of
 * TypeScript. The one-file build imports it literally: its bundler reads all
 * of TypeScript too, the define folds this test, and the tsx branch is
 * dropped before anything resolves it (gen/bundle.mjs).
 *
 * tsx's `tsImport` returns a new copy of the module on every call and keeps
 * each one, which is why `loadGatewayCode` loads once.
 *
 * @returns {Promise<typeof import("../../../src/manifest/declaration.ts")>}
 */
async function loadDeclaration() {
  if (globalThis.__CLOISTER_BUNDLE__ === true) {
    return import("../../../src/manifest/declaration.ts");
  } else {
    const { tsImport } = await import("tsx/esm/api");
    return tsImport(new URL("../../../src/manifest/declaration.ts", import.meta.url).href, { parentURL: import.meta.url });
  }
}

// ── The lock's generated backends ─────────────────────────────────────────

/**
 * The `[[generated_backends]]` rows of the lock at `lockPath`, each read by
 * the schema cluster.capnp declares for it (`struct GeneratedBackend`): a key
 * it does not define is refused, and one a row leaves out takes the schema's
 * default, so a lock written before a field existed still reads. `cloister
 * cluster resolve` writes one row per group an input's server.json declares
 * (cloister-05334b). No lock, or one with no rows, has none.
 *
 * @param {string} lockPath
 * @returns {Promise<Array<import("../../../src/generated/cluster.zod.ts").GeneratedBackend>>}
 */
export async function lockedGeneratedBackends(lockPath) {
  if (!existsSync(lockPath)) return [];
  let doc;
  try {
    doc = parseToml(readFileSync(lockPath, "utf8"));
  } catch (error) {
    throw new Error(`${lockPath}: ${error.message}`, { cause: error });
  }
  const rows = doc.generated_backends ?? [];
  if (!Array.isArray(rows)) {
    throw new Error(`${lockPath}: generated_backends is not an array of tables`);
  }
  if (rows.length === 0) return [];
  const { GeneratedBackendSchema } = await loadClusterSchema();
  return rows.map((row) => {
    const parsed = GeneratedBackendSchema.safeParse(row);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const name = row && typeof row === "object" && typeof row.name === "string" ? row.name : "(unnamed)";
      const where = issue.path.length > 0 ? ` field ${JSON.stringify(issue.path.map(String).join("."))}` : "";
      throw new Error(`${lockPath}: [[generated_backends]] row ${JSON.stringify(name)}${where}: ${issue.message}`);
    }
    if (parsed.data.name === "") {
      throw new Error(`${lockPath}: a [[generated_backends]] row has no name`);
    }
    return parsed.data;
  });
}

// ── The render ────────────────────────────────────────────────────────────

/**
 * The text of gateway/gateway.json for a parsed cluster.toml and the lock's
 * generated backends (`lockedGeneratedBackends`). Throws a `TypeError` naming
 * the first problem the gateway would refuse its declaration for.
 *
 * @param {object} cluster  a cluster.toml, as `parseTomlToCluster` returns it
 * @param {ReadonlyArray<import("../../../src/generated/cluster.zod.ts").GeneratedBackend>} [generatedBackends]
 * @param {{warn?: (line: string) => void}} [options]
 * @returns {Promise<string>}
 */
export async function renderGatewayDeclaration(cluster, generatedBackends = [], { warn = console.warn } = {}) {
  const { parseGatewayDeclaration, readGatewayDeclaration, toolSchemas } = await loadGatewayCode();
  const declaration = parseGatewayDeclaration(withGeneratedBackends(gatewayValue(cluster), generatedBackends, warn));
  // The gateway's own tools get their schemas from its code when it starts,
  // so the file leaves them as cluster.toml does; the check runs with them.
  readGatewayDeclaration(declaration, toolSchemas);
  return `${JSON.stringify(minimalForm(declaration, parseGatewayDeclaration), null, 2)}\n`;
}

/**
 * `declaration` with each object key whose value is its type's zero left
 * out, refused unless `parse`, the reader that gives a left-out field its
 * default, reads it back to `declaration`.
 *
 * @template T
 * @param {T} declaration  as `parse` returns it
 * @param {(json: unknown) => T} parse
 * @returns {unknown}
 */
export function minimalForm(declaration, parse) {
  const minimal = withoutZeros(declaration);
  if (JSON.stringify(parse(minimal)) !== JSON.stringify(declaration)) {
    throw new TypeError(
      "the gateway's declaration does not read back from its minimal form: a default " +
      "manifest/cloister.capnp declares is not its type's zero, so leaving out a zero changes " +
      "what the gateway reads. Write every field that default applies to, whatever its value.",
    );
  }
  return minimal;
}

/** An object's keys whose values are their type's zero, left out, at every depth. Array elements are kept. */
function withoutZeros(value) {
  if (Array.isArray(value)) return value.map(withoutZeros);
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === "" || v === 0 || v === false || (Array.isArray(v) && v.length === 0)) continue;
    out[key] = withoutZeros(v);
  }
  return out;
}

// ── From cluster.toml ─────────────────────────────────────────────────────

// The gateway's identity and policy when cluster.toml declares no [gateway]:
// the values the root's cloister.capnp carried before cluster.toml could
// declare them (cloister-c919d7, ADR-0031).
const DEFAULT_GATEWAY = {
  metadata: { name: "cloister-art", version: "0.1.0" },
  actor: {
    // Empty = the documented Interlace opt-out (src/routes/well-known.ts: an
    // empty fingerprint makes /.well-known/interlace/index.json 404). This used
    // to default to "sha256:placeholder-pinned-at-deploy-time", which is TRUTHY
    // — it sailed past that opt-out guard and PUBLISHED a fabricated actor
    // identity to any peer that discovered us. Empty fails closed; a placeholder
    // fails open. Operators pin a real `sha256:<64 hex>` at deploy time.
    fingerprint:     "",
    algorithm:       "ed25519",
    pubkeyBinding:   "INTERLACE_MASTER_PUBKEY",
    attestationRepo: "",
    tunnelEndpoint:  "",
  },
  policy: {
    maxCertLifetimeSeconds: 300,
    requireInterlock:       true,
    minAlgorithm:           "ed25519",
  },
};

/**
 * The gateway's declaration as cluster.toml states it: [gateway]'s metadata,
 * actor, policy and vault proxy services, and [[routes]]. A [gateway] that
 * sets none of those (what `parseTomlToCluster` gives a cluster.toml with no
 * [gateway]) takes DEFAULT_GATEWAY whole, and one that sets any takes the
 * operator's values verbatim, with no merge: `oss-launch-minimal` sets
 * `actor.fingerprint = ""` to opt out of Interlace discovery, and a merge
 * would replace it. [gateway]'s other members (harnessTargets, skills) are
 * not the gateway's.
 */
function gatewayValue(cluster) {
  const declared = gatewayMembers(cluster.gateway ?? {});
  const g = holdsAnyValue(declared) ? declared : DEFAULT_GATEWAY;
  return { ...gatewayMembers(g), vaultProxyServices: g.vaultProxyServices ?? [], routes: cluster.routes ?? [] };
}

/** The members of [gateway] the gateway's declaration takes. */
function gatewayMembers(g) {
  return { metadata: g.metadata, actor: g.actor, policy: g.policy, vaultProxyServices: g.vaultProxyServices };
}

/**
 * Whether `value` holds anything but its type's zero, at any depth: a field
 * the schema adds is read with no change here.
 */
function holdsAnyValue(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value !== null && typeof value === "object") return Object.values(value).some(holdsAnyValue);
  return value !== undefined && value !== null && value !== "" && value !== 0 && value !== false;
}

// ── The lock's generated backends, on the /mcp route ──────────────────────

/**
 * The declaration with one mcpProxy backend per generated row on its /mcp
 * route (cloister-05334b). A backend cluster.toml declares under a row's name
 * is replaced in place by the generated one, and named in a warning so the
 * operator can remove it. Two inputs may name a group alike, since
 * meta-groups.md makes a group's name unique only within one server.json, so
 * the later input's row is named `<input>/<name>` and both keep their tools.
 */
function withGeneratedBackends(value, rows, warn) {
  if (rows.length === 0) return value;
  const at = value.routes.findIndex((r) => r?.kind && "mcp" in r.kind);
  if (at === -1) {
    warn(
      `cloister cluster generate: cluster.lock.toml generates ${rows.length} backend(s), and the ` +
      "gateway has no /mcp route to add them to: they are left out",
    );
    return value;
  }
  const mcp = value.routes[at].kind.mcp;
  const backends = [...(mcp.backends ?? [])];
  /** @type {Map<string, number>} */
  const declaredAt = new Map(backends.map((b, i) => [b.name, i]));
  /** @type {Map<string, string>} name → the input whose row has it */
  const generatedBy = new Map();
  for (const row of rows) {
    let name = row.name;
    const prior = generatedBy.get(name);
    if (prior !== undefined && prior === row.input) {
      throw new TypeError(`cluster.lock.toml generates backend "${name}" twice for input "${row.input}"`);
    }
    if (prior !== undefined) {
      name = `${row.input}/${row.name}`;
      warn(
        `cloister cluster generate: generated backend "${row.name}" comes from input "${prior}" and ` +
        `input "${row.input}"; the second is named "${name}" so neither input's tools are dropped ` +
        "(meta-groups.md makes a group's name unique only within one server.json)",
      );
    }
    generatedBy.set(name, row.input);
    const backend = backendFromRow(row, name);
    const declared = declaredAt.get(name);
    if (declared !== undefined) {
      backends[declared] = backend;
      declaredAt.delete(name);
      warn(
        `cloister cluster generate: backend "${name}" is declared in cluster.toml and generated by ` +
        "cluster.lock.toml; the generated one is used (cloister-05334b). Remove it from cluster.toml " +
        "once the generated backend works.",
      );
    } else {
      backends.push(backend);
    }
  }
  const routes = value.routes.map((r, i) => (i === at ? { ...r, kind: { mcp: { ...mcp, backends } } } : r));
  return { ...value, routes };
}

/**
 * One generated row as an mcpProxy backend. Its tools are listed from the
 * upstream's `tools/list` at request time (`dynamicTools`), and `claims`
 * keeps the names the row owns (cloister-8ede3f). `stripPrefix` is the
 * group's advertised prefix, removed before a name is matched against
 * `claims`, which holds the upstream's bare names (cloister-2d987e).
 */
function backendFromRow(row, name) {
  return {
    name,
    handlesPrefix: row.handlesPrefix,
    kind: {
      mcpProxy: {
        urlBinding: row.urlBinding,
        tools: [],
        dynamicTools: row.dynamicTools,
        serviceBinding: row.serviceBinding,
        requiresSession: row.requiresSession,
        claims: [...row.claims],
        stripPrefix: row.stripPrefix,
      },
    },
  };
}
