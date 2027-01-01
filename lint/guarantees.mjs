#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:guarantees — what holds each of core's five guarantees (ADR-0081 §2),
// in core and in every placement, and what does not hold yet.
//
// GUARANTEES maps each guarantee to its evidence. Core cites tests of the code
// every placement shares. Each placement kind cites the tests and CI jobs that
// check its driver keeps the guarantee, or lists its gaps, each naming the
// work that ends it. A cell may hold both.
//
// The rail refuses:
//   - a map whose guarantees are not ADR-0081 §2's, word for word, in order;
//   - a guarantee whose core cites no test;
//   - a placement kind with neither a check nor a gap under a guarantee, and a
//     kind that is not a placement;
//   - a cited test that is not a tracked file the gate runs, that registers no
//     test of that title or more than one, or that may not run to its end
//     (lint/lib/test-registrations.mjs says why);
//   - a cited CI job that may not run on a pull request into main (a filter on
//     the workflow's trigger, or a condition on the job), whose failure
//     `ci-ok` does not fail on, or none of whose steps runs exactly
//     `task <name>` from the root with no condition; and a cited task Task
//     does not list;
//   - a gap whose exit names no work (a bead, an issue in a named repository or
//     an ADR, as ADR-0080 asks of an exemption), and an ADR docs/adr/ lacks.
//
// lint/lib/evidence.mjs checks the citations. It checks that each names a
// check that runs, not that the check is right.
//
// Exit 0 clean, 1 on problems.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PLACEMENT_KINDS } from "../cli/lib/cluster/connections.mjs";
import { GATE_JOB, evidenceIn } from "./lib/evidence.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const GUARANTEES_ADR = "docs/adr/0081-cloister-is-a-core-drivers-and-features.md";

const test = (file, title) => ({ test: file, title });
const ci = (job, task) => ({ job, task });
const gap = (text, exit) => ({ gap: text, exit });

// ── Gaps more than one cell shares ──────────────────────────────────────────

const NAMES_ANYWHERE = gap(
  "A pod reaches port 53 of any address, where names are looked up, and the cluster's name server looks up a name " +
    "outside for it (ADR-0078 §10)",
  "ADR-0082's boundary, hooked per placement: a bundle that calls through that one address needs no other",
);

/** A pod of a bundle's that a controller makes, or the bundle's own program: what it may keep or ask for, unread. */
const POD_NO_MANIFEST_SHOWS = (may) => gap(
  `A pod that no manifest shows ${may}`,
  "An admission policy that `cluster k8s` writes for each bundle's pods (ADR-0078 §12)",
);

const WHAT_A_DRIVER_GETS = gap(
  "A volume that a driver of the cluster's makes of what the manifest says to it may come from a server that no connection declares: " +
    "`cluster k8s` prints an `unknown` note, which `--fail-on unknown` refuses (ADR-0078 §12)",
  "A connection that names such a driver, as one names a Service that cloister does not place (ADR-0069 §1)",
);

const BETWEEN_BUNDLES = (placement) => gap(
  `A call between two bundles ${placement} is admitted by the channel it is given, and is not authenticated per ` +
    "call, held to a scope or recorded",
  "ADR-0082's boundary authenticates, scopes and records a call in both directions; where it lives is not decided " +
    "(ADR-0082, The north star)",
);

const LAUNCH_PLAN = "cli/test/runtime/emit-host-launch-plan.test.mjs";
const IMAGE_PINS = "cli/test/cluster/image-pins.test.mjs";
const LOCKED = "cli/test/cluster/locked.test.mjs";
const COMPOSE_UP = "cli/test/cluster/compose-up.test.mjs";
const EMIT_COMPOSE = "cli/test/cluster/emit-compose.test.mjs";
const K8S = "cli/test/cluster/placements-k8s.test.mjs";
const LOWER = "cli/test/cluster/lower.test.mjs";
const CLOUD_RUN = "cli/test/cluster/emit-cloud-run.test.mjs";
const OUTSIDE = "cli/test/cluster/outside.test.mjs";
const PRIVILEGES = "cli/test/cluster/privileges.test.mjs";
const K8S_PRIVILEGES = "cli/test/cluster/k8s-privileges.test.mjs";
const POD_CALLS = "cli/test/cluster/pod-calls.test.mjs";
const MANIFEST_POLICIES = "cli/test/cluster/manifest-policies.test.mjs";
const MANIFEST_SERVICES = "cli/test/cluster/manifest-services.test.mjs";
const MANIFEST_TOKENS = "cli/test/cluster/manifest-tokens.test.mjs";
const MANIFEST_SCOPE = "cli/test/cluster/manifest-scope.test.mjs";
const MANIFEST_RIGHTS = "cli/test/cluster/manifest-rights.test.mjs";
const KNATIVE_ROUTES = "cli/test/cluster/knative-routes.test.mjs";
const MANIFEST_STARTS = "cli/test/cluster/manifest-starts.test.mjs";
const MANIFEST_STATE = "cli/test/cluster/manifest-state.test.mjs";
const MANIFEST_GATEWAY = "cli/test/cluster/manifest-gateway.test.mjs";
const STATE = "cli/test/cluster/state.test.mjs";
const WORKSPACE = "cli/test/cluster/workspace.test.mjs";
const NO_DEV_MODE = "lint/test/no-dev-mode.test.mjs";
const VALUES = "cli/test/facts/values.test.mjs";
const FAIL_ON = "cli/test/facts/fail-on.test.mjs";

