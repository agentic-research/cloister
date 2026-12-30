### 2026-12 — `cluster up` frees the networks that go before compose makes new ones (`cloister-ca2582`)

- An engine has addresses for so many networks at a time. `cloister cluster up`
  removed the networks a cluster no longer has once compose had ended, so for a
  while the engine held them and the new ones together. A cluster that has many
  of them named anew at once could then fail to start on Docker, with `all
  predefined address pools have been fully subnetted`. `up` now removes them
  before it starts compose. It first stops and removes each of the cluster's
  containers on one, which compose then makes anew
  ([ADR-0071](docs/adr/0071-who-owns-a-running-workload.md)).
- Compose reads the run's files before `up` takes anything of the last run down.
  What it refuses, such as a secret it is not given, leaves the last run as it
  was.
- `up` and `down` ask the engine once to stop all the containers that go, and it
  stops them side by side. Each was waited for in turn, so an `up` that replaced
  sixteen containers that end only when they are killed took 167 s on Docker, and
  takes 16 s.
