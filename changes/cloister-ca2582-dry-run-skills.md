### 2026-12 — A dry run reads the declaration, and one function reads a skill's state

- **`cloister run --dry-run` says what the run would do**
  ([ADR-0061](docs/adr/0061-skills-declared-and-verified.md), amended
  2026-12-20, `cloister-ca2582`). It read no declaration, so it printed the
  same boundary whatever was asked: a harness nobody had named as
  "(declared default)", a harness no target declares with exit 0, and the
  kernel's denials for a run with `--no-sandbox`, which confines nothing. It
  now reads `cluster.toml` with the function a run reads it with
  (`describeRun`, `cli/lib/harness/launch.mjs`), and prints the harness that
  resolves, the state directory a run grants read-write, and the state of
  each declared skill.
- **It refuses what a run refuses of the command and the declaration**, with
  exit 2: a file the parser refuses, a harness no target declares, a target
  whose service is not declared, `--audit` for a target that declares no audit
  mode, a relative `--harness-bin`. What it finds on the machine it reports,
  and exits 0: with a declared skill ABSENT, CHANGED or UNREADABLE it says a
  run refuses to start, where before the run was the first to say so.
  `cloister skills list` is the command that exits 1 on those states.
- **One function reads the state of a declared skill** (`readSkills`,
  `cli/lib/harness/skills.mjs`). A run, its dry run and `cloister skills` each
  classified skills or said nothing of them; they now ask the one function.
  Which states refuse a run is stated once beside it (`skillRefusal`), and a
  test holds a run to refusing exactly those, in its words.
- **A skill that cannot be read is a state, UNREADABLE.** A link to nothing
  inside a skill, which an editor leaves beside an open file, ended a run and
  `cloister skills` alike with the filesystem's error and no skill named, and
  a pipe in one was a read that did not return. A skill is directories and
  files: anything else in it is named with its path and the reason, a pipe or
  a device before it is opened, and a link back to a directory that holds it
  at the link. A run refuses a declared one by name, `skills list` exits 1 on
  it, and `skills pin` pins the other skills and names it. A link to a device
  that read as empty (`/dev/null`) was digested as an empty file and is now
  UNREADABLE; every other skill's digest is unchanged.
- **`cloister skills list` and `pin` read the directory a run reads.** They
  read `~/.claude/skills` whatever harness the cluster declared. The default
  is now the state directory of the harness a run launches by default, as its
  `[[gateway.harnessTargets]]` row declares it; `--harness <name>` reads
  another declared harness's, and `--state-dir` still names any directory. A
  cluster that declares no harness is refused unless `--state-dir` is given.
- **`lint:harness-target-literals` reads the two commands**, the doors to the
  harness path, which it had not.
