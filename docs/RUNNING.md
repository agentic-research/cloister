# Running a harness in cloister

`cloister run` executes a coding harness confined to the repositories you name.
Everything else — other repos, `~/.ssh`, the network — is denied by the kernel.

This page is written to be followed. Where a step has not been verified
end-to-end, it says so rather than implying it has.

---

## What you get

```
cloister run --harness claude-code --repo /abs/path/to/repo
```

| | |
|---|---|
| the repos you name | read + write |
| `TMPDIR` | a directory of the run's own, beneath the system's temporary directory, removed when the harness ends |
| this cloister checkout, and each companion Worker's directory | reached by no grant, and refused as a `--repo` |
| every other repo | `EPERM` |
| `~/.ssh`, `~/.aws`, `~/.config/gcloud`, shell history, `~/.npmrc` | `EPERM` |
| outbound network | `PermissionError [Errno 1]` — denied before a packet leaves |
| `127.0.0.1` → cloister | reachable; the only egress, which is what makes cloister the route tools arrive by |

Confinement is **inherited by descendants**. Verified three levels deep across a
language boundary — a shell spawning a shell spawning python:

```
[d0] sh      granted repo:      REPO-FILE
[d1] sh      ungranted sibling: Operation not permitted
[d2] python  ~/.ssh:            Operation not permitted
[d2] python  egress:            PermissionError [Errno 1]
```

So a skill's bash spawning python spawning `curl` is bounded by the same policy.
A `skills.sh` that pulls from the internet simply fails.

Multiple repos: `--repo` repeats. The first is the primary and becomes the
harness's working directory.

```
cloister run --harness claude-code --repo /abs/api --repo /abs/shared
```

The repos you name are ones the agent works on, never the cloister checkout
that serves the run. That checkout holds the vault's key (`.env.local`), the
gateway's stored state (`.wrangler/`) and the gateway's code, which
`wrangler dev` reloads when it changes, so a `--repo` that is the
checkout, lies inside it or holds it is refused, and a run refuses to start
when anything else it grants reaches the checkout or a companion Worker's
directory ([ADR-0042](adr/0042-turnkey-harness-dev-run.md), amended
2026-12-21). To have an agent work on cloister itself, give it a checkout of
its own:

```sh
git worktree add ~/src/cloister-work
cloister run --harness claude-code --repo ~/src/cloister-work
```

---

## Getting `cloister` on your PATH

`cloister` is not on your PATH until you put it there. `which cloister` returning
nothing is the expected starting state, not a broken install.

Before the first source install, provide a Node.js release that `engines.node`
in `package.json` admits (the install refuses another, and names the range),
Rust, and Task.
You do not need to install pnpm separately; Cloister uses the version pinned by
the repository.

```sh
cd /path/to/cloister
task install                 # dependencies, CLI symlink, compatibility runtime
cloister --help
```

Override the destination with `CLOISTER_BIN_DIR` if `~/.local/bin` is not on your
PATH. `task uninstall` delegates to the CLI, removes the link, and refuses if
the target is not a symlink into this checkout.

Task is the one bootstrap command because a new user does not have `cloister`
yet. It delegates to `node bin/cloister.mjs install`; the CLI owns the actual
install. The symlink points into the checkout, so it follows the branch you are
on. Re-run `task install` if you move the checkout.

Without installing, every command below works as `node bin/cloister.mjs …` from
the repo root.

**You run `cloister` from anywhere** — it is `--repo` that says which tree the
harness is confined to, not your working directory. That is the whole point:

```sh
cd ~/anywhere
cloister run --harness claude-code --repo ~/github/art/ley-line-open
```

---

## Prerequisites

**1. An API key — not your subscription.**

```sh
export ANTHROPIC_API_KEY=sk-ant-…
```

This is the one thing most likely to surprise you, and it is **by construction,
not an oversight**. Claude Code authenticates a Max/Pro subscription through the
macOS Keychain, and a confined process cannot reach the Keychain:

- granting the keychain *file* changes nothing — access is mediated by
  `securityd` over mach/XPC, not by reading the file;
- nono exposes no mach/XPC grant;
- `deny_keychains_macos` is in nono's **default** profile, inherited by every
  agent profile it ships.

Two independent lines of reasoning land in the same place: Anthropic's seat
token is harness-bound by policy, and the sandbox denies keychains by design.

With a key set, cloister uses the **custody lane**: the key goes to the run's
gateway, whose vault puts it in each call to the provider, and never enters the
harness's environment. Without one,
the run launches and the harness reports *"Not logged in"* — cloister warns
about this before minting anything.

