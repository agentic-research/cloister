// The services a vault route serves, read from the declaration
// (cloister-8f57f0). `buildServiceRegistry` (src/manifest/vault-proxy-services.ts)
// makes of each declared service, whose injection is an object of one key, the
// route's own, whose injection names its kind. The tests read what it makes, and
// not how many: a count passes a row taken for another kind of injection.

import { describe, expect, it } from "vitest";
import { buildServiceRegistry } from "../../src/manifest/vault-proxy-services.ts";
import type { Gateway, VaultProxyServiceConfig } from "../../src/manifest/types.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import { SECRET_BINDINGS } from "../../src/core-env.ts";
import { clusterGateways } from "../helpers/shipped-gateway.ts";
import { admitsAs } from "../helpers/vault-caller.ts";
import { declared, type Part } from "../helpers/declared.ts";

function makeManifest(services: readonly Part<VaultProxyServiceConfig>[] = []): Gateway {
  return declared({
    metadata: { name: "test", version: "0.0.0" },
    vaultProxyServices: services,
    routes: [{ path: "/vault/proxy", kind: { vaultProxy: { bundleIdName: "" } } }],
  });
}

/** The registry of a declaration with these services, each field a service leaves out at the schema's default. */
const registryOf = (services: readonly Part<VaultProxyServiceConfig>[]) =>
  buildServiceRegistry(declared({ vaultProxyServices: services }).vaultProxyServices);

