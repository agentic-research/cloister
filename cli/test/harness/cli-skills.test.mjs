import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  classifySkill,
  main,
  parseArgs,
  renderSkillsList,
  sortSkillsForDisplay,
} from "../../commands/skills.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { digestSkillDir } from "../../lib/harness/launch.mjs";

function skill(name, state) {
  if (state === "ABSENT") return { name, digest: "", pin: `sha256:${name}`, declared: true, pinned: true, changed: false, absent: true };
  if (state === "CHANGED") return { name, digest: `sha256:${name}`, declared: true, pinned: true, changed: true };
  if (state === "unpinned") return { name, digest: `sha256:${name}`, declared: true, pinned: false, changed: false };
  if (state === "undeclared") return { name, digest: `sha256:${name}`, declared: false, pinned: false, changed: false };
  return { name, digest: `sha256:${name}`, declared: true, pinned: true, changed: false };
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

test("skill classification gives changed the highest priority", () => {
  assert.equal(classifySkill(skill("d", "CHANGED")), "CHANGED");
  assert.equal(classifySkill(skill("a", "ABSENT")), "ABSENT");
  assert.equal(classifySkill(skill("u", "unpinned")), "unpinned");
  assert.equal(classifySkill(skill("x", "undeclared")), "undeclared");
  assert.equal(classifySkill(skill("p", "pinned")), "pinned");
});

test("skills pin accepts explicit skill names", () => {
  assert.deepEqual(
    parseArgs(["pin", "pr-board", "repo-summary", "--write", "pr-board"]),
    {
      sub: "pin",
      dir: ".",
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
    skill("m-absent", "ABSENT"),
  ];
  assert.deepEqual(
    sortSkillsForDisplay(survey).map((row) => row.name),
    ["a-changed", "b-changed", "m-absent", "a-unpinned", "z-unpinned", "a-undeclared", "z-pinned"],
  );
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
const OLD_PIN = `sha256:${"0123456789abcdef".repeat(4)}`;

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
