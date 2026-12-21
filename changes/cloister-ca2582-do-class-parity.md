### 2026-12 — A Durable Object binding binds one class on every path

- **`lint:binding-parity` holds the class a Durable Object binding binds**,
  not only its kind. A path names the class by the name the module it runs
  exports it under: `wrangler.toml`'s `main`, and on workerd the gateway
  Worker's first module, which the image's build bundles from `src/index.ts`.
  The rail follows that name through the module's exports, re-exports
  included, to the class's declaration, so two names are one class only where
  they reach one declaration. Where `Env` types a binding by its class
  (`TRUST_STORE`, `VAULT_STORE`), each path binds that class, in every cluster
  directory. Where it does not (`BEAD_STORE`, `BLOB_STORE`), the two paths
  bind one class. `lint:vault-id-source` reads a namespace typed by another
  class than the vault's as no way to the vault, and this holds that type to
  what each path binds.
  [ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
  §8 records the amendment.
- **The workerd entry is one constant**, `WORKER_ENTRY`
  (`cli/lib/cluster/gateway-config.mjs`), which the image's build and the rail
  both read.
