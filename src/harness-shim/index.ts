// SPDX-License-Identifier: AGPL-3.0-or-later
//
// harness-shim — the lease-aware local proxy that lets a STOCK agent harness
// (Claude Code, Codex) reach cloister's credential vault.
//
// The harness points its provider base URL at this shim; the shim attaches a
// valid Interlace lease to each request (via `lease-signer.ts`) and forwards
// to cloister's `/vault/proxy/<name>` route, streaming the response back. The
// harness holds a localhost URL only — not the LLM key (vaulted in cloister)
// and not the signing key (held here). Per cloister-caab2d / ADR-0040.
//
//   Codex:        OPENAI_BASE_URL=http://127.0.0.1:8799/vault/proxy/openai
//   Claude Code:  ANTHROPIC_BASE_URL=http://127.0.0.1:8799/vault/proxy/anthropic
//
// This is a HOST-SIDE Node program (workerd can't spawn processes — ADR-0033),
// deliberately outside the workers tsconfig. `main.ts` starts it, on a Node
// that `engines.node` in package.json admits, which strips its types. Config
// comes from env; see README.md.
//
// v1 cert source is a loaded dev cert (env); live notme minting is a `CertSource`
// that may now be async (cloister-f2338f). v1 holds the ephemeral key in-process;
// the ADR-0019 sign-only-helper hardening (never hold the raw key) is the
// documented next step.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { signLeaseHeaders, type EphemeralIdentity } from "./lease-signer.ts";
import { canonicalBase64UrlBytes } from "../wire/base64.ts";
import { tcpPortValue } from "../wire/decimal.ts";

interface ShimConfig {
  /** Local listen port. */
  port: number;
  /** Cloister origin, e.g. "https://cloister.example". No trailing slash. */
  cloisterBaseUrl: string;
  /** Where the ephemeral lease identity comes from. */
  identity: EphemeralIdentity;
  /**
   * Audit mode (ADR-0040 amendment). When true, the caller's own
   * `Authorization` header is **preserved** (not stripped) so an
   * OAuth-subscription harness (Claude Code Max) can forward its credential
   * through to cloister's passthrough proxy. Off (custody mode) strips it —
   * cloister injects the vaulted key instead.
   */
  preserveAuth: boolean;
}

/**
 * A `CertSource` yields the current ephemeral identity. v1 ships `envCertSource`
 * (a dev cert loaded from env); the deployable follow-up is a notme-minting
 * source that refreshes a short-lived cert before it expires.
 *
 * MAY return a promise, and that is the whole reason this type changed
 * (cloister-f2338f). It used to be `() => EphemeralIdentity`, under a comment
 * promising the notme source was a drop-in at the "same interface" — which was
 * false in the one way that mattered: notme mints over the network, so any real
 * source is async, and the signature made the documented next step
 * unimplementable. A sync source still satisfies this, so `envCertSource` is
 * unchanged.
 */
export type CertSource = () => EphemeralIdentity | Promise<EphemeralIdentity>;

/** Load a dev cert + ephemeral keypair from env (base64url, as on the wire). */
export function envCertSource(getEnv: (k: string) => string | undefined): EphemeralIdentity {
  const certB64     = required(getEnv, "HARNESS_SHIM_CERT_B64");
  const privSeedB64 = required(getEnv, "HARNESS_SHIM_PRIV_SEED_B64");
  const pubKeyB64   = required(getEnv, "HARNESS_SHIM_PUBKEY_B64");
  // The shim sends the certificate as written, and the gateway reads it only
  // as the one base64url text of its bytes (`parseAuthHeaders`), so a text
  // written any other way is refused here, once, rather than on every call.
  const cert = canonicalBase64UrlBytes(certB64);
  if (cert === null || cert.length === 0) {
    throw new Error("harness-shim: HARNESS_SHIM_CERT_B64 is not a certificate's DER in base64url without padding");
  }
  return { certB64, privSeedB64, pubKeyB64 };
}

function required(getEnv: (k: string) => string | undefined, key: string): string {
  const v = getEnv(key);
  if (!v) throw new Error(`harness-shim: missing required env ${key}`);
  return v;
}

/** Hop-by-hop + identity headers the shim must not forward verbatim. */
// Always stripped (hop-by-hop / recomputed). `authorization` is stripped too
// in custody mode (harness sends none; cloister injects the vaulted key), but
// PRESERVED in audit mode (`preserveAuth`) so a Max/OAuth harness's own
// credential reaches cloister's passthrough proxy. Per ADR-0040 amendment.
const STRIP_ALWAYS = new Set(["host", "connection", "content-length"]);

