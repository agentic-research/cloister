// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cluster-types.ts — TypeScript mirror of `manifest/cluster.capnp`
// (ADR-0009 Phase 1 / cloister-be0607).
//
// Same pattern as `src/manifest/types.ts` (which mirrors
// `manifest/cloister.capnp`). The types are written by hand because they
// carry the schema's comments, which its generated projection,
// `src/generated/cluster.zod.ts`, does not (ley-line-open-d554a0).
// `lint/test/type-duplication.test.mjs` holds their field names to the
// projection's, and `src/manifest/bundle-drift-guard.ts` their types.
//
// `src/generated/cluster.ts`, which `gen/cluster-ts.mjs` renders from
// cluster.toml, is typed by `Cluster` here, and `validateCluster` checks what
// the schema cannot state.

import type { ProtocolMode } from "../generated/cluster.zod.ts";

/**
 * The revisions of MCP the gateway speaks to an mcpProxy upstream (ADR-0015
 * Phase 2, amended 2026-12-23), as the enum of `manifest/cluster.capnp`
 * declares them: the generated type, so the modes are stated once.
 *
 * - `current` — MCP 2025-11-25: `initialize`, and a session when the backend
 *   requires one.
 * - `next` — MCP 2026-07-28, sessionless: `server/discover`, and the
 *   revision on every request.
 * - `auto` — `next` first, and `current` once the upstream refuses next's
 *   revision.
 */
export type { ProtocolMode };

/** Top-level cluster value — one per deployment. */
export interface Cluster {
  metadata: ClusterMetadata;
  bundles:  readonly Bundle[];
  /** Retired (ADR-0075 §9): always empty. Every edge is a `connections` row. */
  wires:    readonly Wire[];
  /** Retired (ADR-0078 §4): always empty. A bundle that keeps state declares it. */
  storage:  StoragePolicy;
  /**
   * Composable external inputs (ADR-0026 / cloister-cf7a3b). Each
   * entry names a tool / skill / agent-def / bundle by `ref` +
   * `version` (optionally `digest` for content-addressed pin or
   * `from` for dev-loop filesystem override). The optional
   * `provides`/`requires` lists carry the lego-blocks capability
   * declarations the matchmaker uses to wire inputs together at
   * compose time. Empty array = no external inputs (back-compat
   * with pre-Phase-1a cluster.toml). Resolver lands in Phase 1b.
   */
  inputs:   readonly InputSpec[];
  /**
   * Route declarations `cloister cluster generate` writes into the
   * gateway's declaration, gateway/gateway.json (ADR-0090; routes moved
   * into cluster.toml in Phase 2 of ADR-0031, cloister-345ad1). Mirrors
   * the Route + per-kind-spec shape from `manifest/cloister.capnp`. Empty
   * array = no routes declared in cluster.toml.
   */
  routes:   readonly Route[];
  /**
   * Operator-authored Gateway-level surface (metadata + actor + policy +
   * vault proxy services) `cloister cluster generate` writes into
   * gateway/gateway.json (Phase 4a of ADR-0031, cloister-c919d7; ADR-0090).
   * Mirrors the `Gateway` struct from `manifest/cloister.capnp` (same
   * self-contained-schema rationale as `routes` above).
   *
   * A value that sets none of those (what a cluster.toml with no
   * [gateway] gives) takes the renderer's default identity and policy;
   * see `gatewayValue` in `cli/lib/cluster/emit-gateway.mjs`.
   */
  gateway:  Gateway;
  /** Retired (ADR-0069 §4): always empty. An edge is a `connections` row. */
  edges?:   readonly EdgeSpec[];
  /**
   * Declared outbound connections (ADR-0069 §1 / cloister-991e65). Each
   * names the dialling bundle, the connection's name, its appProtocol, and
   * one target row per environment. On the microvm placement each lowers to
   * a confinement/v1 §6 connect grant (ADR-0070 §4).
   *
   * Optional in the TS mirror; absent = no connections.
   */
  connections?: readonly ConnectionSpec[];
  /**
   * The CRDs and mapping files the checkout supplies to `cloister inspect`
   * (ADR-0073, amendment of 2026-11-24). Optional in the TS mirror, like
   * `connections`; absent = cloister's own schemas and entries only.
   */
  inspect?: Inspect;
}

/**
 * One declared outbound connection (ADR-0069 §1). Mirrors
 * `manifest/cluster.capnp` `ConnectionSpec`. Not to be confused with
 * `Connection` (ADR-0051), which is how cloister reaches an INPUT.
 */
/**
 * `[inspect]` (ADR-0073, amendment of 2026-11-24): the CRDs and mapping files
 * the checkout supplies to `cloister inspect`. Every path is relative to
 * cluster.toml, and inside the checkout.
 */
export interface Inspect {
  /** Mapping files holding entries for kinds of object a resource holds whole. */
  mappings: readonly string[];
  /** The CRDs those kinds are checked against, as the cluster has them. */
  crds: readonly InspectCrd[];
}

/**
 * One CRD file. A kind it defines that is defined already (by a projection
 * cloister ships, or for a row naming an environment by a row for every
 * environment) must be listed in `replaces`: nothing is decided by precedence.
 */
export interface InspectCrd {
  file: string;
  /** The environment this CRD is for; `""` is every environment. */
  env: string;
  /** Each `"<apiVersion> <kind>"` this file defines that is defined already, and replaces. */
  replaces: readonly string[];
}

export interface ConnectionSpec {
  /** The dialling bundle. */
  from: string;
  /** The connection's name; (from, name) is unique. */
  name: string;
  /** ADR-0030 §A4 label; must equal the target port's `appProtocol`. */
  appProtocol: string;
  /** One row per environment; `env` unique within the connection. */
  targets: readonly ConnectionTarget[];
  /**
   * ADR-0070 §3 floor: `""` | `"none"` | `"policy"` | `"capability"`. The
   * build fails when the meet of the two ends' placement strengths is lower.
   */
  minStrength: string;
}

