---
title: "ADR-0071: Who owns a running workload — one owner, declared lifecycle"
status: Accepted (2026-11-11)
date: 2026-11-10
tags: [lifecycle, supervision, readiness, stop, restart, microvm, llo-boundary, prior-art]
tracking-bead: cloister-035224
relates_to:
  - 0035-cloister-llo-boundary.md
  - 0044-compute-isolation-substrate.md
  - 0049-cloister-host-runtime.md
  - 0069-declared-connections.md
  - 0070-placements-and-channel-strength.md
  - 0083-every-placement-runs-images-by-digest-resolved-for-you.md
---

# ADR-0071: Who owns a running workload

Tracking bead: `cloister-035224`. Evidence: the review of the first
`cloister cluster up` (`cloister-991e65`), and the LLO beads named below.

## Context

`cloister cluster up` starts each microVM bundle from `cluster.toml`
(ADR-0070). Its first review found that the normal path worked and that
several ordinary ways of stopping it left microVMs running with nothing
supervising them:

- a second Ctrl-C during teardown;
- closing the terminal;
- killing `up` itself;
- stopping while a VM was still booting.

Eleven such VMs were found on a development machine, some ten hours old. The
same review found that "ready" meant only "the socket file exists". A service
that failed 30 seconds later had already been reported as ready.

None of this is new. The container ecosystem met each problem and settled on
an answer. This ADR records which answers cloister takes, and which side of
the cloister/LLO boundary (ADR-0035) each one lands on. It follows the rule
ADR-0070 §2 set for workload specs: read what is already declared, and add no
field for it.

## Prior art

