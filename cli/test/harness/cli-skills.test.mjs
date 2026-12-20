import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import {
  main,
  parseArgs,
  renderSkillsList,
  sortSkillsForDisplay,
  surveySkills,
} from "../../commands/skills.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { digestSkillDir } from "../../lib/harness/skills.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/** A pin no skill here has. */
const OLD_PIN = `sha256:${"0123456789abcdef".repeat(4)}`;

/** A row of the survey, as `surveySkills` returns one in `state`. */
function skill(name, state) {
  const digest = state === "ABSENT" || state === "UNREADABLE" ? "" : `sha256:${name}`;
  const pin = state === "undeclared" || state === "unpinned" ? "" : state === "CHANGED" ? "sha256:before" : `sha256:${name}`;
  return { name, state, digest, pin, ...(state === "UNREADABLE" ? { unreadable: `cannot open ${name}` } : {}) };
}

function taggedOutput() {
  const lines = [];
  const tag = (name) => (value) => `<${name}>${value}</${name}>`;
  const boldRed = tag("bold-red");
  return {
    lines,
    output: {
      log: (line) => lines.push(String(line)),
      style: {
        red: { bold: boldRed },
        yellow: tag("yellow"),
        dim: tag("dim"),
        green: tag("green"),
      },
    },
  };
}

test("the survey is the states a run reads, and a row for each skill no row declares", (t) => {
  // The declared rows are `readSkills`'s, the function a run and its dry run
  // ask (cli/test/harness/skills-delivery.test.mjs holds its states). The
  // command adds the undeclared ones, each with the digest `pin` would write.
  const dir = mkdtempSync(join(tmpdir(), "cloister-survey-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["held", "moved", "loose", "extra"]) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "SKILL.md"), name);
  }
  const digest = (name) => digestSkillDir(join(dir, name));
  assert.deepEqual(
    surveySkills(dir, [
      { name: "moved", digest: OLD_PIN },
      { name: "held", digest: digest("held") },
      { name: "gone", digest: OLD_PIN },
      { name: "loose", digest: "" },
    ]),
    [
      { name: "extra", state: "undeclared", digest: digest("extra"), pin: "" },
      { name: "gone", state: "ABSENT", digest: "", pin: OLD_PIN },
      { name: "held", state: "pinned", digest: digest("held"), pin: digest("held") },
      { name: "loose", state: "unpinned", digest: digest("loose"), pin: "" },
      { name: "moved", state: "CHANGED", digest: digest("moved"), pin: OLD_PIN },
    ],
  );
});

test("skills pin accepts explicit skill names", () => {
  assert.deepEqual(
    parseArgs(["pin", "pr-board", "repo-summary", "--write", "pr-board"]),
    {
      sub: "pin",
      dir: ".",
      harness: null,
      stateDir: null,
      write: true,
      force: false,
      names: ["pr-board", "repo-summary"],
    },
  );
});

test("skills list takes no skill names and none of pin's switches, as declared", () => {
  assert.throws(() => parseArgs(["list", "pr-board"]), /unexpected argument "pr-board" for `cloister skills list`/);
  assert.throws(() => parseArgs(["list", "--write"]), /unknown option "--write" for `cloister skills list`/);
  assert.throws(() => parseArgs(["list", "--force"]), /unknown option "--force" for `cloister skills list`/);
  assert.throws(() => parseArgs(["show"]), /unknown skills command "show"/);
});

test("`cloister skills` with no skills command names them, and exits 2", async () => {
  const errors = [];
  const code = await main([], { log: () => assert.fail("not on stdout"), errLog: (line) => errors.push(line) });
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /Usage: cloister skills <command>[\s\S]*cloister skills list \.\.\.[\s\S]*cloister skills pin \.\.\./);
});

test("skills sort by risk group, then alphabetically", () => {
  const survey = [
    skill("z-pinned", "pinned"), skill("b-changed", "CHANGED"),
    skill("a-undeclared", "undeclared"), skill("a-changed", "CHANGED"),
    skill("z-unpinned", "unpinned"), skill("a-unpinned", "unpinned"),
    skill("m-absent", "ABSENT"), skill("n-unreadable", "UNREADABLE"),
  ];
  assert.deepEqual(
    sortSkillsForDisplay(survey).map((row) => row.name),
    ["a-changed", "b-changed", "n-unreadable", "m-absent", "a-unpinned", "z-unpinned", "a-undeclared", "z-pinned"],
  );
});

