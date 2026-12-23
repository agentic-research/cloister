// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the harness shim and the run that started it say to each other, over
// the Node IPC channel the run starts it with (`launchSession`,
// cli/lib/harness/launch.mjs). The shim asks for a certificate when it needs
// one (./certificate-source.ts), and the run answers each request once, in
// the order they came, with a certificate its authority issued then
// (cli/lib/harness/dev-authority.mjs), or with why it issued none. Each
// message is a JSON value, as Node's IPC channel carries one, and each end
// writes and reads the messages through this module alone.

import type { EphemeralIdentity } from "./lease-signer.ts";

/** What the shim sends the run to ask for a certificate. */
export const CERTIFICATE_REQUEST = { want: "certificate" } as const;

/** The run's answer to one request. */
export type CertificateAnswer =
  | { certificate: EphemeralIdentity }
  | { refused: string };

/** Whether `message` is CERTIFICATE_REQUEST, and nothing else. */
export function isCertificateRequest(message: unknown): boolean {
  return isRecord(message) && hasKeys(message, ["want"]) && message.want === CERTIFICATE_REQUEST.want;
}

/** The answer that gives the shim `identity`. */
export function certificateAnswer(identity: EphemeralIdentity): CertificateAnswer {
  return { certificate: { certB64: identity.certB64, privSeedB64: identity.privSeedB64, pubKeyB64: identity.pubKeyB64 } };
}

/** The answer that says why the run issued no certificate. */
export function refusedAnswer(why: string): CertificateAnswer {
  return { refused: why };
}

/**
 * `message` read as an answer: the identity it gives, which the shim reads
 * whole before it signs with it (`heldIdentity`, ./certificate-source.ts), or
 * an error that says why there is none. A message of another shape is refused
 * without repeating it, since an identity written wrong holds a private key.
 */
export function readAnswer(message: unknown): unknown {
  if (isRecord(message) && hasKeys(message, ["certificate"])) return message.certificate;
  if (isRecord(message) && hasKeys(message, ["refused"]) && typeof message.refused === "string") {
    throw new Error(`harness-shim: the run issued no certificate: ${message.refused}`);
  }
  throw new Error("harness-shim: the run answered with neither a certificate nor a refusal");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value`'s own keys are `keys`, in any order, and no others. */
export function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
