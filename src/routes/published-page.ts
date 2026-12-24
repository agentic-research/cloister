// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The pages the gateway publishes: JSON anyone may read and any cache may
// keep. The discovery index, the identity bridge's documents, the epochs of
// the gateway's receipt keys and the MCP registry's listing are written here,
// and no other answer the gateway writes tells a cache to keep it
// (lint/test/cached-answers.test.mjs).
//
// A cache serves its copy for as long as the page says, and then asks for the
// page again by the tag it came with (RFC 9111 §4.3). A 304 tells it to go on
// serving that copy, so the tag has to change whenever the page does: it is
// the SHA-256 of the page's bytes (ADR-0007, amended 2026-12-24).

import { digestBytes } from "../storage/canonical.ts";
import { digestTag, namesTag } from "../wire/entity-tag.ts";

/** How long a cache serves a page before it asks again, when the page does not say. */
const MAX_AGE_SECONDS = 300;

export interface PageOptions {
  /** The page's media type, when it is not plain JSON's. */
  readonly contentType?: string;
  /** How long a cache serves the page before it asks again. */
  readonly maxAgeSeconds?: number;
  /** Whether a script of any origin may read the page (Fetch's CORS protocol). */
  readonly anyOrigin?: boolean;
}

/**
 * `body` as a page, or a 304 when `request` names the page by its tag: the
 * reader holds these bytes already (RFC 9110 §13.1.2). A 304 carries every
 * field the page would, but the one that describes the content it leaves out
 * (§15.4.5).
 */
export async function publishedPage(request: Request, body: object, options: PageOptions = {}): Promise<Response> {
  const bytes = new TextEncoder().encode(JSON.stringify(body, null, 2));
  const etag = digestTag(await digestBytes(bytes));
  const headers = {
    "cache-control": `public, max-age=${options.maxAgeSeconds ?? MAX_AGE_SECONDS}, must-revalidate`,
    etag,
    ...(options.anyOrigin ? { "access-control-allow-origin": "*" } : {}),
  };
  if (namesTag(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(bytes, {
    status: 200,
    headers: { ...headers, "content-type": options.contentType ?? "application/json; charset=utf-8" },
  });
}
