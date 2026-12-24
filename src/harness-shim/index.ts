// SPDX-License-Identifier: AGPL-3.0-or-later
//
// harness-shim — the lease-aware local proxy that lets a STOCK agent harness
// (Claude Code, Codex) reach cloister's credential vault.
//
// The harness points its provider base URL at this shim; the shim attaches a
// valid Interlace lease to each request (via `lease-signer.ts`) and forwards
// to cloister's `/vault/proxy/<name>` route, streaming the response back. An
// MCP client points at the shim's `/mcp`, which it forwards to the gateway's.
// It forwards a request to those two surfaces alone (`forwarded`), and answers
// any other itself, so the certificate it signs with reaches no other route,
// and it follows no redirect, relaying a 3xx as the gateway wrote it
// (ADR-0040, amended 2026-12-23). On `/mcp` it relays a 2xx answer only once
// its receipt verifies against the key the gateway signs its receipts with,
// which the shim is given, as a peer of the gateway does (RECEIPTS.md §2.2.1,
// §2.6), and, when it is given a file to keep them in, once the receipt is
// kept there with what it commits to (./receipt-log.ts; ADR-0040, amended
// 2026-12-24). The harness holds a localhost URL only — not the LLM key (vaulted in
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
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import { Readable } from "node:stream";
import { base64Encode, base64UrlDecode } from "../wire/base64.ts";
import { canonicalDecimalValue, tcpPortValue } from "../wire/decimal.ts";
import { hexDecode } from "../wire/hex.ts";
import { verifyReceiptPLive } from "../wire/receipt-verify.ts";
import { committedHeaders, INTERLACE_RECEIPT_HEADER } from "../wire/receipts.ts";
import { MCP_PATH, VAULT_PROXY_PREFIX } from "../manifest/route-paths.ts";
import {
  channelAsk,
  commandAsk,
  renewingSource,
  type CertSource,
  type RunChannel,
} from "./certificate-source.ts";
import { signLease, type EphemeralIdentity } from "./lease-signer.ts";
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
  /**
   * Audit mode (ADR-0040 amendment). When true, the caller's own
   * `Authorization` header is **preserved** (not stripped) so an
   * OAuth-subscription harness (Claude Code Max) can forward its credential
   * through to cloister's passthrough proxy. Off (custody mode) strips it —
   * cloister injects the vaulted key instead.
   */
  preserveAuth: boolean;
  /**
   * What the receipt of each 2xx answer on `/mcp` is held to, or null when
   * no key is named, and the shim forwards no request to `/mcp`.
   */
  receipts: ReceiptPin | null;
  /**
   * The file each receipt that verifies is kept in, before its answer is
   * relayed, or null when none is named, and the shim keeps none.
   */
  receiptLog: ReceiptLog | null;
}

/**
 * What the shim holds the receipt of each 2xx answer on `/mcp` to (RECEIPTS.md
 * §2.2.1, steps 6 to 9): the actor fingerprint each receipt names, and the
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

/** A surface the shim forwards a request to (ADR-0040, amended 2026-12-23). */
export type Surface = "mcp" | "vault";

/** A request the shim forwards: where it goes, and the surface its path addresses. */
export interface Forwarded {
  /**
   * The URL the shim signs the request over and sends it to: the gateway's
   * origin, then the path and the query as Node's fetch writes them on the
   * request line, so the gateway's lease check reads the URL that was signed.
   * A fragment, and a `?` with no query after it, are not sent, so neither is
   * signed.
   */
  url: string;
  surface: Surface;
}

/**
 * Where a request with this target goes, or why it goes nowhere. The target is
 * read in origin-form (RFC 9112 §3.2.1), a path and a query, by the URL parser
 * onto the gateway's origin: one that does not begin with `/` is in another
 * form, which only a client that takes the shim for a proxy sends, and one that
 * does parses whatever follows, onto the gateway's origin, since the parser
 * ends a URL's host at the first `/` and fails on no path, query or fragment.
 * Its surface is read from the path as the parser leaves it,
 * with its dot segments resolved, which is the path the gateway's routes read:
 * the MCP edge's, or one beneath the vault proxy's prefix (`route-paths.ts`).
 * Any other path is no surface.
 */
export function forwarded(gateway: string, target: string): Forwarded | "not a path" | "no surface" {
  if (!target.startsWith("/")) return "not a path";
  const url = new URL(gateway + target);
  const surface: Surface | null = url.pathname === MCP_PATH
    ? "mcp"
    : url.pathname.startsWith(VAULT_PROXY_PREFIX) ? "vault" : null;
  if (surface === null) return "no surface";
  return { url: url.origin + url.pathname + url.search, surface };
}

/** Answer the harness with the shim's own JSON. */
function shimAnswer(res: ServerResponse, status: number, body: object): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

/** Hop-by-hop + identity headers the shim must not forward verbatim. */
// Always stripped (hop-by-hop / recomputed). `authorization` is stripped too
// in custody mode (harness sends none; cloister injects the vaulted key), but
// PRESERVED in audit mode (`preserveAuth`) so a Max/OAuth harness's own
// credential reaches cloister's passthrough proxy. Per ADR-0040 amendment.
const STRIP_ALWAYS = new Set(["host", "connection", "content-length"]);

