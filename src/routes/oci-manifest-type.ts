// SPDX-License-Identifier: AGPL-3.0-or-later
//
// oci-manifest-type — the media type the registry serves a manifest as: the
// one it was pushed as (ADR-0029, amended 2026-12-24).
//
// A manifest's bytes need not say what it is. An image index may leave its
// `mediaType` out, and then only the push's Content-Type tells it from an
// image manifest. So a push is read here for the type it names, and the
// repository's membership row keeps it.

import { isRecord } from "../backends.ts";
import type { HeldAs } from "../storage/registry-membership.ts";
import { type ContentType, contentType, mediaType } from "../wire/media-type.ts";

/** A manifest as its push says it is, or why the push is refused. */
export type PushedManifest =
  | Extract<HeldAs, { kind: "manifest" }>
  | { readonly kind: "refused"; readonly reason: string };

/** What the registry served a manifest that named no type as, before a push's was kept. */
const IMAGE_MANIFEST = "application/vnd.oci.image.manifest.v1+json";

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * What a push says `manifest` is: the media type its Content-Type names, or
 * the one the manifest names itself when the push has no Content-Type. Where
 * both name one, they name the same. A type is its essence, since a
 * Content-Type's parameters say nothing of what the manifest is, and it is a
 * JSON type, since a manifest is a JSON document.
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
  return { kind: "manifest", mediaType: named.essence };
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

function refused(reason: string): PushedManifest {
  return { kind: "refused", reason };
}

/** The media type `document` says it is. A `mediaType` that is no text names none. */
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
