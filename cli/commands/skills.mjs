#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister skills list|pin` — make ADR-0061's declarations usable.
//
// ── Why this exists ────────────────────────────────────────────────────────
//
// ADR-0061 made skills declared and digest-verified. On a real machine that
// meant 56 skills reported UNDECLARED and a `[[gateway.skills]]` block per
// skill to hand-write, each with a digest computed by hand.
//
// A verification scheme nobody can afford to adopt is a verification scheme
// nobody adopts. This is the difference between the mechanism existing and the
// property holding.
//
//   cloister skills list          what is declared, what is not, what changed
//   cloister skills pin           write the declarations with current digests
//
// ── Why `pin` prints instead of editing, by default ────────────────────────
//
// Pinning is an act of TRUST: it says "I have looked at these bytes and I
// vouch for them." A command that silently rewrote cluster.toml would turn
// that into a keystroke, and the first thing anyone would do after a failed
// verification is re-run it — laundering a change they never reviewed into a
// pin that looks deliberate.
//
// So `pin` writes to stdout and you paste. `--write` exists for the first-run
// case, and refuses to overwrite an EXISTING pin without `--force`: adopting
// skills you have not pinned yet is bookkeeping; changing a pin that already
// exists is the thing worth a second keystroke.
//
// ── Which directory it reads ───────────────────────────────────────────────
//
// The one a run reads: `skills` in the state directory of the harness a run
// would launch, as cluster.toml declares it (`harnessStateDir`,
// ../lib/harness/targets.mjs). `--harness` names another declared target, and
// `--state-dir` any directory. It read `~/.claude/skills` whatever was
// declared, so for any other harness it surveyed a directory no run of that
// harness reads. What state a declared skill is in comes from the function a
// run asks (`readSkills`, ../lib/harness/skills.mjs; ADR-0061, amended
// 2026-12-20), and so does which states a run refuses (`skillRefusal`), which
// is what `list` exits 1 on. A skill that cannot be read is a row that says
// so: it ended this command in the filesystem's error, whichever skill it was.
//
// ── How it reads and writes cluster.toml ───────────────────────────────────
//
// It reads the declaration with the parser every command reads it with, so a
// row is read however it is written, and a file the parser refuses is refused
// here, in the parser's words. It used to match rows with a pattern that knew
// one layout. A row in any other layout read as undeclared, and `pin` added a
// second row for the skill, whose two pins a run then held the directory to.
//
// `--write` writes the file `cloister cluster generate` writes, with the pins
// set: a declared skill's pin on its own row, and a row for each skill not
// declared yet. It refuses a file in another form, which it would rewrite
// beyond its skills.

import { existsSync, readFileSync } from "node:fs";
import { resolve, join, isAbsolute } from "node:path";
import { stringify as stringifyToml } from "smol-toml";
import { helpFor } from "../help.mjs";
import { writeGeneratedFile } from "../lib/atomic-write.mjs";
import { clusterToToml } from "../lib/cluster/cluster-to-toml.mjs";
import { parseTomlToCluster } from "../lib/cluster/toml-to-cluster.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";
import { readSkillDigest, readSkills, skillRefusal, skillsDirOf } from "../lib/harness/skills.mjs";
import { harnessStateDir, targetNamed, UsageError } from "../lib/harness/targets.mjs";
import { createOutputContext } from "../lib/output.mjs";
import { startedAsScript } from "../lib/started-as-script.mjs";

export class SkillsUsageError extends Error {}

