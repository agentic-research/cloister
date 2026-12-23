#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister run` — execute a harness confined to the repos you name, and
// nothing else.
//
//     cloister run --harness claude-code --repo /abs/path/to/repo
//     cloister run --harness claude-code --repo /abs/api --repo /abs/shared
//
// This is a DOOR, deliberately. The orchestration — make the run's
// certificate authority, build the declared default-deny confinement profile,
// exec the harness under nono (Seatbelt on macOS, Landlock on Linux) — lives
// in cli/lib/harness/launch.mjs, and this file calls it IN-PROCESS.
//
// It used to spawn `node dev/harness-dev.mjs` and hand its already-parsed
// flags over as environment variables. That round-trip is where orchestration
// stops being first-party: every value crossing it becomes an untyped string,
// and `--repo a --repo b` — the shape of the confinement — depended on a JSON
// blob surviving an env var whose name had to match on both sides. A typo in
// that name is a silently unconfined run.
//
// Taskfile aliases delegate to this command; they do not own a second launch
// path.
//
// ── What the confinement actually gives you ────────────────────────────────
//
// Verified on macOS, and worth stating precisely because "sandboxed" is a word
// people use loosely:
//
//   each --repo you name         readable + writable
//   this checkout                reached by no grant, and refused as a --repo:
//                                it serves the run, and holds its keys and the
//                                code wrangler dev reloads (ADR-0042)
//   ~/.ssh, ~/.aws, $HOME        EPERM — kernel-denied, not ENOENT, so the
//                                boundary does not leak whether a path exists;
//                                a grant that would reach a credential
//                                directory refuses the run
//   ANY OTHER REPO on the box    EPERM — this is the "and nothing else" half
//   outbound network             EPERM before any packet leaves
//   127.0.0.1, the shim's port   reachable to dial, never to listen on —
//                                cloister is the ONLY egress, which is what
//                                makes tool delivery go through it
//
// ── What the run's identity commits to ─────────────────────────────────────
//
// The confinement/v1 manifest whose digest the run's dev certificate commits
// is the one declaration its sandbox applies: cloister-harness checks the
// commitment, compiles the manifest into the kernel's rules, and is given no
// other list of grants (ADR-0042, amended 2026-12-22). So the manifest names
// every grant above by the path the kernel resolves, and the shim's port, and
// its digest names the repos you pass and the run's own scratch directory:
// each run's differs. Asserted in cli/test/harness/confinement-shape.test.mjs.

import { existsSync, statSync } from "node:fs";
import { resolve, isAbsolute, dirname } from "node:path";
import { helpFor } from "../help.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";
import { renderCommandHelp } from "../surface.mjs";
import { fileURLToPath } from "node:url";
import { StopRequested } from "../lib/child-processes.mjs";
import {
  describeRun, launch, validateWorkdirSet, LaunchUsageError, PreconditionError,
} from "../lib/harness/launch.mjs";
import { skillRefusal } from "../lib/harness/skills.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export class RunUsageError extends Error {}


/**
 * Parse `cloister run`'s arguments from its declaration in cli/surface.mjs
 * (cli/lib/flags.mjs, ADR-0077 Part 3). `--repo` repeats, and each one is
 * kept in the order given: the first is the harness's working directory.
 * What follows `--` belongs to the harness, verbatim, so a prompt holding
 * --flags reaches it unmangled.
 *
 * @param {string[]} argv
 * @returns {{repos:string[], harness:string|null, harnessBin:string|null, dryRun:boolean,
 *            passthrough:string[], sandbox:boolean, harnessArgs:string[], deprecatedTarget:boolean}}
 */
export function parseArgs(argv) {
  let flags;
  try {
    flags = parseFlags("run", argv);
  } catch (error) {
    if (error instanceof FlagsError) throw new RunUsageError(error.message);
    throw error;
  }
  if (flags.harness !== undefined && flags.target !== undefined && flags.harness !== flags.target) {
    throw new RunUsageError("--harness and --target cannot select different harnesses");
  }
  return {
    repos: flags.repo,
    harness: flags.harness ?? flags.target ?? null,
    harnessBin: flags.harnessBin ?? null,
    dryRun: flags.dryRun,
    // The launcher reads these two as the flags they are.
    passthrough: [...(flags.setupOnly ? ["--setup-only"] : []), ...(flags.audit ? ["--audit"] : [])],
    sandbox: !flags.noSandbox,
    harnessArgs: flags.passthrough,
    deprecatedTarget: flags.target !== undefined,
  };
}

