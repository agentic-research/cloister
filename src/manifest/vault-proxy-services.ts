// src/manifest/vault-proxy-services.ts — pure manifest → route
// conversion for cloister/credential-isolation/v1 service declarations
// (cloister-8f57f0).
//
// Lives in its own module (separate from `runtime.ts`) so the checks every
// declaration passes (`checkGateway`, ./check.ts) can import it without
// pulling in `cloudflare:workers` (which `runtime.ts` does via the route
// classes), and the CLI can run them under Node. Single source of truth —
// the same `buildServiceRegistry` runs when `cloister cluster generate`
// writes a declaration AND when the gateway reads it (ADR-0090). Per
// cloister-8f57f0 + the Copilot review on PR #36.

import type { VaultProxyServiceConfig, VaultProxyInjection } from "./types.ts";
import type { VaultProxyService as RouteVaultProxyService } from "../routes/vault-proxy.ts";
import { bodyFieldPathRefusal, upstreamBaseRefusal } from "../../vault/src/inject.ts";
import { serviceNameRefusal } from "../../vault/src/vault.ts";
import { SECRET_BINDINGS } from "../core-env.ts";

/**
 * Build a Map-backed service registry from the manifest's
 * `vaultProxyServices` list. Throws TypeError with a precise
 * diagnostic on the first failure (duplicate name, missing required
 * field, malformed injection payload).
 */
export function buildServiceRegistry(
  configs: readonly VaultProxyServiceConfig[],
): Map<string, RouteVaultProxyService> {
  const map = new Map<string, RouteVaultProxyService>();
  for (const cfg of configs) {
    const converted = toRouteVaultProxyService(cfg);
    if (map.has(converted.name)) {
      throw new TypeError(
        `manifest: vaultProxyServices declares "${converted.name}" more than once`,
      );
    }
    map.set(converted.name, converted);
  }
  return map;
}

/**
 * Convert one manifest service config to the route-side shape with
 * full validation. Per Copilot review on PR #36:
 *
 *   - Capnp's JSON encoding OMITS default-empty pointer fields
 *     (lists default to null/undefined; strings default to empty).
 *     `cfg.defaultAllowedSubs` arrives as `undefined` when the
 *     operator omits the field. Treat undefined as []; the empty
 *     list is still meaningful (deny-all, safe-closed).
 *   - `name` MUST be a service's name, as `serviceNameRefusal` says: no
 *     request reaches a service by any other.
 *   - `upstreamBaseUrl` MUST be an upstream base: an `https://` URL, as
 *     `upstreamBaseRefusal` says (missing or invalid would crash later at
 *     `.replace()` or `new Request()`, and `http://` would send a
 *     credential in clear text).
 *   - `rateLimitPerMinute` MUST be a non-negative finite integer.
 *   - Injection-union payload strings (`headerNamed.name`,
 *     `queryParam.name`, `bodyField.path`) MUST be non-empty —
 *     undefined would inject the credential into an `undefined` field.
 *   - `credentialBinding` MUST be the service's own: what it holds is sent to
 *     the upstream, so it names no secret the gateway reads for itself.
 *
 * What the declaration and the route say alike (`VaultService`) is handed on
 * as the row has it, its `credentialBinding` with the rest.
 */
