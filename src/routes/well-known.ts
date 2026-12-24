/**
 * GET /.well-known/interlace/index.json — Interlace discovery doc
 * (ADR-0007). The body is synthesized at request time from the typed
 * manifest's `actor`, `policy`, and mcp-route capabilities. Manifest is
 * the single source of truth — capabilities flow from the gateway's
 * declaration (gateway/gateway.json), never hand-maintained alongside.
 *
 * Schema follows Interlace §4.1 (extended Cloudflare Agent Skills RFC).
 * The actor and its receipt epochs are what the gateway publishes of
 * itself (`publication`, `src/routes/published-actor.ts`): the declared
 * actor, with the key its fingerprint names, which the env binding named
 * in `actor.pubkeyBinding` holds, and the epochs TrustStore records; or,
 * in a run, the run's authority and its one epoch (ADR-0042, amended
 * 2026-12-24). Settings that name no actor answer 503 (`misconfigured`).
 *
 * A gateway that publishes no actor (no `actor.fingerprint` and no
 * `INTERLACE_ACTOR_FP`) opts out of Interlace discovery — the route
 * returns 404 in that case so peers fall back to out-of-band
 * configuration.
 */

import { claimMatcher, type EdgeRoute } from "../router.ts";
import { FIXED_MOUNTS } from "../manifest/route-claims.ts";
import type { Env } from "../types.ts";
import { misconfigured, publication, type Publication, type PublishedActor, type ReceiptEpochs } from "./published-actor.ts";
import { base64Encode } from "../wire/base64.ts";
import { logEvent } from "../obs/log.ts";
import { scopeOf } from "./lease-scope.ts";
import type {
  Backend,
  Gateway,
  InterlacePolicy,
  Route,
} from "../manifest/types.ts";
import type { ActorCaBundleEntry } from "../storage/actor-ca-bundle.ts";
import { backendTools } from "../manifest/spec.ts";

// ── Public route ──────────────────────────────────────────────────────────

export class WellKnownInterlaceRoute implements EdgeRoute {
  private readonly manifest: Gateway;
  private readonly answers = claimMatcher(FIXED_MOUNTS.wellKnownInterlace.claims);

  constructor(manifest: Gateway) {
    this.manifest = manifest;
  }

  match(request: Request): boolean {
    return this.answers(request);
  }

  async handle(_request: Request, env: Env): Promise<Response> {
    let published: Publication;
    try {
      published = await publication(this.manifest, env);
    } catch (error) {
      return misconfigured(error, "well_known");
    }
    if (published.actor === null) {
      return new Response("interlace discovery disabled", { status: 404 });
    }

    // Fetch the receipt epochs for the §2.3 epoch index. An unreachable
    // or empty TrustStore degrades to an empty array — the index still
    // emits the 0.2.0 shape so clients can rely on `epochs: []` as a
    // feature signal vs schema-missing.
    const epochs = await fetchEpochSummaries(published.epochs);
    const body = synthesize(this.manifest, published.actor, epochs);

    return new Response(JSON.stringify(body, null, 2), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        // The doc reflects build-time pinned identity + manifest-derived
        // capabilities — stable across the lifetime of a deploy. Long
        // browser cache + ETag for cheap revalidation.
        "cache-control": "public, max-age=300, must-revalidate",
        "etag":          weakEtag(body),
      },
    });
  }
}

// ── Body synthesis ────────────────────────────────────────────────────────

interface CapabilityDoc {
  readonly name:        string;
  readonly description: string;
  readonly scopes:      readonly string[];
}

interface EpochDoc {
  readonly epoch:                number;
  readonly pubkey:               string;       // base64url no-pad — matches storage's `signing_key_pubkey_b64u`
  readonly status:               "active" | "retired";
  readonly issued_at_ms:         number;
  readonly retired_at_ms:        number | null;
  readonly compromise_notice:    string | null; // §2.7 signed-notice blob (b64u opaque); null if none
  readonly external_anchor_uri?: string;        // omitted when null (no key noise)
}

interface InterlaceDoc {
  readonly version:      string;
  readonly actor: {
    readonly fingerprint:        string;
    readonly master_public_key:  string;  // base64 of the key's 32 bytes, or "" while no key is bound
    readonly algorithm:          string;
    readonly attestation_repo?:  string;
    readonly tunnel?: {
      readonly endpoint: string;
    };
  };
  readonly capabilities: readonly CapabilityDoc[];
  readonly policy: {
    readonly max_cert_lifetime_seconds: number;
    readonly require_interlock:        boolean;
    readonly min_algorithm:            string;
  };
  // ── Interlace 0.2.0 receipts (RECEIPTS.md §2.3) ─────────────────────────
  // The epoch index lets archival verifiers (V-archival) resolve
  // historical pubkeys when replaying receipts against retired epochs.
  // `current_epoch` is the entry with status='active'; null when no
  // active epoch is registered (e.g. fresh deploy with no key rotated
  // yet). `epochs[]` carries every archived entry, most-recent first.
  readonly current_epoch: number | null;
  readonly epochs:        readonly EpochDoc[];
}