/**
 * One environment's answer to a connection: a bundle's port, or a Kubernetes
 * Service cloister does not place, exactly one of the two (ADR-0069 §1,
 * amendment of 2026-12-08). cloudRun / cloudSql targets arrive as appended
 * fields.
 */
export interface ConnectionTarget {
  /** Environment name, e.g. `"local"`; selected by `runtime plan --env`. */
  env: string;
  /** A declared bundle other than the connection's `from`. Empty for a Service target. */
  bundle: string;
  /** A port NAME on `bundle` whose `expose` is not `"none"`. Empty for a Service target. */
  port: string;
  /**
   * A Service in the cluster that is no bundle, in place of `bundle` and
   * `port`. Every field is empty when the target is a bundle. Only a bundle
   * placed kubernetes or knative in this env may name one, and its strength
   * is "none" (ADR-0070 §3).
   */
  kubernetesService: KubernetesServiceTarget;
}

/**
 * A Service in the cluster, as the cluster names it: its name and namespace,
 * which its DNS name is made of, and the port number a caller dials. A
 * number, not the port's name: cloister does not read the Service, and an
 * address states the number.
 */
export interface KubernetesServiceTarget {
  /**
   * A DNS-1123 label: the widest name the API gives a Service. Without
   * KEP-5311's relaxed validation it also starts with a letter (DNS-1035), and
   * the Service exists already, so that is the cluster's to hold, not cloister's.
   */
  name: string;
  /** A DNS-1123 label. Never the namespace of a bundle placed kubernetes. */
  namespace: string;
  /** The Service port a caller dials (`spec.ports[].port`), 1-65535. */
  port: number;
}

/**
 * One named inbound port (ADR-0069 §1). Mirrors `manifest/cluster.capnp`
 * `PortSpec`. Names and numbers are unique per bundle; checked by
 * toml-to-cluster.
 */
export interface PortSpec {
  /** a-z, 0-9 and hyphen; connections reference the port by this name. */
  name: string;
  /**
   * 1-65535, or 0 when the port is a unix socket (`socket`): exactly one of
   * the two. On microvm, the guest-loopback port the channel is presented on.
   */
  port: number;
  /** ADR-0030 §A4 label. */
  appProtocol: string;
  /**
   * `"none"` | `"cluster"` | `"edge"`; `""` means `"none"` (ADR-0069 §2).
   * `"edge"` on microvm: `cluster up` also publishes it on 127.0.0.1:<port>.
   * Never `"edge"` on a socket port: there is no number to publish.
   */
  expose: string;
  /**
   * The absolute path of the unix socket the bundle listens on, in place of
   * a TCP number (ADR-0075 §9). Only compose carries it: it mounts the
   * socket's directory into the bundle and its declared callers (§11).
   */
  socket: string;
  /**
   * The program serves this port on loopback alone, whatever address it is
   * told, so its placement presents the port to the bundle's peers
   * (ADR-0091). A TCP port only.
   */
  loopbackOnly: boolean;
}

/**
 * One composable input. Phase 1a is schema-only — operators can
 * declare these in cluster.toml without erroring; resolver is a
 * no-op until Phase 1b ships. Per ADR-0026.
 *
 * The `provides`/`requires` fields anticipate ADR-0027's lego-blocks
 * capability matchmaker — operators can declare capability intent
 * ahead of the substrate that consumes the declarations; the
 * matchmaker reads these directly without schema change.
 */
export interface InputSpec {
  /** Logical name (the `[inputs.<name>]` block key). Must be unique. */
  name:     string;
  /** Addressable ref — `file://`, `https://`, or registry id. */
  ref:      string;
  /** Semver range or exact version. Empty = no constraint. */
  version:  string;
  /** Optional content-addressed pin (`sha256:<hex>`). Empty = no pin. */
  digest:   string;
  /** Optional dev-loop override (`file:///abs/path`). Empty = use ref. */
  from:     string;
  /** Capabilities this input PROVIDES (`cloister/<name>/v<n>` shape). */
  provides: readonly string[];
  /** Capabilities this input REQUIRES. */
  requires: readonly string[];
  /**
   * Optional name of the env-var binding holding the upstream URL
   * (e.g. `"LLO_MCP_URL"`). Threaded through to the
   * `[[generatedBackends]]` row in `cluster.lock.toml` so the
   * downstream manifest emitter can wire the resulting `mcpProxy`
   * backend to the right binding. Empty string = unset (the resolver
   * still emits the generated backend but with `urlBinding=""`).
   * Per cloister-05334b (Phase 1 of LLO arc).
   */
  urlBinding: string;
  /**
   * Optional name of a workerd `Fetcher` Service binding that resolves
   * to the upstream (e.g. `"LSP_MCP"`). Same precedence rules apply as
   * in `HttpForwardBackend.serviceBinding` — when set + bound, the
   * runtime calls `env[serviceBinding].fetch(...)` and bypasses the
   * `internet` ACL. Per cloister-05334b.
   */
  serviceBinding: string;
  /**
   * RETIRED ordinal @10 (cloister-553c39). Was `requiresSession`, an operator
   * override. The value is now DERIVED from the transport the server declares
   * and lives on the backend rows (see HttpForwardBackend below); an input that
   * declares no transport is REFUSED rather than defaulted. Retained under a
   * retired name because capnp ordinals are append-only (ADR-0004).
   */
  requiresSessionRetired: boolean;
  /**
   * How to REACH this input (ADR-0051). Structured components, never a
   * connection string — transport, endpoint and credential stay independently
   * governable.
   *
   * Unset (or `transport: {unset:null}`) preserves today's behavior exactly:
   * resolve to an `mcpProxy` backend via `urlBinding` / `serviceBinding`.
   */
  connection?: Connection;
  /**
   * WHY a mutable-tag pin is accepted for this input when the OCI digest
   * cannot be resolved (ADR-0041). Empty = fail closed (the default).
   *
   * A reason rather than a boolean: a bare `true` records that someone
   * accepted a supply-chain downgrade but not why, nor what must become true
   * before it lifts.
   */
  mutableTagReason?: string;
  /**
   * Composable tenancy declaration (ADR-0030 §A5 / cloister-0e3004): where
   * the input runs in the cluster, and with which inputs (ADR-0089 §5).
   *
   * Optional in the TS mirror so pre-ADR-0030 cluster.toml continues to
   * parse + type-check. When absent, downstream readers treat it as an
   * all-empty TenancySpec.
   */
  tenancy?: TenancySpec;
}

