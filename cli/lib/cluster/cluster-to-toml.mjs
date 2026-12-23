/**
 * cli/lib/cluster/cluster-to-toml.mjs — a Cluster → canonical TOML.
 *
 * Reverse leg of the bidi pipeline (ADR-0025, cloister-ae06f3). Takes a
 * validated Cluster, canonicalizes it, and emits TOML matching the rules in
 * ADR-0025 §Canonicalization.
 *
 * Pipeline:
 *
 *   in-memory Cluster (zod-nested shape: kind = { external: {…} })
 *       │
 *       │  flatten discriminators + sort keys alphabetically
 *       ▼
 *   canonical JS object (TOML-flat: kind = "external", external: {…})
 *       │
 *       │  smol-toml stringify
 *       ▼
 *   canonical cluster.toml
 *
 * It is a function, `clusterToToml`, and no command: `cloister cluster
 * generate` parses cluster.toml and writes it back through it in one
 * transaction (cli/lib/cluster/generate.mjs), and so do `cloister init` and
 * `cloister skills`. It once had a script entry that read the Cluster out of
 * a `cluster.ts`. That file is generated from cluster.toml and held to it
 * (ADR-0087), so there is none to export from (ADR-0025, amended 2026-12-19).
 *
 * Phase 4 of ADR-0025's plan, which is archived as shipped:
 * docs/plans/archive/2026-05-17-bidi-toml-pipeline-shipped.md.
 */

import { stringify as stringifyToml } from "smol-toml";
import { declaredDimensions } from "./confinement.mjs";

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Convert a validated Cluster JS object into canonical TOML.
 *
 * Canonicalization rules (per ADR-0025 §Canonicalization):
 *   - top-level keys: metadata, bundles, inputs, … (declaration order)
 *   - inside a single table: alphabetical by key
 *   - arrays-of-tables ([[bundles]], [[connections]]): preserve declaration order
 *   - discriminated unions: kind = "<variant>" + [parent.<variant>] subtable;
 *     void variants emit just the kind tag (no subtable)
 *
 * Given the same input, produces byte-identical output. This is what
 * makes `task cluster:toml:roundtrip` a meaningful drift gate.
 *
 * @param {object} cluster
 * @returns {string} canonical TOML
 */
export function clusterToToml(cluster) {
  if (!cluster || typeof cluster !== "object") {
    throw new TypeError(`clusterToToml: expected an object, got ${typeof cluster}`);
  }
  const canonical = canonicalizeCluster(cluster);
  return stringifyToml(canonical);
}

// ── Canonicalization ──────────────────────────────────────────────────────

/**
 * Build the canonical-form JS object. Top-level keys land in
 * declaration order (metadata → bundles → …). Every
 * table-shaped value has its keys sorted alphabetically before
 * stringification.
 */
