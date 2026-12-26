// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors
// Origin: agentic-research/notme (Apache-2.0); see ../NOTICE.

/**
 * vault-adversarial.test.ts — Red team tests.
 *
 * Each test simulates a specific attack vector. If any of these pass
 * without the security check, we have a vulnerability.
 */

import { describe, expect, it } from "vitest";

async function getVault() {
  return import("../vault.ts");
}

// ── Helper: build a stored credential with a known secret ──────────────────

const SECRET_KEY = "sk-live-NEVER-SEE-THIS-abc123xyz789";
const NVD_CRED = {
  upstream: "https://services.nvd.nist.gov/rest/json/cves/2.0",
  credential: SECRET_KEY,
  allowedSubs: ["repo:org/venturi:*"],
};

// ═══════════════════════════════════════════════════════════════════════════
// ATTACK 1: A session for the credential, returned to the caller
// Attacker's goal: have the upstream set a cookie in answer to the credential
// the vault injected, and use it with no vault between it and the upstream
// ═══════════════════════════════════════════════════════════════════════════

describe("ATTACK: a session the upstream sets for the vault's credential", () => {
  it("stays in the vault: no Set-Cookie or Set-Cookie2 reaches the caller", async () => {
    const { returnedResponse } = await import("../inject.ts");
    const headers = new Headers({ "content-type": "application/json" });
    headers.append("set-cookie", "session=granted-for-the-api-key; Path=/; HttpOnly");
    headers.append("set-cookie", "csrf=abc; Path=/");
    headers.append("set-cookie2", "session2=granted; Version=1");
    const returned = await returnedResponse(new Response('{"ok": true}', { headers }), "vault");
    expect(returned.headers.get("set-cookie")).toBeNull();
    expect(returned.headers.get("set-cookie2")).toBeNull();
    expect(returned.headers.get("content-type")).toBe("application/json");
    expect(await returned.text()).toBe('{"ok": true}');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATTACK 2: Scope escalation via glob injection
// Attacker's goal: bypass scope restrictions by crafting a sub that
// exploits regex/glob parsing bugs
// ═══════════════════════════════════════════════════════════════════════════

describe("ATTACK: scope escalation via glob injection", () => {
  it("regex special chars in sub don't bypass matching", async () => {
    const { checkAccess } = await getVault();

    // Attacker tries to use regex metacharacters as their sub
    expect(checkAccess(["repo:org/venturi:read"], "repo:org/venturi:read|repo:org/secret:admin")).toBe(false);
    expect(checkAccess(["repo:org/venturi:*"], "repo:org/venturi:read\nrepo:org/secret:admin")).toBe(false);
    expect(checkAccess(["repo:org/venturi:*"], "repo:org/(.*)")).toBe(false);
  });

  it("pattern with regex metacharacters is safe", async () => {
    const { checkAccess } = await getVault();

    // Attacker convinces admin to store a pattern that looks like regex
    // The pattern should be treated as a literal glob, not regex
    expect(checkAccess(["repo:org/(.*):*"], "repo:org/venturi:read")).toBe(false);
    expect(checkAccess(["repo:org/[abc]:*"], "repo:org/a:read")).toBe(false);
  });

  it("null bytes in sub are rejected outright", async () => {
    const { checkAccess } = await getVault();

    // Null bytes in subs are always rejected — they're control characters
    // used in injection attacks (C-style string truncation)
    expect(checkAccess(["repo:org/venturi:*"], "repo:org/venturi:read\0repo:org/secret:admin")).toBe(false);
    expect(checkAccess(["repo:org/venturi:read"], "repo:org/venturi:read\0")).toBe(false);
    expect(checkAccess(["*"], "anything\0else")).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATTACK 3: Service name injection / path traversal
// Attacker's goal: access a different service's credentials by crafting
// the service name parameter
// ═══════════════════════════════════════════════════════════════════════════

describe("ATTACK: service name injection", () => {
  it("rejects path traversal attempts", async () => {
    const { validateServiceName } = await getVault();

    const attacks = [
      "../admin",
      "..%2fadmin",
      "nvd/../admin",
      "nvd/../../etc/passwd",
      "..",
      ".",
      "./nvd",
      "nvd/.",
      "%2e%2e/admin",
      "....//admin",
    ];

    for (const attack of attacks) {
      expect(validateServiceName(attack)).toBe(false);
    }
  });

  it("rejects URL-encoded attacks", async () => {
    const { validateServiceName } = await getVault();

    expect(validateServiceName("nvd%00admin")).toBe(false);  // null byte
    expect(validateServiceName("nvd\nadmin")).toBe(false);    // newline
    expect(validateServiceName("nvd\tadmin")).toBe(false);    // tab
    expect(validateServiceName("nvd admin")).toBe(false);     // space
  });

  it("rejects control characters", async () => {
    const { validateServiceName } = await getVault();

    for (let i = 0; i < 32; i++) {
      const name = "nvd" + String.fromCharCode(i) + "admin";
      expect(validateServiceName(name)).toBe(false);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATTACK 4: SSRF via upstream URL manipulation
// Attacker's goal: make the vault fetch from an internal service
// (metadata endpoint, localhost, private network)
//
// This block used to test a check of how a URL's host is spelled
// (`validateUpstreamUrl`), which nothing called. What holds the goal off is
// three things, and none reads a host's spelling:
//
//   - the vault requests the declared base and no other: an upstream stored
//     beside a credential is compared with it and never requested (ADR-0082
//     §2; test/routes/vault-proxy-do-backed.test.ts, "a credential is only
//     sent to the upstream it was stored for");
//   - a caller chooses the path and the query of a request, never its host
//     (the tests here);
//   - which addresses a host may name is held where the request is made, on
//     what the name resolves to. Under workerd the service the gateway's
//     requests go to allows public addresses only (lint:bundle-isolation
//     Inv 22), and lint/test/workerd-outbound-addresses.test.mjs watches
//     workerd dial none of the addresses this block listed: loopback and
//     its shorthands, the private ranges, the metadata address, each as an
//     IPv4 address written in IPv6, and a name that resolves to one.
// ═══════════════════════════════════════════════════════════════════════════

describe("ATTACK: SSRF via upstream URL", () => {
  const BASES = [
    "https://api.example.com",
    "https://api.example.com/",
    "https://api.example.com/v1",
    "https://api.example.com:8443/v1/",
  ];
  // What `parseVaultProxyPath` can hand on: nothing, or a path from its first
  // slash. Each of these would name another host if it could reach one.
  const PATHS = [
    "",
    "/",
    "//evil.example/x",
    "/@evil.example",
    "/x@evil.example:443/",
    "/\\evil.example",
    "/.evil.example",
    "/%2f%2fevil.example",
    "/..//evil.example",
    "/https://evil.example/",
  ];
  // What `new URL(request.url).search` can be: nothing, or a query from its `?`.
  const SEARCHES = ["", "?", "?@evil.example", "?x=//evil.example", "?x=https://evil.example/"];

  // The base's own path, as a parser writes it, without its trailing slashes.
  const basePath = (base: string) => new URL(base).pathname.replace(/\/+$/, "");
  // Whether a request to `url` is made at `base` or beneath it: the same
  // origin, and the base's path or a path under it.
  const beneath = (url: string, base: string) => {
    const made = new URL(url);
    const under = basePath(base);
    return made.origin === new URL(base).origin && (made.pathname === under || made.pathname.startsWith(`${under}/`));
  };
  // The one path above with a `..` segment. It climbs out of a base that has
  // a path of its own, and a base with none has nothing above it.
  const CLIMBS = "/..//evil.example";
  const leaves = (base: string, path: string) => path === CLIMBS && basePath(base) !== "";

  it("a caller's path and query never change the host a request goes to, nor take it out of the declared base", async () => {
    const { upstreamBaseRefusal, upstreamUrl, InjectionRefused } = await import("../inject.ts");
    for (const base of BASES) {
      expect(upstreamBaseRefusal(base), base).toBeNull();
      for (const path of PATHS) {
        for (const search of SEARCHES) {
          if (leaves(base, path)) {
            expect(() => upstreamUrl(base, path, search), `${base} ${path}`).toThrow(InjectionRefused);
            continue;
          }
          const url = upstreamUrl(base, path, search);
          expect(beneath(url, base), url).toBe(true);
        }
      }
    }
  });

  it("nor does a credential injected into the query", async () => {
    const { injectCredential, InjectionRefused } = await import("../inject.ts");
    for (const base of BASES) {
      for (const path of PATHS) {
        for (const search of SEARCHES) {
          const inject = () => injectCredential({
            injection: { kind: "queryParam", name: "@evil.example/?key" },
            credential: "@evil.example/#",
            username: "svc",
            upstreamBase: base,
            request: { method: "GET", upstreamPath: path, search, headers: [] },
          });
          if (leaves(base, path)) {
            expect(inject, `${base} ${path}`).toThrow(InjectionRefused);
            continue;
          }
          const out = inject();
          expect(beneath(out.url, base), out.url).toBe(true);
        }
      }
    }
  });

  it("a path that climbs out of the declared base is refused, however its `..` is spelled", async () => {
    const { upstreamUrl, InjectionRefused } = await import("../inject.ts");
    const base = "https://api.example.com/v1";
    // A URL parser reads each of these as a `..` segment, or as two.
    for (const path of [
      "/..",
      "/../admin",
      "/x/../../admin",
      "/%2e%2e/admin",
      "/.%2E/admin",
      "/%2E./admin",
      // It reads a backslash as a slash in an https:// URL,
      "/..\\admin",
      // and drops a tab or a line break wherever one is.
      "/.\t./admin",
      "/.\n./admin",
    ]) {
      expect(() => upstreamUrl(base, path, ""), JSON.stringify(path)).toThrow(new InjectionRefused("the upstream path leaves the declared base"));
    }
    // What stays beneath the base is requested as the caller sent it.
    for (const path of [
      "/x/../y",
      "/./x",
      // Not a `..` segment: the parser does not decode a slash.
      "/..%2fadmin",
      "/...",
      "/..x",
    ]) {
      expect(upstreamUrl(base, path, "?a=1"), JSON.stringify(path)).toBe(`${base}${path}?a=1`);
      expect(beneath(`${base}${path}`, base), JSON.stringify(path)).toBe(true);
    }
    // A base with no path has nothing above it.
    expect(upstreamUrl("https://api.example.com", "/../admin", "")).toBe("https://api.example.com/../admin");
    expect(new URL("https://api.example.com/../admin").href).toBe("https://api.example.com/admin");
  });

  it("a path or a query that could is refused before a URL is built from it", async () => {
    const { upstreamUrl, injectCredential, InjectionRefused } = await import("../inject.ts");
    // With no slash before it, each of these would be read as part of the host.
    for (const path of ["@evil.example/", ".evil.example/", ":8443/", "evil.example"]) {
      expect(() => upstreamUrl("https://api.example.com", path, ""), path).toThrow(InjectionRefused);
      expect(() => injectCredential({
        injection: { kind: "authorizationBearer" },
        credential: "secret",
        username: "svc",
        upstreamBase: "https://api.example.com",
        request: { method: "GET", upstreamPath: path, search: "", headers: [] },
      }), path).toThrow(InjectionRefused);
    }
    for (const search of ["@evil.example/", "x=1", "#"]) {
      expect(() => upstreamUrl("https://api.example.com", "", search), search).toThrow(InjectionRefused);
    }
  });

  it("blocks non-HTTPS (downgrade attack)", async () => {
    const { upstreamBaseRefusal } = await import("../inject.ts");
    for (const base of ["http://api.example.com/data", "ftp://api.example.com/data", "javascript:alert(1)", "data:text/html,<script>"]) {
      expect(upstreamBaseRefusal(base), base).toBe("must be an https:// URL, since a credential is sent to it");
    }
  });

  it("blocks URLs with credentials in userinfo", async () => {
    const { upstreamBaseRefusal } = await import("../inject.ts");
    expect(upstreamBaseRefusal("https://admin:password@api.example.com/")).toBe("must not hold a username or a password");
    expect(upstreamBaseRefusal("https://user@api.example.com/")).toBe("must not hold a username or a password");
  });

  it("a credential is not stored for an upstream no declaration can name", async () => {
    const { validateCredentialPayload } = await getVault();
    for (const upstream of ["http://api.example.com", "https://admin:password@api.example.com/", "https://api.example.com/v1?key=x", "https://API.example.com", ""]) {
      const v = validateCredentialPayload({ upstream, credential: "k", allowedSubs: ["*"] });
      expect(v.ok, upstream).toBe(false);
      if (!v.ok) expect(v.reason, upstream).toMatch(/^upstream /);
    }
    expect(validateCredentialPayload({ upstream: "https://api.example.com/v1", credential: "k", allowedSubs: ["*"] })).toEqual({ ok: true });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATTACK 5: Header injection via credential values
// Attacker's goal: if they compromise the admin flow and store a
// credential with CRLF-injected headers, can they inject extra headers?
// ═══════════════════════════════════════════════════════════════════════════

describe("ATTACK: header injection via stored credential", () => {
  // Was `expect(true).toBe(true)` whichever way it went. Now both places a
  // line break could get in refuse it.
  it("a credential holding CR or LF is refused when stored", async () => {
    const { validateCredentialPayload } = await getVault();
    for (const credential of ["legit-key\r\nX-Injected: evil-value", "a\nb", "a\rb", "a\u0000b"]) {
      const v = validateCredentialPayload({ upstream: "https://api.example.com", credential, allowedSubs: ["*"] });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.reason).toMatch(/CR, LF or NUL/);
    }
  });

  it("and refused again if one reaches the injection, instead of ending the header", async () => {
    const { injectCredential, InjectionRefused } = await import("../inject.ts");
    let thrown: unknown;
    try {
      injectCredential({
        injection: { kind: "headerNamed", name: "X-Api-Key" },
        credential: "legit-key\r\nX-Injected: evil-value",
        username: "svc",
        upstreamBase: "https://api.example.com",
        request: { method: "GET", upstreamPath: "", search: "", headers: [] },
      });
    } catch (e) {
      thrown = e;
    }
    // The vault holds a secret to `secretRefusal` before it injects one, so
    // one reaching the injection is the vault's broken invariant, not the
    // caller's request: an Error, never an `InjectionRefused`, whose reason a
    // caller is told.
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(InjectionRefused);
    expect((thrown as Error).message).toBe("the credential holds a CR, LF or NUL, which a header cannot carry");
  });

  // The Durable Object holds a secret it has decrypted to `secretRefusal`
  // before it injects one, and refuses the call as its own failure when it
  // fails (test/vault-store.test.ts). A secret is a value the store would
  // refuse exactly when the use refuses it, so the two cannot differ.
  it("is the same rule when the vault stores a secret and when it is about to use one", async () => {
    const { secretRefusal, validateCredentialPayload } = await getVault();
    const secrets: Array<{ credential: string; username?: string }> = [
      { credential: "" },
      { credential: "a\r\nb" },
      { credential: "a\u0000b" },
      { credential: "ok", username: "u\nser" },
      { credential: "x".repeat(8 * 1024 + 1) },
      { credential: "ok", username: "u".repeat(257) },
      { credential: "ok" },
      { credential: "ok", username: "user" },
    ];
    for (const secret of secrets) {
      const stored = validateCredentialPayload({ upstream: "https://api.example.com", allowedSubs: ["*"], ...secret });
      expect(stored.ok ? null : stored.reason, JSON.stringify(secret).slice(0, 60)).toBe(secretRefusal(secret));
    }
    expect(secretRefusal({ credential: "ok", username: 7 })).toBe("username must be a string");
    expect(secretRefusal({})).toBe("credential must be a non-empty string");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATTACK 6: Timing side-channel on scope check
// Attacker's goal: determine valid scope patterns by measuring response time
// ═══════════════════════════════════════════════════════════════════════════

describe("ATTACK: ReDoS via crafted glob patterns", () => {
  it("rejects catastrophic backtracking patterns in reasonable time", async () => {
    const { checkAccess } = await getVault();

    // Classic ReDoS: pattern with nested quantifiers
    const evilPattern = "a*".repeat(20) + "b";
    const evilInput = "a".repeat(100);

    const start = performance.now();
    checkAccess([evilPattern], evilInput);
    const elapsed = performance.now() - start;

    // Should complete in under 100ms — ReDoS would take seconds/minutes
    expect(elapsed).toBeLessThan(100);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATTACK 7: Cross-service credential leak via proxy request
// Attacker's goal: request service A but somehow get service B's headers
// ═══════════════════════════════════════════════════════════════════════════

describe("ATTACK: cross-service credential isolation", () => {
  it("the injection uses only the credential and upstream it is given", async () => {
    const { injectCredential } = await import("../inject.ts");
    const out = injectCredential({
      injection: { kind: "headerNamed", name: "X-Api-Key-A" },
      credential: "secret-A",
      username: "a",
      upstreamBase: "https://api-a.example.com",
      request: { method: "GET", upstreamPath: "/a", search: "", headers: [["X-Api-Key-B", "secret-B"]] },
    });
    expect(out.url).toBe("https://api-a.example.com/a");
    expect(out.headers).toContainEqual(["x-api-key-a", "secret-A"]);
    // A header the caller sent is the caller's, not another service's vault entry.
    expect(out.headers.filter(([, v]) => v === "secret-B")).toEqual([["x-api-key-b", "secret-B"]]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATTACK 8: Error message credential leak
// Attacker's goal: trigger an error that includes the API key in the message
// ═══════════════════════════════════════════════════════════════════════════

describe("ATTACK: error message credential extraction", () => {
  it("forbidden error does not reveal allowed patterns", async () => {
    const { buildErrorResponse } = await getVault();

    const err = buildErrorResponse("forbidden", "attacker:evil", "nvd", NVD_CRED);
    const json = JSON.stringify(err);

    expect(json).not.toContain(SECRET_KEY);
    expect(json).not.toContain("repo:org/venturi");  // don't reveal scope patterns
    expect(json).not.toContain(NVD_CRED.upstream);   // don't reveal upstream URL
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATTACK 9: Credential-payload DoS via an oversized payload (cloister-21b5eb)
// Attacker's goal: putCredential with a megabyte secret, blocking the
// single-threaded vault DO on encrypt + SQL write while queueing every
// co-resident call. Closed by validateCredentialPayload at the input
// boundary. Per dos-friend pilot finding F4.
// ═══════════════════════════════════════════════════════════════════════════

describe("ATTACK: credential-payload DoS", () => {
  it("rejects an oversized secret", async () => {
    const { validateCredentialPayload, CREDENTIAL_LIMITS } = await getVault();
    const oversized = "x".repeat(CREDENTIAL_LIMITS.MAX_CREDENTIAL_BYTES + 1);
    const v = validateCredentialPayload({ upstream: "https://api.example.com", credential: oversized, allowedSubs: [] });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(/credential too long/);
  });

  it("rejects an oversized username", async () => {
    const { validateCredentialPayload, CREDENTIAL_LIMITS } = await getVault();
    const v = validateCredentialPayload({
      upstream: "https://api.example.com",
      credential: "k",
      username: "u".repeat(CREDENTIAL_LIMITS.MAX_USERNAME_BYTES + 1),
      allowedSubs: [],
    });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(/username too long/);
  });

  it("rejects an empty secret", async () => {
    const { validateCredentialPayload } = await getVault();
    const v = validateCredentialPayload({ upstream: "https://api.example.com", credential: "", allowedSubs: [] });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(/non-empty/);
  });

  it("rejects too many allowedSubs", async () => {
    const { validateCredentialPayload, CREDENTIAL_LIMITS } = await getVault();
    const subs = Array.from(
      { length: CREDENTIAL_LIMITS.MAX_ALLOWED_SUBS_COUNT + 1 },
      (_, i) => `repo:x/y${i}:*`,
    );
    const v = validateCredentialPayload({ upstream: "https://api.example.com", credential: "k", allowedSubs: subs });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(/too many allowedSubs/);
  });

  it("accepts realistic credential shapes (NVD-shaped)", async () => {
    const { validateCredentialPayload } = await getVault();
    const v = validateCredentialPayload(NVD_CRED);
    expect(v.ok).toBe(true);
  });

  it("counts bytes in UTF-8, not code units", async () => {
    const { validateCredentialPayload, CREDENTIAL_LIMITS } = await getVault();
    // 💀 is 4 bytes in UTF-8. ceil(MAX/4)+1 chars exceeds the cap.
    const chars = Math.ceil(CREDENTIAL_LIMITS.MAX_CREDENTIAL_BYTES / 4) + 1;
    const v = validateCredentialPayload({ upstream: "https://api.example.com", credential: "💀".repeat(chars), allowedSubs: [] });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(/credential too long/);
  });
});
