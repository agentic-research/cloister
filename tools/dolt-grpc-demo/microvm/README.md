# dolt-grpc-demo on microVMs, from `cluster.toml`

Two microVMs joined by one declared connection (`cloister-991e65`, ADR-0069 /
ADR-0070). Nothing is hand-built. The plans, the socket paths, the start order
and readiness are all derived from [`cluster.toml`](cluster.toml):

- `dolt`: `dolt sql-server` (Dolt 1.86.1). It declares port `mysql` 3306
  (`art.mysql`, expose `edge`).
- `orders`: the gRPC service from [`..`](../README.md). It declares port `grpc`
  50051 (`art.grpc`, expose `edge`). Its connection `orders-db` targets
  `dolt.mysql`, with `minStrength = "capability"`.

`expose = "edge"` makes `cluster up` publish each port on the host, as TCP on
`127.0.0.1` (loopback only), relayed to the bundle's socket. So the stock
`mysql` and `grpcurl` clients reach the VMs over TCP (ADR-0069 §2).

Neither bundle writes an address. Its args name where it listens by the port,
`-listen ${CLOISTER_ADDR_grpc}` and `--host ${CLOISTER_HOST_mysql} --port
${CLOISTER_PORT_mysql}`, and where it dials by the connection,
`-db ${CLOISTER_CONNECTION_ADDR_orders-db}`. The microVM placement writes in the
guest's loopback, where the runner presents each port it grants (ADR-0078 §5).

## Requirements

- An Apple-silicon Mac (the images are linux/arm64), with libkrun and libkrunfw
  as `cloister runtime install` expects.
- `melange` and `apko`, to build the images (only to rebuild them: the lock
  is committed). On macOS, melange runs its build steps in a container, so
  that step needs a container runtime (Docker or OrbStack). On Linux it uses
  bubblewrap. apko needs neither.
- `mysql` (the client) and `grpcurl` for the checks.

## From a clean checkout

```sh
pnpm install
node bin/cloister.mjs runtime install           # host runtime + krun worker
tools/dolt-grpc-demo/microvm/build.sh           # images → layouts → lock → import
node bin/cloister.mjs cluster up --env local --dir tools/dolt-grpc-demo/microvm
```

`build.sh` does three things:

1. **Builds both images reproducibly** with
   [`build-images.sh`](build-images.sh) (`cloister-2af014`), the way cloister
   builds its own image: melange makes an APK, apko makes an OCI layout in
   `out/`, linux/arm64.
   - [`melange-dolt.yaml`](melange-dolt.yaml): the static `dolt` binary from
     the official v1.86.1 release tarball, fetched with a pinned sha256. Wolfi
     ships no dolt package. [`apko-dolt.yaml`](apko-dolt.yaml) adds an empty
     `/data` for Dolt's data directory (rootfs manifest v2 records the empty
     directory itself). `/tmp` is not shipped: since LLO
     v0.29.0 every guest has a tmpfs `/tmp`.
   - [`melange-orders.yaml`](melange-orders.yaml): a static (CGO off) build
     of the same package as `../Dockerfile`, with Go pinned to one Wolfi build
     and an empty build id. [`apko-orders.yaml`](apko-orders.yaml) runs it as
     the nonroot user (uid 65532), as `../Dockerfile`'s image does.
   - Every stamped timestamp is a constant `SOURCE_DATE_EPOCH`, and no
     commit hash, signing key or local path reaches an image (the script's
     header says why each is pinned). Two clean builds give byte-identical
     digests.
   - melange and apko are pinned to the versions that built the committed
     pins (melange 0.48.2, apko 1.2.2, in `build-images.sh`): melange writes
     its version into each APK's SBOM. Another version is refused by name.
   - The script writes only into a directory it made (a `.build-images-out`
     marker) and deletes only what it creates; it refuses any other
     non-empty directory.
