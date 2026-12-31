// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference path="../bundle-globals.d.ts" />
//
// gateway/gateway.json, the gateway's declaration (ADR-0090 §2): the
// `Cloister.Gateway` value of manifest/cloister.capnp in capnp's JSON form,
// rendered from cluster.toml's [[routes]] and [gateway] and the lock's
// [[generatedBackends]] rows. `cloister cluster generate` writes it into a
// cluster directory, and the gateway reads it when it starts: on workerd from
// gateway/config.capnp beside it, which embeds it, and on Cloudflare from the
// import built into the Worker (src/cloudflare.ts).
//
// It is checked before it is written, by the function the gateway reads it
// with (`readGatewayDeclaration`, src/manifest/declaration.ts), so a
// declaration the gateway would refuse is refused where it is made.
//
// The file holds the declaration's minimal form: an object key is left out
// when its value is the one the gateway's reader gives it when the file leaves
// it out, which is the schema's default. The writer asks the reader
// (`parseGatewayDeclaration`) what those values are, so it states no default
// and guesses none from a value's type: an enum's default is a name, as an
// mcpProxy backend's `protocolMode` is `current`. The render refuses a
// declaration whose minimal form reads back different. A field reaches the
// file only when its value is not its default, so a file a newer `cloister`
// writes stays readable by an older gateway unless it uses what the older one
// lacks.

import { isDeepStrictEqual } from "node:util";
import { heldLock } from "../oci-artifact.mjs";
import { loadClusterSchema } from "./cluster-schema.mjs";
import { GATEWAY_DIRECTORY, GATEWAY_FILES } from "./gateway-host.mjs";
import { capnpShape } from "./toml-shape.mjs";

/** Where a cluster directory keeps the gateway's declaration. */
export const GATEWAY_DECLARATION = `${GATEWAY_DIRECTORY}/${GATEWAY_FILES.declaration}`;

// ── The gateway's code, as the CLI runs it ────────────────────────────────

/**
 * @typedef {{
 *   parseGatewayDeclaration: typeof import("../../../src/manifest/declaration.ts").parseGatewayDeclaration,
 *   readGatewayDeclaration: typeof import("../../../src/manifest/declaration.ts").readGatewayDeclaration,
 *   toolSchemas: Readonly<Record<string, unknown>>,
 *   fields: readonly string[],
 * }} GatewayCode
 */

/** @type {Promise<GatewayCode> | null} */
let loading = null;

/**
 * The function the gateway reads its declaration with, the tool schemas its
 * code registers, and the fields a declaration has, loaded once per process.
 *
 * Each is the gateway's TypeScript, imported as written: Node strips its
 * types, since src/ holds only syntax Node strips and names each file it
 * imports as the file is named (tsconfig.json), and the one-file build's
 * bundler reads it as it reads the rest (gen/bundle.mjs).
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
  const [declaration, schemas, generated] = await Promise.all([
    import("../../../src/manifest/declaration.ts"),
    import("../../../src/generated/tool-schemas.ts"),
    import("../../../src/generated/cloister.zod.ts"),
  ]);
  return {
    parseGatewayDeclaration: declaration.parseGatewayDeclaration,
    readGatewayDeclaration: declaration.readGatewayDeclaration,
    toolSchemas: schemas.toolSchemas,
    fields: Object.keys(generated.GatewaySchema.unwrap().shape),
  };
}

// ── The lock's generated backends ─────────────────────────────────────────

/**
 * The `[[generatedBackends]]` rows of `lock`, the lock read from `where` as
 * every command reads it (`readLock`, ./lockfile.mjs), which holds each row
 * to the struct cluster.capnp declares for it (`struct GeneratedBackend`,
 * `heldLock`), each with the schema's default for a field it leaves out, so a
 * lock written before a field existed still reads. `cloister cluster resolve`
 * writes one row per group an input's server.json declares (cloister-05334b).
 * A lock with no rows, or `{}` for none, has none.
 *
 * @param {object} lock
 * @param {string} where the file the lock was read from, for a message
 * @returns {Promise<Array<import("../../../src/generated/cluster.zod.ts").GeneratedBackend>>}
 */