const STATE_REFUSED = test(STATE, "a placement that does not give state refuses the declaration, by name");
const GATEWAY_REFUSED = test("cli/test/cluster/gateway-host.test.mjs", "a gateway host placed where nothing gives it its gateway/ directory is refused, by placement");
const WORKSPACE_REFUSED = test(WORKSPACE, "a placement that does not give a workspace refuses the declaration, by name");
const NOT_STATED = test(MANIFEST_STARTS, "what a manifest states otherwise, or leaves out, is refused by its field");
const CLOUD_RUN_ASKED = ci("lowered-cloud-run", "smoke:lowered-cloud-run");
const DECLARED_LATER = test(MANIFEST_STARTS, "each field that a bundle declares once its manifest was written is refused by its name, or is not the manifest's to state");

/**
 * ADR-0081 §2's guarantees, in its order, each with what holds it.
 *
 * Evidence is a test, `{ test: file, title }`, whose title is the one the
 * runner reports (its groups' titles and its own, joined by " > "), or a CI
 * job, `{ job, task }`, that runs `task <task>`. A gap is `{ gap, exit }`.
 */
export const GUARANTEES = Object.freeze([
  {
    guarantee: "A bundle runs only what its declaration pins, by content address.",
    core: {
      checks: [
        test(IMAGE_PINS, "an image that names a registry is pinned; a bare or implied-Docker-Hub name never is"),
        test(IMAGE_PINS, "a declaration's own digest is used as written, by every placement"),
        test(IMAGE_PINS, "an operator image the registry does not resolve is refused by name, and no lock is written"),
      ],
    },
    placements: {
      microvm: {
        checks: [
          test("cli/test/cluster/cluster-up.test.mjs", "lockedPin: the digest a declaration writes is what runs, and a row recording another is refused"),
          test(LAUNCH_PLAN, "buildLaunchPlan refuses a mutable OCI tag"),
          test(LAUNCH_PLAN, "buildLaunchPlan lowers the declared port to a §6 grant, and the locked artifact"),
        ],
      },
      compose: {
        checks: [
          test(LOCKED, "compose: an image with no digest is refused by name, and a local build has no pin to give it"),
          test(IMAGE_PINS, "compose runs the lock's digest for an operator image, and its header names an image it cannot pin"),
          test(COMPOSE_UP, "a bare name that is not held is refused, and nothing is pulled or tagged for any service"),
          test(COMPOSE_UP, "up refuses a compose file cluster.toml no longer renders, and starts one generated again"),
          test(COMPOSE_UP, "a pin cluster.lock.toml has moved since the compose file was written is refused, naming the lock"),
          ci("compose-hold", "smoke:compose-up-images"),
        ],
      },
      kubernetes: {
        checks: [
          test(LOCKED, "kubernetes: an image with no digest, or its bundle's image by another digest, is refused"),
          test(LOCKED, "`cluster k8s --locked` refuses a manifest lowered before its image was pinned, and writes nothing"),
          test(LOCKED, "`cluster k8s --locked` refuses an image that a pod has as a volume by a tag, and takes it by its digest"),
          test(IMAGE_PINS, "a lowered Kubernetes workload runs the lock's digest, and says whether its image is pinned"),
          NOT_STATED,
          ci("lowered-kind", "smoke:lowered-kind"),
          test(FAIL_ON, "--locked on a Kubernetes plan: an image by tag, which a locked run refuses, is contradicted, so --fail-on contradicted exits 3"),
        ],
      },
      knative: {
        checks: [
          test(LOCKED, "kubernetes and knative: every init and app container's image is read, and each that is a volume, from every workload kind"),
          NOT_STATED,
          ci("lowered-knative", "smoke:lowered-knative"),
          test("cli/test/facts/kubernetes-manifest.test.mjs", "--locked holds a Knative Service's image to the digest its bundle is pinned by, as a Deployment's"),
        ],
      },
      cloudRun: {
        checks: [
          test(VALUES, "an image is the same by digest, wherever each side's registry is, and another digest is another image"),
          test(VALUES, "the lock's pin is the bundle's digest"),
          test(VALUES, "--locked: a Cloud Run workload's image is evidenced only by the digest its bundle is pinned by, and any other is contradicted"),
          test(CLOUD_RUN, "a service runs under an account of its own, with its image by digest, its command, arguments, limits and one port"),
          CLOUD_RUN_ASKED,
        ],
      },
    },
  },
  {
    guarantee: "A bundle reaches only the channels its declaration grants. It is reached only where it declares.",
    core: {
      checks: [
        test("lint/test/workerd-global-outbound.test.mjs", "a Worker whose globalOutbound is the no-network Worker is answered by it, and nothing is dialled"),
        test("lint/test/bundle-isolation.test.mjs", "Inv 1 — a cluster-tier worker that sets no globalOutbound is given workerd's default, and refused"),
        test("cli/test/cluster/gateway-config.test.mjs", "one declaration of a host and a Worker inside it: the rail accepts it, and workerd runs what is written from it with that Worker held"),
        test("cli/test/cluster/gateway-config.test.mjs", "each cluster directory's gateway config sends what the gateway requests with no binding outside the cluster only where its host declares that it calls hosts there (ADR-0078 §10)"),
        test("lint/test/bundle-isolation.test.mjs", "Inv 22 — nothing in the config names a network service unless the bundle whose workerd serves it declares that it calls hosts outside the cluster (ADR-0078 §10)"),
      ],
      gaps: [
        gap(
          "A bundle that declares it calls hosts outside the cluster reaches any of them, since it does not say which. " +
            "On Cloudflare the gateway's Worker does, whatever its bundle declares",
          "cloister-1569a0 declares which hosts a bundle calls, and ADR-0082's boundary, hooked per placement, is where " +
            "they would be held. Neither is built",
        ),
      ],
    },
    placements: {
      microvm: {
        checks: [
          test(LAUNCH_PLAN, "buildLaunchPlan lowers the declared port to a §6 grant, and the locked artifact"),
          test(LAUNCH_PLAN, "a plan with a bridged connection carries connections and the §6 grant for the SAME path"),
          test(OUTSIDE, "a bundle that declares it calls hosts outside is refused where a guest runs it, by the placement, and every other placement takes it"),
        ],
      },
      compose: {
        checks: [
          test(EMIT_COMPOSE, "emitCompose: a connection over HTTP gets a network of its two ends, and everyone else a network alone"),
          test(OUTSIDE, "a container has a way out exactly when its bundle declares that it calls hosts outside, or publishes a port, by a network no other bundle's is on"),
          test(OUTSIDE, "what the file asks of a network goes with the first word of its name, and an internal one asks that the engine's host has no address there"),
          test(EMIT_COMPOSE, "emitCompose: only a port declared `edge` is published, and on the host's loopback"),
          test(EMIT_COMPOSE, "emitCompose: a relay presents a port its program serves on loopback alone, and holds the bundle's network namespace"),
          test(PRIVILEGES, "compose: a program keeps none of root's rights, one whose bundle needs root those over its container's files and users, and each the one its port asks for"),
          test(PRIVILEGES, "each service of this repository's clusters keeps none of root's rights"),
          ci("compose-hold", "smoke:compose-hold"),
          ci("compose-serves", "smoke:compose-serves"),
        ],
        gaps: [
          gap(
            "A bundle whose port is published on the host leaves the cluster by that port's network, whether it declares " +
              "a way out or not: Docker publishes no port from an internal network",
            "A relay that publishes the port for the bundle, as one presents a port served on loopback alone (ADR-0091)",
          ),
          gap(
            "Podman run as root gives its host an address on each network, where a container reaches what the host serves on every address",
            "Podman run without root, which refuses it, or Docker, whose host is not reached there (ADR-0078 §13)",
          ),
        ],
      },
      kubernetes: {
        checks: [
          test(K8S, "cluster k8s: files, unchanged manifests, and the exact NetworkPolicy objects"),
          test(POD_CALLS, "a call goes through where a connection declares it, and an undeclared one is refused at the bundle that makes it"),
          test(POD_CALLS, "a kubernetes bundle's pods may call its own, those of each namespace its connections reach, and any address at port 53"),
          test(POD_CALLS, "what cluster.toml declares no more is refused once its directories are applied again, and what it still does goes through"),
          test(MANIFEST_SERVICES, "a declared caller gets through where a Service presents its port, and nowhere else: ${what}"),
          test(MANIFEST_SERVICES, "the port a microvm bundle dials has a Service of its own, as its manifest's header says, and the bundle's others are held"),
          test(MANIFEST_POLICIES, "a rule is taken exactly when cluster.toml declares each call it admits, whichever way it names the callers and the ports"),
          test(MANIFEST_POLICIES, "a rule on what a bundle's pods may call is taken exactly when the policy written for the bundle admits each call it does"),
          test(PRIVILEGES, "kubernetes: a lowered container has every right taken from it, and is given back those its program keeps"),
          test(K8S_PRIVILEGES, "a container's manifest says that it keeps none of root's rights, can gain none, and has its system calls filtered"),
          test(K8S_PRIVILEGES, "a bundle's declaration is the most its containers may keep, and one may keep less"),
          test(K8S_PRIVILEGES, "cluster k8s refuses each pod that Kubernetes' level baseline refuses, and says what it asks for"),
          test(K8S_PRIVILEGES, "a pod's volume is its namespace's, a claim or an image, and none that its node gets for it"),
          test(K8S_PRIVILEGES, "what a driver of the cluster's makes of what a manifest says to it is said, and --fail-on unknown refuses it"),
          test(K8S_PRIVILEGES, "the Namespace that cluster k8s writes has the cluster refuse a pod that asks for what is its node's, by the rules of a named release"),
          test(MANIFEST_TOKENS, "a pod holds a token for its cluster's API server where its bundle declares that it calls that server, and each other pod's manifest says that it holds none"),
          test(MANIFEST_TOKENS, "cluster lower writes whether a pod holds a token, by what its bundle declares, and cluster k8s takes what it writes"),
          test(MANIFEST_SCOPE, "a bundle's manifest holds no object of a kind of Kubernetes' own or Knative's that is in no namespace, in a kubernetes bundle and in a Knative one"),
          test(MANIFEST_SCOPE, "a manifest lists no address for a Service to answer at or to send its callers to, in a kubernetes bundle and in a Knative one"),
          test(MANIFEST_RIGHTS, "no program is given a right by which it could change what holds it there, reach past its bundle, or give itself another"),
          test(MANIFEST_RIGHTS, "a binding takes in no program but its bundle's own, by whichever name"),
          ci("lowered-kind", "smoke:lowered-kind"),
        ],
        gaps: [
          NAMES_ANYWHERE,
          WHAT_A_DRIVER_GETS,
          POD_NO_MANIFEST_SHOWS(
            "keeps the rights of root's that its runtime gives, and holds its account's token, unless what makes it says otherwise, and its " +
              "node may mount a share for it",
          ),
          gap(
            "A bundle that calls a Service cloister does not place may call any pod of that Service's namespace, and one " +
              "that calls a Knative Service any pod of the cluster: cloister reads neither what the Service selects nor " +
              "where Knative's ingress runs (ADR-0070 §4)",
            "A target that says which pods answer for its Service, and a placement that says where Knative's ingress runs (ADR-0070 §4)",
          ),
        ],
      },
      knative: {
        checks: [
          test(LOWER, "the same bundle lowers to a Knative Service: dialled on 80, listening on its own port"),
          test(LOWER, "on Knative the placement's expose decides the visibility label"),
          test(KNATIVE_ROUTES, "callers from outside the cluster reach a Knative bundle by a route of Knative's where its port says so, and by nothing else in its manifest"),
          test(KNATIVE_ROUTES, "a Knative bundle that exposes no port says that its Service is the cluster's alone"),
          test(POD_CALLS, "a knative bundle's policy holds its own Service's pods, in the namespace the Service states"),
          test(MANIFEST_POLICIES, "a rule on what a bundle's pods may call is taken exactly when the policy written for the bundle admits each call it does"),
          test(K8S, "a knative bundle runs its Knative Service alone: any other workload in its manifest is refused, and an object that runs no pod is not"),
          test(PRIVILEGES, "knative: a lowered container is given no right, which Knative refuses: one that keeps any has the runtime's others taken from it by name"),
          test(K8S_PRIVILEGES, "a pod is held so in each kind of bundle: one a microVM dials, one that serves nothing, and a Knative one"),
          test(K8S_PRIVILEGES, "a pod's volume is its namespace's, a claim or an image, and none that its node gets for it"),
          test(MANIFEST_TOKENS, "whatever runs a pod, its manifest says that it holds no token, in a kubernetes bundle and in a Knative one"),
          test(MANIFEST_SCOPE, "a bundle's manifest holds no object of a kind of Kubernetes' own or Knative's that is in no namespace, in a kubernetes bundle and in a Knative one"),
          test(MANIFEST_RIGHTS, "no program is given a right by which it could change what holds it there, reach past its bundle, or give itself another"),
          test(MANIFEST_RIGHTS, "a program is given no right in a namespace that another bundle is in"),
          ci("lowered-knative", "smoke:lowered-knative"),
        ],
        gaps: [
          gap(
            "Any pod in the cluster can call a Knative Service. Its requests arrive through Knative's ingress and " +
              "activator, so a NetworkPolicy cannot tell its callers apart, and an edge into it is strength `none` " +
              "(ADR-0070, amendment of 2026-11-18)",
            "ADR-0082's boundary authenticates a caller on ingress, which is what telling them apart needs",
          ),
          NAMES_ANYWHERE,
          gap(
            "A Knative bundle's manifest may hold an object of another project's kind that leads callers there from outside the " +
              "cluster, such as a mesh's own route: `cluster k8s` copies a kind that it does not know (ADR-0070 §2)",
            "ADR-0082's boundary authenticates a caller on ingress, whichever way it came",
          ),
          WHAT_A_DRIVER_GETS,
          POD_NO_MANIFEST_SHOWS(
            "keeps the rights of root's that its runtime gives, and holds its account's token, unless what makes it says otherwise, and may " +
              "ask for what is its node's. The bundle's own program is given no right to make one (ADR-0078 §15)",
          ),
        ],
      },
      cloudRun: {
        checks: [
          test("cli/test/facts/access-findings.test.mjs", "a public invoker row contradicts every private connection to that target"),
          test("cli/test/facts/resource-facts.test.mjs", "an edge the plan implies from a declared bundle, with no connection for it, is undeclared"),
          test(CLOUD_RUN, "a bundle may call each one that cluster.toml has it call, and no other"),
          CLOUD_RUN_ASKED,
        ],
        gaps: [
          gap(
            "`inspect` does not read a Cloud Run workload's outbound traffic, and nothing holds it",
            "`inspect` reads what the plan says of it, and compares that with what the bundle declares (ADR-0078 §10)",
          ),
        ],
      },
    },
  },
  {
    guarantee: "A bundle holds no credential. Credentials are injected at a boundary outside it.",
    core: {
      checks: [
        test("test/routes/credential-isolation-conformance.test.ts", "credential-isolation/v1 injection vectors, through the vault's Durable Object > covers every injection vector LLO publishes"),
        test("test/routes/vault-proxy-do-backed.test.ts", "VaultProxyRoute per-peer credential scoping (composite-PK seam) > the route hands the vault the service's declaration: its strategy and the parsed path reach the upstream"),
        test("test/routes/vault-proxy-do-backed.test.ts", "VaultProxyRoute per-peer credential scoping (composite-PK seam) > a credential is only sent to the upstream it was stored for"),
        test("test/manifest/vault-proxy-services.test.ts", "buildServiceRegistry — pure-module conversion (cloister-8f57f0) > holds a declared base to what the vault says an upstream base is"),
        test("test/vault-store.test.ts", "CredentialVault DO — wiring + smoke > putCredential refuses an upstream the rule does not admit, and stores nothing"),
        test("test/manifest/vaulted-upstream.test.ts", "a gateway that declares one > uses the service for its tools and each of their callers, and gives no caller the service"),
        test("lint/test/bundle-isolation.test.mjs", "Inv 2 — non-vault bundle with VAULT_KEK_SOURCE is rejected"),
      ],
    },
    placements: {
      microvm: {
        checks: [
          test(LOWER, "a microVM is given no secret, whatever the secret holds"),
          test(LOWER, "a microVM env row: a secret is refused, an unknown connection is refused, a literal is unchanged"),
        ],
      },
      compose: {
        checks: [test(EMIT_COMPOSE, "emitCompose: a bundle other than the gateway's host that reads a secret is refused, not written empty")],
      },
      kubernetes: {
        checks: [],
        gaps: [
          gap(
            "An env row that reads a secret is lowered as a `secretKeyRef`, so the pod holds the credential " +
              "(ADR-0074, the lowering a placement row names)",
            "ADR-0082's boundary injects it on the way out, so the bundle never holds it (ADR-0082, The north star)",
          ),
        ],
      },
      knative: {
        gaps: [
          gap(
            "An env row that reads a secret is lowered as a `secretKeyRef`, as on Kubernetes, so the pod holds the credential",
            "ADR-0082's boundary injects it on the way out, so the bundle never holds it (ADR-0082, The north star)",
          ),
        ],
      },
      cloudRun: {
        gaps: [
          gap(
            "A variable a Cloud Run workload reads from Secret Manager is held by the workload; `inspect` checks that " +
              "it reads the secret its bundle declares, not that it holds none",
            "ADR-0082's boundary injects it on the way out, so the bundle never holds it (ADR-0082, The north star)",
          ),
        ],
      },
    },
  },
  {
    guarantee: "Every call across a boundary is authenticated, held to a declared scope, and recorded.",
    core: {
      checks: [
        test("test/mcp-auth.test.ts", "McpEdgeRoute.handlePost — lease gate (INTERLACE_ROOT_PUBKEY set) > rejects POST /mcp with no auth headers → ERR_UNAUTHENTICATED (401)"),
        test("test/routes/lease-middleware.test.ts", "verifyAndUpsertLease > rejects scope mismatch — cert grants tool:bead_create:/repos/foo but request hits a different repo → ERR_SCOPE_DENIED (403)"),
        test("test/routes/lease-middleware.test.ts", "verifyAndUpsertLease — replay defense > replay rejection short-circuits BEFORE the counter UPSERT"),
        test("test/routes/lease-middleware.test.ts", "verifyAndUpsertLease > happy path writes a lease counter row to TrustStore"),
        test("test/routes/lease-gate.test.ts", "gateAndVerify (ADR-0053 flow) > prod + no authority (rule 5) → reject ERR_CA_UNAVAILABLE (fails closed, never off)"),
        // Each route the gate guards reaches it: with no authority outside
        // dev mode, each refuses an unsigned call.
        test("test/mcp-auth.test.ts", "McpEdgeRoute.handlePost — lease gate (no authority outside dev mode) > rule 5 (empty-value fix): prod + empty anchor does NOT pass through — fails closed"),
        test("test/routes/disclosure.test.ts", "DisclosureRoute — auth gate > rejects (constant-time 404) outside dev mode with no authority (ADR-0053 rule 5)"),
        test("test/routes/oci-registry-push.test.ts", "OciRegistryRoute — auth gate (no authority outside dev mode) > POST monolithic upload -> 401 DENIED, and nothing is stored"),
        // The gate's one "off" needs CLOISTER_MODE=dev, and no configuration
        // this repository ships sets it, on workerd or on Cloudflare.
        test("test/routes/lease-gate.test.ts", "resolveLeaseGate (ADR-0053) > the empty-value footgun is closed: an empty anchor is 'off' ONLY under CLOISTER_MODE=dev"),
        test(NO_DEV_MODE, "the configurations this repository ships set no dev mode, and the rail reads each of them"),
        test(NO_DEV_MODE, 'a workerd config that binds CLOISTER_MODE is refused unless the binding is the text "prod", however it is written'),
        test(NO_DEV_MODE, 'wrangler.toml: CLOISTER_MODE is absent or the string "prod" in every environment, no DEV_ var is set, and keep_vars is refused'),
        test("test/routes/lease-gate.test.ts", "gateAndVerify records every refusal (ADR-0085) > a verifier refusal is recorded with its reason, and none of the request's header bytes"),
        test("test/routes/vault-proxy-route.test.ts", "VaultProxyRoute.handle — composition wiring (cloister-8f57f0 route mount) > returns 401 with constant-shape body when no lease (safe-closed default)"),
        test("test/routes/vault-proxy-route.test.ts", "VaultProxyRoute.handle — auto-select VaultDoCredentialStore when env.VAULT_STORE is set > manifest defaultAllowedSubs gate fires on the FORWARD path too (Bundle F1 / cloister-6ed9ae)"),
      ],
      gaps: [
        gap(
          "A Worker calls another in its workerd over a service binding, which only a declared connection writes " +
            "(Inv 19). The Worker it reaches is not told who called, and nothing records the call",
          "ADR-0082's boundary, whose workerd hook is the outbound binding, authenticates and records it (ADR-0082, The north star)",
        ),
      ],
    },
    placements: {
      microvm: { gaps: [BETWEEN_BUNDLES("on microVMs, over a channel the broker carries (ley-line-open-e2c5ce),")] },
      compose: { gaps: [BETWEEN_BUNDLES("under compose, over the network their connection gives them,")] },
      kubernetes: { gaps: [BETWEEN_BUNDLES("on Kubernetes, which a NetworkPolicy admits by the namespace its pods are in,")] },
      knative: { gaps: [BETWEEN_BUNDLES("on Knative, through Knative's ingress,")] },
      cloudRun: {
        checks: [
          test("cli/test/facts/access-findings.test.mjs", "a connection whose caller the plan grants invoker is evidenced, by the caller's own service account"),
          test("cli/test/facts/access-findings.test.mjs", "a service whose invoker check is off is open to every caller, as a public row says"),
        ],
        gaps: [
          gap(
            "Cloud Run's invoker check authenticates a call and holds it to the service, and `inspect` holds the grants " +
              "to the declared connections. Nothing `inspect` reads says the call is recorded",
            "ADR-0082's boundary records a call in both directions (ADR-0082, The north star)",
          ),
        ],
      },
    },
  },
  {
    guarantee: "A need a placement cannot provide is refused by name, never dropped (ADR-0078).",
    core: {
      checks: [
        test("cli/test/cluster/cluster-toml-roundtrip.test.mjs", "an unknown [inputs.*] key fails instead of being silently erased"),
        test("cli/test/cluster/cluster-toml-roundtrip.test.mjs", "[inspect]: a key the schema does not define is refused, never dropped"),
        test("cli/test/cluster/hosts.test.mjs", "a tenancy key the schema does not define is refused, not dropped"),
        STATE_REFUSED,
        WORKSPACE_REFUSED,
        GATEWAY_REFUSED,
      ],
    },
    placements: {
      microvm: {
        checks: [
          test(STATE, "a launch plan refuses a bundle that declares state, naming what it lacks"),
          test("cli/test/cluster/limits.test.mjs", "a launch plan refuses a limit JSON cannot carry exactly, naming the field"),
          test(LAUNCH_PLAN, "a bridged connection with no node-port reader is refused by name, never a guessed port"),
          test(LAUNCH_PLAN, "a bundle that needs root has it in a guest, whose kernel is its own, and is refused as a process of the host's (ADR-0078 §11)"),
          test(K8S, "microvm → kubernetes is bridged: the edge is none, and minStrength policy is refused, saying why"),
        ],
      },
      compose: {
        checks: [
          test(EMIT_COMPOSE, "emitCompose: a connection with an end compose does not run is refused by name"),
          test(EMIT_COMPOSE, "emitCompose: a bundle other than the gateway's host that reads a secret is refused, not written empty"),
          test(EMIT_COMPOSE, "emitCompose: the variable that holds a secret is the one its compose placement names, one value with no key"),
          test(EMIT_COMPOSE, "emitCompose: a tenant instance's edge port is refused by name: one host port cannot serve every tenant's instance"),
        ],
      },
      kubernetes: {
        checks: [
          test(MANIFEST_STATE, "a manifest that does not give its bundle the state it declares is refused, with what to write"),
          test(MANIFEST_GATEWAY, "a manifest that gives the gateway something else to serve, or would keep its pod, is refused, with what to write"),
          WORKSPACE_REFUSED,
          NOT_STATED,
          DECLARED_LATER,
          test(MANIFEST_POLICIES, "a minStrength above none fails into a port with expose = \"edge\", with the reason the graph gives"),
          test(K8S, "kubernetes ↔ kubernetes does not meet minStrength capability, naming both placements"),
        ],
      },
      knative: {
        checks: [
          STATE_REFUSED,
          WORKSPACE_REFUSED,
          NOT_STATED,
          DECLARED_LATER,
          test(K8S, "a knative edge that demands policy fails the BUILD by name"),
        ],
      },
      cloudRun: {
        checks: [
          STATE_REFUSED,
          WORKSPACE_REFUSED,
          test(CLOUD_RUN, "every field that a bundle may declare is written, said in the header, or refused"),
        ],
      },
    },
  },
]);

