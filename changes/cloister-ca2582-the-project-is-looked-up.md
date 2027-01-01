### 2027-01 — A file lowered for Cloud Run looks its project's number up (`cloister-ca2582`)

Some of the files that `cloister cluster lower` writes for Cloud Run have the
number of the project in an address: those of two services that call each
other, and of one that calls a service you describe elsewhere. Such a file
asked you for the number, as `var.project_number`. Now it looks the project up
(`data "google_project"`).

- There is one thing less to give. Whoever plans needs the right to read the
  project, which Cloud Run's Admin and Developer roles have, and the Cloud
  Resource Manager API.
- A first plan shows whose number it is. So where two services call each other,
  `cloister inspect` finds both connections, and their variables, `evidenced`
  before either service is made.

**Upgrade.** Nothing to do. A file that you have is yours, and keeps its
variable. To have the project looked up there too, add
`data "google_project" "<bundle>" {}` and write
`data.google_project.<bundle>.number` in its place.

The decision is [ADR-0070](docs/adr/0070-placements-and-channel-strength.md)
§2, amended.