function canonicalizeCluster(c) {
  const out = {};
  // Declaration order at the top level — operators expect cluster
  // identity first, composition second.
  if (c.metadata) out.metadata = sortKeys(c.metadata);
  out.bundles = (c.bundles ?? []).map(canonicalizeBundle);
  // A wire is a connection (ADR-0075 §9), and the parser refuses a
  // `[[wires]]` row. A cluster that still carries one is refused here too,
  // rather than written to a file that cannot be read back or written
  // without it, which would drop the edge.
  if ((c.wires ?? []).length > 0) {
    throw new Error(
      `clusterToToml: the cluster carries ${c.wires.length} wire(s), which are retired: ` +
        `write each as a [[connections]] row and an env row on its source bound to it (ADR-0075 §9)`,
    );
  }
  // ADR-0026 / cloister-cf7a3b Phase 1a — inputs land after composition in
  // the declaration order: identity → composition (bundles) →
  // external inputs (tools / skills / agent defs).
  // Emitted as a TOML table keyed by `name` (`[inputs.<name>]` blocks)
  // which is the operator-friendly form. Omitted entirely if empty so
  // pre-Phase-1 cluster.toml files don't gain a stray `[inputs]` line.
  const inputsTable = canonicalizeInputs(c.inputs ?? []);
  if (Object.keys(inputsTable).length > 0) out.inputs = inputsTable;
  // Phase 2 (Commit 2): canonicalize `[[routes]]` rows. Flatten the
  // zod-nested discriminated union (`kind: { health: null }` →
  // `kind = "health"`; payload variants get a sibling table). Empty
  // list = no [[routes]] emitted (back-compat with pre-Phase-2
  // cluster.toml). Per cloister-345ad1 / ADR-0031.
  if (Array.isArray(c.routes) && c.routes.length > 0) {
    out.routes = c.routes.map(canonicalizeRoute);
  }
  // Phase 4a (cloister-c919d7 / ADR-0031): emit `[gateway]` block when
  // at least one field is populated. Skip the section entirely on the
  // all-empty back-compat default so pre-Phase-4a cluster.toml files
  // don't gain a stray `[gateway]` header on roundtrip — matches the
  // shape of the `[inputs]` + `[[routes]]` emit rules.
  const gatewayTable = canonicalizeGateway(c.gateway);
  if (gatewayTable !== null) out.gateway = gatewayTable;
  // ADR-0030 §A2 + §A4 (cloister-0e3004): emit `[[edges]]` array-of-
  // tables when populated. Skip on empty so single-tenant deployments
  // don't gain stray edge rows on roundtrip.
  if (Array.isArray(c.edges) && c.edges.length > 0) {
    out.edges = c.edges.map(canonicalizeEdge);
  }
  // ADR-0069 §1 (cloister-991e65): `[[connections]]` with
  // `[[connections.targets]]` rows. Skipped on empty, like edges, so a
  // cluster with no declared connections round-trips byte-identically.
  if (Array.isArray(c.connections) && c.connections.length > 0) {
    out.connections = c.connections.map(canonicalizeConnection);
  }
  // ADR-0073, amendment of 2026-11-24: `[inspect]`, when the checkout names
  // a file. Skipped on empty, like connections. Each CRD row keeps its order
  // and writes only what it sets: an empty `env` is every environment.
  const inspectTable = canonicalizeInspect(c.inspect);
  if (inspectTable !== null) out.inspect = inspectTable;
  // `[storage]` is retired (ADR-0078 §4): a bundle that keeps state declares
  // it. The parser refuses the table, so it is never written, and a cluster
  // that carries a path in it is refused here, rather than written to a file
  // without it, which would drop the store it named.
  if ((c.storage?.doStoragePath ?? "") !== "") {
    throw new Error(
      `clusterToToml: the cluster carries storage.doStoragePath, which is retired: declare ` +
        `state on the bundle that keeps it (ADR-0078 §4)`,
    );
  }
  return out;
}

function canonicalizeInspect(inspect) {
  const mappings = [...(inspect?.mappings ?? [])];
  const crds = (inspect?.crds ?? []).map((row) => {
    const out = { file: row.file };
    if (row.env) out.env = row.env;
    if ((row.replaces ?? []).length > 0) out.replaces = [...row.replaces];
    return sortKeys(out);
  });
  if (mappings.length === 0 && crds.length === 0) return null;
  const out = {};
  if (crds.length > 0) out.crds = crds;
  if (mappings.length > 0) out.mappings = mappings;
  return out;
}

/**
 * Canonicalize an EdgeSpec to TOML-row shape. Drops empty fields so
 * partial edges don't emit stray empty-string keys (consistent with
 * the inputs + routes emit rules).
 */
function canonicalizeEdge(e) {
  const body = {};
  if (typeof e.from        === "string" && e.from        !== "") body.from        = e.from;
  if (typeof e.to          === "string" && e.to          !== "") body.to          = e.to;
  if (typeof e.appProtocol === "string" && e.appProtocol !== "") body.appProtocol = e.appProtocol;
  if (typeof e.transport   === "string" && e.transport   !== "") body.transport   = e.transport;
  return body;
}

/**
 * Drop EMPTY SCALARS ("" and 0, the capnp defaults the reader restores) from
 * a port / connection / target row, keys sorted. Everything else is kept —
 * booleans, and any nested struct or list, empty or not. An earlier version
 * kept only non-empty strings and numbers, so a nested field added to one of
 * these structs would have been silently erased by the round-trip
 * (cloister-991e65 review, N4).
 */
function pruneEmptyScalars(row) {
  const body = {};
  for (const k of Object.keys(row ?? {}).sort()) {
    const v = row[k];
    if (v === "" || v === 0 || v === undefined || v === null) continue;
    body[k] = v && typeof v === "object" && !Array.isArray(v) ? sortKeys(v) : v;
  }
  return body;
}

