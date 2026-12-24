// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Receipt emitter — wraps responses with the Interlace-Receipt header
// per RECEIPTS.md §2.1 / §2.6.
//
// Wired into the route layer ABOVE the actual handler. The emitter:
//
//   1. Captures the original Response object after the route handler
//      builds it.
//   2. Computes the canonical commitment over the request + response
//      surface.
//   3. Signs with the master Ed25519 key (env-direct or via notme).
//   4. Returns a NEW Response carrying the original body + an added
//      `Interlace-Receipt` header.
//
// Every answer is signed whole, whatever its media type: the edge writes no
// stream (ADR-0015, amended 2026-12-23), and RECEIPTS.md §2.4's stream chain
// is for an actor that streams.
//
// ## When does a receipt get emitted?
//
// Per §2.6:
//   - 2xx authenticated responses  → MUST emit
//   - 4xx / 5xx                   → MAY omit (no admission to commit to)
//   - unauthenticated /.well-known → MAY omit (no §13.2 stake)
//   - constant-time 404 (§9.4)    → MUST NOT emit (admission did not occur)
//
// The emitter's policy: emit on 200-299 IFF the receipt context is set
// (lease verified, peer fingerprint known, signer configured). Other
// status codes flow through unchanged. The routes that admit a request by a
// lease answer through `receiptedAnswer`, which supplies the context from the
// lease the gate verified (ADR-0007, amended 2026-12-23): every one but the
// vault's proxy, which says why it signs nothing yet.

import { boundText, type CoreEnv } from "../core-env.ts";
import {
  INTERLACE_RECEIPT_HEADER,
  buildHeadersCommittedBytes,
  makeReceiptSignerFromKeypair,
  type CommitmentSigner,
  type ReceiptSigner,
  sha256,
  signCommitmentToHeader,
  type ReceiptCommitment,
} from "../wire/receipts.ts";
import { base64Decode } from "../wire/base64.ts";
import { canonicalDecimalValue } from "../wire/decimal.ts";
import { devCa } from "../storage/ca-bundle-source.ts";
import {
  DelegatedReceiptSigner,
  delegatedReceiptSignerFrom,
  epochMoved,
  httpReceiptSigner,
} from "../wire/receipt-delegated-signer.ts";
import { bearerTokenProblem } from "../../vault/src/kek-source.ts";
import { logEvent } from "../obs/log.ts";
import { originsDigest, type OriginSet } from "../wire/origin.ts";
import type { ReceiptKeyLedger } from "../storage/actor-ca-bundle.ts";
import { fingerprintDigest, fingerprintOf, resolveActorFingerprint } from "./actor-fingerprint.ts";
import type { LeasePolicy, VerifiedLease } from "./lease-middleware.ts";

// One-shot guard so the "receipt emission disabled" signal (cloister-21e42e)
// logs once per isolate, not on every emission attempt.
let receiptEmissionDisabledLogged = false;

/**
 * What a route that admits a request by a lease, and signs its answer, reads
 * of the gateway's declaration (`Gateway`, `src/manifest/types.ts`): the
 * policy its lease check applies, and the fingerprint of the actor its
 * receipts name, "" where the declaration names none.
 */
export interface ReceiptingGateway {
  readonly policy: LeasePolicy;
  readonly actor: { readonly fingerprint: string };
}

/** Whom a route's receipts name, and where the gateway records the keys of its own that sign them (`receiptedAnswer`). */
export interface ReceiptIdentity extends Pick<ReceiptingGateway, "actor"> {
  readonly keys: ReceiptKeyLedger;
}

// ── Receipt context (built per-request) ───────────────────────────────────