/**
 * How an input is reached (ADR-0051). A `uds` transport means the input is a
 * same-host server with NO listening TCP port — exposure scoped by filesystem
 * permissions rather than by a loopback port.
 */
export interface Connection {
  transport:   ConnectionTransport;
  /**
   * The socket a `uds` connection dials, as a canonical absolute path, dialed
   * as written; empty for any other transport. The parser refuses it
   * otherwise (ADR-0051 §5, `cli/lib/cluster/input-connection.mjs`).
   */
  socketPath:  string;
  /**
   * Vault slice reference — never an inline secret (ADR-0010). Unread: no
   * transport cloister dials carries a credential yet, so the parser refuses
   * it (ADR-0051 §5) and it is always empty.
   */
  vaultSlice:  string;
}

export type ConnectionTransport =
  | { unset: null }   // no connection declared — mcpProxy via urlBinding
  | { uds:   null };  // capnp ToolCall over UDS via the companion dial

/**
 * Composable tenancy declaration (ADR-0030 §A5 / cloister-0e3004).
 * Mirrors `manifest/cluster.capnp` `TenancySpec` struct.
 *
 * ADR-0030 describes server.json `_meta.art.cloister/v1.tenancy` defaults
 * for empty fields. Nothing reads them yet, so an empty field is empty.
 */
export interface TenancySpec {
  /**
   * Unread, so the parser refuses it (ADR-0030 §A5, amended 2026-12-21) and
   * it is always empty. Each shape it named is declared by a field that is
   * read: co-located is `host`; external is no `host`, with a bundle of the
   * input's own name or none; per-tenant is `perTenant` on the bundle the
   * input runs in (ADR-0034).
   */
  mode?: string;
  /** Retired (ADR-0089 §5): the parser refuses a value. Write `host`. */
  workerdId?: string;
  /**
   * Trusted-tier hint. True = may carry hypervisor-layer bindings, and
   * runs in a hypervisor-tier host. False (or absent) = tool-bundle.
   * Substrate fails closed: only explicit true grants the tier.
   */
  trustedTier?: boolean;
  /** Retired (ADR-0089 §5): the parser refuses a value. Write `sharesHostWith`. */
  sharesWorkerdWith?: readonly string[];
  /**
   * The bundle this input runs in (ADR-0089 §5). Empty = the bundle of the
   * input's own name, when one is declared; otherwise the input runs outside
   * the cluster. Read through `inputHosts` (cli/lib/cluster/hosts.mjs).
   */
  host?: string;
  /**
   * Explicit co-tenancy edges. Non-empty asserts these inputs run in the
   * same bundle as this one; the parser refuses it when they do not.
   */
  sharesHostWith?: readonly string[];
}

/**
 * Retired (ADR-0069 §4). An edge said "tenant `from` reaches tenant `to`,
 * speaking `appProtocol`" (ADR-0030 §A4), and nothing read one but a rail that
 * checked the label. It is written as a connection: a `connections` row to a
 * port `to` declares, whose `appProtocol` it takes. The type stays because
 * capnp keeps the struct for the field's ordinal (ADR-0004), and the parser
 * refuses an `[[edges]]` row.
 */
export interface EdgeSpec {
  /** The source tenant. */
  from: string;
  /** The target tenant. */
  to: string;
  /** The label of what passed between them. A port states its own. */
  appProtocol: string;
  /** What an edge declared as its transport. A connection's carrier is derived. */
  transport: string;
}

export interface ClusterMetadata {
  /** e.g. "art-default" — visible in container labels. */
  name:    string;
  /** e.g. "0.1.0" — pinned at deploy time. */
  version: string;
}

/**
 * Tier classification per ADR-0011's three-criterion test.
 *
 * - `hypervisor` — mediates between bundles or to the outside;
 *   compromise blast radius is multi-bundle; singleton per cluster.
 *   Cannot be removed without breaking the cluster.
 * - `cluster` — user-deployable; removing one disables a feature but
 *   leaves the cluster otherwise functional.
 *
 * The emitters treat both tiers identically at the runtime layer — the
 * classification is documentation + audit, not a runtime gate.
 */
export type Tier = "hypervisor" | "cluster";

/**
 * One process within the cluster. The `kind` discriminator picks the
 * substrate (workerd in-process v8 isolate vs subprocess container).
 */