/**
 * Canonicalize a ConnectionSpec (ADR-0069 §1). Scalars drop when empty, as
 * for edges; `targets` rows stay in declaration order (order is meaningful
 * to nobody, but reordering would be a diff the operator did not write).
 */
function canonicalizeConnection(conn) {
  const { targets, ...scalars } = conn ?? {};
  const body = pruneEmptyScalars(scalars);
  if (Array.isArray(targets) && targets.length > 0) {
    body.targets = targets.map(canonicalizeTarget);
  }
  return body;
}

/**
 * A target row, its empty scalars dropped. A table in it (the Service a
 * target names in place of a bundle, ADR-0069 §1) is held to the same rule
 * field by field, and is not written when none of its fields is, as a
 * bundle's limits are. One rule, not a list of tables.
 */
function canonicalizeTarget(target) {
  const row = pruneEmptyScalars(target);
  for (const [key, value] of Object.entries(row)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const table = pruneEmptyScalars(value);
    if (Object.keys(table).length === 0) delete row[key];
    else row[key] = table;
  }
  return row;
}

/**
 * Phase 4a canonicalizer for the `[gateway]` block. Returns `null`
 * when every field is empty (the back-compat default — caller omits
 * the section); otherwise returns the canonical sub-table object.
 *
 * Emission rules per field:
 *   - String fields: emit only when non-empty.
 *   - UInt32 (`maxCertLifetimeSeconds`): emit only when > 0.
 *   - Boolean (`requireInterlock`): emit when it is true, and when any
 *     other policy field is emitted (so the operator's explicit `false`
 *     beside one lands in TOML for oss-launch-minimal, but a policy left
 *     at its defaults stays section-free).
 *
 * Keys inside each subtable are alphabetized to match the rest of
 * the canonicalization rules (sortKeys + smol-toml's stable-emit
 * shape).
 */
function canonicalizeGateway(g) {
  if (!g || typeof g !== "object") return null;
  const meta   = g.metadata && typeof g.metadata === "object" ? g.metadata : {};
  const actor  = g.actor    && typeof g.actor    === "object" ? g.actor    : {};
  const policy = g.policy   && typeof g.policy   === "object" ? g.policy   : {};
  const vaultProxyServices = Array.isArray(g.vaultProxyServices)
    ? g.vaultProxyServices.map(canonicalizeVaultProxyService)
    : [];
  const harnessTargets = Array.isArray(g.harnessTargets)
    ? g.harnessTargets.map(canonicalizeHarnessTarget)
    : [];
  // ADR-0061. An empty `digest` is MEANINGFUL — declared but unpinned — so
  // unlike the other canonicalizers this keeps the key rather than dropping it,
  // otherwise the round-trip would turn "admitted, unverified" into "absent".
  // A row that names no skill is refused, as the parser refuses it, rather than
  // left out of the file, which would erase a declaration.
  const skills = Array.isArray(g.skills)
    ? g.skills.map((k) => {
        if (!k || typeof k.name !== "string" || k.name === "") {
          throw new Error(`clusterToToml: a [[gateway.skills]] row names no skill: ${JSON.stringify(k)}`);
        }
        return sortKeys({ name: k.name, digest: typeof k.digest === "string" ? k.digest : "" });
      })
    : [];

  const metaBody = {};
  if (typeof meta.name    === "string" && meta.name    !== "") metaBody.name    = meta.name;
  if (typeof meta.version === "string" && meta.version !== "") metaBody.version = meta.version;
  if (typeof meta.metaNamespace === "string" && meta.metaNamespace !== "") metaBody.metaNamespace = meta.metaNamespace;

  const actorBody = {};
  if (typeof actor.fingerprint     === "string" && actor.fingerprint     !== "") actorBody.fingerprint     = actor.fingerprint;
  if (typeof actor.algorithm       === "string" && actor.algorithm       !== "") actorBody.algorithm       = actor.algorithm;
  if (typeof actor.pubkeyBinding   === "string" && actor.pubkeyBinding   !== "") actorBody.pubkeyBinding   = actor.pubkeyBinding;
  if (typeof actor.attestationRepo === "string" && actor.attestationRepo !== "") actorBody.attestationRepo = actor.attestationRepo;
  if (typeof actor.tunnelEndpoint  === "string" && actor.tunnelEndpoint  !== "") actorBody.tunnelEndpoint  = actor.tunnelEndpoint;

  const policyBody = {};
  if (typeof policy.maxCertLifetimeSeconds === "number" && policy.maxCertLifetimeSeconds > 0) {
    policyBody.maxCertLifetimeSeconds = policy.maxCertLifetimeSeconds;
  }
  if (typeof policy.minAlgorithm === "string" && policy.minAlgorithm !== "") {
    policyBody.minAlgorithm = policy.minAlgorithm;
  }

  // `requireInterlock` is written when it is true: false is the default the
  // reader restores, and a true left out would read back false, turning the
  // policy off. It is written as false too when another policy field is
  // written, which keeps the operator's explicit `false` beside one
  // (oss-launch-minimal sets `requireInterlock = false` alongside
  // `minAlgorithm = "ed25519"`). `maxCertLifetimeSeconds` follows the
  // "emit only when > 0" rule above (0 is the canonical unset sentinel for
  // UInt32).
  const policyHasContent = Object.keys(policyBody).length > 0;
  if (typeof policy.requireInterlock === "boolean" && (policy.requireInterlock || policyHasContent)) {
    policyBody.requireInterlock = policy.requireInterlock;
  }

  if (
    Object.keys(metaBody).length === 0 &&
    Object.keys(actorBody).length === 0 &&
    Object.keys(policyBody).length === 0 &&
    vaultProxyServices.length === 0 &&
    harnessTargets.length === 0 &&
    skills.length === 0
  ) {
    return null;
  }
  const out = {};
  if (Object.keys(metaBody).length   > 0) out.metadata = sortKeys(metaBody);
  if (Object.keys(actorBody).length  > 0) out.actor    = sortKeys(actorBody);
  if (Object.keys(policyBody).length > 0) out.policy   = sortKeys(policyBody);
  if (vaultProxyServices.length > 0) out.vaultProxyServices = vaultProxyServices;
  if (harnessTargets.length > 0) out.harnessTargets = harnessTargets;
  if (skills.length > 0) out.skills = skills;
  return sortKeys(out);
}

