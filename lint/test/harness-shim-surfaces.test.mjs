// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness shim forwards a request to the surfaces of the gateway it is
// given alone: its MCP edge (`/mcp`) and its vault proxy (`/vault/proxy/…`), the
// paths src/manifest/route-paths.ts writes and the gateway's routes read, and,
// where `HARNESS_SHIM_SURFACES` names it, its OCI registry (`/v2/…`), whose own
// list says which of its requests the shim signs
// (lint/test/harness-shim-registry.test.mjs). It answers any other path itself,
// and a target that is not a path, before it asks for a certificate (ADR-0040,
// amended 2026-12-23 and three times 2026-12-26). It reads the target onto the
// gateway's origin with the URL parser, and signs the URL it sends, as Node's
// client writes it on the request line. It follows no redirect: a 3xx the
// gateway answers with is the answer it relays. Each answer on `/mcp` is
// relayed once its receipt verifies (lint/test/harness-shim-receipts.test.mjs),
// so the stand-in gateway signs each answer as the gateway's edge does.
//
// node:test, NOT vitest: the shim is a host-side Node program, and the worker
// tests run inside workerd, where `node:http.createServer` throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, Server } from "node:http";
import { text } from "node:stream/consumers";

import { createShimServer, forwarded, HARNESS_SURFACES, startShim } from "../../src/harness-shim/index.ts";
import { FIXED_MOUNTS } from "../../src/manifest/route-claims.ts";
import { MCP_PATH, VAULT_PROXY_PREFIX } from "../../src/manifest/route-paths.ts";
import { freePort } from "../../cli/test/cluster/free-ports.mjs";
import { answerTo, askingShim, closed, listening, runIdentity, signedByItsLease } from "./fixtures/harness-shim.mjs";
import { pinOf, receiptKey, receiptingGateway } from "./fixtures/receipting-gateway.mjs";

const GATEWAY = "http://127.0.0.1:8787";

/** What the shim does with a request to each surface: whether it signs it, and holds its answer to a receipt. */
const MCP = { surface: "mcp", signed: true, receipted: true };
const VAULT = { surface: "vault", signed: true, receipted: false };
/** A request of a push to the registry, and any other. */
const PUSH = { surface: "oci", signed: true, receipted: true };
const READ = { surface: "oci", signed: false, receipted: false };

/** A shim's configuration, as far as it says where a request goes. */
const givenSurfaces = (/** @type {readonly import("../../src/harness-shim/index.ts").Surface[]} */ surfaces) =>
  ({ cloisterBaseUrl: GATEWAY, surfaces });

test("a target is read onto the gateway's origin, and forwarded only to a surface", () => {
  /** @type {[string, ReturnType<typeof forwarded>][]} */
  const table = [
    ["/mcp", { url: `${GATEWAY}/mcp`, ...MCP }],
    ["/mcp?cursor=a%20b", { url: `${GATEWAY}/mcp?cursor=a%20b`, ...MCP }],
    // Node's fetch sends neither a `?` with no query after it nor a fragment.
    ["/mcp?", { url: `${GATEWAY}/mcp`, ...MCP }],
    ["/mcp#part", { url: `${GATEWAY}/mcp`, ...MCP }],
    ["/vault/proxy/anthropic/v1/messages", { url: `${GATEWAY}/vault/proxy/anthropic/v1/messages`, ...VAULT }],
    ["/vault/proxy/anthropic", { url: `${GATEWAY}/vault/proxy/anthropic`, ...VAULT }],
    ["/vault/proxy/", { url: `${GATEWAY}/vault/proxy/`, ...VAULT }],
    // The path as the parser leaves it, which is the one the gateway reads.
    ["/vault/proxy/svc/../../../mcp", { url: `${GATEWAY}/mcp`, ...MCP }],
    ["/vault\\proxy/svc", { url: `${GATEWAY}/vault/proxy/svc`, ...VAULT }],
    ["/vault/proxy/../../oauth/token", "no surface"],
    ["/", "no surface"],
    ["/health", "no surface"],
    ["/oauth/token", "no surface"],
    ["/identity/token", "no surface"],
    // A surface this shim is not given.
    ["/v2/", "no surface"],
    ["/v2/app/blobs/uploads/", "no surface"],
    ["/interlace/peers/sha256%3Aab", "no surface"],
    ["/interlace/ca-bundle", "no surface"],
    ["/.well-known/interlace/index.json", "no surface"],
    ["/mcp/", "no surface"],
    ["/MCP", "no surface"],
    ["//mcp", "no surface"],
    ["/vault/proxy", "no surface"],
    ["/vault/proxyx/svc", "no surface"],
    // A target in absolute-form or asterisk-form is no path.
    ["http://127.0.0.1:8787/mcp", "not a path"],
    ["https://elsewhere.example/mcp", "not a path"],
    ["*", "not a path"],
    ["mcp", "not a path"],
    ["", "not a path"],
  ];
  for (const [target, expected] of table) {
    // Neither surface asks which method a request is by.
    for (const method of ["GET", "POST", "DELETE"]) {
      assert.deepEqual(forwarded(givenSurfaces(HARNESS_SURFACES), method, target), expected, `${method} ${JSON.stringify(target)}`);
    }
  }
});