export interface Bundle {
  /** e.g. "cloister-router", "mache", "rosary". Unique within a cluster. */
  name:        string;
  /** One-line description; surfaces in container labels. */
  description: string;
  /** Tier classification per ADR-0011. */
  tier:        Tier;
  /** Discriminated union: workerd (in-process) or external (subprocess). */
  kind:        BundleKind;
  /**
   * Workerd binding NAMES this bundle is allowed to hold as credential
   * material (e.g. `["VAULT_KEK_SOURCE", "VAULT_STORE"]`). The bundle-
   * isolation lint reads its allow-list from this field. Cluster-tier
   * bundles MUST leave this empty (the lint enforces). Per math-friend
   * review of ADR-0018, gap 2.
   */
  holdsCredential: readonly string[];
  /**
   * Workerd `services[].name` in config.capnp that corresponds to this
   * bundle. Bridge between workerd-service-naming (e.g. "cloister") and
   * cluster-bundle-naming (e.g. "cloister-router"). Empty for bundles
   * with no workerd Worker (mache, rosary). Per math-friend gap 3.
   */
  workerdServiceName: string;
  /**
   * Free-form rationale for tier=hypervisor classification (ADR-0011
   * three-criterion test). MUST be non-empty when `tier === "hypervisor"`;
   * lint refuses unjustified tier promotion. Per math-friend gap 1.
   */
  hypervisorRationale: string;
  /**
   * When true, the bundle runs once per tenant: compose writes an instance
   * per tenant a `tenantDispatch` row reaches it for, and every other
   * placement, which runs a bundle once, is refused (ADR-0078 §6). Lint
   * Invariants 8 + 9 (`lint/bundle-isolation.mjs`) enforce that
   * `perTenant=true` is paired with a `tenantDispatch` route + binding
   * chain to the bundle. Default false. Per ADR-0034 / cloister-cedcf3.
   */
  perTenant: boolean;

  /**
   * cloister-a34edc: the §1 confinement facet (cloister/confinement/v1). Four fail-closed default-DENY dimensions (of the spec's five —
   * §6 unixSocket is not declared here: it is derived from `ports` + `Cluster.connections`); BLAKE3-256 of its §7-canonical form is
   * the `confinementDigest` committed to the bundle's Interlace identity.
   * (Hand-mirrors `src/generated/cluster.zod.ts`; the dedup is bead cloister-204ac9.)
   */
  confinement: Confinement;

  /**
   * Named inbound ports (ADR-0069 §1 / cloister-991e65). On microvm, each
   * exposed port lowers to a §6 bind grant with `guestPort` — §6 grants are
   * derived from these and `Cluster.connections` by `cloister runtime plan`,
   * never declared on `confinement` directly. Required (not optional like
   * `Cluster.connections`) because bundle-drift-guard.ts holds Bundle structurally
   * equal to the generated type; toml-to-cluster defaults it to `[]`.
   */
  ports: readonly PortSpec[];

  /**
   * Where the bundle runs, one row per environment (ADR-0070 §2 /
   * cloister-991e65). No rows + executionMode "microvm" = implicitly
   * "microvm" everywhere. Required for the same drift-guard reason as `ports`.
   */
  placements: readonly PlacementSpec[];
}

/**
 * One environment's placement for a bundle (ADR-0070 §2). Mirrors
 * `manifest/cluster.capnp` `PlacementSpec`.
 */
export interface PlacementSpec {
  /** Environment name; unique per bundle. */
  env: string;
  /**
   * `"microvm"` | `"compose"` (constructed) or `"kubernetes"` | `"knative"` |
   * `"cloudRun"` (forwarded). `"workerd"` is not a placement (ADR-0089 §1).
   * knative is checked and never lowered (its strength is "none").
   */
  kind: string;
  /**
   * Cluster-dir-relative path to the operator's rendered manifest, for
   * kubernetes and knative; refused on constructed kinds; never edited. Omitted
   * when a plan describes the placement.
   */
  manifest: string;
  /**
   * Ports that are different in this placement: dialled on another number
   * (a Knative Service is dialled on 80) or reached differently, on a
   * forwarded kind; published on another host port, on compose or microvm.
   */
  ports: readonly PlacementPort[];
  /**
   * What the bundle is called in what describes this placement, when that is
   * not the bundle's name (ADR-0074 §4). Forwarded kinds only.
   */
  name: string;
  /** Retired (ADR-0091): a value is refused. A port says `loopbackOnly`. */
  sharesNetworkOf: string;
  /**
   * Which of the workload's containers is the bundle in this environment,
   * when it runs more than one (ADR-0074 §4). `inspect` compares what that
   * container runs with the bundle. A container with no name is `#1`, `#2`,
   * by its place. Forwarded kinds only.
   */
  container: string;
  /**
   * Secrets the bundle reads under another name, or at another key or
   * version, in this environment (ADR-0074 §4): a platform names secrets by
   * its own rules, so one name may not hold in both. Read through `secretIn`
   * (cli/lib/cluster/connections.mjs) by every lowering and by `inspect`.
   * Under compose a name is the variable that holds the secret, with no key
   * or version. Not for a microVM.
   */
  secrets: readonly PlacementSecret[];
  /**
   * More files of this placement's manifest, each a cluster-dir-relative
   * path (ADR-0070 §2, amendment of 2026-12-08): objects kept in files of
   * their own, such as a ConfigMap or a Secret the workload reads. The
   * manifest is then `manifest` and these together: read as one, each copied
   * unchanged. `cluster lower` writes `manifest` and never one of these.
   * Needs `manifest`.
   */
  extraManifests: readonly string[];
}

/** What one secret the bundle reads is called in one placement. */
export interface PlacementSecret {
  /** The name of one of the bundle's env rows that reads a secret. Once per placement. */
  variable: string;
  /** What that secret is called in this environment (under compose, the variable that holds it); "" means its env row's name. */
  secret: string;
  /** The key or version read in this environment; "" means its env row's. Not under compose. */
  secretKey: string;
}

/**
 * What is different about one of the bundle's ports in one placement: the
 * number it is dialled on, whether it can be reached from outside, or the host
 * port it is published on.
 */
export interface PlacementPort {
  name: string;
  /** The number dialled in this placement; 0 means the bundle port's own. Forwarded kinds only. */
  port: number;
  /** "cluster" or "edge" for this placement only; "" means as the port says. Forwarded kinds only. */
  expose: string;
  /**
   * The host port an edge port is published on at 127.0.0.1, in a compose or
   * microvm placement; 0 means the port's own number. The workload and its
   * peers in the placement keep the port's number (ADR-0069 §2, amendment
   * 2026-12-09).
   */
  hostPort: number;
}

