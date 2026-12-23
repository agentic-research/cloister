// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors

/**
 * kek-source.test.ts — unit tests for the pluggable KEK source.
 *
 * These tests exercise the URL-driven resolver in isolation, with
 * fake env shapes and stub Fetcher bindings. The actual macOS Keychain
 * round-trip is gated behind a separate end-to-end test (run manually
 * via the dogfood smoke described in ADR-0014). The worker tests' vault
 * reads its key from the pool's KEK_HELPER (vitest.config.ts), which
 * answers as ley-line-open's helper does: 401 to a request without the
 * caller token it is given, and the key's bytes as
 * `application/octet-stream`; that helper is tested in its repository
 * (ley-line-open:rs/ll-open/sign/src/host/server.rs).
 */

import { describe, expect, it } from "vitest";

import { bearerTokenProblem, buildKekSource, HELPER_SCHEMES, helperScheme, type KekSourceEnv } from "../kek-source.ts";

/** A key given as text: its UTF-8 bytes. */
const text = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Bytes that are not UTF-8: a lone 0xff, a NUL, a broken two-byte sequence, a line feed. */
const NOT_UTF8 = Uint8Array.from([0xff, 0x00, 0xc3, 0x28, 0x0a]);

/** Where a test's port says the vault's host dials KEK_HELPER. */
const HELPER_AUTHORITY = "127.0.0.1:8786";

/**
 * The caller token a test's port binds as KEK_HELPER_TOKEN, made when the
 * file loads, so no file holds it. A version 4 UUID is hex digits and "-",
 * a bearer token as RFC 6750 §2.1 writes one.
 */
const TOKEN = crypto.randomUUID();

/**
 * The port a test gives the source: each text in `texts` under its name,
 * `helper` as KEK_HELPER, dialled at HELPER_AUTHORITY, and `helperToken` as
 * the caller token KEK_HELPER_TOKEN binds, none when it is null.
 */
function kekEnv(texts: Readonly<Record<string, string>> = {}, helper?: KekSourceEnv["helper"], helperToken: string | null = TOKEN): KekSourceEnv {
  return {
    text: (name) => (Object.hasOwn(texts, name) ? texts[name] : undefined),
    helper,
    helperToken: helperToken ?? undefined,
    helperUrl: (path) => `http://${HELPER_AUTHORITY}${path}`,
  };
}

/** A KEK_HELPER that answers each request with what `handler` makes of it. */
function fakeHelper(handler: (req: Request) => Response): Fetcher {
  return {
    fetch: async (input: RequestInfo, init?: RequestInit) => handler(new Request(input, init)),
  } as unknown as Fetcher;
}

/** A KEK_HELPER that records each request and answers with the key `body`, as the helper does. */
function recordingHelper(body = "kek"): { helper: Fetcher; seen: Request[] } {
  const seen: Request[] = [];
  return {
    seen,
    helper: fakeHelper((req) => {
      seen.push(req);
      return new Response(body);
    }),
  };
}

/** Why `promise` rejected: its message, or "resolved" when it did not. */
const rejection = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "resolved",
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );

// ── env:// ──────────────────────────────────────────────────────────────────

describe("env:// KEK source", () => {
  it("resolves the bytes of the named env binding's text, its UTF-8", async () => {
    const env = kekEnv({ MY_KEK: "super-secret-32-bytes-pretend", WIDE: "clé \u{1F511}\n" });
    await expect(buildKekSource("env://MY_KEK", env).resolve()).resolves.toEqual(text("super-secret-32-bytes-pretend"));
    // As written: a character beyond ASCII is its UTF-8, and a line feed is kept.
    await expect(buildKekSource("env://WIDE", env).resolve()).resolves.toEqual(
      Uint8Array.from([0x63, 0x6c, 0xc3, 0xa9, 0x20, 0xf0, 0x9f, 0x94, 0x91, 0x0a]),
    );
  });

  it("throws when the env binding is unset", async () => {
    const env = kekEnv();
    const src = buildKekSource("env://NOPE", env);
    await expect(src.resolve()).rejects.toThrow(/env:\/\/NOPE is unset or empty/);
  });

  it("throws when the env binding is the empty string", async () => {
    const env = kekEnv({ EMPTY: "" });
    const src = buildKekSource("env://EMPTY", env);
    await expect(src.resolve()).rejects.toThrow(/unset or empty/);
  });

  it("rejects invalid var names at construction (no shell-like chars)", () => {
    const env = kekEnv();
    expect(() => buildKekSource("env://", env)).toThrow();
    expect(() => buildKekSource("env://has spaces", env)).toThrow();
    expect(() => buildKekSource("env://semi;colon", env)).toThrow();
    expect(() => buildKekSource("env://dotted.name", env)).toThrow();
  });
});

