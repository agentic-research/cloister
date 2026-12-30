// SPDX-License-Identifier: AGPL-3.0-or-later
//
// core-env.ts — what core reads from its environment (ADR-0081).
//
// Core is what every deployment guarantees, so every placement gives it these
// names. They are declared here, in core, so that core does not type itself
// against one driver's bindings. The workerd driver's `Env` (src/types.ts)
// extends this interface; another placement provides the same names from its
// own configuration.
//
// Two kinds of thing are declared:
//   - configuration: strings, which any placement can set. Under workerd, a
//     value the gateway's host declares is taken from its process's
//     environment, and one the process lacks is null (ADR-0090 §5), so a
//     value read that way is typed `string | null`;
//   - endpoints core calls, each typed by the calls core makes rather than by
//     a platform's binding type. A workerd service binding satisfies
//     `HttpEndpoint`, and so does any client that answers `fetch`.
//
// Not declared here: the Durable Object namespaces through which the workerd
// driver hosts the trust store and the vault (TRUST_STORE, VAULT_STORE). The
// core files that use them still import `Env`, and lint/layers.mjs lists each
// such import until those components are reached through ports of their own.

/** Anything that answers an HTTP request: a workerd service binding, or a client for a URL. */
export interface HttpEndpoint {
  fetch(request: Request): Promise<Response>;
}

/** Whether `value` answers `fetch`, as a service binding does. */
export function isHttpEndpoint(value: unknown): value is HttpEndpoint {
  return typeof value === "object" && value !== null && typeof (value as { fetch?: unknown }).fetch === "function";
}

/** The kinds of binding the gateway reads: a text, a Durable Object namespace, and a service. */
export type BindingKind = "text" | "namespace" | "service";

/**
 * The deployment paths: workerd, serving the config `cloister cluster
 * generate` renders for a cluster directory (gateway/config.capnp), and
 * Cloudflare, deploying wrangler.toml.
 */
export type DeploymentPath = "workerd" | "cloudflare";

/**
 * A binding's name that the gateway's declaration gives (gateway/gateway.json).
 * A field of the declaration's types (src/manifest/types.ts) is typed by it, and
 * so is a parameter that carries one to `bindingNamed`. `K` is the kind the code
 * reads the binding as, and `P` the deployment paths that bind it for the
 * gateway to reach what it names.
 *
 * It is `string` to TypeScript, and lint:binding-parity reads it (ADR-0090 §8,
 * amended 2026-12-09). The rail holds the name each field of this type gives,
 * in each cluster directory's declaration, to each path in `P`, as `K`. A
 * field the declaration leaves out names nothing a path can bind, so it is
 * refused on those paths, unless its type admits leaving it out
 * (`BindingName<K, P> | ""`). And the rail refuses a value of this type that
 * does not come from such a field, so every name the code reads through
 * `bindingNamed` is one the declaration gives.
 */
export type BindingName<K extends BindingKind = BindingKind, P extends DeploymentPath = DeploymentPath> = string;

/**
 * A binding's name that a configuration value gives: the variable an `env://`
 * key spec names (vault/src/kek-source.ts). It is `string` to TypeScript. The
 * configuration value is a deployment's, so no file of the code holds the
 * name, and lint:binding-parity admits it only in the files it lists
 * (ADR-0090 §8, amended 2026-12-09). Under workerd the gateway's host
 * declares the spec as a literal in cluster.toml, and the render binds the
 * variable it names, which the rail holds on that path alone (ADR-0090 §5
 * and §8, amended 2026-12-20).
 */
export type ConfiguredName = string;

/**
 * The values core reads that are secrets. A deployment gives each from its
 * store of secrets, and writes it in no configuration file:
 *
 *   - under workerd, by an env row of the gateway's host that names a secret
 *     (ADR-0074 §4). The render refuses one written as a literal;
 *   - on Cloudflare, by `wrangler secret put`. wrangler.toml's `[vars]` has no
 *     entry of its name, since a deploy replaces a secret with the entry of
 *     its name, an empty one too. lint:binding-parity refuses one.
 *
 * The vault's key is one more, by the name a deployment gives it
 * (`env://NAME`, ADR-0014).
 */
export const SECRET_BINDINGS = ["RECEIPT_SIGNING_KEY", "KEK_HELPER_TOKEN"] as const satisfies readonly (keyof CoreEnv)[];

