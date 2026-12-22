---
title: "ADR-0061: Skills are declared and digest-verified, not discovered"
status: Accepted (2026-07-30)
date: 2026-07-30
tags: [skills, delivery, confinement, attestation, schema]
relates_to:
  - 0043-delivery-plane-skills-agents-tools.md
  - 0042-turnkey-harness-dev-run.md
  - 0026-tool-composition-model.md
---

# ADR-0061 — Skills are declared and digest-verified, not discovered

Amended 2026-12-20, below: one function reads the state of a declared skill,
and a run, its dry run and `cloister skills` ask it. A skill that cannot be
read is a state, which a run refuses by name. Amended 2026-12-22, below: a
confined harness is never given the variable that moves its state, and a run
refuses when the operator's environment sets it.

## Amendment 2026-12-20 — one reader of a skill's state, and a dry run that reads the declaration

**Three commands said what state a declared skill was in, and two of them
could differ from the run.** The Decision below has a run verify each
declared skill before it mints anything. Two more commands tell an operator
about skills before a run does:

- **`cloister run --dry-run` read no declaration.** It printed the same
  boundary whatever was asked: a harness nobody had named, as
  "(declared default)"; a harness no target declares, with exit 0; the
  kernel's denials for a run with `--no-sandbox`, which confines nothing. It
  said nothing of the state directory a run grants read-write, and nothing of
  the declared skills. So a dry run printed a boundary and exited 0, and the
  run it described refused to start for a skill that was not there.
- **`cloister skills list` and `pin` kept a second classification**, and
  read `~/.claude/skills` whatever harness the cluster declared. For any other
  harness they surveyed a directory no run of it reads.
- **A skill that could not be read was nobody's case.** A link to nothing
  inside a skill, which an editor leaves beside a file while it is open, ended
  a run with the filesystem's error and no skill named. It ended
  `cloister skills list` and `pin` the same way, listing nothing, whichever
  skill it was in, declared or not. A pipe in one was a read that did not
  return.

### Decision

**One function reads the state of each declared skill: `readSkills`
(`cli/lib/harness/skills.mjs`).** A declared skill is `pinned`, `unpinned`,
`CHANGED`, `UNREADABLE` or `ABSENT`, and the function also names the skills in
the directory that no row declares. A run, the dry run and `cloister skills`
ask it. Which states refuse a run is stated once, beside it (`skillRefusal`):
`CHANGED`, `UNREADABLE` and `ABSENT`. A run throws what that function returns,
`cloister skills list` exits 1 when it returns anything, and the dry run
reports the state and says a run refuses to start.

**A skill is directories and files, and the reader answers for anything else
a directory can hold.** The digest follows links, as it did: it is of the
bytes each path leads to. A skill with something in it that has no such bytes
is `UNREADABLE`, with the path and the reason: a link to nothing, a file the
user cannot open, a pipe or a device, which is refused before it is opened,
and a link back to a directory that holds it, which is known at the link by
the directory's device and inode, as `find -L` and fts(3) know a loop. It has
no digest, so nothing is held to its pin and `cloister skills pin` pins the
other skills and names it. An undeclared skill that cannot be read says so on
its row in `cloister skills list` and changes no exit code: a run verifies the
skills that are declared. One digest changes: a link to a device that read as
empty (`/dev/null`) was digested as an empty file, and is `UNREADABLE` now.

**One function gives the directory: `harnessStateDir`
(`cli/lib/harness/targets.mjs`)**, the `stateDir` the target declares, under
the home directory, with `skills` inside it. `cloister skills` takes its
default from the harness a run launches by default. `--harness` names another
declared harness and `--state-dir` any directory. A cluster that declares no
harness names no directory, and the command says so instead of reading one
provider's.

**The dry run reads the declaration with the function a run reads it with**
(`describeRun`, `cli/lib/harness/launch.mjs`). So it refuses what a run
refuses of the command and of `cluster.toml`, in the same words and with exit
2: a file the parser refuses, a harness no target declares, a target whose
service is not declared, `--audit` for a target that declares no audit mode, a
relative `--harness-bin`. For a run with `--no-sandbox` it says what that run
does: cloister and its shim start, no harness is launched, nothing is held, and
no skill is verified, since a run verifies skills only when it starts the
harness.

**What the dry run finds on the machine it reports, and exits 0.** It checks
none of the other things a run needs of the machine (`.env.local`, a key, the
confinement helper, the harness's executable), so its exit code never said
that a run would start, and it does not start saying so for skills alone.
`cloister skills list` is the command whose exit code says whether the skills
are as declared. `cloister install` runs the dry run as its check of the
installed command, on a machine that may hold no skill yet.

### What holds it

- `cli/test/harness/skills-delivery.test.mjs`: the five states, a directory
  that is not there, a skill behind a link, each thing that makes a skill
  `UNREADABLE` (a pipe and a loop of links in a process of their own, so a
  reader that opened one fails the test and does not hang the run), and that a
  run refuses exactly the states `skillRefusal` names, in its words.
- `cli/test/harness/describe-run.test.mjs`: the description refuses what
  `resolvePlan` refuses of the declaration, word for word, and names the state
  directory `resolvePlan` grants.
- `cli/test/harness/cli-run.test.mjs`: what the dry run prints for each state
  and for `--no-sandbox`, its exit codes, and that it gives each declared
  skill the state `cloister skills list` gives it.
- `cli/test/harness/cli-skills.test.mjs`: the directory follows the declared
  harness, whatever a harness usually calls it, and what `list` and `pin` do
  with a skill that cannot be read, declared or not.
- `lint:harness-target-literals` now reads the two commands.

### What this leaves

- A target's `stateDirEnv` names the variable a harness reads to move its
  state directory. Nothing reads it: a run grants and verifies the declared
  `stateDir` whatever that variable holds in the operator's environment, and
  hands the variable on. Whether a run sets it, strips it or follows it needs
  a harness to try it against. *Amended 2026-12-22: a run refuses it, and the
  harness is never given it (below).*
- The checkout's `cluster.toml` declares a skill, so a run on a machine that
  does not hold it refuses, as the Decision below says it must. The dry run
  now says so before the run does.
- A skill is read whole, however large it is and by however many paths its
  links reach the same files. Nothing bounds that but the directory.

## Amendment 2026-12-22 — the state a run verifies is the state its harness reads (`cloister-ca2582`)

A run grants the declared state directory and verifies its skills, and handed
the harness the operator's `stateDirEnv`, which points the harness at another
directory: one the run neither granted nor verified. A confined harness's
environment now holds only what its run's policy names (ADR-0064, amended
2026-12-22), and the policy never names this variable, so the harness keeps
its state in the directory its target declares.

