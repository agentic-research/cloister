# gateway/config.capnp — the workerd config of "cloister-router", the bundle that runs
# the gateway (ADR-0090 §2). Written by `cloister cluster generate` from
# cluster.toml and config.capnp, the template of the gateway's Worker, in the
# checkout it ran from. Do not edit it: edit cluster.toml, and run
# `cloister cluster generate`.
#
# The Worker's code is the image's: `Code` is its code.capnp, found under
# workerd's import path (-I/usr/share). A placement gives this directory to
# "cloister-router" at /etc/cloister, read-only, and the image serves this file
# from there.
#
# A binding the template takes from the environment is a value of the
# gateway's configuration (ADR-0090 §5). It is taken `fromEnvironment` here
# when "cloister-router" declares the value, which the placement sets in its
# environment, and is the empty text when it does not. So is each
# text gateway.json names: the actor's public key, or a vault service's credential (§8).

using Workerd = import "/workerd/workerd.capnp";
using Code = import "/cloister/code.capnp";

const config :Workerd.Config = (
  # What a Worker does and logs is sent to no collector: none is named here.
  # Left out, the field is workerd's environment's to fill in
  # (OTEL_EXPORTER_OTLP_ENDPOINT), and a collector is told each URL a Worker
  # asks for whole, with the credential the vault writes into one where its
  # service takes it there. lint:bundle-isolation Inv 21 holds the field to
  # this (ADR-0013, amended 2027-01-01).
  tracing = (),

  services = [
    ( name = "cloister",
      worker = .cloisterWorker,
    ),

    # Internet egress: where the gateway's fetch() goes when it names no
    # service binding, in a cluster whose gateway's host declares that it
    # calls hosts outside the cluster (`outside`, ADR-0078 §10). In any other
    # the render sends it to the no-network Worker. This is the service
    # workerd defines for a config that declares none, written out as
    # workerd's schema writes it (workerd.capnp, on `Config.services`), and
    # Inv 22 holds it to that and nothing more (ADR-0013, amended 2026-12-20).
    #
    # `allow = ["public"]` is publicly routable addresses only, so the only
    # way to an in-cluster upstream is a binding to an external service
    # declared below. Loopback and private addresses are absent on purpose:
    # earlier shared-netns deployments needed `127.0.0.0/8` here to reach
    # localhost upstreams, and cloister-b65a20 replaced that with named
    # services.
    #
    # `tlsOptions` is what gives the service TLS. A network service that sets
    # none fails every https:// URL before it dials, as this one did until
    # 2026-12-20, and the gateway sends a credential to the upstream it was
    # stored for over https (ADR-0082). `trustBrowserCas` checks the server's
    # certificate against the authorities of the place workerd runs in: the
    # image's certificate bundle, or the host's under `task serve:local`.
    # lint/test/workerd-outbound-tls.test.mjs runs each case.
    #
    # It is also where workerd sends a Worker that sets no `globalOutbound`:
    # the schema's default names this service. Per ADR-0013 a cluster-tier
    # bundle's Worker is not sent here at all: Inv 1 holds its
    # `globalOutbound` to the no-network Worker
    # (cli/lib/cluster/workerd-no-network.mjs).
    ( name = "internet",
      network = (
        allow = ["public"],
        tlsOptions = ( trustBrowserCas = true ),
      ),
    ),

    # ── External upstreams (workerd-native, ExternalServer) ────────────────
    # A service binding to an external service is how the Worker reaches a
    # back-end: workerd dispatches `env[BINDING].fetch(req)` to the service's
    # address, not through `internet`, so the `internet` ACL stays tight
    # (`["public"]`). Per ADR-0013 (service-binding-as-syscall) and
    # cloister-b65a20. `http = ()` is unencrypted HTTP/1.1; see
    # node_modules/workerd's `workerd.capnp` ExternalServer struct.
    #
    # No address here is a placement's (ADR-0075 §14). Each is 127.0.0.1:0,
    # where nothing can listen, so a service no placement wired fails at the
    # dial. The placement that runs this config gives the real address on
    # workerd's command line, `--external-addr=<service>=<address>`: every
    # placement writes one per connection (cluster.compose.yaml, `cloister
    # cluster lower`, `cloister runtime plan`), and `task serve:local` gives
    # the host addresses (dev/serve-local.mjs). Inv 16 (e) holds every
    # external service here to it.
    #
    # Each connection cloister-router declares in cluster.toml, to a bundle
    # that does not run in this workerd, is an external service named for the
    # Worker and its env row, `cloister.<row>` (`cloister.NOTME`), so that two
    # Workers of one config can each read a binding of one name.
    # `cloister cluster generate` writes them at the marker below into the
    # cluster directory's gateway/config.capnp. A connection to a
    # bundle that is a Worker here binds that Worker, and has no service of
    # its own. So is each input that runs in no bundle and declares a
    # `serviceBinding` (canonical-hours, a host process, as
    # `cloister.CANONICAL_HOURS_MCP`). Do not declare one here: Inv 16 (a)
    # refuses it.
    #
    # One more service is written at the marker, into every config: the
    # no-network Worker, named "no-network" (ADR-0013,
    # cli/lib/cluster/workerd-no-network.mjs). A cluster-tier Worker this
    # workerd runs names it as its `globalOutbound`, and declares nothing. The
    # render names it as the gateway's own where the gateway's host does not
    # declare that it calls hosts outside the cluster (ADR-0078 §10). Do not
    # declare it here either: Inv 16 (a) refuses that too.
    # Generated from cluster.toml (ADR-0075 §14): bundle "cloister-router", connection "llo-bundle".
    ( name = "cloister.LSP_MCP", external = ( address = "127.0.0.1:0", http = () ) ),
    # Generated from cluster.toml (ADR-0075 §14): bundle "cloister-router", connection "mache-bundle".
    ( name = "cloister.MACHE_MCP", external = ( address = "127.0.0.1:0", http = () ) ),
    # Generated from cluster.toml (ADR-0075 §14): bundle "cloister-router", connection "rosary-bundle".
    ( name = "cloister.ROSARY_BUNDLE", external = ( address = "127.0.0.1:0", http = () ) ),
    # Generated from cluster.toml (ADR-0075 §14): bundle "cloister-router", connection "notme".
    ( name = "cloister.NOTME", external = ( address = "127.0.0.1:0", http = () ) ),
    # Generated from cluster.toml (ADR-0075 §14): input "canonical-hours", serviceBinding "CANONICAL_HOURS_MCP".
    ( name = "cloister.CANONICAL_HOURS_MCP", external = ( address = "127.0.0.1:0", http = () ) ),
    # The global outbound of each Worker that is given no network (ADR-0013).
    # Written by cli/lib/cluster/workerd-no-network.mjs, into every config.
    ( name = "no-network",
      worker = (
        compatibilityDate = "2025-01-01",
        modules = [ ( name = "no-network.js", esModule = "// The global outbound of a Worker that is given no network (ADR-0013).\n// Written by cloister, from cli/lib/cluster/workerd-no-network.mjs.\nexport default {\n  fetch() {\n    return new Response(\"This Worker has no network. It reaches a peer through a binding its bundle declares.\", { status: 403 });\n  },\n};\n" ) ],
        globalOutbound = "no-network",
      ),
    ),

    # leyline-sign-helper (ADR-0019) — the vault DO calls it via env.KEK_HELPER
    # to resolve keystore-backed KEK schemes (keychain://, op://, secret-tool://).
    # LOCAL-ONLY, like do-storage: the helper is a host binary (`task
    # helper:start`, 127.0.0.1:8786, which `task serve:local` gives it); CF
    # prod has no host access + resolves the KEK differently, so this stays
    # out of wrangler.toml. Closes threat-model §13.9.3 (ADR-0039 Phase 1).
    ( name = "KEK_HELPER",
      external = ( address = "127.0.0.1:0", http = () ),
    ),

    # Local disk for DO SQLite storage (one DB file per BeadStore instance).
    # /data is the state every placement gives the gateway, which declares it
    # in cluster.toml (`state`, ADR-0078 §4); lint:bundle-isolation Inv 20
    # holds the two together. A run on a host gives a directory of the host's
    # on workerd's command line, `--directory-path=do-storage=<path>`
    # (dev/serve-local.mjs).
    ( name = "do-storage",
      disk = (
        path = "/data",
        writable = true,
      ),
    ),
  ],

  # The render writes this list: a socket for each port the gateway's host
  # declares in [[bundles.ports]], named for the port and serving its own
  # Worker (ADR-0090 §2). It refuses a socket written in config.capnp, which
  # would serve nothing.
  sockets = [
    # Generated from cluster.toml (ADR-0090 §2): bundle "cloister-router", port "mcp".
    ( name = "mcp", address = "*:8787", http = (), service = "cloister" ),
  ],
);

