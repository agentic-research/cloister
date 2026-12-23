#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/timing-invariants.mjs — the timing constants security rests on
// (cloister-7ea4c4).
//
// Each invariant here follows from what a check defends, and none is a margin
// chosen by taste. Drift in one is silent: nothing logs a replay the ledger no
// longer remembers, or a bundle older than the authority would serve.
//
// 1. A nonce stays in the ledger for at least twice the skew bound. The lease
//    pipeline admits an envelope while its `ts` is within MAX_CLOCK_SKEW_MS of
//    the server clock (step 1b, src/routes/lease-middleware.ts), and the
//    ledger records a nonce at the clock that admitted it
//    (src/storage/seen-nonces.ts). A replay passes step 1b no later than `ts`
//    plus the bound, which on one clock is at most twice the bound after the
//    nonce was admitted, so a nonce deleted sooner lets the replay through:
//    SEEN_NONCES_RETENTION_MS >= 2 * MAX_CLOCK_SKEW_MS. A certificate's
//    lifetime bounds a replay too, since its validity is read at the server
//    clock (step 5), but the skew bound holds whatever lifetime a certificate
//    is issued with, so no lifetime is read here. What the retention keeps
//    beyond twice the bound covers the disagreement between the clocks
//    involved, which nothing here bounds, so it is not held.
//
// 2. The gateway reads a CA bundle's age as notme does. A bundle states no
//    validity of its own, so the gateway writes notme's maximum age again
//    (BUNDLE_MAX_AGE_MS, src/storage/ca-bundle-cache.ts; ADR-0007, amended
//    2026-12-23). It is held to the value RECORDED says notme declares, and
//    the record is held to notme's file wherever a notme checkout's history
//    reaches the commit it was observed at (lib/recorded-checkout.mjs). The
//    file is parsed, never run (lib/numeric-constant.mjs). Where no checkout
//    reaches the record, that half is UNKNOWN, never satisfied.
//
// cloister's constants are imported from the modules that declare them, so
// the rail reads the values the gateway runs with, however they are written.
//
// Usage:
//   node lint/timing-invariants.mjs
//   NOTME_REPO=/path/to/notme node lint/timing-invariants.mjs
//
// Exit codes:
//   0 — every invariant holds (a half no checkout observed is reported UNKNOWN)
//   1 — an invariant is violated, or notme's file contradicts the record
//   2 — toolchain error (git failed reading a checkout)

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { BUNDLE_MAX_AGE_MS } from "../src/storage/ca-bundle-cache.ts";
import { SEEN_NONCES_RETENTION_MS } from "../src/storage/seen-nonces.ts";
import { MAX_CLOCK_SKEW_MS } from "../src/wire/lease-envelope.ts";
import { ConstantReadError, numericConstant } from "./lib/numeric-constant.mjs";
import { CheckoutReadError, filesAtRecordedCommit, locateCheckout } from "./lib/recorded-checkout.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** cloister's constants, as the gateway's modules declare them. */
export const CLOISTER = { MAX_CLOCK_SKEW_MS, SEEN_NONCES_RETENTION_MS, BUNDLE_MAX_AGE_MS };

/**
 * notme's maximum bundle age, as observed in its source: the constant, the
 * file that declares it, and the commit it was read at. Change it in the same
 * commit as BUNDLE_MAX_AGE_MS, once notme's changes.
 */
export const RECORDED = {
  repo: "notme",
  commit: "4d84b70302180a3809a31e09811d6e82de0e31ae",
  observedAt: "2026-12-23",
  path: "worker/src/revocation.ts",
  name: "BUNDLE_MAX_AGE_MS",
  value: 300_000,
};

/**
 * The invariants violated by `cloister`'s constants, and by what the notme
 * checkout said of the record (`notme`, as `notmeResult` returns it).
 *
 * @param {typeof CLOISTER} cloister
 * @param {{ verdict: string, problems: string[] }} notme
 * @param {typeof RECORDED} [record]
 * @returns {string[]}
 */