**2. One-time bootstrap.**

```sh
cloister dev bootstrap      # writes .env.local (gitignored) with the vault key
```

`cloister run` checks for `.env.local` **before minting**, so a missing
bootstrap fails with a named error and leaves nothing behind. That ordering is
deliberate: minting is the security-relevant step, and a half-bootstrapped tree
with a stray credential is worse than a clean refusal.

It checks the gateway's declaration there too. The gateway a run starts serves
`gateway/gateway.json`, which `cloister cluster generate` writes from
`cluster.toml`. After an edit that changes what the gateway serves, a run
refuses until you have run that command, and names it.

This is a prerequisite for **`cloister run` only**. `task lint`, `task test` and
`task verify` do not need it and must never need it — a gate that required a
local credential to run would be a gate contributors could not run.

**3. Ports 8787 and 8799 free**, and 8810 and up, one for each companion
Worker the run starts. A run starts only while nothing else holds one of them,
and `--shim-port` gives the shim another than 8799
([The ports a run serves at](#the-ports-a-run-serves-at)).

**4. Companion Workers (optional).** A run may declare service bindings to other
Workers — cloister's own `wrangler.toml` binds `env.NOTME` to `notme-bot`. A
service binding only connects to another `wrangler dev` running locally, so
without one the run prints:

```
env.NOTME (notme-bot)   Worker   local [not connected]
```

That reads as a broken binding; it means nothing local is running that Worker.
Point cloister at the checkout and the run starts it for you:

```sh
export CLOISTER_WORKER_DIR_NOTME_BOT=~/src/notme/worker
```

The env-var name derives from the service name
(`CLOISTER_WORKER_DIR_<SERVICE>`, uppercased, non-alphanumerics to `_`), and the
SET of companions comes from the `[[services]]` entries wrangler.toml already
declares — adding a binding needs no second list. Only the machine-specific
*path* is an env knob, deliberately: ADR-0026 bans committed local paths because
they silently win over the declared `ref`.

The run starts a companion with the wrangler installed for its checkout, found
as Node finds a package from that directory, so install the checkout's
dependencies first: a checkout with no wrangler installed is reported
`[not connected]` and not started. The run names that wrangler the config the
directory holds, the first of `wrangler.json`, `wrangler.jsonc` and
`wrangler.toml` there, so it reads none from a directory above: a directory
that holds none is reported `[not connected]` and not started too (ADR-0042,
amended 2026-12-24). notme's `worker` directory ships only
`wrangler.toml.example`, so a run starts notme's Worker once a
`wrangler.toml` is written there. A companion listens on `127.0.0.1` alone, and
so does its debugger, whatever address the `[dev]` of its config names
(ADR-0078 §5, amended 2026-12-26). Like the gateway's, a companion's
`wrangler dev` is given the environment the run states for it, not your
shell's: what every process of a run keeps (your user, home, shell, path,
terminal, locale and time zone), wrangler's configuration directory,
`SSL_CERT_FILE` and `SSL_CERT_DIR` when you set them, and a temporary
directory and dev registry of the run's own (ADR-0042, amended 2026-12-23).

Unset is not fatal — it costs only the routes that binding serves. For
`cloister run` that is `/identity/*` and the notme-sourced CA bundle; a dev run
uses `DEV_CA_MASTER` as its authority and touches neither. That authority signs
the run's receipts too, through a signer the run serves on the host's loopback
address (ADR-0042, amended 2026-12-23).

**5. The confinement binary.** `task install` builds and packages the
confinement helper. To rebuild it later:

```sh
cloister runtime install
```

---

## Try it without launching anything

```sh
cloister run --harness claude-code --repo /abs/repo --dry-run
```

Prints what a run of that command would be held to, read from the declaration
a run reads: the harness, the workspaces, the harness's state directory and
the run's scratch directory (all read-write), the egress, what is denied, and
the state of each skill `cluster.toml` declares. It mints nothing, writes
nothing, launches nothing.

It refuses what a run refuses of the command and of `cluster.toml`, with exit
2: a harness no `[[gateway.harnessTargets]]` row declares, `--audit` for a
harness that declares no audit mode, a file the parser refuses, a `--repo`
given twice, inside another, or reaching the checkout, and a `--shim-port` that
is another of the run's own ports. It refuses a `gateway/gateway.json` that is
not what `cluster.toml` renders now with exit 1, as a run does. What it finds on
the machine it reports, and exits 0. When a declared skill is ABSENT, CHANGED or
UNREADABLE, or when a directory every confined run is granted reaches the
checkout (a checkout under the system's temporary directory on macOS, say), it
says a run refuses to start; `cloister skills list` is the command that exits
1 on a skill. It checks nothing else a run needs of the machine
(`.env.local`, a key, the confinement helper, the harness's executable and the
install tree a run grants beside it), so a dry run that exits 0 has not shown
that a run starts.

With `--no-sandbox` it says what that run does: cloister and its shim start,
no harness is launched, nothing is held, and no skill is verified.

```sh
cloister run --harness claude-code --repo /abs/repo --setup-only
```

Makes the run's certificate authority, has it issue a certificate, and writes
what the run gives the gateway, then removes what it wrote, without launching.
Both are useful for checking your setup before a demo.

### What a run gives the gateway

`wrangler dev` is named two files, and binds those alone, a later file's value
over an earlier one's: the checkout's `.env.local`, then a file of the run's
own, `gateway.env`. That file holds dev mode and its inputs: `CLOISTER_MODE`,
the dev CA's master and epoch, the vault service your harness uses, the peer the
run's cert names, which that service admits, and the run's mode. It holds the
key too, as the binding that service names (`credentialBinding` in
`cluster.toml`), which is empty in audit mode. The run writes every one of them,
so a value of one in `.env.local` never reaches it. It writes each value as
wrangler reads it, and refuses, before anything is minted, one wrangler would
read as something else, naming the variable and not the value.

Any other vault service's key is `.env.local`'s to give. The vault sends it for a
`/mcp` backend that names the service, whether you declare the backend or an
input brings it
([GETTING-STARTED §12](../GETTING-STARTED.md#12-reference--adding-a-new-mcp-fronted-service),
step 3). Your harness uses such a service through the backend's tools, and by
the vault's own route only where `cluster.toml` admits any peer to it. Where
`.env.local` gives such a service no key, the run names it, and the backend or
input that uses it, before it makes anything, and goes on without those tools.

The file is readable by you alone, in a directory of the run's own beneath
`~/.local/state/cloister/harness-runs/` (`$CLOISTER_STATE_DIR/harness-runs/`
when that is set). A confined run writes the policy its sandbox reads there
too, `policy.json`. No grant of a confined run reaches that directory, and a
`--repo` that holds it is refused.

The checkout holds no `.dev.vars`: no launch reads one, and a `wrangler dev`
started by hand binds one in place of `.env.local`. `task lint` refuses one
(`config:check`), and so does each launch.

### The ports a run serves at

| Port on `127.0.0.1` | What serves there |
|---|---|
| 8787 | cloister, by `wrangler dev` |
| 8799, or what `--shim-port` says | the harness shim |
| 8810 and up | each companion Worker the run starts |

The run, the shim and the harness each reach a server by its port, so what
answers there must be what the run started. A run asks the system whether
something holds one of its ports before it writes anything, and again before
it starts anything. While something does, it starts nothing, and names each
address held and the command that finds what holds it. Each process it starts
is told its port, and ends when it cannot serve there, which ends the run or,
for a companion Worker, costs the routes its binding serves.

A shim port that is cloister's or a companion's is refused.

The shim signs what it forwards with the run's certificates. It takes a request
from any program on the machine that names it by a loopback name, and none that
a web page asked for
([what it forwards](../src/harness-shim/README.md#what-it-forwards)).

### What a run keeps

The harness shim keeps each receipt it verifies on `/mcp`, with what the
receipt commits to, before it relays the answer
([what it keeps](../src/harness-shim/README.md#what-it-keeps)), in a file of
the run's own, `~/.local/state/cloister/harness-receipts/<run id>.jsonl`
(`$CLOISTER_STATE_DIR/harness-receipts/` when that is set). The directory is
readable by you alone, no grant of a confined run reaches it, and a `--repo`
that holds it is refused. The file outlives the run: when the run ends it
says where the receipts are kept and prints the command that checks them, or
removes the file when the shim kept none.

[`cloister receipts verify`](reference/cli.md#cloister-receipts-verify) checks
each receipt again, at any later time, against the key of the run's authority.
The authority ends with the run, so the command the run prints is where that
key stands outside the file. Keep it if you mean to check the file later: each
record holds the key the shim used too, but whoever writes the file writes that.

---

## How a run ends

A run ends when the harness does, with the harness's exit status (128 plus the
signal's number when a signal ended it). It ends with 1 when cloister's router
or the harness shim ends first, or when a process the run starts cannot start.
A companion Worker that ends costs the routes its binding serves, and the run
goes on.

| Signal to `cloister run` | Before the harness starts | While it runs |
|---|---|---|
| SIGTERM, SIGHUP | stops the run | stops the run |
| SIGINT (Ctrl-C), SIGQUIT (`Ctrl-\`) | stops the run | left to the harness, which the terminal sends it to as well |

A run a signal stopped ends by that signal once it has stopped what it
started, which a shell reports as 128 plus its number: 130 for Ctrl-C, 143 for
SIGTERM, 129 for SIGHUP. SIGQUIT, whose default action writes a core, ends it
with 131 instead. A script that runs `cloister run` sees the stop: bash ends a
script whose command Ctrl-C ended. With `--no-sandbox` no harness starts, so
the run goes on until a signal stops it.

However a run ends, it then stops what it started and removes what it wrote.
cloister's router, the shim and each companion Worker run in a process group of
their own, and the run stops the group, so wrangler's workerd goes with it:
SIGTERM, then SIGKILL after five seconds. The harness runs in cloister's own
group, so the run signals the harness alone, and what the harness started is
the harness's to stop. The run removes its own directory, which holds what it
gives the gateway and the sandbox's policy, and its scratch directory once the
harness has ended. A stop while the run's authority is made, or an authority
that cannot be made, leaves none of them. The file its shim keeps receipts in
stays ([above](#what-a-run-keeps)).
Only a cloister killed outright (`kill -9`) leaves them, with its processes
still holding their ports, which the next run refuses to start on.

---

## Skills

Skills reach the harness through the `skills` directory of its state directory,
which a run grants read-write: `~/.claude/skills` for Claude Code, by the
`stateDir` its `[[gateway.harnessTargets]]` row declares. They are **declared
and digest-verified** (ADR-0061), and a run reports what it saw:

```
cloister — skills: 56 UNDECLARED · <root>/.harness-skills.json
```

One line on stdout; the full picture — every skill, its digest, verified vs
undeclared — goes to the receipt file, because a wall of names on every run is
how a real warning becomes scrollback.

```sh
cloister skills list                 # pinned / unpinned / undeclared / CHANGED / UNREADABLE / ABSENT
cloister skills pin                  # prints declarations to paste
cloister skills pin pr-board         # prints only pr-board's declaration
cloister skills pin pr-board --write # writes only that skill's pin into cluster.toml
cloister cluster generate            # refreshes outputs from cluster.toml
```

`cloister skills` reads the directory a run reads: the one of the harness a run
launches by default. `--harness <name>` reads another declared harness's, and
`--state-dir <path>` reads `<path>/skills` whatever is declared. The states it
prints are the ones a run and `cloister run --dry-run` act on, read by one
function.

A run refuses to start on three of them. ABSENT: the skill is declared and not
in the directory. CHANGED: its bytes are not the ones its row pins. UNREADABLE:
something in it cannot be read, so it has no digest to verify, and
`skills list` says what and why. The usual one is a link to nothing, which an
editor leaves beside a file while it is open; a skill is directories and
files, so a pipe or a device in one is refused too.

`pin` prints by default and does not edit your manifest. Pinning says *"I have
looked at these bytes and I vouch for them"*, and a command that rewrote the
manifest silently would turn vouching into a keystroke — the reflex after a
failed verification is to re-run it.

`--write` writes `cluster.toml` the way `cloister cluster generate` writes it,
and puts a declared skill's pin on that skill's own row. It refuses a file that
is not already in that form, because writing it would change more than its
skills: run `cloister cluster generate` first.

Name one or more skills after `pin` when you do not want to approve everything
in a large skills folder. `skills list` keeps the text labels when color is off;
use global `--no-color`, `--color never`, or `NO_COLOR=1` when a log should be
plain.

**What verification does and does not give you.** It is checked at **load**: you
know what was present when the run started, and a substituted skill fails the
run. It is not continuous — see *Known gaps*.

### Work Board

`pr-board` is the agent skill. It describes how an agent answers “what needs
me?” using Lectio first and GitHub as a fallback. The reference `cluster.toml`
pins its current fingerprint. `readlink ~/.claude/skills/pr-board` shows where
your installed copy comes from.

Work Board is a local visual app in the agents repository's `work-board/`
folder. It is not a skill and does not need a fake skill manifest. Its live
refresh runs authenticated `gh` and uses the network, so run that refresh on
the host. To let a confined agent inspect the result, refresh `data/board.json`
first and pass the Work Board folder as a second `--repo`. The current boundary
intentionally blocks live refresh unless you provide a GitHub-facing tool
through Cloister.

### What the current records mean

The dry run describes the boundary Cloister intends to apply, and the state of
each declared skill as it finds it. A real run also
writes `.harness-skills.json`, which records the skills loaded at launch and
their fingerprints. Cloister does not yet record every attempted file,
environment-variable, process, or network access. Denials are still enforced
by the operating system and normally appear in the coding tool's own error
output. No recorder of each access exists yet, so these launch records are
not a complete access log.

---

## Owning your own cluster

Cloister's own `cluster.toml` is the reference topology. Your tools belong in a
cluster you own:

```sh
cloister init --recipe agent-cluster --out ~/my-cluster
cd ~/my-cluster
task up          # or: cloister cluster up --dir .
task down        # volumes preserved — DO SQLite state lives there
```

The cluster is named after its directory, here `my-cluster`, or as `--name` says.
Compose keeps its state under that name, so two scaffolds of one recipe are two
clusters.

The scaffold ships a `Taskfile.yml` whose every task delegates to the CLI, so a
cluster you own behaves exactly like the reference one. `task up` pulls the
images its lock pins by digest. The gateway's own is published nowhere, so build
it in this checkout first, with `task image:load`
([Ship it as a container](../GETTING-STARTED.md#9-ship-it-as-a-container)).

`task up` runs compose in the foreground, in the terminal's process group:
Ctrl-C stops the cluster as compose stops it, and `up` then stops anything
left. SIGTERM, SIGHUP or SIGQUIT stops the cluster too, with `compose stop`.
A second signal asks again, a third runs `compose kill`, and a fourth stops
the wait. [`cloister cluster up`](reference/cli.md#cloister-cluster-up) says
what each ends `up` with, and
[ADR-0071](adr/0071-who-owns-a-running-workload.md) why.

---

## Known gaps

Stated because a demo that hits one of these unprepared is worse than one that
avoids it.

**The full launch path is verified.** A real run mints, brings up cloister on
`:8787` and the shim on `:8799`, verifies the §7 confinement commitment, launches
the harness kernel-confined, and emits `cloister/credential-isolation/v1`
receipts with a real `peerFp` — including a 200 through the vault proxy with NO
API key set, via passthrough.

That run also surfaced a bug `claude doctor` could not: the harness creates a
per-uid runtime dir at `/tmp/claude-<uid>` using a FIXED path, so redirecting
`TMPDIR` does not cover it and dropping the blanket `/tmp` grant produced
`EPERM: mkdir '/tmp/claude-501'`. Now granted as that one directory, so the
cross-run channel a blanket `/tmp` opens stays closed.

**The grant list was discovered by hitting errors** (`cloister-cd30a6`). `git`
works — that took `/var`, `/etc`, `~/.config/git`, `~/.gitconfig` and
`~/.gitignore_global`, each found when something failed. The list is complete
only up to what has been exercised: `claude doctor` and `git`. A tool that needs
something else will fail, and on macOS the failure may be a **developer-tools
install dialog** rather than a clear denial.

**Skills are verified at load, not continuously.** The skills directory stays
writable because nono's grants are a union — a read grant does not narrow a
writable parent — so a skill substituted mid-run is caught on the *next* run.
Relocating the skills tree behind a symlink closes this; see ADR-0061.

**No subscription auth**, as above. Custody lane only.

**A run receipt was public for a while.** `.harness-skills.json` records which
skills a run saw. It is gitignored, but it was committed before the ignore
existed — and .gitignore does nothing to a file git already tracks — so one
copy, carrying a home path and 56 skill names, reached this public repo. It is
untracked now and a gate rail (`no-ignored-tracked.test.mjs`) cross-checks the
ignore list against the index so the next one fails CI instead of shipping.
History was deliberately left alone: skill names are not credentials, and
rewriting a public repo breaks every clone.

---

## See also

- [`docs/reference/cli.md`](reference/cli.md) — every command, derived from one declaration
- [ADR-0060](adr/0060-harness-selector-is-not-the-executable.md) — why a target's selector is not its executable
- [ADR-0061](adr/0061-skills-declared-and-verified.md) — skills declared and digest-verified, and what that does not claim
- [ADR-0042](adr/0042-turnkey-harness-dev-run.md) — the turnkey local run this packages
