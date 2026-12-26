// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The paths of the two surfaces a harness uses, whose every request its client
// signs: the MCP edge and the vault proxy. Each is written here once, and read
// where it is served (`McpEdgeRoute`, `VaultProxyRoute`, `parseVaultProxyPath`),
// where its route is mounted (`FIXED_MOUNTS`, `route-claims.ts`, which
// `checkGateway` holds a declaration to), where it is named (the registry
// listing, a run's harness base URL), and where a request is sent to it (the
// harness shim, which forwards a request to these, and to the OCI registry
// where it is given it; ADR-0040, amended 2026-12-23 and 2026-12-26). It
// imports nothing, so the shim and the CLI, each type-checked on its own, read
// it without the gateway's types.

/** The MCP edge's path: a gateway's one `mcp` route declares it and serves it alone. */
export const MCP_PATH = "/mcp";

/** The vault proxy's path: a gateway's `vaultProxy` route declares it. */
export const VAULT_PROXY_PATH = "/vault/proxy";

/**
 * The vault proxy's prefix. It serves `/vault/proxy/<service>/<upstream-path>`
 * (credential-isolation/v1): every path that begins with this.
 */
export const VAULT_PROXY_PREFIX = `${VAULT_PROXY_PATH}/`;
