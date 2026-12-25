// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Per-tenant dispatch route — entry-point for ADR-0030 §A2 multi-tenant
// routing (cloister-0f144c).
//
// Inbound request → match table → forward to that tenant's workerd via
// a service-binding Fetcher. Two match modes:
//
//   - "sni"         — exact match against the URL's host header. O(1)
//                     hash-table lookup. Right for TLS-terminating
//                     deployments where each tenant gets a distinct
//                     subdomain (alice.cluster.example.com).
//   - "path-prefix" — prefix match against the URL's pathname. First-
//                     match-wins scan (table order is the precedence).
//                     The prefix is STRIPPED before forwarding so the
//                     tenant's bundles see the inner path. Right for
//                     internal / dev / single-host deployments.
//
// Mixed mode is permitted: different tenants in the same table may use
// different modes. The router checks SNI first (O(1)), then path-prefix
// (linear). A tenant that matches BOTH modes (e.g. operator declares
// the same name twice with different modes) is rejected at instantiation
// — names must be unique.
//
// Per threat-model §13.7.1:
//
//   - A row whose binding is not wired is answered the gateway's one 404
//     (`notFound`), and so is a request no row takes, by the Router: the
//     answer a tenant's own gateway gives a disclosure it refuses (§9.2),
//     so the entry-point isn't a cross-tenant peer-existence oracle.
//   - A request whose tenant gives no answer is answered 502 (`relayed`),
//     as one relayed to any peer is. That says a tenant is declared there,
//     as what it answers anyone does while it runs.
//   - Lease verification runs INSIDE the target tenant's gateway, after
//     dispatch (threat model §13.7.1): this route is a pre-auth
//     dispatcher, the routing primitive, and makes no access-control
//     decision. The target's own gate verifies the lease and records a
//     refusal (ADR-0085). A target that is not a gateway verifies nothing,
//     so which bundles a tenant binding may name matters; ADR-0085 leaves
//     that declaration open.

import type { EdgeRoute } from "../router.ts";
import type { TenantDispatchSpec, TenantDispatchRow } from "../manifest/types.ts";
import type { Env } from "../types.ts";
import { addressed, bindingNamed, isHttpEndpoint } from "../core-env.ts";
import { hostProblem, pathProblem, tenantRowClaims, type Claim } from "../manifest/route-claims.ts";
import { notFound } from "./not-found.ts";
import { relayed } from "./relay.ts";

// ── Compile-time route construction ──────────────────────────────────────

/**
 * Compiled dispatch table. Built once at construction; reused across
 * requests. SNI rows go in a Map for O(1) lookup; path-prefix rows
 * stay in an array (first-match scan, table order is precedence).
 */
interface CompiledTable {
  readonly sni: ReadonlyMap<string, TenantDispatchRow>;
  readonly pathPrefix: readonly TenantDispatchRow[];
}

/**
 * Compile + validate a TenantDispatchSpec. Throws on operator errors:
 *
 *   - Empty `name`, `mode`, `matchValue`, or `binding`
 *   - Unknown `mode` (must be "sni" | "path-prefix")
 *   - Duplicate `name` across rows
 *   - Duplicate SNI `matchValue` (two tenants can't claim the same host)
 *   - A `matchValue` no request names: an SNI value that is not a hostname
 *     as a URL parser writes one, a prefix that is not a path as it writes
 *     one, or one with an empty segment (`hostProblem`, `pathProblem`)
 *
 * Exported for the test suite + the runtime instantiator.
 */
export function compileDispatchTable(spec: TenantDispatchSpec): CompiledTable {
  const sni = new Map<string, TenantDispatchRow>();
  const pathPrefix: TenantDispatchRow[] = [];
  const seenNames = new Set<string>();

  for (const row of spec.tenants) {
    if (!row.name) {
      throw new TypeError("tenantDispatch: empty tenant name in row");
    }
    if (seenNames.has(row.name)) {
      throw new TypeError(`tenantDispatch: duplicate tenant name ${JSON.stringify(row.name)}`);
    }
    seenNames.add(row.name);

    if (!row.matchValue) {
      throw new TypeError(
        `tenantDispatch: tenant ${JSON.stringify(row.name)} has empty matchValue`,
      );
    }
    if (!row.binding) {
      throw new TypeError(
        `tenantDispatch: tenant ${JSON.stringify(row.name)} has empty binding`,
      );
    }

    if (row.mode === "sni") {
      const problem = hostProblem(row.matchValue);
      if (problem !== undefined) {
        throw new TypeError(
          `tenantDispatch: tenant ${JSON.stringify(row.name)} has the SNI value ` +
            `${JSON.stringify(row.matchValue)}, which no request names: ${problem}`,
        );
      }
      if (sni.has(row.matchValue)) {
        throw new TypeError(
          `tenantDispatch: duplicate SNI matchValue ${JSON.stringify(row.matchValue)} ` +
            `(tenants ${JSON.stringify(sni.get(row.matchValue)!.name)} and ${JSON.stringify(row.name)})`,
        );
      }
      sni.set(row.matchValue, row);
    } else if (row.mode === "path-prefix") {
      const problem = pathProblem(row.matchValue);
      if (problem !== undefined) {
        throw new TypeError(
          `tenantDispatch: tenant ${JSON.stringify(row.name)} has the path prefix ` +
            `${JSON.stringify(row.matchValue)}, which no request reaches: ${problem}`,
        );
      }
      // Table order is the precedence, so an operator layers a specific
      // prefix over a general one (`/t/alice/staging` before `/t/alice`).
      // A row the rows before it answer in full is refused by the
      // declaration's check, which reads each row's claims (`checkGateway`).
      pathPrefix.push(row);
    } else {
      throw new TypeError(
        `tenantDispatch: tenant ${JSON.stringify(row.name)} has unknown mode ` +
          `${JSON.stringify(row.mode)} (allowed: "sni", "path-prefix")`,
      );
    }
  }

  return { sni, pathPrefix };
}