/**
 * What `env` binds at `name`, of whatever kind, or undefined, as it is when
 * `name` is undefined or empty.
 *
 * The one place the gateway reads a binding whose name it does not know: one
 * its declaration gives (`BindingName`) or one a configuration value gives
 * (`ConfiguredName`). A name the code knows is read as a property of `CoreEnv`
 * or `Env`, never through this function: TypeScript checks it, and
 * `lint:binding-parity` holds it to each deployment path and refuses any other
 * place a value of either type loses its properties (ADR-0090 §8, amended
 * 2026-12-09).
 */
export function bindingNamed(env: CoreEnv, name: BindingName | undefined): unknown {
  return name === undefined || name === "" ? undefined : (env as unknown as Readonly<Record<string, unknown>>)[name];
}

/** The text a binding holds, or undefined when it holds none, an empty one, or another kind. */
export function boundText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The text `env` binds at `name`, or undefined when it binds none, an empty one, or another kind. */
export function bindingText(env: CoreEnv, name: BindingName<"text"> | undefined): string | undefined {
  return boundText(bindingNamed(env, name));
}

/** The endpoint `env` binds at `name`, or undefined when it binds none or another kind. */
export function bindingEndpoint(env: CoreEnv, name: BindingName<"service"> | undefined): HttpEndpoint | undefined {
  const value = bindingNamed(env, name);
  return isHttpEndpoint(value) ? value : undefined;
}

/**
 * The authority a request names for a binding the placement gives no address:
 * a Worker in the same workerd, a Cloudflare service binding, or one left at
 * workerd's unanswerable `127.0.0.1:0`. Also a unix socket's, which a URL
 * cannot name (ADR-0075 §18).
 */
export const UNADDRESSED_AUTHORITY = "localhost";

/**
 * Whether `value` is an authority as a URL writes it (RFC 9110 §7.2): a host,
 * in lowercase, and a port unless it is HTTP's own, with nothing else. The
 * placement writes each one so (`authorityOf`,
 * cli/lib/cluster/worker-connections.mjs), so any other text is not what a
 * placement gave.
 */
function isAuthority(value: unknown): value is string {
  if (typeof value !== "string" || value === "") return false;
  let url: URL;
  try {
    url = new URL(`http://${value}`);
  } catch {
    // lint-allow-silent: text the URL parser refuses is no authority, and the caller refuses it by binding name.
    return false;
  }
  return url.host === value;
}

const NO_AUTHORITIES: ReadonlyMap<string, string> = new Map();

/** The last text `dialledAuthorities` read, and what it gave. */
let lastRead: { text: string; authorities: ReadonlyMap<string, string> } | undefined;

/**
 * The authority the gateway's host dials each binding of its Worker at, by
 * the binding's name: CLOISTER_AUTHORITIES, as a placement sets it
 * (ADR-0075 §18). Empty for an absent value, as on Cloudflare, where nothing
 * sets it.
 *
 * Throws for text that is not a JSON object whose every value is an authority
 * as a URL writes it. The message names the binding, never the text. The
 * workerd entry reads it when it starts (src/gateway.ts), so a config given
 * such a value stops before it serves.
 */
export function dialledAuthorities(text: string | null | undefined): ReadonlyMap<string, string> {
  if (text === undefined || text === null) return NO_AUTHORITIES;
  if (lastRead?.text === text) return lastRead.authorities;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(
      `CLOISTER_AUTHORITIES is not JSON (${e instanceof Error ? e.name : "unparsed"}). The placement that starts the ` +
        "gateway's host sets it to a JSON object from binding name to the authority it dials (ADR-0075 §18)",
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `CLOISTER_AUTHORITIES is ${parsed === null ? "null" : Array.isArray(parsed) ? "an array" : `a ${typeof parsed}`}, ` +
        "and the placement that starts the gateway's host sets it to a JSON object from binding name to authority (ADR-0075 §18)",
    );
  }
  const authorities = new Map<string, string>();
  for (const [name, value] of Object.entries(parsed)) {
    if (!isAuthority(value)) {
      throw new Error(
        `CLOISTER_AUTHORITIES gives binding ${JSON.stringify(name)} something that is not an authority as a URL writes it: ` +
          "a host in lowercase, and a port unless it is HTTP's own (ADR-0075 §18)",
      );
    }
    authorities.set(name, value);
  }
  lastRead = { text, authorities };
  return authorities;
}

