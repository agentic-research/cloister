// SPDX-License-Identifier: AGPL-3.0-or-later
//
// harness-shim — the lease-aware local proxy that lets a STOCK client, which
// signs no lease, reach the gateway: an agent harness (Claude Code, Codex) its
// credential vault, an MCP client its `/mcp`, and an OCI client its registry.
//
// The harness points its provider base URL at this shim; the shim attaches a
// valid Interlace lease to each request (via `lease-signer.ts`) and forwards
// to cloister's `/vault/proxy/<name>` route, streaming the response back. An
// MCP client points at the shim's `/mcp`, which it forwards to the gateway's.
// A shim whose operator names it the registry forwards that too, signing the
// requests of a push, which the registry admits by a lease, and no other
// (ADR-0040, amended three times 2026-12-26).
// It takes a request that a program sends it by a loopback name, and none that
// a web page asked for (`callerRefusal`; ADR-0040, amended twice 2026-12-26).
// It forwards a request to the surfaces it is given alone (`forwarded`), and
// answers any other itself, so the certificate it signs with reaches no other
// route, and it follows no redirect, relaying a 3xx as the gateway wrote it
// (ADR-0040, amended 2026-12-23). It relays each message as it is, less what
// belongs to the connection it came on, and on the vault's surface either end's
// leaving ends the other's exchange (ADR-0040, amended 2026-12-26). On `/mcp`,
// and for a push, it carries each exchange to its end, and relays a 2xx answer
// only once its receipt verifies against the key the gateway signs its receipts
// with, which the shim is given, as a peer of the gateway does (RECEIPTS.md
// §2.2.1, §2.6), and, when it is given a file to keep them in, once the receipt
// is kept there with what it commits to (./receipt-log.ts; ADR-0040, amended
// 2026-12-24).
// The harness holds a localhost URL only — not the LLM key (vaulted in
// cloister) and not the signing key (held here). Per cloister-caab2d /
// ADR-0040.
//
//   Codex:        OPENAI_BASE_URL=http://127.0.0.1:8799/vault/proxy/openai
//   Claude Code:  ANTHROPIC_BASE_URL=http://127.0.0.1:8799/vault/proxy/anthropic
//
// This is a HOST-SIDE Node program (workerd can't spawn processes — ADR-0033),
// deliberately outside the workers tsconfig. `main.ts` starts it, on a Node
// that `engines.node` in package.json admits, which strips its types. Config
// comes from env; see README.md.
//
// Each certificate it signs with is one it asked for when it needed it, from
// the run that started it or from a program the operator names
// (./certificate-source.ts), and lives no longer than the gateway's declared
// maximum. The shim holds the ephemeral key in-process; the ADR-0019
// sign-only-helper hardening (never hold the raw key) is the documented next
// step.

import { createHash } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { isAbsolute } from "node:path";
import { pipeline } from "node:stream";
import { relayedFields } from "../../vault/src/relayed-fields.ts";
import { base64Encode } from "../wire/base64.ts";
import { canonicalDecimalValue, tcpPortValue } from "../wire/decimal.ts";
import { ed25519PublicKeyBytes } from "../wire/public-key.ts";
import { verifyReceiptPLive } from "../wire/receipt-verify.ts";
import { committedHeaders, INTERLACE_RECEIPT_HEADER } from "../wire/receipts.ts";
import { claimAnswers, FIXED_MOUNTS, OCI_PUSH_CLAIMS, pathBeneath } from "../manifest/route-claims.ts";
import { MCP_PATH, VAULT_PROXY_PREFIX } from "../manifest/route-paths.ts";
import { fingerprintDigest, isActorFingerprint } from "../routes/actor-fingerprint.ts";
import {
  channelAsk,
  commandAsk,
  renewingSource,
  type CertSource,
  type RunChannel,
} from "./certificate-source.ts";
import { SIGNET_HEADERS, signLease } from "./lease-signer.ts";
import { KEPT_RECEIPT_VERSION, openReceiptLog, type ReceiptLog } from "./receipt-log.ts";
import { SHIM_SETTINGS } from "./settings.ts";

