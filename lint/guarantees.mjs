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
// What it checks is that each citation names a check that runs, not that the
// check is right. A test that checks the wrong thing passes here; review is
// what catches it, as ADR-0082 found of the injection tests. Nor does it read
// whether a merge waits for `ci-ok`: that is main's branch protection, a
// setting of the repository and not a file in it.
//
// Exit 0 clean, 1 on problems.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, matchesGlob, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parse as parseYaml } from "yaml";

import { PLACEMENT_KINDS } from "../cli/lib/cluster/connections.mjs";
import { discoverNodeTests } from "../cli/lib/dev/test-runner.mjs";
import { namedExits } from "./lib/citations.mjs";
import { parseScript } from "./lib/scripts.mjs";
import { listedTasks } from "./lib/task-list.mjs";
import { testsIn } from "./lib/test-registrations.mjs";
import { trackedFiles } from "./lib/tracked-files.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const GUARANTEES_ADR = "docs/adr/0081-cloister-is-a-core-drivers-and-features.md";
export const CI_WORKFLOW = ".github/workflows/ci.yml";
// The job docs/ARCHITECTURE.md names as "the one check to require": it fails
// unless each job it needs passed.
export const GATE_JOB = "ci-ok";
export const DEFAULT_BRANCH = "main";

const test = (file, title) => ({ test: file, title });
const ci = (job, task) => ({ job, task });
const gap = (text, exit) => ({ gap: text, exit });

// ── Gaps more than one cell shares ──────────────────────────────────────────

const EGRESS_EXIT =
  "cloister-1569a0 declares the hosts a bundle may reach, and ADR-0082's boundary, hooked per placement, is where " +
  "they would be held. Neither is built";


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
const STATE = "cli/test/cluster/state.test.mjs";
const WORKSPACE = "cli/test/cluster/workspace.test.mjs";
const NO_DEV_MODE = "lint/test/no-dev-mode.test.mjs";
const VALUES = "cli/test/facts/values.test.mjs";
const FAIL_ON = "cli/test/facts/fail-on.test.mjs";

