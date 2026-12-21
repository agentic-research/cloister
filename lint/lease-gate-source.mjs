// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:lease-gate-source — the ADR-0053 / cloister-220c9d single-source guard,
// and the first repeatable rail of the cloister-bd7210 fallback/empty-value
// audit.
//
// The lease-gate trust anchor `INTERLACE_ROOT_PUBKEY` decides whether auth
// is enforced. 220c9d consolidated that decision into ONE place: routes ask
// `resolveLeaseGate` / `leaseEnforced` / `gateAndVerify`, never the raw env var
// (five sites used to re-derive it inconsistently — the fragmentation the
// 5-whys traced). This lint makes that structural: it fails if any file of the
// gateway's code OUTSIDE the two legitimate homes reads INTERLACE_ROOT_PUBKEY,
// as TypeScript's checker finds the reads, catching a re-scattered gate check
// before it lands.
//
// Audit principle (cloister-bd7210): a security-relevant condition should have
// exactly one owner. This rail enforces that for the lease gate; extend the
// (var → allowlist) table as the audit centralizes more decisions.

import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { describeViolation, ownedReadViolations } from "./lib/env-locality.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// (binding that decides the gate) → (files allowed to read it directly).
// Every other file of the gateway's code must go through resolveLeaseGate /
// leaseEnforced / gateAndVerify (the gate) or resolveCABundle (the bundle).
export const OWNED = [
  {
    name: "INTERLACE_ROOT_PUBKEY",
    allow: [
      "src/routes/lease-gate.ts",        // resolveLeaseGate — the gate decision
      "src/storage/ca-bundle-source.ts", // resolveCABundle — the fail-closed bundle source
    ],
    fix:
      "resolve the gate via resolveLeaseGate/leaseEnforced (src/routes/lease-gate.ts) " +
      "or the bundle via resolveCABundle — never read the raw binding (ADR-0053).",
  },
];

/**
 * Each read of an owned binding outside its homes, each home that no longer
 * reads it, and each declaration that names it, in the checkout at `root`,
 * read by TypeScript's checker (lint/lib/env-locality.mjs).
 */
export function collectViolations(root = REPO_ROOT) {
  return ownedReadViolations(root, OWNED);
}

// ── CLI ──
if (startedAsScript(import.meta)) {
  const violations = collectViolations();
  if (violations.length > 0) {
    console.error("lint-lease-gate-source: FAIL — the lease-gate decision must have ONE home (ADR-0053):");
    for (const v of violations) {
      console.error(`  ✘ ${describeViolation(v)}`);
      console.error(`      → ${OWNED.find((o) => o.name === v.name).fix}`);
    }
    process.exit(1);
  }
  console.log("lint-lease-gate-source: OK — the lease gate has a single source of truth.");
}