/** What one receipt is made of: the request it answers, what signs it, and whom it names (`buildEmissionContext`). */
export interface ReceiptEmissionContext {
  /** The canonical request bytes the caller's lease signature verified over (`VerifiedLease.requestCanon`). */
  requestCanon: Uint8Array;
  /** The request nonce from the lease envelope (raw bytes). */
  nonce: Uint8Array;
  /** What signs the receipt: a key the gateway holds, or a signer it asks. */
  signer: CommitmentSigner;
  /**
   * The public key of the key the gateway holds, which it records at `epoch`
   * before it signs (`recordSigningKey`). Null for a signer it asks, whose
   * key is the signer's to publish.
   */
  ownKey: Uint8Array | null;
  /** The actor the receipt names: the 32 bytes of its fingerprint. */
  actorFp: Uint8Array;
  /** Actor epoch. */
  epoch: number;
  /**
   * Content-origin set for the response this receipt covers (ADR-0065 phase
   * 2b). Unioned by the caller from the `contentOrigin()` of whichever backends
   * served the call; empty when none declared one.
   *
   * The receipt commits to its DIGEST, computed here rather than passed in, so
   * no call site can supply a hash that does not match a set it also supplies —
   * the same received-not-derived shape the whole ADR exists to close, one layer
   * out.
   */
  origins?: OriginSet;
}

// ── Env-side context builder ──────────────────────────────────────────────

/**
 * Build a per-request emission context from request + env. Returns null
 * if the deployment isn't configured to emit receipts (no signing key
 * material) — caller treats null as "Phase 1, no receipt emitted."
 *
 * `requestCanon` is the canonical request bytes the caller's lease
 * signature verified over (`VerifiedLease.requestCanon`), so the
 * receipt's `request_hash` commits to the request the caller signed
 * (RECEIPTS.md §5); `nonce` is the lease's.
 *
 * The receipt names the actor the gateway publishes (RECEIPTS.md §2.1): a
 * run's authority in a run, and otherwise the one `declared`, the
 * declaration's `actor.fingerprint`, or `INTERLACE_ACTOR_FP` names, read as
 * the pages that publish it read it (`resolveActorFingerprint`). A gateway
 * that names none names the key it signs with, by its SHA-256, or the actor
 * its signer states (ADR-0007, amended 2026-12-24).
 */
export async function buildEmissionContext(args: {
  env:          CoreEnv;
  declared:     string;
  requestCanon: Uint8Array;
  nonce:        Uint8Array;
}): Promise<ReceiptEmissionContext | null> {
  // In a run, the run's signer and no other (ADR-0042, amended 2026-12-23).
  const run = runReceiptSigner(args.env);
  if (run !== null) {
    const authority = await readRunAuthority(args.env);
    const facts = await run.probe();
    if (facts === null) {
      // No other signer stands in: each signs as another authority than the
      // one the run's gateway trusts, whose receipts a peer that trusts the
      // run's authority refuses.
      logEvent("warn", { target: "receipt_emitter", op: "load_signer", outcome: "run_signer_unavailable" });
      return null;
    }
    if (fingerprintOf(facts.actorFp) !== fingerprintOf(authority.actorFp) || facts.epoch !== authority.epoch) {
      // The gateway publishes the run's authority as its actor (ADR-0042,
      // amended 2026-12-24), so it signs as no other: a receipt naming
      // another actor or epoch is one the gateway's own index disowns.
      logEvent("warn", { target: "receipt_emitter", op: "load_signer", outcome: "run_signer_not_the_run_authority" });
      return null;
    }
    return {
      requestCanon: args.requestCanon,
      nonce: args.nonce,
      signer: run,
      ownKey: null,
      actorFp: facts.actorFp,
      epoch: facts.epoch,
    };
  }

  // Delegation first: RECEIPT_SIGNING_KEY puts a master PRIVATE key in
  // cloister's env, which ADR-0010 rules out and which makes a second copy of
  // a trust root whose whole property is that it never leaves notme. When both
  // are configured the binding wins — an operator who wired the binding did
  // not mean to keep signing locally.
  const delegated = delegatedReceiptSignerFrom(args.env.NOTME_RECEIPTS);
  // probe(), not a shape check: workerd RPC stubs are Proxies that synthesize a
  // callable for any property name, so `typeof x.signReceipt === "function"` is
  // true for a fetch-only binding too. The only way to learn whether the far
  // side implements the entrypoint is to call it.
  //
  // actor_fp and epoch come from the AUTHORITY, not from local config: notme
  // rejects any commitment whose facts disagree with its own, so deriving them
  // here would reintroduce exactly the drift receiptFacts() exists to remove.
  // `actorFp` arrives already hashed for the same reason.
  const facts = delegated === null ? null : await delegated.probe();
  if (delegated !== null && facts !== null) {
    // A receipt that names another actor than the gateway publishes is one its
    // own index disowns. So a signer that states another signs nothing, and no
    // other key signs in its place.
    const actor = resolveActorFingerprint(args.declared, args.env);
    const stated = fingerprintOf(facts.actorFp);
    if (actor !== null && actor !== stated) {
      throw new ReceiptConfigError(
        `NOTME_RECEIPTS signs for another actor: it states ${stated}, and the gateway's actor is ${actor}`,
      );
    }
    return {
      requestCanon: args.requestCanon,
      nonce: args.nonce,
      signer: delegated,
      ownKey: null,
      actorFp: facts.actorFp,
      epoch: facts.epoch,
    };
  }
  if (delegated !== null) {
    // Bound but unusable — the operator wired NOTME_RECEIPTS and it does not
    // answer. Falling through to the env path silently would hide a
    // misconfigured trust root behind a working-looking deployment, which is
    // the §13.2 "silence is evidence" failure in miniature.
    logEvent("warn", {
      target: "receipt_emitter", op: "load_signer",
      outcome: "delegation_unavailable_falling_back",
    });
  }

  const signer = await loadReceiptSigner(args.env);
  if (signer === null) return null;
  const actor = resolveActorFingerprint(args.declared, args.env);
  return {
    requestCanon: args.requestCanon,
    nonce: args.nonce,
    signer,
    ownKey: signer.pubkey,
    actorFp: actor === null ? await sha256(signer.pubkey) : fingerprintDigest(actor),
    epoch: resolveEpoch(args.env),
  };
}