test("a shim forwards a request to the surfaces it is given, and to no other", () => {
  /** @type {[import("../../src/harness-shim/index.ts").Surface, string][]} */
  const targets = [["mcp", "/mcp"], ["vault", "/vault/proxy/svc/v1/messages"], ["oci", "/v2/"]];
  /** @type {(readonly import("../../src/harness-shim/index.ts").Surface[])[]} */
  const given = [
    HARNESS_SURFACES, ["mcp"], ["vault"], ["oci"], ["mcp", "oci"], ["vault", "oci"], ["mcp", "vault", "oci"],
  ];
  for (const surfaces of given) {
    for (const [surface, target] of targets) {
      const read = forwarded(givenSurfaces(surfaces), "GET", target);
      assert.equal(typeof read === "string" ? read : read.surface, surfaces.includes(surface) ? surface : "no surface", `${surfaces}: ${target}`);
    }
  }
  assert.deepEqual(HARNESS_SURFACES, ["mcp", "vault"], "what a harness uses, which a run gives its shim by giving it no list");
});

test("on the registry the requests of a push are signed and owe a receipt, and any other is neither", () => {
  const DIGEST = `sha256:${"a".repeat(64)}`;
  /** @type {[string, string, ReturnType<typeof forwarded>][]} */
  const table = [
    ["POST", "/v2/app/blobs/uploads/", { url: `${GATEWAY}/v2/app/blobs/uploads/`, ...PUSH }],
    ["POST", `/v2/app/blobs/uploads/?digest=${DIGEST}`, { url: `${GATEWAY}/v2/app/blobs/uploads/?digest=${DIGEST}`, ...PUSH }],
    ["POST", "/v2/team/app/blobs/uploads/", { url: `${GATEWAY}/v2/team/app/blobs/uploads/`, ...PUSH }],
    ...["GET", "HEAD", "PATCH", "PUT", "DELETE"].map((method) => /** @type {[string, string, ReturnType<typeof forwarded>]} */ (
      [method, "/v2/app/blobs/uploads/one", { url: `${GATEWAY}/v2/app/blobs/uploads/one`, ...PUSH }]
    )),
    ["PUT", "/v2/app/manifests/1.0", { url: `${GATEWAY}/v2/app/manifests/1.0`, ...PUSH }],
    ["PUT", `/v2/team/app/manifests/${DIGEST}`, { url: `${GATEWAY}/v2/team/app/manifests/${DIGEST}`, ...PUSH }],
    // The path as the parser leaves it.
    ["PUT", "/v2/app/tags/../manifests/1.0", { url: `${GATEWAY}/v2/app/manifests/1.0`, ...PUSH }],
    ["GET", "/v2", { url: `${GATEWAY}/v2`, ...READ }],
    ["GET", "/v2/", { url: `${GATEWAY}/v2/`, ...READ }],
    ["HEAD", "/v2/", { url: `${GATEWAY}/v2/`, ...READ }],
    ["GET", "/v2/_catalog?n=10", { url: `${GATEWAY}/v2/_catalog?n=10`, ...READ }],
    ["GET", "/v2/app/tags/list", { url: `${GATEWAY}/v2/app/tags/list`, ...READ }],
    ["GET", "/v2/app/manifests/1.0", { url: `${GATEWAY}/v2/app/manifests/1.0`, ...READ }],
    ["HEAD", "/v2/app/manifests/1.0", { url: `${GATEWAY}/v2/app/manifests/1.0`, ...READ }],
    ["GET", `/v2/app/blobs/${DIGEST}`, { url: `${GATEWAY}/v2/app/blobs/${DIGEST}`, ...READ }],
    ["HEAD", `/v2/app/blobs/${DIGEST}`, { url: `${GATEWAY}/v2/app/blobs/${DIGEST}`, ...READ }],
    // What the registry has nothing for, which it answers itself.
    ["DELETE", "/v2/app/manifests/1.0", { url: `${GATEWAY}/v2/app/manifests/1.0`, ...READ }],
    ["GET", `/v2/app/referrers/${DIGEST}`, { url: `${GATEWAY}/v2/app/referrers/${DIGEST}`, ...READ }],
    ["GET", "/v2/app/blobs/uploads/", { url: `${GATEWAY}/v2/app/blobs/uploads/`, ...READ }],
    ["GET", "/v2x", "no surface"],
    ["GET", "/V2/", "no surface"],
    ["GET", "//v2/", "no surface"],
    ["PUT", "/v2/../oauth/token", "no surface"],
  ];
  for (const [method, target, expected] of table) {
    assert.deepEqual(forwarded(givenSurfaces(["oci"]), method, target), expected, `${method} ${target}`);
  }
});

