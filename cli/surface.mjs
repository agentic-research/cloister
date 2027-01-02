// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The CLI surface, declared once.
//
// `printHelp` used to hardcode the command list and docs/reference/ had no CLI
// page at all — so adding `cloister run` meant editing the dispatcher's help by
// hand and the documentation not mentioning the verb at all. Two statements of
// one fact, one of them missing.
//
// This is the single declaration. The help text and docs/reference/cli.md are
// both PROJECTIONS of it, so a new command appears in both or in neither.
//
// ── Why not scrape `--help` ───────────────────────────────────────────────
//
// The obvious shortcut is to spawn each verb with `--help` and capture stdout.
// It is wrong in three ways: it derives documentation from BEHAVIOUR rather than
// both from a declaration; it puts N subprocess spawns in the lint path; and it
// only works while every `--help` is side-effect free, which is a property that
// has already failed once here (the harness launcher's `--help` used to mint a
// credential — cloister-eb33d4). A declaration cannot have that bug.
//
// ── Why plain data ────────────────────────────────────────────────────────
//
// A command's parser reads its flags and arguments from this declaration too
// (cli/lib/flags.mjs, ADR-0077 Part 3), so what a command accepts is what its
// help lists. Plain data is what the parser, the help and the page can each walk,
// with no validation library's types to unwrap first.
//
// ── Colour lives in the renderer ──────────────────────────────────────────
//
// Nothing here colours text. Colour is a property of the help PROJECTION, not
// of a command's identity — the docs emitter has to get clean markdown from the
// same source.

/**
 * @typedef {{flag: string, value?: string, summary: string, required?: boolean | string,
 *            repeatable?: boolean, default?: string, short?: string}} Flag
 *   A `required` string is why the flag is needed, which the parser's refusal
 *   of a command line without it says (cli/lib/flags.mjs).
 * @typedef {{name: string, summary: string, required?: boolean, repeatable?: boolean}} Argument
 *   A positional, named `<like-this>`; only a command's last may be repeatable.
 * @typedef {{name: string, usage: string, summary: string, detail?: string,
 *            arguments?: Argument[], flags?: Flag[], examples?: string[],
 *            seeAlso?: string, standalone?: boolean, worksIn?: "checkout"}} Command
 *   `worksIn: "checkout"`: the directory the command works on (`--dir`, by
 *   default the current one) is a Cloister checkout, and the command refuses
 *   another (cli/lib/dev/checkout.mjs). A document `cloister init` copies into
 *   a cluster directory names no such command (lint/doc-invocations.mjs).
 */

/** Global flags are plain declaration data so terminal help and Markdown agree. */
export const GLOBAL_OPTIONS = [
  {
    flag: "--color",
    value: "<auto|always|never>",
    summary: "color human-readable output (default: auto; auto colors only a terminal)",
  },
  {
    flag: "--no-color",
    summary: "plain output; alias for --color never (NO_COLOR=1 also works)",
  },
];

/**
 * What a shell reports for a command a stop signal stopped, which ends by the
 * signal once it has stopped what it started (`endWith`,
 * cli/lib/child-processes.mjs): each command that hears one says it in these
 * words.
 */
const SIGNAL_END =
  "which a shell reports as 128 plus its number (130 for Ctrl-C, 143 for SIGTERM; " +
  "SIGQUIT, whose default action writes a core, exits with 131)";

