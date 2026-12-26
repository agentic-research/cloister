// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:trust-env-locality — cloister-21e42e rail. Generalizes the
// lint:lease-gate-source single-source pattern to the whole trust-secret env
// surface.
//
// The empty-value footgun (21e42e) — an empty config value silently disabling a
// trust check — hid because trust env vars were read in SCATTERED places
// (mcp.ts read env.INTERLACE_ROOT_PUBKEY directly, so `if (env.…)` empty→off was
// invisible). The structural fix is locality: each trust-secret env var is read
// in exactly ONE resolver, where its emptiness semantics are defined ONCE and
// are reviewable. A read anywhere else is how the next silent empty-default
// sneaks in — so this fails on it. The reads are the ones TypeScript's
// checker finds, whatever the value is called (lint/lib/env-locality.mjs).
//
// This is the defense-in-depth companion to the runtime fixes (the gate fails
// closed via ADR-0053; resolveCABundle / the vault KEK / the disclosure HMAC all
// fail closed on empty). Those make emptiness SAFE at each resolver; this rail
// keeps every trust-secret read INSIDE a resolver so a new one can't reintroduce
// the scatter. INTERLACE_ROOT_PUBKEY is owned by lint:lease-gate-source; this
// covers the rest. Extend OWNED when a new trust-secret binding lands, or a
// setting a trust decision rests on, as ALLOWED_ORIGINS is: which web pages the
// gateway serves.

import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { describeViolation, ownedReadViolations } from "./lib/env-locality.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// (trust-secret binding) → (files allowed to read it directly). A read in any
// other file of the gateway's code is a violation — route the value through
// the owning resolver instead.
export const OWNED = [
  { name: "VAULT_KEK_SOURCE",         allow: ["src/vault-store.ts"] },
  { name: "VAULT_KEK_TENANT_SCOPED",  allow: ["src/vault-store.ts"] },
  { name: "KEK_HELPER_TOKEN",         allow: ["src/vault-store.ts"] },
  { name: "DEV_VAULT_SEED",           allow: ["src/vault-store.ts"] },
  { name: "RECEIPT_SIGNING_KEY",      allow: ["src/routes/receipt-emitter.ts"] },
  { name: "RECEIPT_EPOCH",            allow: ["src/routes/receipt-emitter.ts"] },
  { name: "DEV_RECEIPT_SIGNER",       allow: ["src/routes/receipt-emitter.ts"] },
  { name: "DEV_RECEIPT_SIGNER_TOKEN", allow: ["src/routes/receipt-emitter.ts"] },
  { name: "DEV_CA_MASTER",            allow: ["src/storage/ca-bundle-source.ts", "src/routes/lease-gate.ts"] },
  { name: "DEV_CA_EPOCH",             allow: ["src/storage/ca-bundle-source.ts"] },
  { name: "DEV_CA_ISSUED_AT_MS",      allow: ["src/routes/receipt-emitter.ts"] },
  { name: "DEV_ALLOWED_SUBS",         allow: ["src/routes/vault-proxy-route.ts"] },
  { name: "DEV_PASSTHROUGH_SERVICES", allow: ["src/routes/vault-proxy-route.ts"] },
  { name: "INTERLACE_ACTOR_FP",       allow: ["src/routes/actor-fingerprint.ts"] },
  { name: "INTERLACE_DISCLOSURE_HMAC_KEY", allow: ["src/routes/disclosure.ts"] },
  { name: "ALLOWED_ORIGINS",          allow: ["src/routes/web-page.ts"] },
  { name: "ALLOWED_HOSTS",            allow: ["src/routes/gateway-names.ts"] },
  { name: "CLOISTER_NAMES",           allow: ["src/routes/gateway-names.ts"] },
];

/**
 * Each read of an owned binding outside its resolver, each resolver that no
 * longer reads it, and each declaration that names it, in the checkout at
 * `root`, read by TypeScript's checker (lint/lib/env-locality.mjs).
 */
export function collectViolations(root = REPO_ROOT) {
  return ownedReadViolations(root, OWNED);
}

// ── CLI ──
if (startedAsScript(import.meta)) {
  const violations = collectViolations();
  if (violations.length > 0) {
    console.error("lint-trust-env-locality: FAIL — a trust-secret binding is read outside its resolver (cloister-21e42e):");
    for (const v of violations) {
      console.error(`  ✘ ${describeViolation(v)}`);
      console.error(`      → route it through the resolver in ${v.allow.join(" / ")}; a scattered read is how an`);
      console.error(`        empty-value-means-off footgun hides (the emptiness semantics must live in one place).`);
    }
    process.exit(1);
  }
  console.log("lint-trust-env-locality: OK — every trust-secret binding is read only in its resolver.");
}
