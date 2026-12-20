/**
 * cli/lib/cluster/toml-to-cluster.mjs — TOML → JSON → zod-validate → Cluster.
 *
 * Forward leg of the bidi pipeline (ADR-0025, cloister-ae06f3). The
 * operator surface is a cluster directory's `cluster.toml`; this module
 * parses and validates it into the Cluster every projection is rendered
 * from.
 *
 * Pipeline:
 *
 *   cluster.toml
 *       │
 *       │  smol-toml parse      (TOML → JS object)
 *       ▼
 *   { metadata, bundles, connections, … }   (TOML-flat shape)
 *       │
 *       │  refuse a retired `[[wires]]` row, naming the connection to write,
 *       │  and a retired `[storage]` table, naming the state to declare
 *       │  un-flatten discriminated unions to the zod-expected shape
 *       ▼
 *   { …, kind: { external: {…} } }
 *       │
 *       │  ClusterSchema.parse  (zod gate, fail-fast)
 *       ▼
 *   validated Cluster
 *       │
 *       │  semantic checks: names, ports, connections, env bindings, …
 *       ▼
 *   the projections
 *
 * Exports `parseTomlToCluster` and `renderClusterTs`, and has no script
 * entry. `cloister cluster generate` (generate.mjs) writes what a cluster
 * directory runs from, and gen/cluster-ts.mjs writes this repository's
 * src/generated/cluster.ts with `renderClusterTs`.
 *
 * Phase 3 of ADR-0025's plan, which is archived as shipped:
 * docs/plans/archive/2026-05-17-bidi-toml-pipeline-shipped.md.
 */

import { parse as parseToml } from "smol-toml";
import { posix } from "node:path";
import { loadClusterSchema } from "./cluster-schema.mjs";
import { assertMicrovmConfinement } from "./confinement.mjs";
import { assertWorkspaces } from "./workspace.mjs";
import { assertStates, refuseRetiredStorage } from "./state.mjs";
import { assertGatewayHost } from "./gateway-host.mjs";
import { assertLimits } from "./limits.mjs";
import { assertHosts, inputHosts } from "./hosts.mjs";
import { assertWorkerHosts } from "./worker-connections.mjs";
import { assertEnvBindings, assertPortsAndConnections, checkableBundle,
  assertNamespaces,
  assertNoNamespaceByName,
} from "./connections.mjs";
import { undeclaredKeys } from "./toml-schema.mjs";

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Parse + validate a TOML cluster manifest, returning a validated
 * Cluster JS object whose shape matches ClusterSchema.
 *
 * Throws on:
 *   - TOML parse errors (malformed syntax)
 *   - zod schema violations (wrong shape, missing fields)
 *   - semantic violations (a connection names a port no bundle declares)
 *   - a `[[wires]]` row, retired by ADR-0075 §9
 *   - a `[storage]` table, retired by ADR-0078 §4
 *   - a route's `upstreamHost` with a value, retired by ADR-0075 §18
 *
 * @param {string} tomlString
 * @returns {Promise<object>} validated Cluster
 */