| Problem | Settled answer | Source |
|---|---|---|
| Who owns a container when the manager dies | A separate per-container process. containerd starts a shim for each one and talks to it over a socket address, so the container does not depend on the daemon staying alive. Docker's live restore relies on this to keep containers running while the daemon is down. | [containerd runtime v2](https://github.com/containerd/containerd/blob/main/docs/runtime-v2.md), [Docker live restore](https://docs.docker.com/engine/daemon/live-restore/) |
| Passing the command | `process.args` is an array of strings with `execvp` argv semantics. Nothing parses it as a command line. | [OCI runtime spec, config.md](https://github.com/opencontainers/runtime-spec/blob/main/config.md) |
| "Started" is not "ready" | A declared health check. A dependent waits on `condition: service_healthy`. Kubernetes has startup and readiness probes. | [Compose spec: `depends_on`, `healthcheck`](https://github.com/compose-spec/compose-spec/blob/main/spec.md), [Kubernetes pod lifecycle](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/) |
| Stopping | A stop signal, a declared grace period, then SIGKILL. Compose's `stop_grace_period` defaults to 10 seconds. Kubernetes has `terminationGracePeriodSeconds`. | same two |
| A workload that exits | A declared restart policy: `restart:` in Compose, `restartPolicy` in Kubernetes. | same two |

## Decision

### 1. A running workload has exactly one owner, and it is on the LLO side

The owner is the process that started the VM. It:
- holds the VM's lifetime;
- records its exit;
- can be asked to stop it.

For a microVM that is LLO's worker supervision, not cloister's Node CLI and
not the terminal. Two consequences follow:

- **A worker never outlives its supervisor silently.** When the embedding
  process dies, the worker stops the VM (`ley-line-open-f963e6`). Stopping a
  run that is still booting stops it; it does not report "nothing to stop".
- **Cloister does not grow a supervisor.** `cluster up` is a foreground
  convenience: everything it started stops when it stops, on every exit path
  it can observe. Surviving a restart of the manager, reattaching to a running
  VM, and keeping logs and exit records all belong to an LLO owner in the role
  of containerd's shim. They are out of scope for `up`.

### 2. Arguments and environment reach the workload as data

Cloister hands LLO an argv array and an environment map. Nothing between the
declaration and `execve` parses them as text. A tier that cannot deliver an
argument byte for byte refuses it by name, before start
(`ley-line-open-d4b07f`: a double quote in argv is altered today because argv
crosses the kernel command line).

### 3. Readiness is declared, and "bound" is not "ready"

There are three states, and `up` reports them by name:

| State | Meaning | Where it comes from |
|---|---|---|
| started | the run was accepted | the host runtime |
| bound | every declared port's channel exists | the channel directory (what `up` checks today) |
| healthy | the workload answers | the bundle's declared health check |

A dependent starts when its target is **healthy**, where a health check is
declared. The declaration already exists in two places, and cloister reads
it:
- For a constructed bundle: ADR-0069's `[bundles.<name>.health]` (a port
  name, plus a path for HTTP).
- For a forwarded bundle: the probes in the operator's own manifest.

Where none is declared, "bound" is all cloister knows. `up` says "bound", not
"ready".

### 4. Stop is a signal, a declared grace period, then a kill

- The grace period comes from what is declared:
  `terminationGracePeriodSeconds` or `stop_grace_period` in a forwarded spec.
- For a constructed microVM, LLO owns the default and enforces the
  escalation, because only the owner can kill the VM.
- Cloister adds no grace-period field. It does not invent a timeout in the
  CLI.

Until LLO enforces one, `up` waits for a stop it asked for. A repeated signal
kills the host runtimes, and `up` then says plainly that the VMs may still be
running.

### 5. A workload that exits is restarted only if a policy is declared

- **Forwarded placements** keep their own `restartPolicy`. Cloister does not
  restart anything it did not construct.
- **Constructed microVMs:** today any exit ends `cluster up` non-zero, because
  the running cluster no longer matches the declaration. Restarting needs a
  declared policy and an owner that outlives the workload (§1). Both arrive
  with the LLO owner, not before.

### 6. A wall-clock ceiling is not a lifecycle policy

- LLO requires a wall-clock ceiling on every run. Cloister sends 15 minutes.
- A run stopped at its ceiling is reported as that (exit status 124), never
  as a workload failure.
- A service needs "runs until stopped", which LLO cannot express yet
  (`ley-line-open-e6b1bb`). Cloister does not fake it with a large number.

## What exists today

| Rule | State |
|---|---|
| §1 foreground `up` stops everything on every observable exit path | built: `cluster up` (#287, `cloister-991e65`), its compose run, and `runtime run` on either provider (`cloister-ca2582`, amendments below). A `runtime run` killed outright on LLO leaves its run to its ceiling (ADR-0079, amended 2026-12-22) |
| §1 host TCP for `expose = "edge"` lives and dies with `up` | built (`cloister-991e65`): each edge port is reserved before anything starts, relays once its bundle is bound, and is closed before the runs stop. If `up` is killed, the OS closes the listeners; tested with real processes for SIGINT and `kill -9`. The relay is interim; replaced by LLO's publish channel (`ley-line-open-797917`, `cloister-79bdeb`). |
| §1 worker stops with its supervisor; stop during boot | not built (`ley-line-open-f963e6`) |
| §2 argv delivered exactly | built: LLO v0.30.0 delivers argv and environment byte for byte (ley-line-open-d4b07f). Cloister lowers a bundle's declared env into the plan (cloister-2af426). The parser refuses what no process can be given, by bundle and field and never by value, for every placement: a NUL in `entryPoint`, an argument, or an env row's name, value or path; an env row with no name; an "=" in a name; and a name declared twice (`assertEnvBindings`). |
| §3 `up` distinguishes bound from healthy; health gates dependents | partly: `up` reports "bound", never "ready" (#287). Health checks and gating are not built. Under compose no container waits for another, but for one that joins a relay's network namespace, whether or not the other's program answers yet ([ADR-0075](0075-one-graph.md) §24) |
| §4 declared grace period and enforced escalation | partly, for the compose run: `compose stop` kills a service once compose's grace period has passed, and a third signal runs `compose kill` (amendment below). No grace period is declared: cluster.toml has no field for one. Not built for a microVM |
| §5 restart policy | not built. Any exit ends `up`. |
| §6 ceiling stop reported distinctly | built (#287): the host runtime exits 124 and `up` names the ceiling. No guest output is printed for it (#289). "No ceiling" is not built (`ley-line-open-e6b1bb`). On LLO, `runtime run` reports a ceiling stop as a failure: LLO returns no reason for it (ADR-0079, amended 2026-12-22) |

## Rails to ship with the implementation

- A test with real processes and real signals for each stop path in §1.
  Fakes hid all four of the failures above.
- A request-level test that cloister's execution request passes LLO's own
  validation. One exists as of `cloister-991e65`.
- `up` output never says "ready" for a bundle whose health was not checked.

## Out of scope

- A cloister daemon. Durable ownership is LLO's.
- Log shipping and retention. Guest output reaches cloister through LLO's
  execution result (`cloister-edec62`). Since LLO v0.29.0 the host runtime
  prints a FAILED run's stdout/stderr tails, labelled untrusted, and `up`
  shows them under the bundle's prefix. It prints nothing for a ceiling stop
  (§6), which is not a workload failure. Nothing is stored,
  shipped, or kept beyond that one report.
- Restart back-off tuning, rolling updates, autoscaling. A forwarded
  placement already has these; a constructed one does not need them yet.

## Amendment 2026-12-22 — the compose run (`cloister-ca2582`)

`cluster up` without `--env` runs the cluster's compose file in the
foreground
([ADR-0083](0083-every-placement-runs-images-by-digest-resolved-for-you.md)
§4), and §1 holds it as it holds the microVM run: what `up` started stops
when `up` stops, on every exit path it can observe. Until this amendment `up`
held SIGINT and SIGTERM, did nothing on either, and reported a compose that a
signal had ended as a success.

Compose already owns the stop. `compose stop` sends each service its stop
signal and kills it once its grace period has passed, and `compose kill`
kills at once. The compose file cloister writes leaves both at compose's
defaults, since cluster.toml declares neither, so `up` adds no grace period
of its own, and §4's declared one waits on a field to declare it in. What
`up` decides is when to ask:

- **Ctrl-C is compose's.** Compose runs in the terminal's process group, so
  its keys and its own Ctrl-C handling stay its own, and a SIGINT from the
  terminal reaches it and `up` alike. Compose takes a second signal as a
  request to kill, so `up` never signals compose: it waits, and runs
  `compose stop` once compose has ended, for anything left.
- **Any other request is `up`'s to act on.** SIGTERM, SIGHUP, SIGQUIT, and
  output that can no longer be written, may have reached `up` alone, so `up`
  runs `compose stop` itself, at once. A compose a signal ended is stopped
  after it the same way.
- **A repeated signal escalates.** The second runs `compose stop` if it has
  not run, the third runs `compose kill`, and the fourth stops the wait: `up`
  ends what it runs itself, leaves compose, and says the cluster may still be
  running. With `-d` compose leaves the cluster running, so a stop waits for
  compose to end, and the third signal stops the wait.
- **Before compose starts, nothing does.** A stop during the checks and the
  image resolution ends the engine command that runs, by its process group.
- **The status says how `up` ended:** 128 plus the number of the signal that
  stopped it, or that ended compose, as a shell reports a command a signal
  ended; 1 when the cluster was killed, could not be stopped, or was no
  longer waited for; otherwise compose's own.

A SIGTERM sent to the whole group (`kill -- -<pgid>`, or a service manager
that signals every process of a unit) reaches compose as well as `up`, so a
service can be sent its stop signal twice: by compose's own stop, and by
`up`'s `compose stop`. A program that takes a second signal as a request to
end at once does so. A SIGINT sent to `up` alone reaches no compose, so the
cluster stops at the second signal. The rails:
`cli/test/cluster/compose-up.test.mjs` holds what `up` decides,
`cli/test/cluster/compose-up-process.test.mjs` sends a real `up` each stop
with real signals, and CI's compose-hold job sends them to a real compose
(`dev/compose-up-images.mjs`).

## Amendment 2026-12-22 — `runtime run` (`cloister-ca2582`)

`cloister runtime run` runs one plan in the foreground, on whichever provider
is set, and §1 holds it as it holds `cluster up`: what it started stops when
it stops, on every exit path it can observe. Until this amendment the
compatibility runtime shared cloister's signals and standard input, so a stop
signal sent to cloister alone ended cloister and left the run. On LLO,
`runtime run` stopped waiting after 30 seconds, a limit of its own that §4
does not allow. It cancelled nothing, left each run it started for
`runtime cleanup`, and ended with 0 for a run that failed, once its receipt
verified.

- **Every request to stop is heard,** on either provider: SIGINT, SIGTERM,
  SIGHUP and SIGQUIT, and output that can no longer be written. With
  `--stop-on-stdin-eof`, standard input closing asks as SIGTERM does.
- **The compatibility runtime is held by a pipe.** The host runtime runs in a
  process group of its own, with `--stop-on-stdin-eof` and a pipe for its
  standard input that cloister holds and never writes. A `runtime run` killed
  outright closes the pipe, and the host runtime cancels the run. cloister
  passes each stop signal to the host runtime as heard, and any other request
  as SIGTERM; the host runtime cancels the run and exits with 128 plus the
  signal's number. The second request reports progress, and the third kills
  the host runtime's group.
- **On LLO, a stop is a cancel.** `runtime run` waits for the run with no
  limit of its own: LLO holds the run to the `wallTimeMs` its grant resolves,
  which it refuses as zero. The first request asks LLO to cancel the run, and
  one heard before the start is sent starts nothing. Losing sight of the run
  cancels it too, since cloister can no longer see it end. A cancel that
  fails is named with the command that sends it again. The third request
  stops the wait: each call to LLO in flight ends, and `runtime run` names
  the run and the commands that collect and release it. A cancel and a
  release each carry an idempotency key made from the run's id, so asking
  again is the same request.
- **A run is released once its receipt is printed.** LLO's collect only
  reads, and leaves releasing the run (`cleanup`) to its caller. A run whose
  receipt was not collected, did not verify or was not printed is kept, and
  named, for whoever looks.
- **The status says how `runtime run` ended.** A stop ends it with 128 plus
  the number of the signal that asked, whatever the run did then, as
  `cluster up`'s does: SIGTERM's for standard input closing, SIGPIPE's (141)
  when the reader of its output is gone, and 1 when its output cannot be
  written for another reason or after the third request. Otherwise it ends
  with the host runtime's own status, or 128 plus the number of a signal that
  ended the host runtime; on LLO, with 0 for a run that succeeded and whose
  receipt was verified, printed and released, and 1 for any other end.

A `runtime run` killed outright on LLO leaves its run running until its
ceiling: an execution/v1 run is not tied to its caller, which only LLO can
change (ADR-0079, amended 2026-12-22). The rails:
`cli/test/runtime/runtime-run-process.test.mjs` sends a real `runtime run`
each stop with real signals, against a host runtime that stops as the real
one does (`cli/test/fixtures/fake-host-runtime.mjs`), and
`cli/test/runtime/llo-run.test.mjs` holds the LLO path to a scripted LLO.

## Amendment 2026-12-22 — a stopped command ends by its signal (`cloister-ca2582`)

The two amendments above end a stopped command with 128 plus the number of
the signal that asked. A shell reports a command a signal ended with that
number too, so `$?` cannot tell them apart, but the caller that waited for
the command can, and some act on the difference:

- **bash** (non-interactive, measured with bash 5.2): a script whose
  foreground command Ctrl-C ended by SIGINT ends there, by SIGINT, while one
  whose command exited 130 runs its next line. bash waits for its command and
  then decides by how the command ended, the "wait and cooperative exit" that
  Martin Cracauer's *Proper handling of SIGINT/SIGQUIT* describes.
- **systemd**: [systemd.service(5)](https://manpages.ubuntu.com/manpages/noble/man5/systemd.service.5.html)
  (systemd 255) counts as a clean exit "exit code of 0; for types other than
  Type=oneshot, one of the signals SIGHUP, SIGINT, SIGTERM, or SIGPIPE", and
  `Restart=on-failure` restarts a service that "exits with a non-zero exit
  code, is terminated by a signal (including on core dump, but excluding the
  aforementioned four signals)". An exit with 143 after the SIGTERM systemd
  sent to stop the service is a failure.

The settled answer is to stop, clean up, and then end by the same signal:
git, once its temporary files are removed, takes its handler off the signal
and raises it again (`sigchain_pop`, then `raise`); Python ends by SIGINT
when a KeyboardInterrupt is not handled (measured with 3.13: the caller sees
SIGINT); GNU `timeout` ends by the signal its command ended by (measured with
coreutils 9.4), and the `signal-exit` and `foreground-child` packages do the
same for Node.

- **A command a stop signal stopped ends by that signal.** `listenForStop`
  records the first stop signal it hears for its source, before it calls
  anything (`stopSignalHeard`). The CLI's root ends through `endWith`
  (`cli/lib/child-processes.mjs`): it sets the command's status, and when the
  status is the one a shell gives the recorded signal, it removes the
  signal's listeners as the process exits and sends the signal to itself.
  Only `exit` listeners added before it run, and output Node holds for a
  pipe is written first. A status set later decides: a command that fails
  after a stop ends with its own status, not by the signal.
- **SIGQUIT exits with 131.** Its default action writes a core (POSIX
  `<signal.h>`, action "A"); the other three end the process and write
  nothing. GNU `timeout` turns off its own core dumps before it raises a
  signal (`prctl`) and exits with 128 plus the number where it cannot; a Node
  process cannot turn them off, so a command SIGQUIT stopped exits with 131,
  which a shell reports as it reports SIGQUIT.
- **Output whose reader is gone ends with 141.** Node ignores SIGPIPE, so a
  write to a pipe nobody reads fails with EPIPE instead, which is a stop
  with SIGPIPE's status but no signal. It is not raised.
- **A child's own end is reported, not raised.** A host runtime, a workerd
  or a harness that a signal ended by itself gives the command 128 plus that
  signal's number: the command was not stopped. While `cloister run`'s
  harness runs, Ctrl-C and SIGQUIT are the harness's
  ([RUNNING.md](../RUNNING.md#how-a-run-ends)), and its status decides.
- **What a raise leaves.** A pipe a command shares with its caller is left
  non-blocking when the command ends by a raised signal, as Node leaves one
  when SIGHUP or SIGKILL ends it, since libuv restores a pipe's flags only
  at an exit. A terminal is unaffected.
- **The launchers rank their ends as `cluster up` does.** `task cluster:dev`
  ends with the highest status a process that ended by itself gave it; with
  at least 1 when a stop had to kill a process, or left one whose output is
  still open; and otherwise by the signal that stopped it. It ended with 0
  after a stop. `cloister dev serve` ended with 0 once a stop had ended the
  router; it now ends by the signal, and with 1 when the router had to be
  killed. `task serve:local`, `task harness:dev` and the stub companion end
  by the signal that stopped them.

The rails: `cli/test/child-processes.test.mjs` holds the record and `endWith`
to a stand-in for the process, and starts real processes that each stop
signal stops, with more output pending than a pipe holds, and reads all of
it. `cli/test/runtime/runtime-tool-stops.test.mjs` runs `cloister artifacts
pull` in a bash script that Ctrl-C stops and reads that the script ended
there. The tests that send a real command each stop
(`cluster-up-process`, `compose-up-process`, `runtime-run-process`,
`runtime-tool-stops`, `test-runner`, `dev/test/cluster-dev.test.mjs`) read
the signal it ended by, and CI's compose-hold job reads it from `up` running
a real compose (`dev/compose-up-images.mjs`). `lint:stop-listeners`
(`lint/stop-listeners.mjs`) holds the one place a stop signal is heard:
`listenForStop` listens on the source of signals it is given, `process` by
default, and the rail refuses a listener added on `process` for a stop
signal, or for an event the call does not write as text.

## Amendment 2026-12-30 — what cluster.toml no longer declares (`cloister-ca2582`)

With `-d` a compose cluster runs on once `up` has ended, and the next `up` may
start from another declaration. Compose leaves the container of a service its
file no longer names. It warns of it, and `compose down` leaves it as well. So a
bundle taken out of cluster.toml, or given another name, went on running, and
kept its port of the host's. A relay went on once its bundle needed none
([ADR-0091](0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)),
and the bundle's name was then two addresses, its own and the relay's (measured
on 2026-12-30 on Docker 29.4.2 and podman 5.7.0).

What cluster.toml no longer declares does not go on running. `cloister cluster
up` and `cloister cluster down` remove, of the cluster's project
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §7):

- **Each container of a service the compose file no longer names**, by its
  service's name and the label cloister's compose file gives each container it
  makes (`cloister.bundle`): a bundle's that has left or has another name, a
  tenant's, a relay's. One that runs is stopped first. One that joined its
  network namespace goes before it, and compose makes that one anew where the
  file still names it.
- **Each network compose made for the project that the file no longer names.**
  `up` first stops and removes each of the cluster's containers on one: its
  networks are not what they were, so compose makes it anew all the same. The
  engine keeps a network something else is on, and the command says so.
- **What another compose than Docker Compose made of the file**, containers and
  networks alike, which Docker Compose does not take for its own
  ([ADR-0009](0009-compute-substrate-portability.md)).

`up` does all of it before it starts compose. A bundle given another name finds
its port of the host's free, and the networks the file names now find room: an
engine has addresses for so many at a time. While the old ones were removed once
compose had ended, a cluster whose sixteen bundles, and with them its networks,
were all given other names did not start on Docker, which said `all predefined
address pools have been fully subnetted` (measured on 2026-12-30, Docker 29.4.2;
podman 5.7.0 had room for both). `up` starts nothing where a container cannot be
stopped or removed.

So what compose refuses of the run's files is refused before that. It refuses a
secret it is not given
([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4), and by
then the last run would have been taken down for nothing. `up` has compose read
the files first, exactly as it is about to start it with them, and drops the
answer, which holds each value.

`down` removes the containers, has compose take down the rest, and removes the
networks. Where a container cannot be removed it takes down the others all the
same, and ends with 1.

Either asks the engine once to stop all that goes, and it stops them side by
side. An `up` that replaced sixteen containers whose programs end only when they
are killed took 167 s on Docker and 166 s on podman while each was waited for in
turn, and takes 16 s and 25 s.

What stays:

- **What an operator added to the project:** a container made with `compose
  run`, one without cloister's label, and each network such a container is on,
  though it has ended. Docker removes a network whose containers have all ended,
  and starts none of them again. podman keeps it (measured on 2026-12-30, Docker
  29.4.2 and podman 5.7.0).
- **The state of a bundle that has left** (ADR-0078 §4). The command says where
  it is, since no file names it now. `down --destroy` removes the volumes the
  file names, and no other.

A cluster is known by its name. One given another name in cluster.toml is
another cluster, so take it down before its name is changed. Two directories
whose cluster.toml give one name are one cluster, and an `up` in one replaces
what runs of the other.

| Placement | A workload cluster.toml no longer declares |
|---|---|
| compose | is removed by `cluster up` and `cluster down` |
| microvm | has ended with the `up` that started it (§1) |
| kubernetes, knative | runs until it is deleted: `cluster k8s` writes what is declared, and applying that deletes nothing. What is left is listed (the amendment below) |
| cloudRun | runs until it is deleted |

Rejected:

- **`compose up --remove-orphans`.** Compose calls each container whose service
  its file does not name an orphan, an operator's own among them. And the relay
  of a bundle that is still declared has that bundle's container in its network
  namespace, where podman does not remove it.
- **Asking cluster.toml's history what was declared.** The engine says what
  runs, whatever wrote it.

Held by `cli/test/cluster/compose-containers.test.mjs`, which holds what goes,
in what order, and what is said of each, by `cli/test/cluster/compose-up.test.mjs`
and `cli/test/cluster/compose-down.test.mjs`, which hold when each command does
it, and by CI's compose-hold job, which takes a connection, a bundle and a relay
out of a cluster that runs, and leaves out a secret, on Docker and on podman
(`dev/compose-up-images.mjs`).

## Amendment 2026-12-30 — what is left on a Kubernetes cluster (`cloister-ca2582`)

On Kubernetes a bundle taken out of cluster.toml runs until somebody deletes it,
and nothing on the cluster said which those are. An operator held the cluster's
namespaces against the declaration by eye.

`cluster k8s` writes `leftovers.sh` beside `apply.sh`. It asks the cluster, and
prints a line for each bundle that was applied there and has no directory beside
the script:

```text
bundle "cart" in namespace "cart"
```

- **A bundle is found by its NetworkPolicies.** Its manifest is its operator's,
  and is copied unchanged. The policies are cloister's, and each bundle that has
  a directory has one
  ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
  §10). The labels of each say what it is written for: `cloister.art/cluster`,
  the name cluster.toml gives, `cloister.art/env` and `cloister.art/bundle`. So
  the bundles of two cluster.toml on one Kubernetes cluster are told apart.
- **A bundle that was applied in another namespace before** is listed with the
  one it left.
- **It deletes nothing.** A bundle's data may go with it, so that is its
  operator's to do, as applying is. [The
  guide](../deployment/cluster-in-a-pod.md#kubernetes-and-knative) says what to
  delete. The script names the bundle and not its policies: one whose policies
  alone were deleted would run on, held by nothing and listed no more.
- **It fails where there is no policy to read.** Nothing of this cluster.toml and
  env has been applied there, or kubectl is pointed at another cluster.
- **A cluster's name, or an env, that is no label's value is refused** before
  anything is written. Kubernetes takes at most 63 letters, digits, `-`, `_` and
  `.` there, with a letter or a digit at each end.

A cluster is known by its name here too. One given another name in cluster.toml
is another cluster, so delete what has left before its name is changed.

It does not list an object that a bundle's manifest no longer holds while the
bundle is declared, since cloister puts no label on what is the operator's. One
that moves from `kubernetes` to `knative` in the namespace it has leaves its
Deployment, its Service and two policies there. *Amended 2026-12-31:* one that
moves the other way leaves its Knative Service, and Knative takes the core
Service of that name back once it is applied (kind 0.33.0, Knative Serving
1.24.0). Nor does it list a bundle that had left before its policies had these
labels.

Prior art: Config Sync, which applies a repository's manifests to a cluster, puts
one label on every object it manages, by which they are listed, and deletes an
object once its file is deleted from the repository ([Google's
documentation](https://docs.cloud.google.com/kubernetes-engine/config-sync/docs/how-to/managing-objects),
read on 2026-12-30).

Rejected:

- **Deleting what is left when the directories are applied.** `kubectl apply
  --prune` does. Its help calls it alpha and "not yet complete" (kubectl
  v1.37.4), and a volume goes with the namespace of its claim where its reclaim
  policy says so, as kind's does. Under compose `down` keeps a bundle's state
  unless it is given `--destroy`.
- **Listing it in `apply.sh`.** That script's arguments are `kubectl apply`'s, and
  `kubectl get` refuses some of them, `--server-side` for one.
- **Asking for each bundle that is not declared**, with the selector
  `cloister.art/bundle notin (…)`. That misses one that is applied in another
  namespace now.

Held by `cli/test/cluster/k8s-run.test.mjs`, which runs the script against a
kubectl that answers what the test says, and holds what it asks for to the labels
`cluster k8s` writes, and by the kind jobs (`dev/lowered-kind.sh`). Each asks it
once everything is applied, and one asks it again when a bundle has been taken
out of cluster.toml, before and after its namespace is deleted. Two cluster.toml
on one cluster, and a Knative bundle that moved to another namespace, were tried
on 2026-12-30 (kind 0.33.0).
