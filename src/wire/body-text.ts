// SPDX-License-Identifier: AGPL-3.0-or-later
//
// body-text — the gateway's reading of a request body as text. The lease gate
// reads a body once, as bytes, because the lease verifies the bytes as they
// arrived (interlace-spec 0.1.0 §3.2), and a route reads the text from them
// here.

/**
 * The text of `body`, decoded as workerd's `Body.text()` decodes a body:
 * UTF-8, each byte it cannot read replaced with U+FFFD (`fatal: false`), and
 * a leading byte order mark kept as U+FEFF (`ignoreBOM: true`, the Encoding
 * Standard's "UTF-8 decode without BOM"). A route reads the text it read from
 * `request.text()`, so a JSON body that starts with the mark is still not
 * JSON (RFC 8259 §8.1). `TextDecoder`'s default drops the mark;
 * `test/wire/body-text.test.ts` holds this function to workerd's `text()`.
 */
export function bodyText(body: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(body);
}