export async function parseTomlToCluster(tomlString) {
  // 1. Parse TOML → raw JS.
  let raw;
  try {
    raw = parseToml(tomlString);
  } catch (e) {
    throw new Error(`TOML parse error: ${e.message}`);
  }
  refuseWires(raw);
  refuseRetiredStorage(raw);

  // 2. Un-flatten discriminated unions: TOML uses `kind = "<tag>"` +
  //    `[parent.<tag>]` sibling; zod expects `kind: { <tag>: payload }`.
  // Loaded BEFORE the transform: assertDeclaredInputKeys runs inside the
  // synchronous unflatten pass and cannot await, and a shape that arrives
  // afterwards would leave that guard silently inert.
  const { ClusterSchema, InputSpecSchema, HarnessTargetSchema, ExternalBundleSchema } = await loadClusterSchema();
  inputShape = InputSpecSchema?._def?.getter?.()?.shape
    ?? InputSpecSchema?.def?.getter?.()?.shape
    ?? null;
  harnessTargetShape = HarnessTargetSchema?._def?.getter?.()?.shape
    ?? HarnessTargetSchema?.def?.getter?.()?.shape
    ?? null;
  externalShape = ExternalBundleSchema?._def?.getter?.()?.shape
    ?? ExternalBundleSchema?.def?.getter?.()?.shape
    ?? null;

  const transformed = unflattenForSchema(raw);

  // 3. Schema validate via zod (single source of truth, per ADR-0025).
  let validated;
  try {
    validated = ClusterSchema.parse(transformed);
  } catch (e) {
    throw new Error(`cluster schema validation failed:\n${formatZodError(e)}`);
  }

  // 3b. Every key the operator wrote must be one the published schema defines
  //     (schema/cluster.toml.schema.json). Several tables above are rebuilt
  //     field by field, and a rebuild keeps only the fields it lists: a typo'd
  //     key there was dropped, the strict schema then saw a clean object, and
  //     the setting silently did not apply. Checked against the RAW file, after
  //     validation, so a mistake the steps above already name keeps its message.
  const undeclared = undeclaredKeys(raw);
  if (undeclared.length > 0) {
    throw new Error(
      `cluster.toml declares ${undeclared.map((k) => JSON.stringify(k)).join(", ")}, which the cluster.toml ` +
        `schema does not define (schema/cluster.toml.schema.json); refusing rather than dropping ` +
        `${undeclared.length === 1 ? "it" : "them"}`,
    );
  }

  // 4. Semantic checks the schema can't express:
  //    4z. Operator-required fields.
  //        capnp has NO required fields — every field carries a default, and
  //        `Text`'s is "". So schema-bridge emitting `.default("")` per scalar
  //        (ley-line-open 8c00c6) is faithful capnp semantics, and it means the
  //        generated schema can no longer distinguish "operator omitted this"
  //        from "operator wrote an empty string". Before that change a missing
  //        `metadata.name` failed validation; after it, the cluster builds
  //        unnamed.
  //
  //        That distinction is real for cluster.toml specifically, because it
  //        is a HAND-AUTHORED operator surface rather than a decoded wire
  //        message. This list is therefore not mirroring something the schema
  //        already states — it expresses what capnp structurally cannot, which
  //        is the one case where an explicit list is the right tool rather than
  //        the manumation this codebase keeps removing.
  for (const [path, value] of [
    ["metadata.name", validated.metadata?.name],
    ["metadata.version", validated.metadata?.version],
  ]) {
    if (typeof value !== "string" || value === "") {
      throw new Error(
        `${path} is required and must be non-empty — capnp defaults it to "", so ` +
          `the generated schema cannot reject its absence (see 4z).`,
      );
    }
  }

  //    4y. A route sets no retired key. A serviceBindingProxy route's
  //        `upstreamHost` named the host of the upstream URL, which the route
  //        wrote as a literal, and a request through the binding now names
  //        the authority the gateway's host dials (ADR-0075 §18). The
  //        gateway's declaration reader refuses it in gateway/gateway.json.
  for (const route of validated.routes ?? []) {
    const proxy = route.kind?.serviceBindingProxy;
    if (proxy && proxy.upstreamHost !== "") {
      throw new Error(
        `route ${JSON.stringify(route.path)} sets upstreamHost, which is retired: nothing read it. A request ` +
          `through the binding names the authority the gateway's host dials. Remove upstreamHost (ADR-0075 §18)`,
      );
    }
  }


  //    4a. Bundle names are unique. Two bundles with the same name
  //        collapse to one entry at runtime; the cluster emitters
  //        would silently pick whichever the Map iteration surfaced
  //        last. Reject at parse time.
  const bundleNames = validated.bundles.map((b) => b.name);
  const duplicateBundle = firstDuplicate(bundleNames);
  if (duplicateBundle) {
    throw new Error(
      `bundle name "${duplicateBundle}" is declared more than once ` +
        `(at indices ${findAllIndices(bundleNames, duplicateBundle).join(", ")})`,
    );
  }

  //    4b. The host link holds (ADR-0089 §3): a Worker inside another
  //        bundle's workerd names a declared host that runs workerd, and
  //        declares nothing only a process has. The checks below read every
  //        connection through its ends' hosts, so this runs first.
  assertHosts(validated.bundles);

  //    4b-2. Where each input runs (ADR-0089 §5): the bundle its
  //        `tenancy.host` names, or the bundle of its own name. A retired
  //        key with a value, a host that is no bundle, and inputs that say
  //        they share a host and do not run in one are refused, by input.
  const inputHostProblems = inputHosts(validated.inputs ?? [], validated.bundles).problems;
  if (inputHostProblems.length > 0) throw new Error(inputHostProblems.join("\n"));

  //    4c-1. Declared ports, placements + connections resolve (ADR-0069 §1–2,
  //        cloister-991e65). Port names / numbers unique per bundle, every
  //        connection's target names an exposed port on another declared
  //        bundle, and the two ends agree on appProtocol. Shared with
  //        `cloister runtime plan`, which lowers the same declarations.
  assertPortsAndConnections(
    validated.bundles.map(checkableBundle),
    validated.connections ?? [],
    validated,
  );
  //    4c-1a. A bundle that joins another's network namespace names one that
  //        can host it (ADR-0075 §8), and no bundle joins one by its name: a
  //        cluster the retired name rule applied to is refused (§16).
  assertNamespaces(validated.bundles.map(checkableBundle));
  assertNoNamespaceByName(validated.bundles.map(checkableBundle));
  //    4c-1b. Env bindings and run mode (ADR-0074 §7): an env row's name is
  //        declared once on its bundle, it takes its value from exactly one
  //        place, and a connection binding names a connection the bundle
  //        declares. What a placement gives the process (entryPoint, args,
  //        each row's name, value and path) is what a process can be given.
  assertEnvBindings(validated.bundles, validated.connections ?? []);
  //    4c-1b-i. A Worker reads a variable only through a binding its config
  //        takes from the environment, and the one config cloister renders
  //        is the gateway's. So each env row of a bundle that names a Worker
  //        is a service binding to a connection, or the file is refused
  //        (ADR-0075 §14, ADR-0089 §3): a host's own Worker and a Worker
  //        inside another bundle's workerd alike. The gateway's host alone
  //        may also declare a value of its configuration, a row bound to no
  //        connection, which the render holds to the template's bindings
  //        (ADR-0090 §5). A host with a binding that leaves it declares the
  //        command its image starts workerd with, which every placement
  //        appends the binding's address to.
  assertWorkerHosts(validated);
  //    4c-1c. A bundle placed "microvm" declares no confinement grant the
  //        microVM tier cannot apply (a path, egress, a raw listener, a
  //        credential source). Such a grant used to pass here, reach the
  //        launch plan, and be refused by the host runtime at launch, so the
  //        bundle counted as isolated and could not run. The shipped mache
  //        bundle did exactly that.
  assertMicrovmConfinement(validated.bundles);
  //    4c-1d. A declared workspace is one every placement of the bundle gives
  //        it, or the file is refused (ADR-0078): no placement starts a
  //        bundle without a need it declared.
  assertWorkspaces(validated.bundles);
  //    4c-1d-i. Declared state is one every placement of the bundle gives it
  //        at /data, under a name no other bundle keeps (ADR-0078 §4).
  assertStates(validated.bundles);
  //    4c-1d-ii. The bundle that runs the gateway's Worker starts the image's
  //        workerd on the config a placement gives it, keeps its state, and is
  //        placed where it is given its gateway/ directory (ADR-0090 §4).
  assertGatewayHost(validated);
  //    4c-1e. A declared CPU or memory limit is one exact number, which every
  //        placement applies as declared (ADR-0088 §2): nothing a placement
  //        would round, cap or read in other units.
  assertLimits(validated.bundles);

  //    4c-2. Gateway collections are unique too (cloister-742e19). Arrays of
  //        tables are the blind spot: smol-toml rejects a duplicate KEY inside
  //        a table because the TOML spec requires it, but two `[[bundles]]` or
  //        two `[[gateway.harnessTargets]]` with the same `name` are perfectly
  //        legal TOML and silently wrong — every consumer does `.find()`, which
  //        takes the first and ignores the rest. Bundles were already guarded
  //        above, connections in 4c-1 and env rows in 4c-1b; the gateway lists
  //        were not. A skill is one directory, admitted by one row (ADR-0061):
  //        two rows for one name are two pins for one directory, and a run
  //        refuses unless the directory matches both.
  const resolvedByName = "consumers resolve by name and would silently use the first entry";
  const gatewayLists = [
    ["gateway.vaultProxyServices", validated.gateway?.vaultProxyServices, resolvedByName],
    ["gateway.harnessTargets", validated.gateway?.harnessTargets, resolvedByName],
    ["gateway.skills", validated.gateway?.skills, "a skill is one directory, admitted by one row with one pin"],
  ];
  for (const [label, list, reason] of gatewayLists) {
    if (!Array.isArray(list)) continue;
    const dup = firstDuplicate(list.map((x) => x?.name).filter((v) => v !== undefined));
    if (dup) {
      throw new Error(`[[${label}]] name "${dup}" is declared more than once — ${reason}`);
    }
  }

  //    4c-2a. A skill row names one entry of the harness's skills directory,
  //        which a run reads by that name, and pins it with the digest a run
  //        computes (ADR-0061). A row no run can satisfy is refused here, not
  //        by every run: see assertSkillRow.
  for (const skill of validated.gateway?.skills ?? []) assertSkillRow(skill);

  //    4c-2b. Every harness target names its OWNER (cloister-742e19). Required
  //        and concrete — a URL, never a category word, never empty. An empty
  //        value is indistinguishable from a row nobody filled in, so absence
  //        would silently mean "ours"; a category label ("first-party") tells
  //        you the bin but not who to ask when the row is wrong. Naming the
  //        owning project answers both, and first- vs third-party is then
  //        readable from the org rather than asserted as a second fact.
  for (const t of validated.gateway?.harnessTargets ?? []) {
    const p = typeof t.provenance === "string" ? t.provenance.trim() : "";
    if (p === "") {
      throw new Error(
        `harness target "${t.name}" declares no provenance — set it to the URL ` +
          `of the project that owns these facts (e.g. the harness's own repo). ` +
          `Empty would silently read as "cloister owns this"`,
      );
    }
    if (!/^https?:\/\//.test(p)) {
      throw new Error(
        `harness target "${t.name}" declares provenance "${p}", which is not a URL — ` +
          `name the owning project concretely, not a category`,
      );
    }
  }

  //    4c-3. Every harness target names a declared vault service. The target
  //        deliberately does not restate upstream/injection, so an unresolvable
  //        `service` means the harness has no credential path at all — better a
  //        build error than a 401 at launch.
  const services = validated.gateway?.vaultProxyServices ?? [];
  for (const t of validated.gateway?.harnessTargets ?? []) {
    if (!services.some((svc) => svc.name === t.service)) {
      throw new Error(
        `harness target "${t.name}" names service "${t.service}", which no ` +
          `[[gateway.vaultProxyServices]] entry declares ` +
          `(declared: ${services.map((s) => s.name).sort().join(", ") || "none"})`,
      );
    }
  }

  //    4d. The capability lattice resolves (ADR-0027 / cloister-e059ea).
  //        `provides` / `requires` are declared per input in
  //        manifest/cluster.capnp, and the matchmaker is what makes them
  //        MEAN something: an unsatisfied, ambiguous, self-provided or
  //        cyclic declaration fails the build here rather than producing a
  //        cluster.ts whose capability graph is quietly wrong. Today no
  //        input declares a lattice, so this is a no-op — but it is wired
  //        NOW so the first declaration is validated, instead of the check
  //        arriving after someone has already shipped a broken graph.
  //        Capabilities cloister implements ITSELF (not delegated to an input)
  //        count as providers — otherwise a correct `requires` on a substrate
  //        capability reads as unsatisfiable. ADR-0024 (credential-isolation,
  //        the vault proxy) and confinement/v1 are the live ones. When
  //        ADR-0027's `cloister-spec/cloister/<name>/v<n>/` directory
  //        convention lands, derive this list from the filesystem instead of
  //        maintaining it here.
  const SUBSTRATE_CAPABILITIES = [
    "cloister/credential-isolation/v1",
    "cloister/confinement/v1",
  ];
  const { matchCapabilities, MatchError } = await import("./capability-matchmaker.mjs");
  try {
    matchCapabilities(validated.inputs ?? [], { substrateProvides: SUBSTRATE_CAPABILITIES });
  } catch (e) {
    if (e instanceof MatchError) {
      throw new Error(`capability lattice does not resolve (${e.code}): ${e.message}`);
    }
    throw e;
  }

  return validated;
}