// ── keychain:// + http(s):// via KEK_HELPER ─────────────────────────────────

describe("keychain:// + http(s):// KEK source (via KEK_HELPER)", () => {
  it("issues GET /resolve?url=<spec> against KEK_HELPER and returns body", async () => {
    let seenUrl = "";
    const env = kekEnv({}, fakeHelper(({ url }) => {
      seenUrl = url;
      return new Response("keychain-bytes-here");
    }));
    const src = buildKekSource("keychain://com.cloister/kek", env);
    await expect(src.resolve()).resolves.toEqual(text("keychain-bytes-here"));
    // Addressed to the URL the port gives: the authority the host dials (ADR-0075 §18).
    expect(seenUrl.startsWith(`http://${HELPER_AUTHORITY}/resolve?url=`)).toBe(true);
    expect(decodeURIComponent(seenUrl)).toContain("keychain://com.cloister/kek");
  });

  it("gives the bytes the helper sends, a trailing line end included", async () => {
    // ADR-0014's helper answers with the key's raw bytes, and LLO's trims
    // trailing CR and LF from what it reads, so a line end it sends is part
    // of the key (ADR-0014, amended 2026-12-23).
    const env = kekEnv({}, fakeHelper(() => new Response("abc\r\n\n\r\n")));
    await expect(buildKekSource("keychain://x", env).resolve()).resolves.toEqual(text("abc\r\n\n\r\n"));
  });

  it("gives bytes that are not UTF-8 as the helper sends them, whatever its Content-Type", async () => {
    for (const type of ["application/octet-stream", "text/plain; charset=utf-8"]) {
      const env = kekEnv({}, fakeHelper(() => new Response(NOT_UTF8, { headers: { "content-type": type } })));
      await expect(buildKekSource("keychain://x", env).resolve()).resolves.toEqual(NOT_UTF8);
    }
  });

  it("throws if KEK_HELPER is unbound", async () => {
    const src = buildKekSource("keychain://x", kekEnv());
    await expect(src.resolve()).rejects.toThrow(/KEK_HELPER service binding/);
  });

  it("throws on non-2xx helper response and does NOT leak the spec", async () => {
    const env = kekEnv({}, fakeHelper(() => new Response("not found", { status: 404 })));
    const src = buildKekSource("keychain://secret-service-name", env);
    await expect(src.resolve()).rejects.toThrow(/keychain:\/\/ lookup returned 404/);
    // The error must NOT contain the service name (potential info leak).
    try {
      await src.resolve();
    } catch (err) {
      expect((err as Error).message).not.toContain("secret-service-name");
    }
  });

  it("throws on empty helper body", async () => {
    const env = kekEnv({}, fakeHelper(() => new Response("")));
    const src = buildKekSource("keychain://x", env);
    await expect(src.resolve()).rejects.toThrow(/returned empty body/);
  });

  it("supports http:// helper URLs (treated as helper-backed)", async () => {
    const env = kekEnv({}, fakeHelper(() => new Response("http-backed-kek")));
    const src = buildKekSource("http://my-helper.local/kek", env);
    await expect(src.resolve()).resolves.toEqual(text("http-backed-kek"));
  });

  // ── cloister-1d952e: additional helper-routed schemes ─────────────
  //
  // All four extra schemes use the same HelperKekSource path the
  // keychain:// + http(s):// tests above exercise. The dispatch test
  // here proves each scheme is recognized at construction (no
  // "unsupported URL scheme" throw) AND routes through KEK_HELPER
  // with the spec passed through to the helper unchanged. Per-scheme
  // platform behavior (libsecret-tool, 1Password CLI, etc.) is the
  // HELPER's responsibility — those tests live in the helper's repo.

  it.each([
    ["secret-tool://attribute/value",  "secret-tool-kek"],
    ["op://Personal/cloister-kek",     "1password-kek"],
    ["apple-password://com.cloister",  "apple-keychain-kek"],
    ["keyring://cloister-kek",         "keyring-kek"],
  ])("routes %s through KEK_HELPER with spec preserved", async (spec, body) => {
    let seenUrl = "";
    const env = kekEnv({}, fakeHelper(({ url }) => {
      seenUrl = url;
      return new Response(body);
    }));
    const src = buildKekSource(spec, env);
    await expect(src.resolve()).resolves.toEqual(text(body));
    // The spec must reach the helper verbatim (URL-encoded). If the
    // dispatcher silently rewrote schemes (e.g. `op://` → something
    // else), this assertion would fail.
    expect(decodeURIComponent(seenUrl)).toContain(spec);
  });

  it.each([
    "secret-tool://x",
    "op://x/y",
    "apple-password://x",
    "keyring://x",
  ])("%s throws when KEK_HELPER is unbound (same error path as keychain://)", async (spec) => {
    const src = buildKekSource(spec, kekEnv());
    await expect(src.resolve()).rejects.toThrow(/KEK_HELPER service binding/);
  });

  it("HELPER_SCHEMES is the authoritative list — dispatch routes every entry", async () => {
    // Regression guard: if someone adds a scheme to HELPER_SCHEMES but
    // forgets to verify it actually dispatches, this catches it. Every
    // declared prefix MUST construct without throwing the "unsupported
    // URL scheme" error.
    for (const prefix of HELPER_SCHEMES) {
      // Minimal valid spec per scheme — `<prefix>x` is enough since we
      // only test construction routing, not the helper interaction.
      const spec = `${prefix}x`;
      expect(() => buildKekSource(spec, kekEnv())).not.toThrow(/unsupported URL scheme/);
    }
  });
});

