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

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join, isAbsolute } from "node:path";
import { stringify as stringifyToml } from "smol-toml";
import { helpFor } from "../help.mjs";
import { writeGeneratedFile } from "../lib/atomic-write.mjs";
import { clusterToToml } from "../lib/cluster/cluster-to-toml.mjs";
import { parseTomlToCluster } from "../lib/cluster/toml-to-cluster.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";
import { digestSkillDir } from "../lib/harness/launch.mjs";
import { createOutputContext } from "../lib/output.mjs";
import { startedAsScript } from "../lib/started-as-script.mjs";

export class SkillsUsageError extends Error {}

/**
 * The skills a parsed cluster declares (ADR-0061). The parser refuses a name
 * declared twice, so each name has one pin.
 *
 * @param {{gateway?: {skills?: {name: string, digest: string}[]}}} cluster
 * @returns {Map<string,string>} name → digest ("" when declared-but-unpinned)
 */
export function declaredSkills(cluster) {
  return new Map((cluster.gateway?.skills ?? []).map((skill) => [skill.name, skill.digest]));
}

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
 * Survey a skills directory against a cluster's declarations: a row for each
 * skill in the directory, and one for each declared skill that is not there,
 * which a run refuses to start without (ADR-0061).
 *
 * @param {string} skillsDir
 * @param {Map<string,string>} declared  name → pin, from declaredSkills
 * @returns {{name:string, digest:string, pin:string, declared:boolean, pinned:boolean, changed:boolean, absent:boolean}[]}
 *   `digest` is what the directory holds now ("" when it is absent); `pin` is
 *   what cluster.toml declares ("" when it declares none).
 */
export function surveySkills(skillsDir, declared, deps = {}) {
  const rd = deps.readdirSync ?? readdirSync;
  const st = deps.statSync ?? statSync;
  const present = (deps.exists ?? existsSync)(skillsDir)
    ? rd(skillsDir).filter((n) => {
      try { return st(join(skillsDir, n)).isDirectory(); } catch { return false; }
    })
    : [];
  const rows = present.map((name) => {
    const digest = digestSkillDir(join(skillsDir, name));
    const pin = declared.get(name);
    return {
      name,
      digest,
      pin: pin ?? "",
      declared: pin !== undefined,
      pinned: Boolean(pin),
      // `changed` is the interesting state: declared, pinned, and the bytes
      // no longer match. That is the one an operator must look at rather
      // than re-pin reflexively.
      changed: Boolean(pin) && pin !== digest,
      absent: false,
    };
  });
  for (const [name, pin] of declared) {
    if (present.includes(name)) continue;
    rows.push({ name, digest: "", pin, declared: true, pinned: Boolean(pin), changed: false, absent: true });
  }
  return rows.sort(byName);
}

const SKILL_STATE_ORDER = new Map([
  ["CHANGED", 0],
  ["ABSENT", 1],
  ["unpinned", 2],
  ["undeclared", 3],
  ["pinned", 4],
]);

export function classifySkill(skill) {
  if (skill.changed) return "CHANGED";
  if (skill.absent) return "ABSENT";
  if (!skill.declared) return "undeclared";
  return skill.pinned ? "pinned" : "unpinned";
}

export function sortSkillsForDisplay(survey) {
  return [...survey].sort((left, right) => {
    const stateDelta = SKILL_STATE_ORDER.get(classifySkill(left))
      - SKILL_STATE_ORDER.get(classifySkill(right));
    return stateDelta || left.name.localeCompare(right.name);
  });
}

function skillSummary(survey, skillsDir) {
  const counts = { pinned: 0, unpinned: 0, undeclared: 0, CHANGED: 0, ABSENT: 0 };
  for (const skill of survey) counts[classifySkill(skill)] += 1;
  return `${survey.length - counts.ABSENT} skill(s) in ${skillsDir}: ` +
    `${counts.pinned} pinned, ${counts.unpinned} unpinned, ` +
    `${counts.undeclared} undeclared, ${counts.CHANGED} CHANGED` +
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
    ABSENT: output.style.red.bold,
    unpinned: output.style.yellow,
    undeclared: output.style.dim,
    pinned: output.style.green,
  };
  for (const skill of ordered) {
    const state = classifySkill(skill);
    const padding = " ".repeat(11 - state.length);
    // An absent skill has no digest of its own; its row shows its pin, if any.
    const digest = skill.absent ? skill.pin : skill.digest;
    output.log(
      `  ${stateStyle[state](state)}${padding} ` +
      (digest ? `${skill.name.padEnd(34)} ${output.style.dim(digest)}` : skill.name),
    );
  }
  output.log("");
  output.log(summary);

  const changed = ordered.filter((skill) => classifySkill(skill) === "CHANGED");
  if (changed.length) {
    output.log("");
    output.log("CHANGED means the bytes moved under an existing pin. Review before re-pinning —");
    output.log("re-pinning is how an unreviewed change becomes one that looks deliberate.");
  }
  const absent = ordered.filter((skill) => classifySkill(skill) === "ABSENT");
  if (absent.length) {
    output.log("");
    output.log(`ABSENT means cluster.toml declares a skill that is not in ${skillsDir}.`);
    output.log("A run refuses to start until it is there, or until its row is removed.");
  }
  return changed.length || absent.length ? 1 : 0;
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
 * @returns {{sub: "list" | "pin" | null, dir: string, stateDir: string | null, write: boolean, force: boolean, names: string[]}}
 */
export function parseArgs(argv) {
  const [sub, ...rest] = argv;
  if (sub === undefined) return { sub: null, dir: ".", stateDir: null, write: false, force: false, names: [] };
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
  const skillsDir = args.stateDir
    ? resolve(args.stateDir, "skills")
    : join(homedir(), ".claude", "skills");

  const survey = surveySkills(skillsDir, declaredSkills(cluster));
  // Only a skill in the directory has bytes to pin.
  const found = survey.filter((skill) => !skill.absent);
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
  const changed = selected.filter((skill) => skill.changed);
  // A pin that holds stays as it is, with or without --force: re-pinning a
  // skill to the digest it already has changes nothing.
  const toPin = selected.filter((skill) => !skill.pinned || (args.force && skill.changed));
  if (toPin.length === 0) {
    log(args.names.length
      ? "cloister skills: the selected skill(s) are already pinned; nothing to do."
      : "cloister skills: everything is already pinned; nothing to do.");
    if (changed.length && !args.force) {
      errLog(`  …but ${changed.length} pinned skill(s) CHANGED. Review, then re-pin with --force.`);
      return 1;
    }
    return 0;
  }
  if (changed.length && !args.force) {
    errLog(
      `cloister skills: ${changed.length} skill(s) changed under an existing pin ` +
      `(${changed.map((s) => s.name).join(", ")}). Refusing to re-pin them silently — ` +
      `review the change, then pass --force. Skills you have NOT pinned yet are unaffected.`,
    );
  }

  const adds = toPin.filter((skill) => !skill.declared);
  const sets = toPin.filter((skill) => skill.declared);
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
