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
// (ADR-0042, amended 2026-12-24). The identity bridge publishes the declared
// actor (`declaredActor`), in a run too: the run's authority signs no token.

import type { Env } from "../types.ts";
import type { Gateway } from "../manifest/types.ts";
import { bindingText } from "../core-env.ts";
import { ActorConfigError, fingerprintFromPubkey, fingerprintOf, resolveActorFingerprint } from "./actor-fingerprint.ts";
import { ReceiptConfigError, runAuthority, type RunAuthority } from "./receipt-emitter.ts";
import { CaUnavailableError } from "../storage/ca-bundle-cache.ts";
import type { ActorCaBundleEntry } from "../storage/actor-ca-bundle.ts";
import { trustStoreStub } from "../trust-store.ts";
import { base64UrlEncode } from "../wire/base64.ts";
import { ed25519PublicKeyBytes } from "../wire/public-key.ts";
import { logEvent } from "../obs/log.ts";

/** An actor a gateway publishes, whose key each page writes in its own form. */
export interface PublishedActor {
  /** `sha256:` and the hex of the SHA-256 of the actor's master public key. */
  readonly fingerprint: string;
  /** The key the fingerprint names, an Ed25519 key's 32 bytes, or null while the declared binding holds none. */
  readonly masterPublicKey: Uint8Array | null;
  /** The master key's algorithm. */
  readonly algorithm: string;
}

/**
 * Where a verifier finds the key a receipt's epoch names (RECEIPTS.md §2.2.1
 * step 8). An empty list, or a null, says the gateway publishes none, so a
 * read that fails throws `EpochsUnavailableError`.
 */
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
 * TrustStore records. Throws what each throws for settings that name no
 * actor, which `unpublished` answers.
 */
export async function publication(manifest: Gateway, env: Env): Promise<Publication> {
  const run = await runAuthority(env);
  if (run !== null) return { actor: runActor(run), epochs: runEpochs(run) };
  return { actor: await declaredActor(manifest, env), epochs: recordedEpochs(env) };
}

/** The epochs the gateway publishes, as `publication` reads them. */
export async function receiptEpochs(env: Env): Promise<ReceiptEpochs> {
  const run = await runAuthority(env);
  return run === null ? recordedEpochs(env) : runEpochs(run);
}

/**
 * The actor the gateway's declaration names, or null when nothing gives its
 * fingerprint: the fingerprint it declares, or the one `INTERLACE_ACTOR_FP`
 * gives where it declares none (`resolveActorFingerprint`), the key its
 * `pubkeyBinding` binds, and its algorithm, which `checkGateway` holds to the
 * key's.
 *
 * The key is the one the fingerprint names: an actor is its master key, and
 * the fingerprint is that key's SHA-256 (RECEIPTS.md §2.1). Settings that
 * name no actor throw `ActorConfigError` (ADR-0007, amended 2026-12-24).
 */
export async function declaredActor(manifest: Gateway, env: Env): Promise<PublishedActor | null> {
  const fingerprint = resolveActorFingerprint(manifest.actor.fingerprint, env);
  if (fingerprint === null) return null;
  const text = bindingText(env, manifest.actor.pubkeyBinding);
  return {
    fingerprint,
    masterPublicKey: text === undefined ? null : await namedKey(text, manifest.actor.pubkeyBinding, fingerprint),
    algorithm: manifest.actor.algorithm,
  };
}

/** The key `text`, the value of `setting`, writes, held to `fingerprint`, which names it. */
async function namedKey(text: string, setting: string, fingerprint: string): Promise<Uint8Array> {
  let key: Uint8Array;
  try {
    key = ed25519PublicKeyBytes(text, setting);
  } catch (error) {
    if (error instanceof RangeError) throw new ActorConfigError(error.message);
    throw error;
  }
  const its = await fingerprintFromPubkey(key);
  if (its !== fingerprint) {
    throw new ActorConfigError(`${setting} is not the actor's key: its fingerprint is ${its}, and the actor's is ${fingerprint}`);
  }
  return key;
}

/** A run's authority as its gateway publishes it. Its master is an Ed25519 key (`devCa`). */
function runActor(run: RunAuthority): PublishedActor {
  return {
    fingerprint: fingerprintOf(run.actorFp),
    masterPublicKey: run.master,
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
  const read = async <T>(ask: () => Promise<T>): Promise<T> => {
    try {
      return await ask();
    } catch (error) {
      throw new EpochsUnavailableError("the trust store's epochs cannot be read", { cause: error });
    }
  };
  return {
    list: () => read(() => trustStoreStub(env).listCaBundleEpochs()),
    entry: (epoch) => read(() => trustStoreStub(env).getCaBundle(epoch)),
  };
}

/** The epochs a gateway records cannot be read. The cause is what asking its trust store threw. */
export class EpochsUnavailableError extends Error {
  override readonly name = "EpochsUnavailableError";
}

/**
 * The answer a publishing route gives when it cannot say what the gateway
 * publishes: a 503, not to be kept, logged under `target` with the error. The
 * settings name no actor, a run's (`runAuthority`) or the declared one's
 * (`declaredActor`), and the error names the setting; or the epochs cannot be
 * read (`recordedEpochs`). Any other error is thrown again.
 */
export function unpublished(error: unknown, target: string): Response {
  const outcome = unpublishedOutcome(error);
  if (outcome === null) throw error;
  logEvent("error", { target, op: "publish_actor", outcome, err: error });
  return new Response(JSON.stringify({ error: outcome }), {
    status: 503,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Why `error` leaves the gateway nothing to publish, as a log and an answer name it, or null when it does not say. */
function unpublishedOutcome(error: unknown): "run_misconfigured" | "actor_misconfigured" | "epochs_unavailable" | null {
  if (error instanceof ReceiptConfigError || error instanceof CaUnavailableError) return "run_misconfigured";
  if (error instanceof ActorConfigError) return "actor_misconfigured";
  return error instanceof EpochsUnavailableError ? "epochs_unavailable" : null;
}
