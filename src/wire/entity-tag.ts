// SPDX-License-Identifier: AGPL-3.0-or-later
//
// entity-tag — the tag the gateway names an answer's content by (ETag, RFC
// 9110 §8.8.3), and whether a request names content by it (If-None-Match,
// §13.1.2).

import type { Digest } from "../storage/types.ts";

/** A tag the gateway writes. `digestTag` alone makes one, so it changes whenever the content it names does. */
export type EntityTag = string & { readonly __entityTag: unique symbol };

/**
 * The tag of the content `digest` is the digest of. Content that differs in
 * any byte has another, so it is a strong validator (RFC 9110 §8.8.1).
 */
export function digestTag(digest: Digest): EntityTag {
  return `"sha256:${digest}"` as EntityTag;
}

/**
 * One member of an If-None-Match list, with the comma or the end that follows
 * it: an entity tag, its opaque part captured, or nothing, since a list may
 * hold empty members (RFC 9110 §5.6.1, §8.8.3).
 */
const MEMBER = /[\t ]*(?:(?:W\/)?("[!#-~\x80-\uffff]*")[\t ]*)?(?:,|$)/gy;

/**
 * Whether `ifNoneMatch`, a request's field or null, names the content whose
 * strong tag is `tag`: `*` names whatever there is, and a list names the
 * content of each tag it holds. A tag is compared without the `W/` of a weak
 * one (§8.8.3.2), which a proxy that compresses the answer writes.
 *
 * The list is read tag by tag, since a tag may hold a comma, and no further
 * than the first member that is no tag, as Go's net/http reads it. Content
 * the field does not name is sent whole.
 */
export function namesTag(ifNoneMatch: string | null, tag: EntityTag): boolean {
  if (ifNoneMatch === null) return false;
  if (ifNoneMatch === "*") return true;
  return [...ifNoneMatch.matchAll(MEMBER)].some(([, opaque]) => opaque === tag);
}