// Harness profile (cloister-742e19). Empty-string fields are dropped so the
// round-trip stays byte-stable: entryPoint is legitimately empty when the
// operator wants $PATH resolution, and emitting `entryPoint = ""` would make
// the drift gate flap between an absent key and an empty one.
//
// KEYS COME FROM THE VALUE, not from a list here. The list was
// ["name", "service", "entryPoint", "executable", "apiKeyEnv", "baseUrlEnv",
//  "stateDirEnv", "stateDir", "provenance"] plus two arrays by hand, and adding
// `subscriptionTokenEnv` to the schema (ADR-0064) made this function DELETE it
// from cluster.toml on the next `task cluster:emit` — a valid, schema-declared
// field, silently erased by the round-trip. CLAUDE.md records that exact shape
// happening to a typo'd `[inputs.*]` key; it turns out it happens to correct
// keys too.
//
// Iterating the value cannot omit a field the projection produced, which makes
// the writer structurally unable to be the narrower half of the round-trip.
function canonicalizeHarnessTarget(t) {
  const body = {};
  for (const [key, value] of Object.entries(t)) {
    // Empty strings are dropped so the round-trip stays byte-stable:
    // `entryPoint` is legitimately empty when the operator wants $PATH
    // resolution, and emitting `entryPoint = ""` would make the drift gate flap
    // between an absent key and an empty one.
    if (typeof value === "string" && value !== "") body[key] = value;
    else if (Array.isArray(value)) body[key] = [...value];
    else if (typeof value === "number" || typeof value === "boolean") body[key] = value;
  }
  return sortKeys(body);
}

function canonicalizeVaultProxyService(svc) {
  const body = {};
  if (typeof svc.name === "string" && svc.name !== "") body.name = svc.name;
  if (typeof svc.upstreamBaseUrl === "string" && svc.upstreamBaseUrl !== "") {
    body.upstreamBaseUrl = svc.upstreamBaseUrl;
  }
  if (Array.isArray(svc.defaultAllowedSubs)) {
    body.defaultAllowedSubs = [...svc.defaultAllowedSubs];
  }
  if (typeof svc.rateLimitPerMinute === "number") {
    body.rateLimitPerMinute = svc.rateLimitPerMinute;
  }

  const injection = svc.injection && typeof svc.injection === "object" && !Array.isArray(svc.injection)
    ? svc.injection
    : {};
  const tag = pickUnionTag(injection, `gateway.vaultProxyServices[${svc.name ?? "?"}].injection`);
  body.injection = tag;
  const payload = injection[tag];
  if (payload !== null) body[tag] = canonicalizeKindPayload(payload);
  return sortKeys(body);
}