/** cloister/confinement/v1 §1 ConfinementManifest — see manifest/cluster.capnp. */
export interface Confinement {
  fs: { allow: ReadonlyArray<{ path: string; mode: string }> };
  network: { allowHosts: readonly string[] };
  port: { bind: number; address: string };
  credentialSource: string;
}

export type BundleKind =
  | { workerd:  WorkerdBundle }
  | { external: ExternalBundle };

/**
 * A Worker inside another bundle's workerd (ADR-0089 §3): a V8 isolate in
 * its host's process, with no placement, listener or limits of its own.
 */
export interface WorkerdBundle {
  /** Retired: the parser refuses a value. The host's config declares the code. */
  entryPoint: string;
  /** The bundle whose workerd this Worker runs in. */
  host: string;
  /** Rows bound to a connection: each is a service binding of the row's name. */
  env: readonly EnvVar[];
}

/**
 * Subprocess container running its own OCI image. Most Phase 1
 * bundles use this kind (cloister-router itself, mache, rosary, notme).
 */
export interface ExternalBundle {
  /** OCI image ref, e.g. "cloister:0.1.0". */
  image:     string;
  /**
   * UDS socket path the bundle listens on for capnp ToolCall traffic. A
   * connection reaches it through the port row declared at this path
   * (ADR-0075 §9, §11). Convention: `/run/cloister-uds/<bundle>/<bundle>.sock`.
   * Under compose the directory is the grant: it is mounted only into this
   * bundle and the bundles with a connection to it, so a directory of its own
   * is what holds the socket (ADR-0075 §5).
   */
  ipcSocket: string;
  /**
   * Optional TCP port — for bundles that ALSO want HTTP reach (e.g.
   * cloister-router exposes /mcp on TCP). 0 = no TCP listener.
   */
  httpPort:  number;
  /**
   * Arguments, as written: after `entryPoint`, or, with none, to the image's
   * entrypoint in place of its own. Every placement lowers the start the
   * same way (`startOf`, cli/lib/cluster/connections.mjs).
   */
  args:      readonly string[];
  /** Container environment variables. */
  env:       readonly EnvVar[];
  /**
   * The binary the bundle starts, in place of the image's entrypoint; the
   * image's own arguments are then not passed. Absolute, and required, for a
   * microvm bundle.
   */
  entryPoint: string;
  /** Exact host-runtime backend: "microvm" or "process". */
  executionMode: string;
  /**
   * What this bundle needs that no guest placement gives it yet, and the
   * work that ends that: a bead, an issue or an ADR. Required when
   * executionMode is "process", which means a bundle not yet a guest, never
   * one that cannot be isolated. Per ADR-0062 as amended by ADR-0080.
   */
  executionModeRationale: string;
  /**
   * "service" (runs until stopped) or "job" (runs to completion). Empty means
   * "service". A placement emitter picks the object from it. ADR-0074 §7.
   */
  runs: string;
  /**
   * The operator's workspace, as a need the bundle declares once: "read" or
   * "write", empty for none. Given at /work in every placement, which is
   * where ley-line-open serves a workspace to a microVM guest. Compose
   * bind-mounts it; a microvm plan carries it, and the host runtime refuses
   * it until it can serve one (cloister-dc4a53). ADR-0078.
   */
  workspace: string;
  /**
   * The most CPU and memory the bundle may use, declared once and the same
   * in every placement (ADR-0088). Each placement applies the number
   * declared, exactly, or refuses by name.
   */
  limits: BundleLimits;
  /**
   * The name of the state the bundle keeps across runs, empty for none. Given
   * at /data in every placement, which is where ley-line-open mounts a
   * microVM guest's state (confinement/v1 `guestState`). A DNS-1123 label
   * no other bundle names; a perTenant bundle keeps one per tenant,
   * "<state>-<tenant>". Compose mounts a named volume of that name; a
   * microvm or process plan is refused until the pinned ley-line-open can
   * give a guest its state; other placements are refused. ADR-0078 §4.
   */
  state: string;
}

/**
 * A bundle's CPU and memory limits, each a Kubernetes quantity read as one
 * exact number: whole millicores of CPU, whole bytes of memory. "" means none
 * declared. toml-to-cluster refuses any other value rather than round it
 * (ADR-0088 §2).
 */
export interface BundleLimits {
  /** CPU cores: "2", "0.5" or "500m". "" means none declared. */
  cpu: string;
  /** Memory: "512Mi" or "1G". "" means none declared. */
  memory: string;
}

/**
 * One environment variable. Its value is a literal (`value`), the address of
 * one of the bundle's connections (`connection`, plus an optional `path`), or
 * a reference to a named secret (`secret`, `secretKey`): exactly one. Only a
 * literal is the same in every placement, which is why the other two are
 * bindings and not text (ADR-0074 §7). Where one of the bundle's own ports
 * listens is not, and a literal names it by a token, as an argument does
 * (ADR-0078 §5). `secret` with `connection` is still
 * one source: the secret holds that connection's address, which cloister
 * never reads, so the edge is declared and not observed.
 */
export interface EnvVar {
  name:  string;
  value: string;
  connection: string;
  path: string;
  secret: string;
  /** The key or version inside the secret. Empty reads "latest" (`secretKeyOf`). */
  secretKey: string;
}

/**
 * Retired (ADR-0075 §9). A wire said "bundle `from` reaches bundle `to`
 * through the name `binding`", which is a connection whose source sits above
 * its target. It is written as one: a `connections` row to the port `to`
 * serves, and an env row on `from` named `binding` and bound to it. The type
 * stays because capnp keeps the struct for its ordinal (ADR-0004), and the
 * parser refuses a `[[wires]]` row.
 */