test("a skill that cannot be read is a styled row with no digest, and its reason follows the summary", () => {
  const survey = [
    skill("held", "pinned"),
    skill("sealed", "UNREADABLE"),
    // Undeclared, and it cannot be read either: a row, and no state of its own.
    { name: "extra", state: "undeclared", digest: "", pin: "", unreadable: "cannot open extra" },
  ];
  const { lines, output } = taggedOutput();
  assert.equal(renderSkillsList(survey, { output, skillsDir: "/some/skills" }), 1, "a run refuses the declared one");
  assert.match(lines[0], /^ {2}<bold-red>UNREADABLE<\/bold-red> {2}sealed +<dim>cannot be read<\/dim>$/);
  assert.match(lines[1], /^ {2}<dim>undeclared<\/dim> {2}extra +<dim>cannot be read<\/dim>$/);
  const summary = lines.indexOf("3 skill(s) in /some/skills: 1 pinned, 0 unpinned, 1 undeclared, 0 CHANGED, 1 UNREADABLE");
  assert.notEqual(summary, -1, lines.join("\n"));
  assert.deepEqual(lines.slice(summary + 1), [
    "",
    "Cannot be read, so there is no digest to verify or to pin:",
    "  sealed: cannot open sealed",
    "  extra: cannot open extra",
    "",
    "UNREADABLE means cluster.toml declares a skill that cannot be read.",
    "A run refuses to start until it can be, or until its row is removed.",
  ]);

  // With only the undeclared one unreadable, nothing a run verifies is wrong.
  const quiet = taggedOutput();
  assert.equal(renderSkillsList([survey[0], survey[2]], { output: quiet.output, skillsDir: "/some/skills" }), 0);
  assert.equal(quiet.lines.some((line) => line.includes("UNREADABLE")), false);
  assert.ok(quiet.lines.includes("  extra: cannot open extra"));
});

test("the long survey repeats its summary and styles every textual state", () => {
  const states = ["pinned", "undeclared", "unpinned", "CHANGED"];
  const survey = [];
  for (const state of states) {
    for (const suffix of ["f", "e", "d", "c", "b", "a"]) survey.push(skill(`${state}-${suffix}`, state));
  }
  const { lines, output } = taggedOutput();
  const exit = renderSkillsList(survey, { output, skillsDir: "/many/skills" });

  assert.equal(exit, 1, "changed skills remain a failing status independent of color");
  const summary = "24 skill(s) in /many/skills: 6 pinned, 6 unpinned, 6 undeclared, 6 CHANGED";
  assert.equal(lines.filter((line) => line.includes(summary)).length, 2);

  const rows = lines.filter((line) => line.includes("sha256:"));
  assert.equal(rows.length, 24);
  assert.match(rows[0], /<bold-red>CHANGED<\/bold-red>.*CHANGED-a.*<dim>sha256:CHANGED-a<\/dim>/);
  assert.match(rows[6], /<yellow>unpinned<\/yellow>.*unpinned-a/);
  assert.match(rows[12], /<dim>undeclared<\/dim>.*undeclared-a/);
  assert.match(rows[18], /<green>pinned<\/green>.*pinned-a/);
});

test("a 20-row survey prints its summary once", () => {
  const survey = Array.from({ length: 20 }, (_, i) => skill(`skill-${String(i).padStart(2, "0")}`, "pinned"));
  const { lines, output } = taggedOutput();
  assert.equal(renderSkillsList(survey, { output, skillsDir: "/twenty" }), 0);
  assert.equal(lines.filter((line) => line.includes("20 skill(s) in /twenty")).length, 1);
});

// ── `list` and `pin` against a cluster directory ───────────────────────────
//
// cluster.toml is read with the parser every command reads it with. These
// run the command on a real cluster.toml and a real skills directory.

const CANONICAL = 'bundles = []\n\n[metadata]\nname = "skills-test"\nversion = "0.0.1"\n';

/**
 * A cluster directory and a harness state directory, removed after the test.
 * `toml` is the cluster.toml text, or a function of each skill's digest.
 */
