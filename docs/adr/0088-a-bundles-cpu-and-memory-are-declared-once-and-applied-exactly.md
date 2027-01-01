---
title: "ADR-0088: A bundle's CPU and memory are declared once, and every placement applies them exactly"
status: Accepted (2026-12-05)
date: 2026-12-05
tags: [cluster-toml, placements, limits, kubernetes, compose, microvm, inspect]
tracking-bead: cloister-ca2582
relates_to:
  - 0074-the-graph-is-derived-cluster-toml-holds-intent.md
  - 0078-needs-are-declared-once-every-placement-provides-them.md
  - 0079-microvm-runs-go-through-llo-execution-daemon.md
  - 0080-the-host-runs-the-platform-every-bundle-is-a-guest.md
  - 0084-cloister-keeps-no-rust.md
---

# ADR-0088: A bundle's CPU and memory are declared once, and every placement applies them exactly

## Status

Accepted (2026-12-05). ADR-0074 §4 holds a bundle's values equal in every
environment, and left CPU and memory limits undecided because the bundle held
neither. The owner asked for them: "That's a standard thing in most iac".

This decides the field, what a value must be, how each placement applies it,
and how `cloister inspect --env` checks it. It is built in two slices: the
declaration with every placement that applies it, then the check and the
draft (§5).

## Context

Every deployment tool cloister lowers to or reads states CPU and memory per
workload:

- **Kubernetes** gives each container `resources.limits`, keyed `cpu` and
  `memory`, as a Quantity.
- **Cloud Run** gives each container `resources.limits`. The Google
  provider's schema (6.50.0) describes the values as the "string form of the
  'quantity' k8s type".
- **Compose** has `mem_limit` and `deploy.resources.limits.memory`, `cpus`,
  and the CFS pair `cpu_quota` and `cpu_period`.
- **LLO** (execution/v1 `ResourceLimits`) takes OCI `linux.resources`: memory
  in bytes, and CPU as a quota of microseconds per period.

A system that lives in GCP also runs on kind (ADR-0074 §4). Its names differ
there and its values do not, and a limit is a value. If kind gives a workload
a different memory limit from GCP, an out-of-memory kill in GCP does not
happen on kind.

The same text does not mean the same number on every platform:

- Kubernetes reads a Quantity as fixed point. `M` is 10^6 and `Mi` is 2^20,
  and `512m` of memory is 0.512 bytes. Its API schema says: "no quantity may
  represent a number greater than 2^63-1 in magnitude, nor may it have more
  than 3 decimal places. Numbers larger or more precise will be capped or
  rounded up. (E.g.: 0.1m will rounded up to 1m.)"
- Compose reads `512M` and `512m` as 536870912 bytes, refuses `512Mi`, and
  drops `0.5` without a word (`docker compose config`, v5.6.1). It holds
  `cpus` as a decimal number (`config --format json` prints a JSON number);
  `cpu_quota` and `cpu_period` are integers.
- LLO refuses a ceiling a tier cannot enforce or express, "rather than
  rounded: rounding up widens the grant, and rounding down applies a ceiling
  nobody authorized" (`EnforcedCeilings::check`, ley-line-open
  `rs/ll-open/runtime/src/model.rs` at the pinned v0.32.0). libkrun sizes
  whole vCPUs and whole MiB; a cgroup takes a quota of at least 1000 µs.

The host runtime has said until now that its launch plan "deliberately does
not model vcpus/memory/wall-time — those are deployment properties, not
per-bundle ones", and asked LLO for cloister's defaults (two vCPUs, 1 GiB)
where the tier enforces them. Every tool above makes CPU and memory a
property of the workload.

## Decision

### 1. The bundle declares them, once

```toml
[[bundles]]
name = "orders"

[bundles.external]
image = "ghcr.io/example/orders@sha256:..."

[bundles.external.limits]
cpu = "1"
memory = "512Mi"
```

`ExternalBundle.limits @10 :BundleLimits`, with `cpu @0 :Text` and
`memory @1 :Text`. Each is optional, and empty means the bundle declares
none. A placement row has no field for either, as it has none for the image
or the arguments: a placement names a bundle, and the bundle says what it
runs with (ADR-0074 §4). The words are the ones Kubernetes and Cloud Run use.

