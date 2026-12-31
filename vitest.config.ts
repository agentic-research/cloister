import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

import { workerTestPool } from "./dev/worker-test-config.mjs";

// cloudflareTest() → Vite plugin that resolves the cloudflare:test virtual module (SELF, env)
// cloudflarePool() → pool runner that executes tests inside real workerd
// Both must be used together. They come from dev/worker-test-config.mjs, which
// imports the pool once what its process reads from the environment is set,
// with the path the pool reads the Wrangler config at: a config that imports
// the pool itself imports it before that. vitest.bench.config.ts takes them
// from here.
export const { configPath, cloudflarePool, cloudflareTest } = await workerTestPool();
// Deterministic test KEK — committed because it's obviously not a real
// secret. Tests exercise the same code path as production
// (HelperKekSource → KEK_HELPER fetch → returns bytes) — only the
// backend differs (real Keychain in prod, this stub in tests). Same
// discipline either way: no plaintext env-binding shortcut.
//
// ADR-0014 v2 (cloister-125199): tests must use a real URL spec, not
// VAULT_KEK_SECRET. The keychain:// scheme is the chosen test path
// because it exercises the helper-mediated resolution that prod uses.
const VITEST_KEK_BYTES = "vitest-deterministic-kek-32b-not-a-secret";

// The caller token the vault sends the key helper (ADR-0019, amended
// 2026-12-23), made each time the config loads, so no file holds it. The
// stub below answers /resolve only to it, as the helper run with
// LEYLINE_SIGN_CALLER_TOKENS and --require-auth does.
const VITEST_KEK_HELPER_TOKEN = randomBytes(32).toString("hex");

// The upstream hosts LLO's credential-isolation/v1 injection vectors name.
// Read from the vectors, so a vector naming a new host is echoed without
// editing this file.
const VECTOR_DIR = "./test/fixtures/llo-credential-isolation-v1/test-vectors";
const ECHO_HOSTS = new Set(
  ["injection-fixtures.json", "injection-collision.json"].flatMap((file) =>
    (JSON.parse(readFileSync(`${VECTOR_DIR}/${file}`, "utf8")) as { vectors: Array<{ inputs: { upstream_base: string } }> })
      .vectors.map((v) => new URL(v.inputs.upstream_base).host)),
);

// An upstream that answers every request with a 307 to an echoed host
// (ADR-0082, amended 2026-12-21). A request that followed it would be made
// again at the echo, credential and body included, and answered 200, so a
// test that receives the 307 knows the gateway followed nothing.
const REDIRECT_HOST = "redirect.test";
const REDIRECT_TARGET = "https://api.openai.com/v1/redirected";

// An upstream that answers with the status its path names (`/status/<code>`)
// and the headers an upstream sends: its cookies, a rate limit, its server, a
// link to its next page and a request id, `Retry-After` with a 429, and a
// receipt of its own, a header only the proxy may write. Its body lists the
// headers it sent, so a test compares what the caller receives with what the
// upstream answered (ADR-0082, amended 2026-12-21).
const ANSWER_HOST = "answer.test";
const ANSWER_HEADERS: Array<[string, string]> = [
  ["content-type", "application/json"],
  ["set-cookie", "session=opaque-FAKE; Path=/; HttpOnly"],
  ["set-cookie", "region=eu; Path=/"],
  ["x-ratelimit-remaining", "59"],
  ["server", "envoy"],
  ["link", `<https://${ANSWER_HOST}/status/200?page=2>; rel="next"`],
  ["x-request-id", "answer-request-1"],
  ["interlace-receipt", "a-receipt-of-the-upstreams"],
];