/**
 * Convert the zod-array shape `[{name, ref, ...}, ...]` into the TOML-
 * table shape `{ <name>: { ref, ... } }` for emission as `[inputs.<name>]`
 * blocks. Within each entry, scalars first then lists, all sorted.
 * Drops empty strings + empty arrays from the emitted form so operators
 * see only fields they actually populated. A row that names no input is
 * refused, as the parser refuses it, rather than left out of the file, which
 * would erase a declaration; it is named by its place, since its values may
 * be a reference the operator does not want repeated.
 */
function canonicalizeInputs(arr) {
  const out = {};
  for (const [index, inp] of arr.entries()) {
    if (!inp || typeof inp !== "object" || typeof inp.name !== "string" || inp.name === "") {
      throw new Error(`clusterToToml: inputs row ${index} names no input; [inputs.<name>] is keyed by its name`);
    }
    const body = {};
    if (typeof inp.ref            === "string" && inp.ref            !== "") body.ref            = inp.ref;
    if (typeof inp.version        === "string" && inp.version        !== "") body.version        = inp.version;
    if (typeof inp.digest         === "string" && inp.digest         !== "") body.digest         = inp.digest;
    if (typeof inp.from           === "string" && inp.from           !== "") body.from           = inp.from;
    // cloister-05334b (P1 of LLO arc): transport binding hints —
    // pass through to [[generatedBackends]] rows in cluster.lock.toml.
    if (typeof inp.urlBinding     === "string" && inp.urlBinding     !== "") body.urlBinding     = inp.urlBinding;
    if (typeof inp.serviceBinding === "string" && inp.serviceBinding !== "") body.serviceBinding = inp.serviceBinding;
    // requiresSession is NOT rendered back: it was retired as an operator-facing
    // knob (cloister-553c39) and emitting it would reintroduce the second
    // statement of a fact the server's own transport declares.
    if (typeof inp.mutableTagReason === "string" && inp.mutableTagReason !== "") body.mutableTagReason = inp.mutableTagReason;
    // [inputs.<name>.connection] is written when one of its fields is not
    // the default the reader restores, each such field and no other. The
    // transport's word is left out when it is `unset`, the union's first
    // member (`unset @0`), which the reader takes a left-out word for: an
    // input with no connection writes no table, so every existing input does
    // not grow a no-op block. Each other field is written whatever the
    // transport, so the file says what the Cluster held.
    const conn = inp.connection;
    if (conn && typeof conn === "object") {
      const c = {};
      const transport = conn.transport && typeof conn.transport === "object" ? pickUnionTag(conn.transport, `inputs.${inp.name}.connection.transport`) : "unset";
      if (transport !== "unset") c.transport = transport;
      if (typeof conn.socketPath === "string" && conn.socketPath !== "") c.socketPath = conn.socketPath;
      if (typeof conn.vaultSlice === "string" && conn.vaultSlice !== "") c.vaultSlice = conn.vaultSlice;
      if (Object.keys(c).length > 0) body.connection = sortKeys(c);
    }
    if (Array.isArray(inp.provides) && inp.provides.length > 0) body.provides = [...inp.provides];
    if (Array.isArray(inp.requires) && inp.requires.length > 0) body.requires = [...inp.requires];
    // ADR-0030 §A5 (cloister-0e3004): emit a `[inputs.<name>.tenancy]`
    // sub-table when any tenancy field is populated. Drop all-empty
    // tenancy values so the emitted TOML stays minimal — operators
    // only see fields they actually declared.
    if (inp.tenancy && typeof inp.tenancy === "object" && !Array.isArray(inp.tenancy)) {
      const tBody = {};
      if (typeof inp.tenancy.mode      === "string" && inp.tenancy.mode      !== "") tBody.mode      = inp.tenancy.mode;
      if (typeof inp.tenancy.host === "string" && inp.tenancy.host !== "") tBody.host = inp.tenancy.host;
      if (inp.tenancy.trustedTier === true) tBody.trustedTier = true;
      if (Array.isArray(inp.tenancy.sharesHostWith) && inp.tenancy.sharesHostWith.length > 0) {
        tBody.sharesHostWith = [...inp.tenancy.sharesHostWith];
      }
      if (Object.keys(tBody).length > 0) body.tenancy = tBody;
    }
    out[inp.name] = body;
  }
  return out;
}