test("the surfaces are the paths the gateway's routes read", () => {
  assert.equal(MCP_PATH, "/mcp");
  assert.equal(VAULT_PROXY_PREFIX, "/vault/proxy/");
  assert.equal(FIXED_MOUNTS.ociRegistry.path, "/v2");
});

/**
 * A stand-in for the gateway, which records each request as it arrives and
 * signs each answer's receipt, and a shim in front of it, holding receipts to
 * its key, whose certificate source counts what it is asked.
 */
async function shimBeforeGateway(t) {
  const { identity, publicKey } = await runIdentity();
  const key = await receiptKey();
  const { server: gateway, arrived } = receiptingGateway({ key, answer: () => new Response("ok") });
  const gatewayOrigin = `http://127.0.0.1:${await listening(gateway)}`;
  const asked = { count: 0 };
  const shim = createShimServer(
    { port: 0, cloisterBaseUrl: gatewayOrigin, surfaces: HARNESS_SURFACES, preserveAuth: false, receipts: pinOf(key), receiptLog: null },
    () => {
      asked.count += 1;
      return identity;
    },
  );
  const shimPort = await listening(shim);
  t.after(async () => {
    await closed(shim);
    await closed(gateway);
  });
  return { arrived, asked, gatewayOrigin, publicKey, shimPort };
}

/**
 * Send the shim a request whose target is written as given, which `fetch`
 * would rewrite: http.request writes its path on the request line as it is.
 */
function sendAsWritten(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, agent: false, timeout: 5_000 }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        contentType: res.headers["content-type"],
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    // A deadline, so a shim that never answers fails here rather than hangs.
    req.on("timeout", () => req.destroy(new Error(`the shim did not answer ${method} ${path} within 5 s`)));
    req.on("error", reject);
    req.end(body);
  });
}

test("a path on no surface, and a target that is no path, are answered by the shim: nothing is signed or sent", async (t) => {
  const { arrived, asked, gatewayOrigin, shimPort } = await shimBeforeGateway(t);
  const notASurface = JSON.stringify({ error: "shim_not_a_surface", surfaces: ["/mcp", "/vault/proxy/"] });
  for (const [method, path] of [
    ["HEAD", "/"],
    ["GET", "/health"],
    ["POST", "/oauth/token"],
    ["PUT", "/v2/repo/blobs/uploads/x"],
    ["GET", "/interlace/peers/sha256%3Aab"],
    ["POST", "/vault/proxy/svc/../../../oauth/token"],
  ]) {
    assert.deepEqual(
      await sendAsWritten(shimPort, method, path, method === "HEAD" || method === "GET" ? undefined : "{}"),
      { status: 404, contentType: "application/json", body: method === "HEAD" ? "" : notASurface },
      `${method} ${path}`,
    );
  }
  for (const [method, path] of [["GET", `${gatewayOrigin}/mcp`], ["OPTIONS", "*"]]) {
    assert.deepEqual(
      await sendAsWritten(shimPort, method, path, undefined),
      { status: 400, contentType: "application/json", body: JSON.stringify({ error: "shim_not_a_path" }) },
      `${method} ${path}`,
    );
  }
  assert.equal(arrived.length, 0, "nothing reached the gateway");
  assert.equal(asked.count, 0, "no certificate was asked for");
});

test("a request on a surface goes to the URL the parser reads, signed over the URL the gateway receives", async (t) => {
  const { arrived, asked, gatewayOrigin, publicKey, shimPort } = await shimBeforeGateway(t);
  for (const [path, received] of [
    ["/mcp", "/mcp"],
    ["/mcp?", "/mcp"],
    ["/vault/proxy/svc/../../../mcp", "/mcp"],
    ["/vault/proxy/svc/v1/messages?beta=true", "/vault/proxy/svc/v1/messages?beta=true"],
  ]) {
    const answer = await sendAsWritten(shimPort, "POST", path, "{}");
    assert.equal(answer.status, 200, path);
    assert.equal(answer.body, "ok", path);
    const request = arrived.at(-1);
    assert.equal(request.url, received, path);
    assert.equal(await signedByItsLease(publicKey, gatewayOrigin, request), true, `the lease signs the URL the gateway received for ${path}`);
  }
  assert.equal(arrived.length, 4);
  assert.equal(asked.count, 4);
});

