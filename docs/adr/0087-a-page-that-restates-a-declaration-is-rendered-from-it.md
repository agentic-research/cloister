---
title: "ADR-0087: A page that restates a declaration is rendered from it"
status: Accepted (2026-12-04)
date: 2026-12-04
tags: [docs, generated, drift, cluster-toml, topology, dx]
tracking-bead: cloister-ca2582
relates_to:
  - 0074-the-graph-is-derived-cluster-toml-holds-intent.md
  - 0075-one-graph.md
  - 0077-cli-is-declared-in-capnp.md
---

# ADR-0087: A page that restates a declaration is rendered from it

## Status

Accepted (2026-12-04), on the owner's direction that whatever is coupled be
accounted for and designed for. The topology page is the first slice. Each
other copy listed under *Not done* is a slice of its own.

## Context

Several reference pages restate, by hand, facts that are declared somewhere
else. Nothing renders them and nothing checks them, so they drift. The topology
page, `docs/reference/bundle-topology.md`, shows how far:

- It said "This page is the source of truth" for the bundles `cluster.toml`
  declares. It listed four. `cluster.toml` declares five: `notme-proxy` was
  missing.
- It said `notme-identity` and `mache` are reached over a unix socket through
  a service binding. `cluster.toml` gives each a TCP port, and
  `cloister cluster graph` carries both edges over HTTP.
- Its Durable Object table keyed the credential vault by cluster. The code keys
  it by bundle (`idFromName(bundleIdName)`, ADR-0021), as `docs/ARCHITECTURE.md`
  already said. Two hand copies disagreed, and one was wrong.
- `docs/deployment/cluster-in-a-pod.md` copied the page's bundle kinds and
  tiers again, as "all four default bundles".

The page was written to stop drift. Four files had disagreed about the
topology (`cloister-9d602f`), and it became the one they linked to instead. A
page written by hand agrees with the declaration until the declaration
changes.

Two decisions already cover this. ADR-0074 says what the source is:
`cluster.toml` holds the bundles and the connections, and the graph is read
from it. ADR-0077 shows how a page follows a declaration: `docs/reference/cli.md`
is generated from `cli/surface.mjs`, and a drift gate in `task lint` fails
while the committed page differs. `docs/adr/INDEX.md` is generated from each
ADR's frontmatter the same way.

## Decision

### 1. A declared fact is shown by rendering it, or by linking to it

A page that shows a fact declared somewhere else does one of two things. It
renders the fact from the declaration, with a drift gate in `task lint` that
fails while the committed page differs. Or it links to the declaration. It does
not restate the fact by hand, and it never calls itself the source of a fact
it restates.

*Amended 2026-12-30:* a table may say of each declared thing what no declaration
does, such as what it is for. That is written by hand, and a test in `task lint`
holds its rows to the declaration: one for each thing, and none for anything
else.

Prose that states no declared fact stays prose: why a rule exists, what is not
a bundle, what a new bundle must state before it joins. A generator may carry
that prose, as `gen/cli-docs.mjs` does.

### 2. The topology page is rendered from cluster.toml

`gen/topology-docs.mjs` writes `docs/reference/bundle-topology.md` from
`cluster.toml`. It reads the file through the parser and the graph the CLI
uses, and writes:

- each bundle's tier, kind, ports and description, as the parser reads them;
- what each kind is and what a tier means, in the words of the schema's doc
  annotations. It reads them from `schema/cluster.toml.schema.json`, which is
  generated from `manifest/cluster.capnp`, so a kind the schema gains is
  listed without a change to the generator;
- each hypervisor-tier bundle's `hypervisorRationale`;
- where each bundle runs, in each environment `cluster.toml` names. A bundle
  with a placement row for that environment shows the row in full. A bundle
  with no placement rows shows the placement `placementFor` reads for it;
- for each environment a connection targets, exactly what
  `cloister cluster graph --env <env>` prints.

`task topology:docs` writes the page. `task topology:docs:check` is part of
`task lint` and fails while the committed page differs. A test holds the
committed page to the render of this repository's `cluster.toml`. The check
runs every time, because its inputs are most of `cli/lib`, and a hand list of
its sources would be one more copy.

### 3. What the page held that cluster.toml does not declare goes where it is true

- The Durable Object table moves into `docs/ARCHITECTURE.md`'s runtime model,
  beside the paragraph that already gave each class's keying. The vault's row
  now says what the code does. The header of `src/vault-store.ts`, which still
  called the vault a singleton per cluster, is corrected with it.
- The gateway's description in `cluster.toml` listed three of the four
  Durable Object classes `config.capnp` declares, leaving out
  CredentialVault, and the page renders that description. The hand page had
  listed all four. The description now names no class, and
  `docs/ARCHITECTURE.md` lists them with how each is keyed.
