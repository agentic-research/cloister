// SPDX-License-Identifier: AGPL-3.0-or-later
//
// decimal — the reading of an integer written in decimal, by the gateway,
// the harness shim and the CLI.
// `Number.parseInt` keeps a text's leading digits and drops the rest ("2abc"
// reads as 2), and `Number` reads a sign, a point, an exponent and spaces, so
// neither says whether the text was the number. This reads the digits and
// nothing else.

/**
 * The integer `text` writes when it is the one text that writes it: ASCII
 * decimal digits with no leading zero (`0` alone writes zero), as `String`
 * writes a safe integer. The text and the value then name each other, which a
 * text that is signed or hashed as written needs: X-Signet-Ts, which the lease
 * signature takes as sent (interlace-spec 0.1.0 §3.2) and the reference
 * implementation writes as `str(int)`. Null for any other text, and for a value
 * past `Number.MAX_SAFE_INTEGER`, which a number does not hold exactly.
 */
export function canonicalDecimalValue(text: string): number | null {
  if (!/^(?:0|[1-9][0-9]*)$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * The TCP port `text` writes, read as `canonicalDecimalValue` reads an
 * integer, when it is a port a listener is given and a client dials: 1 to
 * 65535. Null for any other text, and for 0, which a listener takes as any
 * port the system picks, so no client would know where to dial.
 */
export function tcpPortValue(text: string): number | null {
  const port = canonicalDecimalValue(text);
  return port !== null && port >= 1 && port <= 65_535 ? port : null;
}