/**
 * The URL a request to `path` through binding `binding` is addressed to:
 * `http://<authority><path>`, where the authority is the one the gateway's
 * host dials the binding at (`dialledAuthorities`), or UNADDRESSED_AUTHORITY
 * for a binding it gives none. workerd sends a request's URL authority as its
 * `Host`, so the peer reads the name it was dialled by (ADR-0075 §18).
 *
 * `path` is the path, with its query, and starts with "/". Throws for one
 * that does not: it would change the authority.
 */
export function addressed(env: CoreEnv, binding: string, path: string): string {
  if (!path.startsWith("/")) {
    throw new Error(`a request through binding ${JSON.stringify(binding)} is addressed to a path, which starts with "/" (ADR-0075 §18)`);
  }
  return `http://${dialledAuthorities(env.CLOISTER_AUTHORITIES).get(binding) ?? UNADDRESSED_AUTHORITY}${path}`;
}

export interface CoreEnv {
  // ── Where the host dials each connection (ADR-0075 §18) ────────────────

  /// The authority the gateway's host dials each binding of its Worker at, as
  /// a JSON object from binding name to authority. The placement that starts
  /// the host sets it, from the addresses it gives on workerd's command line,
  /// and the rendered config takes it from the environment, so it is null
  /// when the variable is unset. Read only through `dialledAuthorities`, by
  /// `addressed` and by the workerd entry when it starts (src/gateway.ts).
  /// Nothing sets it on Cloudflare, where a service binding is dialled at no
  /// address.
  CLOISTER_AUTHORITIES?: string | null;

  // ── Authority: the trust root and the lease gate (ADR-0053) ────────────

  /// The authority's master Ed25519 public key: 32 bytes, in base64 or
  /// base64url (`ed25519PublicKeyBytes`). The lease gate takes a CA bundle whose
  /// active key is this one and which this key signed (`bundleRootProblem`;
  /// ADR-0007, amended 2026-12-24), so once the authority rotates its master
  /// key, this must be the new one. Unset, null or empty pins no key: every
  /// lease is refused, except in dev mode, where `DEV_CA_MASTER` gives the
  /// authority and the gate is off with neither (`resolveLeaseGate`, ADR-0053).
  INTERLACE_ROOT_PUBKEY?: string | null;
  /// The web pages the gateway serves, by their origins, comma-separated. An
  /// entry is an origin as a browser writes it, or one with `*` for its port,
  /// which names every port: "https://app.example,http://localhost:*". `*`
  /// alone names every page, and unset, null or empty names none. `/mcp`
  /// serves no other page, and nor does any route behind the lease gate while
  /// it is off (ADR-0015 and ADR-0053, amended 2026-12-26). Read ONLY by
  /// src/routes/web-page.ts (`lint:trust-env-locality`).
  ALLOWED_ORIGINS?: string | null;
  /// Interlace ACTOR fingerprint — "sha256:<64 lowercase hex>" over the master
  /// public key. Read ONLY by src/routes/actor-fingerprint.ts
  /// (`lint:trust-env-locality`).
  ///
  /// Fallback for `manifest.actor.fingerprint` when that is empty, which gates
  /// BOTH published identity surfaces: the Interlace discovery doc and the
  /// five-path identity bridge. It names the key they publish and the actor
  /// the gateway's receipts name, and a text of another form names none, so
  /// they answer 503 and no receipt is signed (ADR-0007, amended 2026-12-24).
  /// The manifest value wins when set — an env var must not silently repoint a
  /// committed identity.
  ///
  /// Exists because the fingerprint is DERIVABLE from the pubkey, so an empty
  /// manifest value beside a present key is underspecified rather than
  /// switched off — and "disabled" and "not filled in yet" were previously the
  /// same 404.
  ///
  /// Neither set still means disabled, and a receipt then names the key that
  /// signs it, by its SHA-256. `cloister dev bootstrap` derives and
  /// writes this so a local scaffold publishes a live surface instead of a
  /// declared-but-dead one.
  INTERLACE_ACTOR_FP?: string | null;
  /// notme-bot — agent identity, JWT/Ed25519 certs, and the CA bundle the
  /// lease gate verifies against (src/storage/notme-bundle-fetcher.ts).
  NOTME: HttpEndpoint;

