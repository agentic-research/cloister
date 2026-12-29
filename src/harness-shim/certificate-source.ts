// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where the shim's certificates come from, and when it asks for the next.
//
// A lease certificate lives briefly: no longer than the gateway's declared
// maximum (`[gateway.policy].maxCertLifetimeSeconds`, 300 s unless declared).
// The shim holds one at a time, and asks its source for another when the one
// it holds could expire before a request it signs reaches the gateway. The
// gateway admits a request while the time it was signed at is within
// MAX_CLOCK_SKEW_MS of the gateway's clock (src/wire/lease-envelope.ts), so a
// certificate signs a request at `now` only while it stays valid
// MAX_CLOCK_SKEW_MS past `now`: a request the gateway admits by its time then
// carries a certificate the gateway admits by its window. The shim asks when
// it needs one, by the clock it signs with, so a machine that slept wakes to
// a new certificate on its next request, where a timer would not have run
// while it slept.
//
// A source gives the identity the shim signs with, a JSON object of three
// texts, each base64url without padding: `certB64`, the certificate's DER;
// `privSeedB64`, the 32-byte Ed25519 seed of the key it names; and
// `pubKeyB64`, that key. The shim reads the certificate's window from the
// certificate, with Node's X.509 parser, and refuses an identity whose
// certificate names another key, or whose seed is not that key's.
//
// There are two sources:
//   - the run that started the shim (`cloister run`), over the Node IPC
//     channel it started the shim with (./certificate-protocol.ts). The shim
//     ends when that channel closes (./main.ts).
//   - a program the operator names in HARNESS_SHIM_CERTIFICATE_COMMAND, which
//     the shim runs with no arguments each time it needs a certificate, and
//     which prints the identity on its standard output, as AWS's
//     `credential_process` and Kubernetes' exec credential plugins print
//     theirs.

import { spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { canonicalBase64UrlBytes } from "../wire/base64.ts";
import { isRecord } from "../wire/json-object.ts";
import { MAX_CLOCK_SKEW_MS } from "../wire/lease-envelope.ts";
import { CERTIFICATE_REQUEST, hasKeys, readAnswer } from "./certificate-protocol.ts";
import { signingKey, type EphemeralIdentity } from "./lease-signer.ts";

/**
 * A `CertSource` yields the identity a request is signed with, when the
 * request is made. It may return a promise (cloister-f2338f): a source that
 * asks for a certificate waits for one.
 */
export type CertSource = () => EphemeralIdentity | Promise<EphemeralIdentity>;

/** An identity the shim was given, with its certificate's window, read from the certificate. */
export interface HeldIdentity {
  identity: EphemeralIdentity;
  /** The first Unix second the certificate is valid. */
  notBefore: number;
  /** The last Unix second it is valid. */
  notAfter: number;
}

const IDENTITY_KEYS = ["certB64", "privSeedB64", "pubKeyB64"];

const NOT_AN_IDENTITY = "harness-shim: an identity is an object of three texts, certB64, privSeedB64 and pubKeyB64";

/**
 * `value` read as an identity a source gave. A refusal names what is wrong
 * and never repeats a value: the seed is a private key.
 */
export async function heldIdentity(value: unknown): Promise<HeldIdentity> {
  if (!isRecord(value) || !hasKeys(value, IDENTITY_KEYS)) throw new Error(NOT_AN_IDENTITY);
  const { certB64, privSeedB64, pubKeyB64 } = value;
  if (typeof certB64 !== "string" || typeof privSeedB64 !== "string" || typeof pubKeyB64 !== "string") {
    throw new Error(NOT_AN_IDENTITY);
  }
  // The shim sends the certificate as written, and the gateway reads it only
  // as the one base64url text of its bytes (`parseAuthHeaders`).
  const der = canonicalBase64UrlBytes(certB64);
  if (der === null || der.length === 0) {
    throw new Error("harness-shim: certB64 is not a certificate's DER in base64url without padding");
  }
  if (canonicalBase64UrlBytes(pubKeyB64)?.length !== 32) {
    throw new Error("harness-shim: pubKeyB64 is not a 32-byte Ed25519 public key in base64url without padding");
  }
  if (canonicalBase64UrlBytes(privSeedB64)?.length !== 32) {
    throw new Error("harness-shim: privSeedB64 is not a 32-byte Ed25519 seed in base64url without padding");
  }
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(der);
  } catch (error) {
    throw new Error("harness-shim: certB64 is not an X.509 certificate", { cause: error });
  }
  const named = certificate.publicKey;
  if (named.asymmetricKeyType !== "ed25519" || named.export({ format: "jwk" }).x !== pubKeyB64) {
    throw new Error("harness-shim: the certificate names another key than pubKeyB64");
  }
  const identity: EphemeralIdentity = { certB64, privSeedB64, pubKeyB64 };
  try {
    await signingKey(identity);
  } catch {
    // Web Crypto refuses a seed that is not the public key's. Its error is
    // not carried: what it says of the key is not this message's to repeat.
    throw new Error("harness-shim: privSeedB64 is not the seed of the key pubKeyB64 names");
  }
  return {
    identity,
    notBefore: certificate.validFromDate.getTime() / 1000,
    notAfter: certificate.validToDate.getTime() / 1000,
  };
}