export interface Wire {
  /** Source bundle name (must reference a declared `Bundle.name`). */
  from:      string;
  /** Target bundle name (must reference a declared `Bundle.name`). */
  to:        string;
  /** The name `from` read: an env row bound to the connection, now. */
  binding:   string;
  /** What a wire declared as its transport. A connection's carrier is derived. */
  transport: WireTransport;
}

export type WireTransport =
  | { uds:        null }   // capnp ToolCall over UDS, intra-cluster (default)
  | { leylineNet: null };  // signed capnp + AEAD, cross-cluster (future)

/**
 * Retired (ADR-0078 §4). It said where compose mounted the store it gave
 * the bundle named "cloister-router" by its name. The parser refuses the
 * table; a bundle that keeps state declares it (`ExternalBundle.state`).
 */
export interface StoragePolicy {
  /** Retired: always empty. */
  doStoragePath: string;
}

// ── Validation helpers (consumed by toml-to-cluster.mjs + tests) ─────────

/**
 * Validate a `Cluster` value's referential integrity. Throws
 * `TypeError` with a precise message on any structural error:
 *
 *   - duplicate bundle names
 *   - a wire, retired by ADR-0075 §9, or an edge, retired by ADR-0069 §4
 *   - empty bundle name
 *   - bundle with unknown tier
 *
 * Called by `cli/lib/cluster/toml-to-cluster.mjs` BEFORE writing the TS output;
 * also called by the emitters defensively.
 */
export function validateCluster(c: Cluster): void {
  if (!c.metadata.name) throw new TypeError("cluster: metadata.name is required");
  if (!c.metadata.version) throw new TypeError("cluster: metadata.version is required");

  const names = new Set<string>();
  for (const b of c.bundles) {
    if (!b.name) throw new TypeError("cluster.bundles[]: name is required");
    if (names.has(b.name)) {
      throw new TypeError(`cluster.bundles[]: duplicate name "${b.name}"`);
    }
    names.add(b.name);
    if (b.tier !== "hypervisor" && b.tier !== "cluster") {
      throw new TypeError(`cluster.bundles["${b.name}"]: unknown tier "${b.tier}"`);
    }
    // Per math-friend ADR-0018 review gap 1: tier=hypervisor requires
    // explicit rationale. validateCluster runs both at build time
    // (toml-to-cluster.mjs) and at runtime in the emitters, so this gate
    // is independent of the lint script.
    if (b.tier === "hypervisor" && !b.hypervisorRationale) {
      throw new TypeError(
        `cluster.bundles["${b.name}"]: tier=hypervisor requires non-empty ` +
        `hypervisorRationale (ADR-0011 three-criterion test)`,
      );
    }
  }

  // A wire is a connection (ADR-0075 §9). The field keeps its capnp ordinal
  // and is always empty: the parser refuses a `[[wires]]` row and names the
  // connection to write.
  if (c.wires.length > 0) {
    throw new TypeError(
      `cluster.wires[]: ${c.wires.length} wire(s), which are retired: write each as a ` +
      `[[connections]] row and an env row on its source bound to it (ADR-0075 §9)`,
    );
  }
  // An edge is a connection too (ADR-0069 §4), and the field is as empty.
  const edges = c.edges?.length ?? 0;
  if (edges > 0) {
    throw new TypeError(
      `cluster.edges[]: ${edges} edge(s), which are retired: write each as a ` +
      `[[connections]] row to a port its target declares (ADR-0069 §4)`,
    );
  }
}

// ── Routes (Phase 2 of "cloister.capnp as build artifact" arc) ────────────
//
// Mirror of `manifest/cluster.capnp:Route` + per-kind specs. Same shape
// (modulo any post-Phase-2 schema additions) as `src/manifest/types.ts`'s
// `Route` so `cloister cluster generate` can write these declarations into
// the gateway's declaration (gateway/gateway.json, ADR-0090) without
// per-variant translation.
//
// Per cloister-345ad1 / ADR-0031.

/**
 * One route in the cluster's gateway. The `kind` discriminator picks the
 * route variant; the router gives a request to the first route whose claims
 * answer it (`src/manifest/route-claims.ts`).
 */
export interface Route {
  /** Where the route is mounted: it answers only requests at this path or beneath it. */
  path: string;
  /** Discriminated union: exactly one variant key present. */
  kind: RouteKind;
}

/**
 * Capnp unions encode in JSON as a single sibling field whose name is
 * the active variant. The TS shape mirrors that with object-with-single-
 * key. Void variants carry `null` as the payload (matches the zod side).
 */
export type RouteKind =
  | { health:                  null }
  | { mcp:                     McpRouteSpec }
  | { serviceBindingProxy:     ServiceBindingProxySpec }
  | { httpProxy:               HttpProxySpec }
  | { wellKnownInterlace:      null }
  | { disclosure:              null }
  | { wellKnownIdentityBridge: null }
  | { ociRegistry:             null }
  | { wellKnownMcpRegistry:    null }
  | { caBundle:                null }
  | { vaultProxy:              VaultProxySpec }
  | { tenantDispatch:          TenantDispatchSpec };

/** Per-route config for the `vaultProxy` Route.kind. */
export interface VaultProxySpec {
  /** Logical bundle name passed to `env.VAULT_STORE.idFromName(...)`. */
  bundleIdName: string;
}

/**
 * Per-route config for the `tenantDispatch` Route.kind (ADR-0030 §A2). The
 * same routing table as `TenantDispatchSpec` in src/manifest/types.ts, the
 * gateway's mirror, where each row's fields are described: `cloister cluster
 * generate` writes it into gateway/gateway.json unchanged.
 */
export interface TenantDispatchSpec {
  tenants: readonly TenantDispatchRow[];
}

/** One tenant's row: its name, how a request is matched to it, and the binding it is sent to. */
export interface TenantDispatchRow {
  name:       string;
  mode:       string;
  matchValue: string;
  binding:    string;
}