// ── Request-time matching ────────────────────────────────────────────────

/**
 * Look up the tenant row matching this request. Returns null if no row
 * matches (caller collapses into a constant-time 404).
 *
 * Exported for the test suite.
 *
 * ## Timing properties
 *
 * Per threat-model §13.7.6(b) / cloister-92e846: this function does NOT
 * early-break on path-prefix match. Iterating the FULL path-prefix table
 * on every request closes the row-position oracle a previous version
 * shipped: with early-break, an attacker could probe `/t/<guess>` and
 * detect *where in the table* a tenant lives by request latency. After
 * this change, every path-prefix lookup walks the same N rows
 * regardless of which one (if any) matched.
 *
 * First-match precedence (table-order wins) is preserved — we record
 * the FIRST match and continue scanning rather than returning early.
 *
 * **Residual:** per-row work still depends on the prefix string's
 * length (`startsWith` + `slice` cost scales with prefix length). For
 * realistic deployments (single-digit tenants, prefix lengths <50
 * chars) this is below HTTP-level detection threshold. A truly
 * constant-time string compare would require constant-padded
 * comparisons against a max-prefix-length buffer — deferred until a
 * deployment with adversarial-tier probing requires it.
 */
export function matchTenant(
  table: CompiledTable,
  request: Request,
): { row: TenantDispatchRow; strippedPath: string } | null {
  const url = new URL(request.url);
  // SNI mode — exact host-header match. O(1) hash-table lookup; the
  // map's internal load-factor + hash distribution provides
  // probabilistic constant-time behavior. No row-position information
  // leaks because there are no row positions to speak of.
  const sniRow = table.sni.get(url.hostname);
  if (sniRow !== undefined) {
    return { row: sniRow, strippedPath: url.pathname };
  }
  // Path-prefix mode — FULL scan, first-match-precedence recorded.
  // No early-break: every request walks every row to deny the
  // row-position oracle (cloister-92e846 / §13.7.6(b)).
  let firstMatch: { row: TenantDispatchRow; strippedPath: string } | null = null;
  for (const row of table.pathPrefix) {
    const prefix = row.matchValue;
    // A path-prefix "/t/alice" matches "/t/alice", "/t/alice/", "/t/alice/foo",
    // but NOT "/t/alice-bar" (substring-but-not-prefix). The next-char
    // check after the prefix bytes prevents that.
    let isMatch = false;
    let strippedPath = "/";
    if (prefix === "/") {
      // The root holds every path, and stripping it leaves the path.
      isMatch = true;
      strippedPath = url.pathname;
    } else if (url.pathname === prefix) {
      isMatch = true;
    } else if (url.pathname.startsWith(prefix)) {
      const next = url.pathname.charAt(prefix.length);
      if (next === "/" || next === "") {
        isMatch = true;
        strippedPath = url.pathname.slice(prefix.length) || "/";
      }
    }
    // Record FIRST match (preserves table-order precedence) but DO NOT
    // break — that would re-introduce the row-position oracle.
    if (isMatch && firstMatch === null) {
      firstMatch = { row, strippedPath };
    }
  }
  return firstMatch;
}

// ── EdgeRoute implementation ─────────────────────────────────────────────