### 2. A value is one exact number

Each is written as a Kubernetes quantity, the format Kubernetes and Cloud Run
read. Cloister reads it as one exact number, never as a floating-point one.
`cluster.toml` is refused when a value:

- **is not in the grammar** Kubernetes publishes for a Quantity, with one
  restriction: an exponent is a whole number (`1e3`, never `1e1.5`), since a
  fractional power of ten is not a fixed-point number;
- **is zero or less**: omit the field to declare none;
- **has more than three decimal places, or is more than 2^63-1**: Kubernetes
  would round it up or cap it, so the number it applied would not be the one
  declared;
- **is a memory limit of a fraction of a byte**: compose and LLO size memory
  in bytes, and Kubernetes would keep the fraction.

So a CPU limit is a whole number of millicores, and a memory limit a whole
number of bytes. Each refusal names the bundle and the field. Nothing is
rounded or clamped, and a value is never read in another platform's units.
Two texts that name the same number are the same value: `0.5` and `500m`,
`1Gi` and `1073741824`.

### 3. Every placement applies the number declared

| Placement | What it is given | Why it is exact |
|---|---|---|
| kubernetes (a Deployment or a Job), knative | the container's `resources.limits.cpu` and `.memory`, as declared | It is the format they read, and §2 refuses what they would round. |
| compose | `cpu_period: 100000`, `cpu_quota` of 100 µs per millicore, and `mem_limit` in bytes | Integers, applied as given. No suffix that compose reads in other units, and not `cpus`, which compose holds as a decimal number. |
| microvm, and process, through the host runtime | the launch plan's `limits`: `memoryBytes`, `cpuQuotaUs` and `cpuPeriodUs`, which the host runtime asks LLO for | LLO applies them or refuses them by name. It never rounds. |
| cloudRun | the container's `resources.limits`, as declared, in the Terraform that `cluster lower` writes (since 2027-01-01, [ADR-0070](0070-placements-and-channel-strength.md) §2). Where an operator wrote it, `inspect --env` holds it to the bundle (§5) | The provider takes each as a Kubernetes quantity. Which amounts there are is [Google's to hold](https://docs.cloud.google.com/run/docs/configuring/services/cpu). |

The period is 100000 µs, cgroup v2's default, which LLO names
`DEFAULT_CPU_PERIOD_US`. A whole number of millicores is a whole number of
microseconds at that period.

**Requests are not declared.** Kubernetes defaults a container's requests to
its limits: "If Requests is omitted for a container, it defaults to Limits if
that is explicitly specified" (its API schema). Cloud Run, compose and a
microVM have no separate request. So a bundle is given what it declares
wherever it runs, and Kubernetes places it only where that much is free.

**A platform still refuses what it cannot apply, by its own rules**: libkrun
sizes whole vCPUs and whole MiB, and the kernel takes a CFS quota of at least
1000 µs under compose and under the native tier. Cloister does not restate
these rules. They belong to the platform and change with it, and each one
refuses by name rather than rounding. A bundle placed in two places declares
a number both apply: a microVM and Cloud Run share whole vCPUs.

**A declared limit is asked for wherever the bundle runs.** The host runtime
requests it whatever the tier enforces: the operator asked for it, so a tier
that cannot enforce it refuses the run by name, and the bundle does not run
without its limit. A dimension the bundle does not declare is left as before:
Kubernetes and compose set no limit, and the host runtime keeps cloister's
default ceilings where the tier enforces them.

### 4. In the host runtime until it leaves (ADR-0084 §5)

The launch plan carries the integers, computed in JavaScript from the
declaration, in LLO's units. The host runtime copies them into LLO's
`ResourceLimits` and decides nothing. This is the bridge ADR-0084 §4 allowed
for connections, with the same three limits; ADR-0084 §5 records it. Rust's
budget does not rise.

The signed path (ADR-0079) asks for the same limits. Its RunSpec and RunGrant
take them from the plan by the rule the direct path uses (`plan_limits`), not
from a caller, so a run cannot be asked for its declared limits on one path
and cloister's defaults on the other.

### 5. `inspect --env` holds each workload's limits to its bundle

Field by field and exactly, as ADR-0074 §4 compares the rest:

- **Both state it, and §2 reads the workload's exactly**: compared as
  numbers. Equal is `evidenced`, and anything else is `contradicted`.
- **The bundle states it, and the workload's is not read exactly**:
  `unknown`, with why. The inputs withhold it (marked sensitive, or known
  only after apply), give it as a number rather than text, or state one §2
  refuses, so the number the platform applies is not known. A JSON number is
  not read exactly, so a quantity is read only from its text. A workload that
  states no limit runs with its platform's default, which no input shows, so
  it is not known to differ either. *Amended 2027-01-01:* where a
  `kubernetes_manifest` writes a number and the document has the text that the
  provider gives the cluster, that text is read
  ([ADR-0073](0073-resource-facts-are-imported-never-granted.md)).
- **Only the workload states it**: `undeclared`, as for any value the bundle
  does not hold.

*Amended 2027-01-01:* `cluster k8s` holds a manifest's limits to its bundle in
the same way ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§4). It refuses a declared limit that the manifest does not state, since a
manifest shows all that its container states, and says nothing of one that the
manifest alone states.
- **The bundle declares none, and the workload's is not read**: nothing is
  reported, as for an env value or a port that is not read. There is nothing
  to hold it to.