/**
 * Flatten the zod-nested `kind: { external: {…} }` into TOML-flat
 * `kind = "external" + external: {…}`. Sorts all keys alphabetically.
 * Recurses into `env: [...]` arrays (EnvVar entries).
 */
function canonicalizeBundle(b) {
  const { kind, ...scalars } = b;
  const flat = pruneBundleScalarDefaults(scalars);

  if (kind && typeof kind === "object" && !Array.isArray(kind)) {
    const tag = pickUnionTag(kind, "Bundle.kind");
    const payload = kind[tag];
    flat.kind = tag;
    // Payload may itself contain arrays-of-tables (env: [EnvVar]).
    flat[tag] = canonicalizeBundleKindPayload(payload);
  } else if (typeof kind === "string") {
    // Already TOML-flat — pass through, but locate the sibling
    // payload so canonicalization applies uniformly.
    flat.kind = kind;
    if (scalars[kind] !== undefined) {
      flat[kind] = canonicalizeBundleKindPayload(scalars[kind]);
    }
  } else {
    // Malformed — let the writer fail loudly rather than silently
    // produce a bundle without a kind.
    throw new Error(
      `Bundle ${JSON.stringify(b.name)}: kind union is malformed (expected ` +
        `{ <variant>: payload } or "<variant>", got ${JSON.stringify(kind)})`,
    );
  }
  return sortKeys(flat);
}

/**
 * Omit schema-zero bundle scalars from canonical TOML. The reader
 * restores these defaults before zod validation, so the operator surface
 * can stay terse without changing the typed Cluster shape.
 */
function pruneBundleScalarDefaults(scalars) {
  const flat = { ...scalars };
  if (flat.description === "") delete flat.description;
  if (Array.isArray(flat.holdsCredential) && flat.holdsCredential.length === 0) delete flat.holdsCredential;
  if (flat.workerdServiceName === "") delete flat.workerdServiceName;
  if (flat.hypervisorRationale === "") delete flat.hypervisorRationale;
  if (flat.perTenant === false) delete flat.perTenant;
  // ADR-0069 §1 (cloister-991e65): `[[bundles.ports]]` rows, omitted when
  // none are declared so existing cluster.toml files gain no `ports = []`.
  if (!Array.isArray(flat.ports) || flat.ports.length === 0) {
    delete flat.ports;
  } else {
    flat.ports = flat.ports.map(pruneEmptyScalars);
  }
  // ADR-0070 §2: `[[bundles.placements]]` rows, omitted when none.
  if (!Array.isArray(flat.placements) || flat.placements.length === 0) {
    delete flat.placements;
  } else {
    // A placement states only what differs in it. A list with nothing in it
    // (dialled ports, secrets, more manifest files) is not written, and a row
    // in one states only what it changes: an unset number, expose, name or
    // key is not written. A list of strings is written as it is.
    const pruneRow = (v) => (v !== null && typeof v === "object" ? pruneEmptyScalars(v) : v);
    flat.placements = flat.placements.map(pruneEmptyScalars).map((row) =>
      Object.fromEntries(
        Object.entries(row).flatMap(([k, v]) => (!Array.isArray(v) ? [[k, v]] : v.length === 0 ? [] : [[k, v.map(pruneRow)]])),
      ),
    );
  }
  // cloister-a34edc: the §1 confinement facet is omitted from TOML when it's
  // the empty deny-all default (no bundle has opted in) — symmetric with the
  // parser, which reads a confinement left out as the capnp default, every
  // dimension empty (capnpShape, toml-shape.mjs). Which dimensions are
  // declared is read from the one definition both share.
  const declared = declaredDimensions(flat.confinement);
  if (declared.length === 0) {
    delete flat.confinement;
  } else {
    flat.confinement = pruneConfinementDefaults(flat.confinement, declared);
  }
  return flat;
}

function pruneConfinementDefaults(confinement, declared) {
  const pruned = {};
  if (declared.includes("fs")) pruned.fs = confinement.fs;
  if (declared.includes("network")) pruned.network = confinement.network;
  if (declared.includes("port")) {
    pruned.port = {};
    if ((confinement.port.bind ?? 0) !== 0) pruned.port.bind = confinement.port.bind;
    if ((confinement.port.address ?? "") !== "") {
      pruned.port.address = confinement.port.address;
    }
  }
  if (declared.includes("credentialSource")) {
    pruned.credentialSource = confinement.credentialSource;
  }
  return pruned;
}

