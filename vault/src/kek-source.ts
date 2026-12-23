// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors

// Pluggable KEK (key-encryption-key) source for the credential vault.
//
// Background: the vault DO derives an AES-GCM KEK from the key's bytes
// when it first needs it. Historically the key came from
// `env.VAULT_KEK_SECRET` — a plaintext workerd binding. That's a footgun
// for "I'm running my own cloister on macOS" because the secret has to
// live somewhere on disk (config.capnp, wrangler.toml, dotenv, etc.).
//
// This module introduces a URL-driven indirection so the same DO can
// resolve the secret from:
//
//   env://NAME      — the text bound as NAME, which src/vault-store.ts reads
//                     through `bindingText`. Under workerd the render binds it
//                     (ADR-0090 §5, amended 2026-12-20).
//   HELPER_SCHEMES  — asked of the key helper bound as KEK_HELPER, which reads
//                     the key and returns it.
//
// Workerd is a sandboxed V8 isolate — no fs, no child_process. So the
// keystore-backed schemes are read by the key helper, ley-line-open's
// leyline-sign-helper (ADR-0019), which cloister talks to over a service
// binding (KEK_HELPER). The helper exposes `GET /resolve?url=<encoded spec>`,
// which dispatches on the scheme, and the vault asks it with the caller token
// bound as KEK_HELPER_TOKEN, and asks nothing without one (ADR-0019, amended
// 2026-12-23). What each scheme reads is the helper's
// (ley-line-open:rs/ll-open/sign/src/host/keystore.rs, at the revision
// rs/crates/cas/Cargo.toml pins), and it reads no http(s):// URL, which a
// helper of the operator's own answers. Adding a new scheme is a 2-line
// change here + implementation in the helper. See ADR-0014 for the design
// rationale.
//
// `file:///path` read the secret from a workerd disk service bound as
// KEK_DISK. It is refused by name now (ADR-0014, amended 2026-12-09): the
// gateway's workerd config is rendered from a template its image fixes
// (ADR-0090), and that template binds no disk the KEK could be read from, so
// no deployment path could give the scheme what it read.
//
// A source gives the key's bytes, which the vault derives its key from as
// they are (ADR-0014, amended 2026-12-23): an env:// text is its UTF-8, and
// the helper's answer to /resolve is the body it sends, which ADR-0014 writes
// as raw bytes. The vault decodes neither and trims nothing from either. LLO's
// helper trims trailing CR and LF from what it reads, each scheme alike
// (ley-line-open:rs/ll-open/sign/src/host/keystore.rs, ADR-0019), so its
// answer ends with neither.

/**
 * What KEK_HELPER must answer: an HTTP request. A workerd service binding
 * does, and so does any client another placement passes.
 * Declared here rather than imported, so this module stays free of src/
 * (the same structural shape as `HttpEndpoint` in src/core-env.ts).
 */
type KekEndpoint = { fetch(request: Request): Promise<Response> };

/**
 * What this module reads from the vault's environment: the text an `env://`
 * spec names, the helper bound as KEK_HELPER, and the URL a request to it is
 * addressed to.
 *
 * A port rather than the environment itself, so this module stays free of
 * src/ and of any platform's binding types. The vault's Durable Object reads
 * the text through `bindingText` (src/core-env.ts), the one reader of a
 * binding whose name the code computes, and KEK_HELPER by its name, which is
 * how `lint:binding-parity` sees the read (ADR-0090 §8, amended 2026-12-09).
 * A test passes a map.
 */
export interface KekSourceEnv {
  /** The text bound at `name`, or undefined when none is. */
  text(name: string): string | undefined;
  /** What KEK_HELPER binds, when it binds anything. */
  readonly helper?: KekEndpoint;
  /**
   * The caller token the vault sends KEK_HELPER, as bound, or undefined when
   * none is (`kekHelperToken`, src/vault-store.ts). The helper authenticates
   * a caller by it (ADR-0019, amended 2026-12-23).
   */
  readonly helperToken?: string;
  /**
   * The URL of `path` (with its query) at KEK_HELPER. Its authority is the one
   * the vault's host dials the helper at, which workerd sends as the request's
   * `Host` (`addressed`, src/core-env.ts, ADR-0075 §18).
   */
  helperUrl(path: string): string;
}

/**
 * Public contract: resolve a URL spec to the key's bytes, which `deriveKEK`
 * (vault/src/crypto.ts) derives the vault's key from as they are.
 */
export interface KekSource {
  resolve(): Promise<Uint8Array>;
}

