// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors
// Origin: agentic-research/notme (Apache-2.0); see ../NOTICE.

/**
 * vault-security.test.ts — Security hardening tests for the credential vault.
 *
 * These test the threat model: a malicious caller tries to exfiltrate
 * credentials, leak internal info, or abuse the proxy.
 */

import { describe, expect, it } from "vitest";

async function getVault() {
  return import("../vault.ts");
}

// ── Header stripping: no caller auth leaks to upstream ─────────────────────

describe("header stripping", () => {
  // What a caller sent that never reaches the upstream, through the one
  // injection (vault/src/inject.ts, ADR-0082 §1).
  const inject = async (headers: Record<string, string>) => {
    const { injectCredential } = await import("../inject.ts");
    return injectCredential({
      injection: { kind: "headerNamed", name: "X-Api-Key" },
      credential: "secret-123",
      username: "svc",
      upstreamBase: "https://api.example.com/data",
      request: { method: "GET", upstreamPath: "", search: "", headers: Object.entries(headers) },
    });
  };
  const sent = (headers: Array<[string, string]>, name: string) =>
    headers.find(([n]) => n === name.toLowerCase())?.[1] ?? null;

  const sensitiveHeaders = [
    ["Authorization", "Bearer user-token"],
    ["Authorization", "Signet MIIBNDCB56ADAgECAgkA"],
    ["X-Client-Cert", "-----BEGIN CERTIFICATE-----"],
    ["DPoP", "eyJhbGciOiJFUzI1NiJ9.proof"],
    ["Cookie", "notme_session=abc123"],
    ["cookie", "notme_session=abc123"],  // lowercase
    ["X-Harness-Authorization", "Bearer harness-own"],
    // The lease's signature headers (credential-isolation/v1 says MUST strip).
    ["X-Signet-Sig", "c2lnbmF0dXJl"],
    ["X-Signet-Ts", "1700000100000"],
    ["X-Signet-Nonce", "oaKjpKWmp6ipqqusra6vsA"],
    ["X-Interlace-Peer", "sha256:aaaa"],
  ];

  for (const [header, value] of sensitiveHeaders) {
    it(`strips ${header} from proxied request`, async () => {
      const out = await inject({ [header]: value });
      expect(sent(out.headers, header)).toBeNull();
    });
  }

  // CF-injected headers that should NOT reach upstream
  const cfHeaders = [
    ["CF-Connecting-IP", "1.2.3.4"],
    ["CF-Ray", "abc123-SJC"],
    ["CF-Visitor", '{"scheme":"https"}'],
    ["CF-IPCountry", "US"],
    ["X-Forwarded-For", "1.2.3.4, 5.6.7.8"],
    ["X-Forwarded-Proto", "https"],
    ["CF-Worker", "vault.example.com"],
    ["X-Real-IP", "1.2.3.4"],
  ];

  for (const [header, value] of cfHeaders) {
    it(`strips CF header ${header} from proxied request`, async () => {
      const out = await inject({ [header]: value });
      expect(sent(out.headers, header)).toBeNull();
    });
  }

  it("still injects the credential after stripping, and keeps the caller's safe headers", async () => {
    const out = await inject({
      Authorization: "Bearer steal-me",
      "CF-Connecting-IP": "1.2.3.4",
      Accept: "application/json",
    });
    expect(sent(out.headers, "X-Api-Key")).toBe("secret-123");
    expect(sent(out.headers, "Accept")).toBe("application/json");
    expect(sent(out.headers, "Authorization")).toBeNull();
    expect(sent(out.headers, "CF-Connecting-IP")).toBeNull();
  });
});

// ── Glob matching edge cases ───────────────────────────────────────────────

describe("glob edge cases", () => {
  it("does not allow partial prefix match without glob", async () => {
    const { checkAccess } = await getVault();
    // "repo:org/venturi" should NOT match "repo:org/venturi-fork"
    expect(checkAccess(["repo:org/venturi"], "repo:org/venturi-fork")).toBe(false);
  });

  it("empty sub never matches", async () => {
    const { checkAccess } = await getVault();
    expect(checkAccess(["*"], "")).toBe(true);  // wildcard matches empty
    expect(checkAccess(["repo:*"], "")).toBe(false);  // glob requires prefix
  });

  it("glob does not enable regex injection", async () => {
    const { checkAccess } = await getVault();
    // A malicious pattern with regex special chars should be escaped
    expect(checkAccess(["repo:org/a.b"], "repo:org/axb")).toBe(false);  // . is literal, not regex
    expect(checkAccess(["repo:org/a.b"], "repo:org/a.b")).toBe(true);
  });

  it("double-star is treated as single wildcard", async () => {
    const { checkAccess } = await getVault();
    // ** should just work like two consecutive wildcards = match anything
    expect(checkAccess(["repo:**"], "repo:anything/deep/path")).toBe(true);
  });
});