- `docs/deployment/cluster-in-a-pod.md` links to the page for bundle kinds and
  tiers instead of copying them. Its statements that the gateway reaches
  notme-identity, mache and rosary over sockets, through the companion, are
  corrected: since ADR-0075 §14, the gateway reaches a socket fixed in
  `cluster.toml` through a binding whose address compose gives as
  `unix:<path>`.

## Not done: the other copies, each its own slice

Each of these is a hand copy of a fact declared elsewhere, and none is
rendered or checked. All were read on 2026-12-04.

- **CLAUDE.md's rail tables.** The sixteen bundle-isolation invariants are
  declared in `lint/bundle-isolation.mjs`. The rails `task lint` runs are the
  `lint` task's `deps` in `Taskfile.yml`. CLAUDE.md lists both by hand.
  *Done 2026-12-30: the script alone states its invariants. `lint/README.md`
  lists the rails, and `lint/test/readme-rails.test.mjs` holds it to the task:
  each part of `task lint` has a row, and each row names something there is.*
- **`docs/reference/backend-kinds.md`.** It calls itself "the source of truth
  for the enum". The enum is the `Backend.kind` union in
  `manifest/cloister.capnp`.
  *Done 2026-12-30: it names the union, and `lint/test/declared-tables.test.mjs`
  holds its table to it. The union is `manifest/cluster.capnp`'s now (ADR-0031,
  amended the same day).*
- **The recipe READMEs' bundle tables.** Each recipe declares its bundles in
  its own `cluster.toml`. Its README lists them again, with their tiers. Each
  recipe's `cluster.toml` still describes the gateway with the three-class
  list §3 drops from this repository's.
  *Done 2026-12-30: the same test holds each table to its `cluster.toml`, tiers
  included, and no description names a class.*
- **`docs/ARCHITECTURE.md`'s Durable Object table.** It names, by hand, the
  four classes `config.capnp` declares in `durableObjectNamespaces`. §3 moved
  the table there.
  *Done 2026-12-30: the same test holds it.*
- **The tenant pages' binding and address rows** (`docs/tenants/*.md`).
  `lint:tenant-docs` checks that each tenant has a page, not what the page
  says.
  *Done 2026-12-30: a page names the two bindings its input declares, and links
  to `cluster.toml` for them. It states no address.*
- **GETTING-STARTED's "Where Path B reaches each peer".** It restates the
  host addresses that `dev/serve-local.mjs` declares.
  *Done 2026-12-30: `task serve:local` prints each as it starts, and the guide
  says so.*
- **`wrangler.toml`'s URL vars** state the same host ports as
  `dev/serve-local.mjs`, and nothing ties the two (ADR-0075 §14, *Not done*).
  *Done 2026-12-30: `dev/test/serve-local.test.mjs` holds each port to the one a
  run on this host reaches the peer at.*
- **`dev/integration-test.sh`'s list of compose services.** It waits for four
  named containers. `cluster.toml` declares five bundles, and the script does
  not wait for `notme-proxy`. The services are in the compose file
  `cloister cluster generate` writes.
  *Done 2026-12-21: it asks compose which services that file runs, and
  waits for each. Gone 2026-12-27: `dev/compose-serves.mjs` starts the cluster,
  and reads the services from that file.*

Each slice does what §1 says: it renders its copy from the declaration, with a
drift gate, or replaces the copy with a link.

## Consequences

- Editing `cluster.toml` without regenerating the page fails `task lint`, and
  the failure names `task topology:docs` as the fix. The page cannot list a
  bundle `cluster.toml` does not declare, or miss one it does.
- The page shows what the CLI computes. A change to how the graph words an edge
  shows up as a page diff in the same change, as a change to `cli/surface.mjs`
  does in `cli.md`.
- The page describes the default cluster only. A recipe's bundles are still in
  its README's hand table until that slice lands.

## Alternatives considered

- **Keep the page hand-written, and add a rail that compares its tables with
  `cluster.toml`.** That checks a copy instead of removing it, and the rail
  would have to parse the page's markdown. Rendering is simpler, and it
  covers everything the page shows.
- **Inject generated tables between markers in a hand-written page**, as
  terraform-docs does between `<!-- BEGIN_TF_DOCS -->` and
  `<!-- END_TF_DOCS -->`. That keeps the prose easy to edit, but it is a
  second mechanism. This repository's generated pages (`cli.md`, `INDEX.md`)
  are generated whole, and this page keeps only a little prose.
- **Make the page a projection that `cloister cluster generate` writes.** That
  command writes what any operator's cluster directory needs
  (`cloister.capnp`, `cluster.compose.yaml`). This page documents this
  repository's default cluster, so it is generated by a script in `gen/`,
  like `cli.md`.

## Amendment 2026-12-09 — the same line for generated files, and the recipes

The last alternative above draws a line: `cloister cluster generate` writes
what any cluster directory needs, and a script in `gen/` writes what only this
repository reads. Two kinds of generated file were on the wrong side of it,
and nothing held either.

