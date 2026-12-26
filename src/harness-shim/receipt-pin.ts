// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a receipt is held to when one key is known for its gateway: the key
// that signs at one epoch, and the actor each receipt names. The shim is given
// the three as its settings (./index.ts), and the auditor of a log it kept
// gives them to `cloister receipts verify` as flags, so the one reading of
// them is here, and neither takes a pin the other would not (ADR-0040, amended
// 2026-12-26).

import { createHash } from "node:crypto";

import { fingerprintDigest, isActorFingerprint } from "../routes/actor-fingerprint.ts";
import { canonicalDecimalValue } from "../wire/decimal.ts";
import { ed25519PublicKeyBytes } from "../wire/public-key.ts";

/**
 * What a receipt is held to (RECEIPTS.md §2.2.1, steps 6 to 9): the actor
 * fingerprint it names, and the public key that signs the gateway's receipts
 * at one epoch. A receipt signed at another epoch is refused (step 7) until
 * its epoch and key are given.
 */
export interface ReceiptPin {
  /** The Ed25519 public key that signs at `epoch`, 32 bytes. */
  key: Uint8Array;
  epoch: number;
  /** The fingerprint each receipt names, 32 bytes. */
  actorFp: Uint8Array;
}

/** A value for each part of a pin: its text, or what a refusal calls it. */
interface PinParts<Rest> {
  key: string;
  epoch: Rest;
  actorFp: Rest;
}

/**
 * The pin `texts` write. The key is read as the gateway reads its root key
 * (`ed25519PublicKeyBytes`), and the epoch as it reads the one it signs at
 * (`RECEIPT_EPOCH`, src/routes/receipt-emitter.ts): decimal digits, 1 when it
 * is not given. The fingerprint is the actor's, as the gateway publishes it
 * (`isActorFingerprint`); when it is not given it is the SHA-256 of the key,
 * which the receipts of a gateway that publishes none name (ADR-0040, amended
 * 2026-12-24). A text written any other way throws a RangeError, which says
 * why of the part as `names` calls it, and never says the text.
 */
export function readReceiptPin(texts: PinParts<string | undefined>, names: PinParts<string>): ReceiptPin {
  const key = ed25519PublicKeyBytes(texts.key, names.key);
  const epoch = texts.epoch === undefined ? 1 : canonicalDecimalValue(texts.epoch);
  if (epoch === null) throw new RangeError(`${names.epoch} is not a whole number written in decimal digits`);
  if (texts.actorFp === undefined) {
    return { key, epoch, actorFp: new Uint8Array(createHash("sha256").update(key).digest()) };
  }
  if (!isActorFingerprint(texts.actorFp)) {
    throw new RangeError(`${names.actorFp} is not a fingerprint, which is "sha256:" and 64 lowercase hex digits`);
  }
  return { key, epoch, actorFp: fingerprintDigest(texts.actorFp) };
}