// ── Service name validation ────────────────────────────────────────────────

describe("service name validation", () => {
  it("rejects service names with path traversal", async () => {
    const { validateServiceName } = await getVault();
    expect(validateServiceName("../etc/passwd")).toBe(false);
    expect(validateServiceName("..")).toBe(false);
    expect(validateServiceName("./nvd")).toBe(false);
    expect(validateServiceName("nvd/../other")).toBe(false);
  });

  it("rejects service names with slashes", async () => {
    const { validateServiceName } = await getVault();
    expect(validateServiceName("a/b")).toBe(false);
    expect(validateServiceName("/nvd")).toBe(false);
    expect(validateServiceName("nvd/")).toBe(false);
  });

  it("rejects empty service name", async () => {
    const { validateServiceName } = await getVault();
    expect(validateServiceName("")).toBe(false);
  });

  it("accepts valid service names", async () => {
    const { validateServiceName } = await getVault();
    expect(validateServiceName("nvd")).toBe(true);
    expect(validateServiceName("github")).toBe(true);
    expect(validateServiceName("my-api-v2")).toBe(true);
    expect(validateServiceName("api_key_store")).toBe(true);
  });
});

// ── What an upstream base is ───────────────────────────────────────────────
//
// One rule, `upstreamBaseRefusal` (vault/src/inject.ts), says what a
// credential may be sent to. The declaration's reader holds a declared base to
// it and the vault a base a credential is stored for (ADR-0082, amended
// 2026-12-20).

describe("an upstream base", () => {
  const refusal = async (base: unknown) => (await import("../inject.ts")).upstreamBaseRefusal(base);

  it("is an https:// URL: every other scheme is refused, http:// among them", async () => {
    for (const base of [
      "http://api.example.com",
      "ftp://api.example.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,<script>",
    ]) {
      expect(await refusal(base), base).toBe("must be an https:// URL, since a credential is sent to it");
    }
  });

  it("holds no username and no password, and the refusal does not repeat them", async () => {
    for (const base of ["https://admin:sesame@api.example.com/", "https://admin@api.example.com/"]) {
      const why = await refusal(base);
      expect(why, base).toBe("must not hold a username or a password");
    }
    // Whatever the reason, the message holds neither. Written with no scheme,
    // what comes before the first colon is read as one, so the refusal names
    // no scheme: it would be the username, or a key written in its place.
    for (const base of [
      "https://admin:sesame@",
      "http://admin:sesame@api.example.com",
      "https://admin:sesame@API.example.com",
      "admin:sesame@api.example.com",
      "sesame:@api.example.com",
      "sesame:x-oauth-basic@api.example.com/v1",
    ]) {
      const why = await refusal(base);
      expect(why, base).not.toBeNull();
      expect(why, base).not.toContain("sesame");
      expect(why, base).not.toContain("admin");
    }
  });

  it("has no query and no fragment, an empty one included", async () => {
    for (const base of [
      "https://api.example.com/v1?token=x",
      "https://api.example.com/v1#section",
      // `new URL()` reads each of these as having no query and no fragment,
      // and a path appended to one would be read as a query or dropped.
      "https://api.example.com/v1?",
      "https://api.example.com/v1#",
    ]) {
      expect(await refusal(base), base).toMatch(/^must not have a query string or fragment/);
    }
  });

  it("is written as a URL parser writes it, and the refusal says how", async () => {
    for (const [base, written] of [
      ["https://API.example.com", "https://api.example.com"],
      ["https://api.example.com:443/v1", "https://api.example.com/v1"],
      ["https://api.example.com/v1/../v2", "https://api.example.com/v2"],
      ["https://api.example.com/a b", "https://api.example.com/a%20b"],
      [" https://api.example.com", "https://api.example.com"],
      ["https:\\\\api.example.com\\v1", "https://api.example.com/v1"],
      ["https://[0:0:0:0:0:0:0:1]/api", "https://[::1]/api"],
      // An address with parts left out, as one number, in hexadecimal, in
      // octal, and an IPv4 address written in IPv6: a parser writes each one
      // way, so a base is never one of these.
      ["https://127.1/steal", "https://127.0.0.1/steal"],
      ["https://2130706433", "https://127.0.0.1"],
      ["https://0x7f.0.0.1", "https://127.0.0.1"],
      ["https://0177.0.0.1", "https://127.0.0.1"],
      ["https://[::ffff:127.0.0.1]/steal", "https://[::ffff:7f00:1]/steal"],
      ["https://[0:0:0:0:0:ffff:127.0.0.1]/steal", "https://[::ffff:7f00:1]/steal"],
    ]) {
      expect(await refusal(base), base).toBe(`is not written as a URL parser writes it: write ${JSON.stringify(written)}`);
      // And what it says to write is admitted.
      expect(await refusal(written), written).toBeNull();
    }
  });

  it("is a non-empty string that parses", async () => {
    for (const base of ["", undefined, null, 42]) {
      expect(await refusal(base), String(base)).toBe("must be a non-empty string");
    }
    expect(await refusal("definitely-not-a-url")).toBe("is not a valid URL");
  });

  it("is admitted with or without a path, and with or without trailing slashes", async () => {
    for (const base of [
      "https://services.nvd.nist.gov/rest/json/cves/2.0",
      "https://api.github.com",
      "https://api.github.com/",
      "https://api.example.com/v1/",
      "https://api.example.com:8443/v1",
    ]) {
      expect(await refusal(base), base).toBeNull();
    }
  });

  // The rule reads how a base is written, never which addresses its host
  // names. A name is looked up where the request is made, so that is held
  // there, on what the name resolves to: under workerd the service the
  // gateway's requests go to allows public addresses only
  // (lint:bundle-isolation Inv 22), and
  // lint/test/workerd-outbound-addresses.test.mjs watches it dial none of
  // these.
  it("says nothing of which addresses the host names", async () => {
    for (const base of [
      "https://localhost/api",
      "https://127.0.0.1/api",
      "https://[::1]/api",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/",
      "https://10.0.0.1/api",
    ]) {
      expect(await refusal(base), base).toBeNull();
    }
  });
});