interface ShimConfig {
  /** Local listen port. */
  port: number;
  /**
   * The gateway's origin, e.g. "https://cloister.example", as `gatewayOrigin`
   * reads `CLOISTER_BASE_URL`.
   */
  cloisterBaseUrl: string;
  /** The surfaces of the gateway the shim forwards a request to. */
  surfaces: readonly Surface[];
  /**
   * Audit mode (ADR-0040 amendment). When true, the caller's own
   * `Authorization` header is **preserved** (not stripped) on its way to the
   * vault proxy, so an OAuth-subscription harness (Claude Code Max) can
   * forward its credential through to cloister's passthrough. Off (custody
   * mode) strips it — cloister injects the vaulted key instead.
   */
  preserveAuth: boolean;
  /**
   * What each receipt the gateway owes the shim is held to, or null when no
   * key is named, and the shim forwards no request whose answer owes one.
   */
  receipts: ReceiptPin | null;
  /**
   * The file each receipt that verifies is kept in, before its answer is
   * relayed, or null when none is named, and the shim keeps none.
   */
  receiptLog: ReceiptLog | null;
}

/**
 * What the shim holds the receipt of a 2xx answer to (RECEIPTS.md §2.2.1,
 * steps 6 to 9): the actor fingerprint each receipt names, and the
 * public key that signs the gateway's receipts at one epoch. A receipt signed
 * at another epoch is refused (step 7) until the shim is given that epoch and
 * its key.
 */
export interface ReceiptPin {
  /** The Ed25519 public key that signs at `epoch`, 32 bytes. */
  key: Uint8Array;
  epoch: number;
  /** The fingerprint each receipt names, 32 bytes. */
  actorFp: Uint8Array;
}

export type { CertSource, RunChannel };

function required(getEnv: (k: string) => string | undefined, key: string): string {
  const v = getEnv(key);
  if (!v) throw new Error(`harness-shim: missing required env ${key}`);
  return v;
}

/** The names a program on this machine reaches the shim by, as `Host` writes them. */
const LOOPBACK_NAMES: readonly string[] = ["127.0.0.1", "localhost", "[::1]"];

/**
 * The shim's answer, whatever is asked of it, to a request it does not take, or
 * null for one it does: a request that a program sends it by a loopback name
 * (ADR-0040, amended twice 2026-12-26).
 *
 * The shim signs what it forwards, so what it takes is what the programs on
 * this machine send. A browser is one of them, and sends what the pages it
 * shows ask it to, and it says when a page asked: such a request carries
 * `Origin`, or `Sec-Fetch-Site` with a value other than `none`, which is what
 * it writes when no page did. A program that shows no page has none to name,
 * and Node's clients write neither. A page from elsewhere whose own name now
 * resolves to this machine is known by that name, which the browser writes as
 * `Host`.
 */
export function callerRefusal(
  headers: http.IncomingMessage["headers"],
): { error: string; names?: readonly string[] } | null {
  // The port is not read: a forwarder may listen for the shim at another.
  const name = (headers.host ?? "").toLowerCase().replace(/:\d*$/, "");
  if (!LOOPBACK_NAMES.includes(name)) return { error: "shim_not_a_loopback_name", names: LOOPBACK_NAMES };
  const site = headers["sec-fetch-site"] ?? "none";
  if (headers.origin !== undefined || site !== "none") return { error: "shim_sent_by_a_page" };
  return null;
}

/**
 * The surfaces of the gateway a shim may forward a request to, by the names
 * `HARNESS_SHIM_SURFACES` gives them: its MCP edge, its vault proxy and its OCI
 * registry (ADR-0040, amended 2026-12-23 and three times 2026-12-26).
 */
const SURFACES = ["mcp", "vault", "oci"] as const;
export type Surface = (typeof SURFACES)[number];

/** The surfaces of a shim that is named none: the two a harness uses. */
export const HARNESS_SURFACES: readonly Surface[] = ["mcp", "vault"];

/** What the shim calls each surface where it says which it forwards: its path, or what its paths begin with. */
const SURFACE_PATHS: Readonly<Record<Surface, string>> = {
  mcp: MCP_PATH,
  vault: VAULT_PROXY_PREFIX,
  oci: `${FIXED_MOUNTS.ociRegistry.path}/`,
};

/** The surface a path is on, as the gateway's routes read the path, or null when it is on none. */
function surfaceAt(pathname: string): Surface | null {
  if (pathname === MCP_PATH) return "mcp";
  if (pathname.startsWith(VAULT_PROXY_PREFIX)) return "vault";
  return pathBeneath(pathname, FIXED_MOUNTS.ociRegistry.path) === undefined ? null : "oci";
}

