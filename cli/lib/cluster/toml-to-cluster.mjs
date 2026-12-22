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
 *       │  refuse a field a file may not write (a retired `[[wires]]` row,
 *       │  `[storage]` table or key, or one nothing reads yet), naming what
 *       │  to write instead, and any key the published schema
 *       │  (schema/cluster.toml.schema.json) does not define
 *       │  read each union's word and table as capnp's member (toml-shape.mjs)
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
 * Exports `parseTomlToCluster`, its read before the checks of what a cluster
 * declares (`readClusterShape`), and `renderClusterTs`, and has no script
 * entry. `cloister cluster generate` (generate.mjs) writes what a cluster
 * directory runs from, and gen/cluster-ts.mjs writes this repository's
 * src/generated/cluster.ts with `renderClusterTs`.
 *
 * Phase 3 of ADR-0025's plan, which is archived as shipped:
 * docs/plans/archive/2026-05-17-bidi-toml-pipeline-shipped.md.
 */

import { parse as parseToml } from "smol-toml";
import { loadClusterSchema } from "./cluster-schema.mjs";
import { assertMicrovmConfinement } from "./confinement.mjs";
import { assertWorkspaces } from "./workspace.mjs";
import { assertStates } from "./state.mjs";
import { assertGatewayHost } from "./gateway-host.mjs";
import { assertLimits } from "./limits.mjs";
import { assertHosts, inputHosts } from "./hosts.mjs";
import { assertWorkerHosts } from "./worker-connections.mjs";
import { assertEnvBindings, assertPortsAndConnections, checkableBundle,
  assertNamespaces,
  assertNoNamespaceByName,
  assertTenantPlacements,
} from "./connections.mjs";
import { WITHHELD } from "./withheld-fields.mjs";
import { connectionProblem } from "./input-connection.mjs";
import { undeclared } from "./toml-schema.mjs";
import { capnpShape, isTable } from "./toml-shape.mjs";
import { imageRefProblem } from "../oci-artifact.mjs";

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Parse + validate a TOML cluster manifest, returning a validated
 * Cluster JS object whose shape matches ClusterSchema.
 *
 * Throws on:
 *   - TOML parse errors (malformed syntax)
 *   - a key the published cluster.toml schema does not define
 *   - a union's word that is left out, or names none of its members
 *   - zod schema violations (a value of the wrong type, a missing field)
 *   - semantic violations (a connection names a port no bundle declares)
 *   - a key a file may not write (WITHHELD: retired, or read by nothing
 *     yet), or one cloister derives (DERIVED_KEYS), each with what to write
 *     instead
 *
 * @param {string} tomlString
 * @returns {Promise<object>} validated Cluster
 */
export async function parseTomlToCluster(tomlString) {
  const validated = await readClusterShape(tomlString);
  return checkCluster(validated);
}

/**
 * Read a cluster.toml into the Cluster its text describes, before any check
 * of what the cluster declares: every key is one the published schema
 * defines, each union and each struct a file leaves out is read as capnp
 * reads it, and each value is held to its field's type, with a field the file
 * leaves out at its default. parseTomlToCluster runs it, then checks the
 * declaration, so a Cluster the parser returns is one this returns. The
 * writer is held to it: what clusterToToml writes for a Cluster this returns
 * reads back as that Cluster (cli/test/cluster/roundtrip-every-key.test.mjs).
 *
 * @param {string} tomlString
 * @returns {Promise<object>} the Cluster, as ClusterSchema parses it
 */
export async function readClusterShape(tomlString) {
  // 1. Parse TOML → raw JS.
  let raw;
  try {
    raw = parseToml(tomlString);
  } catch (e) {
    throw new Error(`TOML parse error: ${e.message}`);
  }
  // 1b. Every key the operator wrote is one the published schema defines
  //     (schema/cluster.toml.schema.json), or the file is refused. A key
  //     cloister knows, because it is withheld (WITHHELD: retired, or read
  //     by nothing yet) or derived (DERIVED_KEYS), is refused with what to
  //     write instead; any other is named by its path in the file. Read
  //     before anything else reads the file, so a typo is named as a typo.
  const unknown = undeclared(raw);
  for (const key of unknown) {
    const path = `${key.definition}.${key.key}`;
    const known = Object.hasOwn(WITHHELD, path) ? WITHHELD[path] : Object.hasOwn(DERIVED_KEYS, path) ? DERIVED_KEYS[path] : null;
    if (known) throw new Error(known.refusal(key, raw));
  }
  if (unknown.length > 0) {
    throw new Error(
      `cluster.toml declares ${unknown.map((k) => JSON.stringify(k.at)).join(", ")}, which the cluster.toml ` +
        `schema does not define (schema/cluster.toml.schema.json); refusing rather than dropping ` +
        `${unknown.length === 1 ? "it" : "them"}`,
    );
  }

  // 2. Read the file in the capnp shape (toml-shape.mjs): each union's word,
  //    `kind = "external"`, and its member's table, `[bundles.external]`,
  //    become the member capnp writes, `kind: { external: {…} }`. Every value
  //    is carried as written, so the schema below refuses a value of the
  //    wrong type, by its field, and fills in a field the file leaves out.
  const shaped = capnpShape(raw);
  refuseExternalShapes(shaped.bundles);

  // 3. Schema validate via zod (single source of truth, per ADR-0025).
  const { ClusterSchema } = await loadClusterSchema();
  try {
    return ClusterSchema.parse(shaped);
  } catch (e) {
    throw new Error(`cluster schema validation failed:\n${formatZodError(e)}`);
  }
}

