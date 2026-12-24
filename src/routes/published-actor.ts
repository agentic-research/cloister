// SPDX-License-Identifier: AGPL-3.0-or-later
//
// published-actor — what the gateway publishes of itself: the actor its
// receipts name, in its discovery index (`/.well-known/interlace/index.json`),
// and the epochs a verifier finds their keys by, in that index and its CA
// bundle (`/interlace/ca-bundle`; RECEIPTS.md §2.2.1 steps 6-8, §2.3).
//
// A gateway that serves a run publishes the run's authority, which signs the
// run's receipts, read from the run's variables as the lease gate reads its
// trust from them (`runAuthority`), with its one epoch. Every other gateway
// publishes the actor its declaration names and the epochs TrustStore records
// (ADR-0042, amended 2026-12-24).

import type { Env } from "../types.ts";
import type { Gateway } from "../manifest/types.ts";
import { bindingText } from "../core-env.ts";
import { resolveActorFingerprint } from "./actor-fingerprint.ts";
import { ReceiptConfigError, runAuthority, type RunAuthority } from "./receipt-emitter.ts";
import { CaUnavailableError } from "../storage/ca-bundle-cache.ts";
import type { ActorCaBundleEntry } from "../storage/actor-ca-bundle.ts";
import { trustStoreStub } from "../trust-store.ts";
import { base64Encode, base64UrlEncode } from "../wire/base64.ts";
import { hexEncode } from "../wire/hex.ts";
import { logEvent } from "../obs/log.ts";

/** The actor a gateway publishes in its discovery index. */
export interface PublishedActor {
  /** `sha256:` and the hex of the SHA-256 of the actor's master public key. */
  readonly fingerprint: string;
  /** The master public key as published, in base64; empty when the declared binding is unset. */
  readonly masterPublicKey: string;
  /** The master key's algorithm. */
  readonly algorithm: string;
}

/** Where a verifier finds the key a receipt's epoch names (RECEIPTS.md §2.2.1 step 8). */
export interface ReceiptEpochs {
  /** Every epoch the gateway publishes, newest first. */
  list(): Promise<readonly ActorCaBundleEntry[]>;
  /** The entry at `epoch`, or null when the gateway publishes none there. */
  entry(epoch: number): Promise<ActorCaBundleEntry | null>;
}

/** What a gateway publishes of itself. */
export interface Publication {
  /** The actor, or null when the gateway publishes none, which turns discovery off. */
  readonly actor: PublishedActor | null;
  readonly epochs: ReceiptEpochs;
}

/**
 * What the gateway publishes of itself: in a run, the run's authority and its
 * epoch; otherwise the declared actor (`declaredActor`) and the epochs
 * TrustStore records. Throws what `runAuthority` throws for a run whose
 * variables do not name its authority, which `runMisconfigured` answers.
 */
export async function publication(manifest: Gateway, env: Env): Promise<Publication> {
  const run = await runAuthority(env);
  if (run !== null) return { actor: runActor(run), epochs: runEpochs(run) };
  return { actor: declaredActor(manifest, env), epochs: recordedEpochs(env) };
}

/** The epochs the gateway publishes, as `publication` reads them. */
export async function receiptEpochs(env: Env): Promise<ReceiptEpochs> {
  const run = await runAuthority(env);
  return run === null ? recordedEpochs(env) : runEpochs(run);
}

/**
 * The actor the gateway's declaration names: the fingerprint it declares, or
 * the one `INTERLACE_ACTOR_FP` gives where it declares none
 * (`resolveActorFingerprint`), the key its `pubkeyBinding` binds, as written,
 * and its algorithm. Null when neither gives a fingerprint.
 */
export function declaredActor(manifest: Gateway, env: Env): PublishedActor | null {
  const fingerprint = resolveActorFingerprint(manifest.actor.fingerprint, env);
  if (fingerprint === null) return null;
  return {
    fingerprint,
    masterPublicKey: bindingText(env, manifest.actor.pubkeyBinding) ?? "",
    algorithm: manifest.actor.algorithm,
  };
}

/** A run's authority as its gateway publishes it. Its master is an Ed25519 key (`devCa`). */
function runActor(run: RunAuthority): PublishedActor {
  return {
    fingerprint: `sha256:${hexEncode(run.actorFp)}`,
    masterPublicKey: base64Encode(run.master),
    algorithm: "ed25519",
  };
}

/**
 * A run's one epoch: its authority signs every receipt of the run at it, with
 * its master, from when the run made it, and the run ends before any other.
 * TrustStore's rows are not the run's: the store outlives the run, in the
 * checkout the run serves its gateway from.
 */
function runEpochs(run: RunAuthority): ReceiptEpochs {
  const entry: ActorCaBundleEntry = {
    epoch: run.epoch,
    signing_key_pubkey_b64u: base64UrlEncode(run.master),
    cert_der_b64u: null,
    issued_at_ms: run.issuedAtMs,
    retired_at_ms: null,
    status: "active",
    compromise_notice_b64u: null,
    external_anchor_uri: null,
  };
  return {
    list: async () => [entry],
    entry: async (epoch) => (epoch === entry.epoch ? entry : null),
  };
}

/** The epochs TrustStore records the gateway's own receipt keys at (ADR-0007, amended 2026-12-24). */
function recordedEpochs(env: Env): ReceiptEpochs {
  return {
    list: () => trustStoreStub(env).listCaBundleEpochs(),
    entry: (epoch) => trustStoreStub(env).getCaBundle(epoch),
  };
}

/**
 * The answer a publishing route gives when the gateway serves a run whose
 * variables do not name its authority (`runAuthority`): a 503, since what it
 * would publish is no actor's, logged under `target` with the error, which
 * names the setting and never its value. Any other error is thrown again.
 */
export function runMisconfigured(error: unknown, target: string): Response {
  if (!(error instanceof ReceiptConfigError || error instanceof CaUnavailableError)) throw error;
  logEvent("error", { target, op: "publish_actor", outcome: "run_misconfigured", err: error });
  return new Response(JSON.stringify({ error: "run_misconfigured" }), {
    status: 503,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