/**
 * Build the discovery doc body. Pure function over (manifest, actor,
 * epochs) so tests don't need a Request or a live TrustStore. The
 * route handler reads what the gateway publishes (`publication`) and
 * passes the actor and the epochs in. The attestation repository and the
 * tunnel are where the gateway is deployed, which the manifest declares.
 */
export function synthesize(
  manifest: Gateway,
  actor: PublishedActor,
  epochs: readonly ActorCaBundleEntry[] = [],
): InterlaceDoc {
  const declared    = manifest.actor;
  const policy      = manifest.policy;

  const capabilities = manifest.routes.flatMap(routeCapabilities);

  const actorDoc: InterlaceDoc["actor"] = {
    fingerprint:       actor.fingerprint,
    master_public_key: actor.masterPublicKey === null ? "" : base64Encode(actor.masterPublicKey),
    algorithm:         actor.algorithm,
    ...(declared.attestationRepo ? { attestation_repo: declared.attestationRepo } : {}),
    ...(declared.tunnelEndpoint  ? { tunnel: { endpoint: declared.tunnelEndpoint } } : {}),
  };

  const epochDocs = epochs.map(toEpochDoc);
  const active    = epochDocs.find((e) => e.status === "active");

  return {
    version:        "0.2.0",
    actor:          actorDoc,
    capabilities,
    policy:         toPolicyDoc(policy),
    current_epoch:  active?.epoch ?? null,
    epochs:         epochDocs,
  };
}

function toEpochDoc(entry: ActorCaBundleEntry): EpochDoc {
  const base: EpochDoc = {
    epoch:              entry.epoch,
    pubkey:             entry.signing_key_pubkey_b64u,
    status:             entry.status,
    issued_at_ms:       entry.issued_at_ms,
    retired_at_ms:      entry.retired_at_ms,
    compromise_notice:  entry.compromise_notice_b64u,
  };
  return entry.external_anchor_uri
    ? { ...base, external_anchor_uri: entry.external_anchor_uri }
    : base;
}

function toPolicyDoc(p: InterlacePolicy): InterlaceDoc["policy"] {
  return {
    max_cert_lifetime_seconds: p.maxCertLifetimeSeconds,
    require_interlock:         p.requireInterlock,
    min_algorithm:             p.minAlgorithm,
  };
}

// ── Capability extraction ─────────────────────────────────────────────────

function routeCapabilities(route: Route): CapabilityDoc[] {
  if (!("mcp" in route.kind)) return [];
  return route.kind.mcp.backends.flatMap(backendCapabilities);
}

function backendCapabilities(backend: Backend): CapabilityDoc[] {
  return backendTools(backend).map((tool) => ({
    name:        tool.name,
    description: tool.description,
    scopes:      [scopeFor(tool.name)],
  }));
}

/**
 * The scope a lease needs to call a tool for every repository:
 * `tool:<name>:*` (interlace-spec 0.2.0-draft SCOPES.md §4). A call for one
 * repository needs `tool:<name>:<repository>`, which this one covers, so
 * the document names the coarsest scope that covers every call of the tool.
 */
function scopeFor(toolName: string): string {
  return scopeOf("tool", [toolName, undefined]).text;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function weakEtag(body: InterlaceDoc): string {
  // Cheap stable hash — fingerprint ⊕ capability count ⊕ current epoch
  // is plenty for cache validation; anything finer-grained would
  // require crypto.subtle (async, not great inside a synthesize+respond
  // path). Including current_epoch ensures a fresh ETag on key rotation.
  const epochTag = body.current_epoch ?? "none";
  return `W/"${body.actor.fingerprint}-${body.capabilities.length}-${epochTag}"`;
}

// ── TrustStore epoch fetch ────────────────────────────────────────────────

/**
 * Fetch the epochs the gateway publishes. Returns an empty array when
 * TrustStore cannot list them (binding missing, RPC throws, etc.) — the
 * index doc still emits the 0.2.0 shape with empty epochs[] so clients
 * can rely on the field's presence.
 */
async function fetchEpochSummaries(epochs: ReceiptEpochs): Promise<readonly ActorCaBundleEntry[]> {
  try {
    return await epochs.list();
  } catch (error) {
    // TrustStore unreachable — degrade gracefully. The 0.2.0 shape
    // still lands; downstream readers see epochs: [].
    logEvent("warn", { target: "well_known", op: "list_ca_bundle_epochs", outcome: "unavailable", err: error });
    return [];
  }
}