export function timingProblems(cloister, notme, record = RECORDED) {
  const problems = [];
  const twice = 2 * cloister.MAX_CLOCK_SKEW_MS;
  if (!(cloister.SEEN_NONCES_RETENTION_MS >= twice)) {
    problems.push(
      `SEEN_NONCES_RETENTION_MS is ${cloister.SEEN_NONCES_RETENTION_MS} ms, less than twice MAX_CLOCK_SKEW_MS ` +
        `(${twice} ms): a replay passes the skew bound up to twice the bound after its nonce was admitted`,
    );
  }
  if (cloister.BUNDLE_MAX_AGE_MS !== record.value) {
    problems.push(
      `BUNDLE_MAX_AGE_MS is ${cloister.BUNDLE_MAX_AGE_MS} ms, and ${record.repo}'s ${record.name}, ` +
        `recorded at ${record.commit.slice(0, 7)}, is ${record.value} ms`,
    );
  }
  return [...problems, ...notme.problems];
}

/**
 * What the notme checkout at `root` says of `record`: its file at the
 * recorded path is read from the commit checked out there, when that commit
 * descends from the recorded one, and its constant read by its syntax.
 *
 * @param {string} root
 * @param {{ record?: typeof RECORDED, env?: Record<string, string | undefined> }} [options]
 * @returns {{ verdict: "unknown", why: string, problems: [] } | { verdict: "satisfied" | "violated", at: string, problems: string[] }}
 */
export function notmeResult(root, { record = RECORDED, env = process.env } = {}) {
  const read = filesAtRecordedCommit(root, { repo: record.repo, commit: record.commit, paths: [record.path], env });
  if (!read.reached) return { verdict: "unknown", why: read.why, problems: [] };
  const file = read.files.get(record.path);
  if ("problem" in file) return { verdict: "violated", at: read.at, problems: [file.problem] };
  const at = read.at.slice(0, 7);
  const descent = `${at}, which descends from ${record.commit.slice(0, 7)}`;
  let value;
  try {
    value = numericConstant(file.text, { name: record.name, fileName: record.path });
  } catch (error) {
    if (!(error instanceof ConstantReadError)) throw error;
    return {
      verdict: "violated",
      at: read.at,
      problems: [`${record.repo}'s ${record.name} cannot be read at ${descent}: ${error.message}`],
    };
  }
  if (value !== record.value) {
    return {
      verdict: "violated",
      at: read.at,
      problems: [`${record.repo}'s ${record.name} is ${value} ms at ${descent}, and the record says ${record.value} ms`],
    };
  }
  return { verdict: "satisfied", at: read.at, problems: [] };
}

/**
 * The notme checkout to read: the one `NOTME_REPO` names, else the one beside
 * this repository.
 */
export function locateNotme({ env = process.env, repoRoot = REPO_ROOT } = {}) {
  return locateCheckout({ name: "notme", variable: "NOTME_REPO", env, repoRoot });
}

function main() {
  let notme;
  try {
    const checkout = locateNotme();
    notme = checkout.root === null ? { verdict: "unknown", why: checkout.why, problems: [] } : notmeResult(checkout.root);
  } catch (error) {
    if (error instanceof CheckoutReadError) {
      console.error(`lint-timing-invariants: ${error.message}`);
      return 2;
    }
    throw error;
  }

  const problems = timingProblems(CLOISTER, notme);
  if (problems.length > 0) {
    console.error(`\n✗ lint-timing-invariants: ${problems.length} invariant(s) violated\n`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error("");
    console.error("Each invariant follows from what a check defends: this file's header says");
    console.error("how. Change a constant with the record it is held to, and say why in");
    console.error("ADR-0007 and the threat model (§5, §6.2).");
    return 1;
  }

  const mark = notme.verdict === "satisfied" ? `verified at ${notme.at.slice(0, 7)}` : `UNKNOWN — ${notme.why}`;
  console.log("lint-timing-invariants: clean ✓");
  console.log(
    `  SEEN_NONCES_RETENTION_MS = ${CLOISTER.SEEN_NONCES_RETENTION_MS} ms, at least twice MAX_CLOCK_SKEW_MS = ${CLOISTER.MAX_CLOCK_SKEW_MS} ms`,
  );
  console.log(
    `  BUNDLE_MAX_AGE_MS = ${CLOISTER.BUNDLE_MAX_AGE_MS} ms, notme's as recorded ${RECORDED.observedAt} at ${RECORDED.commit.slice(0, 7)} — ${mark}`,
  );
  if (notme.verdict === "unknown") {
    console.log("");
    console.log("  notme was not observed, so its half is UNKNOWN, never satisfied.");
    console.log("  Set NOTME_REPO=/path/to/notme to check it.");
  }
  return 0;
}

if (startedAsScript(import.meta)) {
  process.exit(main());
}