  /// ── Dev-mode bindings (ADR-0042) ─────────────────────────────────
  /// Set to "dev" to enable the turnkey local-run seams (`task harness:dev`).
  /// MUST be unset / "prod" in every committed production-tier config —
  /// enforced by `lint:no-dev-mode`. Gates the dev CA-bundle source + the
  /// vault boot-seed. It never weakens per-request verification (ADR-0042
  /// safety rail; same discipline as ADR-0007's no-INTERLACE_DEV_BYPASS).
  CLOISTER_MODE?: string;
  /// Dev CA master pubkey, written as INTERLACE_ROOT_PUBKEY is: the master of
  /// the run's authority (cli/lib/harness/dev-authority.mjs), which
  /// `cloister run` makes for each run. When `CLOISTER_MODE === "dev"`, the lease verifier
  /// builds a static CA bundle from this instead of fetching from notme.
  /// Dev-only; production always fetches + signature-verifies via notme.
  DEV_CA_MASTER?: string;
  /// Dev CA bundle epoch (decimal). Must equal the dev cert's epoch.
  /// Defaults to 1 when unset. Dev-only.
  DEV_CA_EPOCH?: string;
  /// When the run made its authority, in Unix milliseconds (decimal), which
  /// a run's gateway publishes as its epoch's `issued_at_ms` (RECEIPTS.md
  /// §2.3; ADR-0042, amended 2026-12-24). Read only in a run, where it is
  /// required. Dev-only.
  DEV_CA_ISSUED_AT_MS?: string;
  /// The origin of the run's receipt signer, `http://127.0.0.1:<port>`, which
  /// `cloister run` serves the run's authority on (ADR-0042, amended
  /// 2026-12-23). When `CLOISTER_MODE === "dev"` and this is set, the gateway
  /// signs its receipts through it and no other signer
  /// (`src/routes/receipt-emitter.ts`). Dev-only.
  DEV_RECEIPT_SIGNER?: string;
  /// The bearer token the run's receipt signer authenticates the gateway by
  /// (RFC 6750 §2.1), which the run makes for itself. Dev-only.
  DEV_RECEIPT_SIGNER_TOKEN?: string;

  // ── Audit: receipt signing (RECEIPTS.md §2.1) ──────────────────────────

  /// Receipt signing keypair (base64-standard, 64 bytes = seed||pub),
  /// used to emit Interlace 0.2.0 signed receipts (cloister-ae713f /
  /// RECEIPTS.md §2.1). The matching 32-byte raw pubkey MUST
  /// match what `.well-known/interlace/index.json` advertises as the
  /// signing key for the current epoch. Production deployments
  /// delegate signing to notme — but NOT via `/internal/sign-receipt`,
  /// which notme declined to build because a `/internal/` path prefix
  /// is publicly routable and is therefore not an access control. The
  /// shape is an RPC entrypoint; see `src/wire/receipts.ts` §"Key
  /// surface" for the call and the binding it needs (which is NOT this
  /// `NOTME` one — that is the `/identity/*` fetch binding). Empty AND
  /// no signer binding means
  /// receipts are NOT emitted (dev/test mode; the 0.2.0 spec Phase 1
  /// migration allows this — see RECEIPTS.md §8.2). A value that is set
  /// and is not such a keypair, its second half the seed's public key,
  /// stops every receipt, and the MCP edge logs this binding's name
  /// (`ReceiptConfigError`, `src/routes/receipt-emitter.ts`).
  RECEIPT_SIGNING_KEY?: string | null;
  /// Current key epoch for this actor (a uint, RECEIPTS.md §2.1), written
  /// in decimal digits with no sign, point or leading zero. 1 when unset
  /// or empty; a value set any other way stops every receipt
  /// (`ReceiptConfigError`). The gateway records RECEIPT_SIGNING_KEY's key
  /// at this epoch before it signs (TrustStore's actor_ca_bundle table,
  /// which the discovery index and /interlace/ca-bundle serve; ADR-0007,
  /// amended 2026-12-24), and signs nothing with another key at a recorded
  /// epoch, or at an epoch older than the newest recorded: a rotation is a
  /// new key at a higher epoch, and the epochs before it stay listed,
  /// retired.
  RECEIPT_EPOCH?: string | null;
  /// Interlace receipt signing delegated to notme's `ReceiptSigner` RPC
  /// entrypoint (notme ADR-014 / cloister-35ccf7). Its OWN binding, NOT an
  /// `entrypoint` pinned on `NOTME` above — that binding is live for the
  /// `/identity/*` fetch proxy, and pinning an entrypoint on it would redirect
  /// that traffic to a class with no `fetch` handler and break identity.
  /// notme's own comment records that an earlier draft said to do exactly
  /// that, and that it would have broken the first integrator to follow it.
  ///
  /// Preferred over `RECEIPT_SIGNING_KEY` when present: that binding puts a
  /// master PRIVATE key in cloister's env, which ADR-0010 rules out and which
  /// makes a second copy of a trust root whose whole property is that it never
  /// leaves notme.
  NOTME_RECEIPTS?: {
    /// `actor_fp` (ALREADY SHA-256 hashed) + `epoch` a commitment must carry.
    /// Hashed on notme's side on purpose: if cloister hashed it, cloister
    /// would own a derivation notme then validates against.
    receiptFacts(): Promise<{ actorFp: Uint8Array; epoch: number }>;
    /// Sign canonical CBOR commitment bytes. Branch on `{ok: false, code}`
    /// rather than catching a throw; `EPOCH_MISMATCH` is the only retryable
    /// code and MUST be bounded to one retry.
    signReceipt(commitment: Uint8Array): Promise<
      | { ok: true; signature: Uint8Array; epoch: number }
      | { ok: false; code: string; message: string }
    >;
  };