/** Per-route config for the `mcp` Route.kind. */
export interface McpRouteSpec {
  backends: readonly Backend[];
  /**
   * The tools whose calls the gateway attests (ADR-0012, amended
   * 2026-12-27). It keeps each call's request and its answer, so name the
   * tools that write.
   */
  attests:  readonly AttestedTool[];
}

/** A tool the gateway attests each call of: what was asked, and what was answered. */
export interface AttestedTool {
  /** The tool's name, as the route lists it. */
  tool:   string;
  /**
   * Where the tool's answer names the bead it wrote: a JSON Pointer
   * (RFC 6901), or the empty text where it names none.
   */
  beadId: string;
}

export interface Backend {
  /** Human-friendly id, must be unique within the McpRouteSpec. */
  name:          string;
  /**
   * Tool-name prefix: every tool the backend declares starts with it, and so
   * does every name an mcpProxy backend lists for its upstream's tools
   * (ADR-0006, amended 2026-12-23). Two backends that can list one name are a
   * build error, whatever their prefixes; a backend whose tools are all
   * declared handles those alone (ADR-0002, amended 2026-12-22).
   */
  handlesPrefix: string;
  /** Discriminated union picking the backend transport. */
  kind:          BackendKind;
}

export type BackendKind =
  | { durableObject:  DoBackend }
  | { mcpProxy:       HttpForwardBackend }
  | { serviceBinding: ServiceBindingBackend }
  | { udsForward:     UdsForwardBackend }
  | { leylineNet:     LeylineNetBackend };

export interface DoBackend {
  binding: string;
  keyArg:  string;
  tools:   readonly McpToolSpec[];
}

export interface HttpForwardBackend {
  urlBinding:      string;
  tools:           readonly McpToolSpec[];
  dynamicTools:    boolean;
  stripPrefix:     string;
  requiresSession: boolean;
  /**
   * Retired (ADR-0015, amended 2026-12-23): it held the mode as text, and the
   * proxy read every text but "next" and "auto" as "current". capnp keeps it
   * for its ordinal, the parser refuses a value (WITHHELD,
   * cli/lib/cluster/withheld-fields.mjs), and the file leaves it out.
   */
  protocolModeRetired: string;
  serviceBinding:  string;
  claims:          readonly string[];
  /**
   * Which revision of MCP the gateway speaks to the upstream: one of the modes
   * `ProtocolMode` holds, `current` when the file leaves it out.
   */
  protocolMode:    ProtocolMode;
}

export interface ServiceBindingBackend {
  binding: string;
  tools:   readonly McpToolSpec[];
}

/** Its companion is named by one binding for each deployment path, as an `mcpProxy` backend's upstream is (ADR-0005, amended 2026-12-27). */
export interface UdsForwardBackend {
  socketPath:          string;
  tools:               readonly McpToolSpec[];
  companionBinding:    string;
  companionUrlBinding: string;
}

export interface LeylineNetBackend {
  companionUrlBinding: string;
  upstreamId:          string;
  tools:               readonly McpToolSpec[];
  companionBinding:    string;
}

export interface ServiceBindingProxySpec {
  binding:      string;
  /** Retired (ADR-0075 §18): the gateway's declaration reader refuses a value. */
  upstreamHost: string;
  /** What comes off a request's path: the route's path, one above it, or nothing (ADR-0002, amended 2026-12-25). */
  stripPrefix:  string;
}

export interface HttpProxySpec {
  /** The var that holds the upstream's URL, which a request's path and query go beneath. */
  urlBinding:  string;
  /** As `ServiceBindingProxySpec`'s. */
  stripPrefix: string;
}

export interface McpToolSpec {
  name:            string;
  description:     string;
  /** JSON Schema text, parsed once at boot. */
  inputSchemaJson: string;
}

// ── Gateway-level surface (Phase 4a of "cloister.capnp as build artifact" arc) ─
//
// Mirror of `manifest/cluster.capnp:Gateway` + `Actor` + `InterlacePolicy` +
// `GatewayMetadata`. Same shape as `manifest/cloister.capnp`'s Gateway
// struct (`cloister cluster generate` projects from this into the
// `Cloister.Gateway` value in gateway/gateway.json). Mirroring (instead of
// importing) the cloister.capnp shape keeps cluster.capnp self-contained —
// consumers depend on one schema file, not two.
//
// Per cloister-c919d7 / ADR-0031 Phase 4a.

/**
 * Operator-authored Gateway-level fields. A value whose metadata, actor,
 * policy and vaultProxyServices set nothing (every string `""`, every list
 * `[]`, every bool `false`, every uint `0`) means "use the renderer's
 * default identity and policy" — preserved as a back-compat fall-through
 * for pre-Phase-4a `cluster.toml` files. harnessTargets and skills are not
 * the gateway's, and do not count.
 */
export interface Gateway {
  metadata: GatewayMetadata;
  actor:    Actor;
  policy:   InterlacePolicy;
  /**
   * `cloister/credential-isolation/v1` service declarations that
   * `cloister cluster generate` projects into `Cloister.Gateway`
   * (gateway/gateway.json).
   * Empty array = no services declared; vaultProxy routes stay
   * safe-closed until the operator opts services in.
   */
  vaultProxyServices: readonly VaultProxyServiceConfig[];

  /**
   * Harness profiles (cloister-742e19, ADR-0057). A harness is a lattice
   * participant, not a special case: adding one is an operator writing a
   * `[[gateway.harnessTargets]]` row, never an edit to the harness path.
   *
   * `service` names a {@link VaultProxyServiceConfig}; injection strategy and
   * upstream are read from THAT entry rather than restated, so the two halves
   * cannot disagree.
   */
  harnessTargets: readonly HarnessTargetConfig[];
  /** Skills admitted to the trust boundary, digest-verified at load. ADR-0061. */
  skills: readonly SkillDeclarationConfig[];
}