2. **Pins each layout's digest** (from its own `index.json`) into
   [`cluster.lock.toml`](cluster.lock.toml) as the `[[localBuilds]]` row for
   the image the bundle declares: a bare name such as `dolt-grpc-demo/dolt`
   is a local build, which no registry is asked for (ADR-0083 §2). The
   lock is committed: a clean build pins the same digests, so `build.sh`
   leaves it unchanged. If a pin does change, `pin-layouts` prints a
   `WARNING` naming the old and new digest, and `git diff` shows it.
3. **Imports each pinned image** with `cloister runtime import --bundle
   …`. The images hold symlinks (apko's `/lib/apk`); rootfs manifest v2
   (LLO v0.30.0, ley-line-open-4f08ea) keeps them as links, which is the
   importer's default. The
   import records the `blake3-256:` rootfs as a
   `[[localBuilds.rootfs]]` row for this host's platform
   (`platform = "linux/arm64"` on Apple silicon). Re-running it is
   idempotent: an unchanged image prints `already recorded`.

**Reproducibility limit.** melange records each packaged file's owner as the
uid and gid of the user running the build (its container runner hands the
built files back through the host filesystem), and apko copies that into the
image's apk database (`a:501:20:0755`). The committed digests are therefore
those of a build run as uid 501, gid 20: the first account on a Mac. A build
as another user, or on Linux, gives different digests, and `build.sh` then
rewrites the lock (`cloister-426cb8`).

`cluster up` binds host ports 3306 and 50051 first (a busy one is refused by
name, with nothing started). It starts `dolt`, waits until its
`dolt.mysql.sock` exists (it is then "bound"), publishes it, then does the same
for `orders`. It prints:

```
cloister cluster up: edge: 127.0.0.1:3306 → dolt.mysql (art.mysql) (reachable by any local user or process on this host)
…
  dolt.mysql (art.mysql): unix:///private/tmp/cloister-up-XXXXXX/dolt.mysql.sock
  orders.grpc (art.grpc): unix:///private/tmp/cloister-up-XXXXXX/orders.grpc.sock
  edge: 127.0.0.1:3306 → dolt.mysql (art.mysql)
  edge: 127.0.0.1:50051 → orders.grpc (art.grpc)
cloister cluster up: all bundles bound (health not checked — ADR-0071 §3); Ctrl-C to stop
```

From another terminal. `orders` may still be seeding for a few seconds; retry
on `Unavailable`:

```sh
mysql -h 127.0.0.1 -P 3306 -uroot -e "select * from orders.orders"
# id	msg
# 1	read from Dolt over a declared connection
grpcurl -plaintext -d '{"id":1}' 127.0.0.1:50051 cloister.demo.v1.Orders/Get
# {"id": 1, "msg": "read from Dolt over a declared connection", "branch": "main"}
```

The socket paths still work, as for `expose = "cluster"`:
`mysql --protocol=SOCKET --socket=<printed dolt.mysql.sock> -uroot`, or
`grpcurl … unix://<printed orders.grpc.sock> …`.

Press Ctrl-C in the `up` terminal. It closes the host listeners, stops
`orders`, then `dolt`, and removes the socket directory. Each host runtime
cancels its run through LLO, which kills the worker's process group.

**What an edge port is not.** It is the host's: another VM does not reach it.
With the `[[connections]]` block removed (the negative check below), `dolt` is
still published on host `127.0.0.1:3306`, yet `orders`' dial to its own guest
`127.0.0.1:3306` is refused. Only a declared connection gives a VM a channel.

When the VMs are, and are not, cleaned up:

- **Cleaned up:** these paths reach LLO's cancel, which kills the worker:
  - Ctrl-C, SIGTERM, SIGHUP or SIGQUIT to `up`;
  - a crash inside `up`, or its stdout closing;
  - a run ending on its own;
  - a stop during a bundle's start: the host runtime waits for start to
    settle, then cancels;
  - `up` itself killed with `kill -9`: each host runtime sees its stdin close
    and stops its run. Seen live: both host runtimes and both workers were
    gone within a second. Nothing removes `up`'s socket directory in that
    case, because its teardown never ran. Remove the printed
    `/private/tmp/cloister-up-…` directory by hand. A later `up` never reuses
    it.
- **Not guaranteed:**
  - A third signal makes `up` SIGKILL the host runtimes, and `up` says so.
  - A host runtime killed with `kill -9` directly.

  In both cases a krun worker from LLO 0.31 or later exits with its host
  runtime and takes its VM with it (ley-line-open-f963e6). One installed before
  that can outlive it: check `ps` for `leyline-krun-worker` after such a stop,
  and re-run `cloister runtime install`.

## The negative check

Copy `cluster.toml` and `cluster.lock.toml` to a scratch
directory. Delete the `[[connections]]` block (and its `[[connections.targets]]`
row) from the copy, and run `cluster up --env local --dir <scratch>`. It starts
nothing, since `orders`' args still name the connection:

```
cloister cluster up: <scratch>/cluster.toml: bundle "orders" args[1] names ${CLOISTER_CONNECTION_ADDR_orders-db}, but bundle "orders" declares no connection "orders-db" (it declares none). Declare it in [[connections]] (ADR-0078 §5)
```

To see what the guest gets, write `127.0.0.1:3306` there in the copy, and run it
again. `orders` then has no channel to Dolt: that address in its guest answers
nothing, even though `dolt.mysql` is published on the HOST's `127.0.0.1:3306`. It
gives
up after its 30 s retry window and exits 2, and `up` reports (seen live with
`expose = "edge"`):

```
[orders] cloister-host-runtime:   | … seed: database did not answer within 30s: dial tcp 127.0.0.1:3306: connect: connection refused
[orders] cloister-host-runtime: the workload ran and failed: BackendFailed: libkrun worker exited with exit status: 2
cloister cluster up: bundle "orders" exited on its own with status 1: cloister-host-runtime: the workload ran and failed: BackendFailed: libkrun worker exited with exit status: 2
cloister cluster up: "orders" ended on its own; stopped the rest
```

The host runtime itself exits 1. Its message carries the guest's exit status,
2. `up` stops `dolt` before exiting non-zero.

## Notes

- **Signals while stopping:** a second Ctrl-C prints which bundles are still
  stopping and keeps waiting. A third SIGKILLs the host runtimes (see the
  limits above).
- **Exit status:** a stop ends `up` by its signal, which a shell reports as
  128 plus its number, 130 after Ctrl-C, and with 1 after the third signal.
- **The services are stopped after 15 minutes.** Every run carries a
  wall-clock ceiling. LLO requires one, and cloister's default is 15 minutes.
  A service cannot yet ask for "no ceiling" (ley-line-open-e6b1bb). When the
  ceiling is reached, the host runtime exits 124, and `up` reports it as the
  ceiling, not as a workload failure:
  `bundle "dolt" reached its wall-clock ceiling and was stopped by the runtime — not a workload failure`.
  `up` then stops the rest and exits 124. Each bundle's ceiling is printed
  when it starts (`[dolt] cloister-host-runtime: run-dolt: wall-clock ceiling … s`).

- `bound` means every socket the bundle binds exists, and nothing more. A
  dependent can then be
  granted its channel. Health is not checked, so `up` does not call it
  ready ([ADR-0071](../../../docs/adr/0071-who-owns-a-running-workload.md) §3).
  The workload may not be listening yet. Since LLO
  v0.29.0 an early connection is held for up to 10 s, not closed; `orders`'
  client still retries.
- When a run FAILS, the host runtime prints the guest's stdout and stderr
  tails (LLO v0.29.0, a26ad0) as a block labelled `guest output (untrusted …)`.
  Nothing is printed for a success, or for a stop at the wall-clock ceiling,
  which isn't a workload failure. Every guest line is prefixed with
  `| `, and `up` shows it under the bundle's `[name]` prefix. It is the
  workload's own text: never interpreted, and it never changes an exit status.
  Exit codes propagate as before.