export async function lockedGeneratedBackends(lock, where) {
  const rows = heldLock(lock, where).generatedBackends ?? [];
  if (rows.length === 0) return [];
  const { GeneratedBackendSchema } = await loadClusterSchema();
  return rows.map((row) => GeneratedBackendSchema.parse(row));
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
  const declaration = parseGatewayDeclaration(withGeneratedBackends(await gatewayValue(cluster), generatedBackends, warn));
  // The gateway's own tools get their schemas from its code when it starts,
  // so the file leaves them as cluster.toml does; the check runs with them.
  readGatewayDeclaration(declaration, toolSchemas);
  return `${JSON.stringify(minimalForm(declaration, parseGatewayDeclaration), null, 2)}\n`;
}

/**
 * `declaration` with each object key left out whose value is the one `parse`,
 * the gateway's reader, gives the key when it is left out. `parse` reads the
 * declaration with each key whose value is a scalar or an empty list left out,
 * at every depth, and a key of those keeps its value where the reading gives
 * it another. A struct is written, its keys left out by the same rule, and so
 * is each element of a list: a union's member, a struct or `null`, is written,
 * so the reading names the member the declaration names. Refused unless
 * `parse` reads the result back to `declaration`, which it does unless the
 * value it gives a key depends on the others.
 *
 * @template T
 * @param {T} declaration  as `parse` returns it
 * @param {(json: unknown) => T} parse
 * @returns {unknown}
 */
export function minimalForm(declaration, parse) {
  const minimal = withoutDefaults(declaration, parse(withoutLeaves(declaration)));
  if (JSON.stringify(parse(minimal)) !== JSON.stringify(declaration)) {
    throw new TypeError(
      "the gateway's declaration does not read back from its minimal form: the value the reader gives " +
      "a key the file leaves out depends on the declaration's other keys. Write every field, whatever its value.",
    );
  }
  return minimal;
}

/** Whether `value` is one the minimal form may leave out: a scalar or an empty list. */
const isLeaf = (value) => (value !== null && typeof value !== "object") || (Array.isArray(value) && value.length === 0);

/** `value` with each object key whose value is a leaf (`isLeaf`) left out, at every depth. A list's elements are kept. */
function withoutLeaves(value) {
  if (Array.isArray(value)) return value.map(withoutLeaves);
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (!isLeaf(v)) out[key] = withoutLeaves(v);
  }
  return out;
}

/**
 * `value` with each object key left out whose value is a leaf (`isLeaf`) the
 * same as the one `defaults`, its reading with every leaf left out, holds at
 * that place. A list's elements are kept.
 */
function withoutDefaults(value, defaults) {
  if (Array.isArray(value)) return value.map((v, i) => withoutDefaults(v, Array.isArray(defaults) ? defaults[i] : undefined));
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    const d = defaults !== null && typeof defaults === "object" && Object.hasOwn(defaults, key) ? defaults[key] : undefined;
    const same = Array.isArray(v) ? Array.isArray(d) && d.length === 0 : v === d;
    if (!(isLeaf(v) && same)) out[key] = withoutDefaults(v, d);
  }
  return out;
}

// ── From cluster.toml ─────────────────────────────────────────────────────

// The gateway's identity when cluster.toml declares no [gateway]: the values
// the root's cloister.capnp carried before cluster.toml could declare them
// (cloister-c919d7, ADR-0031). The reader gives each field it leaves out the
// schema's default, which is stated there once (ADR-0031, amended 2026-12-23
// and 2026-12-24).
const DEFAULT_IDENTITY = {
  metadata: { name: "cloister-art", version: "0.1.0" },
  // No fingerprint, which publishes no actor until the operator gives one: a
  // placeholder would publish an actor that is nobody's.
  actor: { pubkeyBinding: "INTERLACE_MASTER_PUBKEY" },
};

