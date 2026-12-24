// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Archival CA bundle endpoint (RECEIPTS.md §2.3 / §2.2.2).
//
//   GET /interlace/ca-bundle              — list all known epochs
//   GET /interlace/ca-bundle/<epoch>      — fetch the bundle entry for <epoch>
//
// Per §2.2.2 step 2 (audit form), V uses this to resolve historical
// pubkeys when replaying receipts against retired epochs. Per §2.3,
// retired entries MUST remain resolvable until the operator's
// `ca_decommission_after` elapses.
//
// Constant-time 404 (per §9.4) — unknown epoch returns the same shape
// as a known-but-empty bundle entry to avoid epoch-enumeration oracles.
//
// Auth gating: the bundle entries themselves are PUBLIC by design
// (V can be anyone, including untrusted observers, per the spec's
// open-audit model). No lease gate on this endpoint.
//
// The entries are the epochs the gateway publishes (`receiptEpochs`,
// `src/routes/published-actor.ts`): those TrustStore records its own
// receipt keys at, or, in a run, the run's authority's one epoch
// (ADR-0042, amended 2026-12-24).

import { claimMatcher, type EdgeRoute } from "../router.ts";
import { CA_BUNDLE_PATHS, FIXED_MOUNTS } from "../manifest/route-claims.ts";
import type { Env } from "../types.ts";
import { receiptEpochs, runMisconfigured, type ReceiptEpochs } from "./published-actor.ts";
import { canonicalDecimalValue } from "../wire/decimal.ts";

const PATTERN_LOOKUP = new URLPattern({ pathname: CA_BUNDLE_PATHS.epoch });

interface CaBundleListEntry {
  epoch:                   number;
  status:                  "active" | "retired";
  issued_at_ms:            number;
  retired_at_ms:           number | null;
  signing_key_pubkey:      string;      // base64url no-pad
  external_anchor_uri:     string | null;
  has_compromise_notice:   boolean;
}

interface CaBundleListBody {
  version: "v1";
  epochs: CaBundleListEntry[];
}

interface CaBundleEntryBody {
  version:                "v1";
  epoch:                  number;
  status:                 "active" | "retired";
  signing_key_pubkey:     string;
  cert_der?:              string;
  issued_at_ms:           number;
  retired_at_ms:          number | null;
  external_anchor_uri:    string | null;
  compromise_notice?:     string;
}

export class CaBundleRoute implements EdgeRoute {
  private readonly answers = claimMatcher(FIXED_MOUNTS.caBundle.claims);

  match(request: Request): boolean {
    return this.answers(request);
  }

  async handle(request: Request, env: Env): Promise<Response> {
    let epochs: ReceiptEpochs;
    try {
      epochs = await receiptEpochs(env);
    } catch (error) {
      return runMisconfigured(error, "ca_bundle");
    }
    const url = new URL(request.url);

    if (url.pathname === CA_BUNDLE_PATHS.list) {
      const entries = await epochs.list();
      const body: CaBundleListBody = {
        version: "v1",
        epochs: entries.map((e) => ({
          epoch:                 e.epoch,
          status:                e.status,
          issued_at_ms:          e.issued_at_ms,
          retired_at_ms:         e.retired_at_ms,
          signing_key_pubkey:    e.signing_key_pubkey_b64u,
          external_anchor_uri:   e.external_anchor_uri,
          has_compromise_notice: e.compromise_notice_b64u !== null,
        })),
      };
      return jsonResponse(body, 200);
    }

    const m = PATTERN_LOOKUP.exec(request.url);
    const epochRaw = m?.pathname.groups.epoch;
    // An epoch is found by the one text `String` writes of it, and by no other.
    const epoch = epochRaw === undefined ? null : canonicalDecimalValue(epochRaw);
    if (epoch === null) return notFound();

    const entry = await epochs.entry(epoch);
    if (entry === null) return notFound();

    const body: CaBundleEntryBody = {
      version:             "v1",
      epoch:               entry.epoch,
      status:              entry.status,
      signing_key_pubkey:  entry.signing_key_pubkey_b64u,
      issued_at_ms:        entry.issued_at_ms,
      retired_at_ms:       entry.retired_at_ms,
      external_anchor_uri: entry.external_anchor_uri,
    };
    if (entry.cert_der_b64u !== null)          body.cert_der          = entry.cert_der_b64u;
    if (entry.compromise_notice_b64u !== null) body.compromise_notice = entry.compromise_notice_b64u;
    return jsonResponse(body, 200);
  }
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type":  "application/json; charset=utf-8",
      "cache-control": "public, max-age=60",
    },
  });
}

function notFound(): Response {
  return new Response(
    JSON.stringify({ version: "v1", error: "not_found" }),
    {
      status: 404,
      headers: {
        "content-type":  "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}