/**
 * Where the run's receipt signer listens, when the gateway serves a run
 * (ADR-0042, amended 2026-12-23): in dev mode, with `DEV_RECEIPT_SIGNER`
 * set. Undefined otherwise. This is the one test of whether the gateway
 * serves a run: its signer (`runReceiptSigner`) and the actor it publishes
 * (`runAuthority`) both take it from here.
 */
function runSignerOrigin(env: CoreEnv): string | undefined {
  return env.CLOISTER_MODE === "dev" ? boundText(env.DEV_RECEIPT_SIGNER) : undefined;
}

/**
 * The run's receipt signer, when the gateway serves a run (`runSignerOrigin`).
 * A run's gateway trusts the run's authority (`DEV_CA_MASTER`), and the run
 * serves that authority's signer on the host's loopback address, which this
 * asks by notme's contract over HTTP (`httpReceiptSigner`), authenticated by
 * the run's token, `DEV_RECEIPT_SIGNER_TOKEN`. Null outside a run, where
 * neither is read.
 *
 * The origin is read as the run writes it, `http://127.0.0.1:<port>`, as the
 * URL parser writes an origin, so the token is sent to the host's loopback
 * address alone; and the token as RFC 6750 §2.1 writes one
 * (`bearerTokenProblem`). Either set otherwise throws a `ReceiptConfigError`
 * that names the binding and repeats no value, as does a signer named with
 * no token.
 */
function runReceiptSigner(env: CoreEnv): DelegatedReceiptSigner | null {
  const origin = runSignerOrigin(env);
  if (origin === undefined) return null;
  if (!isLoopbackOrigin(origin)) {
    throw new ReceiptConfigError(
      "DEV_RECEIPT_SIGNER is set and is not an origin on the host's loopback address, " +
      "written http://127.0.0.1:<port> as a URL parser writes an origin",
    );
  }
  const token = env.DEV_RECEIPT_SIGNER_TOKEN;
  if (!token) {
    throw new ReceiptConfigError(
      "DEV_RECEIPT_SIGNER is set and DEV_RECEIPT_SIGNER_TOKEN, the token the run's signer authenticates the gateway by, is not",
    );
  }
  const problem = bearerTokenProblem(token);
  if (problem !== null) {
    throw new ReceiptConfigError(`DEV_RECEIPT_SIGNER_TOKEN is set and is not a bearer token: it ${problem}`);
  }
  return new DelegatedReceiptSigner(httpReceiptSigner(origin, token));
}