/**
 * Validate one --repo value.
 *
 * Absolute is REQUIRED rather than resolved-from-cwd. A relative path would be
 * resolved against wherever the command was typed, and the resulting confinement
 * boundary is the one thing a user must not have to infer — getting it wrong
 * silently means confining the harness to the wrong tree, which looks like it
 * worked.
 */
export function validateRepo(repo) {
  if (!repo) {
    throw new RunUsageError(
      "--repo is required: name the ONLY directory the harness may touch",
    );
  }
  if (!isAbsolute(repo)) {
    throw new RunUsageError(
      `--repo must be absolute, got ${JSON.stringify(repo)}. The confinement ` +
      `boundary is not something to resolve against the current directory.`,
    );
  }
  if (!existsSync(repo)) {
    throw new RunUsageError(`--repo does not exist: ${repo}`);
  }
  if (!statSync(repo).isDirectory()) {
    throw new RunUsageError(`--repo is not a directory: ${repo}`);
  }
  return resolve(repo);
}

/**
 * Validate the whole --repo set, in the order given.
 *
 * The FIRST repo is the primary workspace: it becomes the harness's cwd, so it
 * is the one a bare relative path inside the harness resolves against. Order is
 * therefore meaningful and is preserved, not sorted.
 *
 * Per-value checks (absolute, exists, is a directory) are `--repo`'s own syntax
 * and live above. The SET rules — no duplicates, no nesting — are a property of
 * the confinement, so they live in the pipeline and every door gets them; this
 * only supplies the flag's vocabulary and re-raises in the CLI's error type.
 */
export function validateRepos(repos) {
  if (!repos || repos.length === 0) validateRepo(null); // throws, named
  try {
    return validateWorkdirSet(repos.map(validateRepo), "--repo");
  } catch (e) {
    if (e instanceof LaunchUsageError) throw new RunUsageError(e.message);
    throw e;
  }
}

/**
 * What a confined harness's environment holds, as the run's policy states it
 * (`describeRun`): the names it keeps of the operator's, in every mode its
 * target declares and in each one alone, and the ones the run sets. No other
 * variable reaches it (ADR-0064, amended 2026-12-22).
 *
 * @param {Record<string, {keep: string[], set: string[]}>} environment  by mode
 * @returns {string[]}
 */
function environmentLines(environment) {
  const modes = Object.entries(environment);
  if (modes.length === 0) return [];
  const [, first] = modes[0];
  const everyMode = first.keep.filter((name) => modes.every(([, names]) => names.keep.includes(name)));
  const lines = wrapped("  environment:  yours, reduced to ", everyMode);
  for (const [mode, names] of modes) {
    const more = names.keep.filter((name) => !everyMode.includes(name));
    if (more.length) lines.push(...wrapped(`                and in ${mode}, `, more));
  }
  lines.push(...wrapped("                set by the run: ", first.set), "                and no other variable");
  return lines;
}

/**
 * `words` after `lead`, comma-separated, in lines no wider than 80 columns,
 * each line after the first indented to the dry run's second column.
 *
 * @param {string} lead
 * @param {string[]} words
 */
function wrapped(lead, words) {
  const lines = [lead];
  words.forEach((word, at) => {
    const piece = `${word}${at < words.length - 1 ? "," : ""}`;
    const last = lines.length - 1;
    const fresh = lines[last] === lead;
    if (!fresh && lines[last].length + 1 + piece.length > 80) lines.push(`${" ".repeat(16)}${piece}`);
    else lines[last] = `${lines[last]}${fresh ? "" : " "}${piece}`;
  });
  return lines;
}