/** A request the shim forwards: where it goes, and how the gateway admits it there. */
export interface Forwarded {
  /**
   * The URL the shim signs the request over and sends it to: the gateway's
   * origin, then the path and the query as Node's client writes them on the
   * request line, so the gateway's lease check reads the URL that was signed.
   * A fragment, and a `?` with no query after it, are not sent, so neither is
   * signed.
   */
  url: string;
  surface: Surface;
  /** Whether the gateway admits it by a lease, so the shim signs it. */
  signed: boolean;
  /**
   * Whether the gateway signs a receipt for its 2xx answer, which the shim
   * holds the answer to. It signs one for none that no lease admitted
   * (RECEIPTS.md §2.6).
   */
  receipted: boolean;
}

/**
 * Where a request by `method` for this target goes, or why it goes nowhere.
 * The target is read in origin-form (RFC 9112 §3.2.1), a path and a query, by
 * the URL parser onto the gateway's origin: one that does not begin with `/` is
 * in another form, which only a client that takes the shim for a proxy sends,
 * and one that does parses whatever follows, onto the gateway's origin, since
 * the parser ends a URL's host at the first `/` and fails on no path, query or
 * fragment. Its surface is read from the path as the parser leaves it, with its
 * dot segments resolved, which is the path the gateway's routes read: the MCP
 * edge's, one beneath the vault proxy's prefix (`route-paths.ts`), or the
 * registry's or one beneath it (`route-claims.ts`). A path on no surface, or on
 * one the shim is not given, goes nowhere.
 *
 * The MCP edge and the vault proxy admit every request by a lease, and the
 * vault proxy signs no receipt yet (RECEIPTS.md §2.6). The registry admits a
 * push by one and signs a receipt for it, and answers any other request
 * whoever asks.
 */
export function forwarded(
  { cloisterBaseUrl, surfaces }: Pick<ShimConfig, "cloisterBaseUrl" | "surfaces">,
  method: string,
  target: string,
): Forwarded | "not a path" | "no surface" {
  if (!target.startsWith("/")) return "not a path";
  const url = new URL(cloisterBaseUrl + target);
  const surface = surfaceAt(url.pathname);
  if (surface === null || !surfaces.includes(surface)) return "no surface";
  const signed = surface !== "oci" || OCI_PUSH_CLAIMS.some((push) => claimAnswers(push, method, url));
  return {
    url: url.origin + url.pathname + url.search,
    surface,
    signed,
    receipted: signed && surface !== "vault",
  };
}

/** Answer the harness with the shim's own JSON. */
function shimAnswer(res: http.ServerResponse, status: number, body: object): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

/** The field that tells the gateway the harness's own `Authorization`, by lowercase name. */
const HARNESS_AUTHORIZATION = "x-harness-authorization";

/**
 * How long the shim keeps an idle connection to the gateway, in milliseconds.
 * workerd closes one that has been idle for 5 s and says nothing of it before,
 * so a request sent on a connection that old may be lost.
 */
const IDLE_CONNECTION_MS = 4_000;

/**
 * Node's client for each scheme a gateway's origin has (`gatewayOrigin`), with
 * connections kept so long and Node's settings for the rest, a proxy that
 * `NODE_USE_ENV_PROXY` has Node read from the environment among them.
 */
const CLIENTS: Readonly<Record<string, { request: typeof http.request; agent: http.Agent }>> = {
  "http:": {
    request: http.request,
    agent: new http.Agent({ ...http.globalAgent.options, timeout: IDLE_CONNECTION_MS }),
  },
  "https:": {
    request: https.request,
    agent: new https.Agent({ ...https.globalAgent.options, timeout: IDLE_CONNECTION_MS }),
  },
};

/** The lines of a message's header section, in their order. */
function fieldLines({ rawHeaders }: http.IncomingMessage): Array<[string, string]> {
  const lines: Array<[string, string]> = [];
  for (let at = 0; at < rawHeaders.length; at += 2) lines.push([rawHeaders[at], rawHeaders[at + 1]]);
  return lines;
}

