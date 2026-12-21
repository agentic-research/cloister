// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Durable Object classes the gateway's Worker exports. config.capnp's
// `durableObjectNamespaces` and wrangler.toml's `[durable_objects]` name
// them, and a runtime finds each by name among its entry module's exports.
// Both entries (src/index.ts on workerd, src/cloudflare.ts on Cloudflare)
// export everything here, so a class added here is exported by both.

export { BeadStore } from "./beads.ts";
export { TrustStore } from "./trust-store.ts";
export { BlobStore } from "./blob-store.ts";
export { CredentialVault } from "./vault-store.ts";