/** Names in one order wherever this command writes them, whatever the locale. */
function byName(left, right) {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

/** A string as TOML writes it: quoted, with every character TOML escapes escaped. */
function tomlString(value) {
  return stringifyToml({ v: value }).slice("v = ".length).trimEnd();
}

/** Render `[[gateway.skills]]` rows, sorted by name, as `cloister cluster generate` writes them. */
export function renderSkillBlocks(entries) {
  const skills = [...entries].sort(byName).map((e) => ({ digest: e.digest, name: e.name }));
  return stringifyToml({ gateway: { skills } });
}

/**
 * A row of the survey: a declared skill, in the state the function a run asks
 * gives it (`readSkills`), or a skill in the directory that no row declares,
 * whose state here is `undeclared`. `digest` is what the directory holds now
 * ("" when the skill is ABSENT or cannot be read), and `pin` is what
 * cluster.toml declares ("" when it declares none). `unreadable` is there
 * when something in the skill cannot be read, declared or not: what, and why.
 *
 * CHANGED is the state to look at before doing anything: declared, pinned,
 * and the bytes no longer match. Re-pinning it by reflex is how a change
 * nobody reviewed becomes one that looks deliberate.
 *
 * @typedef {{name: string, state: "pinned" | "unpinned" | "CHANGED" | "UNREADABLE" | "ABSENT" | "undeclared", digest: string, pin: string, unreadable?: string}} SurveyRow
 */

/**
 * Survey a skills directory against a cluster's declarations: a row for each
 * declared skill, among them each that is not in the directory, which a run
 * refuses to start without (ADR-0061), and a row for each skill in the
 * directory that is not declared, with the digest `pin` would pin it to. It
 * throws for nothing the directory holds: a skill that cannot be read is a
 * row that says so.
 *
 * @param {string} skillsDir
 * @param {readonly {name: string, digest: string}[]} declared  the `[[gateway.skills]]` rows
 * @param {import("../lib/harness/skills.mjs").SkillIo} [io]
 * @returns {SurveyRow[]} in name order
 */
export function surveySkills(skillsDir, declared, io = {}) {
  const read = readSkills(skillsDir, declared, io);
  return [
    ...read.declared,
    ...read.undeclared.map((name) => {
      const { digest, unreadable } = readSkillDigest(join(skillsDir, name), io);
      return {
        name,
        state: /** @type {const} */ ("undeclared"),
        digest,
        pin: "",
        ...(unreadable ? { unreadable } : {}),
      };
    }),
  ].sort(byName);
}

const SKILL_STATE_ORDER = new Map([
  ["CHANGED", 0],
  ["UNREADABLE", 1],
  ["ABSENT", 2],
  ["unpinned", 3],
  ["undeclared", 4],
  ["pinned", 5],
]);

export function sortSkillsForDisplay(survey) {
  return [...survey].sort((left, right) => {
    const stateDelta = SKILL_STATE_ORDER.get(left.state) - SKILL_STATE_ORDER.get(right.state);
    return stateDelta || left.name.localeCompare(right.name);
  });
}

function skillSummary(survey, skillsDir) {
  const counts = { pinned: 0, unpinned: 0, undeclared: 0, CHANGED: 0, UNREADABLE: 0, ABSENT: 0 };
  for (const skill of survey) counts[skill.state] += 1;
  return `${survey.length - counts.ABSENT} skill(s) in ${skillsDir}: ` +
    `${counts.pinned} pinned, ${counts.unpinned} unpinned, ` +
    `${counts.undeclared} undeclared, ${counts.CHANGED} CHANGED` +
    (counts.UNREADABLE ? `, ${counts.UNREADABLE} UNREADABLE` : "") +
    (counts.ABSENT ? `; ${counts.ABSENT} declared and ABSENT` : "");
}

export function renderSkillsList(survey, { output, skillsDir }) {
  const ordered = sortSkillsForDisplay(survey);
  const summary = skillSummary(ordered, skillsDir);
  if (ordered.length > 20) {
    output.log(summary);
    output.log("");
  }

  const stateStyle = {
    CHANGED: output.style.red.bold,
    UNREADABLE: output.style.red.bold,
    ABSENT: output.style.red.bold,
    unpinned: output.style.yellow,
    undeclared: output.style.dim,
    pinned: output.style.green,
  };
  for (const skill of ordered) {
    const state = skill.state;
    const padding = " ".repeat(11 - state.length);
    // An absent skill has no digest of its own; its row shows its pin, if any.
    // Neither has one that cannot be read, declared or not, and its row says so.
    const digest = skill.unreadable ? "cannot be read" : state === "ABSENT" ? skill.pin : skill.digest;
    output.log(
      `  ${stateStyle[state](state)}${padding} ` +
      (digest ? `${skill.name.padEnd(34)} ${output.style.dim(digest)}` : skill.name),
    );
  }
  output.log("");
  output.log(summary);

  const unreadable = ordered.filter((skill) => skill.unreadable);
  if (unreadable.length) {
    output.log("");
    output.log("Cannot be read, so there is no digest to verify or to pin:");
    for (const skill of unreadable) output.log(`  ${skill.name}: ${skill.unreadable}`);
  }
  if (ordered.some((skill) => skill.state === "UNREADABLE")) {
    output.log("");
    output.log("UNREADABLE means cluster.toml declares a skill that cannot be read.");
    output.log("A run refuses to start until it can be, or until its row is removed.");
  }

  const changed = ordered.filter((skill) => skill.state === "CHANGED");
  if (changed.length) {
    output.log("");
    output.log("CHANGED means the bytes moved under an existing pin. Review before re-pinning —");
    output.log("re-pinning is how an unreviewed change becomes one that looks deliberate.");
  }
  const absent = ordered.filter((skill) => skill.state === "ABSENT");
  if (absent.length) {
    output.log("");
    output.log(`ABSENT means cluster.toml declares a skill that is not in ${skillsDir}.`);
    output.log("A run refuses to start until it is there, or until its row is removed.");
  }
  // The exit code says whether a run would start on these skills, by the one
  // statement of which states refuse one (`skillRefusal`).
  return ordered.some((skill) => skillRefusal(skill, skillsDir) !== null) ? 1 : 0;
}

/**
 * What `pin` prints: a row to add for each skill cluster.toml does not
 * declare, and the pin to set on the row of each it does. The parser refuses
 * a second row for a skill, so a declared one is never printed as a row to
 * add. Names and digests are quoted as TOML quotes them, so none can end the
 * comment it is printed in.
 */
function renderPins({ adds, sets, tomlPath }) {
  const lines = [];
  if (adds.length) {
    lines.push(`# ${adds.length} skill(s) — add these rows to ${tomlString(tomlPath)}`, "", renderSkillBlocks(adds).trimEnd());
  }
  if (sets.length) {
    if (lines.length) lines.push("");
    lines.push(`# ${sets.length} declared skill(s) — set the digest on each one's row in ${tomlString(tomlPath)}`);
    for (const skill of [...sets].sort(byName)) {
      lines.push(`#   name = ${tomlString(skill.name)}: digest = ${tomlString(skill.digest)}`);
    }
  }
  lines.push("", "# Then run `cloister cluster generate`. Or pin with --write, which writes them for you.");
  return lines.join("\n");
}

const SUBCOMMANDS = ["list", "pin"];

/**
 * A skills command's arguments, parsed from its declaration (cli/surface.mjs,
 * ADR-0077 Part 3): what `--help` lists is what it accepts. `list` takes no
 * skill names and none of `pin`'s switches.
 *
 * @param {string[]} argv
 * @returns {{sub: "list" | "pin" | null, dir: string, harness: string | null, stateDir: string | null, write: boolean, force: boolean, names: string[]}}
 */
export function parseArgs(argv) {
  const [sub, ...rest] = argv;
  if (sub === undefined) return { sub: null, dir: ".", harness: null, stateDir: null, write: false, force: false, names: [] };
  if (!SUBCOMMANDS.includes(sub)) throw new SkillsUsageError(`unknown skills command ${JSON.stringify(sub)}`);
  let flags;
  try {
    flags = parseFlags(`skills ${sub}`, rest);
  } catch (error) {
    if (error instanceof FlagsError) throw new SkillsUsageError(error.message);
    throw error;
  }
  return {
    sub,
    dir: flags.dir ?? ".",
    harness: flags.harness ?? null,
    stateDir: flags.stateDir ?? null,
    write: flags.write === true,
    force: flags.force === true,
    // A skill named twice is one skill to pin.
    names: [...new Set(flags.name ?? [])],
  };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const defaultOutput = createOutputContext({ env: deps.env ?? process.env });
  const output = deps.output ?? {
    ...defaultOutput,
    log: deps.log ?? defaultOutput.log,
    error: deps.errLog ?? defaultOutput.error,
  };
  const log = output.log;
  const errLog = output.error;

  // Help is the declaration's (cli/help.mjs), however main is reached.
  const help = helpFor(["skills", ...argv]);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof SkillsUsageError) { errLog(`cloister skills: ${e.message}`); return 2; }
    throw e;
  }
  if (!args.sub) {
    // `cloister skills` names no skills command: say which there are.
    errLog(helpFor(["skills", "--help"]));
    return 2;
  }

  const root = isAbsolute(args.dir) ? args.dir : resolve(process.cwd(), args.dir);
  const tomlPath = resolve(root, "cluster.toml");
  if (!existsSync(tomlPath)) {
    errLog(`cloister skills: no cluster.toml in ${root} — is this a cluster directory?`);
    return 2;
  }
  const toml = readFileSync(tomlPath, "utf8");
  let cluster;
  try {
    cluster = await parseTomlToCluster(toml);
  } catch (error) {
    errLog(`cloister skills: ${tomlPath}: ${error.message}`);
    return 2;
  }
  // The directory a run reads: the declared harness's, unless one is named.
  let stateDir;
  if (args.stateDir) {
    if (args.harness) {
      errLog("cloister skills: --harness and --state-dir each name the directory to read; give one");
      return 2;
    }
    stateDir = resolve(args.stateDir);
  } else {
    const targets = cluster.gateway?.harnessTargets ?? [];
    if (targets.length === 0) {
      errLog(
        `cloister skills: ${tomlPath} declares no harness, so it names no skills directory a run reads. ` +
        "Add a [[gateway.harnessTargets]] row, or name a harness's state directory with --state-dir.",
      );
      return 2;
    }
    try {
      stateDir = harnessStateDir(targetNamed(targets, args.harness, deps.env ?? process.env), deps.homedir?.());
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      errLog(`cloister skills: ${error.message}`);
      return 2;
    }
  }
  const skillsDir = skillsDirOf(stateDir);

  const survey = surveySkills(skillsDir, cluster.gateway?.skills ?? []);
  // Only a skill in the directory has bytes to pin.
  const found = survey.filter((skill) => skill.state !== "ABSENT");
  if (found.length === 0 && (args.sub === "pin" || survey.length === 0)) {
    log(`cloister skills: no skills found in ${skillsDir}`);
    return 0;
  }

  if (args.sub === "list") {
    return renderSkillsList(survey, { output, skillsDir });
  }

  // pin
  const foundByName = new Map(found.map((skill) => [skill.name, skill]));
  const unknown = args.names.filter((name) => !foundByName.has(name));
  if (unknown.length) {
    errLog(
      `cloister skills: no skill named ${unknown.map((name) => JSON.stringify(name)).join(", ")} ` +
      `in ${skillsDir}`,
    );
    return 2;
  }
  const selected = args.names.length
    ? args.names.map((name) => foundByName.get(name))
    : found;
  // A skill that cannot be read has no digest to pin. It is named with what
  // could not be read, its row stays as it is, and the rest are pinned.
  const unreadable = selected.filter((skill) => skill.unreadable);
  const readable = selected.filter((skill) => !skill.unreadable);
  const reportUnreadable = () => {
    errLog(
      `cloister skills: ${unreadable.length} skill(s) cannot be read, so there is no digest to pin ` +
      `(${unreadable.map((s) => s.name).join(", ")}). Each is left as it is:`,
    );
    for (const skill of unreadable) errLog(`  ${skill.name}: ${skill.unreadable}`);
  };
  const changed = readable.filter((skill) => skill.state === "CHANGED");
  // A pin that holds stays as it is, with or without --force: re-pinning a
  // skill to the digest it already has changes nothing.
  const toPin = readable.filter((skill) => skill.pin === "" || (args.force && skill.state === "CHANGED"));
  if (toPin.length === 0) {
    if (readable.length) {
      log(args.names.length
        ? "cloister skills: the selected skill(s) are already pinned; nothing to do."
        : "cloister skills: everything is already pinned; nothing to do.");
    }
    const leftChanged = changed.length > 0 && !args.force;
    if (leftChanged) {
      errLog(`  …but ${changed.length} pinned skill(s) CHANGED. Review, then re-pin with --force.`);
    }
    if (unreadable.length) reportUnreadable();
    return leftChanged || unreadable.length ? 1 : 0;
  }
  if (changed.length && !args.force) {
    errLog(
      `cloister skills: ${changed.length} skill(s) changed under an existing pin ` +
      `(${changed.map((s) => s.name).join(", ")}). Refusing to re-pin them silently — ` +
      `review the change, then pass --force. Skills you have NOT pinned yet are unaffected.`,
    );
  }
  if (unreadable.length) reportUnreadable();

  const adds = toPin.filter((skill) => skill.state === "undeclared");
  const sets = toPin.filter((skill) => skill.state !== "undeclared");
  if (!args.write) {
    log(renderPins({ adds, sets, tomlPath }));
    return 0;
  }

  // Written as `cloister cluster generate` writes it, so the file must be in
  // that form already: otherwise writing it would change more than its pins.
  if (clusterToToml(cluster) !== toml) {
    errLog(
      `cloister skills: ${tomlPath} is not in the form \`cloister cluster generate\` writes, ` +
      `so --write would rewrite more of it than its skills. Run \`cloister cluster generate\` ` +
      `there and pin again, or pin without --write and edit the file yourself.`,
    );
    return 1;
  }
  const pins = new Map(sets.map((skill) => [skill.name, skill.digest]));
  const skills = [
    ...(cluster.gateway?.skills ?? []).map((row) => (pins.has(row.name) ? { ...row, digest: pins.get(row.name) } : row)),
    ...[...adds].sort(byName).map((skill) => ({ name: skill.name, digest: skill.digest })),
  ];
  writeGeneratedFile(tomlPath, clusterToToml({ ...cluster, gateway: { ...cluster.gateway, skills } }));
  log(
    `cloister skills: wrote ${toPin.length} pin(s) to ${tomlPath}: ` +
    `${adds.length} on new row(s), ${sets.length} on existing row(s)`,
  );
  return 0;
}

if (startedAsScript(import.meta.url)) {
  main().then((c) => process.exit(c));
}