test("a redirect the gateway answers with is the answer the shim relays: it follows none, and the place it names receives nothing", async (t) => {
  const { identity } = await runIdentity();
  /** What reached the place each redirect names: another origin, a port of its own. */
  const elsewhere = [];
  const named = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      elsewhere.push(`${req.method} ${req.url}`);
      res.end("elsewhere");
    });
  });
  const location = `http://127.0.0.1:${await listening(named)}/taken`;
  /** The status the gateway answers the next request with. */
  let status = 0;
  /** What reached the gateway: each request's method, and the harness's credential as audit mode carries it. */
  const arrived = [];
  const gateway = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      arrived.push({ method: req.method, harnessAuthorization: req.headers["x-harness-authorization"] });
      res.statusCode = status;
      res.setHeader("location", location);
      res.end("moved");
    });
  });
  const gatewayOrigin = `http://127.0.0.1:${await listening(gateway)}`;
  // Audit mode, which carries the harness's own Authorization to the vault
  // proxy. A 3xx answer owes no receipt, so the key the shim holds receipts to
  // signs none here.
  const receipts = pinOf(await receiptKey());
  const shim = createShimServer(
    { port: 0, cloisterBaseUrl: gatewayOrigin, surfaces: ["mcp", "vault", "oci"], preserveAuth: true, receipts, receiptLog: null },
    () => identity,
  );
  const shimPort = await listening(shim);
  t.after(async () => {
    await closed(shim);
    await closed(gateway);
    await closed(named);
  });

  const HARNESS_CREDENTIAL = "Bearer harness-credential-not-a-secret";
  let sent = 0;
  for (const [path, harnessAuthorization] of /** @type {const} */ ([
    ["/mcp", undefined],
    ["/vault/proxy/svc/v1/messages", HARNESS_CREDENTIAL],
    // A push's first request by POST, and none the registry admits by a lease by GET.
    ["/v2/app/blobs/uploads/", undefined],
  ])) {
    for (const redirect of [301, 302, 303, 307, 308]) {
      for (const method of ["POST", "GET"]) {
        status = redirect;
        const answer = await fetch(`http://127.0.0.1:${shimPort}${path}`, {
          method,
          headers: { authorization: HARNESS_CREDENTIAL },
          body: method === "POST" ? "{}" : undefined,
          // The shim's answer as it relays it, which a client may follow.
          redirect: "manual",
          // A deadline, so a shim that never answers fails here rather than hangs.
          signal: AbortSignal.timeout(5_000),
        });
        sent += 1;
        const what = `${method} ${path}, answered ${redirect}`;
        assert.equal(answer.status, redirect, what);
        assert.equal(answer.headers.get("location"), location, what);
        assert.equal(await answer.text(), "moved", what);
        assert.deepEqual(arrived.at(-1), { method, harnessAuthorization }, what);
      }
    }
  }
  assert.equal(arrived.length, sent, "each request reached the gateway once");
  assert.deepEqual(elsewhere, [], "the place each redirect names received nothing");
});

/** @param {Record<string, string | undefined>} settings  the shim's environment, and nothing else */
const envOf = (settings) => (/** @type {string} */ key) => settings[key];

/** Every setting the shim needs but the gateway's address. */
const STARTS = { HARNESS_SHIM_CERTIFICATE_COMMAND: "/nonexistent-cloister/bin/certificates" };

const NOT_AN_ORIGIN =
  "harness-shim: CLOISTER_BASE_URL is not an origin: the gateway serves its surfaces at its origin's root, " +
  "so the URL names a scheme, a host and a port, and no path, query, fragment, username or password";

