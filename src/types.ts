import type { CoreEnv } from "./core-env.ts";
import type { TrustStore } from "./trust-store.ts";
import type { CredentialVault } from "./vault-store.ts";

// JSON-RPC 2.0 wire types — `id` is string | number | null per spec §4.
// `null` is JSON-RPC's id for an answer to a request whose own it cannot read
// (§5), and SHOULD be rejected as a request id. MCP's 2026-07-28 schema has no
// null id: a RequestId is a string or an integer, and an error response may
// leave its `id` out, as the edge answers such a request on that revision
// (`answerId`, src/routes/mcp.ts).
export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
  id: JsonRpcId;
}

/** A JSON-RPC 2.0 notification (§4.1): a request with no `id` member, which no answer is written to. */
export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  /** The id of the request answered, left out of an error to a request that has none the edge can read, on the sessionless revision. */
  id?: JsonRpcId;
}

export function okResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

/** A JSON-RPC error answer. An `id` or a `data` that is undefined is not written. */
export function errResponse(id: JsonRpcId | undefined, code: number, message: string, data?: unknown): JsonRpcResponse {
  const error = data === undefined ? { code, message } : { code, message, data };
  return id === undefined ? { jsonrpc: "2.0", error } : { jsonrpc: "2.0", id, error };
}

/**
 * A tool as the gateway lists it: the members of MCP's Tool it writes. A
 * declared tool has its name, description and input schema; a tool an
 * upstream lists has those, and its title and output schema, as the upstream
 * lists them (`listedTool`, src/manifest/backends/mcp-proxy.ts; ADR-0006,
 * amended 2026-12-23).
 */
export interface McpTool {
  name: string;
  /** A name for people to read, which a client shows in place of `name`. */
  title?: string;
  description?: string;
  /** A JSON Schema of the tool's arguments, whose root is an object's, as a tool's arguments are. */
  inputSchema: { type: "object"; [member: string]: unknown };
  /** A JSON Schema the `structuredContent` of the tool's results conforms to. */
  outputSchema?: Record<string, unknown>;
}

// Bead model — matches rosary's Bead struct
export type BeadState = "open" | "in_progress" | "done" | "blocked";
export type BeadPriority = 0 | 1 | 2 | 3 | 4; // 0=none, 1=low, 2=medium, 3=high, 4=urgent

export interface Bead {
  id: string;
  title: string;
  description: string;
  state: BeadState;
  priority: BeadPriority;
  labels: string[];
  created_at: string;
  updated_at: string;
  created_by?: string;
  repo: string;
  notes?: string; // JSON blob for provenance / extras
  /**
   * sha256-hex digest of the canonical `bead/v1` bytes for the row, as
   * computed by the cross-DO bead_create orchestrator (cloister-492c08).
   * Links a bead row to its BlobStore entry + its TrustStore
   * peer_attestations row. NULL for rows created before the orchestrator
   * landed; the disclosure endpoint flags those as "legacy" since they
   * predate the attestation regime.
   */
  content_hash?: string;
}

// Env bindings — matches wrangler.toml. What core reads (its configuration and
// the endpoints it calls) is declared once, in CoreEnv (src/core-env.ts,
// ADR-0081). Env adds what the gateway and its features read, and the Durable
// Object namespaces through which this driver hosts core's trust store and vault.
export interface Env extends CoreEnv {
  // Durable Objects
  // BeadStore is bundle-layer (per-repo, idFromName(repo)). Holds work-item
  // state — beads + comments. See src/beads.ts.
  BEAD_STORE: DurableObjectNamespace;
  // TrustStore is hypervisor-layer (singleton per cluster). Holds trust
  // state — peer_lease_counters today, peer_attestations + vault planned.
  // Per ADR-0011 + the 2026-05-09 review. See src/trust-store.ts. Typed by
  // its class, so a stub's methods are the class's own: `trustStoreStub`
  // there reaches the singleton.
  TRUST_STORE: DurableObjectNamespace<TrustStore>;
  // BlobStore is hypervisor-layer (singleton per cluster). Content-
  // addressed substrate per ADR-0003 phase 1. Cross-DO writes
  // (BeadStore + TrustStore) reference the same blobs by digest;
  // idempotent puts make the multi-step handoff recoverable per
  // ADR-0012. See src/blob-store.ts. Its class is a feature's, which this
  // driver does not import (lint/layers.mjs), so the stub is typed where
  // the class is: `blobStoreStub` there.
  BLOB_STORE: DurableObjectNamespace;
  // CredentialVault is hypervisor-layer (singleton per cluster).
  // Per-cluster credential vault — envelope-encrypted credentials,
  // per-service allowedSubs glob enforcement, plaintext-stays-in-DO
  // proxying. Per ADR-0010 (architectural frame) + ADR-0013
  // (enforcement model: V8-isolate + service-binding-as-syscall).
  // Identity propagation from in-cluster bundles to vault is
  // unresolved until the first workerd-bundle Worker ships — see
  // src/vault-store.ts header comment for the open options. Typed by its
  // class, so a stub's methods are the class's own.
  VAULT_STORE?: DurableObjectNamespace<CredentialVault>;

