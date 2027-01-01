#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/layers.mjs — which layer each source file belongs to (ADR-0081), which
// way its imports point, and how big core is.
//
// ADR-0081 separates cloister into core (what every deployment guarantees),
// drivers (one per placement, each isolating bundles its own way) and
// features (built on both), joined only by composition roots. LAYERS assigns
// every tracked code file to one, by path prefix; the longest prefix that
// matches wins. Until a file moves for a reason of its own, the map, not the
// directory, is the boundary.
//
// The rail refuses:
//   - a tracked code file the map does not classify, and a map entry that
//     names no tracked file (§3);
//   - an import that points outward, unless OUTWARD lists it, and an OUTWARD
//     entry that no longer exists, so that list only shrinks (§3);
//   - an import in runtime code that names no tracked file, as Node resolves
//     a specifier: the file it names, with no extension added or swapped, so
//     the CLI can load what it imports with no loader (tsconfig.json);
//   - core larger than the `core-budget` in ADR-0081's frontmatter (§4).
//
// The code is every tracked script (lint/lib/scripts.mjs), Rust file and Cap'n
// Proto schema, less a test's files and declaration files, which hold types
// and no code (lint/lib/tracked-files.mjs lists the tree, and says which
// files are a test's).
//
// Imports are read by a parser where there is one: TypeScript's own
// pre-processor for every script. Rust has none here, so `mod`
// declarations and `crate::` and workspace-crate paths are read after
// comments and strings are removed. `super::` is not followed, since it names
// the enclosing module, which may be an inline one the text does not show.
// Cap'n Proto has none either: its `import "…"` statements are read after its
// comments are removed (lint:structured-parse exempts .capnp for the same
// reason). An import of data (JSON, wasm) is not code and has no direction.
//
// `task lint:layers` prints the inventory.

import { readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";
import ts from "typescript";
import { parse as parseYaml } from "yaml";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { splitFrontmatter } from "./lib/markdown.mjs";
import { SCRIPT_PATHSPECS, isScript } from "./lib/scripts.mjs";
import { isTestFile, trackedFiles } from "./lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Path prefix → layer. A prefix ending in `/` names a directory; any other is
 * one file. Layers:
 *   core/<area>        what every deployment guarantees (ADR-0081 §2)
 *   driver/<placement> one placement's isolation and its need contract
 *   feature/<name>     built on core and drivers
 *   root               a composition root: the only place layers are joined
 *   tooling, config, example, vendored   not cloister's runtime code
 * A generated file has the layer of the schema it is generated from; it counts
 * for direction, not for size.
 */
export const LAYERS = Object.freeze({
  // ── core: the declaration ──────────────────────────────────────────────
  "manifest/cluster.capnp": "core/declaration",
  "src/manifest/schema-issues.ts": "core/declaration",
  "src/manifest/route-paths.ts": "core/declaration",
  "cli/lib/cluster/toml-to-cluster.mjs": "core/declaration",
  "cli/lib/cluster/cluster-schema.mjs": "core/declaration",
  "cli/lib/cluster/toml-schema.mjs": "core/declaration",
  "cli/lib/cluster/toml-shape.mjs": "core/declaration",
  "cli/lib/cluster/withheld-fields.mjs": "core/declaration",
  "cli/lib/cluster/cluster-to-toml.mjs": "core/declaration",
  "cli/lib/cluster/capability-matchmaker.mjs": "core/declaration",
  "cli/lib/cluster/connections.mjs": "core/declaration",
  // Which env rows of a Worker's bundle are its service bindings (ADR-0075 §14).
  "cli/lib/cluster/worker-connections.mjs": "core/declaration",
  "cli/lib/cluster/start-order.mjs": "core/declaration",
  // The host link: which bundle's workerd a Worker runs in (ADR-0089 §3).
  "cli/lib/cluster/hosts.mjs": "core/declaration",
  // How cloister reaches an input: the socket a uds connection dials, one
  // rule for the parser and the input resolver (ADR-0051 §5).
  "cli/lib/cluster/input-connection.mjs": "core/declaration",
  // State a bundle keeps across runs, declared once and given at /data by
  // every placement or refused by name (ADR-0078 §4).
  "cli/lib/cluster/state.mjs": "core/declaration",
  // Which bundle runs the gateway's Worker, and what its declaration must
  // say so that a placement can give it its rendered config (ADR-0090 §4).
  "cli/lib/cluster/gateway-host.mjs": "core/declaration",
  "cli/lib/cluster/compose-state.mjs": "driver/compose",
  "cli/lib/cluster/compose-privileges.mjs": "driver/compose",
  "cli/lib/cluster/workspace.mjs": "core/declaration",
  // What a declared CPU or memory limit is, as one exact number every
  // placement applies (ADR-0088).
  "cli/lib/cluster/limits.mjs": "core/declaration",
  // How a workload is held to what its bundle declares (ADR-0074 §4). `inspect`
  // asks it of a plan, and the kubernetes driver of a manifest.
  "cli/lib/cluster/bundle-start.mjs": "core/declaration",
  // What a file that `cluster lower` writes says of its bundle: the image, what
  // pins it, and where each part came from (ADR-0074 §7). Two drivers write
  // such files, and a driver imports only core and itself.
  "cli/lib/cluster/lowered-file.mjs": "core/declaration",
  "cli/lib/cluster/names.mjs": "core/declaration",
  "cli/lib/cluster/lockfile.mjs": "core/declaration",
  // Where a command finds the declaration and its lock (ADR-0026).
  "cli/lib/cluster/cluster-directory.mjs": "core/declaration",
  // A lock held to the cluster.toml it locks (ADR-0026): what a cluster runs
  // is read from the two together, so whether they agree is the declaration's.
  "cli/lib/cluster/cluster-lock.mjs": "core/declaration",
  // Pinning is core; its fetchers (GitHub, HTTPS, registries) are
  // feature-shaped, and the first split ADR-0081 names.
  "cli/lib/cluster/resolve-inputs.mjs": "core/declaration",
  "cli/lib/app-protocol.mjs": "core/declaration",
  "cli/lib/oci-artifact.mjs": "core/declaration",

  // ── core: authority (identity, leases, grants) ────────────────────────
  "src/trust-store.ts": "core/authority",
  "src/routes/lease-middleware.ts": "core/authority",
  "src/wire/lease-envelope.ts": "core/authority",
  "src/routes/lease-gate.ts": "core/authority",
  "src/routes/lease-scope.ts": "core/authority",
  "src/routes/web-page.ts": "core/authority",
  "src/routes/actor-fingerprint.ts": "core/authority",
  "src/routes/bundle-auth.ts": "core/authority",
  "src/routes/bundle-token-verify.ts": "core/authority",
  "src/storage/actor-ca-bundle.ts": "core/authority",
  "src/storage/accepted-ca-bundles.ts": "core/authority",
  "src/storage/ca-bundle-cache.ts": "core/authority",
  "src/storage/ca-bundle-source.ts": "core/authority",
  "src/storage/notme-bundle-fetcher.ts": "core/authority",
  "src/storage/peer-lease-counters.ts": "core/authority",
  "src/storage/seen-nonces.ts": "core/authority",
  "src/storage/seal-key.ts": "core/authority",
  "src/wire/certificate.ts": "core/authority",
  "src/wire/signet-verify.ts": "core/authority",
  "src/wire/compromise-notice.ts": "core/authority",
  "src/storage/bundle-canonical.ts": "core/authority",

  // ── core: credentials ──────────────────────────────────────────────────
  "vault/src/": "core/credentials",
  "src/vault-store.ts": "core/credentials",
  "src/routes/vault-proxy.ts": "core/credentials",
  "src/routes/vault-proxy-credential-store.ts": "core/credentials",
  "src/routes/vault-service.ts": "core/credentials",

  // ── core: audit ────────────────────────────────────────────────────────
  "src/routes/receipt-emitter.ts": "core/audit",
  "src/routes/receipt-guard.ts": "core/audit",
  "src/storage/peer-attestations.ts": "core/audit",
  "src/storage/pending-attestations.ts": "core/audit",
  "src/wire/receipts.ts": "core/audit",
  "src/wire/receipts-cbor.ts": "core/audit",
  "src/wire/receipt-verify.ts": "core/audit",
  "src/wire/receipt-delegated-signer.ts": "core/audit",
  "src/wire/origin.ts": "core/audit",

  // ── core: confinement policy, content addressing ───────────────────────
  // Confinement policy as core applies it: what a bundle declares of its
  // isolation, whether it calls hosts outside the cluster, whether its program
  // needs root, and that it is granted nothing beside what it needs. The digest
  // a run is held to is computed and checked where the run is: the microVM
  // driver's grant, the harness runner, and LLO.
  "cli/lib/cluster/isolation.mjs": "core/confinement",
  "cli/lib/cluster/outside.mjs": "core/confinement",
  "cli/lib/cluster/privileges.mjs": "core/confinement",
  "src/wire/cas-hash.ts": "core/content-addressing",
  "src/wire/cas-wasm.ts": "core/content-addressing",
  "src/wire/partition.ts": "core/content-addressing",
  "src/storage/canonical.ts": "core/content-addressing",
  "src/storage/typed-cid.ts": "core/content-addressing",
  "rs/crates/cas/": "core/content-addressing",
  "src/storage/types.ts": "core/content-addressing",

  // ── core: support ──────────────────────────────────────────────────────
  // What core needs and that carries no policy of its own: the structured
  // log the trust surface writes (lint:log-shape), a store's alarm, kept set,
  // what a table's helper takes of its object's SQL, a request's body read up
  // to a bound, base64, hex, UTF-8, decimal, whether a JSON value is an
  // object, the text of a public key, media types and URLs, atomic file
  // writes, canonical paths, the file a command's name runs, telling a script
  // from an import, and the environment core reads, which every placement
  // provides.
  "src/core-env.ts": "core/support",
  "src/obs/": "core/support",
  "src/storage/alarm.ts": "core/support",
  "src/storage/sql.ts": "core/support",
  "src/wire/base64.ts": "core/support",
  "src/wire/bounded-body.ts": "core/support",
  "src/wire/bytes.ts": "core/support",
  "src/wire/decimal.ts": "core/support",
  "src/wire/hex.ts": "core/support",
  "src/wire/json-object.ts": "core/support",
  "src/wire/json-pointer.ts": "core/support",
  "src/wire/media-type.ts": "core/support",
  "src/wire/public-key.ts": "core/support",
  "src/wire/url.ts": "core/support",
  "src/wire/utf8.ts": "core/support",
  "cli/lib/canonical-path.mjs": "core/support",
  "cli/lib/atomic-write.mjs": "core/support",
  "cli/lib/started-as-script.mjs": "core/support",
  "cli/lib/rejection-detail.mjs": "core/support",
  // The signals that ask a command to stop. A driver's supervisor listens
  // for them (`cluster up`), and so does a feature's (a run of the Node
  // tests), which must not load a driver to read four names: a driver
  // imports only core and itself, so the one list is here.
  "cli/lib/stop-signals.mjs": "core/support",
  // Starting a process in a group of its own, stopping the group, and hearing
  // a request to stop. The compose driver runs its engine commands and its
  // own `compose stop` here, and so do features (`cloister run`, `cloister
  // dev`, a run of the Node tests): a driver imports only core and itself, so
  // the one copy is here (ADR-0081 §4, raised 2026-12-22).
  "cli/lib/child-processes.mjs": "core/support",
  // Which file a command's name runs. The microVM driver asks it of the host
  // runtime it starts, and features of a compose runtime, a harness and the
  // command `install` made: a driver imports only core and itself, so the one
  // copy is here.
  "cli/lib/executable.mjs": "core/support",
  // Whether something holds a TCP port. The microVM driver asks it before it
  // publishes an edge port, and a run, a feature, before it starts: a driver
  // imports only core and itself, so the one copy is here.
  "cli/lib/ports.mjs": "core/support",
  // A value as a word of a shell command, or as text a terminal only shows.
  // The kubernetes driver writes both into a script and a config, and a run
  // and `cloister receipts`, features, print them: a driver imports only core
  // and itself, so the one copy is here.
  "cli/lib/printed-text.mjs": "core/support",
  // YAML text that every reader reads as written. Two drivers write YAML for
  // readers of different YAML versions (compose's, and kubectl's and kind's),
  // and a driver imports only core and itself, so the one writer is here. It
  // carries no policy: what a value is, each driver decides (ADR-0074 §4).
  "cli/lib/yaml-text.mjs": "core/support",

  // ── drivers: one per placement ─────────────────────────────────────────
  // workerd: V8 isolates and service bindings (ADR-0013). The gateway's own
  // bundles, and the whole of the Cloudflare deployment.
  "config.capnp": "driver/workerd",
  // src/types.ts is the worker's Env, the bindings each isolate is given. It
  // also holds the JSON-RPC, MCP and bead types the features use: a file to
  // split, which ADR-0081's import rail lists.
  "src/types.ts": "driver/workerd",
  "src/storage/workerd.ts": "driver/workerd",
  "src/storage/blob-uploads.ts": "driver/workerd",
  // The vault's CredentialStore, implemented over its Durable Object: core's
  // port (vault-proxy-credential-store.ts), as this driver provides it.
  "src/routes/vault-do-credential-store.ts": "driver/workerd",
  // A Worker's connections, written into its workerd config (ADR-0075 §14).
  "cli/lib/cluster/workerd-bindings.mjs": "driver/workerd",
  // The global outbound of a Worker that is given no network (ADR-0013).
  "cli/lib/cluster/workerd-no-network.mjs": "driver/workerd",
  // Where a workerd reads the certificates it trusts (ADR-0013, amended
  // 2026-12-20).
  "cli/lib/cluster/trusted-certificates.mjs": "driver/workerd",
  // Reading a workerd config's text where no capnp compiler runs.
  "cli/lib/cluster/capnp-text.mjs": "driver/workerd",
  // The image's code.capnp and a cluster directory's gateway/config.capnp,
  // both written from config.capnp (ADR-0090 §1, §2).
  "cli/lib/cluster/gateway-config.mjs": "driver/workerd",
  "cli/lib/cluster/emit-compose.mjs": "driver/compose",
  // A compose file, written as compose reads it.
  "cli/lib/cluster/compose-down.mjs": "driver/compose",
  "cli/lib/cluster/compose-file.mjs": "driver/compose",
  "cli/lib/cluster/compose-placement.mjs": "driver/compose",
  "cli/lib/cluster/compose-relay.mjs": "driver/compose",
  "relay.capnp": "driver/compose",
  "cli/lib/cluster/compose-up.mjs": "driver/compose",
  "cli/lib/cluster/compose-containers.mjs": "driver/compose",
  "cli/lib/cluster/http-networks.mjs": "driver/compose",
  "cli/lib/cluster/socket-dirs.mjs": "driver/compose",
  "cli/lib/cluster/workspace-user.mjs": "driver/compose",
  "cli/lib/cluster/up.mjs": "driver/microvm",
  "cli/lib/cluster/edge-relay.mjs": "driver/microvm",
  "cli/lib/runtime/": "driver/microvm",
  "cli/lib/install-layout.mjs": "driver/microvm",
  // The grant builder for ley-line-open's execution daemon (ADR-0079): its
  // grants carry the libkrun confinement document, so it is this driver's.
  // The authority model it follows is core's.
  "rs/crates/host-runtime/src/issue.rs": "driver/microvm",
  "cli/commands/runtime-plan.mjs": "driver/microvm",
  "cli/commands/runtime-import.mjs": "driver/microvm",
  "rs/crates/host-runtime/": "driver/microvm",
  "cli/lib/cluster/emit-k8s.mjs": "driver/kubernetes",
  "cli/lib/cluster/k8s-policies.mjs": "driver/kubernetes",
  "cli/lib/cluster/k8s-privileges.mjs": "driver/kubernetes",
  "cli/lib/cluster/emit-workload.mjs": "driver/kubernetes",
  "cli/lib/cluster/k8s-run.mjs": "driver/kubernetes",
  "cli/lib/cluster/knative-routes.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-addresses.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-gateway.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-objects.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-pods.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-policies.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-rights.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-scope.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-services.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-starts.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-state.mjs": "driver/kubernetes",
  "cli/lib/cluster/manifest-tokens.mjs": "driver/kubernetes",
  // What kubelet starts a container with: its expansion of `$(NAME)` in a
  // command, its args and env values, and the escape that writes a value as
  // declared.
  "cli/lib/cluster/kubelet-values.mjs": "driver/kubernetes",
  // Cloud Run: a bundle as the Terraform of its service or job (ADR-0070 §2),
  // and that language, written as Terraform reads it.
  "cli/lib/cluster/emit-cloud-run.mjs": "driver/cloud-run",
  "cli/lib/cluster/terraform-text.mjs": "driver/cloud-run",

  // ── features ───────────────────────────────────────────────────────────
  "src/routes/mcp.ts": "feature/mcp-gateway",
  // The gateway's declaration, whose routes and backends are the cluster's own
  // (core/declaration), the code of its backend kinds, and the wires those
  // backends speak, all serve MCP tool calls.
  "manifest/cloister.capnp": "feature/mcp-gateway",
  "src/manifest/types.ts": "feature/mcp-gateway",
  // The gateway reads its declaration (gateway/gateway.json, ADR-0090) with
  // declaration.ts, which runs check.ts, and emit-gateway.mjs renders one from
  // cluster.toml and runs the same reader before it writes it.
  "src/manifest/declaration.ts": "feature/mcp-gateway",
  "src/manifest/check.ts": "feature/mcp-gateway",
  // Where each route answers: the mounts and claims the routes match by and
  // check.ts reads (ADR-0002, amended 2026-12-24).
  "src/manifest/route-claims.ts": "feature/mcp-gateway",
  "cli/lib/cluster/emit-gateway.mjs": "feature/mcp-gateway",
  "src/backends.ts": "feature/mcp-gateway",
  "src/mcp-client.ts": "feature/mcp-gateway",
  // The rule that reads an error's code from MCP's schema, which the backends
  // and lint:mcp-error-codes share.
  "src/mcp-error-codes.ts": "feature/mcp-gateway",
  "src/manifest/backends/": "feature/mcp-gateway",
  "src/wire/codec.ts": "feature/mcp-gateway",
  "src/wire/manifest.ts": "feature/mcp-gateway",
  "wire/": "feature/mcp-gateway",
  "src/routes/vault-proxy-route.ts": "feature/mcp-gateway",
  // Turns the gateway manifest's vaultProxyServices rows into the vault
  // proxy's registry, at build time and at boot: the gateway's reading of its
  // own declaration. The proxy it feeds (vault-proxy.ts) is core.
  "src/manifest/vault-proxy-services.ts": "feature/mcp-gateway",
  "src/routes/ca-bundle.ts": "feature/mcp-gateway",
  // What the gateway publishes of itself in its discovery index and CA
  // bundle: the declared actor, or a run's authority (receipt-emitter.ts).
  "src/routes/published-actor.ts": "feature/mcp-gateway",
  // Each page the gateway lets a cache keep, and the tag an answer's content
  // is named by.
  "src/routes/published-page.ts": "feature/mcp-gateway",
  "src/wire/entity-tag.ts": "feature/mcp-gateway",
  "src/routes/roots-state.ts": "feature/mcp-gateway",
  "src/routes/sealed-text.ts": "feature/mcp-gateway",
  "src/routes/attested-call.ts": "feature/mcp-gateway",
  "src/routes/health.ts": "feature/mcp-gateway",
  "src/routes/method-not-allowed.ts": "feature/mcp-gateway",
  "src/routes/not-found.ts": "feature/mcp-gateway",
  "src/routes/gateway-names.ts": "feature/mcp-gateway",
  "src/routes/relay.ts": "feature/mcp-gateway",
  "src/routes/http-proxy.ts": "feature/mcp-gateway",
  "src/routes/tenant-dispatch.ts": "feature/mcp-gateway",
  "src/routes/well-known.ts": "feature/mcp-gateway",
  "src/routes/well-known-identity.ts": "feature/mcp-gateway",
  "src/routes/notme-identity.ts": "feature/mcp-gateway",
  "src/wire/tool-call.ts": "feature/mcp-gateway",
  "src/wire/tool-result.ts": "feature/mcp-gateway",
  "src/wire/body-text.ts": "feature/mcp-gateway",
  "src/tool-schemas/": "feature/mcp-gateway",
  "src/manifest/spec.ts": "feature/mcp-gateway",
  "src/router.ts": "feature/mcp-gateway",
  "src/memoize/": "feature/mcp-gateway",
  "src/beads.ts": "feature/beads",
  "src/blob-store.ts": "feature/beads",
  "src/routes/bead-create-orchestrator.ts": "feature/beads",
  "src/storage/bead-canonical.ts": "feature/beads",
  "src/routes/oci-registry.ts": "feature/registries",
  "src/routes/oci-manifest.ts": "feature/registries",
  "src/wire/byte-range.ts": "feature/registries",
  "src/routes/well-known-mcp-registry.ts": "feature/registries",
  "src/storage/registry-membership.ts": "feature/registries",
  "src/storage/registry-tags.ts": "feature/registries",
  "src/routes/disclosure.ts": "feature/disclosure",
  "src/harness-shim/": "feature/harness",
  "cli/lib/harness/": "feature/harness",
  "cli/commands/run.mjs": "feature/harness",
  "cli/commands/receipts.mjs": "feature/harness",
  "tools/harness-sandbox/": "feature/harness",
  "cli/lib/facts/": "feature/plan-checker",
  "cli/commands/inspect.mjs": "feature/plan-checker",
  "cli/commands/skills.mjs": "feature/skills",
  "manifest/cli.capnp": "feature/cli",
  "cli/surface.mjs": "feature/cli",
  "cli/help.mjs": "feature/cli",
  "cli/commands/cluster.mjs": "feature/cli",
  "cli/commands/runtime.mjs": "feature/cli",
  "cli/lib/cluster/generate.mjs": "feature/cli",
  "cli/lib/cluster/lease-authority.mjs": "feature/cli",
  "cli/lib/cluster/vault-credentials.mjs": "feature/cli",
  "cli/lib/cluster/vault-services.mjs": "feature/cli",
  "cli/commands/add.mjs": "feature/cli",
  "cli/commands/artifacts-pull.mjs": "feature/cli",
  "cli/commands/init.mjs": "feature/cli",
  "cli/commands/install.mjs": "feature/cli",
  "cli/commands/dev.mjs": "feature/cli",
  "cli/lib/dev/": "feature/cli",
  "cli/lib/cluster/graph.mjs": "feature/cli",
  "cli/lib/flags.mjs": "feature/cli",
  "cli/lib/fail-on.mjs": "feature/cli",
  "cli/lib/global-options.mjs": "feature/cli",
  "cli/lib/output.mjs": "feature/cli",
  "cli/lib/output-format.mjs": "feature/cli",
  "cli/lib/operator-consent.mjs": "feature/cli",
  "cli/lib/git-env.mjs": "feature/cli",

  // ── composition roots ──────────────────────────────────────────────────
  // The gateway's two entries, and what both export and run (ADR-0090).
  "src/index.ts": "root",
  "src/cloudflare.ts": "root",
  "src/gateway.ts": "root",
  "src/durable-objects.ts": "root",
  // Instantiates the gateway's routes and backends from its manifest.
  "src/manifest/runtime.ts": "root",
  "cli/index.mjs": "root",
  "bin/cloister.mjs": "root",

  // ── not cloister's runtime code ────────────────────────────────────────
  "lint/": "tooling",
  "gen/": "tooling",
  "dev/": "tooling",
  "tools/edge-probe/": "tooling",
  "vitest.config.ts": "tooling",
  "vitest.bench.config.ts": "tooling",
  "tools/dolt-grpc-demo/": "example",
  // The starter clusters `cloister init` copies. Their code is the gateway
  // config `cloister cluster generate` renders from each one's cluster.toml
  // (ADR-0090 §2).
  "recipes/": "example",
  "manifest/_traits.capnp": "vendored",

  // ── generated: each has its source's layer ─────────────────────────────
  "src/generated/cluster.zod.ts": "core/declaration",
  "src/generated/cloister.zod.ts": "feature/mcp-gateway",
  "src/generated/tool-schemas.ts": "feature/mcp-gateway",
  "src/generated/cli.zod.ts": "feature/cli",
  // This repository's own cluster, compiled from cluster.toml, and the
  // gateway config `cloister cluster generate` renders from it (ADR-0090 §2).
  "src/generated/cluster.ts": "config",
  "gateway/config.capnp": "config",
});

/** The kinds a layer name may take. */
export const LAYER_SHAPE = /^(core\/[a-z-]+|driver\/[a-z-]+|feature\/[a-z-]+|root|tooling|config|example|vendored)$/;

/** Core's areas (ADR-0081 §1). A new one is an amendment there, not an entry here. */
export const CORE_AREAS = Object.freeze([
  "declaration",
  "authority",
  "credentials",
  "audit",
  "confinement",
  "content-addressing",
  "support",
]);

/** The layer groups that are cloister's runtime code, and so ADR-0081's subject. */
export const RUNTIME = Object.freeze(["core", "driver", "feature", "root"]);

/**
 * Platform modules that are one driver's own API, by specifier prefix
 * (ADR-0081 §3): importing one is importing that driver. `node:` is not here,
 * because Node runs the CLI and is no placement.
 */
export const PLATFORM = Object.freeze({
  "cloudflare:": "driver/workerd",
});

/** The layer of a platform module specifier, or null when it names none. */
export function platformLayer(spec) {
  const prefix = Object.keys(PLATFORM).find((p) => spec.startsWith(p));
  return prefix === undefined ? null : PLATFORM[prefix];
}

/**
 * The imports that point outward today (ADR-0081 §3), each `importer -> target`.
 * Any other outward import is refused, and so is an entry here that no longer
 * exists: this list only shrinks. Each is work ADR-0081 names.
 */
export const OUTWARD = Object.freeze([
  // Core hosted as the workerd driver's Durable Objects: the trust store and
  // the vault are DO classes, and the lease middleware reaches the trust store
  // through its namespace in Env (src/types.ts), which also holds the JSON-RPC
  // answer the middleware returns.
  "src/routes/lease-middleware.ts -> src/types.ts",
  "src/trust-store.ts -> src/types.ts",
  "src/trust-store.ts -> cloudflare:workers",
  "src/vault-store.ts -> src/types.ts",
  "src/vault-store.ts -> cloudflare:workers",
  // The OCI registry feature's state, kept in core's trust store.
  "src/trust-store.ts -> src/storage/registry-membership.ts",
  "src/trust-store.ts -> src/storage/registry-tags.ts",
]);

/** ADR-0081, whose frontmatter states core's ceiling in lines. */
export const BUDGET_ADR = "docs/adr/0081-cloister-is-a-core-drivers-and-features.md";

/** Whether the file at `path` is code: a script, Rust or Cap'n Proto. */
export const isCode = (path) => isScript(path) || [".rs", ".capnp"].includes(posix.extname(path));

/**
 * Every tracked code file the map must classify, which git lists by the
 * pathspecs of code: every script's, Rust's and Cap'n Proto's. A test's files
 * are not classified, and neither is a declaration file, which holds types
 * and no code.
 */
export function codeFiles(root = ROOT) {
  return trackedFiles(root, ...SCRIPT_PATHSPECS, "*.rs", "*.capnp").filter((f) => !isTestFile(f) && !ts.isDeclarationFileName(f));
}

/** A generated file is classified, and counted by the source it is generated from. */
export const isGenerated = (path) => /(^|\/)generated\//.test(path);

/** The map entry that classifies `path`: the longest prefix that matches, or null. */
export function entryFor(path, layers = LAYERS) {
  let best = null;
  for (const prefix of Object.keys(layers)) {
    const matches = prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix;
    if (matches && (best === null || prefix.length > best.length)) best = prefix;
  }
  return best;
}

/** `path`'s layer, or null when the map does not classify it. */
export function layerOf(path, layers = LAYERS) {
  const entry = entryFor(path, layers);
  return entry === null ? null : layers[entry];
}

/** The group a layer counts toward: `core/audit` → `core`. */
export const groupOf = (layer) => layer.split("/")[0];

/**
 * Every tracked code file, by layer, with its size in lines (generated files
 * are not counted); what the map does not classify; and every map entry that
 * names no tracked file.
 */
export function inventory(root = ROOT, layers = LAYERS) {
  const files = codeFiles(root);
  const byLayer = new Map();
  const unclassified = [];
  const used = new Set();
  for (const file of files) {
    const entry = entryFor(file, layers);
    if (entry === null) { unclassified.push(file); continue; }
    used.add(entry);
    if (isGenerated(file)) continue;
    const layer = layers[entry];
    const lines = readFileSync(resolve(root, file), "utf8").split("\n").length - 1;
    const row = byLayer.get(layer) ?? { lines: 0, files: 0, homes: new Map() };
    row.lines += lines;
    row.files += 1;
    const home = file.includes("/") ? `${file.split("/")[0]}/` : file;
    row.homes.set(home, (row.homes.get(home) ?? 0) + lines);
    byLayer.set(layer, row);
  }
  const unused = Object.keys(layers).filter((entry) => !used.has(entry));
  return { byLayer, unclassified, unused };
}

/** Lines of runtime code in `group` (`core`, `driver`, `feature`, `root`). */
export function groupLines(byLayer, group) {
  let total = 0;
  for (const [layer, row] of byLayer) if (groupOf(layer) === group) total += row.lines;
  return total;
}

/** Where `group`'s lines live today, by top-level directory. */
export function homesOf(byLayer, group) {
  const homes = new Map();
  for (const [layer, row] of byLayer) {
    if (groupOf(layer) !== group) continue;
    for (const [home, lines] of row.homes) homes.set(home, (homes.get(home) ?? 0) + lines);
  }
  return homes;
}

// ── imports ───────────────────────────────────────────────────────────────

/**
 * Whether a file in layer `from` may import one in layer `to` (ADR-0081 §3).
 * Core imports core; a driver imports core and itself; a feature imports
 * anything but a root; a root imports anything. Vendored code is anyone's.
 * Tooling, config and examples are not runtime code, so runtime code imports
 * none of them.
 */
export function allowedImport(from, to) {
  // Roots join the layers; tooling, config, examples and vendored code are not runtime code.
  if (groupOf(from) === "root" || !RUNTIME.includes(groupOf(from))) return true;
  if (to === "vendored") return true;
  if (!RUNTIME.includes(groupOf(to))) return false;
  switch (groupOf(from)) {
    case "core": return groupOf(to) === "core";
    case "driver": return groupOf(to) === "core" || to === from;
    case "feature": return groupOf(to) !== "root";
    default: return true;
  }
}

/**
 * A relative script specifier, resolved to a tracked file as Node resolves it:
 * the file it names, with no extension added or swapped. A script names each
 * file it imports as the file is named (`./x.ts`, `./x.mjs`), so a specifier
 * Node would not find names no tracked file.
 */
export function resolveScript(importer, spec, tracked) {
  // A package is no layer's; a driver's platform module stands for that driver.
  if (!spec.startsWith(".")) return platformLayer(spec) === null ? null : spec;
  const base = posix.normalize(posix.join(posix.dirname(importer), spec));
  if (tracked.has(base)) return base;
  // Data (JSON) and build artifacts (wasm) are not code; a missing script is.
  return isCode(base) || posix.extname(base) === "" ? { unresolved: base } : null;
}

/** A Cap'n Proto import, resolved: `/cloister/…` is this repository; other absolute paths are include paths outside it. */
function resolveCapnp(importer, spec, tracked) {
  let path;
  if (spec.startsWith("/cloister/")) path = spec.slice("/cloister/".length);
  else if (spec.startsWith("/")) return null;
  else path = posix.normalize(posix.join(posix.dirname(importer), spec));
  return tracked.has(path) ? path : { unresolved: path };
}

/** Rust text with comments, string and char literals blanked, so a path in them is not read as code. */
function rustCode(text) {
  return text.replace(/r(#*)"[\s\S]*?"\1|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, " ");
}

/** The workspace's Rust crates: each tracked Cargo.toml with a [package], by directory. */
function rustCrates(root, tracked) {
  const crates = [];
  for (const file of tracked) {
    if (!file.endsWith("Cargo.toml")) continue;
    const manifest = parseToml(readFileSync(resolve(root, file), "utf8"));
    if (!manifest.package?.name) continue;
    const dir = posix.dirname(file);
    const src = `${dir}/src`;
    const libRoot = tracked.has(`${src}/lib.rs`) ? `${src}/lib.rs` : null;
    crates.push({ dir, src, libRoot, lib: manifest.lib?.name ?? manifest.package.name.replace(/-/g, "_") });
  }
  return crates;
}

/** The file of module `name` in crate source dir `src`, or the crate root when it is no module. */
function rustModule(crate, name, fallback, tracked) {
  for (const candidate of [`${crate.src}/${name}.rs`, `${crate.src}/${name}/mod.rs`]) {
    if (tracked.has(candidate)) return candidate;
  }
  return fallback;
}

function rustImports(file, text, tracked, crates) {
  const own = crates.filter((c) => file.startsWith(`${c.src}/`)).sort((a, b) => b.src.length - a.src.length)[0];
  if (!own) return [];
  const code = rustCode(text);
  const targets = [];
  // `mod name;` declares a module file beside this one (lib.rs, main.rs,
  // mod.rs) or beneath it (any other file).
  const here = posix.dirname(file);
  const base = posix.basename(file);
  const beneath = ["lib.rs", "main.rs", "mod.rs"].includes(base) ? here : `${here}/${base.replace(/\.rs$/, "")}`;
  for (const m of code.matchAll(/\bmod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g)) {
    const hit = [`${beneath}/${m[1]}.rs`, `${beneath}/${m[1]}/mod.rs`].find((c) => tracked.has(c));
    targets.push(hit ?? { unresolved: `${beneath}/${m[1]}.rs` });
  }
  // `crate::name` and `<workspace crate>::name`: the module the first segment
  // names, or the crate's root. Layers are given per file or directory, so a
  // deeper segment names a module in the same layer.
  const ownRoot = own.libRoot ?? file;
  for (const m of code.matchAll(/\b(crate|[a-z_][a-z0-9_]*)::(\{|[A-Za-z_][A-Za-z0-9_]*)/g)) {
    const crate = m[1] === "crate" ? own : crates.find((c) => c.lib === m[1]);
    if (!crate) continue; // std, a dependency, or a path within this module
    const fallback = m[1] === "crate" ? ownRoot : (crate.libRoot ?? ownRoot);
    targets.push(m[2] === "{" ? fallback : rustModule(crate, m[2], fallback, tracked));
  }
  return targets;
}

/** The tracked files and driver platform modules `file` imports, or `{unresolved}` for an import that names none. */
export function importsOf(root, file, tracked, crates) {
  const text = readFileSync(resolve(root, file), "utf8");
  if (file.endsWith(".rs")) return rustImports(file, text, tracked, crates);
  if (file.endsWith(".capnp")) {
    const code = text.replace(/#[^\n]*/g, "");
    return [...code.matchAll(/\bimport\s+"([^"]+)"/g)].map((m) => resolveCapnp(file, m[1], tracked)).filter((t) => t !== null);
  }
  return ts.preProcessFile(text, true, true).importedFiles
    .map((i) => resolveScript(file, i.fileName, tracked))
    .filter((t) => t !== null);
}

/**
 * Every import from runtime code that points outward, against `outward`:
 * those it does not list, those it lists that no longer exist, and imports
 * that name no tracked file.
 */
export function directionProblems(root = ROOT, layers = LAYERS, outward = OUTWARD) {
  const tracked = new Set(trackedFiles(root));
  const crates = rustCrates(root, tracked);
  const found = new Map();
  const unresolved = [];
  for (const file of codeFiles(root)) {
    const from = layerOf(file, layers);
    if (from === null || !RUNTIME.includes(groupOf(from))) continue;
    for (const target of importsOf(root, file, tracked, crates)) {
      if (typeof target === "object") { unresolved.push(`${file} imports ${target.unresolved}, which is no tracked file`); continue; }
      if (target === file) continue;
      const to = layerOf(target, layers) ?? platformLayer(target);
      // A target with no layer is a test or a declaration file; an unclassified code file is refused by the inventory.
      if (to === null || allowedImport(from, to)) continue;
      found.set(`${file} -> ${target}`, { from, to });
    }
  }
  const listed = new Set(outward);
  const unlisted = [...found].filter(([edge]) => !listed.has(edge)).map(([edge, { from, to }]) => `${edge} (${from} -> ${to})`);
  const stale = outward.filter((edge) => !found.has(edge));
  return { found, unlisted, stale, unresolved };
}

// ── budget ────────────────────────────────────────────────────────────────

/** Core's ceiling in lines: `core-budget` in ADR-0081's frontmatter, a coarse tripwire (§4). */
export function coreBudget(root = ROOT) {
  const text = readFileSync(resolve(root, BUDGET_ADR), "utf8");
  const { frontmatter } = splitFrontmatter(text);
  const budget = frontmatter === null ? undefined : parseYaml(frontmatter)?.["core-budget"];
  if (!Number.isInteger(budget)) throw new Error(`${BUDGET_ADR} states no integer core-budget in its frontmatter`);
  return budget;
}

/** The refusal for core at `lines` against `budget`, or null when it fits. */
export function budgetProblem(lines, budget) {
  if (lines <= budget) return null;
  return `core is ${lines} lines, over ADR-0081's ceiling of ${budget}. Shrink it, or raise core-budget in ` +
    `${BUDGET_ADR} and say why in the change (ADR-0081 §4)`;
}

function main() {
  const { byLayer, unclassified, unused } = inventory();
  const problems = [
    ...unclassified.map((f) => `${f}: no layer; add it to LAYERS in lint/layers.mjs (ADR-0081)`),
    ...unused.map((e) => `LAYERS names ${JSON.stringify(e)}, which matches no tracked code file; remove or correct it`),
  ];
  for (const [entry, layer] of Object.entries(LAYERS)) {
    if (!LAYER_SHAPE.test(layer)) problems.push(`LAYERS gives ${JSON.stringify(entry)} the layer ${JSON.stringify(layer)}, which ADR-0081 does not define`);
    if (groupOf(layer) === "core" && !CORE_AREAS.includes(layer.slice("core/".length))) {
      problems.push(`LAYERS gives ${JSON.stringify(entry)} the core area ${JSON.stringify(layer)}, which is not one of ADR-0081's`);
    }
  }
  const direction = directionProblems();
  problems.push(
    ...direction.unlisted.map((e) => `${e}: an import that points outward (ADR-0081 §3); invert it, or move the code to the layer it belongs in`),
    ...direction.stale.map((e) => `OUTWARD lists ${JSON.stringify(e)}, which no longer exists; remove it (the list only shrinks)`),
    ...direction.unresolved,
  );
  const core = groupLines(byLayer, "core");
  let budget = null;
  try {
    budget = coreBudget();
  } catch (error) {
    problems.push(error.message);
  }
  const overBudget = budget === null ? null : budgetProblem(core, budget);
  if (overBudget) problems.push(overBudget);
  if (problems.length) {
    for (const p of problems) console.error(`lint-layers: ${p}`);
    process.exit(1);
  }
  const runtime = RUNTIME.reduce((sum, g) => sum + groupLines(byLayer, g), 0);
  console.log(`lint-layers: OK — every code file has a layer, ${direction.found.size} outward import(s) remain and each is listed, core is ${core} lines, under its ${budget}-line ceiling (ADR-0081)`);
  for (const [layer, row] of [...byLayer].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${String(row.lines).padStart(6)} lines ${String(row.files).padStart(3)} files  ${layer}`);
  }
  for (const group of RUNTIME) {
    const lines = groupLines(byLayer, group);
    console.log(`  ${group.padEnd(8)} ${String(lines).padStart(6)} lines  ${Math.round((100 * lines) / runtime)}% of runtime code`);
  }
  const homes = [...homesOf(byLayer, "core")].sort(([, a], [, b]) => b - a).map(([h, n]) => `${h} ${n}`).join(", ");
  console.log(`  core lives in: ${homes}`);
}

if (startedAsScript(import.meta)) main();