/**
 * Whether a request the shim signs at `nowMs` reaches the gateway while the
 * certificate is valid: valid now, and still valid MAX_CLOCK_SKEW_MS later,
 * read to the second as the gateway reads its clock (`verifyAndUpsertLease`,
 * src/routes/lease-middleware.ts).
 */
export function usableAt(held: HeldIdentity, nowMs: number): boolean {
  return Math.floor(nowMs / 1000) >= held.notBefore
    && Math.floor((nowMs + MAX_CLOCK_SKEW_MS) / 1000) <= held.notAfter;
}

/**
 * A source that holds one identity, and asks `ask` for the next when the one
 * it holds would not reach the gateway valid. Requests that need one while
 * it is asking wait for the same answer. A failed ask fails the requests
 * waiting on it, and the next request asks again.
 */
export function renewingSource(ask: () => Promise<unknown>, now: () => number = Date.now): CertSource {
  let held: HeldIdentity | null = null;
  let asking: Promise<HeldIdentity> | null = null;
  return async () => {
    if (held !== null && usableAt(held, now())) return held.identity;
    asking ??= (async () => heldIdentity(await ask()))().finally(() => {
      asking = null;
    });
    const next = await asking;
    if (!usableAt(next, now())) {
      throw new Error(
        "harness-shim: the certificate the shim was given is not valid now and for the " +
        `${MAX_CLOCK_SKEW_MS} ms a request it signs may take to reach the gateway`,
      );
    }
    held = next;
    return next.identity;
  };
}

/**
 * Node's IPC channel to the run that started the shim, which Node gives the
 * process (./main.ts): `send` writes a message, and the listeners hear each
 * message the run sends and the channel's end.
 */
export interface RunChannel {
  send(message: unknown, callback: (error: Error | null) => void): void;
  onMessage(listener: (message: unknown) => void): void;
  onDisconnect(listener: () => void): void;
}

/**
 * Asks the run at the other end of `channel` for each certificate. The run
 * answers each request once, in order (./certificate-protocol.ts).
 * `renewingSource` asks once at a time; a request made while one is
 * unanswered is refused.
 */
export function channelAsk(channel: RunChannel, log: (line: string) => void): () => Promise<unknown> {
  let waiting: { resolve: (value: unknown) => void; reject: (error: Error) => void } | null = null;
  let closed = false;
  channel.onMessage((message) => {
    const answered = waiting;
    waiting = null;
    if (answered === null) {
      log("harness-shim: the run sent a message the shim did not ask for, and the shim reads none");
      return;
    }
    try {
      answered.resolve(readAnswer(message));
    } catch (error) {
      answered.reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
  channel.onDisconnect(() => {
    closed = true;
    waiting?.reject(new Error("harness-shim: the run's channel closed before it answered"));
    waiting = null;
  });
  return () => new Promise((resolve, reject) => {
    if (closed) {
      reject(new Error("harness-shim: the run's channel is closed"));
      return;
    }
    if (waiting !== null) {
      reject(new Error("harness-shim: a certificate was asked for while another was being issued"));
      return;
    }
    const request = { resolve, reject };
    waiting = request;
    channel.send(CERTIFICATE_REQUEST, (error) => {
      if (error === null || waiting !== request) return;
      waiting = null;
      reject(new Error(`harness-shim: could not ask the run for a certificate: ${error.message}`));
    });
  });
}

/** How the shim runs a program: what it printed, once it has ended. */
export type ProgramRunner = (program: string) => Promise<string>;

/**
 * Asks the program at `program` for each certificate: the shim runs it with
 * no arguments and reads the identity it prints, as JSON, on its standard
 * output. What it writes to its standard error is the shim's to show.
 */
export function commandAsk(program: string, run: ProgramRunner = runProgram): () => Promise<unknown> {
  return async () => {
    const printed = await run(program);
    try {
      return JSON.parse(printed);
    } catch {
      // The text holds a private key when it is an identity written wrong,
      // so neither it nor the parser's report of it is repeated.
      throw new Error("harness-shim: the certificate command printed no JSON");
    }
  };
}

/**
 * Runs `program` with no arguments, its standard error the shim's own, and
 * resolves with what it printed once it exits with status 0.
 */
function runProgram(program: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, [], { stdio: ["ignore", "pipe", "inherit"] });
    const chunks: Uint8Array[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.once("error", (error) => {
      reject(new Error(`harness-shim: could not run the certificate command: ${error.message}`));
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve(new TextDecoder().decode(Buffer.concat(chunks)));
      } else {
        reject(new Error(
          `harness-shim: the certificate command ${signal === null ? `exited with status ${code}` : `was ended by ${signal}`}`,
        ));
      }
    });
  });
}