export class TenantDispatchRoute implements EdgeRoute {
  /** What each row answers, in the order the table reads them: every method, at its host or its prefix. */
  readonly claims: readonly Claim[];
  private readonly table: CompiledTable;
  /**
   * Bindings already warned about. Per cloister-9339c0 (C3 of adversarial
   * cycle 2026-06-22 / threat-model §13.7.6): the unwired-binding emit
   * used to fire on EVERY request, plus echoed `row.name` in plaintext.
   * A log-aggregator-tier observer could then enumerate the tenant table
   * by probing `/t/<guess>` against a deployment with any unwired binding.
   * Now: one emit per (binding) per route lifetime — that's all an operator
   * needs for triage, and the binding name is the manifest-static join key
   * (not a per-request oracle). Tenant name is elided from the emit.
   */
  private readonly warnedBindings = new Set<string>();
  /**
   * Per-request match cache. Per cloister-92e846 / threat-model §13.7.6(c):
   * `match()` and `handle()` BOTH used to call `matchTenant`, which meant
   * matched requests scanned 2× and unmatched requests scanned 1× — a
   * timing-amplified single-bit oracle on match status. Storing the
   * `matchTenant` result on the request via a `WeakMap` makes
   * `handle()` reuse `match()`'s work; both calls together cost
   * exactly one scan. The map is weak so the cache entry is GC'd with
   * the request object.
   *
   * Why a WeakMap and not a Symbol-keyed property mutation on Request:
   * workerd's Request type doesn't bless arbitrary property additions
   * and the V8 hidden-class invariants are easier to reason about with
   * an external Map.
   *
   * Why `has(...)` not `get(...) === undefined`: a successful match
   * stores a non-null value; a confirmed no-match stores `null`. Both
   * are valid cached results distinct from "not yet computed."
   */
  private readonly matchCache = new WeakMap<
    Request,
    { row: TenantDispatchRow; strippedPath: string } | null
  >();

  constructor(spec: TenantDispatchSpec) {
    this.table = compileDispatchTable(spec);
    this.claims = [...this.table.sni.values(), ...this.table.pathPrefix].flatMap(tenantRowClaims);
  }

  /**
   * Internal: compute the match result OR return the cached one.
   * Centralized so both `match()` and `handle()` go through the same
   * deduplication path.
   */
  private resolveMatch(
    request: Request,
  ): { row: TenantDispatchRow; strippedPath: string } | null {
    if (this.matchCache.has(request)) {
      // Cached — return without re-scanning. This is the §13.7.6(c)
      // fix: handle()'s scan is now a hash-map lookup, not a fresh
      // table walk.
      return this.matchCache.get(request) ?? null;
    }
    const result = matchTenant(this.table, request);
    this.matchCache.set(request, result);
    return result;
  }

  /**
   * The route is the FIRST matcher in the table — it claims any request
   * whose host or path matches a tenant row. Requests that don't match
   * fall through to subsequent routes, and past the last to the Router's
   * 404. (If `match()` returns true but the request can't be dispatched,
   * `handle()` returns the same one — the router never sees the failure.)
   *
   * The result of `matchTenant` is cached on the request via `matchCache`,
   * so a subsequent `handle()` for the same request does NOT re-scan the
   * table (§13.7.6(c) / cloister-92e846).
   */
  match(request: Request): boolean {
    return this.resolveMatch(request) !== null;
  }

  async handle(request: Request, env: Env): Promise<Response> {
    const matched = this.resolveMatch(request);
    if (matched === null) {
      // Defensive: match() returned true but matchTenant returned null.
      // Can't happen unless the request object mutates between calls.
      return notFound();
    }
    const { row, strippedPath } = matched;
    const bound = bindingNamed(env, row.binding);
    if (!isHttpEndpoint(bound)) {
      // Operator declared a binding that isn't wired. Return 404 (not
      // 500) so the failure mode is indistinguishable from "no tenant"
      // — keeps the constant-time-404 invariant intact even under
      // misconfiguration. The misconfig surfaces in logs, not in the
      // response shape.
      //
      // Throttle + redact per cloister-9339c0 (C3 / §13.7.6): one structured
      // emit per (binding) over route lifetime, tenant name elided. The
      // operator looks the binding up in cluster.toml's [[tenants]] list
      // to find the misconfigured row; row.name in the log would only
      // duplicate that information AND let a log-aggregator-tier observer
      // enumerate the tenant table by request-driven probing.
      if (!this.warnedBindings.has(row.binding)) {
        this.warnedBindings.add(row.binding);
        // eslint-disable-next-line no-console -- intentional structured emit
        console.warn(JSON.stringify({
          event:   "tenant_dispatch.unwired_binding",
          binding: row.binding,
          env_kind: typeof bound,
          bead:    "cloister-9339c0",
        }));
      }
      return notFound();
    }

    // Build the forwarded request: the client's path, its prefix stripped in
    // path-prefix mode, and its query, addressed to the authority the
    // gateway's host dials the tenant's binding at. workerd sends a request's
    // URL authority as its `Host`, so the tenant reads the name it was dialled
    // by, not the gateway's (ADR-0075 §18).
    const url = new URL(request.url);
    const forwardedRequest = new Request(addressed(env, row.binding, strippedPath + url.search), request);
    return relayed(row.binding, bound.fetch(forwardedRequest));
  }
}