describe("buildServiceRegistry — pure-module conversion (cloister-8f57f0)", () => {
  it("returns an empty Map for an empty list (safe-closed default)", () => {
    const registry = registryOf([]);
    expect(registry.size).toBe(0);
  });

  it("converts a single service end-to-end and preserves every field", () => {
    const registry = registryOf([{
      name: "openai",
      upstreamBaseUrl: "https://api.openai.test",
      defaultAllowedSubs: ["sha256:bundle-a:*", "sha256:bundle-b:*"],
      rateLimitPerMinute: 60,
      injection: { authorizationBearer: null },
    }]);
    const svc = registry.get("openai")!;
    expect(svc.name).toBe("openai");
    expect(svc.upstreamBaseUrl).toBe("https://api.openai.test");
    expect(svc.defaultAllowedSubs).toEqual(["sha256:bundle-a:*", "sha256:bundle-b:*"]);
    expect(svc.rateLimitPerMinute).toBe(60);
    expect(svc.injection).toEqual({ kind: "authorizationBearer" });
  });

  it("converts each injection variant to the right discriminated kind (Copilot #3)", () => {
    const registry = registryOf([
      { name: "bearer-svc", upstreamBaseUrl: "https://b.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { authorizationBearer: null } },
      { name: "basic-svc", upstreamBaseUrl: "https://b.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { authorizationBasic: null } },
      { name: "named-svc", upstreamBaseUrl: "https://n.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { headerNamed: { name: "x-api-key" } } },
      { name: "query-svc", upstreamBaseUrl: "https://q.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { queryParam: { name: "api_key" } } },
      { name: "body-svc", upstreamBaseUrl: "https://b2.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { bodyField: { path: "auth.client_secret" } } },
    ]);
    expect(registry.get("bearer-svc")!.injection).toEqual({ kind: "authorizationBearer" });
    expect(registry.get("basic-svc")!.injection).toEqual({ kind: "authorizationBasic" });
    expect(registry.get("named-svc")!.injection).toEqual({ kind: "headerNamed", name: "x-api-key" });
    expect(registry.get("query-svc")!.injection).toEqual({ kind: "queryParam", name: "api_key" });
    expect(registry.get("body-svc")!.injection).toEqual({ kind: "bodyField", path: "auth.client_secret" });
  });

  it("rejects duplicate service names", () => {
    expect(() => registryOf([
      { name: "openai", upstreamBaseUrl: "https://a.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { authorizationBearer: null } },
      { name: "openai", upstreamBaseUrl: "https://b.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { authorizationBearer: null } },
    ])).toThrow(/declares "openai" more than once/);
  });

  it("a service that leaves out who may call it admits no caller", () => {
    const registry = registryOf([{ name: "no-subs", upstreamBaseUrl: "https://x.test", injection: { authorizationBearer: null } }]);
    expect(registry.get("no-subs")!.defaultAllowedSubs).toEqual([]);
  });

  // ── Copilot #6 + #7 — required-string validation ─────────────────────

  // The rule is the vault's own, `serviceNameRefusal` (vault/src/vault.ts),
  // which vault/src/__tests__/vault-security.test.ts tests case by case. The
  // route reads a request's path by it, so a name it does not admit is one no
  // request reaches (ADR-0082, amended 2026-12-28).
  it("holds a declared name to what a request's path may name a service by", () => {
    for (const name of ["", "OpenAI", "foo/bar", "foo%2Fbar", "two words"]) {
      expect(() => registryOf([
        { name, upstreamBaseUrl: "https://x.test",
          defaultAllowedSubs: [], rateLimitPerMinute: 60,
          injection: { authorizationBearer: null } },
      ]), name).toThrow(new TypeError(
        `manifest: vaultProxyService.name ${JSON.stringify(name)} must be 1 to 63 of a-z, 0-9, ".", "_" and "-", ` +
        "the first a letter or a digit: a request's path names the service by it (credential-isolation/v1)",
      ));
    }
  });

  it("reads an absent name, which capnp's JSON leaves out when it is empty, as the empty one", () => {
    const bad = { upstreamBaseUrl: "https://x.test", injection: { authorizationBearer: null } };
    expect(() => registryOf([bad])).toThrow(/^manifest: vaultProxyService\.name "" must be 1 to 63 of /);
  });

  it("rejects missing upstreamBaseUrl", () => {
    const bad = { name: "svc", injection: { authorizationBearer: null } };
    expect(() => registryOf([bad]))
      .toThrow(/upstreamBaseUrl must be a non-empty string/);
  });

  it("rejects upstreamBaseUrl that isn't a valid URL", () => {
    expect(() => registryOf([
      { name: "svc", upstreamBaseUrl: "not-a-url",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { authorizationBearer: null } },
    ])).toThrow(/is not a valid URL/);
  });

  it("rejects non-integer / negative rateLimitPerMinute", () => {
    const cases = [-1, 1.5, NaN, Infinity];
    for (const rate of cases) {
      expect(() => registryOf([
        { name: "svc", upstreamBaseUrl: "https://x.test",
          defaultAllowedSubs: [], rateLimitPerMinute: rate,
          injection: { authorizationBearer: null } },
      ]), String(rate)).toThrow(/ is not a Cloister\.Gateway \(manifest\/cloister\.capnp\) at vaultProxyServices\.0\.rateLimitPerMinute: /);
    }
  });

  it("takes the binding a service names for its credential as it is written", () => {
    const row = { name: "x", upstreamBaseUrl: "https://x.test", injection: { authorizationBearer: null } } as const;
    expect(registryOf([{ ...row, rateLimitPerMinute: 0, credentialBinding: "X_API_KEY" }]).get("x")!.credentialBinding).toBe("X_API_KEY");
    // Left out, as capnp's JSON may leave it, the service names none.
    expect(registryOf([{ ...row, rateLimitPerMinute: 0 }]).get("x")!.credentialBinding).toBe("");
  });

  it("rejects a credentialBinding that names a secret the gateway reads for itself, whose text no upstream is sent", () => {
    for (const name of SECRET_BINDINGS) {
      expect(() => registryOf([
        { name: "x", upstreamBaseUrl: "https://x.test", rateLimitPerMinute: 0, injection: { authorizationBearer: null }, credentialBinding: name },
      ])).toThrow(new TypeError(
        `manifest: vaultProxyService "x".credentialBinding is ${name}, a secret the gateway reads for itself, ` +
        `and the vault sends a service's credential to its upstream: name a binding of the service's own`,
      ));
    }
  });

  it("rejects a credentialBinding that is no text", () => {
    expect(() => registryOf([
      { name: "x", upstreamBaseUrl: "https://x.test", rateLimitPerMinute: 0, injection: { authorizationBearer: null }, credentialBinding: 7 as unknown as string },
    ])).toThrow(/ at vaultProxyServices\.0\.credentialBinding: Invalid input: expected string, received number$/);
  });

  it("refuses an injection that names no place for the credential, whichever kind it is", () => {
    const unnamed: [VaultProxyServiceConfig["injection"], string][] = [
      [{ headerNamed: { name: "" } }, 'headerNamed.name "" is not a valid HTTP header token (RFC 7230 tchar)'],
      [{ queryParam: { name: "" } }, "queryParam.name must be a non-empty string"],
      [{ bodyField: { path: "" } }, `bodyField.path "" must not contain empty dotted segments (split on '.' yields no empty parts)`],
    ];
    for (const [injection, why] of unnamed) {
      expect(() => registryOf([{ name: "svc", upstreamBaseUrl: "https://x.test", injection }]))
        .toThrow(new TypeError(`manifest: vaultProxyService "svc".injection.${why}`));
    }
  });

  // ── Second-pass Copilot findings (PR #36 fixup) ──────────────────────

  // An upstream base is an https:// URL (ADR-0082, amended 2026-12-20). This
  // reader admitted http:// until then, and a credential declared for one
  // would have been sent in clear text.
  it("Copilot #11 — rejects every scheme but https, http among them", () => {
    const schemes = [
      "http://x.test",
      "ftp://x.test",
      "data:text/plain;base64,SGk=",
      "mailto:test@example.com",
      "file:///etc/passwd",
    ];
    for (const url of schemes) {
      expect(() => registryOf([
        { name: "svc", upstreamBaseUrl: url,
          defaultAllowedSubs: [], rateLimitPerMinute: 60,
          injection: { authorizationBearer: null } },
      ]), url).toThrow(/vaultProxyService "svc"\.upstreamBaseUrl must be an https:\/\/ URL/);
    }
  });

  // The rule is the vault's own, `upstreamBaseRefusal` (vault/src/inject.ts),
  // which vault/src/__tests__/vault-security.test.ts tests case by case. Here:
  // the reader applies it, names the service, and does not repeat the base.
  it("holds a declared base to what the vault says an upstream base is", () => {
    const refused = (upstreamBaseUrl: string): string => {
      try {
        registryOf([
          { name: "svc", upstreamBaseUrl,
            defaultAllowedSubs: [], rateLimitPerMinute: 60,
            injection: { authorizationBearer: null } },
        ]);
      } catch (e) {
        expect(e).toBeInstanceOf(TypeError);
        return (e as Error).message;
      }
      throw new Error(`the reader admitted ${upstreamBaseUrl}`);
    };
    expect(refused("https://admin:sesame@api.test/v1"))
      .toBe('manifest: vaultProxyService "svc".upstreamBaseUrl must not hold a username or a password');
    expect(refused("https://api.test/v1?")).toMatch(/must not have a query string or fragment/);
    expect(refused("https://API.test/v1"))
      .toBe('manifest: vaultProxyService "svc".upstreamBaseUrl is not written as a URL parser writes it: write "https://api.test/v1"');
    for (const base of ["https://admin:sesame@", "http://admin:sesame@api.test", "https://admin:sesame@API.test"]) {
      expect(refused(base), base).not.toContain("sesame");
    }
  });

  it("Copilot #16 — rejects URL with query string", () => {
    expect(() => registryOf([
      { name: "svc", upstreamBaseUrl: "https://api.test/v1?token=x",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { authorizationBearer: null } },
    ])).toThrow(/must not have a query string or fragment/);
  });

  it("Copilot #16 — rejects URL with fragment", () => {
    expect(() => registryOf([
      { name: "svc", upstreamBaseUrl: "https://api.test/v1#section",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { authorizationBearer: null } },
    ])).toThrow(/must not have a query string or fragment/);
  });

  it("Copilot #10 — rejects headerNamed.name with invalid HTTP header token chars", () => {
    const bad = ["x api key", "x:api:key", "x\nkey", "x\tkey", "x,key", "x(key)"];
    for (const n of bad) {
      expect(() => registryOf([
        { name: "svc", upstreamBaseUrl: "https://x.test",
          defaultAllowedSubs: [], rateLimitPerMinute: 60,
          injection: { headerNamed: { name: n } } },
      ])).toThrow(/is not a valid HTTP header token/);
    }
  });

  it("Copilot #10 — accepts valid RFC 7230 tchar header names", () => {
    const good = ["x-api-key", "X-Custom-Header", "x.api_key", "X-API-Key", "Authorization"];
    for (const n of good) {
      const r = registryOf([
        { name: "svc", upstreamBaseUrl: "https://x.test",
          defaultAllowedSubs: [], rateLimitPerMinute: 60,
          injection: { headerNamed: { name: n } } },
      ]);
      expect(r.get("svc")!.injection, n).toEqual({ kind: "headerNamed", name: n });
    }
  });

  it("Copilot #15 — rejects bodyField.path with leading empty segment", () => {
    expect(() => registryOf([
      { name: "svc", upstreamBaseUrl: "https://x.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { bodyField: { path: ".secret" } } },
    ])).toThrow(/must not contain empty dotted segments/);
  });

  it("Copilot #15 — rejects bodyField.path with double-dot middle segment", () => {
    expect(() => registryOf([
      { name: "svc", upstreamBaseUrl: "https://x.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { bodyField: { path: "auth..secret" } } },
    ])).toThrow(/must not contain empty dotted segments/);
  });

  it("Copilot #15 — rejects bodyField.path with trailing dot", () => {
    expect(() => registryOf([
      { name: "svc", upstreamBaseUrl: "https://x.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { bodyField: { path: "auth." } } },
    ])).toThrow(/must not contain empty dotted segments/);
  });

  // A segment that reaches an object's prototype was refused only by the
  // injection, on every call, as the caller's 400. It is the declaration's
  // mistake, so it is refused where the path is declared, by the rule the
  // injection holds a path to (`bodyFieldPathRefusal`).
  it.each(["__proto__", "constructor.x", "auth.prototype", "a.__proto__.b"])(
    "rejects bodyField.path %j, which reaches an object's prototype",
    (path) => {
      expect(() => registryOf([
        { name: "svc", upstreamBaseUrl: "https://x.test",
          defaultAllowedSubs: [], rateLimitPerMinute: 60,
          injection: { bodyField: { path } } },
      ])).toThrow(/must not name __proto__, constructor, prototype/);
    },
  );

  it("accepts a bodyField.path whose segments only contain a prototype's name", () => {
    const r = registryOf([
      { name: "svc", upstreamBaseUrl: "https://x.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { bodyField: { path: "auth.__proto__x.constructors" } } },
    ]);
    expect(r.get("svc")!.injection).toEqual({ kind: "bodyField", path: "auth.__proto__x.constructors" });
  });
});

describe("the vault services the cluster directories ship", () => {
  it("each admits no caller: an operator names the harness identity it grants", () => {
    const shipped = [...clusterGateways].flatMap(([path, { vaultProxyServices }]) =>
      [...buildServiceRegistry(vaultProxyServices).values()]
        .map(({ name, defaultAllowedSubs }) => ({ path, name, defaultAllowedSubs })));
    expect(shipped.map(({ name }) => name)).toContain("anthropic");
    expect(shipped.filter(({ defaultAllowedSubs }) => defaultAllowedSubs.length > 0)).toEqual([]);
  });
});

// ── Smoke: end-to-end through instantiate() ──────────────────────────────

describe("instantiate(manifest) wires vaultProxyServices into VaultProxyRoute", () => {
  it("mounts the route even when vaultProxyServices is omitted entirely", () => {
    const manifest = declared({
      routes: [{ path: "/vault/proxy", kind: { vaultProxy: { bundleIdName: "" } } }],
    });
    expect(instantiate(manifest)).toHaveLength(1);
  });

  it("mounts the route when vaultProxyServices is populated", () => {
    expect(instantiate(makeManifest([
      { name: "openai", upstreamBaseUrl: "https://api.openai.test",
        defaultAllowedSubs: ["sha256:bundle-a:*"], rateLimitPerMinute: 60,
        injection: { authorizationBearer: null } },
    ]))).toHaveLength(1);
  });

  it("surfaces buildServiceRegistry validation errors through instantiate()", () => {
    expect(() => instantiate(makeManifest([
      { name: "", upstreamBaseUrl: "https://x.test",
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
        injection: { authorizationBearer: null } },
    ]))).toThrow(/^manifest: vaultProxyService\.name "" must be 1 to 63 of /);
  });

  // Copilot #14 — drive a real request through the manifest-instantiated
  // route + observe that the resolved service config IS the one
  // declared in the manifest. Without this, a regression that drops
  // the `services:` resolver wiring (or always returns null) would
  // pass `toHaveLength(1)` but break real traffic.
  it("Copilot #14 — manifest-declared service config reaches the vault intact", async () => {
    const { VaultProxyRoute } = await import("../../src/routes/vault-proxy-route.ts");

    const manifestServices = [
      {
        name: "test-svc",
        upstreamBaseUrl: "https://upstream.test",
        defaultAllowedSubs: ["sha256:integration-peer:*", "sha256:integration-peer"],
        rateLimitPerMinute: 60,
        credentialBinding: "TEST_SVC_KEY",
        injection: { headerNamed: { name: "x-manifest-key" } } as const,
      },
    ];
    // Sanity: instantiate-shaped construction succeeds.
    const routes = instantiate(makeManifest(manifestServices));
    expect(routes.length).toBe(1);

    // Now build a route with the SAME resolver wiring, a lease verifier
    // that passes (instantiate uses the production one, which we can't
    // easily satisfy in unit tests), and a vault that records what the
    // route hands it.
    const { buildServiceRegistry: bsr } = await import("../../src/manifest/vault-proxy-services.ts");
    const registry = bsr(manifestServices);
    const handed: unknown[] = [];
    const route = new VaultProxyRoute({
      services:      (n) => registry.get(n) ?? null,
      leaseVerifier: admitsAs("sha256:integration-peer"),
      credentials:   {
        forward: async (peerFp, service, _callerSub, _request, declared) => {
          handed.push({ peerFp, service, declared });
          return { kind: "answered", response: new Response('{"ok":true}', { status: 200 }) };
        },
      },
    });

    const res = await route.handle(
      new Request("http://x/vault/proxy/test-svc/v1/echo", { method: "POST", body: "{}" }),
      {} as never,
    );

    // The call reached the vault → service config flowed through, as
    // the manifest declares it: the injection (headerNamed x-manifest-key,
    // not authorizationBearer), the base, the callers, the rate and the
    // credential's binding, with the parsed path. A regression that always
    // returned null from the resolver, OR a bug that picked a different
    // injection, would fail here.
    expect(res.status).toBe(200);
    expect(handed).toEqual([{
      peerFp:   "sha256:integration-peer",
      service:  "test-svc",
      declared: {
        name:               "test-svc",
        injection:          { kind: "headerNamed", name: "x-manifest-key" },
        upstreamBaseUrl:    "https://upstream.test",
        upstreamPath:       "/v1/echo",
        defaultAllowedSubs: ["sha256:integration-peer:*", "sha256:integration-peer"],
        rateLimitPerMinute: 60,
        credentialBinding:  "TEST_SVC_KEY",
      },
    }]);
  });
});