/**
 * A skill admitted to the trust boundary (ADR-0061).
 *
 * Verification is at LOAD, not continuous: the skills directory stays writable
 * because nono grants are a union, not an intersection. A substituted skill
 * fails the NEXT run rather than being blocked mid-run.
 */
export interface SkillDeclarationConfig {
  /** Directory name under the harness skills directory. */
  name:   string;
  /** `sha256:<hex>` over a canonical walk. Empty ⇒ declared but UNPINNED. */
  digest: string;
}

export interface HarnessTargetConfig {
  /** Selector for `task harness:dev -- --target <name>`. */
  name:        string;
  /** Vault service this harness authenticates through. */
  service:     string;
  /**
   * Absolute path to the executable — the same concept as
   * {@link BundleExternal.entryPoint}. Empty ⇒ resolve `name` on `$PATH`,
   * which is the convenience path and unavailable under confinement (the
   * sandbox execs by path with no `$PATH` inside).
   */
  entryPoint:  string;
  /**
   * The binary's NAME, when it differs from the selector (`name`). Claude
   * Code's product name is `claude-code`; its executable is `claude`. Empty ⇒
   * use `name`. Distinct from {@link HarnessTargetConfig.entryPoint}, which is
   * absolute: entryPoint answers WHERE, this answers WHAT IT IS CALLED.
   * Per ADR-0060.
   */
  executable:  string;
  /** Env var supplying an API key in custody mode; never enters the harness env. */
  apiKeyEnv:   string;
  /** Env var the harness reads to find the vault proxy. */
  baseUrlEnv:  string;
  /**
   * Env vars the harness reads a credential from, beside `apiKeyEnv`. A
   * confined harness is given none of them, in any mode (ADR-0064, amended
   * 2026-12-22).
   */
  stripEnv:    readonly string[];
  /**
   * Env var carrying a SUBSCRIPTION credential (ADR-0064). Withheld in custody,
   * KEPT in audit — which is why it cannot live in `stripEnv`, whose entries
   * apply to every mode. Empty when the target has no subscription lane.
   */
  subscriptionTokenEnv: string;
  /**
   * Env var the harness reads to move its state directory. A confined harness
   * is never given it, and a run refuses when the operator's environment sets
   * it (ADR-0061, amended 2026-12-22).
   */
  stateDirEnv: string;
  /** State dir relative to `$HOME`; granted rw under confinement. */
  stateDir:    string;
  /**
   * Supported auth modes, at least one — `"custody"` and/or `"audit"`. A run
   * takes only a mode its target declares (ADR-0040, amended 2026-12-22).
   */
  authModes:   readonly string[];
  /**
   * Upstream that owns these facts, when cloister holds them on someone else's
   * behalf. Empty ⇒ first-party (owned here, or derivable from a published
   * `server.json`).
   *
   * A third-party harness will never publish an `art.cloister/v1` block, so its
   * row is a transcription rather than a decision. Marking it keeps "declared
   * in cluster.toml" from reading as "cloister owns this", and flags the row as
   * a copy that can go stale when its upstream changes.
   */
  provenance: string;
}

export interface VaultProxyServiceConfig {
  name:                string;
  upstreamBaseUrl:     string;
  defaultAllowedSubs:  readonly string[];
  rateLimitPerMinute:  number;
  injection:           VaultProxyInjection;
}

export type VaultProxyInjection =
  | { authorizationBearer: null }
  | { authorizationBasic:  null }
  | { headerNamed:         { name: string } }
  | { queryParam:          { name: string } }
  | { bodyField:           { path: string } };

/**
 * Logical manifest name + version. Distinct from `ClusterMetadata`:
 * cluster.metadata.name = deployment identity ("art-default");
 * gateway.metadata.name = manifest identity ("cloister-art",
 * "cloister-agent-cluster"). Per ADR-0004 + ADR-0009.
 */
export interface GatewayMetadata {
  /** e.g. "cloister-art". Empty ⇒ fall through to emitter default. */
  name:    string;
  /** Semver. Empty ⇒ fall through. */
  version: string;
  /**
   * The `_meta` extension namespace this deployment publishes under —
   * e.g. `"art.cloister/v1"`. Declared so consumers need not hardcode it.
   *
   * The same string appears in three places that must agree: the key cloister
   * emits into its MCP Registry `_meta` envelope, the key downstream projects
   * write in their own `server.json` `_meta`, and the key external readers
   * match on. Empty ⇒ runtime default.
   */
  metaNamespace: string;
}

/**
 * Interlace actor identity (ADR-0007). Empty `fingerprint` means
 * Interlace discovery is disabled — the recipe that ships without a
 * `.well-known/interlace/` doc.
 */
export interface Actor {
  /** "sha256:" and the 64 lowercase hex digits of the SHA-256 of the master public key. */
  fingerprint:     string;
  /** The master key's algorithm: ed25519 unless declared, the one the gateway admits. */
  algorithm:       string;
  /** The binding that holds the master public key (e.g. "INTERLACE_MASTER_PUBKEY"). */
  pubkeyBinding:   string;
  /** Off-platform attestation chain location, or empty for in-DO storage. */
  attestationRepo: string;
  /** Optional CF Tunnel / off-platform endpoint. */
  tunnelEndpoint:  string;
}

/**
 * Interlace policy declared in the `.well-known/interlace/` discovery
 * doc — peers learn the actor's requirements before initiating
 * (ADR-0007).
 */
export interface InterlacePolicy {
  /**
   * Max ephemeral cert lifetime in seconds: 300 unless declared, the schema's
   * default. The gateway's lease check refuses a certificate whose window
   * spans more.
   */
  maxCertLifetimeSeconds: number;
  /** Whether peer interactions must carry interlock peer-refs (§6.2). The gateway refuses true: the lease envelope carries none. */
  requireInterlock:       boolean;
  /** Minimum signature algorithm accepted on incoming certs: ed25519 unless declared, the one the gateway admits. */
  minAlgorithm:           string;
}
