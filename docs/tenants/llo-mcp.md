# llo-mcp

[ley-line-open](https://github.com/agentic-research/ley-line-open)'s daemon
parses a source tree into a database and serves what it holds: the tree's
nodes and their source, definitions and callers, and what a language server
says of a position. It also writes files. Cloister declares it as the input
`llo` of [`cluster.toml`](../../cluster.toml).

## Its tools

Its `server.json` gives them in groups. `cloister cluster resolve` writes each
group as a row of `[[generatedBackends]]` in
[`cluster.lock.toml`](../../cluster.lock.toml), with the names it claims, and
the gateway lists them under those names, so `status` and `query` are the
daemon's.

| Group | What its tools do |
|---|---|
| `lsp` | Ask a language server of a position or a file: hover, definitions, references, symbols, diagnostics |
| `lifecycle` | Say what state the daemon is in, parse files again, run an enrichment pass, and take a snapshot |
| `query` | Read the parsed tree: a node, its children and its source, and a symbol's definitions, callers and callees |
| `sql` | Run one read-only `SELECT` over the daemon's database |
| `write` | `propose`: write, create and delete files as one change, applied whole or refused whole |
| `validate` | Check the syntax of a source text, and keep nothing of it |
| `hdc` | Find code of a similar structure |
| `sheaf` | Keep a cache of the tree's regions: which of them a change invalidates, and how far neighbours disagree |
| `wire` | Give the daemon's version, and the versions of its schema and formats |
| `execution` | Confined runs, which are another daemon's (`leyline execution-daemon`, [ADR-0079](../adr/0079-microvm-runs-go-through-llo-execution-daemon.md)). The one below answers each with `UnsupportedBackend` |

## Run it

This repository's cluster runs it as the bundle `llo`, from the image its
`server.json` names, and so does the
[`rosary-dev`](../../recipes/rosary-dev/README.md) recipe
([ADR-0075](../adr/0075-one-graph.md) §21). A gateway you run on your own
machine (`task dev`, or `task serve:local`) asks for it at port 8384, where
[GETTING-STARTED.md §6](../../GETTING-STARTED.md#a-ley-line-open--for-lsp_-and-reparse--enrich--status)
starts it.

The bundle is given the workspace at `/work`
([ADR-0078 §3](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)),
which it parses each time it starts, before it opens its port. Measured on a CI
runner on 2026-12-27, v0.32.0 took 0.2 seconds over an empty workspace. Over
this repository, 26 MB of tracked files, it took 31 seconds, 1.75 GiB of memory
and 1.9 GB of its container's disk. To run without it, take out the bundle
`llo`, the connection `llo-bundle` and the env row `LSP_MCP`, and run
`cloister cluster generate`. The gateway then lists none of the daemon's tools.

- It serves the files as it parsed them. To see what changed it asks git, and
  its image has none, so in the bundle it reads a file another program writes
  only when `reparse` is called.
- Its image has no language server either, so in the bundle the `lsp_*` tools
  find nothing. A daemon you start yourself runs the ones on its `PATH`.
- It is started with `--mcp-no-auth`, which turns its own check off: by
  default it asks each request for a token, and the gateway has none to send.
  So every program that reaches the port can call every tool, `propose`
  included. Under compose that is the gateway's host alone, and on your own
  machine it is every program there. `--mcp-groups lsp,query` serves those
  groups alone.

While it is not running, or has not yet parsed the workspace, the gateway leaves
its tools out of the list and serves the others, and a call of one is answered
`-32603`, `upstream unreachable`.

## How the gateway reaches it

The input names two bindings. Under workerd the gateway asks the service
`LSP_MCP`, which `cloister cluster generate` writes into
[`gateway/config.capnp`](../../gateway/config.capnp), at the address its
placement gives. On Cloudflare, where there is no such service, it asks the
URL `LLO_MCP_URL` names in [`wrangler.toml`](../../wrangler.toml).

The gateway asks a lease for each call, as for any tool at `/mcp`
([Auth](mache-mcp.md#auth)).
