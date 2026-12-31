### 2026-12 — A backend reaches an MCP server with a token the vault holds (`cloister-ca2582`)

An `mcpProxy` backend sent its server no credential, so the gateway could not
serve the tools of an MCP server that asks for one, and an operator gave the
token to the harness. A backend can name a vault service now, `vaultService`,
and the vault makes each of its requests with the credential that service names
([ADR-0092](docs/adr/0092-a-backends-credential-is-the-vaults.md)).

- **The service says it all once**: the server's URL, the binding of the secret,
  how it is presented and the rate. The backend, its callers and the gateway's
  log never hold the secret.
- **It is the same on both deployment paths.** Under workerd it is the one way
  to a server outside the cluster, since a workerd config holds no URL.
- **Naming the service admits no peer to `/vault/proxy/<service>`.** The
  backend's tools are called as any others are, under a lease that covers them.
  With the lease gate open they are listed, and a call is refused.
- **What a peer's requests cause counts for that peer**, in the budget and the
  rate it has at the vault's route, and is recorded as a call there is. The
  listing of the server's tools counts for the backend.
- `cloister cluster generate`, `cloister cluster up` and `cloister init` name
  each service that a backend uses and that has no credential.

[GETTING-STARTED §12](GETTING-STARTED.md#12-reference--adding-a-new-mcp-fronted-service)
has an example. An input (`[inputs.<name>]`) cannot name a vault service yet, and
a `cloister run` gives no service but its harness's own a credential.

A session with an MCP server is held better too, whichever way its backend
reaches it ([ADR-0015](docs/adr/0015-mcp-spec-alignment.md), amended
2026-12-31). The one in use stays in use until another is open, so a call that a
server refuses no longer makes every other call wait for the next handshake. A
server that gives no session id is greeted once, where it was greeted before each
request. What a server asks inside an answer is answered in the session it asks
in.