/** The content of a message, whole. It fails when the message breaks off. */
async function contentOf(message: http.IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array[] = [];
  for await (const part of message) parts.push(part);
  return Buffer.concat(parts);
}

/**
 * Ask the gateway, and give its answer once its head has arrived. The answer
 * is the message as the gateway sent it: Node's client decodes no content,
 * joins no lines, follows no redirect and sets the gateway no time to answer
 * in. `signal` calls the request off, and its answer with it.
 */
function gatewayAnswer(
  url: string,
  method: string,
  headers: Iterable<readonly [string, string]>,
  content: Uint8Array,
  signal: AbortSignal | undefined,
): Promise<http.Answer> {
  const { request, agent } = CLIENTS[new URL(url).protocol];
  return new Promise((resolve, reject) => {
    const asking = request(url, { method, agent, signal });
    for (const [name, value] of headers) asking.appendHeader(name, value);
    asking.on("response", resolve).on("error", reject).end(content);
  });
}

/**
 * The names of the lines the shim writes, which are never the harness's though
 * a request carries no line of one: `Host`, which Node writes from the URL, the
 * length of the content as it is sent on, the lease's, and what the harness's
 * `Authorization` was.
 */
const SHIM_WRITES: readonly string[] = ["host", "content-length", ...SIGNET_HEADERS, HARNESS_AUTHORIZATION];

/**
 * The header lines of the request the shim makes for `req`: the harness's, less
 * its connection's and each whose name the shim writes, then `own`, the lines
 * the shim writes for this request. They come after the harness's connection is
 * read, so naming one in `Connection` leaves none out.
 */
function askingLines(
  req: http.IncomingMessage,
  own: ReadonlyArray<readonly [string, string]>,
): Array<readonly [string, string]> {
  const written = new Set([...SHIM_WRITES, ...own.map(([name]) => name)]);
  return [...relayedFields(fieldLines(req)).filter(([name]) => !written.has(name)), ...own];
}

/**
 * Handle one inbound harness request on a surface: sign it, where the gateway
 * admits it by a lease, over the URL it goes to (what the gateway verifies),
 * forward it, and relay the answer. `left` is aborted when the harness leaves.
 *
 * `pin` is what a 2xx answer's receipt is held to, where the gateway owes one:
 * there the answer is read whole, and relayed once its receipt verifies and,
 * when the shim keeps receipts, is kept. The receipt is the operator's record
 * of what the gateway did, so the exchange is carried to its end though the
 * harness has left. Where none is owed `pin` is null, and the answer is relayed
 * as it arrives.
 */