test("CLOISTER_BASE_URL that names no origin stops the shim, by the setting's name and not its value", (t) => {
  // A shim that did start would listen at its default port, which the test
  // does not own: it is asked to listen, and binds nothing.
  t.mock.method(Server.prototype, "listen", function () {
    return this;
  });
  for (const [value, message] of [
    // A scheme begins with a letter, so the parser reads this as no URL, and
    // the next as one of the scheme `localhost`.
    ["127.0.0.1:8787", "harness-shim: CLOISTER_BASE_URL is not a URL"],
    ["localhost:8787", "harness-shim: CLOISTER_BASE_URL is not an http or https URL"],
    ["cloister.example", "harness-shim: CLOISTER_BASE_URL is not a URL"],
    ["http://", "harness-shim: CLOISTER_BASE_URL is not a URL"],
    ["ftp://127.0.0.1:21", "harness-shim: CLOISTER_BASE_URL is not an http or https URL"],
    ["file:///run/cloister", "harness-shim: CLOISTER_BASE_URL is not an http or https URL"],
    ["http://127.0.0.1:8787/cloister", NOT_AN_ORIGIN],
    ["http://127.0.0.1:8787//", NOT_AN_ORIGIN],
    ["http://127.0.0.1:8787/?", NOT_AN_ORIGIN],
    ["http://127.0.0.1:8787/?route=mcp", NOT_AN_ORIGIN],
    ["http://127.0.0.1:8787/#mcp", NOT_AN_ORIGIN],
    ["http://operator:hunter2-not-a-secret@127.0.0.1:8787", NOT_AN_ORIGIN],
  ]) {
    assert.throws(
      () => startShim(envOf({ ...STARTS, CLOISTER_BASE_URL: value }), null),
      { name: "Error", message },
      JSON.stringify(value),
    );
  }
});

test("HARNESS_SHIM_SURFACES names the surfaces a shim forwards to, and unset or empty means the two a harness uses", async (t) => {
  t.mock.method(console, "log", () => {});
  for (const [value, surfaces] of /** @type {const} */ ([
    [undefined, ["/mcp", "/vault/proxy/"]],
    ["", ["/mcp", "/vault/proxy/"]],
    ["mcp,vault", ["/mcp", "/vault/proxy/"]],
    ["mcp", ["/mcp"]],
    ["vault", ["/vault/proxy/"]],
    ["oci", ["/v2/"]],
    ["oci,mcp", ["/mcp", "/v2/"]],
    ["mcp,vault,oci", ["/mcp", "/vault/proxy/", "/v2/"]],
  ])) {
    const port = await freePort();
    const server = startShim(envOf({
      ...STARTS, HARNESS_SHIM_PORT: String(port), CLOISTER_BASE_URL: GATEWAY, HARNESS_SHIM_SURFACES: value,
    }), null);
    t.after(() => closed(server));
    await once(server, "listening");
    // What it says of a path on none names each it has.
    const answer = await answerTo(askingShim(port, { method: "GET", path: "/" }));
    assert.deepEqual(JSON.parse(await text(answer)), { error: "shim_not_a_surface", surfaces }, JSON.stringify(value));
  }
});

test("HARNESS_SHIM_SURFACES written any other way stops the shim, by the setting's name and not its value", (t) => {
  t.mock.method(Server.prototype, "listen", function () {
    return this;
  });
  for (const value of [
    "registry", "MCP", "all", "*", ",", "mcp,", ",mcp", "mcp,,vault", "mcp, vault", " mcp", "mcp ", "mcp vault", "mcp;vault",
    "mcp,mcp", "mcp,vault,mcp", "mcp,registry", "/mcp", "toString",
  ]) {
    assert.throws(
      () => startShim(envOf({ ...STARTS, CLOISTER_BASE_URL: GATEWAY, HARNESS_SHIM_SURFACES: value }), null),
      {
        name: "Error",
        message: "harness-shim: HARNESS_SHIM_SURFACES is not a list of the surfaces mcp, vault, oci, " +
          "each named at most once, with a comma and nothing else between two",
      },
      JSON.stringify(value),
    );
  }
});

test("an origin starts the shim, which sends to it as the URL parser writes it", async (t) => {
  /** @type {unknown[]} */
  const lines = [];
  t.mock.method(console, "log", (/** @type {unknown} */ line) => lines.push(line));
  // Where it would listen, read without binding a port a test does not own.
  t.mock.method(Server.prototype, "listen", function () {
    return this;
  });
  for (const value of ["http://127.0.0.1:8787", "http://127.0.0.1:8787/", "https://cloister.example", "http://[::1]:8787"]) {
    assert.doesNotThrow(() => startShim(envOf({ ...STARTS, CLOISTER_BASE_URL: value }), null), JSON.stringify(value));
  }
  t.mock.restoreAll();
  const port = await freePort();
  t.mock.method(console, "log", (/** @type {unknown} */ line) => lines.push(line));
  const server = startShim(envOf({ ...STARTS, HARNESS_SHIM_PORT: String(port), CLOISTER_BASE_URL: "HTTP://LOCALHOST:8787/" }), null);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  assert.deepEqual(lines, [`harness-shim listening on http://127.0.0.1:${port} → http://localhost:8787`]);
});