/** @type {Command[]} */
export const COMMANDS = [
  {
    name: "install",
    usage: "cloister install",
    summary: "Install Cloister and its experimental compatibility runtime",
    detail:
      "Installs the locked Node dependencies with pnpm's frozen install, regenerates " +
      "the files declared by cluster.toml, builds and digest-checks the current " +
      "compatibility runtime, and puts the cloister command in ~/.local/bin (or " +
      "CLOISTER_BIN_DIR). On macOS arm64 it also installs LLO's digest-pinned " +
      "leyline-krun-worker and creates the microVM store; the compatibility runtime " +
      "is temporary while LLO's native execution API matures. pnpm is given no " +
      "terminal to read, so it asks nothing and decides by the settings in " +
      "pnpm-workspace.yaml. The dependencies' install, the runtime's builds and the " +
      "installed command's checks each run in a process group of its own: SIGINT " +
      "(Ctrl-C), SIGTERM, SIGHUP and SIGQUIT stop the one that runs, or the worker's " +
      `download, and end the command by the signal, ${SIGNAL_END}. A stop ` +
      "before the runtime is in place leaves the installed files as they were, and " +
      "one after says what is installed.",
  },
  {
    name: "uninstall",
    usage: "cloister uninstall",
    summary: "Remove this checkout's installed command",
    detail:
      "Removes only a symlink that points to this checkout. It refuses to remove " +
      "an unrelated file or another checkout's command, and keeps runtime files " +
      "so uninstalling the command cannot silently delete machine state.",
  },
  {
    name: "run",
    usage: "cloister run --harness <name> --repo <abs> [--repo <abs> …] [-- <harness args...>]",
    summary: "Run a harness confined to the repos you name",
    detail:
      "Executes a harness with the named repositories as its ONLY readable and " +
      "writable paths. Every other path is kernel-denied — `~/.ssh`, other " +
      "repositories, and outbound network — with EPERM rather than ENOENT, so " +
      "the boundary does not leak whether a path exists. The one loopback port of " +
      "cloister's shim stays open, to dial and not to listen on, which is what " +
      "makes cloister the only route tools arrive by.\n\n" +
      "`--repo` repeats. The first is the primary workspace and becomes the " +
      "harness's working directory. The run's identity commits to the confinement " +
      "manifest its sandbox applies, which names each repo, every other path the " +
      "run grants and the shim's port, so its digest differs from run to run " +
      "(ADR-0042).\n\n" +
      "The gateway a run starts serves the gateway/gateway.json of the checkout that " +
      "serves the run. A run, and a dry run, refuse one that is not what `cloister " +
      "cluster generate` would write from that checkout's cluster.toml now, before " +
      "anything is made (ADR-0090).\n\n" +
      "A run ends when the harness does, with the harness's status, and with 1 when " +
      "cloister's router or the harness shim ends first or a process the run starts " +
      "cannot start. SIGTERM and SIGHUP stop a run, as SIGINT (Ctrl-C) and SIGQUIT do " +
      "before the harness starts: while it runs, cloister leaves those two to the " +
      "harness, which the terminal sends them to as well. A run a signal stopped ends by that signal, " +
      `${SIGNAL_END}. However it ends, it stops what it started, each process with ` +
      "what that process started (SIGTERM, then SIGKILL after five seconds), and " +
      "removes the files it wrote.",
    flags: [
      { flag: "--repo", value: "<abs>", required: "name the ONLY directory the harness may touch", repeatable: true,
        summary: "a directory the harness may read and write; repeat for more, and the first is the primary (the harness's cwd). Must be absolute — a relative path is rejected rather than resolved against the current directory, because the confinement boundary is not something to infer. Duplicate or nested paths are refused: one tree is one grant, and an inner root reads as a narrowing it is not. So is a path that is, holds or lies inside the checkout that serves the run or a directory that holds your credentials (~/.ssh, ~/.aws, ~/.config/gcloud)" },
      { flag: "--harness", value: "<name>", summary: "harness to launch (default: the declared default target)" },
      { flag: "--target", value: "<name>", summary: "deprecated spelling of --harness; accepted during migration and warns once" },
      { flag: "--dry-run", summary: "print what a run would be held to and the state of each declared skill, read from the declaration a run reads; mint nothing, launch nothing. Exits 0 when a declared skill is ABSENT, CHANGED or UNREADABLE, and says a run refuses to start" },
      { flag: "--setup-only", summary: "make the run's authority, issue a certificate and write the gateway's variables, then remove them; launch nothing" },
      { flag: "--audit", summary: "forward harness auth and emit a receipt; no key vaulted" },
      { flag: "--harness-bin", value: "<abs>", summary: "absolute path to the harness executable. Required under confinement when the target declares no entryPoint, because there is no $PATH inside the sandbox — and the path is machine-local, so it belongs on the invocation rather than in a shared manifest" },
      { flag: "--shim-port", value: "<port>", default: "8799", summary: "the port of 127.0.0.1 that cloister's shim listens on for the run, the one a confined harness may dial" },
      { flag: "--no-sandbox", summary: "DANGEROUS: skip kernel confinement (debugging only)" },
      { flag: "--", value: "<args...>", summary: "everything after this is passed to the harness itself. Required for a non-interactive run: with no TTY inside the sandbox the harness has no prompt to read" },
    ],
    seeAlso: "docs/reference/confinement-model.md",
  },
  {
    name: "receipts verify",
    standalone: true,
    usage: "cloister receipts verify <log> (--key <key> [--epoch <n>] [--actor <fingerprint>] | --index <file>) [--json]",
    summary: "Check each receipt a harness shim kept, against the gateway's key",
    detail:
      "A harness shim keeps each receipt it verifies, one a line, with the request and the answer " +
      "the receipt covers. A run says where its log is when it ends, and prints this command with " +
      "the key to give it. Each line is checked again, at any later time: its receipt names the " +
      "gateway, the gateway's key signed it, and it covers the request and the answer the line " +
      "holds.\n\n" +
      "You say whose receipts these should be, by the gateway's receipt key (--key) or by a saved " +
      "copy of its discovery index (--index). Each line also carries the key the shim used, but " +
      "whoever writes the log writes that too, so the check never rests on it.\n\n" +
      "It prints each line that does not verify and why, then how many do. It exits 0 when every " +
      "line does, 3 when one does not, and 1 when nothing could be checked, as for a log that " +
      "holds no line. It reads the files it is given, asks no network and writes nothing. It " +
      "cannot tell whether the log is whole: a line taken out leaves nothing to find.",
    arguments: [
      { name: "<log>", required: true, summary: "the receipt log: the file HARNESS_SHIM_RECEIPT_LOG names, or the one a run says it kept" },
    ],
    flags: [
      { flag: "--key", value: "<key>", summary: "the Ed25519 public key the gateway signs its receipts with: its 32 bytes, in base64" },
      { flag: "--epoch", value: "<n>", summary: "with --key: the epoch the gateway signs at (default: 1)" },
      { flag: "--actor", value: "<fingerprint>", summary: "with --key: the actor its receipts name, sha256:<hex> (default: the SHA-256 of the key)" },
      { flag: "--index", value: "<file>", summary: "a saved copy of the gateway's /.well-known/interlace/index.json, which names the actor and each epoch's key" },
      { flag: "--json", summary: "print what each receipt covers as JSON: the ReceiptAudit format in schema/cli.schema.json, versioned by formatVersion" },
    ],
    examples: [
      "cloister receipts verify receipts.jsonl --key \"$GATEWAY_RECEIPT_KEY\"",
      "cloister receipts verify receipts.jsonl --index interlace-index.json --json",
    ],
    seeAlso: "docs/adr/0040-harness-in-cloister.md",
  },
  {
    name: "dev bootstrap",
    worksIn: "checkout",
    usage: "cloister dev bootstrap [--dir <checkout>]",
    summary: "Prepare a checkout for local development",
    detail:
      "Adds to the gitignored .env.local what the local Worker needs and the file " +
      "does not set: the vault's key source and a new key, and, when a local notme " +
      "or signet answers, the authority's public key and its fingerprint. It reads " +
      "the file as wrangler dev binds it, adds after what it holds, and changes no " +
      "value it sets; a value the Worker cannot use is named, never shown, and " +
      "nothing is written.",
    flags: [
      { flag: "--dir", value: "<checkout>", summary: "Cloister checkout (default: the current directory)" },
    ],
  },
  {
    name: "dev serve",
    worksIn: "checkout",
    usage: "cloister dev serve [--dir <checkout>]",
    summary: "Run Cloister locally on port 8787",
    detail:
      "Loads .env.local without a shell, checks for conflicting configuration " +
      "sources, refuses a gateway/gateway.json that is not what `cloister cluster " +
      "generate` would write from the checkout's cluster.toml now (ADR-0090), and runs " +
      "the local Worker directly, in a process group of its own. " +
      "SIGINT (Ctrl-C), SIGTERM, SIGHUP and SIGQUIT stop that group (SIGTERM, then " +
      "SIGKILL after five seconds), and once the group has ended it ends by the signal, " +
      `${SIGNAL_END}, or with 1 when the group had to be killed. A Worker that ends by itself ends it with the ` +
      "Worker's status, or 1 when a signal ended the Worker. Run `cloister dev bootstrap` first.",
    flags: [
      { flag: "--dir", value: "<checkout>", summary: "Cloister checkout (default: the current directory)" },
    ],
  },
  {
    name: "dev wasm",
    worksIn: "checkout",
    usage: "cloister dev wasm [--dir <checkout>]",
    summary: "Provide the wasm modules the local Worker imports",
    detail:
      "Fetches LLO's leyline_sign.wasm, checked against the digest schema-bridge.lock.json pins, " +
      "and builds cloister_cas.wasm for wasm32 with cargo, which rebuilds only what changed. " +
      "Run it before a tool that bundles the Worker (wrangler, vitest's Workers pool); " +
      "`cloister dev serve` runs it itself. cargo runs in a process group of its own: " +
      "SIGINT (Ctrl-C), SIGTERM, SIGHUP and SIGQUIT stop it and the download, and end " +
      `the command by the signal, ${SIGNAL_END}.`,
    flags: [
      { flag: "--dir", value: "<checkout>", summary: "Cloister checkout (default: the current directory)" },
    ],
  },
  {
    name: "dev test",
    worksIn: "checkout",
    usage: "cloister dev test [--dir <checkout>]",
    summary: "Run every repository Node test discovered by convention",
    detail:
      "Finds every *.test.mjs file under cli/test, lint/test, gen/test and dev/test, plus the nono harness checks, " +
      "sorts them, and runs them once. Adding a test does not require editing " +
      "the Taskfile or another filename list. The tests run in a process group of their own. " +
      "A signal that asks the run to stop (SIGINT, which is Ctrl-C, SIGTERM, SIGHUP or SIGQUIT) kills " +
      `that group, removes the run's temp directories, and ends the run by the signal, ${SIGNAL_END}.`,
    flags: [
      { flag: "--dir", value: "<checkout>", summary: "Cloister checkout (default: the current directory)" },
    ],
  },
  {
    name: "init",
    usage: "cloister init --recipe <name> --out <dir> [--name <name>] [--port N] [--force]",
    summary: "Scaffold a cluster recipe",
    flags: [
      { flag: "--recipe", short: "-r", value: "<name>", required: true, summary: "recipe to instantiate; a command line without one lists the recipes there are" },
      { flag: "--out", short: "-o", value: "<dir>", required: true, summary: "destination directory, which does not exist or is empty (unless --force)" },
      { flag: "--name", value: "<name>", summary: "the cluster's name, which compose keeps its state under (default: the name in the cluster.toml --force writes over, or else the destination directory's)" },
      { flag: "--port", short: "-p", value: "<N>", summary: "host port to publish the recipe's edge port on, declared in the scaffold's cluster.toml (default: the port's own number)" },
      { flag: "--force", summary: "scaffold into a destination directory that is not empty" },
    ],
  },
  {
    name: "add",
    usage: "cloister add <ref> [--dir <path>] [--name <name>] [--version <ver>] [--provides <cap>]... [--requires <cap>]...",
    summary: "Add and resolve a tool input",
    detail:
      "Adds the input to the cluster directory's cluster.toml, written as `cloister cluster generate` " +
      "writes it, and resolves every input the file then declares as `cloister cluster resolve` does: " +
      "records each content digest in cluster.lock.toml, and derives the backend " +
      "declarations from each tool's own server.json. Each operator image keeps the pin the " +
      "lock records. Writes cluster.toml and the lock only when every input resolves. A ref " +
      "its grammar refuses, and a file the cluster.toml parser refuses, are refused before " +
      "anything is fetched. Refuses rather than guesses when an input declares no transport.",
    arguments: [
      { name: "<ref>", required: true, summary: "the input's server.json: file://<abs-path>, https://<url> or github://owner/repo[/path]@<ref> (with no path, the repository's root server.json), written as a URL parser writes it; a GitHub ref must pin a git ref" },
    ],
    flags: [
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory whose cluster.toml the input is added to" },
      { flag: "--name", value: "<name>", summary: "input name (default, for a github ref to a repository's root server.json: the repository's name; otherwise required)" },
      { flag: "--version", value: "<ver>", summary: "the version its server.json states, which cluster.toml then declares: a server.json that states another is refused" },
      { flag: "--provides", value: "<cap>", repeatable: true, summary: "a capability this input provides, named cloister/<name>/v<n> (ADR-0028)" },
      { flag: "--requires", value: "<cap>", repeatable: true, summary: "a capability this input requires, named the same way" },
    ],
    examples: [
      "cloister add github://agentic-research/rosary@main",
      "cloister add github://agentic-research/mache/server.json@main --name mache --provides cloister/code-intelligence/v1",
      "cloister add file:///abs/path/to/server.json --name local-tool",
    ],
  },
  {
    name: "skills list",
    usage: "cloister skills list [--dir <path>] [--harness <name> | --state-dir <path>]",
    summary: "Show which skills are pinned, unpinned, undeclared, CHANGED, UNREADABLE, or ABSENT",
    detail:
      "Surveys a harness's skills directory against a cluster's " +
      "`[[gateway.skills]]` declarations: the directory a run of that harness " +
      "reads, `skills` in the state directory its `[[gateway.harnessTargets]]` " +
      "row declares. Exits non-zero when a run would refuse to start on a " +
      "declared skill: a PINNED skill's bytes no longer match (CHANGED), " +
      "something in it cannot be read, so it has no digest to verify " +
      "(UNREADABLE), or it is ABSENT from the directory. Those are the states " +
      "worth acting on, and an exit code makes them usable from a script. " +
      "Results are grouped by what needs attention: CHANGED, UNREADABLE, " +
      "ABSENT, unpinned, undeclared, then pinned. An undeclared skill that " +
      "cannot be read says so on its row, and changes no exit code: a run " +
      "verifies declared skills. The text labels remain when color is off.",
    flags: [
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory holding cluster.toml" },
      { flag: "--harness", value: "<name>", summary: "the declared harness whose skills directory is read (default: the one a run launches by default)" },
      { flag: "--state-dir", value: "<path>", summary: "a harness state directory to read instead of a declared harness's; skills are read from <path>/skills" },
    ],
    seeAlso: "docs/adr/0061-skills-declared-and-verified.md",
  },
  {
    name: "skills pin",
    usage: "cloister skills pin [<name>...] [--dir <path>] [--harness <name> | --state-dir <path>] [--write] [--force]",
    summary: "Emit [[gateway.skills]] declarations with current digests",
    detail:
      "Prints the declarations to paste into cluster.toml. Pinning is an act of " +
      "TRUST — it says you have looked at these bytes — so it does NOT edit your " +
      "manifest by default: a command that rewrote it silently would turn " +
      "vouching into a keystroke, and the reflex after a failed verification is " +
      "to re-run it.\n\n" +
      "Name one or more skills to pin only those skills; with no names, every " +
      "discovered skill is selected. It prints a row to add for each skill " +
      "cluster.toml does not declare, and the digest to set on the row of each " +
      "it declares unpinned. `--write` writes them into cluster.toml for the " +
      "first-run case, as `cloister cluster generate` writes the file, and " +
      "refuses a file not already in that form. Skills already pinned are left " +
      "alone; re-pinning one whose bytes CHANGED needs `--force`, because " +
      "adopting an unpinned skill is bookkeeping while changing an existing pin " +
      "is a decision. A re-pin sets the digest on the skill's own row. A skill " +
      "with something in it that cannot be read has no digest to pin: it is " +
      "named with what could not be read and left as it is, and the rest are " +
      "pinned.",
    arguments: [
      { name: "<name>", repeatable: true, summary: "a discovered skill to pin; with none, every discovered skill is selected" },
    ],
    flags: [
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory holding cluster.toml" },
      { flag: "--harness", value: "<name>", summary: "the declared harness whose skills directory is read (default: the one a run launches by default)" },
      { flag: "--state-dir", value: "<path>", summary: "a harness state directory to read instead of a declared harness's; skills are read from <path>/skills" },
      { flag: "--write", summary: "write the pins into cluster.toml instead of printing them" },
      { flag: "--force", summary: "also re-pin skills whose bytes changed under an existing pin" },
    ],
    seeAlso: "docs/adr/0061-skills-declared-and-verified.md",
  },
  {
    name: "cluster generate",
    usage: "cloister cluster generate [--dir <path>] [--check]",
    summary: "Generate what a cluster directory runs from, from its cluster.toml",
    detail:
      "Reads cluster.toml once, validates it, then produces canonical " +
      "cluster.toml, gateway/gateway.json, gateway/config.capnp and " +
      "cluster.compose.yaml, reading the pins of the cluster.lock.toml beside " +
      "it, and refuses a lock that is not that cluster.toml's, naming each difference: " +
      "`cloister cluster resolve` writes the one that is (ADR-0026). gateway/config.capnp is the workerd config of the bundle that runs " +
      "the gateway, rendered from the config.capnp of the checkout this command " +
      "runs from: the image built from that checkout serves it, and refuses one " +
      "rendered from another (ADR-0090). A cluster no bundle of which runs the " +
      "gateway has none, and one there is removed. When the gateway asks for a " +
      "lease and is given nothing to check one with, the command says so on " +
      "standard error, and what it lacks (ADR-0053). So it does of each input that " +
      "runs in no bundle, which no placement starts (ADR-0075 §17). --check says " +
      "neither. If validation or rendering fails, the existing generated files are " +
      "left alone.",
    flags: [
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory" },
      { flag: "--check", summary: "report drift without writing any file" },
    ],
  },
  {
    name: "cluster resolve",
    usage: "cloister cluster resolve [--dir <path>]",
    summary: "Resolve declared inputs into cluster.lock.toml",
    detail:
      "Reads [inputs.*] from cluster.toml, fetches or reads each declared ref, " +
      "and records its content digest in cluster.lock.toml. Run it after an input is " +
      "added, edited or removed: every command that acts on cluster.toml and its lock " +
      "refuses a lock another cluster.toml resolves to (ADR-0026). Every image the lock " +
      "records is pinned by its registry digest: each one an input's server.json " +
      "names, in either form the MCP server.json format writes, and each operator " +
      "image that names a registry. An image the registry does not resolve is " +
      "refused, unless its input states a mutableTagReason, and an input's image " +
      "that names no registry and writes no digest is refused (ADR-0041, ADR-0083 §2).",
    flags: [
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory" },
    ],
  },
  {
    name: "cluster up",
    usage: "cloister cluster up [--dir <path>] [--detach] [--locked] | cloister cluster up --env <name> [--dir <path>] [--locked]",
    summary: "Bring a declared cluster up (compose, or microVMs with --env)",
    detail:
      "With --env, starts every bundle placed \"microvm\" in that env from cluster.toml and " +
      "cluster.lock.toml: each connection's target before its source (a cycle is refused), " +
      "each bundle bound once every socket it binds exists (health is not checked, so it " +
      "is not called ready — ADR-0071 §3). Plans are emitted in memory " +
      "exactly as `runtime plan` would. Channel sockets live in a fresh owner-only " +
      "directory, printed per exposed port and removed on exit. A port declared " +
      "expose = \"edge\" is also published on the host as TCP at 127.0.0.1:<port> (loopback " +
      "only), or at the hostPort its placement's ports row names, relayed to that socket " +
      "once its bundle is bound; every edge port is bound " +
      "before anything starts, so a busy one is refused by name. Runs in the foreground; " +
      "SIGINT/SIGTERM/SIGHUP/SIGQUIT stops every run in reverse order; a second signal " +
      "reports progress, a third SIGKILLs the host runtimes (a krun worker from LLO 0.31 " +
      "or later exits with its host runtime; one installed before that can outlive it " +
      "until `cloister runtime install` is re-run). A stop ends `up` by its signal, " +
      `${SIGNAL_END}, with 141 when its output cannot be written, and with 1 after the third signal or when ` +
      "its error stream cannot be written. If `up` is killed, each host runtime stops on " +
      "stdin EOF. If a run ends on its own, the rest " +
      "are stopped and the command exits non-zero, naming it. Kubernetes-placed bundles " +
      "are skipped (`cluster k8s`). Needs each bundle's rootfs imported for this host's " +
      "guest platform (`runtime import --bundle`).\n\n" +
      "Without --env:\n" +
      "Runs the cluster cluster.toml declares in --dir (default: the current " +
      "directory), from its `cluster.compose.yaml`, with Docker Compose, which podman " +
      "runs, or docker where there is no podman, or the command COMPOSE_CMD gives. " +
      "Another compose is refused, by what it says it is (ADR-0009). The cluster's project " +
      "is its name in cluster.toml, whatever COMPOSE_PROJECT_NAME says. The file must be " +
      "what `cloister cluster generate` would write now, from cluster.toml, " +
      "cluster.lock.toml and this machine's CLOISTER_DO_BIND, and so must each file " +
      "of gateway/, which the gateway serves (ADR-0090); one written before " +
      "an edit to them, or edited by hand, is refused before anything starts, and " +
      "`up` does not rewrite it (ADR-0087). `up` says first when the gateway asks " +
      "for a lease and is given nothing to check one with (ADR-0053), and which " +
      "inputs it does not start (ADR-0075 §17), as `cloister cluster generate` " +
      "does. Compose runs the bundles placed \"compose\" for env \"compose\" " +
      "(ADR-0070 §2): `up` names each other one and why it is not run, and refuses a " +
      "cluster that has none for compose. Each image is resolved when it starts " +
      "(ADR-0083 §4), through the engine compose drives (or CONTAINER_CMD). An " +
      "image written by digest runs as written, pulled by that digest if missing. " +
      "Any other image the engine holds runs by its image ID, under a tag made from " +
      "that ID; one that names a registry and is not held is first pulled with the " +
      "engine's credentials. A bare name the engine does not hold " +
      "is refused by name and never pulled, and then nothing starts. Each container " +
      "records what it runs in its cloister.image labels, and `up` prints each " +
      "digest that moved since the last run. A container keeps none of root's rights " +
      "unless its bundle declares needsRoot = true, and `up` names each service whose " +
      "image starts as root and that does not (ADR-0078 §11). With --locked, `up` starts only a " +
      "digest cluster.toml writes or cluster.lock.toml pins, and refuses, before " +
      "anything starts, an image with no digest. It asks no registry what a tag " +
      "names today.\n\n" +
      "What a bundle keeps from one run to the next is the `state` it declares. So a " +
      "container that has ended is removed, and compose makes a new one (ADR-0078 " +
      "§8): `up` says how it ended, and prints the last lines of its log if it " +
      "failed. A container that runs is left running, unless a network it is on goes " +
      "(below), or it joined another's network namespace, as a bundle does whose port a " +
      "relay presents, and that one has ended since, was started again, or is about to " +
      "be replaced: it is stopped, and made anew after the other (ADR-0091 §3). The " +
      "gateway goes on running while a bundle it dials is made anew, and finds it where " +
      "it is then (ADR-0075 §24). It reads gateway/ as it starts, so it is made anew " +
      "itself once an edit has changed what it serves, and `up` says so (ADR-0090 §4).\n\n" +
      "What cluster.toml no longer declares does not go on running (ADR-0071). Before " +
      "compose starts, `up` stops and removes the container of a bundle that has left, " +
      "or has another name, and a relay its bundle no longer needs. It removes each " +
      "network the cluster no longer has, once it has done the same with each " +
      "container on it, which compose then makes anew. So it does with whatever " +
      "another compose than Docker Compose started of the cluster (ADR-0009). The " +
      "state of a bundle that has " +
      "left is kept, and `up` says where it is. A container you added to the cluster's " +
      "project yourself is left. Compose has read the run's files by then, so what it " +
      "refuses, such as a secret it is not given, leaves the last run as it was.\n\n" +
      "Compose runs in the foreground, in the terminal's process group, so its keys and " +
      "its Ctrl-C work as compose has them: on Ctrl-C compose stops the cluster, `up` " +
      "waits for it, then runs `compose stop` for anything left. SIGTERM, SIGHUP, " +
      "SIGQUIT, or output that cannot be written, may reach `up` alone, so `up` runs " +
      "`compose stop` at once, and does the same after a compose a signal ended; `up` " +
      "never signals compose. A second signal runs `compose stop` if it has not run, a " +
      "third runs `compose kill`, and a fourth stops the wait: `up` ends what it runs " +
      "itself, leaves compose, and says the cluster may still be running. A SIGTERM sent " +
      "to the whole process group reaches compose as well, so a service may be sent its " +
      "stop signal twice. A stop before compose starts ends the engine command that runs " +
      "and starts nothing. With -d, a stop waits for compose to end and leaves what it " +
      "started running, and a third signal stops the wait. `up` ends by the signal that " +
      `stopped it, ${SIGNAL_END}, with 141 when its output cannot be written, and with 1 ` +
      "when the cluster was killed, could not be stopped, or was no longer waited for; " +
      "otherwise with compose's status, or 128 plus the number of a signal that ended " +
      "compose (ADR-0071).\n\n" +
      "A scaffolded cluster includes a small Taskfile, and its `task up` command " +
      "delegates to this CLI command. Both paths therefore use one implementation " +
      "of starting a cluster.",
    flags: [
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory" },
      { flag: "--detach", short: "-d", summary: "run in the background (compose -d); not with --env" },
      { flag: "--env", value: "<name>", summary: "start the microVM-placed bundles of this env instead of compose" },
      { flag: "--locked", summary: "start only images pinned by digest, in cluster.toml or cluster.lock.toml (ADR-0083 §5). The microVM placement always runs this way" },
    ],
  },
  {
    name: "cluster down",
    usage: "cloister cluster down [--dir <path>] [--destroy]",
    summary: "Tear a cluster down, preserving volumes",
    detail:
      "Stops the cluster and KEEPS its volumes. Durable-Object SQLite state " +
      "lives in those volumes, so removing them is unrecoverable and is never " +
      "the default for a routine-looking verb — pass --destroy to opt in.\n\n" +
      "The cluster is what runs under its name, so `down` removes what a `cluster " +
      "generate` since the last `cluster up` has taken out of the compose file as " +
      "well: its containers before compose takes down the rest, and its networks " +
      "after (ADR-0071). So it does with what another compose than Docker Compose " +
      "started (ADR-0009). The state of a bundle that has left is kept, with --destroy " +
      "too, and `down` says where it is. A container you added to the cluster's " +
      "project yourself is left. `down` ends with compose's status, or with 1 where " +
      "that is 0 and a container of the cluster's is left, or the engine did not say " +
      "what the cluster has.",
    flags: [
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory" },
      { flag: "--destroy", summary: "ALSO remove volumes — unrecoverable; DO state lives there" },
    ],
  },
  {
    name: "cluster k8s",
    standalone: true,
    usage: "cloister cluster k8s --out <dir> [--env <name>] [--dir <path>] [--locked] [--fail-on <kinds>]",
    summary: "Lower kubernetes placements to manifests + NetworkPolicy; check knative ones",
    detail:
      "For each bundle placed \"kubernetes\" in --env, checks its rendered " +
      "manifest's Services against the ports cluster.toml declares, copies the " +
      "manifest unchanged, but for one annotation in the gateway's, and adds an overlay in a namespace named after the " +
      "bundle: the Namespace, which has the cluster refuse a pod that asks for what is its " +
      "node's (Kubernetes' level \"baseline\"), a ResourceQuota, which has it refuse a pod of the two priorities that a cluster has " +
      "for its own, system-cluster-critical and system-node-critical, and three NetworkPolicies. One refuses every caller but the " +
      "bundle's own pods, one admits the pods of each bundle that declares a connection into it, " +
      "and one says what its pods may call. Its pods are every pod its manifest runs, whether or " +
      "not a Service selects them. Each policy has one name whatever cluster.toml declares, so applying the directory again " +
      "replaces it, and a connection taken out of cluster.toml is refused (ADR-0070 §4). " +
      "The pods may call each other, the pods the bundle's connections reach, and port 53 of any address, " +
      "where names are looked up. A bundle that calls anything else, a host outside the cluster or the " +
      "cluster's own API server, declares outside = \"any\" (ADR-0078 §10), and that policy " +
      "then holds none of its pods. The policies that select a pod add up, so each NetworkPolicy " +
      "in a manifest is read too: one that admits a caller of a kubernetes bundle that cluster.toml does " +
      "not declare is refused, and so is one that lets a bundle's pods call what it does not declare, " +
      "unless the bundle declares outside = \"any\". Who calls a port with expose = \"edge\" is the manifest's to say. " +
      "Each caller its policies admit there is printed, and every edge into that port has " +
      "strength \"none\" (ADR-0070 §3). A manifest is the file " +
      "the placement row names and each file the row lists in extraManifests: they " +
      "are read as one manifest, and each is copied under a name that " +
      "keeps the order they are applied in, which is a file that declares a " +
      "Namespace, then the listed files as written, then the manifest. Each is read as " +
      "kubectl reads it: a document with items is a list, << merges, and yes and no are " +
      "booleans. What cannot be read alike is refused, by its line (ADR-0070 §2). A manifest may hold several Services. " +
      "One presents a declared port when it has a TCP port of that name, number and appProtocol, and each port " +
      "that peers may reach is presented by one at least. One that presents none is for the bundle's own pods. " +
      "Each selects pods, so type ExternalName and a Service with no selector are refused, and so is a type " +
      "the API does not define. For each bundle " +
      "placed \"knative\", checks its Knative Service, copies its manifest unchanged and adds " +
      "the Namespace the Service names when the manifest does not declare it, and the " +
      "NetworkPolicy on what its pods may call. No policy says who may call it. Its pods are its " +
      "Knative Service's alone, so another workload in its manifest is refused. " +
      "Each printed apply line names the namespace: the " +
      "bundle's own for kubernetes, the Service's for knative. So each object in a knative " +
      "bundle's manifest states that namespace or none, since kubectl refuses one that states " +
      "another there, and another Knative Service in a file it names is another knative " +
      "bundle's Service, exactly as that bundle's manifest defines it, in that namespace too. " +
      "Beside the directories it " +
      "writes apply.sh, which applies each directory in that namespace and gives its own " +
      "arguments to every kubectl apply (sh <out>/apply.sh --context <context>); leftovers.sh, " +
      "which lists each bundle of this cluster.toml and env that is left on the cluster and has " +
      "no directory here, or has one applied in another namespace now, and deletes nothing " +
      "(sh <out>/leftovers.sh --context <context>, ADR-0071); and " +
      "kind.conf, the config of a kind cluster to apply them to, which publishes on host " +
      "loopback each node port a microvm bundle dials, and each a Service states for a port " +
      "with expose = \"edge\". It prints how to run each, and runs " +
      "none. Each directory has its bundle's name. A bundle is found on the cluster by the labels " +
      "of its policies, so a cluster's name or an env that Kubernetes takes in no label is refused. " +
      "The checks: the " +
      "port must be dialled on 80 (set with [[bundles.placements.ports]] when the " +
      "workload listens elsewhere), the appProtocol must match the http1 or h2c wire, " +
      "and `expose` must agree with the Service's route visibility. expose = " +
      "\"edge\" requires the label networking.knative.dev/visibility: cluster-local absent, " +
      "and any other bundle requires it, one that exposes no port too. Nothing else in the manifest " +
      "leads callers there from outside the cluster (ADR-0070 §2): a DomainMapping and a Route are refused " +
      "unless they lead to a Knative Service whose port has expose = \"edge\", and an Ingress, a route of the " +
      "Gateway API and a Service of type NodePort or LoadBalancer are refused. An edge between a kubernetes and a " +
      "knative bundle is lowered: a knative caller is admitted by the kubernetes " +
      "target's NetworkPolicy (strength \"policy\"), and a kubernetes caller reaches a " +
      "knative target that nothing fences from in-cluster callers (strength \"none\"). " +
      "A connection that sets a higher minStrength than its edge has fails the build. " +
      "Across other placements, a microvm bundle may dial a kubernetes one through the " +
      "node port one of its Services states: the target's NetworkPolicy admits that port from every source, " +
      "since the dial has no pod to select, so every edge into that port has strength " +
      "\"none\", and `cluster up` refuses the edge until the host runtime runs LLO's " +
      "broker. Any other edge to another placement is refused. A Service of a " +
      "kubernetes bundle keeps its ports inside the cluster, unless each of them goes where one " +
      "with expose = \"edge\" does, or one a microvm bundle dials: type NodePort or LoadBalancer is " +
      "refused otherwise, and so is the hostPort of any other port of a container. " +
      "Each pod of a bundle, kubernetes or knative, is a guest of its node (ADR-0078 §12): one that asks " +
      "for its node's network, processes or files, for a privileged container, for a priority that the cluster has for its own pods, " +
      "or for less to hold it there, is refused by the field that asks. So is one with a volume that its node gets from elsewhere, such as an nfs share: " +
      "a volume is what the pod's namespace holds, a claim or an image. Each container keeps what its bundle declares of root's " +
      "rights and no more (needsRoot, and a port below 1024), and its securityContext says so: it drops " +
      "the others, sets allowPrivilegeEscalation to false and names a seccompProfile. One that does not " +
      "is refused, with what to write. " +
      "A pod holds a token for its cluster's API server only where its bundle declares a connection to that " +
      "server, Service kubernetes in namespace default (ADR-0078 §14). Any other pod says that it holds none, " +
      "by automountServiceAccountToken: false. One that does not is refused, and so is a volume or a Secret that brings such a token. " +
      "A manifest holds what is in its bundle's namespace (ADR-0078 §15). What is the whole cluster's is refused, but for the bundle's own Namespace: " +
      "an object that is in none, such as a ClusterRole, a CustomResourceDefinition or a PersistentVolume, and an address that it lists for a Service (externalIPs, an EndpointSlice). " +
      "A Role that a program is bound to is refused where it lets the program undo what holds it there or reach past its bundle, as a change of its Namespace, " +
      "a write of a NetworkPolicy or a Service, and the verbs escalate and bind do. So is one that lets a knative bundle's program run a pod there, which nothing would hold: " +
      "a bundle whose program runs pods is placed kubernetes. A RoleBinding is refused that takes in another bundle's program, or gives one a role that the manifest does not hold. " +
      "What cluster.toml declares a bundle is started with, its manifest states (ADR-0074 §4): its image, held by the digest, its command, " +
      "arguments, variables and limits, and whether it runs to completion. One that is missing or differs is refused by its name. What a manifest adds is its " +
      "operator's. The bundle is the manifest's only workload, or of several the one that has the bundle's name or the one its placement row " +
      "gives (name), and of that one's containers the only one, or the one the row names (container). " +
      "The state that a kubernetes bundle declares is a claim of its name, which that container has at /data and one pod at a time has (ADR-0078 §4). A manifest that gives it another, or none, is refused, with what to write. " +
      "What the gateway serves is written beside the manifest of the kubernetes bundle that runs it, from cluster.toml as it is now: ConfigMap cloister-gateway, which its " +
      "container has at /etc/cloister (ADR-0090 §4). The copy of that manifest says which it is in an annotation of its pods, so once an edit has changed it, applying the " +
      "directory starts a pod that serves the edit. A manifest that gives the gateway something else to serve, or whose pod would stay, is refused, with what to write. " +
      "For both kinds, the in-cluster addresses in each container's " +
      "environment (resolved through envFrom, env, valueFrom and variable " +
      "references, for a ConfigMap or Secret that any manifest read in this run " +
      "applies in the pod's namespace, so one kept in a file of its own is read " +
      "when the placement row lists that file), args and " +
      "command are held to the declared connections: an " +
      "address naming another bundle with no declared connection, or on a " +
      "port no declared connection reaches, fails the build. So does a cluster " +
      "DNS name no connection declares: a connection may target a Service " +
      "cloister does not place (kubernetesService), and the message says what " +
      "to declare. So do a cluster DNS name in a kubernetes bundle's namespace " +
      "that is no Service of that bundle's, or one that presents no port a declared " +
      "connection reaches, and an object another bundle's " +
      "manifest puts in that namespace. An address is " +
      "any host, in a URL, a DSN or a bare host:port; values are never " +
      "printed. What the check cannot read is printed as a note that starts with " +
      "its kind: a ConfigMap or Secret reference that resolves to nothing, a " +
      "declared connection that neither a value nor a NetworkPolicy of the manifest names, or a port " +
      "with expose = \"edge\" at which the " +
      "manifest admits only the declared callers, a Namespace of a kubernetes bundle that asks for no " +
      "level, what a manifest does not show of a bundle's start or of its state, a command or arguments that only the manifest states, " +
      "or what a manifest says to a driver of the cluster's for a volume (csi, volumeAttributes) (unknown). --fail-on refuses the " +
      "kinds it names, before anything is written. ADR-0069 §1, ADR-0070 §2-4. With --locked, an image that a container runs or a pod has " +
      "as a volume is refused where it has no digest, or is its bundle's by another digest, before anything is written. " +
      "A bundle's image is the one every placement runs, by the digest cluster.toml writes or " +
      "cluster.lock.toml pins (ADR-0083 §1, §5).",
    flags: [
      { flag: "--out", value: "<dir>", required: true, summary: "output directory (may exist, but only with files this run writes)" },
      { flag: "--env", value: "<name>", default: "local", summary: "environment whose placements and targets are lowered" },
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory holding cluster.toml" },
      { flag: "--locked", summary: "refuse an image that is not pinned by digest, or is its bundle's by another digest (ADR-0083 §5)" },
      { flag: "--fail-on", value: "<kinds>", summary: "exit 3, with nothing written, when a note of these kinds is reported: unknown (for CI). Exit 1 means the manifests were refused or could not be read, 2 that it was called wrongly" },
    ],
    seeAlso: "docs/adr/0070-placements-and-channel-strength.md",
  },
  {
    name: "cluster graph",
    standalone: true,
    usage: "cloister cluster graph [--env <name>] [--dir <path>] [--json]",
    summary: "Show every declared edge, what leaves the cluster, and what holds each",
    detail:
      "Reads cluster.toml and prints one graph: every [[connections]] row that has a target " +
      "in --env. For each edge it says what carries it where it " +
      "runs, its strength (none, policy or capability: what stops a bundle that is not the " +
      "declared caller), and the mechanism in a sentence. A strength is what the emitter " +
      "for that placement writes today, never what is intended: an edge nothing enforces " +
      "is shown as none, with the reason. An edge between two bundles of one host is a " +
      "service binding inside that workerd: it is read from the declaration, for the config " +
      "`cluster generate` renders for the gateway's host, and is none inside any other host, " +
      "whose config nothing renders (ADR-0089 §4). An edge below its minStrength is marked. " +
      "Strength is reachability, not the isolation boundary under it: two compose " +
      "containers and two microVMs can both be capability, though the containers share " +
      "the host kernel (ADR-0070 §3, amendment of 2026-11-20). Each edge's role comes " +
      "from the tiers of its two ends: a wire runs from the hypervisor tier to the " +
      "cluster tier, a peer joins two bundles of one tier, and an upward edge runs from " +
      "the cluster tier to the hypervisor tier (ADR-0075 §9, §10). A " +
      "connection with no target in --env is listed, not dropped. After the edges comes " +
      "each bundle that --env places, and whether it leaves the cluster: one that declares " +
      "outside in [bundles.external] is given a way out, and any other is shown with the " +
      "strength of what keeps it from one (ADR-0078 §10). Nothing is written or started. " +
      "ADR-0075.",
    flags: [
      { flag: "--env", value: "<name>", default: "local", summary: "environment whose connection targets and placements are read" },
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory holding cluster.toml" },
      { flag: "--json", summary: "print the graph as JSON: the Graph format in schema/cli.schema.json, versioned by formatVersion" },
    ],
    seeAlso: "docs/adr/0075-one-graph.md",
  },
  {
    name: "cluster lower",
    standalone: true,
    usage: "cloister cluster lower [--env <name>] [--dir <path>]",
    summary: "Write what runs each bundle on Kubernetes, Knative or Cloud Run, from cluster.toml",
    detail:
      "For each bundle placed \"kubernetes\", \"knative\" or \"cloudRun\" in --env, writes the file " +
      "its placement row names as its manifest, from the bundle as cluster.toml declares it, and never a " +
      "file the row lists in extraManifests, which is the operator's. On kubernetes: " +
      "a Deployment and a Service, or a Job when the bundle has runs = \"job\", and where it has " +
      "a port with expose = \"edge\" a NetworkPolicy that admits every source to it, for you to " +
      "narrow. The state that a bundle there declares is a claim of its name, which its container has at /data " +
      "and one pod at a time has (ADR-0078 §4): write in it how much this environment needs. The bundle that runs the gateway has what that serves at /etc/cloister, a ConfigMap that `cluster k8s` writes (ADR-0090 §4). On knative: " +
      "a Knative Service. On cloudRun: the Terraform of a Cloud Run service, or of a job when the " +
      "bundle has runs = \"job\", under a service account of its own that may read each secret the " +
      "bundle is given and call each bundle its connections reach (ADR-0070 §2). The file's header lists " +
      "what your module gives it, such as the region, and what to ask the owner of a service that another " +
      "team runs. A row there that names no manifest is of a service " +
      "that your own configuration describes. A port is dialled on the number its placement row gives " +
      "([[bundles.placements.ports]]) and listened on at the bundle's own number, so a " +
      "Knative Service is dialled on 80, a Cloud Run service on 443, and a Kubernetes Service maps port to targetPort. " +
      "The same row may set expose for that placement only, so a port that is \"edge\" " +
      "as deployed can be \"cluster\" on a local cluster. " +
      "If any bundle cannot be lowered, nothing is written. cluster.toml is the only declaration " +
      "read, so a hand-written file and one drafted by `inspect --draft` are lowered the same way. " +
      "The image is the one every placement runs: the bundle's own, else the one a producer " +
      "publishes for it, else the one the inputs that run in it name, as cluster.lock.toml " +
      "records them, by the digest the declaration writes or the lock pins (ADR-0083). A bundle " +
      "with none of these is refused. The entry point, args and " +
      "literal env values are written as declared, and so " +
      "are the CPU and memory limits ([bundles.external.limits]), as the container's " +
      "resources.limits, which its requests default to (ADR-0088). A pod's container keeps " +
      "none of root's rights unless the bundle declares needsRoot = true, and the " +
      "file's header says which (ADR-0078 §11). A pod holds a token for the cluster's API server only " +
      "where the bundle declares a connection to that server (ADR-0078 §14). An " +
      "env row bound to a connection is set to that connection's address in this " +
      "placement, plus its path, and an argument or a value that names a connection " +
      "(${CLOISTER_CONNECTION_ADDR_<connection>} is its host and port) is given its address " +
      "there. An env row bound to a secret becomes a reference to a Secret's key, or to a version of a " +
      "secret in Secret Manager, and the file says which to create. Its name and key are the env row's, " +
      "unless the placement row names another for that variable ([[bundles.placements.secrets]]): " +
      "a secret may be called something else in each environment, and a variable that is text " +
      "or an address elsewhere may be a secret in this one. A file that already exists is never " +
      "overwritten: remove one that nobody has edited to have it written anew. Nothing is applied. Then run `cluster k8s`: it holds " +
      "what these manifests start and the addresses in them to cluster.toml, and writes the NetworkPolicies. For cloudRun, " +
      "plan your module instead, and give the plan to `cloister inspect --terraform`, which holds it to cluster.toml. An " +
      "address that crosses placements is refused. A bundle that is a Service's name, one on " +
      "kubernetes that exposes a port and every bundle on knative, which Knative serves at a " +
      "Kubernetes Service of its name, is named as Kubernetes names a Service: a DNS-1035 " +
      "label, which starts with a letter. ADR-0074 §7.",
    flags: [
      { flag: "--env", value: "<name>", default: "local", summary: "environment whose kubernetes, knative and cloudRun placements are lowered" },
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory holding cluster.toml" },
    ],
    seeAlso: "docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md",
  },
  {
    name: "inspect",
    standalone: true,
    usage: "cloister inspect [--terraform <file>] [--wrangler <file>]... [--crd <file>]... [--mapping <file>]... [--dir <path>] [--env <name> [--locked]] [--json] [--fail-on <kinds>] | cloister inspect --terraform <file> --draft --env <name> [--with-values] [--crd <file>]... [--mapping <file>]... [--local <env> [--local-kind <kind>]] [--container <workload>=<container>]... [--bundle <workload>=<name>]... [--name <name>]",
    summary: "Report what a rendered Terraform document and wrangler configs describe, beside cluster.toml",
    detail:
      "Reads the output of `terraform show -json` (or `tofu show -json`), state or " +
      "plan, and/or wrangler configs (where a Worker's bindings live), and lists the " +
      "workloads, bindings, routes, tunnels and storage they describe. With a cluster.toml it also reports, for each declared connection, " +
      "whether the document shows a matching binding or dial, and lists bindings between " +
      "workloads that cluster.toml does not declare. Read-only: it runs no tool and " +
      "writes nothing. Discovered resources are facts, never grants. Only an " +
      "allowlist of non-secret attributes is read, and a file tracked by git is " +
      "refused, because a rendered document prints secrets in plain text. " +
      "The attributes read are a data mapping validated against the provider's " +
      "published schema, and relations are exact joins. In a plan document, a relation " +
      "whose value is unknown until apply may resolve through the configuration's " +
      "references, only when exactly one referenced resource has the target type. " +
      "Cloudflare resource types, Google Cloud Run services and jobs (with their invoker " +
      "member rows, and what each one dials, read from its containers' env and args and " +
      "from the Cloud SQL instances it is given), Cloud SQL instances and Cloud Tasks queues, " +
      "what the configuration looks up of a Cloud Run service, a Cloud SQL instance or a project, and " +
      "wrangler.toml / wrangler.json are read today. With a cluster.toml, each " +
      "declared connection is also compared with what the inputs say a service " +
      "dials: evidenced, unknown, or undeclared, plus the services cluster.toml " +
      "does not list. Each exposed port's `expose` is compared with what the inputs say " +
      "about reaching the workload from outside its network (Cloud Run's ingress): " +
      "evidenced, unknown, or contradicted when the two disagree. " +
      "With --env and --locked, each workload's image is held to the digest cluster.toml writes or " +
      "cluster.lock.toml pins for its bundle, as `cluster up --locked` and `cluster k8s --locked` hold what " +
      "they run: any other image, the same tag included, is contradicted (ADR-0083 §5). " +
      "With --draft it prints a cluster.toml instead: one bundle per " +
      "workload and one connection per edge the inputs imply. A bundle carries what the " +
      "workload is started with: image, args, whether it is a service or a job, and env. " +
      "An env value is drafted as what it is: a literal, a binding to a connection (an " +
      "address, which differs per placement), or a secret, by its name in --env. Where an argument, or " +
      "a value with more in it, has such an address, the connection's name is drafted in " +
      "its place. A value that the inputs do not show to be the same in every environment " +
      "(one taken from a variable of the root module, or written in a `dynamic` block) is not drafted and is " +
      "named in the header; --with-values drafts it as --env has it. Text that a module is given " +
      "is drafted, and named there too. From a plan, env is read " +
      "from the configuration, so it is found even when the provider marks the whole " +
      "block sensitive. --local <env> adds a kubernetes placement for a second " +
      "environment, which `cluster lower` then writes manifests for. A bundle is one " +
      "container: a workload that runs several is drafted from the one the platform says " +
      "serves, and where the inputs do not say which (a Cloud Run job, a pod), only from " +
      "the one --container names. A bundle is named after its workload, or as --bundle " +
      "says, and then the workload's name is what the bundle is called in --env, " +
      "written on that placement row. The draft is printed, never written, and an " +
      "existing cluster.toml is not read. Its header lists what the inputs did not show: " +
      "an env block marked sensitive, a port that was assumed, an edge that no connection " +
      "is drafted for, a resource type no mapping reads. Committing the draft is what " +
      "makes it a declaration. A checkout supplies the CRDs and entries for kinds cloister " +
      "does not ship in cluster.toml's [inspect], or for one run with --crd and --mapping; " +
      "the report says what checked each kind. ADR-0073, ADR-0074.",
    flags: [
      { flag: "--terraform", value: "<file>", summary: "`terraform show -json` output (state or plan); must not be tracked by git" },
      { flag: "--wrangler", value: "<file>", repeatable: true, summary: "a wrangler.toml or wrangler.json to read bindings from (at least one of --terraform / --wrangler is required)" },
      { flag: "--crd", value: "<file>", repeatable: true, summary: "a CRD to check a kind cloister ships no schema for against, for this run. It may only add kinds: replacing one is declared in cluster.toml's [[inspect.crds]]" },
      { flag: "--mapping", value: "<file>", repeatable: true, summary: "a mapping file of entries for kinds of object a resource holds whole, for this run. cluster.toml's [inspect] mappings names the checkout's own" },
      { flag: "--dir", value: "<path>", summary: "cluster directory holding cluster.toml (default: the current directory, if it has one)" },
      { flag: "--env", value: "<name>", summary: "the environment these inputs describe; declared connections are compared for that environment only (default: every environment)" },
      { flag: "--locked", summary: "with --env: hold each workload's image to the digest cluster.toml writes or cluster.lock.toml pins for its bundle; any other image is contradicted (ADR-0083 §5)" },
      { flag: "--json", summary: "print the report as JSON: the InspectReport format in schema/cli.schema.json, versioned by formatVersion" },
      { flag: "--fail-on", value: "<kinds>", summary: "exit 3 when a finding of these kinds is reported, a comma list of undeclared, contradicted, unknown (for CI). Needs a cluster.toml. Exit 1 means the check could not run, 2 that it was called wrongly" },
      { flag: "--draft", summary: "print a cluster.toml drafted from --terraform, for you to review and commit; needs --env" },
      { flag: "--with-values", summary: "with --draft: also draft each env value that the inputs show and do not show to be the same in every environment, as --env has it. One may be a secret that they do not mark as one: read the draft before you commit it" },
      { flag: "--local", value: "<env>", summary: "with --draft: also place every bundle in this environment, for `cluster lower`" },
      { flag: "--local-kind", value: "<kind>", summary: "with --local: kubernetes (default) or knative. A job is always placed kubernetes" },
      { flag: "--container", value: "<workload>=<container>", repeatable: true, summary: "with --draft: the container a workload is drafted from, where the inputs do not say which is its main one; once per workload. A container with no name is #1, #2 by its place. Refused when it names a workload not drafted, a container the workload does not run, or one other than the container that serves" },
      { flag: "--bundle", value: "<workload>=<name>", repeatable: true, summary: "with --draft: the bundle a workload is drafted as, where the inputs call it something else; once per workload. The workload's name is written as `name` on its --env placement row. Refused when it names a workload not drafted, a name that is not a DNS label, or one another workload is drafted as" },
      { flag: "--name", value: "<name>", summary: "with --draft: the cluster name in [metadata] (default: drafted)" },
    ],
    seeAlso: "docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md",
  },
  {
    name: "artifacts pull",
    usage: "cloister artifacts pull [<input>...] [--dir <path>] [--print] [--yes] [--allow-unpinned]",
    summary: "Acquire lockfile-pinned OCI artifacts",
    detail:
      "Pulls every image the cluster directory's cluster.lock.toml pins into the local container store, so " +
      "`cloister cluster up`, which emits pull_policy: never, can boot offline. The store " +
      "is the one `cluster up` starts from: $CONTAINER_CMD, else the engine its compose " +
      "runtime drives. That includes each image a multi-image producer names for a bundle " +
      "in [[inputs.<input>.ociBundles]], and each operator image the lock pins in " +
      "[[images]], pulled by its digest. Naming inputs pulls only theirs. It shows the plan " +
      "and asks before downloading; without a terminal to ask on, it refuses unless --yes " +
      "is given. A tag-pinned or bare reference is refused unless --allow-unpinned is " +
      "given too: consent to download is not consent to weaker provenance. Each pull " +
      "runs in a process group of its own, with no terminal to read: SIGINT (Ctrl-C), " +
      "SIGTERM, SIGHUP and SIGQUIT stop the pull that runs, start no other, say how " +
      `many images were pulled, and end the command by the signal, ${SIGNAL_END}.`,
    arguments: [
      { name: "<input>", repeatable: true, summary: "an input whose images to pull (default: every input). Naming inputs does not weaken the check on the others' references" },
    ],
    flags: [
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory holding cluster.toml and cluster.lock.toml" },
      { flag: "--print", summary: "show the plan and download nothing" },
      { flag: "--yes", short: "-y", summary: "approve the plan shown (required without a terminal)" },
      { flag: "--allow-unpinned", summary: "permit tag-pinned or bare references, which are not content-addressed" },
    ],
  },
  { name: "runtime plan", usage: "cloister runtime plan <bundle> --workspace <absolute-path> [options]",
    summary: "Emit a fail-closed host launch plan",
    arguments: [{ name: "<bundle>", required: true, summary: "the bundle to plan, as cluster.toml names it" }],
    flags: [
      { flag: "--workspace", value: "<abs>", required: true, summary: "workspace the plan is scoped to" },
      { flag: "--control-socket", value: "<path>", summary: "host-runtime control socket (default: /tmp/cloister-host-runtime/<bundle>.sock)" },
      { flag: "--env", value: "<name>", default: "local", summary: "environment whose connection targets are lowered" },
      { flag: "--channel-dir", value: "<abs>", default: "/tmp/cloister-host-runtime/ch", summary: "directory of declared-channel sockets" },
      { flag: "--dir", value: "<path>", default: ".", summary: "cluster directory holding cluster.toml and cluster.lock.toml" },
      { flag: "--output", value: "<path>", summary: "write the JSON plan here" },
    ] },
  {
    name: "runtime install",
    usage: "cloister runtime install",
    summary: "Build and install the experimental compatibility runtime",
    detail:
      "Builds the native confinement helper and host runtime, copies them into " +
      "~/.local/libexec/cloister (or CLOISTER_LIBEXEC_DIR), and writes a provider " +
      "record containing their SHA-256 digests. Runtime commands verify those " +
      "digests before execution. Each build runs in a process group of its own, " +
      "as does the CAS volume's provisioning on macOS: SIGINT (Ctrl-C), SIGTERM, " +
      "SIGHUP and SIGQUIT stop the one that runs, or the worker's download, leave " +
      `the installed files as they were, and end the command by the signal, ${SIGNAL_END}.`,
  },
  { name: "runtime import", usage: "cloister runtime import (--bundle <name> [--dir <cluster>] [--layout <dir>] [--image <sha256:…>] | --layout <dir> --image <sha256:…> | --from-registry <reference>) [--symlinks preserve|refuse|resolve]",
    summary: "Import a digest-pinned OCI image (layout or registry) as a microVM rootfs",
    detail:
      "With --bundle, imports the image that bundle runs, which cluster.toml decides " +
      "(ADR-0083 §1), at the digest cluster.lock.toml pins for it, and records the resulting " +
      "blake3-256 rootfs on that pin's row as a rootfs row for the platform LLO reports (other " +
      "platforms' rows are kept). The pin is the row that decided the image: [[images]] for an " +
      "operator's image that names a registry or is written by digest, [[localBuilds]] for a " +
      "local build (a name with neither), the " +
      "[[inputs.<input>.ociBundles]] row naming the bundle when a producer publishes several " +
      "images, else [inputs.<input>.oci] of the input that runs in it. --image may be omitted, " +
      "and must equal the pinned digest if given. `runtime plan` and `cluster up` run the row " +
      "for the host runtime's guest platform. Idempotent. With --bundle and no --layout, the " +
      "pinned `[registry/]repository@sha256:…` is pulled (anonymous HTTPS, public images " +
      "only; a tag-only or unpinned image is refused), as `cluster up` pulls an image written " +
      "by digest: a name with no registry is Docker Hub's, and every byte is checked against " +
      "the digest. A local build is never pulled: it is imported from its layout. " +
      "Without --bundle, imports the image a layout and digest (--layout with --image) or a " +
      "registry reference (--from-registry) names, prints LLO's import record and writes nothing. " +
      "The importer runs in a process group of its own: SIGINT (Ctrl-C), SIGTERM, SIGHUP and " +
      `SIGQUIT stop it, record nothing, and end the command by the signal, ${SIGNAL_END}.`,
    flags: [
      { flag: "--layout", value: "<dir>", summary: "an OCI image layout (oci-layout + blobs/sha256); not a docker store. With --bundle, omit it to pull the pinned image by its digest (never a local build)" },
      { flag: "--bundle", value: "<name>", summary: "record the rootfs for this bundle in cluster.lock.toml" },
      { flag: "--dir", value: "<cluster>", summary: "with --bundle: cluster directory holding cluster.toml and cluster.lock.toml (default: the current directory)" },
      { flag: "--image", value: "<sha256:…>", summary: "index or manifest digest to import; tags are refused (with --bundle: defaults to the locked digest)" },
      { flag: "--from-registry", value: "<reference>", summary: "without --bundle: pull `[registry/]repository@sha256:…` instead of reading a layout (anonymous HTTPS, public images only)" },
      { flag: "--symlinks", value: "<preserve|refuse|resolve>", default: "preserve", summary: "keep links as links, refuse them, or copy in-image targets; recorded in the lock when not the default" },
    ] },
  { name: "runtime run", usage: "cloister runtime run [--stop-on-stdin-eof] <plan>",
    summary: "Run a compatibility plan or LLO execution envelope",
    detail:
      "With CLOISTER_LLO_CONTROL_SOCKET unset, the compatibility runtime runs the plan: " +
      "cloister starts the host runtime and ends with its status once it has ended (1 for " +
      "a run failure, 2 for a launch refusal, 124 for a run stopped at its wall-clock " +
      "ceiling, 128 plus a signal's number for a host runtime that signal ended). SIGINT, " +
      "SIGTERM, SIGHUP and SIGQUIT are passed to the host runtime, which cancels the run, " +
      "and any other request to stop as SIGTERM; a second request reports progress, and " +
      "a third SIGKILLs the host runtime (a krun worker from LLO 0.31 or later exits with " +
      "it). cloister holds the host runtime's standard input, so the run stops if " +
      "cloister is killed.\n\n" +
      "With CLOISTER_LLO_CONTROL_SOCKET set, LLO runs the execution envelope, and cloister " +
      "waits for the run however long it runs: LLO holds it to the wall-clock ceiling its " +
      "grant resolves (ADR-0071 §4). A request to stop asks LLO to cancel the run, and so " +
      "does losing sight of it. Once the run has ended, cloister collects its receipt, " +
      "verifies it, prints it and releases the run; a run whose receipt was not printed " +
      "is kept, and the commands that read and release it are named. A third request " +
      "stops the wait and leaves the run to LLO. Ends with 0 for a run that succeeded and " +
      "whose receipt was printed and released, and 1 for any other end. If cloister is " +
      "killed, the run goes on until it ends or reaches its ceiling.\n\n" +
      `On either provider, a stop ends cloister by its signal, ${SIGNAL_END}, whatever the ` +
      "run did then. Standard input closing under --stop-on-stdin-eof ends it with " +
      "SIGTERM's status, 143, the reader of its output going with 141, and the third " +
      "request with 1.",
    arguments: [{ name: "<plan>", required: true, summary: "a host launch plan (`runtime plan --output`), or an LLO execution envelope when CLOISTER_LLO_CONTROL_SOCKET is set" }],
    flags: [
      { flag: "--stop-on-stdin-eof", summary: "stop the run when standard input closes, as a SIGTERM does" },
    ] },
  { name: "runtime inspect", usage: "cloister runtime inspect <run-id> [<after-sequence>]",
    summary: "Inspect LLO execution events",
    arguments: [
      { name: "<run-id>", required: true, summary: "the run to inspect" },
      { name: "<after-sequence>", summary: "list only the events after this sequence number (default: 0, every event)" },
    ] },
  { name: "runtime collect", usage: "cloister runtime collect <run-id>",
    summary: "Collect an LLO terminal receipt",
    arguments: [{ name: "<run-id>", required: true, summary: "the run whose receipt to collect" }] },
  { name: "runtime cancel", usage: "cloister runtime cancel <run-id> --idempotency-key <key>",
    summary: "Cancel an LLO execution",
    arguments: [{ name: "<run-id>", required: true, summary: "the run to cancel" }],
    flags: [{ flag: "--idempotency-key", value: "<key>", required: true, summary: "the cancel request's idempotency key" }] },
  { name: "runtime cleanup", usage: "cloister runtime cleanup <run-id> --idempotency-key <key>",
    summary: "Release LLO execution resources",
    arguments: [{ name: "<run-id>", required: true, summary: "the run whose resources to release" }],
    flags: [{ flag: "--idempotency-key", value: "<key>", required: true, summary: "the cleanup request's idempotency key" }] },
  { name: "runtime doctor", usage: "cloister runtime doctor [--json]",
    summary: "Check runtime prerequisites and storage",
    flags: [{ flag: "--json", summary: "print one machine-readable report" }] },
  { name: "runtime storage init", usage: "cloister runtime storage init --idempotency-key <key> [--backend native|microVm]",
    summary: "Provision storage through the LLO provider",
    flags: [
      { flag: "--idempotency-key", value: "<key>", required: true, summary: "the provision request's idempotency key" },
      { flag: "--backend", value: "<native|microVm>", default: "microVm", summary: "the storage backend to provision" },
    ] },
  { name: "runtime storage status", usage: "cloister runtime storage status [--json]",
    summary: "Show bounded storage state without changing it",
    flags: [{ flag: "--json", summary: "print one machine-readable status object" }] },
];

