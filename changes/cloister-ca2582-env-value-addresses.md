### 2026-12 — an env row's value names a port's address, as an argument does (`cloister-ca2582`)

A bundle whose program is told where to listen by a variable names the address
in that variable's row: `value = "${CLOISTER_HOST_mcp}"`. An env row's value
takes `${CLOISTER_ADDR_<port>}`, `${CLOISTER_HOST_<port>}` and
`${CLOISTER_PORT_<port>}`, which `args` took already, and each placement writes
in where it has that port of the bundle's listen.

The parser refused `${CLOISTER_` in a value until now, so no declaration that
parsed changes meaning. It still refuses it in `entryPoint` and in a row's name
and path.

[ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§5, amended 2026-12-27.