/** The run's authority, as its gateway publishes it (`runAuthority`). */
export interface RunAuthority {
  /** The master's raw Ed25519 public key, 32 bytes: `DEV_CA_MASTER`. */
  readonly master: Uint8Array;
  /** The actor fingerprint a receipt it signs carries: the SHA-256 of the master's key (RECEIPTS.md §2.1). */
  readonly actorFp: Uint8Array;
  /** The epoch its certificates and receipts carry: `DEV_CA_EPOCH`. */
  readonly epoch: number;
  /** When the run made it, in Unix milliseconds: `DEV_CA_ISSUED_AT_MS`. */
  readonly issuedAtMs: number;
}

/**
 * The run's authority, when the gateway serves a run (`runSignerOrigin`), and
 * null otherwise: the master the run's gateway trusts, read as the lease gate
 * reads it (`devCa`), the actor fingerprint and epoch a receipt it signs
 * carries, and when the run made it. A run's gateway publishes it as its
 * actor, with that one epoch, and signs as no other (ADR-0042, amended
 * 2026-12-24).
 *
 * In a run, a `DEV_CA_MASTER` that is not set, and a `DEV_CA_ISSUED_AT_MS`
 * that is not set or is not a canonical decimal (`canonicalDecimalValue`),
 * throw `ReceiptConfigError`; a malformed `DEV_CA_MASTER` or `DEV_CA_EPOCH`
 * throws `CaUnavailableError` (`devCa`). Each names the setting, never its
 * value.
 */
export async function runAuthority(env: CoreEnv): Promise<RunAuthority | null> {
  if (runSignerOrigin(env) === undefined) return null;
  // Awaited here, not returned: `readRunAuthority` refuses before its first
  // await, so its promise is rejected when it returns, and workerd reports a
  // rejected promise nothing handles by the next microtask as unhandled,
  // which a returned promise is until the caller's await adopts it.
  return await readRunAuthority(env);
}

/** The run's authority, read from the run's variables (`runAuthority`), for a gateway that serves a run. */
async function readRunAuthority(env: CoreEnv): Promise<RunAuthority> {
  const ca = devCa(env);
  if (ca === null) {
    throw new ReceiptConfigError(
      "DEV_RECEIPT_SIGNER is set and DEV_CA_MASTER, the master of the run's authority, is not",
    );
  }
  const issued = boundText(env.DEV_CA_ISSUED_AT_MS);
  if (issued === undefined) {
    throw new ReceiptConfigError(
      "DEV_RECEIPT_SIGNER is set and DEV_CA_ISSUED_AT_MS, when the run made its authority, is not",
    );
  }
  const issuedAtMs = canonicalDecimalValue(issued);
  if (issuedAtMs === null) {
    throw new ReceiptConfigError(
      "DEV_CA_ISSUED_AT_MS is set but is not a whole number written in decimal digits with no leading zero",
    );
  }
  return { master: ca.master, actorFp: await sha256(ca.master), epoch: ca.epoch, issuedAtMs };
}

/**
 * Whether `text` is an origin on the host's loopback address as the URL
 * parser writes one (WHATWG URL's "ASCII serialization of an origin"):
 * `http://127.0.0.1` and its port as the parser writes it (none for 80), and
 * nothing more, so no path, query, fragment, user or password, and no other
 * spelling of the address.
 */
function isLoopbackOrigin(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch (error) {
    // The URL parser refuses text that is no URL with a TypeError.
    if (error instanceof TypeError) return false;
    throw error;
  }
  return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.origin === text;
}

/**
 * A receipt setting the gateway signs nothing by: one that is set and is not a
 * value of its format, a key its ledger refuses, or a signer that states
 * another actor than the gateway publishes. Its message names the binding and
 * never the value, which for `RECEIPT_SIGNING_KEY` is a private key.
 * `receiptedAnswer` catches it, as it catches every failure to attach a
 * receipt, and logs it, so the response carries no receipt and the log says
 * which setting stopped it. A malformed value had been read as unset,
 * or as another value, which left a response with no receipt, or with a
 * fingerprint or epoch the operator did not write, and nothing said why
 * (cloister-21e42e).
 */
export class ReceiptConfigError extends Error {
  override readonly name = "ReceiptConfigError";
}