/**
 * Handle one inbound harness request: sign over the CLOISTER url (what the
 * server verifies), forward, stream the response back untouched (SSE fidelity).
 */
async function handleRequest(
  cfg: ShimConfig,
  identity: EphemeralIdentity,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = req.method ?? "GET";
  const cloisterUrl = cfg.cloisterBaseUrl + (req.url ?? "/");

  // The harness's body as it arrived: signed and sent on as these bytes, so
  // a body that is not UTF-8 (a compressed one) reaches cloister unchanged.
  const body = method === "GET" || method === "HEAD"
    ? new Uint8Array(0)
    : await readBody(req);

  const signet = await signLeaseHeaders({ method, url: cloisterUrl, body, identity });

  const outHeaders = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (v === undefined || STRIP_ALWAYS.has(lk)) continue;
    const val = Array.isArray(v) ? v.join(", ") : v;
    if (lk === "authorization") {
      // The lease occupies `Authorization: Signet` on this hop. In audit mode,
      // side-channel the harness's own Authorization (e.g. Max OAuth) so
      // cloister can restore it upstream; in custody mode, drop it (cloister
      // injects the vaulted key). Per ADR-0040 amendment.
      if (cfg.preserveAuth) outHeaders.set("x-harness-authorization", val);
      continue;
    }
    outHeaders.set(k, val);
  }
  // Lease headers set LAST so `Authorization: Signet` wins on this hop.
  for (const [k, v] of Object.entries(signet)) outHeaders.set(k, v);

  const upstream = await fetch(cloisterUrl, {
    method,
    headers: outHeaders,
    body: body.length === 0 ? undefined : body,
  });

  res.statusCode = upstream.status;
  upstream.headers.forEach((value, key) => {
    // fetch decodes the body, so a stale content-encoding/length would lie.
    if (key === "content-encoding" || key === "content-length") return;
    res.setHeader(key, value);
  });

  if (upstream.body) {
    // Stream, do not buffer — preserves token-by-token SSE latency.
    Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
  } else {
    res.end();
  }
}

function readBody(req: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Build (but don't listen on) the shim server — handy for tests. */
export function createShimServer(cfg: ShimConfig, source: CertSource) {
  return createServer((req, res) => {
    // `source()` is now INSIDE the promise chain. It used to be evaluated as an
    // argument, so a source that threw synchronously escaped this `.catch` and
    // took down the request with no 502 and no diagnostic — latent while the only
    // source read three env vars at startup, load-bearing the moment one mints
    // over the network and can fail per call.
    (async () => handleRequest(cfg, await source(), req, res))().catch((err) => {
      // Shim-side failure (cert mint, signing, config, upstream dial): 502,
      // never leak internals to the harness.
      res.statusCode = 502;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "shim_failure" }));
      // eslint-disable-next-line no-console -- operator-facing diagnostic
      console.error("harness-shim request failed:", err instanceof Error ? err.message : err);
    });
  });
}

/**
 * The port `HARNESS_SHIM_PORT` names, read as `tcpPortValue` reads one, or
 * 8799 when it is unset or empty. A value set any other way stops the shim,
 * by the setting's name, rather than have it listen where the text does not
 * say.
 */
function listenPort(getEnv: (k: string) => string | undefined): number {
  const text = getEnv("HARNESS_SHIM_PORT");
  if (!text) return 8799;
  const port = tcpPortValue(text);
  if (port === null) {
    throw new Error(
      "harness-shim: HARNESS_SHIM_PORT is not a TCP port from 1 to 65535 written in decimal digits with no leading zero",
    );
  }
  return port;
}

function loadConfig(getEnv: (k: string) => string | undefined): ShimConfig {
  const port = listenPort(getEnv);
  const cloisterBaseUrl = required(getEnv, "CLOISTER_BASE_URL").replace(/\/+$/, "");
  const preserveAuth = (getEnv("HARNESS_SHIM_PRESERVE_AUTH") ?? "") !== "";
  return { port, cloisterBaseUrl, identity: envCertSource(getEnv), preserveAuth };
}

/**
 * Starts the shim with the configuration `getEnv` gives it. `main.ts` calls it
 * with the process's environment; importing this module starts nothing.
 */
export function startShim(getEnv: (k: string) => string | undefined) {
  const cfg = loadConfig(getEnv);
  return createShimServer(cfg, () => cfg.identity).listen(cfg.port, "127.0.0.1", () => {
    // eslint-disable-next-line no-console -- operator-facing startup line
    console.log(`harness-shim listening on http://127.0.0.1:${cfg.port} → ${cfg.cloisterBaseUrl}`);
  });
}
