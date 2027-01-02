### 2027-01 — `cluster lower` writes a call to another team's Cloud Run service (`cloister-ca2582`)

`cloister cluster lower` refused a bundle on Cloud Run with a connection to a
service that another team runs. It writes that bundle's Terraform now, with the
service's address in it
([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §2).

- The address is the one that Google predicts, made of the service's name, its
  project's number and its region. Where `cluster.toml` names the project by its
  number, nothing is looked up. Where it has the ID, the file looks the number
  up (`data "google_project"`), and whoever plans needs the right to read that
  project.
- The file grants nothing on the service. Its header names the role and the
  account, for the service's owner to grant, and says what a call needs where
  the service's ingress is internal.
- [The guide](docs/deployment/cloud-run.md#a-service-that-another-team-runs) has
  an example.