- **`src/generated/cluster.ts`.** `cloister cluster generate` wrote it into
  every directory it generated, a scaffold included. Nothing a cluster runs
  reads it: its readers are this repository's rails, tests and dev launcher
  (which since 2026-12-31 reads `cluster.toml` itself, ADR-0090 §4).
  `gen/cluster-ts.mjs` writes it now (`task cluster:ts`), and
  `task cluster:ts:check-drift` is part of `task lint`. The command writes
  canonical `cluster.toml`, `cloister.capnp` and `cluster.compose.yaml`, and
  nothing under `src/`. `task cluster:toml` stays an alias for the command,
  as every operator task is (`cli/test/cli-boundary.test.mjs`), so an edit to
  this repository's `cluster.toml` is followed by
  `task cluster:toml cluster:ts`.
- **Each recipe's generated files.** A recipe is a cluster directory:
  `cloister init` copies it into a scaffold, and the scaffold runs the
  compose file it was given. Nothing held a recipe's `cluster.compose.yaml`
  or `cloister.capnp` to its `cluster.toml`. `task recipes:compose`
  regenerated one recipe's compose file when asked, by a second path:
  `emit-compose.mjs`'s script entry, which rendered it with this repository's
  `cluster.lock.toml`, and read a lockfile it could not parse as one with no
  pins. `gen/recipes.mjs` now writes each recipe's three files with the
  function `cloister cluster generate` uses, from the recipe's own files: no
  setting of the machine that renders them (`CLOISTER_DO_BIND`) reaches what
  a recipe ships. `task recipes:check` is part of `task lint`. A recipe is a
  directory with a `cluster.toml`, and `task recipes:generate` writes the
  rest, so a new recipe starts from its `cluster.toml` alone.
- The script entries of `emit-compose.mjs` and `toml-to-cluster.mjs`, which
  only `recipes:compose` and tests ran, are removed. Each file has one
  writer.

Regenerating the recipes changed only the order of keys in each
`cluster.toml`. Each recipe's `cloister.capnp` and `cluster.compose.yaml`
already matched the render.

## Amendment 2026-12-09 — `cluster up` starts only what cluster.toml renders

The amendment above holds each committed render in this repository to its
declaration: `task lint` fails when one has drifted. A cluster directory runs
no `task lint`. Its `cluster.compose.yaml` was generated once, by
`cloister init` or `cloister cluster generate`, and `cloister cluster up`
started whatever the file said: one written before an edit to `cluster.toml`,
before `cluster resolve` moved a pin in `cluster.lock.toml`, or edited by hand.
Only `up --locked` compared it with the declaration, and only each service's
image.

- `cloister cluster up` without `--env` refuses, before it asks the engine
  anything, a `cluster.compose.yaml` that is not what `cloister cluster
  generate` would write now from `cluster.toml`, `cluster.lock.toml` and this
  machine's `CLOISTER_DO_BIND`. It renders the file through
  `generatedCompose` (`cli/lib/cluster/emit-compose.mjs`), the function
  `generate` writes it with, so the two cannot disagree about what a
  declaration renders, and it compares the whole file. The refusal names
  `cloister cluster generate --dir <dir>`, which writes it.
- `up` does not regenerate the file. `generate` also rewrites `cluster.toml`
  in canonical form, which drops its comments, and starting a cluster is no
  reason to rewrite the operator's file. Only the compose file is compared:
  it is what compose starts. *Amended 2026-12-31:* `gateway/` is compared too,
  by `up` and by whatever else starts a gateway from it
  ([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md) §4).
- `CLOISTER_DO_BIND` is part of what `generate` renders: a bundle's declared
  state is kept in a directory under it, or in a named volume when it is
  unset. A file generated under one setting is refused on a machine with
  another, and when a bundle declares state the refusal says which setting
  this machine has.
- What `--locked` refused of a compose file, the lock out of date with the
  declaration, is now refused on every run, and `--locked` keeps its digest
  rule alone (ADR-0083 §5, amended the same day).
- A lock that does not parse is refused by name. It is never read as a lock
  with no pins, here or in `generate`.
- `task cluster:emit` and `task cluster:toml` run the command every time.
  Each skipped it while its `sources:` were unchanged, and no `sources:` list
  names `CLOISTER_DO_BIND`, the directories the render looks up under it, or
  an output edited by hand, so `task cluster:up`, which generates first, could
  start a file the declaration no longer renders. The command writes only a
  file whose content changed.

`cli/test/cluster/compose-up.test.mjs` refuses each way a file stops being the
render (an edited `cluster.toml`, a moved pin, a hand edit, another
`CLOISTER_DO_BIND`, no `cluster.toml`, one that does not parse) and holds
that the engine was asked nothing. `cli/test/cluster/locked.test.mjs` refuses
a locked run whose lock moved. `dev/compose-up-images.mjs`, in the
compose-hold CI job, refuses an edited `cluster.toml` against a real engine
and leaves the running containers alone. This repository's
`task cluster:up` generates first, and a scaffold's `task up` delegates to
`cloister cluster up`, so it is refused the same way.