/**
 * The gateway's declaration as cluster.toml states it: each field of [gateway]
 * a declaration has too (its metadata, actor, policy and vault proxy
 * services), and [[routes]]. A [gateway] that sets none of those to a value
 * other than the schema's default (what `parseTomlToCluster` gives a
 * cluster.toml with no [gateway]) takes DEFAULT_IDENTITY's metadata and
 * actor, and one that sets any takes the operator's values verbatim, with no
 * merge: `oss-launch-minimal` names no binding for an actor's key, and a merge
 * would name one for it. A value that is its default is the value the parser
 * gives a field the file leaves out, and the TOML writer leaves it out
 * (`writtenFields`, ./cluster-to-toml.mjs), so it declares nothing.
 * [gateway]'s other members (harnessTargets, skills) are not the gateway's.
 */
async function gatewayValue(cluster) {
  const { GatewaySchema } = await loadClusterSchema();
  const { fields } = await loadGatewayCode();
  const shared = (gateway) => Object.fromEntries(Object.entries(gateway).filter(([name]) => fields.includes(name)));
  // A [gateway] the file leaves out, as the parser reads it (capnpShape gives
  // each struct the file leaves out, and the schema fills in each default).
  const unset = shared(GatewaySchema.parse(capnpShape({}, "Gateway")));
  const declared = cluster.gateway === undefined ? unset : shared(cluster.gateway);
  const gateway = isDeepStrictEqual(declared, unset) ? { ...unset, ...DEFAULT_IDENTITY } : declared;
  return { ...gateway, routes: cluster.routes ?? [] };
}

// ── The lock's generated backends, on the /mcp route ──────────────────────

/**
 * The declaration with one mcpProxy backend per generated row on its /mcp
 * route (cloister-05334b). A backend cluster.toml declares under a row's name
 * is replaced in place by the generated one, and named in a warning so the
 * operator can remove it. Two inputs may name a group alike, since
 * meta-groups.md makes a group's name unique only within one server.json, so
 * the later input's row is named `<input>/<name>` and both keep their tools.
 *
 * A udsForward row, which an input whose connection is a unix socket writes
 * (ADR-0051 §3), is refused by its input. The gateway lists a generated
 * backend's tools by asking its upstream (`dynamicTools`), and reaches a
 * socket through the companion, whose wire carries a tool call and its result
 * alone (wire/cloister.capnp), so the backend would list no tool. It is not
 * rendered as one that lists none (ADR-0051, amended 2026-12-22).
 *
 * So is a row whose input gives no name its tools are reached by, as `cloister
 * add` leaves one. `checkGateway` would refuse the backend by its own name,
 * which is a group's in a server.json, not one in the operator's file.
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
    if (row.kind === "udsForward") {
      throw new TypeError(
        `cluster.lock.toml generates backend "${row.name}" for input "${row.input}", whose connection is a unix socket ` +
        "(ADR-0051 §3), and the gateway cannot list that backend's tools: it lists a generated backend's tools by " +
        "asking its upstream, and the companion it reaches a socket through carries a tool call and its result alone " +
        "(wire/cloister.capnp). The row is refused rather than rendered as a backend that lists no tool " +
        "(ADR-0051, amended 2026-12-22).",
      );
    }
    if (row.serviceBinding === "" && row.urlBinding === "" && row.vaultService === "") {
      throw new TypeError(
        `cluster.lock.toml generates backend "${row.name}" for input "${row.input}", which does not say how its tools ` +
        "are reached: it gives neither serviceBinding, the service binding workerd reaches them through, nor " +
        "urlBinding, the variable that holds their URL on Cloudflare (ADR-0005, amended 2026-12-27), nor vaultService, " +
        "the vault service that makes its requests (ADR-0092 §6)",
      );
    }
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
 * upstream's `tools/list` at request time (`dynamicTools`): the ones `claims`
 * names, by their upstream names (cloister-8ede3f), each under `stripPrefix`
 * followed by its upstream name. `stripPrefix` is the group's advertised
 * prefix when its upstream names are bare, and is removed again from a
 * call's name before it is sent (cloister-2d987e; ADR-0006, amended
 * 2026-12-23).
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
        vaultService: row.vaultService,
      },
    },
  };
}
