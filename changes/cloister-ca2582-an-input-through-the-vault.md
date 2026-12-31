### 2026-12 — An input reaches its MCP server with a token the vault holds (`cloister-ca2582`)

An MCP server outside the cluster that asks for a token was declared by hand, as
a backend that names a vault service, even where it publishes a `server.json`.
An input (`[inputs.<name>]`) can name the service itself now, by `vaultService`,
in place of `serviceBinding` and `urlBinding`
([ADR-0092](docs/adr/0092-a-backends-credential-is-the-vaults.md), amended
2026-12-31).

- **Each backend the input brings is reached through the service**, as one
  declared by hand is: the vault makes its requests, with the credential the
  service names.
- **Which service it is, is `cluster.toml`'s to say.** A `server.json` names
  none, and the URL it gives for its server is not read: the credential goes
  where the service's row says. A lock that names another service than
  `cluster.toml` does is refused.
- **What an input gets wrong is refused before anything is fetched**, naming the
  input: a service the gateway does not declare, one with no
  `credentialBinding`, another way to the server beside it, or an input that
  runs in a bundle of the cluster.
- `cloister cluster generate`, `cluster up`, `init` and `run` name the inputs
  whose service has no credential, as they do the backends.

[GETTING-STARTED §12](GETTING-STARTED.md#12-reference--adding-a-new-mcp-fronted-service)
has an example.