// ── What ADR-0081 states ────────────────────────────────────────────────────

const SECTION = "### 2. What core guarantees, in every deployment";

/**
 * ADR-0081 §2's numbered guarantees, in order, each as one line. An item is a
 * line `N. text`, numbered from 1, and the lines indented under it continue it.
 */
export function adrGuarantees(root = ROOT) {
  const lines = readFileSync(resolve(root, GUARANTEES_ADR), "utf8").split("\n");
  const start = lines.indexOf(SECTION);
  if (start === -1) throw new Error(`${GUARANTEES_ADR} has no heading ${JSON.stringify(SECTION)}`);
  const items = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3} /.test(line)) break;
    const item = /^(\d+)\. (.+)$/.exec(line);
    if (item !== null) {
      if (Number(item[1]) !== items.length + 1) {
        throw new Error(`${GUARANTEES_ADR} §2 numbers an item ${item[1]} after ${items.length}`);
      }
      items.push(item[2]);
    } else if (items.length > 0 && /^ {3}\S/.test(line)) {
      items[items.length - 1] += ` ${line.trim()}`;
    } else if (items.length > 0 && line.trim() !== "") {
      break;
    }
  }
  return items;
}

// ── The check ───────────────────────────────────────────────────────────────

/**
 * Every way the map breaks its rules, as one sentence each. `world` is what the
 * citations are checked against, in place of any part of the repository's
 * (`evidenceIn`).
 *
 * @returns {{problems: string[], tests: number, jobs: number, gaps: number}}
 */
