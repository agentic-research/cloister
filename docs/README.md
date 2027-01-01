# docs/

Orientation map for everything under `docs/`. The repo's top-level
docs are [`README.md`](../README.md) (project intro + quickstart),
[`GETTING-STARTED.md`](../GETTING-STARTED.md) (operator setup),
[`CHANGELOG.md`](../CHANGELOG.md), [`CLAUDE.md`](../CLAUDE.md) (AI
session memory), and [`AGENTS.md`](../AGENTS.md) (agent dispatch).

Everything under `docs/` is one of these kinds:

| Subdir | What lives there |
|---|---|
| [`adr/`](adr/) | Numbered architectural decisions — the *why* behind every substrate choice. Range + per-ADR *design* status are canonical in the generated [`adr/INDEX.md`](adr/INDEX.md) (from each ADR's frontmatter; don't restate counts here — they rot); *implementation* status lives in each ADR's tracking bead + git. Start with ADR-0001 → ADR-0002 → ADR-0007 (Interlace) → ADR-0011 (hypervisor/bundle boundary) for the core mental model. |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | The substrate description — *what* runs and how it composes. Read after the README + ADR-0011. |
| [`RUNNING.md`](RUNNING.md) | Running a harness confined: what it may reach, what you need first, and what to do when it fails. |
| [`plan-checker.md`](plan-checker.md) | Checking a Terraform plan against a `cluster.toml`, with one file and Node. |
| [`security/`](security/) | `threat-model.md`, the contract: each claim, and what holds it. `load-bearing-claims.md`, the short version. `adversarial-cycles/` records red-team findings. |
| [`perf/`](perf/) | Benchmark reports for the load-bearing perf claims (lease pipeline, dispatch, TrustStore contention, disclosure endpoint, cold start). |
| [`deployment/`](deployment/) | Operator runbooks: cluster-in-a-pod, off-platform peers, secure ART tool operation, and a harness's credential in the vault. |
| [`integration/`](integration/) | Wiring at both ends: `mcp-client.md` (how external MCP clients connect to cloister) and `authoring-server-json.md` (how MCP server authors describe a server so cloister can consume it). |
| [`reference/`](reference/) | One page for each thing you look up: the `cloister` command (`cli.md`), the `cluster.toml` schema and where configuration comes from (`cluster-toml-schema.md`, `config-sources.md`), backend kinds, the bundle topology, tenancy (who may reach a tenant), confinement (what a confined harness, tool or pod may *touch*), the capability lattice, and `task-done.md` (the pre-PR feature-readiness gate). |
| [`mcp-seps/`](mcp-seps/) | Internal SEP drafts about the upstream MCP spec. **Not** submissions in flight — design notes for cloister's own framing. |
| [`research/`](research/) | Design notes + surveys that inform decisions but aren't themselves decisions. |
| [`tenants/`](tenants/) | A page for each MCP server whose tools the gateway lists, and for each surface it serves at paths of its own. `lint:tenant-docs` holds them to the declaration. |
| [`glossary.md`](glossary.md) | Canonical definitions for terms that get conflated across cloister + sibling repos (e.g. `leyline` vs `leyline-sign`). Add an entry when a name has shown up in more than one place with a different meaning. |
| [`plans/`](plans/), [`proposals/`](proposals/), [`superpowers/`](superpowers/) | Working documents: plans, proposals, design specs and notes, each with a date or a status of its own. What was decided is in an ADR. |
| [`cross-repo-audit.md`](cross-repo-audit.md) | A dated record of the surfaces cloister shares with its sibling repositories. Nothing keeps it current. |
| [`archive/`](archive/) | Frozen, dated, one-off docs kept for provenance — **not** current truth (old launch checklists, reality-check audits, resume prompts, speculative drafts). See [`archive/README.md`](archive/README.md). |

## If you're trying to...

| Goal | Start here |
|---|---|
| Run cloister locally | [`../GETTING-STARTED.md`](../GETTING-STARTED.md) |
| Understand the substrate model | [`ARCHITECTURE.md`](ARCHITECTURE.md), then [`adr/0011-hypervisor-bundle-boundary.md`](adr/0011-hypervisor-bundle-boundary.md) |
| Verify a security claim | [`security/threat-model.md`](security/threat-model.md) → trace to the test + bead it cites |
| See what red-team review found | [`security/adversarial-cycles/`](security/adversarial-cycles/) |
| Add a new MCP tool family | [`reference/backend-kinds.md`](reference/backend-kinds.md), then declare its backend in `cluster.toml` |
| Add a new ADR | next-free number + per-ADR status are canonical in the generated [`adr/INDEX.md`](adr/INDEX.md) — check there for the number; copy any `00*.md` for the shape. |
| Wire a client to `/mcp` | [`integration/mcp-client.md`](integration/mcp-client.md) |
| Make your MCP server consumable by cloister | [`integration/authoring-server-json.md`](integration/authoring-server-json.md) |
| Operate cloister in a cluster topology | [`deployment/cluster-in-a-pod.md`](deployment/cluster-in-a-pod.md) |
| Run a service of your `cluster.toml` on Cloud Run | [`deployment/cloud-run.md`](deployment/cloud-run.md) |
| Run ART tools securely through cloister | [`deployment/secure-art-tools.md`](deployment/secure-art-tools.md) |
| Run your harness (Claude Code / Codex) kernel-confined | [`RUNNING.md`](RUNNING.md) → `cloister run --harness claude-code --repo <abs>` |
| Understand what a confined harness / tool / pod may touch | [`reference/confinement-model.md`](reference/confinement-model.md) |
| Check a Terraform plan | [`plan-checker.md`](plan-checker.md) |

## Conventions

- **ADRs are append-only** — never delete or renumber. A status changes, in the
  ADR's frontmatter alone, but the file stays. The change that first builds a
  proposed decision marks it `Accepted`.
- **Threat model is the contract** — load-bearing security claims live
  there with a status, a test pointer, and a bead. If something is
  "secure," it's in `threat-model.md`. If it's not in there, it's not
  defended.
- **Adversarial-cycle reports are dated** — `YYYY-MM-DD.md` under
  `security/adversarial-cycles/`. One per cycle (specialists + synthesis-
  lead per ADR-0020).
- **Bead IDs are the work-tracking glue** — `cloister-XXXXXX` slugs in
  doc headers, ADR `relates_to:` frontmatter, and threat-model rows
  let you walk from "this is documented" → "this is being worked on" →
  "this is shipped."