async function handleRequest(
  cfg: ShimConfig,
  source: CertSource,
  target: Forwarded,
  method: string,
  pin: ReceiptPin | null,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  left: AbortSignal,
): Promise<void> {
  // The harness's body as it arrived: signed and sent on as these bytes, so
  // a body that is not UTF-8 (a compressed one) reaches cloister unchanged. A
  // GET's and a HEAD's is signed as empty (interlace-spec 0.1.0 §3.2), so none
  // is sent on.
  const body = method === "GET" || method === "HEAD" ? new Uint8Array(0) : await contentOf(req);

  const own: Array<[string, string]> = [];
  // Where the answer owes a receipt: what the receipt is held to, and the
  // request it commits to, which the lease signed.
  let owed: { pin: ReceiptPin; canonical: Uint8Array } | null = null;
  if (target.signed) {
    // The certificate is asked for once the request is whole, however long
    // that took, so it is valid when it signs.
    const lease = await signLease({ method, url: target.url, body, identity: await source() });
    own.push(...Object.entries(lease.headers));
    if (pin !== null) owed = { pin, canonical: lease.canonical };
  }
  if (body.length > 0) own.push(["content-length", String(body.length)]);
  // The lease holds the `Authorization` of this hop. In audit mode the
  // harness's own (a subscription's OAuth token, say) goes beside it to the
  // vault proxy, which restores it upstream; in custody mode it goes nowhere,
  // and cloister injects the vaulted key. No other surface reads it, so none
  // is sent it. Per ADR-0040 amendment.
  const { authorization } = req.headers;
  if (cfg.preserveAuth && target.surface === "vault" && authorization !== undefined) {
    own.push([HARNESS_AUTHORIZATION, authorization]);
  }
  // A receipt commits to the answer as the gateway writes it, so the answer
  // whose receipt is checked is asked for in no other coding, whatever the
  // harness asked for (RECEIPTS.md §2.2.1, amended 2026-12-23).
  if (owed !== null) own.push(["accept-encoding", "identity"]);

  // A 3xx is the gateway's answer, which the harness's client may follow
  // itself, as it would with no shim. A redirect followed here would send the
  // request, the lease's headers and, in audit mode, the harness's own
  // credential to the address it names, which is no surface (ADR-0040,
  // amended 2026-12-23). The vault relays an upstream's 3xx the same way
  // (`outboundRequest`, vault/src/inject.ts).
  const upstream = await gatewayAnswer(
    target.url, method, askingLines(req, own), body, owed === null ? left : undefined,
  );
  // The shim's clock as the answer arrives, which a receipt's time is held to
  // (RECEIPTS.md §2.2.1, step 12).
  const arrivedMs = Date.now();

  if (owed !== null) {
    const at = SURFACE_PATHS[target.surface];
    const status = upstream.statusCode;
    const answer = await contentOf(upstream).catch((error) => {
      throw new Error(brokeOff(upstream, error), { cause: error });
    });
    if (status >= 200 && status <= 299) {
      const headers = new Headers(fieldLines(upstream));
      const verdict = await receiptVerdict(owed.pin, owed.canonical, status, headers, answer, arrivedMs);
      if ("refusal" in verdict) {
        // As if the gateway had answered 5xx (§2.2.1): no byte of it is relayed.
        shimAnswer(res, 502, { error: "shim_receipt_refused", reason: verdict.refusal });
        // eslint-disable-next-line no-console -- operator-facing diagnostic
        console.error(`harness-shim: the gateway's ${status} answer on ${at} is refused: ${verdict.refusal}`);
        return;
      }
      if (cfg.receiptLog !== null) {
        // The answer is relayed once its receipt is on the disk, with what an
        // auditor checks it against (RECEIPTS.md §2.2.2), so the harness holds
        // no answer whose receipt the operator does not.
        try {
          await cfg.receiptLog.keep({
            version: KEPT_RECEIPT_VERSION,
            receipt: verdict.receipt,
            request: base64Encode(owed.canonical),
            status,
            headers: committedHeaders(headers),
            body: base64Encode(answer),
            key: base64Encode(owed.pin.key),
            arrivedMs,
          });
        } catch (error) {
          // The shim's own failure, and no byte of the answer is relayed.
          shimAnswer(res, 500, { error: "shim_receipt_not_kept" });
          // eslint-disable-next-line no-console -- operator-facing diagnostic
          console.error(
            `harness-shim: the gateway's ${status} answer on ${at} is not relayed: its receipt is not kept: ${why(error)}`,
          );
          return;
        }
      }
    }
    // A 3xx, 4xx or 5xx answer owes no receipt (§2.6), and is relayed as it is.
    relayHead(res, upstream);
    res.end(answer);
    return;
  }

  relayHead(res, upstream);
  // The head goes out as it arrived, not with the first of the content, which
  // a model may take minutes to write. (Node's `flushHeaders` would send its
  // bytes that are not ASCII as others: it writes the lines as UTF-8.)
  res.write(new Uint8Array(0));
  upstream.on("error", (error) => {
    // The harness that leaves ends the answer too, and that is no failure.
    if (left.aborted) return;
    // eslint-disable-next-line no-console -- operator-facing diagnostic
    console.error(`harness-shim: ${brokeOff(upstream, error)}`);
  });
  // Each part goes on as it arrives, which keeps an event stream's latency.
  // `pipeline` ends each side when the other breaks off, so the harness is not
  // left with part of an answer it takes for one still under way, and what it
  // reports was said above.
  pipeline(upstream, res, () => {});
}

/** Write the head of the gateway's answer to the harness: its status, and the lines a relay hands on. */
function relayHead(res: http.ServerResponse, upstream: http.Answer): void {
  res.writeHead(upstream.statusCode, relayedFields(fieldLines(upstream)).flat());
}

/** What the shim says of an answer the gateway began and did not end. */
function brokeOff(upstream: http.Answer, error: unknown): string {
  return `the gateway's ${upstream.statusCode} answer broke off: ${why(error)}`;
}

