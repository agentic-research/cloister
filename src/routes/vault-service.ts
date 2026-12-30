// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the declaration of a vault service (`[[gateway.vaultProxyServices]]`)
// and the readers of it say the same way, written once. The declaration's row
// (`VaultProxyServiceConfig`, src/manifest/types.ts) extends it, and so does
// what the route makes of the row (`VaultProxyService`, ./vault-proxy.ts),
// which it hands to the vault (`DeclaredService`,
// ./vault-proxy-credential-store.ts). Core imports nothing of the declaration,
// so it stands here, and in a module of its own because the declaration's
// types are read where no Worker runs, by the harness's shim and launcher.

import type { BindingName } from "../core-env.ts";

export interface VaultService {
  /** Logical service name, e.g. "openai". Matches the path segment. */
  name: string;
  /** Upstream base URL, e.g. "https://api.openai.com". */
  upstreamBaseUrl: string;
  /**
   * The calls a minute the vault admits from each caller of the service, in
   * a bucket it keeps for each (peerFp, service) (`declaredRate`,
   * vault/src/rate-bucket.ts). 0 = unlimited (NOT recommended).
   */
  rateLimitPerMinute: number;
  /**
   * The binding that holds the service's credential, a secret the deployment
   * gives the gateway. The vault reads it at each call, and lets the callers
   * `defaultAllowedSubs` names use it (ADR-0058, amended 2026-12-29). Left
   * out, a caller has the credential the vault stores for it, if it has one.
   */
  credentialBinding?: BindingName<"secret"> | "";
}