// Re-exported so `cloister cluster k8s` sees bundles exactly as the build
// check did (one definition, in connections.mjs).
export { checkableBundle };

/** Return the first duplicated value in `arr`, or null if all unique. */
function firstDuplicate(arr) {
  const seen = new Set();
  for (const v of arr) {
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return null;
}

function findAllIndices(arr, target) {
  return arr.reduce((acc, v, i) => (v === target ? [...acc, i] : acc), []);
}

// ── gateway.actor.fingerprint shape gate ────────────────────────────────────
//
// `[gateway.actor] fingerprint` is the cluster's published identity: an EMPTY
// value is the documented Interlace opt-out (src/routes/well-known.ts returns
// 404 for discovery), and a NON-empty value is served verbatim on
// /.well-known/interlace/index.json to every peer that discovers us.
//
// Nothing validated its shape, so `sha256:placeholder-pinned-at-deploy-time`
// shipped in the emitter default. That string is TRUTHY, so it passed the
// opt-out guard and published a fabricated identity — empty fails closed, a
// placeholder fails OPEN. Same family as the cloister-21e42e empty-value sweep,
// one rung up: the sweep made emptiness safe, and this makes non-emptiness
// *mean something*.
//
// Rule: empty (opt-out) OR exactly "sha256:" + 64 lowercase hex. Char scan, no
// regex, per the operator's standing rule.
const FP_PREFIX = "sha256:";
const HEX_DIGITS = "0123456789abcdef";

/** True if `s` is exactly 64 lowercase hex digits. Pure; exported for tests. */
export function isSha256Hex(s) {
  if (s.length !== 64) return false;
  for (const ch of s) if (!HEX_DIGITS.includes(ch)) return false;
  return true;
}

/**
 * Refuse a `[[gateway.skills]]` row no run can satisfy (4c-2a). A run lists
 * the harness's skills directory and reads each declared skill by its name,
 * so a name that is empty, `.` or `..`, or holds a `/` or a NUL is no entry's
 * there. A pin is empty, which declares the skill unpinned, or the digest a
 * run computes, `sha256:` and 64 lowercase hex, which is the only form that
 * can match. Exported for tests.
 *
 * @param {{name: string, digest: string}} skill
 */
export function assertSkillRow({ name, digest }) {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new Error(
      `[[gateway.skills]] name ${JSON.stringify(name)} names no directory: a skill is ` +
        `one entry of the harness's skills directory, read by its name (ADR-0061)`,
    );
  }
  if (digest !== "" && !(digest.startsWith(FP_PREFIX) && isSha256Hex(digest.slice(FP_PREFIX.length)))) {
    throw new Error(
      `[[gateway.skills]] "${name}" digest ${JSON.stringify(digest)} is no digest a run ` +
        `computes, so no skill matches it: pin it with \`cloister skills pin\`, which writes ` +
        `"sha256:" and 64 lowercase hex, or set it to "" to declare the skill unpinned`,
    );
  }
}

/**
 * Return the fingerprint unchanged when it is a valid opt-out ("") or a
 * well-formed `sha256:<64 hex>`; throw otherwise. Exported for tests.
 */