A run and its dry run refuse, in the same words, when the operator's
environment sets the variable to anything but the empty string. The refusal
names the directory the run grants, not the value, and says how to run
without the variable (`env -u`). A run that left it set and ran would read
skills from one directory while the operator's own runs of the harness read
another, and the operator would not be told. `loadHarnessConfig` refuses a
declaration that keeps or sets it. Nothing follows the variable instead: the
directory a run grants is the one the declaration names, so what a run
verifies is what the declaration says, wherever the operator's shell points.
`cli/test/harness/describe-run.test.mjs` holds the refusal, the same from a
run and its dry run, and an empty value admitted.

## Context

`cloister run` confines a harness, and confinement is inherited by everything it
execs. Measured three levels deep, across a language boundary:

```
[d0] sh        granted repo:      REPO-FILE
[d1] sh child  ungranted sibling: Operation not permitted
[d2] python    ~/.ssh:            Operation not permitted
[d2] python    egress:            PermissionError [Errno 1]
```

So a skill's bash spawning python spawning a network call is already bounded. A
`skills.sh` that pulls from the internet fails before a packet leaves.

What is NOT bounded is **which skills ran**. They arrive by filesystem:
`stateDir = ".claude"` is granted rw and `~/.claude/skills` sits under it. So
"run an arbitrary skill" today means "whatever happens to be in that directory"
— unpinned, unverified, unrecorded. And because the directory is writable, a
skill can write other skills.

Confinement answers *how much damage*. It does not answer *what ran*, and that
second question is the one an operator has to answer to a colleague.

## The constraint, measured

The obvious fix — grant the state dir rw and the skills subdirectory read-only —
does not work. nono's grants are a **union, not an intersection**:

```
nono run -a <state> -r <state>/skills -- sh -c 'echo y > <state>/skills/w2.txt'
→ WROTE — the read grant did NOT narrow the rw parent
```

and `deny` is a full deny rather than a write-deny. **A read-only subtree inside
a writable tree is not expressible in the current manifest.** Any design that
assumes otherwise is building on something that does not hold.

## Decision

**Skills are DECLARED in the manifest and DIGEST-VERIFIED before the run mints
anything.** A `[[gateway.skills]]` entry names a skill, its source path, and its
expected digest. `resolvePlan` verifies every declared skill and refuses the run
on mismatch — the same fail-before-side-effects ordering every other
precondition already follows (`cloister-eb27ae`).

The run then emits a **load receipt** naming each verified skill and digest, so
what loaded is recorded rather than inferred.

### What this does and does not give you

- **Does**: you know exactly which skills were present, by digest, before the
  harness started. A substituted or edited skill fails the run.
- **Does NOT**: prevent tampering *during* the run. The directory stays
  writable, because the constraint above says it must. A skill that rewrites a
  peer mid-run is detected on the NEXT run, not blocked in this one.

Stating that boundary plainly is the point. "Verified at load" is a real and
useful property; "immutable while running" is a different one we cannot honestly
claim with this substrate.

## Alternatives

**Move skills outside the state dir** and point the harness at them. Cleanest,
and it would give genuine read-only. Rejected *for now* only because it requires
the harness to support a skills path independent of its config dir, which is
unverified for Claude Code — if skills load only from `$CLAUDE_CONFIG_DIR/skills`
it collapses into the next option. Worth revisiting the moment someone checks.

**cloister owns the whole config dir** (`CLAUDE_CONFIG_DIR` → a cloister-owned
path). Strongest isolation, and it would make skills read-only by construction.
Rejected now because the harness loses the user's settings and auth, and
audit-mode auth is already unavailable under confinement (`cloister-72f540`) —
compounding two auth problems to solve one delivery problem is the wrong trade.

**Do nothing and rely on confinement.** Rejected: confinement bounds damage, and
the question a colleague actually asks is "what ran?". An unanswerable question
is not made safe by a small blast radius.

## Consequences

- A skill must be declared to be trusted. An undeclared skill in the directory
  is reported, not silently honoured.
- Adding a skill is a manifest edit plus a digest — deliberately the same shape
  as adding an input (ADR-0026), because it is the same kind of act: admitting
  third-party content to a trust boundary.
- The receipt makes a run's skill set auditable after the fact, which is what
  ADR-0043 promised and did not yet deliver.