/**
 * URL-scheme prefixes routed through `KEK_HELPER` (the leyline-sign-helper
 * sidecar). All keystore-backed schemes go through the helper because
 * workerd is a sandboxed isolate without process or filesystem access —
 * actually fetching the secret requires shelling out, which only the
 * helper can do. Adding a new scheme here is a 1-line change; the
 * matching dispatch in the helper is required for it to actually
 * resolve. Per ADR-0019.
 *
 * `http(s)://` is also helper-routed deliberately: we require KEK_HELPER
 * binding even for plain HTTP to avoid accidentally minting traffic to
 * the public internet for a secret. The helper can layer auth /
 * scoping / TLS-pin on top.
 */
export const HELPER_SCHEMES = [
  "keychain://",
  "secret-tool://",
  "op://",
  "apple-password://",
  "keyring://",
  "http://",
  "https://",
] as const;

/**
 * The scheme of `spec` the key helper reads, one of HELPER_SCHEMES, or null
 * when the spec names none. The one reading of it: `buildKekSource` routes a
 * spec by it, and `cloister cluster generate` reads a literal key source of
 * the gateway's host by it (cli/lib/cluster/gateway-config.mjs).
 */
export function helperScheme(spec: string): (typeof HELPER_SCHEMES)[number] | null {
  return HELPER_SCHEMES.find((prefix) => spec.startsWith(prefix)) ?? null;
}

/**
 * Why `token` is no bearer token, or null when it is one: RFC 6750 §2.1's
 * `b64token`, `1*( ALPHA / DIGIT / "-" / "." / "_" / "~" / "+" / "/" ) *"="`,
 * as written. The helper trims whitespace around a token it is given and one
 * it is sent, and `Headers` strips it from a value, so a token outside the
 * grammar could reach the helper as another text than the one bound
 * (ADR-0019, amended 2026-12-23). The reason never repeats the token.
 */
export function bearerTokenProblem(token: string): string | null {
  if (token.length === 0) return "is empty";
  let at = 0;
  while (at < token.length && B64TOKEN_CHARS.has(token[at]!)) at += 1;
  if (at === 0) return "does not begin with a letter, digit or one of - . _ ~ + /, as RFC 6750 §2.1's b64token does";
  while (at < token.length && token[at] === "=") at += 1;
  if (at < token.length) {
    return `holds a character RFC 6750 §2.1's b64token does not, at offset ${at}: a token is letters, digits and - . _ ~ + /, then any number of =`;
  }
  return null;
}

/** The characters of RFC 6750 §2.1's b64token before its padding. */
const B64TOKEN_CHARS: ReadonlySet<string> = new Set(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~+/",
);

/** Construct a `KekSource` for the given URL spec, bound to the given env. */
export function buildKekSource(spec: string, env: KekSourceEnv): KekSource {
  if (!spec || typeof spec !== "string") {
    throw new Error("kek-source: spec must be a non-empty URL string");
  }

  // env://NAME — read the named env binding as a UTF-8 string.
  if (spec.startsWith("env://")) {
    const name = spec.slice("env://".length);
    return new EnvKekSource(env, name);
  }

  // file:///path read bytes from a workerd disk service bound as KEK_DISK,
  // which no deployment path binds (ADR-0014, amended 2026-12-09). Refused by
  // name, so an operator is told why and what to use instead.
  if (spec.startsWith("file://")) {
    throw new Error(
      "kek-source: file:// is not supported: no deployment binds a disk the vault could read its key from " +
        `(ADR-0014, amended 2026-12-09); use env:// or one of ${HELPER_SCHEMES.join(", ")}`,
    );
  }

  // All keystore-backed + HTTP schemes route through KEK_HELPER. The
  // helper does the actual scheme-specific work (shells to `security`
  // / `secret-tool` / `op` / etc.) and returns the secret bytes over
  // HTTP.
  if (helperScheme(spec) !== null) {
    return new HelperKekSource(env, spec);
  }

  throw new Error(
    `kek-source: unsupported URL scheme in spec ${JSON.stringify(spec)} ` +
      `(supported: env://, ${HELPER_SCHEMES.join(", ")})`,
  );
}

// ── env:// ──────────────────────────────────────────────────────────────────

class EnvKekSource implements KekSource {
  private readonly env: KekSourceEnv;
  private readonly varName: string;

  constructor(env: KekSourceEnv, varName: string) {
    this.env = env;
    this.varName = varName;
    if (!varName || /[^A-Z0-9_]/i.test(varName)) {
      throw new Error(
        `kek-source: env:// var name ${JSON.stringify(varName)} must be ` +
          "alphanumeric + underscore only",
      );
    }
  }

  /** The text's bytes, its UTF-8. */
  async resolve(): Promise<Uint8Array> {
    const raw = this.env.text(this.varName);
    if (raw === undefined || raw.length === 0) {
      throw new Error(
        `kek-source: env://${this.varName} is unset or empty — vault cannot derive its key`,
      );
    }
    return new TextEncoder().encode(raw);
  }
}