function toRouteVaultProxyService(
  cfg: VaultProxyServiceConfig,
): RouteVaultProxyService {
  // ── name: what a service may be named ─────────────────────────────
  // One rule says it (`serviceNameRefusal`, vault/src/vault.ts), and the
  // route reads the service in a request's path by it (`parseVaultProxyPath`,
  // src/routes/vault-proxy.ts). So a name it does not admit is one no request
  // can give, and is refused where it is declared (ADR-0082, amended
  // 2026-12-28). Until then this admitted `OpenAI`, which every call missed.
  const name = typeof cfg.name === "string" ? cfg.name : "";
  const unnamed = serviceNameRefusal(name);
  if (unnamed !== null) {
    throw new TypeError(`manifest: vaultProxyService.name ${JSON.stringify(name)} ${unnamed}`);
  }

  // ── upstreamBaseUrl: what a credential may be sent to ─────────────
  // One rule says what an upstream base is, and the vault holds a base a
  // credential is stored for to the same one (`upstreamBaseRefusal`,
  // vault/src/inject.ts; ADR-0082, amended 2026-12-20): an `https://` URL
  // with no username or password, no query and no fragment, written as a
  // URL parser writes it. Until then this admitted `http://`, which would
  // have sent a stored credential in clear text.
  const refusal = upstreamBaseRefusal(cfg.upstreamBaseUrl);
  if (refusal !== null) {
    throw new TypeError(`manifest: vaultProxyService "${name}".upstreamBaseUrl ${refusal}`);
  }
  // ── rateLimitPerMinute: non-negative integer ─────────────────────
  if (
    typeof cfg.rateLimitPerMinute !== "number"
    || !Number.isFinite(cfg.rateLimitPerMinute)
    || !Number.isInteger(cfg.rateLimitPerMinute)
    || cfg.rateLimitPerMinute < 0
  ) {
    throw new TypeError(
      `manifest: vaultProxyService "${name}".rateLimitPerMinute must be a non-negative integer; got ${String(cfg.rateLimitPerMinute)}`,
    );
  }

  // ── credentialBinding: a secret of the service's own ─────────────
  // The vault sends what the binding holds to the upstream (ADR-0058, amended
  // 2026-12-29). A secret the gateway reads for itself goes nowhere, and an
  // audit passthrough carries the caller's own credential, so nothing would
  // read a binding beside it.
  const injection = toRouteInjection(cfg.injection, name);
  if (typeof (cfg.credentialBinding ?? "") !== "string") {
    throw new TypeError(`manifest: vaultProxyService "${name}".credentialBinding must be a string; got ${JSON.stringify(cfg.credentialBinding)}`);
  }
  if ((SECRET_BINDINGS as readonly (string | undefined)[]).includes(cfg.credentialBinding)) {
    throw new TypeError(
      `manifest: vaultProxyService "${name}".credentialBinding is ${cfg.credentialBinding}, a secret the gateway reads for itself, ` +
        `and the vault sends a service's credential to its upstream: name a binding of the service's own`,
    );
  }
  if ((cfg.credentialBinding ?? "") !== "" && injection.kind === "passthrough") {
    throw new TypeError(
      `manifest: vaultProxyService "${name}".credentialBinding names ${JSON.stringify(cfg.credentialBinding)}, and its injection is ` +
        `passthrough, which carries the caller's own credential, so nothing would read it: leave one of the two out`,
    );
  }

  // ── defaultAllowedSubs: capnp omits default-empty pointer fields ──
  // (Copilot #5). `undefined` is the common shape, not [].
  return { ...cfg, defaultAllowedSubs: [...(cfg.defaultAllowedSubs ?? [])], injection };
}

/**
 * RFC 7230 §3.2.6 "tchar" — the only characters permitted in HTTP
 * header field names. `Headers.set()` throws at request time for any
 * other character; rejecting at build time turns a 500-at-traffic
 * into a clear manifest error. Per Copilot #10.
 */
const HTTP_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function toRouteInjection(
  inj: VaultProxyInjection,
  serviceName: string,
): RouteVaultProxyService["injection"] {
  if ("authorizationBearer" in inj) return { kind: "authorizationBearer" };
  if ("authorizationBasic" in inj)  return { kind: "authorizationBasic" };
  if ("passthrough" in inj)         return { kind: "passthrough" };
  if ("headerNamed" in inj) {
    const n = inj.headerNamed?.name;
    if (typeof n !== "string" || n === "") {
      throw new TypeError(
        `manifest: vaultProxyService "${serviceName}".injection.headerNamed.name must be a non-empty string`,
      );
    }
    // Copilot #10 — Headers.set() throws at request time on invalid
    // header tokens (spaces, colons, control chars). Fail at build
    // time instead of turning all matching requests into 500s.
    if (!HTTP_HEADER_TOKEN_RE.test(n)) {
      throw new TypeError(
        `manifest: vaultProxyService "${serviceName}".injection.headerNamed.name "${n}" is not a valid HTTP header token (RFC 7230 tchar)`,
      );
    }
    return { kind: "headerNamed", name: n };
  }
  if ("queryParam" in inj) {
    const n = inj.queryParam?.name;
    if (typeof n !== "string" || n === "") {
      throw new TypeError(
        `manifest: vaultProxyService "${serviceName}".injection.queryParam.name must be a non-empty string`,
      );
    }
    return { kind: "queryParam", name: n };
  }
  if ("bodyField" in inj) {
    const p = inj.bodyField?.path;
    if (typeof p !== "string" || p === "") {
      throw new TypeError(
        `manifest: vaultProxyService "${serviceName}".injection.bodyField.path must be a non-empty string`,
      );
    }
    // Copilot #15 — `.foo` or `auth..secret` would deep-set under an
    // empty-string key, and `__proto__.x` would reach the body's prototype.
    // The injection holds a path to the same rule (`bodyFieldPathRefusal`),
    // so what it refuses is refused here, where the path is declared, and
    // never becomes a caller's 400.
    const refusal = bodyFieldPathRefusal(p);
    if (refusal !== null) {
      throw new TypeError(
        `manifest: vaultProxyService "${serviceName}".injection.bodyField.path "${p}" ${refusal}`,
      );
    }
    return { kind: "bodyField", path: p };
  }
  const _exhaustive: never = inj;
  void _exhaustive;
  throw new TypeError(`manifest: unknown vault-proxy injection kind: ${JSON.stringify(inj)}`);
}