/**
 * Resolve the receipt signer from env bindings. Returns null when no
 * signing material is configured — Phase 1 deployments (§8.2) run
 * without receipt emission. Throws `ReceiptConfigError` when the key is set
 * and is not the base64 of an Ed25519 keypair: 64 bytes, a seed and then that
 * seed's public key.
 *
 * This is the LOCAL/Phase-1 path only. Production delegates to notme's
 * `ReceiptSigner` RPC entrypoint via `NOTME_RECEIPTS` — see
 * `buildEmissionContext`, which prefers it. Not a fetch to
 * `/internal/sign-receipt`: notme declined to build that, because an
 * `/internal/` prefix is publicly routable and a prefix is not an access
 * control. Per cloister-35ccf7.
 */
export async function loadReceiptSigner(env: CoreEnv): Promise<ReceiptSigner | null> {
  const raw = env.RECEIPT_SIGNING_KEY;
  if (!raw) {
    // cloister-21e42e: an empty RECEIPT_SIGNING_KEY disables receipt emission —
    // the §8.2 Phase-1 posture, and intended. But "empty value silently means
    // off" is exactly this audit's target: §13.2 "silence is evidence" breaks if
    // an operator can't tell "no receipts because Phase 1" from "no receipts
    // because the key went missing." Make the disabled state OBSERVABLE once per
    // isolate rather than a fully silent no-op. (Emptiness stays fail-SAFE here —
    // no receipt is a missing §13.2 stake, not an auth bypass — so we log, not throw.)
    if (!receiptEmissionDisabledLogged) {
      receiptEmissionDisabledLogged = true;
      logEvent("warn", { target: "receipt_emitter", op: "load_signer", outcome: "disabled_no_signing_key" });
    }
    return null;
  }
  let keypair: Uint8Array;
  try {
    keypair = base64Decode(raw);
  } catch (error) {
    throw new ReceiptConfigError("RECEIPT_SIGNING_KEY is set but is not base64", { cause: error });
  }
  try {
    return await makeReceiptSignerFromKeypair(keypair);
  } catch (error) {
    throw new ReceiptConfigError(
      "RECEIPT_SIGNING_KEY is set but is not an Ed25519 keypair: 64 bytes, a seed and then that seed's public key",
      { cause: error },
    );
  }
}

/**
 * The key epoch a receipt commits to (RECEIPTS.md §2.1, `epoch`, a uint):
 * `RECEIPT_EPOCH` read as the decimal digits of a whole number, or 1 when it
 * is unset. Throws `ReceiptConfigError` when it is set and is written any
 * other way: a sign, a point, an exponent, a leading zero, a space, other
 * text, or a number past `Number.MAX_SAFE_INTEGER`.
 */
function resolveEpoch(env: CoreEnv): number {
  const text = env.RECEIPT_EPOCH;
  if (!text) return 1;
  const epoch = canonicalDecimalValue(text);
  if (epoch === null) {
    throw new ReceiptConfigError("RECEIPT_EPOCH is set but is not a whole number written in decimal digits");
  }
  return epoch;
}

// ── Per-request emission ──────────────────────────────────────────────────

/**
 * Wrap a response with an `Interlace-Receipt` header.
 *
 * Behavior:
 *   - status outside 200..299 → return unchanged.
 *   - otherwise: read the body, hash it, sign, attach header, return
 *     a new Response with the body bytes already buffered in memory.
 *
 * The commitment's `timestamp_ms` is the clock as the commitment is built,
 * once the answer is whole: the time A signs (RECEIPTS.md §2.1). The time
 * the request was made is its ts, which the request's canonical bytes hold
 * and `request_hash` commits to, and a delegated signer holds the time to its
 * own clock, which this reading meets however long the answer took.
 *
 * It reads `response`'s body whether it returns or throws: signing can fail
 * after the read. A caller that answers with `response` when it throws passes
 * a copy (`response.clone()`), as `receiptedAnswer` does.
 *
 * Body buffering matters: workerd Response bodies are usually streams,
 * so to commit to `body_hash` we read the body once. For typical
 * cloister responses (JSON-RPC over POST /mcp) the bodies are small
 * (KB range), so buffering is cheap. A streamed answer would be read whole
 * here, and so would not stream: the edge writes none, and §2.1 signs every
 * answer it writes, whatever its media type.
 *
 * NB: the call MUST happen AFTER the original response is built;
 * callers should not pre-buffer.
 */