export function assertActorFingerprint(fp) {
  if (fp === "") return fp;
  if (fp.startsWith(FP_PREFIX) && isSha256Hex(fp.slice(FP_PREFIX.length))) return fp;
  throw new Error(
    `toml-to-cluster: [gateway.actor] fingerprint is malformed: ${JSON.stringify(fp)}\n` +
    `  It must be "" (opt out of Interlace discovery) or "sha256:" + 64 lowercase hex.\n` +
    `  A non-empty value is PUBLISHED verbatim on /.well-known/interlace/index.json,\n` +
    `  so a placeholder advertises a fabricated cluster identity to every peer.`,
  );
}

/**
 * Render a validated Cluster object as a TS module string: this
 * repository's src/generated/cluster.ts, which gen/cluster-ts.mjs writes.
 * (The legacy capnp→ts pipeline, build-cluster.mjs, was retired in
 * cloister-ab8f21.)
 *
 * @param {object} cluster
 * @returns {string} TS module source
 */
export function renderClusterTs(cluster) {
  const body = JSON.stringify(cluster, null, 2);
  return `// SPDX-License-Identifier: AGPL-3.0-or-later
//
// AUTO-GENERATED by gen/cluster-ts.mjs. Do NOT edit by hand.
// Regenerate with \`task cluster:ts\` after editing cluster.toml.
//
// Source: cluster.toml → ClusterSchema.parse → this file.
// See ADR-0025 for the bidi pipeline (TOML overlay, capnp substrate).

// Side-effect import: keeps cluster.zod.ts in the dependency graph
// so \`task lint\`'s tsc pass type-checks the schema-bridge codegen
// alongside this emitted module. This is the structural anchor for the
// migration off hand-authored cluster-types.ts (ADR-0025).
import type {} from "./cluster.zod.js";

import type { Cluster } from "../manifest/cluster-types.js";

export const cluster: Cluster = ${body} as const;
`;
}

// ── Internal helpers ──────────────────────────────────────────────────────

/**
 * Un-flatten the TOML-side discriminated-union shape into the
 * zod-side nested shape. Idempotent — passing through already-nested
 * input is a no-op.
 *
 * TOML side: `{ kind: "external", external: {...}, ...rest }`
 * Zod side:  `{ kind: { external: {...} }, ...rest }`
 */
function unflattenForSchema(raw) {
  const out = { ...raw };
  if (Array.isArray(raw.bundles)) {
    out.bundles = raw.bundles.map(unflattenBundleKind);
  }
  // ADR-0026 / cloister-cf7a3b Phase 1a — `[inputs.<name>]` TOML blocks
  // parse into an OBJECT keyed by name; zod expects an ARRAY of
  // InputSpec where `name` is a first-class field. Convert here.
  // Back-compat: missing/empty `inputs` table → empty array.
  out.inputs = unflattenInputs(raw.inputs);
  // cloister-345ad1 / ADR-0031 Phase 2 — `[[routes]]` TOML blocks parse
  // as an array-of-tables; each row's discriminated-union (kind = "...")
  // needs un-flattening into the zod-nested shape. Back-compat: missing
  // `[[routes]]` → empty array.
  out.routes = unflattenRoutes(raw.routes);
  // cloister-c919d7 / ADR-0031 Phase 4a — `[gateway]` TOML block carries
  // operator-authored Gateway-level surface (metadata + actor + policy).
  // Missing `[gateway]` → all-empty value (the emitter falls through to
  // its ART-default template + emits a warning). Per the back-compat
  // contract: pre-Phase-4a cluster.toml files keep working.
  out.gateway = normalizeGateway(raw.gateway);
  // ADR-0030 §A2 + §A4 / cloister-0e3004 — `[[edges]]` TOML array of
  // cross-tenant edge declarations. Missing → empty array (back-compat:
  // pre-ADR-0030 cluster.toml has no edges; single-tenant deployments
  // never declare any).
  out.edges = unflattenEdges(raw.edges);
  // ADR-0073, amendment of 2026-11-24 — `[inspect]`: the CRDs and mapping
  // files the checkout supplies to `cloister inspect`. Missing → empty
  // (cloister's own schemas and entries only); the schema gives each field
  // its default, and refuses a key it does not define.
  out.inspect = raw.inspect === undefined ? {} : raw.inspect;
  return out;
}

/**
 * ADR-0030 §A2 + §A4 (cloister-0e3004): normalize `[[edges]]` TOML
 * array-of-tables into the zod-expected EdgeSpec[] shape. Defaults
 * every field to "" so partial declarations parse cleanly.
 */
function unflattenEdges(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return [];
  return raw.map((e) => ({
    from:        typeof e.from        === "string" ? e.from        : "",
    to:          typeof e.to          === "string" ? e.to          : "",
    appProtocol: typeof e.appProtocol === "string" ? e.appProtocol : "",
    transport:   typeof e.transport   === "string" ? e.transport   : "",
  }));
}

/**
 * Phase 2 (Commit 2): un-flatten `[[routes]]` rows into the zod-nested
 * Route shape. Per cloister-345ad1 / ADR-0031.
 *
 * TOML side carries the discriminated union as `kind = "<variant>"` +
 * (for payload variants) a sibling `<variant> = {...}` table; the
 * zod ClusterSchema expects `kind: { <variant>: <payload> }` where
 * void variants set the payload to `null`. Same shape pattern the
 * Bundle.kind un-flattener already uses.
 *
 * `mcp` is the deepest nesting: route.kind.mcp.backends[] each carry
 * their own union (BackendKind) which we delegate to the bundle-style
 * un-flattener (kind = "<variant>" + sibling payload table).
 */
function unflattenRoutes(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map(unflattenRoute);
}

/** Void route variants (no payload table) — must un-flatten to `{ <variant>: null }`. */
const VOID_ROUTE_KINDS = new Set([
  "health",
  "wellKnownInterlace",
  "disclosure",
  "wellKnownIdentityBridge",
  "ociRegistry",
  "wellKnownMcpRegistry",
  "caBundle",
]);

function unflattenRoute(r) {
  // Already-nested form (e.g. constructed in JS, not from TOML).
  if (r && typeof r === "object" && r.kind && typeof r.kind === "object" && !Array.isArray(r.kind)) {
    return r;
  }
  if (!r || typeof r.kind !== "string") {
    // Let zod surface the precise error.
    return r;
  }
  const tag = r.kind;
  const { kind: _kind, [tag]: payload, ...rest } = r;
  if (VOID_ROUTE_KINDS.has(tag)) {
    // Void variant — zod expects `null` payload.
    return { ...rest, kind: { [tag]: null } };
  }
  // Payload variant — recurse for `mcp` (backends carry their own union).
  if (tag === "mcp") {
    return { ...rest, kind: { mcp: unflattenMcpRouteSpec(payload) } };
  }
  return { ...rest, kind: { [tag]: payload } };
}