const cloisterWorker :Workerd.Worker = (
  compatibilityDate = Code.compatibilityDate,
  compatibilityFlags = Code.compatibilityFlags,

  # The fields of the Worker's code: the modules wrangler bundles from src/
  # and each wasm module it imports (ADR-0017), the compatibility date and
  # flags, and the Durable Object namespaces below. The image build writes
  # them into code.capnp, and a rendered config reads them from there
  # (`Code.modules`, ADR-0090 §1). A config holds one `modules` list for each
  # Worker, and the marker is what says this one is the build's. The entry
  # written here is the one the rails evaluate this file with.
  modules = Code.modules,

  bindings = [
    # BeadStore DO — bundle-layer, per-repo SQLite bead storage.
    ( name = "BEAD_STORE",
      durableObjectNamespace = "BeadStore",
    ),

    # TrustStore DO — hypervisor-layer, singleton per cluster. Holds the
    # trust state: what each lease's check writes, the attestations, and
    # the registry's tags (ADR-0012; src/storage/README.md lists its
    # tables).
    ( name = "TRUST_STORE",
      durableObjectNamespace = "TrustStore",
    ),

    # BlobStore DO — hypervisor-layer, singleton per cluster. Content-
    # addressed substrate per ADR-0003 phase 1. Cross-DO bead_create
    # handoff (ADR-0012) relies on idempotent put. Added 2026-05-09
    # (cloister-960f68).
    ( name = "BLOB_STORE",
      durableObjectNamespace = "BlobStore",
    ),

    # CredentialVault DO — hypervisor-layer, one instance per bundle that a
    # `vaultProxy` route names (ADR-0021). It sends a request on with the
    # credential its service names (ADR-0058), or with one it stored sealed
    # for the caller. The library is vault/src/, and the object is
    # src/vault-store.ts.
    ( name = "VAULT_STORE",
      durableObjectNamespace = "CredentialVault",
    ),

    # CredentialVault KEK URL — picks where the vault DO resolves its
    # KEK from (ADR-0014). MUST be a non-empty URL spec per ADR-0014 v2
    # (amendment 2026-05-12, cloister-125199). Empty throws when the
    # vault first needs its key, saying where to set it.
    #
    # Schemes (vault/src/kek-source.ts):
    #   - env://NAME    the variable NAME. The gateway's host declares
    #                   this literal and NAME as a secret, and the render
    #                   binds NAME (ADR-0090 §5, amended 2026-12-20)
    #   - keychain://, secret-tool://, op://, apple-password://,
    #     keyring://, http(s)://
    #                   asked of the key helper bound as KEK_HELPER
    #                   (HELPER_SCHEMES)
    #
    # file:// is refused (ADR-0014, amended 2026-12-09). The v1
    # VAULT_KEK_SECRET text binding has been deleted: no binding of a
    # fixed name holds the key.
    #
    # A configuration value, so it is taken from the environment, as the
    # bindings below are.
    ( name = "VAULT_KEK_SOURCE",
      text = "",
    ),
    # "1" derives the vault's KEK per tenant (ADR-0030 §A3); anything else,
    # empty or null derives one for the cluster. The vault pins it on first
    # use, beside the source, and refuses to derive its key when it changes,
    # since the key would change with it.
    ( name = "VAULT_KEK_TENANT_SCOPED",
      text = "",
    ),

    # ── Configuration values (cloister-9aeb3f, ADR-0090 §5) ─────────────
    #
    # A value of one deployment, not of the code, so none is written here:
    # plaintext key material is not representable in committed config. Each
    # binding takes its value from the environment of the process that runs
    # the gateway. The gateway's host declares the value as an env row of the
    # binding's name, bound to no connection, in cluster.toml, and every
    # placement sets it as a variable of that process. `cloister cluster
    # generate` binds each one the host does not declare to the empty text,
    # so the Worker reads no variable the declaration does not name. One the
    # host declares and the process lacks reads as null.
    #
    # They were present in wrangler.toml and absent here, which meant the
    # lease gate and receipt signing could not be exercised under
    # `serve:local` or `task smoke` at all — a testability gap on exactly the
    # surface the threat model treats as the contract.
    #
    # Empty or null is NOT a posture change: resolveLeaseGate tests
    # `!!env.INTERLACE_ROOT_PUBKEY`, so either reads as absent (ADR-0053 — no
    # authority still enforces, then fails closed at resolveCABundle).
    #
    # The actor's public key is not declared here: its binding's name is the
    # declaration's (`[gateway.actor].pubkeyBinding`), and `cloister cluster
    # generate` writes it as it writes these (ADR-0090 §8).
    ( name = "INTERLACE_ROOT_PUBKEY",
      text = "",
    ),
    # Fallback for `[gateway.actor].fingerprint` when the manifest leaves it
    # empty — "sha256:<64 lowercase hex>" over the master pubkey, which the
    # identity routes publish and the gateway's receipts name. Read only by
    # src/routes/actor-fingerprint.ts.
    #
    # Declared because cluster.toml declares the identity routes and does NOT
    # declare a fingerprint, so without this the routes could never answer on
    # any deployment. `cloister dev bootstrap` derives it. Empty is still a
    # legitimate posture: no fingerprint anywhere means this cluster publishes
    # no identity and the routes 404 by design. What gate-integrity forbids is
    # declaring the routes with NOTHING able to supply the value.
    ( name = "INTERLACE_ACTOR_FP",
      text = "",
    ),
    ( name = "RECEIPT_SIGNING_KEY",
      text = "",
    ),
    ( name = "RECEIPT_EPOCH",
      text = "",
    ),
    # Two settings: the origins of the web pages the gateway serves,
    # comma-separated, none when empty or null (ADR-0015, amended 2026-12-26);
    # and the hosts it is reached by beyond the ones it knows, comma-separated,
    # none when empty or null (ADR-0002, amended 2026-12-26). Not secrets, but
    # values of one deployment all the same.
    ( name = "ALLOWED_ORIGINS",
      text = "",
    ),
    ( name = "ALLOWED_HOSTS",
      text = "",
    ),

    # ── Service bindings (workerd-native) ──────────────────────────────────
    # Each targets an external service declared above. A backend is reached by
    # its binding where one is bound, and else at its URL var, which only
    # Cloudflare binds (wrangler.toml), since it can declare no external
    # service. Per cloister-b65a20.
    #
    # A binding to a connection is not declared here (ADR-0075 §14). Each env
    # row of cloister-router bound to a connection in cluster.toml is written
    # at the marker below by `cloister cluster generate`, as a binding of the
    # row's name: to the external service named for the Worker and the row
    # (`cloister.<row>`), or to the target's Worker when the target runs in
    # this workerd. A binding to a peer that is not a bundle is written there
    # too, with the name its input's `serviceBinding` declares
    # (canonical-hours: CANONICAL_HOURS_MCP, to
    # `cloister.CANONICAL_HOURS_MCP`). Inv 16 (lint/bundle-isolation.mjs)
    # holds both.
    # Generated by `cloister cluster generate` (ADR-0090 §2, §6): the gateway's
    # declaration, and the digests of the template this config was rendered
    # with and of the one the image's code was built with. The gateway reads
    # all three when it starts.
    ( name = "CLOISTER_GATEWAY", json = embed "gateway.json" ),
    ( name = "CLOISTER_TEMPLATE_RENDERED", text = "sha256:18730dfb54042d874623dfeb6367912d3bc0ff439234b533734df79228d55bf2" ),
    ( name = "CLOISTER_TEMPLATE_BUILT", text = Code.templateDigest ),
    # The authority the host dials each binding at, which every placement
    # sets in the host's environment from the addresses it gives. The gateway
    # reads it when it starts, and names it in each request (ADR-0075 §18).
    ( name = "CLOISTER_AUTHORITIES", fromEnvironment = "CLOISTER_AUTHORITIES" ),
    # The name the host has on its placement's network, which the placement
    # sets there too, and the gateway answers to (ADR-0002, ADR-0075 §18).
    ( name = "CLOISTER_NAMES", fromEnvironment = "CLOISTER_NAMES" ),
    # Named by gateway.json as actor.pubkeyBinding (ADR-0090 §8).
    # "cloister-router" declares no value of that name, so it is empty (§5).
    ( name = "INTERLACE_MASTER_PUBKEY", text = "" ),
    # Named by gateway.json as the credentialBinding of the vault's service "anthropic" (ADR-0090 §8).
    # "cloister-router" declares no value of that name, so it is empty (§5).
    ( name = "ANTHROPIC_API_KEY", text = "" ),
    # Named by gateway.json as the credentialBinding of the vault's service "openai" (ADR-0090 §8).
    # "cloister-router" declares no value of that name, so it is empty (§5).
    ( name = "OPENAI_API_KEY", text = "" ),
    # Generated from cluster.toml (ADR-0075 §14): connection "llo-bundle".
    ( name = "LSP_MCP", service = "cloister.LSP_MCP" ),
    # Generated from cluster.toml (ADR-0075 §14): connection "mache-bundle".
    ( name = "MACHE_MCP", service = "cloister.MACHE_MCP" ),
    # Generated from cluster.toml (ADR-0075 §14): connection "rosary-bundle".
    ( name = "ROSARY_BUNDLE", service = "cloister.ROSARY_BUNDLE" ),
    # Generated from cluster.toml (ADR-0075 §14): connection "notme".
    ( name = "NOTME", service = "cloister.NOTME" ),
    # Generated from cluster.toml (ADR-0075 §14): input "canonical-hours", serviceBinding "CANONICAL_HOURS_MCP".
    ( name = "CANONICAL_HOURS_MCP", service = "cloister.CANONICAL_HOURS_MCP" ),
    # Vault DO → leyline-sign-helper for keystore-backed KEK resolution
    # (ADR-0019 / threat-model §13.9.3, ADR-0039 Phase 1). Local-only;
    # env.KEK_HELPER is typed `Fetcher | undefined`, so CF prod (no
    # binding, resolves KEK differently) is handled. It reaches the
    # vault's key-encryption key, so cluster.toml lists it in
    # cloister-router's holdsCredential (Inv 2, Inv 16).
    ( name = "KEK_HELPER",
      service = "KEK_HELPER",
    ),
    # The caller token the vault sends KEK_HELPER (ADR-0019, amended
    # 2026-12-23), which the helper authenticates the vault by. The vault
    # asks the helper nothing without one. A secret of the gateway's host,
    # which cluster.toml lists in its holdsCredential, taken from the
    # environment as the configuration values below are (ADR-0090 §5).
    ( name = "KEK_HELPER_TOKEN",
      text = "",
    ),

    # No URL of a peer is bound here. A backend's `urlBinding` names one for
    # Cloudflare alone (wrangler.toml's [vars]), and under workerd the peer is
    # reached through its binding, at the address the placement gives. A URL
    # here would be the image's own address for the peer, and the Worker's own
    # fetch() of it goes through `internet`, which refuses a private address:
    # Inv 16 (e) refuses an http(s) URL in a text binding (ADR-0075 §14).
  ],

  durableObjectNamespaces = Code.durableObjectNamespaces,

  durableObjectStorage = (localDisk = "do-storage"),

  # The render writes this: "internet", or the no-network Worker, by whether
  # the gateway's host declares that it calls hosts outside the cluster
  # (ADR-0078 §10). It refuses a service named here.
  globalOutbound = "internet",
);
