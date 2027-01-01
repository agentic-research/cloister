### 2027-01 — A bundle on Cloud Run is given the address of its Cloud SQL database (`cloister-ca2582`)

`cluster lower` refused a bundle placed on Cloud Run that has a connection to
a database that Cloud SQL runs. It writes the Terraform of one now. The
program is given the instance's address where its texts name the connection,
as it is given a container's on a kind cluster.

- The address is the instance's private one, and you write it once, in a file
  of your own:

  ```hcl
  locals {
    cloud_sql_hosts = {
      "your-project:us-central1:orders" = google_sql_database_instance.orders.private_ip_address
    }
  }
  ```

- The service reaches it by the subnetwork that `var.subnetwork` names, and
  only what goes to a private address leaves that way.
- Nothing is granted on the instance: a program signs in as a user of its
  database.
- An instance that has a public address alone is not written for yet.

[The guide](docs/deployment/cloud-run.md#a-database-that-cloud-sql-runs) has
the whole of it. The decision is
[ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §2, amended
2027-01-01.