function canonicalizeBundleKindPayload(payload) {
  const sorted = canonicalizeKindPayload(payload);
  if (!sorted || typeof sorted !== "object" || Array.isArray(sorted)) {
    return sorted;
  }

  // A field at its capnp default ("", 0, an empty list) was never written by
  // the operator, so it is not written back. One rule, not a list of fields:
  // a list let a new field (executionModeRationale, then workspace) come back
  // as `= ""` in every bundle until someone added it here.
  // A table (limits) is held to the same rule, field by field, and is not
  // written when none of its fields is.
  const atDefault = (value) => value === "" || value === 0 || (Array.isArray(value) && value.length === 0);
  const pruned = { ...sorted };
  for (const [key, value] of Object.entries(pruned)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const table = Object.fromEntries(Object.entries(value).filter(([, v]) => !atDefault(v)));
      if (Object.keys(table).length === 0) delete pruned[key];
      else pruned[key] = table;
    } else if (atDefault(value)) {
      delete pruned[key];
    }
  }
  // An env row states the one place its value comes from. The fields it does
  // not use are empty, and an empty one was never written by the operator.
  if (Array.isArray(pruned.env)) {
    pruned.env = pruned.env.map((row) => {
      const kept = { ...row };
      for (const key of ["connection", "path", "secret", "secretKey"]) if (kept[key] === "") delete kept[key];
      // A literal keeps its value even when it is "": that is a real setting.
      if (kept.value === "" && (kept.connection !== undefined || kept.secret !== undefined)) delete kept.value;
      return kept;
    });
  }
  return pruned;
}

/**
 * Canonicalize the per-variant payload (e.g. ExternalBundle,
 * WorkerdBundle). Sorts keys + canonicalizes nested arrays of tables
 * (EnvVar entries inside env).
 */
function canonicalizeKindPayload(p) {
  if (!p || typeof p !== "object") return p;
  const sorted = {};
  for (const k of Object.keys(p).sort()) {
    sorted[k] = Array.isArray(p[k])
      ? p[k].map((entry) => (entry && typeof entry === "object" ? sortKeys(entry) : entry))
      : p[k];
  }
  return sorted;
}

/**
 * Flatten one Route's discriminated union into the TOML-flat shape.
 * Per cloister-345ad1 / ADR-0031 Phase 2.
 *
 * Zod-nested: `{ path, kind: { health: null } }`
 * TOML-flat:  `{ path, kind: "health" }` (void variants)
 *
 * Zod-nested: `{ path, kind: { serviceBindingProxy: {...} } }`
 * TOML-flat:  `{ path, kind: "serviceBindingProxy", serviceBindingProxy: {...} }`
 *
 * For `mcp`, recurses into backends — each backend has its own
 * Backend.kind union that also gets flattened.
 *
 * Void variants emit just the discriminator string with NO sibling
 * payload table. Payload
 * variants emit `kind = "<variant>"` + a sibling table; the table's
 * keys are sorted alphabetically.
 */
function canonicalizeRoute(r) {
  const { kind, ...scalars } = r;
  const flat = { ...scalars };
  const payloadOf = (tag, payload) =>
    tag === "mcp"
      ? canonicalizeMcpRouteSpec(payload)
      : canonicalizeKindPayload(tag === "serviceBindingProxy" ? withoutUpstreamHost(r.path, payload) : payload);

  if (kind && typeof kind === "object" && !Array.isArray(kind)) {
    const tag = pickUnionTag(kind, "Route.kind");
    flat.kind = tag;
    const payload = kind[tag];
    if (payload !== null) {
      // Payload variant — emit a sibling subtable.
      flat[tag] = payloadOf(tag, payload);
    }
    // Void variant (payload === null): emit just the discriminator.
  } else if (typeof kind === "string") {
    // Already TOML-flat (rare in practice; defense).
    flat.kind = kind;
    if (scalars[kind] !== undefined && scalars[kind] !== null) {
      flat[kind] = payloadOf(kind, scalars[kind]);
    }
  } else {
    throw new Error(
      `Route (path=${JSON.stringify(r.path)}): kind union is malformed ` +
        `(expected { <variant>: payload | null } or "<variant>", got ${JSON.stringify(kind)})`,
    );
  }
  return sortKeys(flat);
}