const STATE_REFUSED = test(STATE, "a placement that does not give state refuses the declaration, by name");
const WORKSPACE_REFUSED = test(WORKSPACE, "a placement that does not give a workspace refuses the declaration, by name");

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
          test(IMAGE_PINS, "a lowered Kubernetes workload runs the lock's digest, and says whether its image is pinned"),
          ci("lowered-kind", "smoke:lowered-kind"),
          test(FAIL_ON, "--locked on a Kubernetes plan: an image by tag, which a locked run refuses, is contradicted, so --fail-on contradicted exits 3"),
        ],
      },
      knative: {
        checks: [
          test(LOCKED, "kubernetes and knative: every init and app container's image is read, from every workload kind"),
          ci("lowered-knative", "smoke:lowered-knative"),
          test("cli/test/facts/kubernetes-manifest.test.mjs", "--locked holds a Knative Service's image to the digest its bundle is pinned by, as a Deployment's"),
        ],
      },
      cloudRun: {
        checks: [
          test(VALUES, "an image is the same by digest, wherever each side's registry is, and another digest is another image"),
          test(VALUES, "the lock's pin is the bundle's digest"),
          test(VALUES, "--locked: a Cloud Run workload's image is evidenced only by the digest its bundle is pinned by, and any other is contradicted"),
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
      ],
      gaps: [
        gap(
          "A hypervisor-tier Worker keeps workerd's own outbound, and the gateway's is `internet` (config.capnp), so it " +
            "reaches any host, not only the channels its declaration grants. Inv 1 holds only cluster-tier Workers",
          EGRESS_EXIT,
        ),
      ],
    },
    placements: {
      microvm: {
        checks: [
          test(LAUNCH_PLAN, "buildLaunchPlan lowers the declared port to a §6 grant, and the locked artifact"),
          test(LAUNCH_PLAN, "a plan with a bridged connection carries connections and the §6 grant for the SAME path"),
        ],
      },
      compose: {
        checks: [
          test(EMIT_COMPOSE, "emitCompose: a connection over HTTP gets a network of its two ends, and everyone else a network alone"),
          test(EMIT_COMPOSE, "emitCompose: only a port declared `edge` is published, and on the host's loopback"),
          ci("compose-hold", "smoke:compose-hold"),
        ],
        gaps: [gap("Compose's networks are bridge networks, which a container leaves for any address", EGRESS_EXIT)],
      },
      kubernetes: {
        checks: [
          test(K8S, "cluster k8s: files, unchanged manifests, and the exact NetworkPolicy objects"),
          ci("lowered-kind", "smoke:lowered-kind"),
        ],
        gaps: [gap("The NetworkPolicies `cluster k8s` writes hold ingress only, so a pod's outbound traffic is not held", EGRESS_EXIT)],
      },
      knative: {
        checks: [
          test(LOWER, "the same bundle lowers to a Knative Service: dialled on 80, listening on its own port"),
          test(LOWER, "on Knative the placement's expose decides the visibility label"),
          ci("lowered-knative", "smoke:lowered-knative"),
        ],
        gaps: [
          gap(
            "Any pod in the cluster can call a Knative Service. Its requests arrive through Knative's ingress and " +
              "activator, so a NetworkPolicy cannot tell its callers apart, and an edge into it is strength `none` " +
              "(ADR-0070, amendment of 2026-11-18)",
            "ADR-0082's boundary authenticates a caller on ingress, which is what telling them apart needs",
          ),
          gap("Nothing holds a Knative Service's outbound traffic", EGRESS_EXIT),
        ],
      },
      cloudRun: {
        checks: [
          test("cli/test/facts/access-findings.test.mjs", "a public invoker row contradicts every private connection to that target"),
          test("cli/test/facts/resource-facts.test.mjs", "an edge the plan implies from a declared bundle, with no connection for it, is undeclared"),
        ],
        gaps: [gap("`inspect` does not read a Cloud Run workload's outbound traffic, and nothing holds it", EGRESS_EXIT)],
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
      kubernetes: { gaps: [BETWEEN_BUNDLES("on Kubernetes, which a NetworkPolicy admits by its pods' labels,")] },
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
      ],
    },
    placements: {
      microvm: {
        checks: [
          test(STATE, "a launch plan refuses a bundle that declares state, naming what it lacks"),
          test("cli/test/cluster/limits.test.mjs", "a launch plan refuses a limit JSON cannot carry exactly, naming the field"),
          test(LAUNCH_PLAN, "a bridged connection with no node-port reader is refused by name, never a guessed port"),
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
          STATE_REFUSED,
          WORKSPACE_REFUSED,
          test(K8S, "cluster k8s refuses expose = \"edge\" by name: publishing outside the cluster is not lowered yet"),
          test(K8S, "kubernetes ↔ kubernetes does not meet minStrength capability, naming both placements"),
        ],
      },
      knative: {
        checks: [
          STATE_REFUSED,
          WORKSPACE_REFUSED,
          test(K8S, "a knative edge that demands policy fails the BUILD by name"),
        ],
      },
      cloudRun: {
        checks: [STATE_REFUSED, WORKSPACE_REFUSED],
      },
    },
  },
]);

// ── What the gate runs ──────────────────────────────────────────────────────

/** The string list a property of an object literal holds, [] when it has none, or null when it is not one. */
function stringList(object, name) {
  const prop = object.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === name);
  if (prop === undefined) return [];
  const value = prop.initializer;
  if (!ts.isArrayLiteralExpression(value)) return null;
  const out = value.elements.map((e) => (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) ? e.text : null));
  return out.includes(null) ? null : out;
}

/**
 * vitest's `test.include` and `test.exclude`, read from vitest.config.ts with
 * TypeScript's parser. Lists written any other way are refused, not guessed at.
 */
export function vitestGlobs(root = ROOT) {
  const path = "vitest.config.ts";
  const source = parseScript(path, readFileSync(resolve(root, path), "utf8"));
  const exported = source.statements.find(ts.isExportAssignment)?.expression;
  const config = exported !== undefined && ts.isCallExpression(exported) ? exported.arguments[0] : exported;
  const testBlock = config !== undefined && ts.isObjectLiteralExpression(config)
    ? config.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === "test")?.initializer
    : undefined;
  if (testBlock === undefined || !ts.isObjectLiteralExpression(testBlock)) {
    throw new Error(`${path} exports no test object this rail can read`);
  }
  const include = stringList(testBlock, "include");
  const exclude = stringList(testBlock, "exclude");
  if (include === null || exclude === null || include.length === 0) {
    throw new Error(`${path}'s test.include and test.exclude are not lists of strings written out`);
  }
  return { include, exclude };
}