// ── keychain:// + http(s):// via KEK_HELPER ─────────────────────────────────

class HelperKekSource implements KekSource {
  private readonly env: KekSourceEnv;
  private readonly spec: string;

  constructor(env: KekSourceEnv, spec: string) {
    this.env = env;
    this.spec = spec;
  }

  /** The bytes of the helper's answer, as it sent them. */
  async resolve(): Promise<Uint8Array> {
    const helper = this.env.helper;
    if (!helper) {
      throw new Error(
        `kek-source: ${schemeOf(this.spec)} requires the KEK_HELPER service binding ` +
          "(start leyline-sign-helper and bind it as KEK_HELPER — see ADR-0019)",
      );
    }
    // The vault asks the helper with its caller token, and asks nothing
    // without one (ADR-0019, amended 2026-12-23).
    const token = this.env.helperToken;
    if (token === undefined || token.length === 0) {
      throw new Error(
        `kek-source: ${schemeOf(this.spec)} is read by the key helper, and KEK_HELPER_TOKEN binds no caller token, ` +
          "so the vault asks the helper nothing. Declare KEK_HELPER_TOKEN on the gateway's host as a secret, and give " +
          "the helper the same token (task helper:start) (ADR-0019, amended 2026-12-23)",
      );
    }
    const problem = bearerTokenProblem(token);
    if (problem !== null) {
      throw new Error(
        `kek-source: KEK_HELPER_TOKEN ${problem}, so the vault asks the key helper nothing (ADR-0019, amended 2026-12-23)`,
      );
    }

    // The helper exposes GET /resolve?url=<encoded spec>. It returns
    // the raw secret bytes in the response body on 200, or a JSON
    // error body on non-2xx. We never include the spec in error
    // messages that escape this module — the spec may be a path or
    // service name the operator considers sensitive.
    //
    // Bounded retry with jitter for transient helper flake (cloister-2176e4
    // / dos-friend pilot finding F3). Retry network errors and 5xx; do
    // NOT retry 4xx (permanent — bad spec, missing keystore entry).
    // Paired with the vault DO `#getKEK` rejection clearing so a final
    // failure here doesn't poison the DO's KEK slot for its instance
    // lifetime.
    const url = this.env.helperUrl(`/resolve?url=${encodeURIComponent(this.spec)}`);
    const ATTEMPTS = 3;
    const BACKOFF_MS = [100, 250]; // index = attempt number after the first
    let lastErr: string | null = null;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      let res: Response;
      try {
        res = await helper.fetch(new Request(url, { headers: { authorization: `Bearer ${token}` } }));
      } catch (err) {
        lastErr = `fetch: ${err instanceof Error ? err.message : String(err)}`;
        if (attempt < ATTEMPTS - 1) {
          const jitter = Math.floor(Math.random() * 50);
          await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt]! + jitter));
          continue;
        }
        break;
      }

      if (res.ok) {
        const key = new Uint8Array(await res.arrayBuffer());
        if (key.length === 0) {
          throw new Error(
            `kek-source: KEK_HELPER ${schemeOf(this.spec)} returned empty body`,
          );
        }
        return key;
      }

      // 4xx is permanent — don't retry. The helper answers 401 to a token
      // none of its callers is given, and 403 to a URL its allow-list names
      // no prefix of (ley-line-open:rs/ll-open/sign/src/host/server.rs).
      if (res.status === 401) {
        throw new Error(
          "kek-source: KEK_HELPER refused the vault's caller token (401): the helper's LEYLINE_SIGN_CALLER_TOKENS " +
            "gives no caller the token KEK_HELPER_TOKEN binds (ADR-0019, amended 2026-12-23)",
        );
      }
      if (res.status === 403) {
        throw new Error(
          `kek-source: KEK_HELPER refused ${schemeOf(this.spec)} (403): the helper's LEYLINE_SIGN_RESOLVE_ALLOW names ` +
            "no prefix of the vault's key source (threat model row 15.1)",
        );
      }
      if (res.status >= 400 && res.status < 500) {
        throw new Error(
          `kek-source: KEK_HELPER ${schemeOf(this.spec)} lookup returned ${res.status}`,
        );
      }

      // 5xx — retry if attempts remain.
      lastErr = `status ${res.status}`;
      if (attempt < ATTEMPTS - 1) {
        const jitter = Math.floor(Math.random() * 50);
        await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt]! + jitter));
      }
    }

    throw new Error(
      `kek-source: KEK_HELPER ${schemeOf(this.spec)} failed after ${ATTEMPTS} attempts (last: ${lastErr ?? "unknown"})`,
    );
  }
}

function schemeOf(spec: string): string {
  const idx = spec.indexOf("://");
  return idx > 0 ? `${spec.slice(0, idx)}://` : spec;
}
