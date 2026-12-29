// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lease-pipeline microbenchmark (cloister-747d98).
//
// EXCLUDED from `task lint` / `task test` — runs only via `task bench:lease`
// (which uses `vitest.bench.config.ts`).
//
// ── Why this isn't `performance.now()` per-step ───────────────────────
//
// workerd implements `performance.now()` with **1ms quantization** as
// a Spectre defense. Per-step costs in this pipeline are sub-millisecond
// (the wasm cert verify is the slowest single step and clocks ~100µs on
// M3), so per-step `performance.now()` deltas collapse to 0 or 1 ms with
// no signal in between.
//
// Workaround: time entire LOOPS of a step, then divide. With 1ms clock
// granularity and a 200ms-ish loop, mean-per-iteration is good to ~5µs
// — fine for this pipeline. We report mean only (no p99) for the
// per-step rows because a 1ms-quantized clock can't honestly produce a
// p99 tail at this scale. The full-pipeline row is p50/p99 because
// the whole pipeline is ~1ms and the quantization grain is matched.
//
// Methodology:
//   - Each step is benched in isolation by replaying just that primitive
//     N times around a single `performance.now()` start/stop, then
//     dividing the elapsed wall time by N.
//   - The DO-RPC step (the seen_nonces ledger and the lease counter, one
//     RPC: `verifyLeaseAndAdvanceChain`) is benched after a TrustStore
//     reset, with a fresh nonce each iteration.
//   - Full-pipeline timing is end-to-end (`verifyAndUpsertLease`) per
//     iteration. p50/p99 reported because we run N samples through a
//     1ms-grain clock — the distribution surfaces tail behavior even
//     if individual samples are quantized.

/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";

import {
  certFingerprint,
  parseAuthHeaders,
  verifyAndUpsertLease,
} from "../../src/routes/lease-middleware.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";
import { canonicalRequestBytes } from "../../src/wire/lease-envelope.ts";
import { meets, readScope } from "../../src/routes/lease-scope.ts";
import { requestNeed } from "../../src/routes/mcp.ts";
import {
  isCertEpochCurrent,
  type CABundle,
} from "../../src/storage/ca-bundle-cache.ts";
import { verifyCertChain } from "../../src/wire/signet-verify.ts";
import { testAuthority } from "../helpers/lease-cert.ts";
import { signedMcpRequest, GOLDEN_POLICY } from "../helpers/signed-request.ts";
import {
  EPHEMERAL_PUBKEY_B64,
  NOT_BEFORE,
  SAMPLE_BODY_JSON,
  SAMPLE_METHOD,
  SAMPLE_NONCE_B64,
  SAMPLE_SIG_B64,
  SAMPLE_TS_MS,
  SAMPLE_URL,
} from "../wire/fixtures/cert-chain.ts";

// Iteration counts. PER_STEP_N is per-step inner loop; PIPELINE_N is
// end-to-end iterations of the full orchestrator.
const PER_STEP_N = 500;
const PIPELINE_N = 200;
const WARMUP     = 20;

const HAPPY_NOW_MS = (NOT_BEFORE + 100) * 1000;
const SAMPLE_PARAMS = {
  name: "bead_create",
  arguments: { repo: "/repos/foo" },
} as const;
// The scope a certificate for the sample call carries: the tool, for the
// repository, so the scope step compares each component, as a narrow lease's
// does, rather than stopping at "*".
const SAMPLE_SCOPE = "tool:bead_create:/repos/foo";

// ── helpers ──────────────────────────────────────────────────────────

function b64uDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64StdDecode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function makeBundle(masterPubkeyB64Std: string): CABundle {
  return {
    epoch:    7,
    seqno:    1,
    keys:     { active: masterPubkeyB64Std },
    keyId:    "active",
    issuedAt: 1_700_000_050,
    signature: "",
  };
}

function happyHeaders(certB64: string): Record<string, string> {
  return {
    "authorization":  `Signet ${certB64}`,
    "x-signet-sig":   SAMPLE_SIG_B64,
    "x-signet-ts":    String(SAMPLE_TS_MS),
    "x-signet-nonce": SAMPLE_NONCE_B64,
  };
}
function makeReq(certB64: string): Request {
  return new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders(certB64) });
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

async function resetTrustStore(): Promise<void> {
  const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(stub, async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("DELETE FROM seen_nonces");
    sql.exec("DELETE FROM peer_lease_counters");
  });
}

// ── bench harness ────────────────────────────────────────────────────

interface StepResult {
  label: string;
  meanUs: number;
  totalMs: number;
  n: number;
}