/**
 * Which runner the gate runs a test file with: "node" for a file the Node
 * runner discovers, "vitest" for one vitest.config.ts includes and does not
 * exclude, or null.
 */
export function gateRunners(root = ROOT, { node = discoverNodeTests(root), globs = vitestGlobs(root) } = {}) {
  const discovered = new Set(node);
  return (path) => {
    if (discovered.has(path)) return "node";
    if (globs.include.some((g) => matchesGlob(path, g)) && !globs.exclude.some((g) => matchesGlob(path, g))) return "vitest";
    return null;
  };
}

/** The CI workflow, as YAML 1.2 reads it (so its `on:` key is the string "on"). */
export function ciWorkflow(root = ROOT) {
  return parseYaml(readFileSync(resolve(root, CI_WORKFLOW), "utf8")) ?? {};
}

/**
 * Why the workflow may not run on every pull request into the default branch,
 * or null. Its `pull_request` trigger may name branches, one of them the
 * default branch, and filter on nothing else: a path, type or ignore filter
 * leaves some pull requests unchecked, and this rail does not read which.
 */
export function triggerProblem(workflow) {
  const on = workflow?.on;
  if (on === "pull_request" || (Array.isArray(on) && on.includes("pull_request"))) return null;
  if (on === null || typeof on !== "object" || Array.isArray(on) || !Object.hasOwn(on, "pull_request")) {
    return `${CI_WORKFLOW} does not run on pull_request, so a change is not checked before it merges`;
  }
  const pr = on.pull_request;
  if (pr === null) return null;
  if (typeof pr !== "object" || Array.isArray(pr)) return `${CI_WORKFLOW}'s pull_request trigger is not a mapping this rail reads`;
  const filters = Object.keys(pr).filter((key) => key !== "branches");
  if (filters.length > 0) {
    return `${CI_WORKFLOW} runs on a pull request only as its ${filters.join(", ")} filter allows, so not on every change`;
  }
  if (pr.branches !== undefined && !(Array.isArray(pr.branches) && pr.branches.includes(DEFAULT_BRANCH))) {
    return `${CI_WORKFLOW} runs on a pull request only into ${JSON.stringify(pr.branches)}, which does not name ${DEFAULT_BRANCH}`;
  }
  return null;
}

/** A job's `needs`, which GitHub reads as a list whether it is written as one or as a single name. */
function needsOf(job) {
  const needs = job?.needs;
  return needs === undefined ? [] : [].concat(needs);
}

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

/** The ADR numbers docs/adr/ holds, as `ADR-NNNN`. */
export function adrNumbers(root = ROOT) {
  return new Set(
    readdirSync(resolve(root, "docs/adr"))
      .map((name) => /^(\d{4})-.*\.md$/.exec(name)?.[1])
      .filter(Boolean)
      .map((n) => `ADR-${n}`),
  );
}

// ── The check ───────────────────────────────────────────────────────────────

/**
 * Every way the map breaks its rules, as one sentence each.
 *
 * @returns {{problems: string[], tests: number, jobs: number, gaps: number}}
 */