export async function attachReceipt(
  response: Response,
  ctx: ReceiptEmissionContext,
): Promise<Response> {
  if (!owesReceipt(response.status)) return response;

  // Read body bytes for hashing. workerd's Response stream is read-once.
  const bodyBuf = new Uint8Array(await response.arrayBuffer());
  const bodyHash = await sha256(bodyBuf);

  // Build the final outgoing header set BEFORE hashing — the receipt's
  // `headers_hash` (per §2.1) commits to the headers P actually
  // observes, which includes our ACE-Headers entry (the receipt itself
  // is not in HEADER_ALLOWLIST so we add it after).
  const outgoingHeaders = new Headers(response.headers);
  appendAccessControlExposeHeader(outgoingHeaders, INTERLACE_RECEIPT_HEADER);
  // The answer's length is a header P receives whether it is written here or
  // by the transport, which writes one for a body of known length. Written
  // here, as the length of the bytes signed, the map hashed is the map sent
  // (RECEIPTS.md §2.1, amended 2026-12-23). A 204 carries none (RFC 9110 §8.6).
  if (response.status === 204) outgoingHeaders.delete("content-length");
  else outgoingHeaders.set("content-length", String(bodyBuf.byteLength));

  const headersBytes = buildHeadersCommittedBytes(outgoingHeaders);
  const headersHash = await sha256(headersBytes);

  const requestHash = await sha256(ctx.requestCanon);

  // Digest computed HERE from the set, never accepted as a hash. See the field
  // doc: a call site that could pass a precomputed digest could pass one that
  // does not match its set.
  const originsHash = ctx.origins ? await originsDigest(ctx.origins) : null;

  const commitment: ReceiptCommitment = {
    nonce:       ctx.nonce,
    requestHash,
    status:      response.status,
    bodyHash,
    headersHash,
    timestampMs: Date.now(),
    actorFp:     ctx.actorFp,
    epoch:       ctx.epoch,
    // Omitted, not null, when there is nothing to claim — keeps the encoding
    // byte-identical to a pre-ADR-0065 receipt.
    ...(originsHash ? { originsHash } : {}),
  };

  const { headerValue } = await signCommitmentToHeader(commitment, ctx.signer);

  // Now stamp the receipt header on. Not in HEADER_ALLOWLIST so this
  // does NOT affect the headers_hash we just computed.
  const newHeaders = outgoingHeaders;
  newHeaders.set(INTERLACE_RECEIPT_HEADER, headerValue);

  return new Response(nullBodyStatus(response.status) ? null : bodyBuf, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

/**
 * Whether `status` is one the Fetch standard gives no body, a "null body
 * status" (101, 103, 204, 205 and 304): a Response of one is made with a null
 * body, and the standard's constructor refuses any other, an empty one too, as
 * Node's does. A 204 or a 205 owes a receipt, which commits to the empty body.
 */
function nullBodyStatus(status: number): boolean {
  return status === 101 || status === 103 || status === 204 || status === 205 || status === 304;
}

/**
 * Whether an answer of `status` owes a receipt (RECEIPTS.md §2.6): a 2xx
 * does, and a 4xx or 5xx may omit one, so none is signed.
 */
function owesReceipt(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * `response` with its Interlace-Receipt (RECEIPTS.md §2.1, §2.6), when the
 * gate admitted the request it answers with a lease. The routes that admit a
 * request by a lease answer through it: `/mcp`, the disclosure endpoint, the
 * registry's writes and the token endpoint (ADR-0007, amended 2026-12-23).
 * The vault's proxy
 * verifies a lease too and signs no answer yet: it streams the upstream's
 * answer back, which a receipt that commits to the body cannot ride in its
 * headers, and credential-isolation/v1 leaves what its header holds open.
 *
 * It returns `response` unchanged when no lease admitted the request, so the
 * gate is off (dev mode with no authority, ADR-0053: no peer, no §13.2
 * stake); when no signer is configured (`buildEmissionContext`, §8.2's
 * Phase 1); and for a status that owes none (`owesReceipt`), before it asks
 * a signer anything.
 *
 * The receipt names the actor the gateway publishes, `identity`'s
 * (`buildEmissionContext`). One the gateway signs with `RECEIPT_SIGNING_KEY`
 * names the epoch a verifier finds its key at, so the key is recorded there
 * first, in `identity`'s ledger (`recordSigningKey`), and a key the ledger
 * refuses signs nothing.
 *
 * A signer the gateway asks can move to another epoch between the facts it
 * states and the commitment it is sent, and it then refuses that commitment
 * (`epochMoved`). The receipt is made once more, from the start, since what
 * it says of the actor is inside the bytes signed: the signer's facts are read
 * again and held to what they were held to the first time.
 *
 * `attachReceipt` reads the body it signs, and signing can fail after that
 * read: a signer the gateway asks can refuse the commitment, and a receipt
 * setting can be malformed (`ReceiptConfigError`). So it reads a copy, and when it
 * fails the answer is `response`, whole and unsigned, and the failure is
 * logged under `target`, the route's name. Peers may ignore a receipt in
 * §8.2's phase; once they enforce (§8.3) they treat an unsigned 2xx as
 * failed, and whether the gateway answers 500 then is not decided here.
 * `origins` are the content origins the answer carries (ADR-0065).
 */
export async function receiptedAnswer(
  response: Response,
  env:      CoreEnv,
  identity: ReceiptIdentity,
  lease:    VerifiedLease | undefined,
  target:   string,
  origins:  OriginSet = [],
): Promise<Response> {
  if (lease === undefined || !owesReceipt(response.status)) return response;
  const signed = async (): Promise<Response> => {
    const ctx = await buildEmissionContext({
      env,
      declared:     identity.actor.fingerprint,
      requestCanon: lease.requestCanon,
      nonce:        lease.nonce,
    });
    if (ctx === null) return response;
    await recordSigningKey(identity.keys, ctx);
    return await attachReceipt(response.clone(), { ...ctx, origins });
  };
  try {
    try {
      return await signed();
    } catch (error) {
      if (!epochMoved(error)) throw error;
      return await signed();
    }
  } catch (error) {
    logEvent("warn", { target, op: "attach_receipt", outcome: "failed", err: error });
    return response;
  }
}

/**
 * Record the key `ctx`'s receipt is signed with at the epoch it names, before
 * it is signed (ADR-0007, amended 2026-12-24): a verifier finds the key by
 * that epoch, in the discovery index and the CA bundle (RECEIPTS.md §2.2.1
 * steps 7-8), and an auditor finds a retired epoch's the same way (§2.2.2,
 * §2.3). A key the ledger refuses, a second key at a recorded epoch among
 * them, is a configuration error, and signs nothing.
 *
 * Only the gateway's own key is recorded. The facts of a signer it asks, a
 * run's too, name an epoch and carry no key (`receiptFacts`): the key is the
 * signer's, and so is publishing it.
 */
async function recordSigningKey(keys: ReceiptKeyLedger, ctx: ReceiptEmissionContext): Promise<void> {
  if (ctx.ownKey === null) return;
  const recorded = await keys.record({ epoch: ctx.epoch, pubkey: ctx.ownKey });
  if (!recorded.recorded) {
    throw new ReceiptConfigError(
      `RECEIPT_SIGNING_KEY's key signs no receipt at epoch ${ctx.epoch} (RECEIPT_EPOCH): ${recorded.refusal}`,
    );
  }
}

/**
 * Append a header name to `Access-Control-Expose-Headers` if not already
 * present (case-insensitive). RFC mandates lowercase comparison.
 */
function appendAccessControlExposeHeader(headers: Headers, name: string): void {
  const cur = headers.get("access-control-expose-headers");
  if (!cur || cur.length === 0) {
    headers.set("access-control-expose-headers", name);
    return;
  }
  const existing = cur.split(/,\s*/).map((s) => s.toLowerCase());
  if (existing.includes(name.toLowerCase())) return;
  headers.set("access-control-expose-headers", `${cur}, ${name}`);
}
