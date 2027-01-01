### 2027-01 — A gRPC or MCP port on Cloud Run is checked by what carries it (`cloister-ca2582`)

Cloud Run and Knative name a port by the version of HTTP they serve it as,
`http1` or `h2c`. `cloister inspect --env` compared that name with the
protocol `cluster.toml` declares, and reported a gRPC port (`art.grpc`) served
as `h2c`, and an MCP port (`art.mcp-jsonrpc`) served as either, as
`contradicted`.

It now knows what carries each: gRPC is spoken over HTTP/2, and MCP over
either version. A gRPC port served as `http1` is still `contradicted`. A port
whose protocol is a vendor's own (`x-…`) is `unknown`, since cloister doesn't
know what carries it.

**Upgrade.** Nothing to do. If you wrote `art.http2` for a gRPC port so that
the check would pass, you can write `art.grpc`, for the port and for each
connection into it.