  // The gateway's declaration and the digests the workerd entry compares
  // when it starts (src/gateway.ts, ADR-0090 §2, §6). `cloister cluster
  // generate` writes all three into gateway/config.capnp, so they are
  // workerd-only: the Cloudflare entry imports gateway/gateway.json, built
  // into the Worker with its code, and reads none of them.
  /** gateway/gateway.json, embedded as a `json` binding: the value workerd parses from it. */
  CLOISTER_GATEWAY?: unknown;
  /** The digest of the template the config was rendered from (config.capnp, `sha256:<hex>`). */
  CLOISTER_TEMPLATE_RENDERED?: string;
  /** The digest of the template the image's code was built from, read from its code.capnp. */
  CLOISTER_TEMPLATE_BUILT?: string;

  // The names the gateway answers to beyond the ones every gateway has and the
  // ones its declaration gives (ADR-0002, amended 2026-12-26). Each holds
  // hosts with commas between them, each written as a URL parser writes it, in
  // lowercase and with no port. Read ONLY by src/routes/gateway-names.ts
  // (`lint:trust-env-locality`).
  /** The operator's: the names a deployment is reached by. `*` alone names every host. Empty, unset or null names none. */
  ALLOWED_HOSTS?: string | null;
  /** The placement's: the name the gateway's host has on its network (ADR-0075 §18). Unset on Cloudflare. */
  CLOISTER_NAMES?: string | null;

  // Service bindings (workerd-native)
  /// Delegated OAuth JWT signing (notme ADR-015 / notme PR #62,
  /// cloister-5f7e5c). An RPC entrypoint on notme-bot, NOT a Fetcher, and
  /// NOT the `NOTME` binding (CoreEnv) — that is the `/identity/*` fetch path.
  ///
  /// Optional because it is declared on the wrangler path only. `task
  /// serve:local` (raw workerd) cannot have it — there notme runs outside the
  /// gateway's workerd, reached as an external service over HTTP (ADR-0075
  /// §14), and an RPC entrypoint binds only to a Worker in the same process.
  /// `task dev` CAN: wrangler's dev registry wires named entrypoints between
  /// separately-running `wrangler dev` sessions, so with notme's worker up the
  /// binding resolves locally (verified: `env.NOTME_JWT (notme-bot#JwtSigner)
  /// Worker local [connected]`). See DECLARED_ASYMMETRY in
  /// lint/binding-parity.mjs. Absent binding means `/oauth/token`
  /// returns 503 — the correct fail-closed answer for "no signer reachable".
  ///
  /// The key is DELEGATED, deliberately not the Interlace/CA master. notme
  /// refused the master-key version because its own access tokens are signed
  /// with that key, making arbitrary `header.payload` signing an
  /// AUTHENTICATION BYPASS rather than a forgery oracle. Note the contrast
  /// with `RECEIPT_SIGNING_KEY` (CoreEnv): receipts are safe on a shared key
  /// because the Interlace spec pins their eight fields, so validate →
  /// re-encode → compare closes the signable set. A JWT payload has no
  /// schema; arbitrary claims ARE the useful surface, so there is nothing to
  /// canonicalize and key separation is the only load-bearing control.
  NOTME_JWT?: {
    /// Sign `headerB64.payloadB64` with the delegated key for `issuer`.
    /// `issuer` must appear in notme's operator-configured
    /// `DELEGATED_JWT_ISSUERS` allowlist — an allowlist rather than
    /// caller-supplied, because a caller who could register an issuer could
    /// register notme's own.
    signJwt(params: { issuer: string; headerB64: string; payloadB64: string }):
      Promise<
        | { ok: true; signature: Uint8Array; kid: string }
        | { ok: false; code: string; message: string }
      >;
    /// The delegated public key + kid. The identity bridge asks for the key
    /// and publishes it in its JWKS, under the actor's fingerprint as `kid`.
    /// `[gateway.actor].pubkeyBinding` never holds this key: it holds the
    /// actor's master key, the one the fingerprint names (ADR-0007, amended
    /// 2026-12-24).
    issuerPublicKey(issuer: string): Promise<
      | { ok: true; publicRawB64: string; kid: string }
      | { ok: false; code: string; message: string }
    >;
  };