/**
 * A serviceBindingProxy payload without `upstreamHost`, which is retired
 * (ADR-0075 §18): the parser refuses a value, so a parsed cluster carries it
 * as "", which the file leaves out. A cluster that carries a value is refused
 * here too, rather than written to a file without it.
 */
function withoutUpstreamHost(path, spec) {
  if (!spec || typeof spec !== "object") return spec;
  const { upstreamHost, ...kept } = spec;
  if (upstreamHost !== undefined && upstreamHost !== "") {
    throw new Error(
      `clusterToToml: route ${JSON.stringify(path)} carries upstreamHost, which is retired: a request ` +
        `through the binding names the authority the gateway's host dials (ADR-0075 §18)`,
    );
  }
  return kept;
}

/**
 * Canonicalize an McpRouteSpec payload. Sorts keys + flattens the
 * Backend.kind discriminated union on each entry.
 */
function canonicalizeMcpRouteSpec(spec) {
  if (!spec || typeof spec !== "object") return spec;
  const backends = Array.isArray(spec.backends) ? spec.backends.map(canonicalizeBackend) : [];
  return sortKeys({ ...spec, backends });
}

/**
 * Flatten one Backend's discriminated union (durableObject / mcpProxy /
 * serviceBinding / udsForward / leylineNet) into the TOML-flat shape.
 * Same pattern as canonicalizeBundle.
 */
function canonicalizeBackend(b) {
  const { kind, ...scalars } = b;
  const flat = { ...scalars };
  if (kind && typeof kind === "object" && !Array.isArray(kind)) {
    const tag = pickUnionTag(kind, "Backend.kind");
    const payload = kind[tag];
    flat.kind = tag;
    flat[tag] = canonicalizeKindPayload(tag === "mcpProxy" ? withoutProtocolModeRetired(b.name, payload) : payload);
  } else if (typeof kind === "string") {
    flat.kind = kind;
    if (scalars[kind] !== undefined) {
      const payload = scalars[kind];
      flat[kind] = canonicalizeKindPayload(kind === "mcpProxy" ? withoutProtocolModeRetired(b.name, payload) : payload);
    }
  } else {
    throw new Error(
      `Backend ${JSON.stringify(b.name)}: kind union is malformed ` +
        `(expected { <variant>: payload } or "<variant>", got ${JSON.stringify(kind)})`,
    );
  }
  return sortKeys(flat);
}

/**
 * An mcpProxy payload without `protocolModeRetired`, which is retired (ADR-0015,
 * amended 2026-12-23): the parser refuses a value, so a parsed cluster carries
 * it as "", which the file leaves out. A cluster that carries a value is
 * refused here too, rather than written to a file without it.
 */
function withoutProtocolModeRetired(name, spec) {
  if (!spec || typeof spec !== "object") return spec;
  const { protocolModeRetired, ...kept } = spec;
  if (protocolModeRetired !== undefined && protocolModeRetired !== "") {
    throw new Error(
      `clusterToToml: backend ${JSON.stringify(name)} carries protocolModeRetired, which is retired: the ` +
        `backend's mode is protocolMode (ADR-0015, amended 2026-12-23)`,
    );
  }
  return kept;
}

/**
 * For a single-key union object like `{ external: {…} }`, return the
 * tag. Throws if the shape is not single-key (zod would normally
 * catch this upstream, but we double-check at the writer boundary).
 */
function pickUnionTag(union, label) {
  const keys = Object.keys(union);
  if (keys.length !== 1) {
    throw new Error(
      `${label}: discriminated-union object must have exactly one key, got ${keys.length} (${keys.join(", ")})`,
    );
  }
  return keys[0];
}

/**
 * Return a copy of `obj` with keys inserted in alphabetical order.
 * JS preserves insertion order; smol-toml emits scalars in object-
 * key order; combining the two gives us deterministic alphabetical
 * output within each table.
 *
 * Recurses one level for nested plain objects (e.g. EnvVar entries)
 * but does NOT recurse into arrays — array element order is
 * load-bearing (changes cluster semantics) and must be preserved.
 */
function sortKeys(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const sorted = {};
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k];
    sorted[k] = v && typeof v === "object" && !Array.isArray(v) ? sortKeys(v) : v;
  }
  return sorted;
}
