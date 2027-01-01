### 2027-01 — `inspect` finds a Cloud SQL database that a configuration looks up (`cloister-ca2582`)

A configuration may give a program the address of a database that another
configuration made, and look it up by `data "google_sql_database_instance"`.
`cloister inspect` read only the databases that a configuration makes, so the
connection was `unknown`, and a draft had none. Now it reads the ones that are
looked up too.

- The plan shows their addresses before anything is applied. So the connection
  and the variables that hold an address are `evidenced` on a first plan, or
  `contradicted` where they are another database's.
- `--draft` writes the connection, and its token where a text has the address.
- A database that is looked up twice, or made and looked up, is one.

**Upgrade.** Some findings that were `unknown` are `evidenced` now, and some
`contradicted`, where a program is given the address of another database than
`cluster.toml` says. One that `cluster.toml` has no connection to is
`undeclared`.

The decision is
[ADR-0073](docs/adr/0073-resource-facts-are-imported-never-granted.md),
amended.