/**
 * What a dry run prints: the boundary a run of this command would have, read
 * from the declaration a run reads (`describeRun`, ../lib/harness/launch.mjs).
 *
 * Every line is what a run would do. It printed the same lines whatever was
 * asked: the kernel's denials for a run with `--no-sandbox`, which confines
 * nothing, a harness nobody had named as "(declared default)", and no word of
 * the state directory a run grants read-write or of the declared skills,
 * which a run refuses to start without (ADR-0061, amended 2026-12-20).
 *
 * The states of the skills are the ones `cloister skills list` prints, from
 * the function it reads them with. What the machine grants every confined run
 * that reaches a tree no grant may reach is reported the same way: a run
 * refuses it, and the dry run says so, in the run's words, and exits 0.
 *
 * @param {Awaited<ReturnType<typeof describeRun>>} described
 * @param {string[]} repos  the validated `--repo` set, in the order given
 * @returns {string[]}
 */
export function dryRunLines(described, repos) {
  const lines = [
    "cloister run — DRY RUN, nothing minted or launched",
    `  harness:      ${described.target.name}`,
  ];
  const confined = described.confined;
  if (!confined) {
    // What `--no-sandbox` does: cloister and its shim start, and the harness
    // is the operator's to start, held to nothing.
    lines.push(
      "  confinement:  NONE — --no-sandbox",
      "  launches:     cloister and its shim, and no harness: a run prints what to",
      "                export, and the harness you then start has your user's whole",
      "                filesystem and network",
      "  --repo:       holds nothing: no path is denied and no connection refused",
      "  skills:       not verified: a run verifies them when it starts the harness",
    );
    return lines;
  }
  repos.forEach((repo, index) => {
    // Naming the primary explicitly: it is the cwd, so it is what a relative
    // path inside the harness resolves against. Ordering is not cosmetic.
    lines.push(`  workspace:    ${repo}   rw${index === 0 && repos.length > 1 ? "   (primary — harness cwd)" : ""}`);
  });
  lines.push(
    `  state:        ${confined.stateDir}   rw   (the harness's own state)`,
    `                ${confined.configFile}   rw   (its config file)`,
    `  scratch:      ${confined.scratch}   rw   (TMPDIR: made for the run, removed when the harness ends)`,
    "  read-only:    the harness's install tree, system and tool directories, your",
    "                git configuration",
    "  confinement:  nono (kernel: Seatbelt/Landlock)",
    `  egress:       127.0.0.1:${confined.shimPort} only (cloister's shim), to dial, not to listen`,
    "                on; outbound network kernel-denied",
    "  denied:       every other path, including ~/.ssh and other repos",
    ...environmentLines(confined.environment),
    "  attested:     every grant above, as the kernel resolves it, and the shim's",
    "                port: the run's identity commits to what its sandbox applies,",
    "                so the digest names the repos you pass and the run's scratch",
    `  skills:       ${confined.skillsDir}`,
  );
  const { declared, undeclared } = confined.skills;
  if (declared.length === 0) lines.push("                none declared ([[gateway.skills]])");
  for (const skill of declared) lines.push(`                ${skill.state.padEnd(10)} ${skill.name}`);
  if (undeclared.length) {
    lines.push(`                ${undeclared.length} more in the directory, declared by no [[gateway.skills]] row`);
  }
  const refused = declared.filter((skill) => skillRefusal(skill, confined.skillsDir) !== null);
  if (refused.length) {
    lines.push(
      "",
      `A run refuses to start: ${refused.map((skill) => `${skill.name} is ${skill.state}`).join(", ")} ` +
      "(ADR-0061). `cloister skills list` says what each state needs.",
    );
  }
  // What the machine grants every confined run that reaches a tree no grant may
  // reach: one the run is served from, or a credential directory (ADR-0042,
  // amended 2026-12-21 and 2026-12-22). A `--repo` that does is the command's,
  // and refused before this is printed.
  if (confined.withheld) {
    lines.push(
      "",
      "A run refuses to start:",
      ...confined.withheld.split("\n").map((line) => `  ${line}`),
    );
  }
  return lines;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  const errLog = deps.errLog ?? console.error;

  // --help before ANY validation or side effect. cloister-eb33d4: asking what a
  // command does must never be the path that mints a credential. It answers
  // from the declaration, as the entry point does (cli/help.mjs): this module
  // also starts as a script.
  const help = helpFor(["run", ...argv]);
  if (help !== undefined) { log(help); return 0; }

  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof RunUsageError) { errLog(`cloister run: ${e.message}`); errLog(renderCommandHelp("run")); return 2; }
    throw e;
  }

  if (args.deprecatedTarget) {
    errLog("cloister run: --target is deprecated; use --harness (arguments after -- are unchanged)");
  }

  let repos;
  try {
    repos = validateRepos(args.repos);
  } catch (e) {
    if (e instanceof RunUsageError) { errLog(`cloister run: ${e.message}`); return 2; }
    throw e;
  }

  // Absolute for the same reason --repo is: there is no $PATH inside the
  // sandbox, so a bare name cannot resolve there and would fail at exec time
  // rather than here. Before the dry run, which refuses what a run refuses of
  // the command.
  if (args.harnessBin && !isAbsolute(args.harnessBin)) {
    errLog(
      `cloister run: --harness-bin must be absolute, got ${JSON.stringify(args.harnessBin)}. ` +
      `There is no $PATH inside the sandbox for a bare name to resolve against.`,
    );
    return 2;
  }

  // The LaunchRequest is built from the flags this file already parsed. No
  // env round-trip: `repos` arrives as a string[] with a type, not as JSON in a
  // variable whose name has to match on both sides of a spawn. A dry run reads
  // the same request a run is given.
  //
  // Confinement is the POINT of this verb, so sandbox is present unless the
  // operator asked for it not to be — the opposite default to the underlying
  // task, where it is opt-in. Absence is the only "off": there is no
  // `{enabled: false}` for a mis-read boolean to leave unapplied.
  const request = {
    root: ROOT,
    targetName: args.harness,
    setupOnly: args.passthrough.includes("--setup-only"),
    wantsAudit: args.passthrough.includes("--audit"),
    // WHICH env var holds the key is the target's declaration, so resolving it
    // here would mean restating that mapping in a second place.
    credentialEnv: deps.env ?? process.env,
    sandbox: args.sandbox
      ? {
          provider: "nono",
          workdirs: repos,
          // The flag's name, so a refusal names what was typed.
          label: "--repo",
          harnessBin: args.harnessBin,
          harnessArgs: args.harnessArgs,
        }
      : null,
  };

  if (args.dryRun) {
    // Everything a person needs to decide "is that the boundary I meant?" —
    // and nothing minted, written, or launched to find out. It fails on what
    // is wrong with the command or the declaration, as a run does, and
    // reports what it finds on the machine: it exits 0 with a skill ABSENT,
    // and says a run refuses to start. `cloister skills list` is the command
    // whose exit code says whether the skills are as declared.
    let described;
    try {
      described = await (deps.describeRun ?? describeRun)(request, { ...deps.launchDeps });
    } catch (e) {
      if (e instanceof LaunchUsageError) { errLog(`cloister run: ${e.message}`); return 2; }
      if (e instanceof PreconditionError) { errLog(`cloister run: ${e.message}`); return e.exitCode; }
      throw e;
    }
    for (const line of dryRunLines(described, repos)) log(line);
    return 0;
  }

  if (!args.sandbox) {
    errLog(
      `cloister run: --no-sandbox disables kernel confinement. The harness will ` +
      `have your full user's filesystem and network access. Debugging only.`,
    );
  }

  // deps.launch is the seam the tests drive; the default is the real pipeline.
  const launchImpl = deps.launch ?? launch;
  try {
    const { session } = await launchImpl(request, { errLog, ...deps.launchDeps });
    if (!session) return 0;
    // The run's status: the harness's, or the stop's (`launchSession`).
    const end = await session.done;
    return end.code ?? 0;
  } catch (e) {
    // A run stopped before its harness ran ends as a signal ends a command, so
    // a script can tell it from one that finished. The launch said so.
    if (e instanceof StopRequested) return e.exitCode;
    if (e instanceof LaunchUsageError) { errLog(`cloister run: ${e.message}`); return 2; }
    if (e instanceof PreconditionError) { errLog(`cloister run: ${e.message}`); return e.exitCode; }
    errLog(`cloister run: ${e.message}`);
    return 1;
  }
}