/**
 * Per-command help, derived.
 *
 * `cloister run` used to hardcode its own option list, which is how `--harness-bin`
 * could be declared, documented and parsed while `cloister run --help` did not
 * mention it — the same defect as the top-level list, one level down. Both help
 * texts and the docs page now read from this one declaration.
 *
 * @param {string} name
 * @returns {string}
 */
/** A flag as help and the reference page show it: `-y, --yes`, `--dir <path>`. */
export const flagLabel = (f) => `${f.short ? `${f.short}, ` : ""}${f.flag}${f.value ? ` ${f.value}` : ""}`;

/** An argument as help and the reference page show it: `<ref>`, `<input>...`. */
export const argumentLabel = (a) => `${a.name}${a.repeatable ? "..." : ""}`;

export function renderCommandHelp(name) {
  const c = COMMANDS.find((x) => x.name === name);
  if (!c) throw new Error(`no declared command ${JSON.stringify(name)}`);
  const lines = [`Usage: ${c.usage}`, "", c.detail ?? c.summary, ""];
  const required = (c.flags ?? []).filter((f) => f.required);
  const optional = (c.flags ?? []).filter((f) => !f.required);
  const args = c.arguments ?? [];
  const width = Math.max(
    ...(c.flags ?? []).map((f) => flagLabel(f).length),
    ...args.map((a) => argumentLabel(a).length),
    10,
  ) + 2;
  // A declared default is shown from the declaration, so the text cannot
  // name one default while the parser applies another (cli/lib/flags.mjs).
  const row = (f) => `  ${flagLabel(f).padEnd(width)} ${f.summary}${f.repeatable ? " (repeatable)" : ""}${f.default !== undefined ? ` (default: ${f.default})` : ""}`;
  const argumentRow = (a) => `  ${argumentLabel(a).padEnd(width)} ${a.summary}${a.required ? " (required)" : ""}`;
  if (args.length) { lines.push("Arguments:", ...args.map(argumentRow), ""); }
  if (required.length) { lines.push("Required:", ...required.map(row), ""); }
  if (optional.length) { lines.push("Options:", ...optional.map(row), ""); }
  lines.push("  --help".padEnd(width + 2) + " this text — mints nothing, writes nothing", "");
  if (c.examples?.length) { lines.push("Examples:", ...c.examples.map((e) => `  ${e}`), ""); }
  return lines.join("\n");
}

