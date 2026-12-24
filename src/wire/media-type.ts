// SPDX-License-Identifier: AGPL-3.0-or-later
//
// media-type — what a message's Content-Type says it holds, read by the
// gateway in one place (lint:media-type).
//
// A Content-Type is a MIME type, which WHATWG's MIME Sniffing Standard reads
// ("parse a MIME type"): its type and subtype are compared without case, and
// what follows the first `;` is its parameters. `node:util`'s `MIMEType`
// implements that algorithm, and workerd ships it under `nodejs_compat`,
// which both of the gateway's deployment paths set. Matched as text, the
// header was read three ways: as holding `text/event-stream` anywhere
// (`application/json; x="text/event-stream"` read as an event stream), and
// as starting with a type (`text/event-streamx` read as one).

import { MIMEType } from "node:util";

/** What a message's Content-Type, or a document's own field in its place, says it holds. */
export type ContentType =
  /** It says nothing: the message has no Content-Type. */
  | { readonly kind: "absent" }
  /**
   * Its Content-Type is no MIME type, as the parser reads one: a value that
   * names no type and subtype, or more than one, as two Content-Type headers
   * combine into, which Fetch's "extract a MIME type" would read as the last.
   * A message whose type cannot be told is read as having none.
   */
  | { readonly kind: "unread"; readonly value: string }
  /** Its Content-Type is a MIME type; `essence` is its type and subtype, lowercased. */
  | { readonly kind: "media"; readonly essence: string };

/** What `headers`' Content-Type says the message holds. */
export function contentType(headers: Headers): ContentType {
  const value = headers.get("content-type");
  return value === null ? { kind: "absent" } : mediaType(value);
}

/** What `value` names as a media type. */
export function mediaType(value: string): ContentType {
  try {
    return { kind: "media", essence: new MIMEType(value).essence };
  } catch {
    // lint-allow-silent: the parser's refusal says the value is no MIME type, which is all the result says, with the value
    return { kind: "unread", value };
  }
}

/** Whether `headers`' Content-Type is the MIME type whose essence is `essence` (written lowercase). */
export function hasMediaType(headers: Headers, essence: string): boolean {
  const type = contentType(headers);
  return type.kind === "media" && type.essence === essence;
}