// An upstream that answers with an event stream, as a model's API streams its
// answer: one event at once, and the rest when a test asks
// `/release/<id>`, or once `STREAM_HOLD_MS` has passed, whichever is first.
// The last event says which, so a test that reads the first event before it
// asks knows the answer reached it as it came, not once the upstream had
// finished (ADR-0082, amended 2026-12-23). The hold is shorter than a test's
// timeout, so a path that held the answer back fails on what it returned.
//
// `/held/<id>` holds its whole answer the same way, and answers
// `released-by-<by>` as text, so a test holds a request open before it is
// answered. `/arrived/<id>` answers once the request of that id has reached
// the upstream, so a test acts on a request in flight, or 504 once the hold
// has passed with none. This network is a function handed no signal, so it
// cannot see a request stopped: a test reads that where the request was made
// (ADR-0082, amended again 2026-12-23).
const STREAM_HOST = "stream.test";
const STREAM_HOLD_MS = 10_000;
const streamReleases = new Map<string, () => void>();
const streamArrived = new Set<string>();
const streamArrivals = new Map<string, Array<() => void>>();

/** Record that the request of `id` has reached the upstream. */
function streamArrive(id: string): void {
  streamArrived.add(id);
  for (const waiter of streamArrivals.get(id) ?? []) waiter();
  streamArrivals.delete(id);
}

/** Whether the request of `id` reaches the upstream within the hold. */
function streamArrival(id: string): Promise<boolean> {
  if (streamArrived.has(id)) return Promise.resolve(true);
  return new Promise((settle) => {
    const timer = setTimeout(() => settle(false), STREAM_HOLD_MS);
    timer.unref();
    const waiters = streamArrivals.get(id) ?? [];
    waiters.push(() => {
      clearTimeout(timer);
      settle(true);
    });
    streamArrivals.set(id, waiters);
  });
}

async function streamAnswer(url: URL): Promise<Response> {
  const [, kind, id] = url.pathname.split("/");
  if (kind === "release" && id !== undefined) {
    const release = streamReleases.get(id);
    if (release === undefined) return new Response("no stream is waiting", { status: 404 });
    release();
    return new Response("released", { status: 200 });
  }
  if (kind === "arrived" && id !== undefined) {
    return (await streamArrival(id))
      ? new Response("arrived", { status: 200 })
      : new Response("no request arrived", { status: 504 });
  }
  if (kind === "held" && id !== undefined) {
    streamArrive(id);
    return new Promise((answer) => {
      const end = (by: "request" | "timer") => {
        streamReleases.delete(id);
        clearTimeout(timer);
        answer(new Response(`released-by-${by}`, { status: 200, headers: { "content-type": "text/plain" } }));
      };
      const timer = setTimeout(() => end("timer"), STREAM_HOLD_MS);
      timer.unref();
      streamReleases.set(id, () => end("request"));
    });
  }
  if (kind !== "stream" || id === undefined) return new Response("no such path", { status: 404 });
  streamArrive(id);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("data: first\n\n"));
      const end = (by: "request" | "timer") => {
        streamReleases.delete(id);
        clearTimeout(timer);
        controller.enqueue(encoder.encode(`data: released-by-${by}\n\n`));
        controller.close();
      };
      const timer = setTimeout(() => end("timer"), STREAM_HOLD_MS);
      timer.unref();
      streamReleases.set(id, () => end("request"));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

// A remote MCP server that asks each request for its token, as a hosted one
// does (ADR-0092): one that brings none, or another, is answered 401. The token
// is made each time the config loads, so no file holds it, and the pool binds it
// under a name a test's vault service gives.
//
// There is a server beneath each first segment of a path here, so a test has
// one of its own, and `/seen/<server>` lists what reached it: each request as
// it came, but for its credential, of which it says whether it is the token. A
// server answers `initialize` with a session, which it then asks each request
// for, and `server/discover`. Its tool `echo` answers with its arguments, in a
// compressed answer (Miniflare encodes one that says it is). Its tool `roots`
// asks the client for its roots in an event stream, and answers with what the
// client POSTs it, or says that nothing came once `STREAM_HOLD_MS` has passed.
const MCP_HOST = "mcp.test";
const VITEST_MCP_TOKEN = randomBytes(32).toString("hex");

