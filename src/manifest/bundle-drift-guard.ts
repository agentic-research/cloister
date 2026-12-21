// src/manifest/bundle-drift-guard.ts
//
// Compile-time drift gate between the two parallel definitions of the
// cluster's types:
//
//   1. src/manifest/cluster-types.ts (hand-maintained, JSDoc-rich)
//   2. src/generated/cluster.zod.ts  (schema-bridge codegen from
//                                     manifest/cluster.capnp)
//
// cluster.zod.ts is the authoritative type at runtime (it gates TOML parse via
// ClusterSchema) while cluster-types.ts holds the JSDoc that explains each
// field's intent. Drift between the two = silent broken assumptions in
// downstream callers (toml-to-cluster.mjs, the emit-* pipelines) that import
// one or the other.
//
// `task lint`'s tsc pass evaluates two checks, readonly-ness included:
//
//   - a Bundle, and each of its kinds, is the same type in both files;
//   - every Cluster the schema parses is one the hand types describe. This one
//     is held one way: the hand types are looser in places (an input's
//     `tenancy` is optional there, where the schema always fills it), and the
//     code they type reads what the schema parsed. A Cluster holds every
//     other type of the two, so a union member the hand side lacks fails here,
//     as the hand `RouteKind` without the schema's `tenantDispatch` did.
//
// lint/test/type-duplication.test.mjs compares the field names the two
// Cluster types hold, at every depth, the ones this file holds one way
// included, and those of the types the two files name differently.
//
// Until schema-bridge learns to carry capnp `# comments` through as
// JSDoc (ley-line-open-d554a0), this file is the seam that fails
// fast under `task lint`'s tsc pass if either definition drifts.
//
// Per cloister-204ac9. Zero runtime cost: nothing imports this file, and
// nothing in it runs.

import type {
  Cluster as HandMaintainedCluster,
  Bundle as HandMaintainedBundle,
  WorkerdBundle as HandMaintainedWorkerdBundle,
  ExternalBundle as HandMaintainedExternalBundle,
} from "./cluster-types.ts";
import type {
  Cluster as GeneratedCluster,
  Bundle as GeneratedBundle,
  WorkerdBundle as GeneratedWorkerdBundle,
  ExternalBundle as GeneratedExternalBundle,
} from "../generated/cluster.zod.ts";

// Standard structural-equality trick: two types are equal iff each is
// assignable to the other. The `[T] extends [U]` form preserves
// distributivity-vs-tuple semantics for union types (Bundle.kind has
// a union; without the tuple wrap, distributive conditionals could
// mask drift on individual variants).
type AssertEqual<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : { error: "B is not assignable to A"; missing: Exclude<keyof A, keyof B> }
  : { error: "A is not assignable to B"; missing: Exclude<keyof B, keyof A> };

// If either definition gains/loses a field, the corresponding line
// below stops resolving to `true` and tsc fails with a structural
// error pointing at the drift.
export type _BundleDriftCheck = AssertEqual<HandMaintainedBundle, GeneratedBundle>;
export type _WorkerdBundleDriftCheck = AssertEqual<HandMaintainedWorkerdBundle, GeneratedWorkerdBundle>;
export type _ExternalBundleDriftCheck = AssertEqual<HandMaintainedExternalBundle, GeneratedExternalBundle>;

// The three sentinels force tsc to actually evaluate the conditionals.
// Without these, the type aliases above would be lazy.
const _bundle: _BundleDriftCheck = true;
const _workerd: _WorkerdBundleDriftCheck = true;
const _external: _ExternalBundleDriftCheck = true;
void _bundle;
void _workerd;
void _external;

// Every Cluster the schema parses is one the hand types describe. Written as
// a function the return type checks, so tsc names the field where the two
// part rather than a sentinel's mismatch.
const _parsedIsDeclared = (parsed: GeneratedCluster): HandMaintainedCluster => parsed;
void _parsedIsDeclared;