export function guaranteeProblems(root = ROOT, {
  guarantees = GUARANTEES,
  placements = PLACEMENT_KINDS,
  stated = adrGuarantees(root),
  ...world
} = {}) {
  const evidence = evidenceIn(root, world);
  const problems = [];
  const where = (index, cell) => `guarantee ${index + 1} ${cell === "core" ? "in core" : `on ${cell}`}`;

  if (guarantees.length !== stated.length) {
    problems.push(`GUARANTEES holds ${guarantees.length} guarantees, and ${GUARANTEES_ADR} §2 states ${stated.length}`);
  }
  guarantees.forEach((g, i) => {
    if (stated[i] !== undefined && g.guarantee !== stated[i]) {
      problems.push(`guarantee ${i + 1} reads ${JSON.stringify(g.guarantee)}, and ${GUARANTEES_ADR} §2 states ${JSON.stringify(stated[i])}`);
    }
  });

  const counts = { tests: 0, jobs: 0, gaps: 0 };
  const checkEvidence = (cited, at) => {
    if (typeof cited?.test === "string" && typeof cited.title === "string") {
      counts.tests++;
      problems.push(...evidence.test(cited.test, cited.title).map((p) => `${at} ${p}`));
    } else if (typeof cited?.job === "string" && typeof cited.task === "string") {
      if (counts.jobs++ === 0) problems.push(...evidence.workflow());
      problems.push(...evidence.job(cited.job, cited.task).map((p) => `${at} ${p}`));
    } else {
      problems.push(`${at} cites ${JSON.stringify(cited)}, which is neither a test nor a CI job`);
    }
  };

  const checkGap = (g, at) => {
    counts.gaps++;
    if (typeof g?.gap !== "string" || g.gap.trim() === "") problems.push(`${at} lists a gap that says nothing`);
    problems.push(...evidence.exit(typeof g?.exit === "string" ? g.exit : "").map((p) => `${at} lists a gap whose exit ${p}`));
  };

  const checkCell = (cell, at) => {
    for (const e of cell?.checks ?? []) checkEvidence(e, at);
    for (const g of cell?.gaps ?? []) checkGap(g, at);
  };

  guarantees.forEach((g, i) => {
    if ((g.core?.checks ?? []).length === 0) {
      problems.push(`${where(i, "core")} cites no test: what core's code makes true is checked by a test of that code`);
    }
    checkCell(g.core, where(i, "core"));
    for (const kind of placements) {
      const cell = g.placements?.[kind];
      if ((cell?.checks ?? []).length === 0 && (cell?.gaps ?? []).length === 0) {
        problems.push(`${where(i, kind)} has neither a check nor a gap: every placement says how it keeps the guarantee, or what it does not yet`);
        continue;
      }
      checkCell(cell, where(i, kind));
    }
    for (const kind of Object.keys(g.placements ?? {})) {
      if (!placements.includes(kind)) problems.push(`guarantee ${i + 1} maps ${kind}, which is not a placement kind (${placements.join(", ")})`);
    }
  });
  return { problems, ...counts };
}

function main() {
  const { problems, tests, jobs, gaps } = guaranteeProblems();
  if (problems.length > 0) {
    for (const p of problems) console.error(`lint:guarantees: ${p}`);
    console.error(`lint:guarantees: ${problems.length} problem(s). The map is GUARANTEES in lint/guarantees.mjs (ADR-0081 §2)`);
    process.exit(1);
  }
  console.log(
    `lint:guarantees: OK — ${GUARANTEES.length} guarantees across core and ${PLACEMENT_KINDS.length} placements: ` +
      `${tests} test citation(s) that run, ${jobs} CI job citation(s) that ${GATE_JOB} fails on, and ${gaps} gap(s), each naming its exit`,
  );
}

if (startedAsScript(import.meta)) main();
