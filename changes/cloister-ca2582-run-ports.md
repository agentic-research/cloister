### 2026-12 — A run names each port it serves at, and asks the system whether it is free

- `cloister run`, `cloister dev serve` and `task dev` serve cloister at 8787 or
  end saying why they cannot. Named no port, `wrangler dev` served at another
  free one when something held 8787.
- `cloister run` finds a held port by binding it, so the check needs no `lsof`,
  and it names each address held and the command that finds what holds it. A
  client's connection to a port no longer counts as a server at it.
- `HARNESS_SHIM_PORT` set to cloister's port or a companion Worker's is refused.
- `cloister cluster up` asks about an edge port the same way, at the loopback
  addresses too, and names the address that is held
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md)).