/** Check what a Cluster `readClusterShape` read declares, and return it. */
async function checkCluster(validated) {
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

  //    4x. The actor's fingerprint is the cluster's published identity: empty,
  //        which opts out of Interlace discovery, or a sha256 digest (see
  //        assertActorFingerprint).
  assertActorFingerprint(validated.gateway.actor.fingerprint);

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

  //    4a-1. An operator's image is a reference cloister reads (ADR-0083 §2,
  //        amended 2026-12-22): Docker's rules decide what it means, and one
  //        Docker refuses, or whose digest is not sha256, is refused here,
  //        as written, before any registry is asked or any placement writes it.
  const imageProblems = validated.bundles.flatMap((bundle) => {
    const image = bundle.kind?.external?.image ?? "";
    const problem = image === "" ? null : imageRefProblem(image);
    return problem === null ? [] : [`bundle "${bundle.name}" [bundles.external] image ${JSON.stringify(image)} ${problem} (ADR-0083 §2)`];
  });
  if (imageProblems.length > 0) throw new Error(imageProblems.join("\n"));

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

  //    4b-3. Each input's connection is one cloister dials (ADR-0051 §5): a
  //        uds connection names its socket as a canonical absolute path, and
  //        no other transport names one. The input resolver reads the same
  //        rule (input-connection.mjs), so the two refuse the same file.
  const connectionProblems = (validated.inputs ?? []).map((input) => connectionProblem(input)).filter((p) => p !== null);
  if (connectionProblems.length > 0) throw new Error(connectionProblems.join("\n"));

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
  //    4c-1d-ii. A bundle that runs once per tenant is placed only where each
  //        tenant is given an instance of its own (ADR-0078 §6): any other
  //        placement starts one, which every tenant would reach.
  assertTenantPlacements(validated.bundles.map(checkableBundle));
  //    4c-1d-iii. The bundle that runs the gateway's Worker starts the image's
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
import type {} from "./cluster.zod.ts";

import type { Cluster } from "../manifest/cluster-types.ts";

export const cluster: Cluster = ${body} as const;
`;
}

// ── Internal helpers ──────────────────────────────────────────────────────

/**
 * Keys cloister derives, which a person may reach for, as `<struct>.<field>`.
 * The schema does not define them; the refusal says what to declare instead.
 *
 * @type {Readonly<Record<string, import("./withheld-fields.mjs").KnownKey>>}
 */
const DERIVED_KEYS = Object.freeze({
  // A §6 grant is derived from the bundle's ports and connections by
  // `cloister runtime plan` (ADR-0070 §4).
  "Confinement.unixSocket": {
    refusal: ({ row }) =>
      `bundle ${JSON.stringify(isTable(row) ? row.name : undefined)} declares confinement.unixSocket by hand. §6 grants are ` +
      `derived from [[bundles.ports]] and [[connections]] by \`cloister runtime plan\` ` +
      `(ADR-0070 §4), never written directly — declare the port or connection instead`,
  },
});

/**
 * Refuse an external bundle's `env` or `limits` written in a shape a person
 * is likely to reach for, naming the shape to write. The schema validation
 * refuses each too, as a value of the wrong type; this says what to write
 * instead. It names bundles and variables, never values.
 */
function refuseExternalShapes(bundles) {
  for (const bundle of Array.isArray(bundles) ? bundles : []) {
    const external = bundle?.kind?.external;
    if (!isTable(external)) continue;
    // `env` is rows of { name, value }. `[bundles.external.env]` with
    // `KEY = "v"` pairs is the shape most TOML tools use, and the parser used
    // to read it as no variables, so the workload started without them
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
  }
}

/**
 * Format a ZodError into a multi-line message that names every
 * field path that failed. Mirrors the shape operators see from
 * the rest of the cloister manifest-validation surface.
 */
function formatZodError(err) {
  if (!Array.isArray(err?.issues)) return String(err);
  return issueLines(err.issues, []).join("\n");
}

/**
 * One line per issue, at its full path. A capnp union is a choice of strict
 * objects, each keyed by its member, and the value the parser hands it holds
 * one member (toml-shape.mjs). zod reports a mistake inside that member as the
 * union's own "Invalid input", with each member's issues beside it, and the
 * member that defines the value's key is the one whose issues say what is
 * wrong: every other member reports that key as one it does not recognise.
 */
function issueLines(issues, prefix) {
  return issues.flatMap((issue) => {
    const path = [...prefix, ...issue.path];
    if (issue.code === "invalid_union" && Array.isArray(issue.errors)) {
      const defining = issue.errors.filter(
        (member) => !member.some((i) => i.code === "unrecognized_keys" && i.path.length === 0),
      );
      if (defining.length === 1) return issueLines(defining[0], path);
    }
    return [`  - ${path.join(".") || "<root>"}: ${issue.message}`];
  });
}