/**
 * What an error says of itself: its message, or its code when it has none,
 * which is all Node says when no address of a host takes a connection.
 */
function why(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message || String((error as { code?: unknown }).code);
}

/** What became of a 2xx answer's receipt: the receipt, which verified, or why it is refused. */
type ReceiptVerdict = { receipt: string } | { refusal: string };

/**
 * The receipt of a 2xx answer of the gateway's, when it verifies, as a peer
 * verifies one (RECEIPTS.md §2.2.1, `verifyReceiptPLive`), or why it is
 * refused: against the request whose canonical bytes are `requestCanon`, which
 * the lease signed, and over the answer's `status`, `headers` and `body` as
 * they arrived, which the shim asked for in the identity coding. An answer
 * that carries no receipt is refused (§2.6). `arrivedMs` is the shim's clock
 * as the answer arrived (step 12).
 */
async function receiptVerdict(
  pin: ReceiptPin,
  requestCanon: Uint8Array,
  status: number,
  headers: Headers,
  body: Uint8Array,
  arrivedMs: number,
): Promise<ReceiptVerdict> {
  const headerValue = headers.get(INTERLACE_RECEIPT_HEADER);
  if (headerValue === null) return { refusal: "the answer carries no receipt" };
  const verified = await verifyReceiptPLive({
    headerValue,
    expectedActorFp: pin.actorFp,
    currentEpoch: pin.epoch,
    resolvePubkey: (epoch) => (epoch === pin.epoch ? pin.key : null),
    requestCanon,
    responseBody: body,
    responseHeaders: headers,
    responseStatus: status,
    nowMs: arrivedMs,
  });
  return verified.ok ? { receipt: headerValue } : { refusal: verified.reason };
}