function unflattenMcpRouteSpec(spec) {
  if (!spec || typeof spec !== "object") return spec;
  const backends = Array.isArray(spec.backends) ? spec.backends.map(unflattenBackend) : [];
  return { ...spec, backends };
}

function unflattenBackend(b) {
  if (b && typeof b === "object" && b.kind && typeof b.kind === "object" && !Array.isArray(b.kind)) {
    return b;
  }
  if (!b || typeof b.kind !== "string") {
    return b;
  }
  const tag = b.kind;
  const { kind: _kind, [tag]: payload, ...rest } = b;
  return { ...rest, kind: { [tag]: payload } };
}

/** InputSpec's declared shape, cached from the generated schema. */
let inputShape = null;
let harnessTargetShape = null;
let externalShape = null;

function unflattenInputs(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    // Already-array shape (e.g. operator wrote `[[inputs]]` with explicit
    // `name = ...` instead of the `[inputs.<name>]` table-key sugar).
    return raw.map(normalizeInputDefaults);
  }
  if (typeof raw !== "object") return [];
  // TOML `[inputs.<name>]` → { <name>: { ref, version, ... } }
  return Object.entries(raw).map(([name, spec]) => {
    assertDeclaredInputKeys(name, spec, inputShape);
    return normalizeInputDefaults({
      name,
      ...(spec && typeof spec === "object" ? spec : {}),
    });
  });
}

/**
 * Phase 4a (cloister-c919d7 / ADR-0031): normalize the `[gateway]` TOML
 * block into the zod-expected Gateway shape. Missing block → all-empty
 * value (zod still validates; the emitter's fall-through rule treats it
 * as "use ART-default template").
 *
 * Every field defaults to the canonical "unspecified" shape per the
 * schema's `$comment`:
 *   - Text → "" (empty string)
 *   - Bool → false
 *   - UInt32 → 0
 *
 * Operators only need to supply the fields they want to override; the
 * absent ones get the empty default. The emitter then chooses between
 * (a) using TOML values when present, or (b) falling through to the
 * ART-default template when the gateway is all-empty.
 */
function normalizeGateway(raw) {
  const g = (raw && typeof raw === "object" && !Array.isArray(raw)) ? raw : {};
  const metadata = (g.metadata && typeof g.metadata === "object") ? g.metadata : {};
  const actor    = (g.actor    && typeof g.actor    === "object") ? g.actor    : {};
  const policy   = (g.policy   && typeof g.policy   === "object") ? g.policy   : {};
  return {
    metadata: {
      name:    typeof metadata.name    === "string" ? metadata.name    : "",
      version: typeof metadata.version === "string" ? metadata.version : "",
      metaNamespace: typeof metadata.metaNamespace === "string" ? metadata.metaNamespace : "",
    },
    actor: {
      fingerprint:     assertActorFingerprint(typeof actor.fingerprint === "string" ? actor.fingerprint : ""),
      algorithm:       typeof actor.algorithm       === "string" ? actor.algorithm       : "",
      pubkeyBinding:   typeof actor.pubkeyBinding   === "string" ? actor.pubkeyBinding   : "",
      attestationRepo: typeof actor.attestationRepo === "string" ? actor.attestationRepo : "",
      tunnelEndpoint:  typeof actor.tunnelEndpoint  === "string" ? actor.tunnelEndpoint  : "",
    },
    policy: {
      maxCertLifetimeSeconds:
        typeof policy.maxCertLifetimeSeconds === "number" ? policy.maxCertLifetimeSeconds : 0,
      requireInterlock:
        typeof policy.requireInterlock === "boolean" ? policy.requireInterlock : false,
      minAlgorithm:
        typeof policy.minAlgorithm === "string" ? policy.minAlgorithm : "",
    },
    vaultProxyServices: normalizeVaultProxyServices(g.vaultProxyServices),
    harnessTargets: normalizeHarnessTargets(g.harnessTargets),
    skills: normalizeSkills(g.skills),
  };
}

// Harness profiles (cloister-742e19, ADR-0057). Injection strategy and upstream
// are deliberately ABSENT: they are read from the named vaultProxyServices
// entry, so the two declarations cannot drift apart.
function normalizeHarnessTargets(raw) {
  if (!Array.isArray(raw)) return [];
  // FIELD LIST DERIVED FROM THE SCHEMA, not restated here. This function used
  // to enumerate eleven keys by hand, and adding a twelfth to cluster.capnp
  // (`subscriptionTokenEnv`, ADR-0064) left it declarable and INVISIBLE: the
  // operator could write it in cluster.toml, `task cluster:emit` would drop it,
  // and nothing said so. CLAUDE.md names this exact shape — it is how
  // ADR-0051's `connection` shipped, and how a typo'd `[inputs.*]` key was
  // silently erased by the round-trip.
  //
  // Falls back to the hand list ONLY if the shape is unavailable, and says so
  // loudly rather than silently narrowing the projection.
  const keys = harnessTargetShape ? Object.keys(harnessTargetShape) : null;
  if (!keys) {
    throw new Error(
      "cannot derive harness-target fields: HarnessTargetSchema shape unavailable. " +
      "Refusing to project from a hand-written key list — that is how a declared " +
      "field becomes invisible.",
    );
  }
  return raw.map((t) => {
    const h = t && typeof t === "object" && !Array.isArray(t) ? t : {};
    const out = {};
    for (const key of keys) {
      const v = h[key];
      // Arrays and strings are the only two shapes HarnessTarget carries. The
      // default mirrors the field's kind so an absent value normalizes the way
      // capnp would, rather than becoming undefined and vanishing downstream.
      out[key] = Array.isArray(v) ? v
        : typeof v === "string" ? v
        : Array.isArray(h[key]) ? [] : (typeof v === "boolean" ? v : (v ?? defaultFor(key)));
    }
    return out;
  });
}

/**
 * Zero value for a harness-target field whose declaration is absent.
 *
 * Derived from the zod shape's own type rather than a per-field table: a list
 * defaults to `[]`, everything else to `""`. Getting this from the schema is
 * what keeps a newly added field from defaulting to `undefined` and disappearing
 * between the projection and the consumer.
 */
function defaultFor(key) {
  const def = harnessTargetShape?.[key];
  const typeName = def?._def?.typeName ?? def?.def?.type ?? "";
  return /array/i.test(String(typeName)) ? [] : "";
}

// ADR-0061. Skills admitted to the trust boundary. An absent [[gateway.skills]]
// normalizes to [] — declaring none is a valid posture (confinement still
// applies), and is distinct from declaring one with no digest, which is
// "admitted but unpinned" and says so on every run.
function normalizeSkills(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((t) => {
    const k = t && typeof t === "object" && !Array.isArray(t) ? t : {};
    return {
      name: typeof k.name === "string" ? k.name : "",
      digest: typeof k.digest === "string" ? k.digest : "",
    };
  });
}