export function guaranteeProblems(root = ROOT, {
  guarantees = GUARANTEES,
  placements = PLACEMENT_KINDS,
  stated = adrGuarantees(root),
  tracked = new Set(trackedFiles(root)),
  runnerOf = gateRunners(root),
  workflow = ciWorkflow(root),
  tasks = listedTasks(root),
  adrs = adrNumbers(root),
  read = (file) => readFileSync(resolve(root, file), "utf8"),
} = {}) {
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

  const registered = new Map();
  const testsOf = (file) => {
    if (!registered.has(file)) registered.set(file, testsIn(file, read(file)));
    return registered.get(file);
  };
  const jobs = workflow.jobs ?? {};
  const gate = jobs[GATE_JOB];
  const counts = { tests: 0, jobs: 0, gaps: 0 };
  let triggerRead = false;

  const checkTest = ({ test: file, title }, at) => {
    counts.tests++;
    if (!tracked.has(file)) return problems.push(`${at} cites ${file}, which is not a tracked file`);
    if (runnerOf(file) === null) {
      return problems.push(`${at} cites ${file}, which no gate runs: the Node runner does not discover it, and vitest.config.ts does not include it`);
    }
    const matching = testsOf(file).filter((t) => t.title === title);
    if (matching.length === 0) return problems.push(`${at} cites ${JSON.stringify(title)} in ${file}, which registers no test of that title`);
    if (matching.length > 1) {
      return problems.push(`${at} cites ${JSON.stringify(title)} in ${file}, which registers ${matching.length} tests of that title, at lines ${matching.map((t) => t.line).join(", ")}`);
    }
    const [found] = matching;
    if (found.unrun !== null) {
      problems.push(`${at} cites ${JSON.stringify(title)} at ${file}:${found.line}, which may not run, or may end without failing: ${found.unrun}`);
    }
  };

  const checkJob = ({ job, task }, at) => {
    counts.jobs++;
    if (!triggerRead) {
      triggerRead = true;
      const trigger = triggerProblem(workflow);
      if (trigger !== null) problems.push(trigger);
      if (gate === undefined) problems.push(`${CI_WORKFLOW} declares no ${GATE_JOB} job, the one that fails when a job it needs fails`);
    }
    const declared = jobs[job];
    if (declared === undefined) return problems.push(`${at} cites CI job ${job}, which ${CI_WORKFLOW} does not declare`);
    if (declared.if !== undefined) problems.push(`${at} cites CI job ${job}, which runs only if ${JSON.stringify(declared.if)}`);
    if (declared["continue-on-error"] !== undefined) problems.push(`${at} cites CI job ${job}, which sets continue-on-error`);
    if (gate !== undefined && !needsOf(gate).includes(job)) {
      problems.push(`${at} cites CI job ${job}, which ${GATE_JOB} does not need, so ${GATE_JOB} passes when it fails`);
    }
    if (!tasks.has(task)) problems.push(`${at} cites task ${task}, which Task does not list`);
    const directory = workflow.defaults?.run?.["working-directory"] ?? declared.defaults?.run?.["working-directory"];
    if (directory !== undefined) problems.push(`${at} cites CI job ${job}, whose steps run from ${JSON.stringify(directory)}, not the root`);
    const steps = (declared.steps ?? []).filter((s) => typeof s?.run === "string" && s.run.trim() === `task ${task}`);
    if (steps.length === 0) {
      problems.push(`${at} cites CI job ${job} for task ${task}, and none of its steps runs exactly \`task ${task}\``);
    } else if (steps.every((s) => s.if !== undefined || s["continue-on-error"] !== undefined || s["working-directory"] !== undefined)) {
      problems.push(`${at} cites CI job ${job} for task ${task}, whose step runs only on a condition, may fail, or runs from another directory`);
    }
  };

  const checkEvidence = (evidence, at) => {
    if (evidence && typeof evidence.test === "string" && typeof evidence.title === "string") return checkTest(evidence, at);
    if (evidence && typeof evidence.job === "string" && typeof evidence.task === "string") return checkJob(evidence, at);
    problems.push(`${at} cites ${JSON.stringify(evidence)}, which is neither a test nor a CI job`);
  };

  const checkGap = (g, at) => {
    counts.gaps++;
    if (typeof g?.gap !== "string" || g.gap.trim() === "") problems.push(`${at} lists a gap that says nothing`);
    const exits = namedExits(typeof g?.exit === "string" ? g.exit : "");
    if (exits.length === 0) {
      problems.push(`${at} lists a gap whose exit names no work: a bead, an issue in a named repository (repo#N) or an ADR`);
    }
    for (const adr of exits.filter((e) => e.startsWith("ADR-"))) {
      if (!adrs.has(adr)) problems.push(`${at} lists a gap whose exit names ${adr}, which docs/adr/ does not hold`);
    }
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