interface RemoteMcp {
  seen:     object[];
  session?: string;
  /** Ends the call of `roots` that waits, with what the client answered. */
  rooted?:  (result: unknown) => void;
}
const remoteMcps = new Map<string, RemoteMcp>();

async function mcpAnswer(request: Request, url: URL): Promise<Response> {
  const [, first = "", second = ""] = url.pathname.split("/");
  const name = first === "seen" ? second : first;
  const server: RemoteMcp = remoteMcps.get(name) ?? { seen: [] };
  remoteMcps.set(name, server);
  if (first === "seen") return Response.json(server.seen);

  const { authorization, ...headers } = Object.fromEntries(request.headers) as Record<string, string>;
  const message = await request.json() as { id?: unknown; method?: string; params?: { name?: string; arguments?: unknown; protocolVersion?: string }; result?: unknown };
  const token = authorization === `Bearer ${VITEST_MCP_TOKEN}`;
  server.seen.push({ method: request.method, url: request.url, headers, message, token });
  if (!token) return Response.json({ error: "this server asks for its token" }, { status: 401 });

  const answered = (result: object) => ({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", ...result } });
  if (message.method === "initialize") {
    server.session = `a-session-with-${name}`;
    return Response.json(
      answered({ protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1.0.0" } }),
      { headers: { "mcp-session-id": server.session } },
    );
  }
  if (server.session !== undefined && headers["mcp-session-id"] !== server.session) {
    return Response.json({ error: "no such session" }, { status: 404 });
  }
  if (message.method === undefined) server.rooted?.(message.result);
  if (message.method === undefined || message.id === undefined) return new Response(null, { status: 202 });
  if (message.method === "server/discover") return Response.json(answered({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }));
  if (message.method === "tools/list") {
    return Response.json(answered({ tools: ["echo", "roots"].map((tool) => ({ name: tool, inputSchema: { type: "object" } })), ttlMs: 0, cacheScope: "private" }));
  }
  const says = (value: unknown) => answered({ content: [{ type: "text", text: JSON.stringify(value) }] });
  if (message.params?.name === "echo") return Response.json(says(message.params.arguments), { headers: { "content-encoding": "gzip" } });
  const event = (data: object) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const end = (result: unknown) => {
        server.rooted = undefined;
        clearTimeout(timer);
        controller.enqueue(event(says(result)));
        controller.close();
      };
      const timer = setTimeout(() => end("no roots came"), STREAM_HOLD_MS);
      timer.unref();
      server.rooted = end;
      controller.enqueue(event({ jsonrpc: "2.0", id: "where", method: "roots/list" }));
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/**
 * The worker's outbound network in tests (ADR-0082 §5). A request to a host
 * the injection vectors name is echoed back as JSON: its method, URL,
 * headers and body, the body both as text and as its bytes in hex. That lets
 * the conformance test compare what the vault actually sent upstream with
 * what a vector pins, and a test see the bytes the text does not keep. A
 * request to
 * `REDIRECT_HOST` is answered with a redirect to an echoed host, one to
 * `ANSWER_HOST` with the status its path names, one to `STREAM_HOST` with an
 * event stream it holds open, or an answer it holds back, and one to
 * `MCP_HOST` by an MCP server. Every other outbound request is answered 502,
 * so no test reaches the real network.
 */
async function testOutbound(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.host === REDIRECT_HOST) {
    return new Response(null, { status: 307, headers: { location: REDIRECT_TARGET } });
  }
  if (url.host === STREAM_HOST) return await streamAnswer(url);
  if (url.host === MCP_HOST) return await mcpAnswer(request, url);
  if (url.host === ANSWER_HOST) {
    const named = /^\/status\/([2-5][0-9][0-9])$/.exec(url.pathname);
    const status = named === null ? 200 : Number(named[1]);
    const headers = new Headers(ANSWER_HEADERS);
    if (status === 429) headers.set("retry-after", "7");
    const sent = [...headers];
    return new Response(JSON.stringify({ answeredBy: ANSWER_HOST, status, headers: sent }), { status, headers });
  }
  if (!ECHO_HOSTS.has(url.host)) {
    return new Response(`no network in tests: ${url.host}`, { status: 502 });
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  return Response.json({
    method: request.method,
    url: request.url,
    headers: [...request.headers],
    // Decoded as `request.text()` decodes it here, in Node (the Fetch
    // Standard's UTF-8 decode; workerd's keeps the mark), which drops a byte
    // order mark and replaces a byte UTF-8 does not read, so the bytes come in
    // hex too.
    body: new TextDecoder().decode(bytes),
    bodyHex: Buffer.from(bytes).toString("hex"),
  });
}

/**
 * The Worker the tests run against: its code, its configuration, and a stub
 * for each binding a test cannot reach. The benches run against it too
 * (vitest.bench.config.ts), so what they measure is the Worker under test.
 */
export const workerConfig = {
  // The checkout's Wrangler config, read from a directory of its own, with
  // what wrangler and Miniflare would take from the shell turned off
  // (dev/worker-test-config.mjs): the test Worker is bound its `[vars]` and
  // the bindings below, and no file kept beside the config, an operator's
  // `.env.local` and the vault's key in it among them, or variable of the
  // shell.
  wrangler: { configPath },
  // No binding reaches Cloudflare: the pool starts no remote session, whatever
  // wrangler.toml declares, so no test runs on a Cloudflare account.
  remoteBindings: false,
  main: "./src/cloudflare.ts",
  miniflare: {
    serviceBindings: {
      // notme isn't running in unit tests.
      NOTME: async () => new Response("notme not available in test", { status: 503 }),
      // NOTME_JWT is an RPC entrypoint (notme's JwtSigner, ADR-015), not a
      // fetch service — but wrangler.toml declares it, so workerd refuses to
      // start unless the name resolves to something. A fetch stub satisfies
      // that without pretending to be a signer: it has no `signJwt` method, so
      // `fetchJwtSignature`'s capability check treats it as absent and returns
      // null, which is the same 503 an unreachable signer produces.
      //
      // Tests that need real signing inject their own `NOTME_JWT` into the env
      // object they build, which shadows this. Deliberately NOT stubbing a
      // working signer here: a default that silently signs would let a test
      // pass without ever declaring it wanted a signer.
      NOTME_JWT: async () => new Response("notme JwtSigner is RPC-only", { status: 503 }),
      // Same reasoning as NOTME_JWT: resolves the wrangler-declared name so
      // workerd starts, without implementing `receiptFacts`/`signReceipt`. The
      // emitter asks it for its facts (`DelegatedReceiptSigner.probe`), gets
      // none, logs that, and signs with the gateway's own key, as a deployment
      // whose binding does not answer does.
      NOTME_RECEIPTS: async () => new Response("notme ReceiptSigner is RPC-only", { status: 503 }),
      // KEK_HELPER stub — same wire shape as leyline-sign-helper
      // (LLO `rs/ll-open/sign/`, ADR-0019).
      // Responds to GET /resolve?url=keychain://vitest-kek with the
      // deterministic test KEK bytes. Any other URL → 404 so tests
      // that accidentally point at a real keychain entry fail loudly.
      // It authenticates first, as the helper does: a request without the
      // vault's caller token (KEK_HELPER_TOKEN below) is answered 401.
      KEK_HELPER: async (req: Request) => {
        const u = new URL(req.url);
        if (u.pathname !== "/resolve") return new Response("not found", { status: 404 });
        if (req.headers.get("authorization") !== `Bearer ${VITEST_KEK_HELPER_TOKEN}`) {
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        const spec = u.searchParams.get("url") ?? "";
        if (spec === "keychain://vitest-kek") {
          return new Response(VITEST_KEK_BYTES, {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        return new Response(JSON.stringify({ error: "unknown spec", spec }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      },
    },
    bindings: {
      // Tests point at the stub via keychain:// — same URL spec shape
      // production uses for macOS / Linux deployments. The miniflare
      // KEK_HELPER above intercepts the resolve call.
      VAULT_KEK_SOURCE: "keychain://vitest-kek",
      KEK_HELPER_TOKEN: VITEST_KEK_HELPER_TOKEN,
      // The token the stand-in MCP server above asks for, which a test's vault
      // service names as its credential (ADR-0092).
      MCP_SERVER_TOKEN: VITEST_MCP_TOKEN,
      // Explicit test defaults over wrangler.toml's [vars]. The lease
      // gate is off unless a test turns it on: an auth test overrides
      // these bindings through its own envWithGate(...) helper, and a
      // test that does not scope auth on gets the 201/202/400 it
      // expects in workerd routes (e.g. OCI registry, cred-iso/v1),
      // not a 401. Per cloister-de6870.
      //
      // ADR-0053 (cloister-220c9d): an empty INTERLACE_ROOT_PUBKEY is "gate
      // off" ONLY under an explicit CLOISTER_MODE=dev opt-out — otherwise the
      // resolver enforces + fails closed (rule 5, the empty-value fix). The
      // test suite's default is exactly that dev opt-out, so make it explicit
      // here. The DEV_* seams (static bundle, authz overlay) stay inactive
      // because their own vars (DEV_CA_MASTER, DEV_ALLOWED_SUBS, …) are unset
      // — CLOISTER_MODE=dev alone only enables the gate-off opt-out.
      CLOISTER_MODE: "dev",
      INTERLACE_ROOT_PUBKEY: "",
      INTERLACE_MASTER_PUBKEY: "",
    },
    outboundService: testOutbound,
  },
} as const;

export default defineConfig({
  plugins: [cloudflareTest(workerConfig)],
  test: {
    pool: cloudflarePool(workerConfig),
    // Integration timeout. These run in REAL workerd against REAL DOs, so
    // some cases are inherently slower than a unit test — e.g. the disclosure
    // pagination tests mint 105/150 attestation rows via sequential cross-DO
    // RPCs before asserting. Vitest's default is 5000ms (a unit-test default);
    // under the pre-push gate's full parallel load (cargo wasm/host builds +
    // ~18 lint-script node processes + vitest all contending for CPU, observed
    // import wall-clock >700s) those tests get starved and trip the 5s deadline
    // despite passing in ~2s in isolation. 30s keeps the integration suite
    // reliable as a DEFAULT gate — it is NOT disabled or skipped — without
    // masking a genuine hang (a real deadlock still fails in 30s). Per
    // cloister-f3e3ae (flaky disclosure pagination under pre-push contention).
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // The CC plugin lives at hooks/ and is tested via node --test (not vitest)
    // because workerd has no `node:test`. Keep its tests off vitest's path.
    // `test/perf/**` is opt-in (cloister-747d98) — not part of the lint gate;
    // run it via `task bench:lease` to regenerate `docs/perf/*.md` numbers.
    exclude: ["**/node_modules/**", "**/dist/**", "hooks/**", "test/perf/**"],
    // Explicit include — pins both test dirs so `vitest list` and
    // `vitest run` agree (without this they used different discovery
    // and `vitest list` silently omitted vault, masking what was
    // actually being gated). 76 vault cases (the lifted adversarial
    // corpus from cloister-9ad9eb) belong in the gate; this makes
    // that obvious to anyone reading the config rather than relying
    // on default-glob behavior.
    include: [
      "test/**/*.{test,spec}.?(c|m)[jt]s?(x)",
      "vault/src/__tests__/**/*.{test,spec}.?(c|m)[jt]s?(x)",
    ],
  },
});