// ADR-0051. An absent [inputs.*.connection] table normalizes to the `unset`
// transport, which the resolver treats exactly as today (mcpProxy via
// urlBinding). That is what makes the field backward-compatible: existing
// manifests parse and resolve unchanged.
//
// `transport` is a string in TOML and a tagged union in the schema, the same
// asymmetry `injection` has on vaultProxyServices — TOML has no unions.
function normalizeConnection(raw) {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const t = typeof c.transport === "string" ? c.transport.trim() : "";
  return {
    transport: t === "uds" ? { uds: null } : { unset: null },
    socketPath: typeof c.socketPath === "string" ? c.socketPath : "",
    vaultSlice: typeof c.vaultSlice === "string" ? c.vaultSlice : "",
  };
}

function normalizeVaultProxyServices(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return [];
  return raw.map((svc) => {
    const s = svc && typeof svc === "object" && !Array.isArray(svc) ? svc : {};
    return {
      name: typeof s.name === "string" ? s.name : "",
      upstreamBaseUrl: typeof s.upstreamBaseUrl === "string" ? s.upstreamBaseUrl : "",
      defaultAllowedSubs: Array.isArray(s.defaultAllowedSubs) ? s.defaultAllowedSubs : [],
      rateLimitPerMinute: typeof s.rateLimitPerMinute === "number" ? s.rateLimitPerMinute : 0,
      injection: normalizeVaultProxyInjection(s),
    };
  });
}

function normalizeVaultProxyInjection(svc) {
  if (svc && typeof svc.injection === "object" && !Array.isArray(svc.injection)) {
    return svc.injection;
  }
  const tag = typeof svc?.injection === "string" ? svc.injection : "";
  if (tag === "authorizationBearer") return { authorizationBearer: null };
  if (tag === "authorizationBasic") return { authorizationBasic: null };
  if (tag === "headerNamed") {
    const payload = svc.headerNamed && typeof svc.headerNamed === "object" ? svc.headerNamed : {};
    return { headerNamed: { name: typeof payload.name === "string" ? payload.name : "" } };
  }
  if (tag === "queryParam") {
    const payload = svc.queryParam && typeof svc.queryParam === "object" ? svc.queryParam : {};
    return { queryParam: { name: typeof payload.name === "string" ? payload.name : "" } };
  }
  if (tag === "bodyField") {
    const payload = svc.bodyField && typeof svc.bodyField === "object" ? svc.bodyField : {};
    return { bodyField: { path: typeof payload.path === "string" ? payload.path : "" } };
  }
  // Let zod/build-time validation surface malformed declarations.
  return { [tag]: null };
}

/**
 * Reject an [inputs.*] key that InputSpec does not declare (cloister-71a9f4).
 *
 * This must run BEFORE normalizeInputDefaults, because that function rebuilds
 * the object from a fixed field list and therefore DROPS anything unknown.
 * The strict ClusterSchema downstream then sees a clean object and passes.
 * Net effect before this guard: `urlBindingg = "TYPO"` was silently deleted
 * from the operator's own cluster.toml when generation wrote it back in
 * canonical form (clusterToToml) — not merely ignored, erased.
 *
 * The declared key list is read from the generated schema, so a new capnp
 * field is accepted here without anyone editing this file.
 */
function assertDeclaredInputKeys(name, spec, inputShape) {
  if (!inputShape) return; // introspection unavailable — do not fail the build on that alone
  const declared = Object.keys(inputShape);
  for (const key of Object.keys(spec ?? {})) {
    if (!declared.includes(key)) {
      throw new Error(
        `[inputs.${name}] declares unknown field ${JSON.stringify(key)} — ` +
        `manifest/cluster.capnp's InputSpec declares: ${declared.slice().sort().join(", ")}. ` +
        `(Left unchecked this key is dropped and then erased from cluster.toml by the ` +
        `cluster-to-toml round-trip.)`,
      );
    }
  }
}

function normalizeInputDefaults(spec) {
  // Zod's strict shape requires every Text field + List field to be
  // present. Empty-string / empty-array defaults are the canonical
  // "unspecified" shape per the schema's $comment.
  // `urlBinding` / `serviceBinding` (cloister-05334b, P1 of LLO arc)
  // thread through to the [[generated_backends]] rows the resolver
  // writes — see cli/lib/cluster/resolve-inputs.mjs.
  // `tenancy` (ADR-0030 §A5, cloister-0e3004) defaults to all-empty
  // when absent: the input runs in the bundle of its own name, if one is
  // declared (ADR-0089 §5). The retired keys are carried so that
  // `inputHosts` can refuse a value by name.
  const rawTenancy = (spec.tenancy && typeof spec.tenancy === "object" && !Array.isArray(spec.tenancy))
    ? spec.tenancy
    : {};
  return {
    name:           typeof spec.name === "string" ? spec.name : "",
    ref:            typeof spec.ref === "string" ? spec.ref : "",
    version:        typeof spec.version === "string" ? spec.version : "",
    digest:         typeof spec.digest === "string" ? spec.digest : "",
    from:           typeof spec.from === "string" ? spec.from : "",
    provides:       Array.isArray(spec.provides) ? spec.provides : [],
    requires:       Array.isArray(spec.requires) ? spec.requires : [],
    urlBinding:     typeof spec.urlBinding === "string" ? spec.urlBinding : "",
    serviceBinding: typeof spec.serviceBinding === "string" ? spec.serviceBinding : "",
    // RETIRED ordinal (cloister-553c39). Always false: the value is DERIVED
    // from the server's declared transport by resolve-inputs and lives on the
    // generated backend rows. Kept in the shape because capnp ordinals are
    // append-only (ADR-0004); an operator can no longer state it.
    requiresSessionRetired: false,
    connection: normalizeConnection(spec.connection),
    mutableTagReason: typeof spec.mutableTagReason === "string" ? spec.mutableTagReason : "",
    tenancy: {
      mode:              typeof rawTenancy.mode      === "string" ? rawTenancy.mode      : "",
      workerdId:         typeof rawTenancy.workerdId === "string" ? rawTenancy.workerdId : "",
      trustedTier:       typeof rawTenancy.trustedTier === "boolean" ? rawTenancy.trustedTier : false,
      sharesWorkerdWith: Array.isArray(rawTenancy.sharesWorkerdWith) ? rawTenancy.sharesWorkerdWith : [],
      host:              typeof rawTenancy.host === "string" ? rawTenancy.host : "",
      sharesHostWith:    Array.isArray(rawTenancy.sharesHostWith) ? rawTenancy.sharesHostWith : [],
    },
  };
}