  // ── Credentials: the vault's key (ADR-0014) ────────────────────────────

  /// URL spec telling the vault DO where to resolve its KEK from. MUST
  /// be a non-empty URL spec per ADR-0014 v2 (cloister-125199). Schemes:
  /// `env://NAME` (today: plaintext env binding; v2b will require
  /// age-encrypted carrier), `keychain://service-name` (via KEK_HELPER
  /// sidecar, macOS), `secret-tool://name` (Linux libsecret, future),
  /// `http(s)://...` (generic helper). `file://` is refused: no deployment
  /// path binds the disk it read (ADR-0014, amended 2026-12-09).
  /// Empty/unset throws when the vault first needs its key.
  /// See ADR-0014 + `vault/src/kek-source.ts`.
  VAULT_KEK_SOURCE?: string | null;
  /// "1" derives the vault's KEK per tenant (ADR-0030 §A3); anything else,
  /// or unset, derives one KEK for the cluster. Pinned in the vault's own
  /// storage when the vault takes a key, like VAULT_KEK_SOURCE, because
  /// flipping it changes the derived key (`#holdKeySource`, ADR-0014, amended
  /// 2026-12-23). See `src/vault-store.ts` §"Tenant-scoped KEK".
  VAULT_KEK_TENANT_SCOPED?: string | null;
  /// HTTP service binding for `keychain://` and `http(s)://` KEK
  /// sources. Points at the leyline-sign-helper Rust binary
  /// (LLO's `rs/ll-open/sign/`, ADR-0019) which translates these URLs to
  /// OS-keystore calls. Optional — only consulted when
  /// VAULT_KEK_SOURCE uses one of those schemes. See ADR-0014.
  KEK_HELPER?: HttpEndpoint;
  /// The caller token the vault sends KEK_HELPER as `Authorization: Bearer`
  /// (ADR-0019, amended 2026-12-23). The helper answers a request without a
  /// token its LEYLINE_SIGN_CALLER_TOKENS gives a caller with 401, and the
  /// vault asks it nothing without one. Under workerd a secret of the
  /// gateway's host, taken from the environment (ADR-0090 §5), and null when
  /// the host declares it and its process lacks the variable. Read only by
  /// `kekHelperToken` (src/vault-store.ts).
  KEK_HELPER_TOKEN?: string | null;
  /// Dev vault seed (JSON) — one credential the vault DO ingests before it
  /// serves a call when `CLOISTER_MODE === "dev"`, via the existing
  /// putCredential (in-boundary, no external write route). Shape:
  /// `{ "peerFp", "service", "upstream", "credential", "username"?, "allowedSubs": [..] }`.
  /// `credential` is the secret itself; the vault presents it as the service
  /// declares (ADR-0082). Dev-only; production uses the designed ingestion
  /// surface (ADR-0058).
  DEV_VAULT_SEED?: string;
}