A mapping names where a kind's limits are: a map on the container, which
Kubernetes, Knative and Cloud Run all call `resources.limits`. It is read
key by key, so a key the plan withholds withholds that limit and not the
other. Requests are not compared, since a bundle declares none (§3). A limit
is a number, not a secret, so a finding gives both values. Cloud Run's
`cpu_idle` and `startup_cpu_boost` are not limits and are not compared.

`inspect --draft` writes `[bundles.external.limits]` from what the workload
states, as written, when §2 reads it exactly. Otherwise it leaves the field
out, and its notes say why: withheld, given as a number, or refused by §2. A
draft so checks clean against the plan it came from.

A limit is drafted however the configuration sets it, from a variable or as
a literal. An env value taken from a variable is not drafted (ADR-0074 §4):
it may differ by environment for a reason the operator keeps, and the draft
does not decide that it does not. A limit has no such reason. The bundle has
one for every environment (§1), and one that differs is the failure the twin
exists to show. So the value this plan gives is the one to declare, and an
environment whose plan gives another is `contradicted` when it is checked.

## Consequences

- A bundle that declares limits runs with them on kind, under compose, in a
  microVM and on Kubernetes, and GCP is checked against the same numbers.
- `cluster.compose.yaml`, a Kubernetes manifest and a launch plan change only
  for a bundle that declares limits.
- The host runtime's note that the plan does not model CPU and memory is
  replaced. Wall time stays a cloister default.
- A laptop that cannot hold what GCP gives a bundle is told so by its
  scheduler, or by LLO. It is not given a smaller number.

Not decided here: requests that differ from limits, GPUs (`nvidia.com/gpu`),
a pids limit, ephemeral storage, and Cloud Run's CPU allocation settings.
Each is a field on `BundleLimits`, decided the same way.

## Alternatives considered

- **A limit per placement row.** The point of the kind twin is that it runs
  what GCP runs (ADR-0074 §4). A limit that differs on kind hides the failure
  the twin is there to show.
- **Cloister's own units** (integer millicores and MiB). Operators already
  write quantities for Kubernetes and Cloud Run, and a draft copies them from
  a plan as written. One format, read exactly, serves both.
- **Rounding to what each platform can apply.** LLO's reason holds for every
  placement: rounding up widens what was granted, and rounding down applies a
  limit nobody asked for.
- **Compose's `cpus`.** Compose holds it as a decimal number, so what reaches
  the engine depends on a floating-point conversion. `cpu_quota` and
  `cpu_period` are the integers the kernel takes.
- **Refusing a microVM placement of a bundle with limits** until runs go
  through LLO's daemon (ADR-0079). Every bundle is to be a guest (ADR-0080),
  so a bundle could not be both a guest and limited.