function unflattenBundleKind(b) {
  // Pass-through if already in zod-nested form. Still applies the
  // `perTenant` default below for forward-compat with pre-cedcf3 fixtures.
  let result;
  if (b && typeof b === "object" && b.kind && typeof b.kind === "object" && !Array.isArray(b.kind)) {
    result = b;
  } else if (!b || typeof b.kind !== "string") {
    // Leave malformed input alone; zod will reject it with a clear error.
    return b;
  } else {
    const tag = b.kind;
    // A hosted Worker with no [bundles.workerd] table names no host, and
    // `assertHosts` says so; an absent table is not a schema error.
    const payload = b[tag] ?? (tag === "workerd" ? {} : undefined);
    const remaining = { ...b };
    delete remaining[tag];
    delete remaining.kind;
    result = { ...remaining, kind: { [tag]: payload } };
  }
  // cloister-cedcf3 Phase 1: `perTenant` defaults to false for back-compat
  // with pre-ADR-0034 cluster.toml. Operators opt in by declaring it
  // explicitly. Zod requires the field per the regen'd schema; this
  // default makes the requirement transparent to existing configs.
  if (typeof result.perTenant !== "boolean") {
    result = { ...result, perTenant: false };
  }
  return normalizeBundleDefaults(result);
}

// cloister-a34edc: normalize the §1 confinement facet (cloister/confinement/v1).
// Missing → the empty deny-all manifest (fail-closed). fs.allow entries may be a
// bare string (read-only) or `{path, mode:"rw"}`; both normalize to the typed
// {path, mode} shape the capnp schema uses. Empty every dimension = DENY.
// Keys the facet declares. A key outside this set used to be DROPPED here
// without a word — the declarable-and-invisible failure CLAUDE.md records —
// so it is refused instead (cloister-991e65).
const CONFINEMENT_KEYS = ["fs", "network", "port", "credentialSource"];

function normalizeConfinement(c, bundleName) {
  const src = c && typeof c === "object" ? c : {};
  for (const key of Object.keys(src)) {
    if (key === "unixSocket") {
      throw new Error(
        `bundle "${bundleName}" declares confinement.unixSocket by hand. §6 grants are ` +
          `derived from [[bundles.ports]] and [[connections]] by \`cloister runtime plan\` ` +
          `(ADR-0070 §4), never written directly — declare the port or connection instead`,
      );
    }
    if (!CONFINEMENT_KEYS.includes(key)) {
      throw new Error(
        `bundle "${bundleName}" confinement declares unknown key ${JSON.stringify(key)} ` +
          `(declared: ${CONFINEMENT_KEYS.join(", ")}); refusing rather than dropping it`,
      );
    }
  }
  const fs = src.fs && typeof src.fs === "object" ? src.fs : {};
  const network = src.network && typeof src.network === "object" ? src.network : {};
  const port = src.port && typeof src.port === "object" ? src.port : {};
  return {
    fs: {
      allow: (Array.isArray(fs.allow) ? fs.allow : []).map((e) =>
        typeof e === "string"
          ? { path: e, mode: "" }
          : {
              path: typeof e?.path === "string" ? e.path : "",
              mode: e?.mode === "rw" ? "rw" : "",
            },
      ),
    },
    network: { allowHosts: Array.isArray(network.allowHosts) ? network.allowHosts : [] },
    port: {
      bind: typeof port.bind === "number" ? port.bind : 0,
      address: typeof port.address === "string" ? port.address : "",
    },
    credentialSource: typeof src.credentialSource === "string" ? src.credentialSource : "",
  };
}

function normalizeBundleDefaults(bundle) {
  if (!bundle || typeof bundle !== "object") return bundle;

  let result = {
    ...bundle,
    description:         typeof bundle.description === "string" ? bundle.description : "",
    holdsCredential:     Array.isArray(bundle.holdsCredential) ? bundle.holdsCredential : [],
    workerdServiceName:  typeof bundle.workerdServiceName === "string" ? bundle.workerdServiceName : "",
    hypervisorRationale: typeof bundle.hypervisorRationale === "string" ? bundle.hypervisorRationale : "",
    perTenant:           typeof bundle.perTenant === "boolean" ? bundle.perTenant : false,
    // cloister-a34edc: the §1 confinement facet. Defaults to the empty
    // (deny-all) manifest for bundles that don't declare one — which is the
    // fail-closed baseline (Inv 10). Operators opt in by declaring `[bundles.X.confinement]`.
    confinement:         normalizeConfinement(bundle.confinement, bundle.name),
  };

  if (result.kind && typeof result.kind === "object" && !Array.isArray(result.kind) && result.kind.external) {
    const external = result.kind.external && typeof result.kind.external === "object"
      ? result.kind.external
      : {};
    // The object below is hand-enumerated, so a key outside it was DROPPED
    // without a word — `entryPiont = "/bin/x"` vanished and the plan failed
    // later for a "missing" entryPoint (found by cloister-991e65's
    // runtime-plan-validates-the-whole-file tests). Refuse it by name instead.
    // The declared key list is read from the generated ExternalBundleSchema,
    // so a new capnp field is accepted here without editing this file.
    const declared = externalShape ? Object.keys(externalShape) : null;
    if (!declared) {
      throw new Error(
        "cannot check [bundles.external] keys: ExternalBundleSchema shape unavailable. " +
          "Refusing to project from a hand-written key list.",
      );
    }
    for (const key of Object.keys(external)) {
      if (!declared.includes(key)) {
        throw new Error(
          `bundle "${bundle.name}" [bundles.external] declares unknown field ${JSON.stringify(key)} ` +
            `(manifest/cluster.capnp's ExternalBundle declares: ${declared.slice().sort().join(", ")}); ` +
            `refusing rather than dropping it`,
        );
      }
    }
    // `env` is rows of { name, value }. Any other shape used to be coerced to
    // [] below, so `[bundles.external.env]` with `KEY = "v"` pairs (the shape
    // most TOML tools use) parsed clean and the workload started without the
    // variables. Refused here, by bundle and variable name and never by value
    // (cloister-2af426).
    if (external.env !== undefined) {
      const rows = `write one [[bundles.external.env]] row per variable, with name = "..." and one of value, connection or secret`;
      if (!Array.isArray(external.env)) {
        throw new Error(
          `bundle "${bundle.name}" [bundles.external] env must be a list of { name, value } rows; ${rows}; ` +
            `refusing rather than dropping it`,
        );
      }
      external.env.forEach((row, index) => {
        if (row === null || typeof row !== "object" || Array.isArray(row)) {
          throw new Error(
            `bundle "${bundle.name}" [bundles.external] env entry ${index} is not a { name, value } row; ${rows}`,
          );
        }
        if (row.name !== undefined && typeof row.name !== "string") {
          throw new Error(
            `bundle "${bundle.name}" [bundles.external] env entry ${index}: name must be a string`,
          );
        }
        if (row.value !== undefined && typeof row.value !== "string") {
          throw new Error(
            `bundle "${bundle.name}" [bundles.external] env ${JSON.stringify(row.name ?? "")}: ` +
              `value must be a string (quote numbers and booleans)`,
          );
        }
        for (const key of ["connection", "path", "secret", "secretKey"]) {
          if (row[key] !== undefined && typeof row[key] !== "string") {
            throw new Error(
              `bundle "${bundle.name}" [bundles.external] env ${JSON.stringify(row.name ?? "")}: ${key} must be a string`,
            );
          }
        }
      });
    }
    // `limits` is a table of quantities (ADR-0088). Kubernetes also reads a
    // bare number, so `cpu = 2` is likely; it is refused with the fix rather
    // than as a type error.
    if (external.limits !== undefined) {
      if (external.limits === null || typeof external.limits !== "object" || Array.isArray(external.limits)) {
        throw new Error(
          `bundle "${bundle.name}" [bundles.external] limits must be a table: [bundles.external.limits] with cpu = "..." and memory = "..."`,
        );
      }
      for (const key of ["cpu", "memory"]) {
        const value = external.limits[key];
        if (value !== undefined && typeof value !== "string") {
          throw new Error(
            `bundle "${bundle.name}" [bundles.external.limits] ${key} must be a string: quote it, as ${key} = "${String(value)}"`,
          );
        }
      }
    }
    // Every key the operator wrote is a declared one (checked above), and it
    // passes through as written: ClusterSchema (step 3) gives each omitted
    // field its capnp default and refuses a value of the wrong type. This
    // object used to be rebuilt from a hand list of fields, which made a new
    // capnp field DECLARABLE AND INVISIBLE until someone added it here: the
    // forward leg dropped it, the reverse leg wrote back "", and the edit was
    // erased from the operator's own file (cloister-8ae1f2). It also turned a
    // wrong type into a default without a word: `httpPort = "80"` became 0.
    result = { ...result, kind: { ...result.kind, external: { ...external } } };
  }

  return result;
}

