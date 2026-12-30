# cloister.capnp — the gateway's declaration (ADR-0004).
#
# `cloister cluster generate` writes a `Gateway` value from a cluster's
# cluster.toml, as JSON, in gateway/gateway.json (ADR-0090). One function
# reads it, `readGatewayDeclaration` (src/manifest/declaration.ts): the
# command before it writes the file, and the gateway when it starts. So what
# this schema does not admit is refused where the cluster is generated, before
# a gateway is given it.
#
# What a gateway serves is what its cluster declares, so each struct of it is
# cluster.capnp's, imported, and this file defines `Gateway` alone (ADR-0031,
# amended 2026-12-30). A new route, backend or field of one goes there.
#
# This is the *registration format*, beside workerd.capnp's *runtime config*,
# which config.capnp is written in. The two share a schema language.
#
# Append-only ordinals per ADR-0004: the rules are at the head of
# cluster.capnp.

@0xb1d4f67c8c6e3b5a;

using Cluster = import "cluster.capnp";

# ── Top-level: a complete gateway configuration ───────────────────────────

# One for each gateway. A tenant whose requests a gateway hands on
# (`Route.tenantDispatch`) has a gateway of its own, and a declaration of its
# own.
struct Gateway {
  metadata @0 :Cluster.GatewayMetadata;
  routes   @1 :List(Cluster.Route);

  # Interlace identity + policy (ADR-0007). The master public key is
  # referenced by env-binding name only; key bytes never appear in the
  # declaration.
  actor    @2 :Cluster.Actor;
  policy   @3 :Cluster.InterlacePolicy;

  # The MCP protocol versions the gateway serves: `server/discover` lists
  # them, and a request that names another is refused (ADR-0015 Phase 2,
  # cloister-a35fdb). Empty ⇒ the sessionless one alone, "2026-07-28"
  # (cloister-55d31c). No cluster.toml gives it yet, so that is the one every
  # generated gateway serves.
  supportedProtocolVersions @4 :List(Text);

  # The services the `vaultProxy` route serves
  # (`cloister/credential-isolation/v1`, ADR-0024). Empty ⇒ every
  # `/vault/proxy/*` request is refused.
  vaultProxyServices @5 :List(Cluster.VaultProxyService);
}
