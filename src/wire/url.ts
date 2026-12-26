// SPDX-License-Identifier: AGPL-3.0-or-later
//
// url: what a URL parser (WHATWG URL) reads a text as, for a caller to whom a
// text that is no URL is an answer and not a failure. Its exit is the
// platform's own `URL.parse`, which the pinned workerd has and the types the
// gate checks with do not declare.

/** What a URL parser reads `text` as, or undefined when it reads no URL. */
export function parsedUrl(text: string, base?: string): URL | undefined {
  try {
    return new URL(text, base);
  } catch {
    // lint-allow-silent: the parser throws only a TypeError, for a text that is no URL, which undefined says.
    return undefined;
  }
}