/**
 * Refuse a `[[wires]]` row, naming the connection to write instead
 * (ADR-0075 §9). A wire and a connection are one statement, and two
 * declarations of one edge are two places for it to drift.
 *
 * What a wire declared is a connection, exactly:
 *
 *   - its `binding` is an env row on the source, bound to the connection;
 *   - its `transport` has no row: a connection's carrier is derived from
 *     where its two ends run;
 *   - its target is a port: the `[[bundles.ports]]` row the target declares
 *     for its `ipcSocket` path or its `httpPort` number. A connection's
 *     appProtocol is its port's, so where the target declares no such row
 *     the refusal says to declare one. What the listener speaks is the
 *     operator's to state, not this parser's to guess.
 *
 * The connection is named after the binding, in lowercase with "-" for "_":
 * a binding was unique per source, and so is that name. Its one target is in
 * env "compose", where a wire was carried (`cloister cluster up`).
 */
function refuseWires(raw) {
  if (raw?.wires === undefined) return;
  const wires = Array.isArray(raw.wires) ? raw.wires : [];
  const bundles = Array.isArray(raw.bundles) ? raw.bundles : [];
  const text = (v) => (typeof v === "string" ? v : "");
  const rows = wires.map((w, i) => {
    const binding = text(w?.binding);
    const from = text(w?.from);
    const to = text(w?.to);
    const name = binding.toLowerCase().replaceAll("_", "-") || `wire-${i}`;
    const head = `  [[wires]] row ${i} (${binding || "no binding"}: ${from || "?"} → ${to || "?"})`;
    const target = bundles.find((b) => b?.name === to);
    if (!target) return `${head} names "${to}", which is not a declared bundle. Remove it, or declare the bundle and write the connection below for it`;
    const ipcSocket = text(target.external?.ipcSocket);
    const httpPort = Number.isInteger(target.external?.httpPort) ? target.external.httpPort : 0;
    const ports = Array.isArray(target.ports) ? target.ports : [];
    const normal = (path) => posix.normalize(path);
    const port = ipcSocket !== ""
      ? ports.find((p) => text(p?.socket) !== "" && normal(p.socket) === normal(ipcSocket))
      : httpPort > 0 ? ports.find((p) => text(p?.socket) === "" && p?.port === httpPort) : undefined;
    const listener = ipcSocket !== "" ? `its ipcSocket ${JSON.stringify(ipcSocket)}` : httpPort > 0 ? `its httpPort ${httpPort}` : "";
    const missing = port
      ? ""
      : listener === ""
        ? `\n      "${to}" declares neither an ipcSocket nor an httpPort, so the wire named no listener: declare the [[bundles.ports]] row "${to}" serves`
        : `\n      "${to}" declares no [[bundles.ports]] row for ${listener}: declare one, with ${ipcSocket !== "" ? `socket = ${JSON.stringify(ipcSocket)}` : `port = ${httpPort}`}, expose = "cluster" and the appProtocol it speaks`;
    return [
      `${head} is written as:${missing}`,
      `      [[connections]]`,
      `      from = ${JSON.stringify(from)}`,
      `      name = ${JSON.stringify(name)}`,
      `      appProtocol = ${JSON.stringify(text(port?.appProtocol) || "<what the port speaks>")}`,
      `      [[connections.targets]]`,
      `      env = "compose"`,
      `      bundle = ${JSON.stringify(to)}`,
      `      port = ${JSON.stringify(text(port?.name) || "<the port's name>")}`,
      `    and, in bundle ${JSON.stringify(from)}'s [bundles.external]:`,
      `      [[bundles.external.env]]`,
      `      name = ${JSON.stringify(binding)}`,
      `      connection = ${JSON.stringify(name)}`,
    ].join("\n");
  });
  throw new Error(
    `cluster.toml declares [[wires]], which are retired: every edge is a [[connections]] row, ` +
      `and the name a wire's source read is an env row bound to it (ADR-0075 §9).` +
      (rows.length ? `\n${rows.join("\n")}` : ` Remove the empty \`wires\` key`),
  );
}

/**
 * Format a ZodError into a multi-line message that names every
 * field path that failed. Mirrors the shape operators see from
 * the rest of the cloister manifest-validation surface.
 */
function formatZodError(err) {
  if (!Array.isArray(err?.issues)) return String(err);
  return err.issues
    .map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`)
    .join("\n");
}
