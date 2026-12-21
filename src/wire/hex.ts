// SPDX-License-Identifier: AGPL-3.0-or-later
//
// hex — the gateway's one hex codec (RFC 4648 §8, base16). It writes two
// digits a byte, in lower case, as every format here writes them, and reads
// either case. The vault library keeps its own (`vault/src/`), as it keeps its
// own base64 (`src/wire/base64.ts`).
//
// Its exit is the language's own `Uint8Array.prototype.toHex` and
// `Uint8Array.fromHex`, which write and read as these do and which the pinned
// workerd has; the TypeScript the gate checks with declares neither.

/** The hex of `bytes`: two lowercase digits a byte. */
export function hexEncode(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * The bytes of hex `text`: two digits a byte, in either case. Throws a
 * `SyntaxError`, as `Uint8Array.fromHex` does, on text of odd length or with
 * any character that is not a hex digit, and says which without the text.
 */
export function hexDecode(text: string): Uint8Array {
  if (text.length % 2 !== 0) throw new SyntaxError(`hex text of odd length ${text.length}`);
  if (!/^[0-9a-fA-F]*$/.test(text)) throw new SyntaxError("hex text holds a character that is not a hex digit");
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
