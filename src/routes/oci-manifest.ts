// SPDX-License-Identifier: AGPL-3.0-or-later
//
// oci-manifest — what the registry reads of a manifest: the media type it is
// served as, which is the one it was pushed as, and the contents it names
// (ADR-0029, amended 2026-12-24 and 2026-12-25).
//
// A manifest's bytes need not say what it is. An image index may leave its
// `mediaType` out, and then only the push's Content-Type tells it from an
// image manifest. So a push is read here for the type it names, and the
// repository's membership row keeps it.
//
// The type says what the manifest names. A client that pulls a manifest asks
// the same repository for each content it names, so the registry takes a
// manifest only once the repository holds them.

import { isRecord } from "../backends.ts";
import type { HeldAs, MembershipKind, NamedContent } from "../storage/registry-membership.ts";
import { type Digest, isDigest } from "../storage/types.ts";
import { type ContentType, contentType, mediaType } from "../wire/media-type.ts";

/** A manifest as its push says it is, with what it names, or why the push is refused. */
export type PushedManifest =
  | {
      readonly kind: "read";
      readonly held: Extract<HeldAs, { kind: "manifest" }>;
      /** The contents it names, each once, in its order. */
      readonly names: readonly NamedContent[];
    }
  | Refused;

interface Refused { readonly kind: "refused"; readonly reason: string }

/** An image manifest's type. The registry served a manifest that named none as this, before a push's was kept. */
const IMAGE_MANIFEST = "application/vnd.oci.image.manifest.v1+json";

/** Where a manifest names contents: the fields whose descriptors name them, in order, and what those fields say they are held as. */
interface Naming { readonly fields: readonly string[]; readonly kind: MembershipKind }

const IMAGE: Naming = { fields: ["config", "layers"], kind: "blob" };
const INDEX: Naming = { fields: ["manifests"], kind: "manifest" };

/**
 * What a manifest of each type names. One of any other type names nothing
 * the registry knows of: it takes every JSON type, and does not guess what
 * another means by a field of the same name.
 */
const NAMINGS: ReadonlyMap<string, Naming> = new Map([
  [IMAGE_MANIFEST, IMAGE],
  ["application/vnd.docker.distribution.manifest.v2+json", IMAGE],
  // leyline-schema-spec/build-cache/v1/wire/manifest-shape.md
  ["application/vnd.cloister.build-cache.v1.manifest+json", IMAGE],
  ["application/vnd.oci.image.index.v1+json", INDEX],
  ["application/vnd.docker.distribution.manifest.list.v2+json", INDEX],
]);

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * What a push says `manifest` is: the media type its Content-Type names, or
 * the one the manifest names itself when the push has no Content-Type. Where
 * both name one, they name the same. A type is its essence, since a
 * Content-Type's parameters say nothing of what the manifest is, and it is a
 * JSON type, since a manifest is a JSON document. With it, what a manifest of
 * that type names.
 */
export function pushedManifest(headers: Headers, manifest: Uint8Array): PushedManifest {
  const document = jsonObject(manifest);
  if (document === null) return refused("a manifest is a JSON object");
  const sent = contentType(headers);
  if (sent.kind === "unread") return refused("the Content-Type names no media type");
  const own = ownType(document);
  if (own.kind === "unread") return refused("the manifest's mediaType names no media type");
  if (sent.kind === "media" && own.kind === "media" && sent.essence !== own.essence) {
    return refused("the manifest's mediaType is not the Content-Type it is pushed as");
  }
  const named = sent.kind === "media" ? sent : own;
  if (named.kind === "absent") {
    return refused("neither a Content-Type nor the manifest's mediaType says what the manifest is");
  }
  if (!isJsonType(named.essence)) return refused("a manifest is JSON, and its media type is not a JSON one");
  const names = namedContents(named.essence, document);
  if (names.kind === "refused") return names;
  return { kind: "read", held: { kind: "manifest", mediaType: named.essence }, names: names.contents };
}

/**
 * What a manifest is served as when its repository's row holds no type, as
 * one from before the type was kept does not: the JSON media type the
 * manifest names itself, or an image manifest's.
 */
export function unrecordedManifestType(manifest: Uint8Array): string {
  const document = jsonObject(manifest);
  const own = document === null ? null : ownType(document);
  return own?.kind === "media" && isJsonType(own.essence) ? own.essence : IMAGE_MANIFEST;
}

/** The digest `text` names, bare: `sha256:` and 64 lowercase hex digits, the one form the registry names content by. Null for any other. */
export function digestNamed(text: string): Digest | null {
  if (!text.startsWith("sha256:")) return null;
  const hex = text.slice("sha256:".length);
  return isDigest(hex) ? hex : null;
}

/**
 * The contents `manifest`, of media type `type`, names. A field its type
 * names contents in holds one descriptor or a list of them, and one that is
 * absent, or null, names none. Neither does a descriptor that gives `urls`:
 * they say where else its content is, so its repository need not hold it.
 *
 * The field says what a content is held as, and so does the descriptor's own
 * media type. Clients go by either: one that goes by the media type pushes an
 * index's layers as blobs and reads them as blobs. So where the two differ,
 * either will do, unless another descriptor names the same content and there
 * they agree.
 */
function namedContents(
  type: string, manifest: Record<string, unknown>,
): { readonly kind: "named"; readonly contents: readonly NamedContent[] } | Refused {
  const { fields, kind } = NAMINGS.get(type) ?? { fields: [], kind: "blob" };
  const contents = new Map<Digest, NamedContent>();
  for (const descriptor of fields.flatMap((field) => manifest[field] ?? [])) {
    if (!isRecord(descriptor)) return refused("the manifest names a content by something that is not a descriptor");
    const { digest: text, urls } = descriptor;
    if (Array.isArray(urls) && urls.length > 0) continue;
    const digest = typeof text === "string" ? digestNamed(text) : null;
    if (digest === null) return refused("the manifest names a content by a digest that is not sha256:<64 hex>");
    const own = kindOf(descriptor);
    if (contents.get(digest)?.kinds.length !== 1) contents.set(digest, { digest, kinds: own === kind ? [kind] : [kind, own] });
  }
  return { kind: "named", contents: [...contents.values()] };
}

/** What a descriptor's own media type says its content is held as: a manifest when it is a manifest's, and a blob when it is any other, or none. */
function kindOf(descriptor: Record<string, unknown>): MembershipKind {
  const own = ownType(descriptor);
  return own.kind === "media" && NAMINGS.has(own.essence) ? "manifest" : "blob";
}

function refused(reason: string): Refused {
  return { kind: "refused", reason };
}

/** The media type a manifest, or a descriptor, says it is of. A `mediaType` that is no text names none. */
function ownType(document: Record<string, unknown>): ContentType {
  const { mediaType: named } = document;
  if (named === undefined) return { kind: "absent" };
  return mediaType(typeof named === "string" ? named : "");
}

/** Whether `essence` is a JSON MIME type, as WHATWG MIME Sniffing defines one. */
function isJsonType(essence: string): boolean {
  return essence.endsWith("+json") || essence === "application/json" || essence === "text/json";
}

/** The JSON object `bytes` write, or null when they write none: JSON is UTF-8, with no byte order mark (RFC 8259 §8.1). */
function jsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(UTF8.decode(bytes));
    return isRecord(value) ? value : null;
  } catch {
    // lint-allow-silent: null is the answer for bytes that write no JSON, and the caller says what that means.
    return null;
  }
}
