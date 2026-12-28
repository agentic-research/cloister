// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Bytes read as UTF-8, by the Encoding Standard's decoder.

// `fatal` refuses bytes that are no UTF-8, where the decoder would write
// U+FFFD for them. `ignoreBOM` keeps a byte order mark that starts the text,
// where the decoder would drop it: whoever wrote the text wrote it.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The text `bytes` are the UTF-8 of, whole. A TypeError when they are no UTF-8. */
export function utf8Text(bytes: Uint8Array): string {
  return UTF8.decode(bytes);
}