/**
 * The declared command `argv` names: the longest `name` whose words begin it.
 * Undefined when none does.
 *
 * @param {string[]} argv the arguments after the global options
 */
export function commandFor(argv) {
  let best;
  for (const c of COMMANDS) {
    const words = c.name.split(" ");
    if (words.every((w, i) => argv[i] === w) && (!best || words.length > best.name.split(" ").length)) best = c;
  }
  return best;
}

/**
 * The commands the one-file build runs (gen/bundle.mjs). A command is here
 * because it reads nothing from a cloister checkout and needs nothing but
 * Node, and gen/test/bundle.test.mjs runs each one from an empty directory.
 * Every other command, run from that file, refuses by name.
 */
export const STANDALONE = Object.freeze(COMMANDS.filter((c) => c.standalone).map((c) => c.name));

/** The top-level help text, derived. Colour is applied by the caller, not here. */
export function renderHelp() {
  const width = Math.max(...COMMANDS.map((c) => c.name.length)) + 12;
  const lines = ["Usage: cloister <command> [options]", "", "Commands:"];
  for (const c of COMMANDS) {
    lines.push(`  ${`cloister ${c.name} ...`.padEnd(width)} ${c.summary}`);
  }
  const optionWidth = Math.max(
    ...GLOBAL_OPTIONS.map((option) => `${option.flag} ${option.value ?? ""}`.trim().length),
  ) + 2;
  lines.push("", "Global options:");
  for (const option of GLOBAL_OPTIONS) {
    const label = `${option.flag} ${option.value ?? ""}`.trim();
    lines.push(`  ${label.padEnd(optionWidth)} ${option.summary}`);
  }
  lines.push("", "Run `cloister <command> --help` for command-specific options.");
  if (globalThis.__CLOISTER_BUNDLE__ === true) {
    lines.push(`This is the one-file build. It runs: ${STANDALONE.join(", ")}. The others need a cloister checkout.`);
  }
  return lines.join("\n");
}