/**
 * Handle one inbound harness request on a surface: sign over the URL it goes
 * to (what the gateway verifies), and forward it. `pin` is what the answer's
 * receipt is held to, on `/mcp`: there the answer is read whole, and relayed
 * once a 2xx answer's receipt verifies and, when the shim keeps receipts, is
 * kept. On the vault proxy, which signs no
 * receipt yet (RECEIPTS.md §2.6), `pin` is null, and the answer is streamed
 * back untouched (SSE fidelity).
 */
async function handleRequest(
  cfg: ShimConfig,
  identity: EphemeralIdentity,
  target: Forwarded,
  pin: ReceiptPin | null,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = req.method ?? "GET";
  const cloisterUrl = target.url;

  // The harness's body as it arrived: signed and sent on as these bytes, so
  // a body that is not UTF-8 (a compressed one) reaches cloister unchanged.
  const body = method === "GET" || method === "HEAD"
    ? new Uint8Array(0)
    : await readBody(req);

  const { headers: signet, canonical } = await signLease({ method, url: cloisterUrl, body, identity });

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
  // A receipt commits to the answer as the gateway writes it, so the answer
  // whose receipt is checked is asked for in no other coding, whatever the
  // harness asked for (RECEIPTS.md §2.2.1, amended 2026-12-23).
  if (pin !== null) outHeaders.set("accept-encoding", "identity");

  // A 3xx is the gateway's answer, which the harness's client may follow
  // itself, as it would with no shim. A redirect followed here would send the
  // request, the lease's headers and, in audit mode, the harness's own
  // credential to the address it names, which is neither surface (ADR-0040,
  // amended 2026-12-23). The vault relays an upstream's 3xx the same way
  // (`outboundRequest`, vault/src/inject.ts).
  const upstream = await fetch(cloisterUrl, {
    method,
    headers: outHeaders,
    body: body.length === 0 ? undefined : body,
    redirect: "manual",
  });
  // The shim's clock as the answer arrives, which a receipt's time is held to
  // (RECEIPTS.md §2.2.1, step 12).
  const arrivedMs = Date.now();

  if (pin !== null) {
    const answer = new Uint8Array(await upstream.arrayBuffer());
    if (upstream.status >= 200 && upstream.status <= 299) {
      const verdict = await receiptVerdict(pin, canonical, upstream, answer, arrivedMs);
      if ("refusal" in verdict) {
        // As if the gateway had answered 5xx (§2.2.1): no byte of it is relayed.
        shimAnswer(res, 502, { error: "shim_receipt_refused", reason: verdict.refusal });
        // eslint-disable-next-line no-console -- operator-facing diagnostic
        console.error(`harness-shim: the gateway's ${upstream.status} answer on ${MCP_PATH} is refused: ${verdict.refusal}`);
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
            request: base64Encode(canonical),
            status: upstream.status,
            headers: committedHeaders(upstream.headers),
            body: base64Encode(answer),
            key: base64Encode(pin.key),
            arrivedMs,
          });
        } catch (error) {
          // The shim's own failure, and no byte of the answer is relayed.
          shimAnswer(res, 500, { error: "shim_receipt_not_kept" });
          const why = error instanceof Error ? error.message : String(error);
          // eslint-disable-next-line no-console -- operator-facing diagnostic
          console.error(
            `harness-shim: the gateway's ${upstream.status} answer on ${MCP_PATH} is not relayed: its receipt is not kept: ${why}`,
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
  if (upstream.body) {
    // Stream, do not buffer — preserves token-by-token SSE latency.
    Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
  } else {
    res.end();
  }
}

/** Write the gateway's status and headers to the harness. */
function relayHead(res: ServerResponse, upstream: Response): void {
  res.statusCode = upstream.status;
  upstream.headers.forEach((value, key) => {
    // fetch decodes the body, so a stale content-encoding/length would lie.
    if (key === "content-encoding" || key === "content-length") return;
    res.setHeader(key, value);
  });
}

/** What became of a 2xx answer's receipt: the receipt, which verified, or why it is refused. */
type ReceiptVerdict = { receipt: string } | { refusal: string };

/**
 * The receipt of `upstream`, the gateway's 2xx answer on `/mcp`, when it
 * verifies, as a peer verifies one (RECEIPTS.md §2.2.1, `verifyReceiptPLive`),
 * or why it is refused: against the request whose canonical bytes are
 * `requestCanon`, which the lease signed, and over the status and headers as
 * they arrived and `body`, the bytes of the answer, which the shim asked for
 * in the identity coding. An answer that carries no receipt is refused
 * (§2.6). `arrivedMs` is the shim's clock as the answer arrived (step 12).
 */
async function receiptVerdict(
  pin: ReceiptPin,
  requestCanon: Uint8Array,
  upstream: Response,
  body: Uint8Array,
  arrivedMs: number,
): Promise<ReceiptVerdict> {
  const headerValue = upstream.headers.get(INTERLACE_RECEIPT_HEADER);
  if (headerValue === null) return { refusal: "the answer carries no receipt" };
  const verified = await verifyReceiptPLive({
    headerValue,
    expectedActorFp: pin.actorFp,
    currentEpoch: pin.epoch,
    resolvePubkey: (epoch) => (epoch === pin.epoch ? pin.key : null),
    requestCanon,
    responseBody: body,
    responseHeaders: upstream.headers,
    responseStatus: upstream.status,
    nowMs: arrivedMs,
  });
  return verified.ok ? { receipt: headerValue } : { refusal: verified.reason };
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
    // A request for anything but a surface is answered here, before a
    // certificate is asked for: nothing is signed, and nothing sent.
    const target = forwarded(cfg.cloisterBaseUrl, req.url ?? "");
    if (target === "not a path") {
      shimAnswer(res, 400, { error: "shim_not_a_path" });
      return;
    }
    if (target === "no surface") {
      shimAnswer(res, 404, { error: "shim_not_a_surface", surfaces: [MCP_PATH, VAULT_PROXY_PREFIX] });
      return;
    }
    // An answer on `/mcp` is relayed once its receipt verifies, so a request
    // there needs the key it is checked against, and with none it is answered
    // here, before a certificate is asked for (RECEIPTS.md §2.6).
    const pin = target.surface === "mcp" ? cfg.receipts : null;
    if (target.surface === "mcp" && pin === null) {
      shimAnswer(res, 503, { error: "shim_receipt_key_unset", setting: SHIM_SETTINGS.receiptKey });
      return;
    }
    // `source()` is now INSIDE the promise chain. It used to be evaluated as an
    // argument, so a source that threw synchronously escaped this `.catch` and
    // took down the request with no 502 and no diagnostic. Every source asks
    // for its certificates when a request needs one (./certificate-source.ts),
    // so any call may fail.
    (async () => handleRequest(cfg, await source(), target, pin, req, res))().catch((err) => {
      // Shim-side failure (cert mint, signing, config, upstream dial): 502,
      // never leak internals to the harness.
      shimAnswer(res, 502, { error: "shim_failure" });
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
 * What the shim holds each answer on `/mcp` to, as the receipt settings name
 * it, or null when `HARNESS_SHIM_RECEIPT_KEY` is unset or empty: such a shim
 * forwards no request to `/mcp`, whose answers it could not check
 * (RECEIPTS.md §2.6). The key is read as the gateway reads its root key
 * (`rootPublicKeyBytes`, src/storage/bundle-canonical.ts): base64 or base64url,
 * padded or not, of 32 bytes. The epoch and the fingerprint are read as the
 * gateway reads the ones it signs with, with their defaults (`RECEIPT_EPOCH`,
 * `RECEIPT_ACTOR_FP`, src/routes/receipt-emitter.ts): decimal digits, 1 when
 * unset; 64 hex digits in either case, SHA-256 of the key when unset. A value
 * written any other way, or an epoch or a fingerprint set with no key, stops
 * the shim, by the setting's name.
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
    key = base64UrlDecode(keyText);
  } catch {
    // The decoder's error is atob's, which says no more than this.
    throw new Error(`harness-shim: ${receiptKey} is not base64`);
  }
  if (key.length !== 32) {
    throw new Error(`harness-shim: ${receiptKey} is ${key.length} bytes, and an Ed25519 public key is 32`);
  }
  const epoch = epochText === "" ? 1 : canonicalDecimalValue(epochText);
  if (epoch === null) {
    throw new Error(`harness-shim: ${receiptEpoch} is not a whole number written in decimal digits`);
  }
  if (actorFpText === "") return { key, epoch, actorFp: new Uint8Array(createHash("sha256").update(key).digest()) };
  if (actorFpText.length !== 64) {
    throw new Error(
      `harness-shim: ${receiptActorFp} is ${actorFpText.length} characters long, where a fingerprint is 64 hex digits`,
    );
  }
  try {
    return { key, epoch, actorFp: hexDecode(actorFpText) };
  } catch {
    // The decoder's error says which, and holds none of the text.
    throw new Error(`harness-shim: ${receiptActorFp} is not 64 hex digits`);
  }
}

/**
 * The file `HARNESS_SHIM_RECEIPT_LOG` names, open to keep the receipts the
 * shim verifies in (./receipt-log.ts), or null when it is unset or empty, and
 * the shim keeps none. The file is named by its absolute path, since the
 * directory the shim starts in is not the operator's to choose when a run
 * starts it, and is made when there is none. A path that is not absolute, a
 * file the shim cannot open to append to or that is not a regular file, and a
 * log set where `pin` is null, as no request to `/mcp` is forwarded and no
 * receipt would be kept, stop the shim, by the setting's name and not its
 * value.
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
  const preserveAuth = (getEnv(SHIM_SETTINGS.preserveAuth) ?? "") !== "";
  const receipts = receiptPin(getEnv);
  const receiptLog = receiptLogAt(getEnv, receipts);
  return { port, cloisterBaseUrl, preserveAuth, receipts, receiptLog };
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