async function benchStep(label: string, n: number, body: (i: number) => Promise<void> | void): Promise<StepResult> {
  // Warmup — uses negative indices so steps that use `i` as a uniqueness
  // suffix (DO RPC bench) don't collide with the measurement loop's keys.
  for (let i = 0; i < WARMUP; i++) await body(-1 - i);
  const t0 = performance.now();
  for (let i = 0; i < n; i++) await body(i);
  const elapsed = performance.now() - t0;
  return {
    label,
    meanUs: (elapsed / n) * 1000,
    totalMs: elapsed,
    n,
  };
}

describe("lease-pipeline bench (cloister-747d98)", () => {
  it(`measures each step in isolation (n=${PER_STEP_N}) and full pipeline (n=${PIPELINE_N})`, async () => {
    // A certificate for the sample call, from an authority made for the
    // bench: the golden certificates' scopes are none the gateway reads.
    const authority = await testAuthority();
    const certB64 = await authority.mint({ scope: SAMPLE_SCOPE });
    const bundle = makeBundle(authority.masterPubkeyB64Std);
    const certDer = b64uDecode(certB64);
    const masterPubkey = b64StdDecode(authority.masterPubkeyB64Std);
    const ephemeralPubkey = b64uDecode(EPHEMERAL_PUBKEY_B64);
    const sig = b64uDecode(SAMPLE_SIG_B64);
    const nonce = b64uDecode(SAMPLE_NONCE_B64);

    // Pre-build a canonical-bytes buffer so step-5 measures just the
    // crypto.subtle.verify cost, not bytes assembly (which is in step 7 of
    // the pipeline but accounted for separately if it ever matters).
    const canonical = canonicalRequestBytes(
      SAMPLE_METHOD, SAMPLE_URL, String(SAMPLE_TS_MS), nonce, new TextEncoder().encode(SAMPLE_BODY_JSON),
    );

    // Pre-import the Ed25519 verify key once. The lease middleware does
    // this per-request because the ephemeral pubkey is per-cert; we time
    // the importKey+verify together below to mirror that cost.

    const results: StepResult[] = [];

    // Step 1: header parse.
    results.push(await benchStep("Header parse", PER_STEP_N, () => {
      const req = makeReq(certB64);
      const r = parseAuthHeaders(req);
      if ("kind" in r) throw new Error("parse failed");
    }));

    // Step 2: clock-skew bound (trivial arithmetic; included for completeness).
    results.push(await benchStep("Clock-skew bound", PER_STEP_N, () => {
      const skew = Math.abs(HAPPY_NOW_MS - SAMPLE_TS_MS);
      if (skew > 60_000) throw new Error("skew");
    }));

    // Step 3: cert chain verify: the master's signature over the bytes as
    // sent (Web Crypto), then LLO's verifier (wasm32).
    results.push(await benchStep("Cert chain verify (Web Crypto, wasm32)", PER_STEP_N, async () => {
      const r = await verifyCertChain(certDer, masterPubkey);
      if (!r.ok) throw new Error("chain failed: " + r.reason);
    }));

    // Step 4: claims + epoch + validity (3 cheap checks).
    results.push(await benchStep("Claims + epoch + validity", PER_STEP_N, () => {
      const e = 7, nb = NOT_BEFORE, na = 2524607999;
      isCertEpochCurrent(e, bundle);
      const nowSec = Math.floor(HAPPY_NOW_MS / 1000);
      if (nowSec < nb || nowSec > na) throw new Error("window");
    }));

    // Step 5: request signature verify (Ed25519 importKey + verify).
    results.push(await benchStep("Request sig (Ed25519)", PER_STEP_N, async () => {
      const key = await crypto.subtle.importKey(
        "raw", ephemeralPubkey as BufferSource,
        { name: "Ed25519" }, false, ["verify"],
      );
      const ok = await crypto.subtle.verify(
        "Ed25519", key, sig as BufferSource, canonical as BufferSource,
      );
      if (!ok) throw new Error("sig invalid");
    }));

    // Step 6: scope match: what the call needs, the certificate's scope
    // read by the grammar, and whether it covers the need.
    results.push(await benchStep("Scope match", PER_STEP_N, () => {
      const need = requestNeed("tools/call", SAMPLE_PARAMS);
      const granted = readScope(SAMPLE_SCOPE);
      if (!granted.ok || !meets(granted.scope, need)) throw new Error("scope");
    }));

    // Step 7: cert fingerprint (sha256-hex of cert DER).
    results.push(await benchStep("Cert fingerprint (sha256)", PER_STEP_N, async () => {
      await certFingerprint(certDer);
    }));

    // Steps 8 + 9: the replay ledger and the lease counter, one TrustStore
    // RPC and one transaction (cloister-ee51b8), as production calls them.
    // Fresh-nonce rotation per iteration avoids replay rejection without
    // needing to wipe the table — the seen_nonces row count grows
    // monotonically across the loop, which mirrors steady-state production
    // (the cleanup sweep is amortized off the hot path).
    const trustStore = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    const certFp = await certFingerprint(certDer);

    await resetTrustStore();
    results.push(await benchStep("Replay ledger + lease counter (DO RPC)", PER_STEP_N, async (i) => {
      const result = await trustStore.verifyLeaseAndAdvanceChain({
        peerFp: "sha256:abc123def456", certFp, ephemeralPubkey: base64UrlEncode(ephemeralPubkey),
        nonce: `${SAMPLE_NONCE_B64}-${i}`, signedTs: HAPPY_NOW_MS, nowMs: HAPPY_NOW_MS,
      });
      if (result.replayed) throw new Error("not fresh");
    }));

    // Full pipeline — end-to-end per iteration; collect distribution.
    const pipelineSamples: number[] = [];
    for (let i = 0; i < WARMUP; i++) {
      await resetTrustStore();
      const signed = await signedMcpRequest({
        method: "tools/call", params: SAMPLE_PARAMS, tsMs: HAPPY_NOW_MS, certB64,
      });
      const r = await verifyAndUpsertLease({
        policy: GOLDEN_POLICY, req: signed.request, maxBytes: signed.body.byteLength,
        asks: { method: "tools/call", need: requestNeed("tools/call", SAMPLE_PARAMS) },
        env, bundle, nowMs: HAPPY_NOW_MS,
      });
      if (r.kind !== "pass") throw new Error(`warmup pipeline failed: ${JSON.stringify(r)}`);
    }
    for (let i = 0; i < PIPELINE_N; i++) {
      await resetTrustStore();
      const signed = await signedMcpRequest({
        method: "tools/call", params: SAMPLE_PARAMS, tsMs: HAPPY_NOW_MS, certB64,
      });
      const t0 = performance.now();
      const r = await verifyAndUpsertLease({
        policy: GOLDEN_POLICY, req: signed.request, maxBytes: signed.body.byteLength,
        asks: { method: "tools/call", need: requestNeed("tools/call", SAMPLE_PARAMS) },
        env, bundle, nowMs: HAPPY_NOW_MS,
      });
      pipelineSamples.push(performance.now() - t0);
      if (r.kind !== "pass") throw new Error(`measure pipeline failed: ${JSON.stringify(r)}`);
    }
    pipelineSamples.sort((a, b) => a - b);
    const pipP50 = percentile(pipelineSamples, 50);
    const pipP99 = percentile(pipelineSamples, 99);
    const pipMean = pipelineSamples.reduce((s, v) => s + v, 0) / pipelineSamples.length;

    // ── Emit markdown ────────────────────────────────────────────────
    const lines: string[] = [];
    lines.push("");
    lines.push("BENCH RESULTS - lease pipeline (cloister-747d98)");
    lines.push(`PER_STEP_N=${PER_STEP_N}, PIPELINE_N=${PIPELINE_N}, WARMUP=${WARMUP}`);
    lines.push("workerd via vitest cloudflarePool. performance.now() is 1ms-quantized in workerd;");
    lines.push("per-step mean computed as (elapsed_ms / N) so sub-ms steps still resolve.");
    lines.push("");
    lines.push("| Step | mean (us) | loop total (ms) | n |");
    lines.push("|---|---:|---:|---:|");
    for (const r of results) {
      lines.push(`| ${r.label} | ${r.meanUs.toFixed(1)} | ${r.totalMs.toFixed(0)} | ${r.n} |`);
    }
    const stepSum = results.reduce((s, r) => s + r.meanUs, 0);
    lines.push(`| **Sum of step means** | **${stepSum.toFixed(1)}** | — | — |`);
    lines.push("");
    lines.push("Full-pipeline timing (per-request, 1ms-quantized samples):");
    lines.push("");
    lines.push("| Metric | value (ms) |");
    lines.push("|---|---:|");
    lines.push(`| mean | ${pipMean.toFixed(3)} |`);
    lines.push(`| p50  | ${pipP50.toFixed(3)} |`);
    lines.push(`| p99  | ${pipP99.toFixed(3)} |`);
    lines.push(`| min  | ${pipelineSamples[0]!.toFixed(3)} |`);
    lines.push(`| max  | ${pipelineSamples[pipelineSamples.length - 1]!.toFixed(3)} |`);
    lines.push("");
    // eslint-disable-next-line no-console
    console.log(lines.join("\n"));
  }, 120_000);
});