// ── The vault's caller token (ADR-0019, amended 2026-12-23) ───────────────

describe("the caller token the vault sends KEK_HELPER", () => {
  it("is sent as Authorization: Bearer on every attempt, and the spec as the URL's query alone", async () => {
    // The helper's first answer fails, so the source asks again.
    const seen: Request[] = [];
    const env = kekEnv({}, fakeHelper((req) => {
      seen.push(req);
      return seen.length === 1 ? new Response("busy", { status: 503 }) : new Response("kek");
    }));
    await expect(buildKekSource("keychain://cloister/kek", env).resolve()).resolves.toEqual(text("kek"));
    expect(seen.map((req) => req.headers.get("authorization"))).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(seen.map((req) => req.method)).toEqual(["GET", "GET"]);
  });

  it("is asked for before any request: with no token, or the empty one, the helper is sent nothing", async () => {
    for (const token of [null, ""]) {
      const { helper, seen } = recordingHelper();
      const message = await rejection(buildKekSource("keychain://secret-service-name", kekEnv({}, helper, token)).resolve());
      expect(message).toContain("keychain:// is read by the key helper, and KEK_HELPER_TOKEN binds no caller token, so the vault asks the helper nothing");
      expect(message).not.toContain("secret-service-name");
      expect(seen).toEqual([]);
    }
  });

  it("is read by RFC 6750's grammar: one that is no bearer token is refused before any request, and neither it nor the spec is repeated", async () => {
    // A marker in each token, so a refusal that repeated the token would hold it.
    const marker = crypto.randomUUID();
    const refused = [
      ` ${marker}`, // the helper trims what it is sent, and Headers strips it too
      `${marker} `,
      `${marker}\n`,
      `${marker}\tx`,
      `${marker} x`,
      `${marker},x`, // the helper splits its tokens on commas
      `${marker}=x`, // "=" only at the end
      `=${marker}`,
      `${marker}é`,
      `${marker}"`,
    ];
    for (const token of refused) {
      const { helper, seen } = recordingHelper();
      const message = await rejection(buildKekSource("keychain://secret-service-name", kekEnv({}, helper, token)).resolve());
      expect(message.startsWith("kek-source: KEK_HELPER_TOKEN "), JSON.stringify(token)).toBe(true);
      expect(message).toContain("so the vault asks the key helper nothing");
      expect(message).not.toContain(marker);
      expect(message).not.toContain("secret-service-name");
      expect(seen).toEqual([]);
    }
  });

  it("bearerTokenProblem admits each b64token, and says why it refuses the rest", () => {
    for (const token of ["a", "Z9", "A-._~+/z", "abc=", "abc==", crypto.randomUUID(), btoa("\u0000\u00ff\u0080")]) {
      expect(bearerTokenProblem(token), JSON.stringify(token)).toBeNull();
    }
    expect(bearerTokenProblem("")).toBe("is empty");
    expect(bearerTokenProblem("=")).toBe("does not begin with a letter, digit or one of - . _ ~ + /, as RFC 6750 §2.1's b64token does");
    expect(bearerTokenProblem("ab=c")).toBe(
      "holds a character RFC 6750 §2.1's b64token does not, at offset 3: a token is letters, digits and - . _ ~ + /, then any number of =",
    );
    expect(bearerTokenProblem("ab c")).toBe(
      "holds a character RFC 6750 §2.1's b64token does not, at offset 2: a token is letters, digits and - . _ ~ + /, then any number of =",
    );
  });

  it("a 401 says the helper refused the token, a 403 that its allow-list names no prefix of the source, and neither is asked again", async () => {
    const cases = [
      [401, "kek-source: KEK_HELPER refused the vault's caller token (401): the helper's LEYLINE_SIGN_CALLER_TOKENS gives no caller the token KEK_HELPER_TOKEN binds (ADR-0019, amended 2026-12-23)"],
      [403, "kek-source: KEK_HELPER refused keychain:// (403): the helper's LEYLINE_SIGN_RESOLVE_ALLOW names no prefix of the vault's key source (threat model row 15.1)"],
    ] as const;
    for (const [status, expected] of cases) {
      let calls = 0;
      const env = kekEnv({}, fakeHelper(() => {
        calls += 1;
        return new Response(JSON.stringify({ error: "refused" }), { status });
      }));
      const message = await rejection(buildKekSource("keychain://secret-service-name", env).resolve());
      expect(message).toBe(expected);
      expect(message).not.toContain(TOKEN);
      expect(calls).toBe(1);
    }
  });

  it("is asked for by every helper scheme, and env:// asks for none", async () => {
    for (const prefix of HELPER_SCHEMES) {
      const { helper, seen } = recordingHelper();
      const message = await rejection(buildKekSource(`${prefix}x`, kekEnv({}, helper, null)).resolve());
      expect(message).toContain("KEK_HELPER_TOKEN binds no caller token");
      expect(seen).toEqual([]);
    }
    await expect(buildKekSource("env://K", kekEnv({ K: "k" }, undefined, null)).resolve()).resolves.toEqual(text("k"));
  });
});