function clusterDir(t, { skills = {}, toml = CANONICAL } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-skills-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cluster = join(dir, "cluster");
  const state = join(dir, "state");
  mkdirSync(cluster);
  mkdirSync(join(state, "skills"), { recursive: true });
  for (const [name, body] of Object.entries(skills)) {
    mkdirSync(join(state, "skills", name));
    writeFileSync(join(state, "skills", name, "SKILL.md"), body);
  }
  const digest = (name) => digestSkillDir(join(state, "skills", name));
  const tomlPath = join(cluster, "cluster.toml");
  writeFileSync(tomlPath, typeof toml === "function" ? toml(digest) : toml);
  const run = async (...argv) => {
    const out = [];
    const err = [];
    const code = await main([...argv, "--dir", cluster, "--state-dir", state], {
      env: { NO_COLOR: "1" },
      log: (line) => out.push(String(line)),
      errLog: (line) => err.push(String(line)),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { digest, run, read: () => readFileSync(tomlPath, "utf8"), state };
}

const row = (name, digest) => `\n[[gateway.skills]]\ndigest = ${JSON.stringify(digest)}\nname = ${JSON.stringify(name)}\n`;

test("a declared skill is read however its row is written", async (t) => {
  // Literal strings, the keys in the other order, a comment: a row the old
  // pattern did not read, so it called the skill undeclared and pinned it again.
  const dir = clusterDir(t, {
    skills: { alpha: "a" },
    toml: (digest) => `${CANONICAL}\n[[gateway.skills]]\nname   = 'alpha'   # reviewed\ndigest = '${digest("alpha")}'\n`,
  });
  const list = await dir.run("list");
  assert.equal(list.code, 0);
  assert.match(list.out, /pinned\s+alpha/);
  const pin = await dir.run("pin");
  assert.equal(pin.code, 0);
  assert.equal(pin.out, "cloister skills: everything is already pinned; nothing to do.");
});

test("a declared skill missing from the skills directory is ABSENT, and list exits 1", async (t) => {
  const dir = clusterDir(t, { skills: { alpha: "a" }, toml: `${CANONICAL}${row("gone", OLD_PIN)}` });
  const list = await dir.run("list");
  assert.equal(list.code, 1, "a run refuses to start without a declared skill");
  assert.match(list.out, new RegExp(`ABSENT\\s+gone\\s+${OLD_PIN}`));
  assert.match(list.out, /1 skill\(s\) in .*: 0 pinned, 0 unpinned, 1 undeclared, 0 CHANGED; 1 declared and ABSENT/);
  assert.match(list.out, /A run refuses to start until it is there/);
  const pin = await dir.run("pin", "gone");
  assert.equal(pin.code, 2);
  assert.match(pin.err, /no skill named "gone"/);
});

// ── a skill that cannot be read ────────────────────────────────────────────
//
// Something in a skill that cannot be read (a link to nothing, here) ended
// `list` and `pin` with the filesystem's error, listing nothing, whichever
// skill it was in. It is a row now, and `pin` pins the rest.

/** Put a link to nothing in a skill, and return what the reader says of it. */
function breakSkill(dir, name) {
  const link = join(dir.state, "skills", name, "gone.md");
  symlinkSync("nowhere", link);
  return `ENOENT: no such file or directory, stat '${link}'`;
}

test("a declared skill that cannot be read is UNREADABLE, and list exits 1 with what could not be read", async (t) => {
  const dir = clusterDir(t, {
    skills: { alpha: "a", beta: "b" },
    toml: (digest) => `${CANONICAL}${row("alpha", digest("alpha"))}${row("beta", "")}`,
  });
  const reason = breakSkill(dir, "alpha");
  const list = await dir.run("list");
  assert.equal(list.code, 1, "a run refuses to start on a declared skill it cannot read");
  assert.match(list.out, /UNREADABLE\s+alpha\s+cannot be read/);
  assert.match(list.out, /^2 skill\(s\) in .*: 0 pinned, 1 unpinned, 0 undeclared, 0 CHANGED, 1 UNREADABLE$/m);
  assert.ok(list.out.includes(`\n  alpha: ${reason}\n`), list.out);
  assert.match(list.out, /UNREADABLE means cluster\.toml declares a skill that cannot be read\.\nA run refuses to start/);
});

test("an undeclared skill that cannot be read says so on its row, and changes no exit code", async (t) => {
  const dir = clusterDir(t, {
    skills: { alpha: "a", extra: "e" },
    toml: (digest) => `${CANONICAL}${row("alpha", digest("alpha"))}`,
  });
  const reason = breakSkill(dir, "extra");
  const list = await dir.run("list");
  assert.equal(list.code, 0, "a run verifies the skills that are declared");
  assert.match(list.out, /undeclared\s+extra\s+cannot be read/);
  assert.ok(list.out.endsWith(`\n  extra: ${reason}`), list.out);
  assert.doesNotMatch(list.out, /UNREADABLE/);
});

test("pin leaves a skill it cannot read as it is, says why, and pins the rest", async (t) => {
  const dir = clusterDir(t, {
    skills: { alpha: "a", beta: "b", gamma: "g" },
    toml: `${CANONICAL}${row("beta", "")}`,
  });
  const before = dir.read();
  // beta is declared and unpinned, gamma is undeclared: neither has a digest.
  const reasons = { beta: breakSkill(dir, "beta"), gamma: breakSkill(dir, "gamma") };

  const printed = await dir.run("pin");
  assert.equal(printed.code, 0, printed.err);
  assert.equal(printed.out.split("[[gateway.skills]]").length - 1, 1, "one row to add, alpha's");
  assert.doesNotMatch(printed.out, /beta|gamma/);
  assert.match(printed.err, /^cloister skills: 2 skill\(s\) cannot be read, so there is no digest to pin \(beta, gamma\)\. Each is left as it is:$/m);
  for (const [name, reason] of Object.entries(reasons)) assert.ok(printed.err.includes(`\n  ${name}: ${reason}`), printed.err);
  assert.equal(dir.read(), before);

  const written = await dir.run("pin", "--write");
  assert.equal(written.code, 0, written.err);
  assert.match(written.out, /wrote 1 pin\(s\) to .*: 1 on new row\(s\), 0 on existing row\(s\)/);
  assert.deepEqual((await parseTomlToCluster(dir.read())).gateway.skills, [
    { name: "beta", digest: "" },
    { name: "alpha", digest: dir.digest("alpha") },
  ]);

  // Named alone, there is nothing to pin, and the command fails saying why.
  const after = dir.read();
  const named = await dir.run("pin", "gamma", "--write");
  assert.equal(named.code, 1);
  assert.equal(named.out, "");
  assert.match(named.err, /1 skill\(s\) cannot be read, so there is no digest to pin \(gamma\)/);
  assert.equal(dir.read(), after);
});

test("--force does not re-pin a skill that cannot be read: its pin stays", async (t) => {
  const dir = clusterDir(t, {
    skills: { alpha: "a" },
    toml: (digest) => `${CANONICAL}${row("alpha", digest("alpha"))}`,
  });
  const before = dir.read();
  breakSkill(dir, "alpha");
  const result = await dir.run("pin", "--force", "--write");
  assert.equal(result.code, 1);
  assert.equal(result.out, "");
  assert.match(result.err, /1 skill\(s\) cannot be read, so there is no digest to pin \(alpha\)/);
  assert.equal(dir.read(), before, "no digest was read, so none replaces the pin");
});

test("--force --write re-pins a changed skill on its own row, not a second one", async (t) => {
  const dir = clusterDir(t, { skills: { alpha: "a" }, toml: `${CANONICAL}${row("alpha", OLD_PIN)}` });
  const before = dir.read();
  assert.equal(clusterToToml(await parseTomlToCluster(before)), before, "the fixture is in generate's form");

  const refused = await dir.run("pin", "--write");
  assert.equal(refused.code, 1, "a changed pin is not replaced without --force");
  assert.match(refused.err, /1 pinned skill\(s\) CHANGED/);
  assert.equal(dir.read(), before);

  const repinned = await dir.run("pin", "--force", "--write");
  assert.equal(repinned.code, 0, repinned.err);
  const after = dir.read();
  assert.deepEqual((await parseTomlToCluster(after)).gateway.skills, [{ name: "alpha", digest: dir.digest("alpha") }]);
  assert.equal(after.split("[[gateway.skills]]").length - 1, 1, "one row for the skill");
  assert.equal(clusterToToml(await parseTomlToCluster(after)), after, "written in generate's form");
});

test("--write pins a declared skill on its row and adds a row, in name order, for each undeclared one", async (t) => {
  const dir = clusterDir(t, {
    skills: { gamma: "g", alpha: "a", beta: "b" },
    toml: `${CANONICAL}${row("beta", "")}`,
  });
  const result = await dir.run("pin", "--write");
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /wrote 3 pin\(s\) to .*: 2 on new row\(s\), 1 on existing row\(s\)/);
  assert.deepEqual((await parseTomlToCluster(dir.read())).gateway.skills, [
    { name: "beta", digest: dir.digest("beta") },
    { name: "alpha", digest: dir.digest("alpha") },
    { name: "gamma", digest: dir.digest("gamma") },
  ]);
});

test("--write refuses a file not in generate's form, and leaves it as it was", async (t) => {
  const toml = `# the operator's note\n${CANONICAL}`;
  const dir = clusterDir(t, { skills: { alpha: "a" }, toml });
  const result = await dir.run("pin", "--write");
  assert.equal(result.code, 1);
  assert.match(result.err, /is not in the form `cloister cluster generate` writes/);
  assert.equal(dir.read(), toml);
});

test("pin prints a row only for an undeclared skill; a declared one's pin is set on its row", async (t) => {
  const dir = clusterDir(t, { skills: { alpha: "a", beta: "b" }, toml: `${CANONICAL}${row("beta", "")}` });
  const result = await dir.run("pin");
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out.split("[[gateway.skills]]").length - 1, 1, "one row to add, alpha's");
  assert.match(result.out, new RegExp(`#   name = "beta": digest = "${dir.digest("beta")}"`));
  // Pasted at the end of the file, the printed rows read back: no second row for beta.
  const pasted = await parseTomlToCluster(`${dir.read()}\n${result.out}\n`);
  assert.deepEqual(pasted.gateway.skills, [
    { name: "beta", digest: "" },
    { name: "alpha", digest: dir.digest("alpha") },
  ]);
});

test("a skill's name is printed quoted as TOML quotes it, so it cannot end the comment it is in", async (t) => {
  const name = 'line\nbreak "quoted"';
  const dir = clusterDir(t, { toml: `${CANONICAL}${row(name, "")}` });
  try {
    mkdirSync(join(dir.state, "skills", name));
  } catch (error) {
    t.skip(`this filesystem refuses the name: ${error.code}`);
    return;
  }
  writeFileSync(join(dir.state, "skills", name, "SKILL.md"), "x");
  const result = await dir.run("pin");
  assert.equal(result.code, 0, result.err);
  for (const line of result.out.split("\n")) {
    assert.ok(line === "" || line.startsWith("#"), `every printed line is a comment: ${JSON.stringify(line)}`);
  }
  assert.ok(result.out.includes(`#   name = ${JSON.stringify(name)}:`));
});

test("a cluster.toml the parser refuses is refused in the parser's words, with its path", async (t) => {
  const dir = clusterDir(t, { skills: { alpha: "a" }, toml: `${CANONICAL}${row("alpha", "")}${row("alpha", "")}` });
  const result = await dir.run("list");
  assert.equal(result.code, 2);
  assert.match(result.err, /cluster\.toml: \[\[gateway\.skills\]\] name "alpha" is declared more than once/);
});

// ── which directory is read ────────────────────────────────────────────────
//
// The one a run reads: `skills` in the state directory of the declared
// harness (ADR-0061, amended 2026-12-20). The command read `~/.claude/skills`
// whatever harness was declared.

/**
 * A cluster directory that declares the shipped harness targets, with the
 * services they name, beside a home directory. `held` maps a state directory's
 * name to the skills it holds.
 */
function harnessCluster(t, { held = {}, targets = (rows) => rows } = {}) {
  const shipped = /** @type {any} */ (parseToml(readFileSync(resolve(ROOT, "cluster.toml"), "utf8"))).gateway;
  const dir = mkdtempSync(join(tmpdir(), "cloister-skills-home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cluster = join(dir, "cluster");
  const home = join(dir, "home");
  mkdirSync(cluster);
  mkdirSync(home);
  writeFileSync(join(cluster, "cluster.toml"), stringifyToml({
    bundles: [],
    metadata: { name: "skills-test", version: "0.0.1" },
    gateway: {
      harnessTargets: targets(shipped.harnessTargets),
      vaultProxyServices: shipped.vaultProxyServices,
    },
  }));
  for (const [stateDir, names] of Object.entries(held)) {
    for (const name of names) {
      mkdirSync(join(home, stateDir, "skills", name), { recursive: true });
      writeFileSync(join(home, stateDir, "skills", name, "SKILL.md"), name);
    }
  }
  const run = async (argv, env = {}) => {
    const out = [];
    const err = [];
    const code = await main([...argv, "--dir", cluster], {
      env: { NO_COLOR: "1", ...env },
      homedir: () => home,
      log: (line) => out.push(String(line)),
      errLog: (line) => err.push(String(line)),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { run, home, cluster };
}

test("list reads the skills directory of the harness a run launches, as declared", async (t) => {
  const dir = harnessCluster(t, { held: { ".claude": ["alpha"], ".codex": ["beta"] } });

  const byDefault = await dir.run(["list"]);
  assert.equal(byDefault.code, 0, byDefault.err);
  assert.ok(byDefault.out.includes(`1 skill(s) in ${join(dir.home, ".claude", "skills")}:`), byDefault.out);
  assert.match(byDefault.out, /undeclared\s+alpha/);
  assert.doesNotMatch(byDefault.out, /beta/);

  const named = await dir.run(["list", "--harness", "codex"]);
  assert.equal(named.code, 0, named.err);
  assert.ok(named.out.includes(`1 skill(s) in ${join(dir.home, ".codex", "skills")}:`), named.out);
  assert.match(named.out, /undeclared\s+beta/);

  // HARNESS_TARGET names the harness a run launches by default, so it names
  // the directory read by default too.
  const fromEnv = await dir.run(["list"], { HARNESS_TARGET: "codex" });
  assert.equal(fromEnv.code, 0, fromEnv.err);
  assert.match(fromEnv.out, /undeclared\s+beta/);
});

test("the directory read follows the declaration, not a harness's usual name for it", async (t) => {
  const dir = harnessCluster(t, {
    held: { "elsewhere/state": ["gamma"], ".codex": ["beta"] },
    targets: (rows) => rows.map((row) => (row.name === "codex" ? { ...row, stateDir: "elsewhere/state" } : row)),
  });
  const pin = await dir.run(["pin", "--harness", "codex"]);
  assert.equal(pin.code, 0, pin.err);
  assert.match(pin.out, /name = "gamma"/);
  assert.doesNotMatch(pin.out, /beta/);
});

test("a harness no target declares is refused, with the declared names", async (t) => {
  const dir = harnessCluster(t);
  const result = await dir.run(["list", "--harness", "nope"]);
  assert.equal(result.code, 2);
  assert.equal(result.out, "");
  assert.match(result.err, /^cloister skills: unknown harness target "nope" \(declared: claude-code, codex\)$/);
});

test("a cluster that declares no harness names no directory, and says how to name one", async (t) => {
  const dir = harnessCluster(t, { held: { ".claude": ["alpha"] }, targets: () => [] });
  const refused = await dir.run(["list"]);
  assert.equal(refused.code, 2);
  assert.match(refused.err, /declares no harness, so it names no skills directory a run reads/);
  assert.match(refused.err, /\[\[gateway\.harnessTargets\]\]/);
  assert.match(refused.err, /--state-dir/);

  // --state-dir names a directory whatever is declared.
  const named = await dir.run(["list", "--state-dir", join(dir.home, ".claude")]);
  assert.equal(named.code, 0, named.err);
  assert.match(named.out, /undeclared\s+alpha/);
});

test("--harness and --state-dir each name the directory, so both together are refused", async (t) => {
  const dir = harnessCluster(t, { held: { ".claude": ["alpha"] } });
  const result = await dir.run(["list", "--harness", "codex", "--state-dir", join(dir.home, ".claude")]);
  assert.equal(result.code, 2);
  assert.match(result.err, /--harness and --state-dir each name the directory to read; give one/);
});
