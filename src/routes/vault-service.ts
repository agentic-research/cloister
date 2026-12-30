// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A vault service as a cluster declares it (`[[gateway.vaultProxyServices]]`):
// the type generated from the cluster's schema, and the binding its credential
// is read by typed as one (`BindingName`, ../core-env.ts). What the route makes
// of a row (`VaultProxyService`, ./vault-proxy.ts) and what it hands the vault
// (`DeclaredService`, ./vault-proxy-credential-store.ts) are this type but for
// the injection, which each has in a form of its own, so a field the schema
// gains is one they have too. Core imports nothing of the gateway's
// declaration, whose types take this one (src/manifest/types.ts). It is a
// module of its own because those types are read where no Worker runs, by the
// harness's shim and launcher.

import type { BindingName } from "../core-env.ts";
import type * as Declared from "../generated/cluster.zod.ts";

export interface VaultProxyServiceConfig extends Declared.VaultProxyService {
  /**
   * The binding that holds the service's credential, a secret the deployment
   * gives the gateway. The vault reads it at each call, and lets the callers
   * `defaultAllowedSubs` names use it (ADR-0058, amended 2026-12-29). Empty, a
   * caller has the credential the vault stores for it, if it has one.
   */
  credentialBinding: BindingName<"secret"> | "";
}
