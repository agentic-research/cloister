### 2027-01 — A program that is given a job's name is not said to call the job (`cloister-ca2582`)

`cloister inspect` finds a call where a plan takes a value from another
workload. It did so of a job too, as where a service is given the name of the
Cloud Run job that it starts. Nothing answers at a job, so no connection in
`cluster.toml` could declare that call, and it stayed `undeclared`. A value that
is taken from a job is no call now, and a draft no longer says that it is the
job's address.

Which workload may start a job is still read from the plan's grants. Such a
grant is `undeclared`, and the finding says that `cluster.toml` has no way to
declare it yet: a connection reaches a port, and a job serves none.