/** Build (but don't listen on) the shim server — handy for tests. */
export function createShimServer(cfg: ShimConfig, source: CertSource) {
  return http.createServer((req, res) => {
    // A request the shim does not take is answered here, before what it asks
    // for is read, and one for anything but a surface next: no certificate is
    // asked for, nothing is signed, and nothing sent.
    const refusal = callerRefusal(req.headers);
    if (refusal !== null) {
      shimAnswer(res, 403, refusal);
      return;
    }
    const method = req.method ?? "GET";
    const target = forwarded(cfg, method, req.url ?? "");
    if (target === "not a path") {
      shimAnswer(res, 400, { error: "shim_not_a_path" });
      return;
    }
    if (target === "no surface") {
      shimAnswer(res, 404, { error: "shim_not_a_surface", surfaces: cfg.surfaces.map((surface) => SURFACE_PATHS[surface]) });
      return;
    }
    // An answer that owes a receipt is relayed once it verifies, so its request
    // needs the key it is checked against, and with none it is answered here,
    // before a certificate is asked for (RECEIPTS.md §2.6).
    const pin = target.receipted ? cfg.receipts : null;
    if (target.receipted && pin === null) {
      shimAnswer(res, 503, { error: "shim_receipt_key_unset", setting: SHIM_SETTINGS.receiptKey });
      return;
    }
    // The harness has left once its answer is closed before it is whole. It is
    // closed once whole too, when nothing is left to call off.
    const left = new AbortController();
    res.on("close", () => left.abort());
    // The source is asked inside the promise `handleRequest` gives. It used to
    // be asked as an argument, so a source that threw synchronously escaped
    // this `.catch` and took down the request with no 502 and no diagnostic.
    // Every source asks for its certificates when a request needs one
    // (./certificate-source.ts), so any call may fail.
    handleRequest(cfg, source, target, method, pin, req, res, left.signal).catch((err) => {
      // The harness left before its request was whole, or the shim called its
      // own off since the harness left: nobody waits for an answer, and
      // nothing failed.
      if (err === req.errored || (err instanceof Error && err.name === "AbortError")) return;
      // Shim-side failure (cert mint, signing, config, upstream dial, or an
      // answer that owes a receipt and broke off): 502, never leak internals to
      // the harness. Nothing has been written to it yet: what `handleRequest`
      // relays, it does not wait for.
      shimAnswer(res, 502, { error: "shim_failure" });
      // eslint-disable-next-line no-console -- operator-facing diagnostic
      console.error(`harness-shim request failed: ${why(err)}`);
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
  const text = getEnv(SHIM_SETTINGS.port);
  if (!text) return 8799;
  const port = tcpPortValue(text);
  if (port === null) {
    throw new Error(
      `harness-shim: ${SHIM_SETTINGS.port} is not a TCP port from 1 to 65535 written in decimal digits with no leading zero`,
    );
  }
  return port;
}

/**
 * The gateway's origin, which `CLOISTER_BASE_URL` names: an http or https URL
 * of a host and a port, with no path, query, fragment, username or password,
 * since the gateway serves its surfaces at its origin's root (a `/` alone is
 * the root). Read by the URL parser, and written as it writes an origin. A
 * value written any other way stops the shim, by the setting's name and not
 * its value, which may hold a password.
 */
function gatewayOrigin(getEnv: (k: string) => string | undefined): string {
  const name = SHIM_SETTINGS.cloisterBaseUrl;
  const text = required(getEnv, name);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    // The parser's error holds the text it was given, so it is not carried.
    throw new Error(`harness-shim: ${name} is not a URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`harness-shim: ${name} is not an http or https URL`);
  }
  if (url.href !== `${url.origin}/`) {
    throw new Error(
      `harness-shim: ${name} is not an origin: the gateway serves its surfaces at its origin's root, ` +
      "so the URL names a scheme, a host and a port, and no path, query, fragment, username or password",
    );
  }
  return url.origin;
}

/**
 * The surfaces `HARNESS_SHIM_SURFACES` names, or the two a harness uses when it
 * is unset or empty. A value that is not a list of their names, each at most
 * once with a comma between two and nothing else, stops the shim, by the
 * setting's name, rather than have it forward what the text does not say.
 */
function surfacesNamed(getEnv: (k: string) => string | undefined): readonly Surface[] {
  const text = getEnv(SHIM_SETTINGS.surfaces);
  if (!text) return HARNESS_SURFACES;
  const names = text.split(",");
  const surfaces = SURFACES.filter((surface) => names.includes(surface));
  // Each surface is found once however often it is named, and any other name not at all.
  if (surfaces.length !== names.length) {
    throw new Error(
      `harness-shim: ${SHIM_SETTINGS.surfaces} is not a list of the surfaces ${SURFACES.join(", ")}, ` +
      "each named at most once, with a comma and nothing else between two",
    );
  }
  return surfaces;
}

/**
 * What the shim holds each receipt to, as the receipt settings name it, or
 * null when `HARNESS_SHIM_RECEIPT_KEY` is unset or empty: such a shim forwards
 * no request whose answer owes one, which it could not check (RECEIPTS.md
 * §2.6). The key is read as the gateway reads its root key
 * (`ed25519PublicKeyBytes`), and the epoch as it reads the one it signs at
 * (`RECEIPT_EPOCH`, src/routes/receipt-emitter.ts): decimal digits, 1 when
 * unset. The fingerprint is the actor's, as the gateway publishes it
 * (`isActorFingerprint`); unset, it is the SHA-256 of the key, which the
 * receipts of a gateway that publishes none name (ADR-0040, amended
 * 2026-12-24). A value written any other way, or an epoch or a fingerprint set
 * with no key, stops the shim, by the setting's name.
 */
export function receiptPin(getEnv: (k: string) => string | undefined): ReceiptPin | null {
  const { receiptKey, receiptEpoch, receiptActorFp } = SHIM_SETTINGS;
  const keyText = getEnv(receiptKey) ?? "";
  const epochText = getEnv(receiptEpoch) ?? "";
  const actorFpText = getEnv(receiptActorFp) ?? "";
  if (keyText === "") {
    const without = epochText !== "" ? receiptEpoch : actorFpText !== "" ? receiptActorFp : null;
    if (without !== null) {
      throw new Error(`harness-shim: ${without} is set, and ${receiptKey}, the key it goes with, is not`);
    }
    return null;
  }
  let key: Uint8Array;
  try {
    key = ed25519PublicKeyBytes(keyText, receiptKey);
  } catch (error) {
    if (error instanceof RangeError) throw new Error(`harness-shim: ${error.message}`);
    throw error;
  }
  const epoch = epochText === "" ? 1 : canonicalDecimalValue(epochText);
  if (epoch === null) {
    throw new Error(`harness-shim: ${receiptEpoch} is not a whole number written in decimal digits`);
  }
  if (actorFpText === "") return { key, epoch, actorFp: new Uint8Array(createHash("sha256").update(key).digest()) };
  if (!isActorFingerprint(actorFpText)) {
    throw new Error(`harness-shim: ${receiptActorFp} is not a fingerprint, which is "sha256:" and 64 lowercase hex digits`);
  }
  return { key, epoch, actorFp: fingerprintDigest(actorFpText) };
}

/**
 * The file `HARNESS_SHIM_RECEIPT_LOG` names, open to keep the receipts the
 * shim verifies in (./receipt-log.ts), or null when it is unset or empty, and
 * the shim keeps none. The file is named by its absolute path, since the
 * directory the shim starts in is not the operator's to choose when a run
 * starts it, and is made when there is none. A path that is not absolute, a
 * file the shim cannot open to append to or that is not a regular file, and a
 * log set where `pin` is null, as no request whose answer owes a receipt is
 * forwarded and none would be kept, stop the shim, by the setting's name and
 * not its value.
 */
function receiptLogAt(getEnv: (k: string) => string | undefined, pin: ReceiptPin | null): ReceiptLog | null {
  const name = SHIM_SETTINGS.receiptLog;
  const path = getEnv(name) ?? "";
  if (path === "") return null;
  if (pin === null) {
    throw new Error(`harness-shim: ${name} is set, and ${SHIM_SETTINGS.receiptKey}, the key it goes with, is not`);
  }
  if (!isAbsolute(path)) throw new Error(`harness-shim: ${name} is not an absolute path`);
  try {
    return openReceiptLog(path);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(`harness-shim: ${name} names no file the shim can keep receipts in: ${why}`);
  }
}

function loadConfig(getEnv: (k: string) => string | undefined): ShimConfig {
  const port = listenPort(getEnv);
  const cloisterBaseUrl = gatewayOrigin(getEnv);
  const surfaces = surfacesNamed(getEnv);
  const preserveAuth = (getEnv(SHIM_SETTINGS.preserveAuth) ?? "") !== "";
  const receipts = receiptPin(getEnv);
  const receiptLog = receiptLogAt(getEnv, receipts);
  return { port, cloisterBaseUrl, surfaces, preserveAuth, receipts, receiptLog };
}

/**
 * Where the shim's certificates come from (./certificate-source.ts): the run
 * that started it, when Node gave the shim an IPC channel to that run, or the
 * program `HARNESS_SHIM_CERTIFICATE_COMMAND` names, by its absolute path, so
 * the program that runs is the one named. A shim has one source, so it
 * refuses to start with both, or with neither.
 */
export function certificateSource(
  getEnv: (k: string) => string | undefined,
  channel: RunChannel | null,
): CertSource {
  const command = getEnv(SHIM_SETTINGS.certificateCommand) ?? "";
  if (channel !== null) {
    if (command !== "") {
      throw new Error(
        `harness-shim: ${SHIM_SETTINGS.certificateCommand} names a certificate source, ` +
        "and the run that started the shim is another: a shim has one",
      );
    }
    // eslint-disable-next-line no-console -- operator-facing diagnostic
    return renewingSource(channelAsk(channel, (line) => console.error(line)));
  }
  if (command === "") {
    throw new Error(
      "harness-shim: no certificate source: `cloister run` starts the shim with one, " +
      `or ${SHIM_SETTINGS.certificateCommand} names a program that prints the shim's identity`,
    );
  }
  if (!isAbsolute(command)) {
    throw new Error(`harness-shim: ${SHIM_SETTINGS.certificateCommand} is not an absolute path`);
  }
  return renewingSource(commandAsk(command));
}

/**
 * Starts the shim with the configuration `getEnv` gives it, and the channel
 * to the run that started it, if one did. `main.ts` calls it with the
 * process's environment and channel; importing this module starts nothing.
 */
export function startShim(getEnv: (k: string) => string | undefined, channel: RunChannel | null) {
  const cfg = loadConfig(getEnv);
  const source = certificateSource(getEnv, channel);
  return createShimServer(cfg, source).listen(cfg.port, "127.0.0.1", () => {
    // eslint-disable-next-line no-console -- operator-facing startup line
    console.log(`harness-shim listening on http://127.0.0.1:${cfg.port} → ${cfg.cloisterBaseUrl}`);
  });
}