  // URL vars the code reads by name: the Cloudflare path's address for a
  // peer (wrangler.toml's [vars], host addresses under `task dev`). Declared
  // empty under workerd, where a binding below reaches the peer (ADR-0075
  // §14, Inv 16 (e)). A backend's URL var is not one: the declaration names
  // it (`urlBinding`), and lint:binding-parity holds it on Cloudflare.
  ROSARY_MCP_URL: string;  // rosary MCP HTTP endpoint
  SIGNET_URL:     string;  // signet key exchange (empty until deployed)
  /// cloister-companion endpoint (ADR-0005), used when COMPANION is not
  /// bound. Empty, with no binding, disables LeylineNet backends;
  /// `task companion:stub` provides a local-dev listener.
  COMPANION_URL?: string;
  /// The gateway's connections, each by the one name cluster.toml's env row
  /// on cloister-router gives it (ADR-0075 §13). Service bindings under
  /// workerd, generated from cluster.toml into the config the gateway's host
  /// serves (ADR-0075 §14, ADR-0090 §2); absent on the Cloudflare path, which reaches the
  /// same peers through the URL vars above. See DECLARED_ASYMMETRY in
  /// lint/binding-parity.mjs.
  ///
  /// Rosary: read by the `rosary` backend (its `serviceBinding`) and by the
  /// bead-create orchestrator's rsry mode.
  ROSARY_BUNDLE?: Fetcher;
  /// The companion: read by the `udsForward` and `leylineNet` backends
  /// (src/manifest/backends/companion.ts).
  COMPANION?: Fetcher;
  /// Bead storage backend (cloister-decf0d / ADR-0033 D5 amendment).
  /// "do" (default) — Step 2 of the bead-create orchestrator writes to
  ///                  cloister's BeadStore DurableObject. The legacy path.
  /// "rsry" — Step 2 calls rsry's `rsry_bead_create` MCP tool via the
  ///          ROSARY_BUNDLE service binding, landing the row in bd-managed
  ///          Dolt. cloister-c8b907 migration toward BeadStore-DO deprecation.
  /// Both paths preserve the §13.4 audit chain via the bead_id column on
  /// TrustStore's peer_attestations (sub-bead 1, cloister-dea77c).
  /// Empty / unset / unrecognized → defaults to "do" for back-compat.
  /// Taken from the environment under workerd, like CoreEnv's configuration
  /// (ADR-0090 §5), so it may be null, which reads as unset.
  BEAD_STORAGE_BACKEND?: string | null;
  /// HMAC key (base64-standard or base64url, 32+ bytes) used to sign
  /// disclosure-endpoint cursors (cloister-bdef0c / threat model §9.4).
  /// Same key on every replica so cursors round-trip across instances.
  /// Empty disables disclosure responses (dev only — production MUST
  /// have it set).
  INTERLACE_DISCLOSURE_HMAC_KEY?: string | null;
  /// ── Dev-mode overlays (ADR-0042; `CLOISTER_MODE` is in CoreEnv) ──────
  /// Dev authz overlay (JSON array of peerFp strings, or comma-separated).
  /// When `CLOISTER_MODE === "dev"`, the vault-proxy route overlays these onto
  /// every matched service's `defaultAllowedSubs` so the dev identity passes
  /// the manifest-side gate (which is `[]` = deny-all by default). Dev-only;
  /// production opts peers in via the committed manifest. Per ADR-0042.
  DEV_ALLOWED_SUBS?: string;
  /// Dev passthrough (audit-mode) overlay (comma-separated service names).
  /// When `CLOISTER_MODE === "dev"`, the vault-proxy route forces these
  /// services to `injection = passthrough` — forward the caller's own auth,
  /// inject no key, receipt the call. For OAuth-subscription harnesses (Claude
  /// Code Max) run locally: audit, not custody. Dev-only; production declares
  /// passthrough in the committed manifest. Per ADR-0040 amendment + ADR-0042.
  DEV_PASSTHROUGH_SERVICES?: string;
}
