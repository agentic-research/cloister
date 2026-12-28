// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The BLAKE3-256 of bytes a test holds whole, by the function the gateway
// names content with (`blake3HexOfParts`, src/wire/cas-hash.ts), which is given
// content in parts.

import { blake3HexOfParts } from "../../src/wire/cas-hash.ts";

/** BLAKE3-256 of `bytes`, hex-encoded lowercase. */
export function blake3Hex(bytes: Uint8Array): string {
  return blake3HexOfParts(bytes.length, [bytes]);
}