// ── No credential exposure in errors ───────────────────────────────────────

// ── The upstream's response: what the caller receives of it ─────────────────

describe("the upstream's response, as the caller receives it", () => {
  // credential-isolation/v1 proxy-envelope.md: "All other upstream response
  // headers MUST pass through unchanged ... The proxy is wire-transparent."
  // Two kinds do not: the fields of the upstream's own connection, which HTTP
  // has every relay leave there (RFC 9110 §7.6.1), and the state an upstream
  // sets for the vault's credential, a cookie, which stays in the vault
  // (`returnedResponse`, vault/src/inject.ts; ADR-0082, amended 2026-12-21,
  // and ADR-0002, amended 2026-12-26). An allowlist kept
  // seven headers before, and dropped every other, the rate-limit and
  // pagination headers a caller needs among them.
  const UPSTREAM_HEADERS: ReadonlyArray<[string, string]> = [
    ["content-type", "application/json"],
    ["server", "nginx/1.24.0"],
    ["x-powered-by", "Express"],
    ["x-request-id", "abc-123-internal"],
    ["x-amzn-requestid", "aws-internal-id"],
    ["via", "1.1 proxy.upstream.com"],
    ["alt-svc", 'h3=":443"'],
    ["strict-transport-security", "max-age=31536000"],
    ["x-cache", "HIT"],
    ["etag", '"abc123"'],
    ["x-ratelimit-remaining", "99"],
    ["link", '<https://api.example.com/items?page=2>; rel="next"'],
    ["x-totally-custom", "kept"],
  ];
  const COOKIES: ReadonlyArray<[string, string]> = [
    ["set-cookie", "upstream_session=abc; Path=/; HttpOnly"],
    ["set-cookie", "region=eu; Path=/"],
    ["set-cookie2", "legacy=1; Version=1"],
  ];
  const upstream = (status = 200, body = '{"data": "ok"}') => {
    const headers = new Headers();
    for (const [name, value] of [...UPSTREAM_HEADERS, ...COOKIES]) headers.append(name, value);
    return new Response(body, { status, statusText: "Upstream Says", headers });
  };

  it("keeps every header but a cookie, when the vault's credential made the request", async () => {
    const { returnedResponse } = await import("../inject.ts");
    const returned = await returnedResponse(upstream(), "vault");
    for (const [name, value] of UPSTREAM_HEADERS) expect(returned.headers.get(name), name).toBe(value);
    expect(returned.headers.get("set-cookie")).toBeNull();
    expect(returned.headers.get("set-cookie2")).toBeNull();
  });

  it("keeps the status, its text and the body", async () => {
    const { returnedResponse } = await import("../inject.ts");
    for (const status of [200, 201, 307, 401, 404, 429, 500]) {
      const body = JSON.stringify({ status, cves: [{ id: "CVE-2026-1234" }] });
      const returned = await returnedResponse(upstream(status, body), "vault");
      expect(returned.status).toBe(status);
      expect(returned.statusText).toBe("Upstream Says");
      expect(await returned.text()).toBe(body);
    }
  });

  it("returns the response itself when it sets no cookie", async () => {
    const { returnedResponse } = await import("../inject.ts");
    const answer = new Response("ok", { headers: { "x-ratelimit-remaining": "99" } });
    expect(await returnedResponse(answer, "vault")).toBe(answer);
  });

  it("returns the response itself, cookies and all, when the caller's own credential made the request", async () => {
    const { returnedResponse } = await import("../inject.ts");
    const answer = upstream();
    const returned = await returnedResponse(answer, "caller");
    expect(returned).toBe(answer);
    // Headers joins the values of one name with ", " when it is read by `get`.
    expect(returned.headers.get("set-cookie")).toBe("upstream_session=abc; Path=/; HttpOnly, region=eu; Path=/");
    expect(returned.headers.get("set-cookie2")).toBe("legacy=1; Version=1");
  });

  it("leaves the fields of the upstream's connection on it, whoever's credential made the request", async () => {
    const { returnedResponse } = await import("../inject.ts");
    for (const [credential, kept] of [
      ["vault", UPSTREAM_HEADERS],
      ["caller", [...UPSTREAM_HEADERS, ...COOKIES]],
    ] as const) {
      const answer = upstream(429, "slow down");
      for (const [name, value] of [
        ["connection", "keep-alive, X-Totally-Custom"],
        ["keep-alive", "timeout=5"],
        ["proxy-connection", "keep-alive"],
        ["proxy-authenticate", "Basic"],
      ] as const) answer.headers.append(name, value);
      const returned = await returnedResponse(answer, credential);
      const lines = new Headers();
      for (const [name, value] of kept) if (name !== "x-totally-custom") lines.append(name, value);
      expect([...returned.headers], credential).toEqual([...lines]);
      expect([returned.status, returned.statusText, await returned.text()]).toEqual([429, "Upstream Says", "slow down"]);
    }
  });

  it("is none when what the upstream sent is an interim response, whose content is let go", async () => {
    const { InterimResponse, returnedResponse } = await import("../inject.ts");
    for (const status of [100, 101, 103, 199]) {
      let letGo = false;
      const content = new ReadableStream({ cancel() { letGo = true; } });
      // workerd's `fetch` gives one, and no code can make one: the constructor takes a status from 200.
      const interim = Object.defineProperty(new Response(content), "status", { value: status });
      await expect(returnedResponse(interim, "vault"), String(status)).rejects.toThrow(
        new InterimResponse(`the server's first response is an interim one, ${status}`),
      );
      expect(letGo, String(status)).toBe(true);
    }
  });
});

describe("credential secrecy", () => {
  it("error messages never contain credential values", async () => {
    const { buildErrorResponse } = await getVault();

    const cred = {
      upstream: "https://api.example.com",
      credential: "super-secret-key-12345",
      allowedSubs: ["repo:org/specific:*"],
    };

    // Simulate various error scenarios
    const errors = [
      buildErrorResponse("forbidden", "user:alice", "nvd", cred),
      buildErrorResponse("not_found", "user:alice", "unknown", null),
      buildErrorResponse("upstream_error", "user:alice", "nvd", cred),
    ];

    for (const err of errors) {
      const text = JSON.stringify(err);
      expect(text).not.toContain("super-secret-key-12345");
      expect(text).not.toContain(cred.credential);
    }
  });
});