describe("helperScheme", () => {
  it("is the helper scheme a spec starts with, as written, and null for every other", () => {
    for (const prefix of HELPER_SCHEMES) {
      expect(helperScheme(`${prefix}cloister/kek`)).toBe(prefix);
    }
    for (const spec of ["env://K", "file:///kek", "KEYCHAIN://x", " keychain://x", "dpapi://x", ""]) {
      expect(helperScheme(spec), JSON.stringify(spec)).toBeNull();
    }
  });
});

// ── Construction errors ────────────────────────────────────────────────────

describe("buildKekSource — construction errors", () => {
  it("rejects empty spec", () => {
    expect(() => buildKekSource("", kekEnv())).toThrow();
  });

  it("rejects unknown scheme", () => {
    expect(() => buildKekSource("dpapi://stuff", kekEnv())).toThrow(/unsupported URL scheme/);
  });

  it("rejects a spec missing a scheme entirely", () => {
    expect(() => buildKekSource("just-some-string", kekEnv())).toThrow(/unsupported URL scheme/);
  });

  // ADR-0014, amended 2026-12-09: no deployment path binds the disk file://
  // read, so the scheme is refused when the source is built, by name, with
  // what to use instead, and never reaches for a binding.
  it("refuses file://, saying why and naming the schemes to use instead", () => {
    for (const spec of ["file:///etc/cloister/kek.bin", "file://somehost/path", "file:///"]) {
      expect(() => buildKekSource(spec, kekEnv())).toThrow(/file:\/\/ is not supported: no deployment binds a disk/);
      expect(() => buildKekSource(spec, kekEnv())).toThrow(/use env:\/\/ or one of keychain:\/\//);
    }
  });
});
