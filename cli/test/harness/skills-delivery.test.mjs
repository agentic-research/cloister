// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Skills are DECLARED and DIGEST-VERIFIED before a run mints anything (ADR-0061).
//
// Confinement already bounds how much damage a skill can do — proven three
// levels deep, across a language boundary, in
// tools/harness-sandbox/test/cloister-harness-binary.test.mjs. These assert the
// different question: WHICH skills ran.
//
// The property NOT claimed, and asserted as such below: this is verification at
// LOAD, not continuous. The skills directory stays writable because nono's
// grants are a union rather than an intersection — a narrower read grant does
// not constrain a broader rw parent, measured. A skill substituted mid-run is
// caught on the NEXT run.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { verifySkills, PreconditionError } from "../../lib/harness/launch.mjs";
import {
  digestSkillDir, readSkillDigest, readSkills, skillRefusal, skillsDirOf,
} from "../../lib/harness/skills.mjs";

function skillTree(t) {
  const base = mkdtempSync(join(tmpdir(), "skills-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "skills");
  mkdirSync(join(dir, "beads", "nested"), { recursive: true });
  writeFileSync(join(dir, "beads", "SKILL.md"), "# beads\n");
  writeFileSync(join(dir, "beads", "nested", "helper.sh"), "echo hi\n");
  return { base, dir };
}

const planFor = (stateDir, skills) => ({
  sandbox: { stateDir },
  cluster: {},
  skills,
});

// verifySkills reads plan.skills; keep the shape in one place.
const run = (stateDir, skills, log = () => {}, extra = {}) =>
  verifySkills(
    { sandbox: { stateDir }, skills, root: stateDir },
    log,
    // Capture the receipt instead of writing it, so tests assert its CONTENT
    // rather than only the one-line summary.
    { writeFileSync: (p, d) => { extra.receipt = JSON.parse(d); extra.receiptPath = p; }, ...extra.deps },
  );

test("digestSkillDir folds the PATH in, so a rename changes the digest", (t) => {
  // Hashing contents alone would let `evil.sh` be renamed to `setup.sh`
  // invisibly — same bytes, different meaning to whatever loads by name.
  const { base, dir } = skillTree(t);
  const before = digestSkillDir(join(dir, "beads"));
  renameSync(join(dir, "beads", "nested", "helper.sh"), join(dir, "beads", "nested", "setup.sh"));
  const after = digestSkillDir(join(dir, "beads"));
  assert.notEqual(before, after, "a rename with identical bytes must change the digest");
  assert.match(before, /^sha256:[0-9a-f]{64}$/);
  void base;
});

test("digestSkillDir is stable across repeated walks", (t) => {
  const { dir } = skillTree(t);
  assert.equal(digestSkillDir(join(dir, "beads")), digestSkillDir(join(dir, "beads")));
});

// ── one reader of a declared skill's state (ADR-0061, amended 2026-12-20) ──
//
// A run, `cloister run --dry-run` and `cloister skills list` each say what
// state a declared skill is in. They ask `readSkills`, so they cannot differ.

/** A skill directory `name` holding one file. */
function addSkill(dir, name, body = name) {
  mkdirSync(join(dir, name));
  writeFileSync(join(dir, name, "SKILL.md"), body);
}

const NO_SUCH_PIN = `sha256:${"0".repeat(64)}`;

test("readSkills gives each declared skill its state, and names what no row declares", (t) => {
  const { dir } = skillTree(t);
  for (const name of ["loose", "moved", "extra"]) addSkill(dir, name);
  // A file in the skills directory is no skill: a harness loads directories.
  writeFileSync(join(dir, "a-file"), "not a skill\n");
  const digest = (name) => digestSkillDir(join(dir, name));
  assert.deepEqual(
    readSkills(dir, [
      { name: "beads", digest: digest("beads") },
      { name: "loose", digest: "" },
      { name: "moved", digest: NO_SUCH_PIN },
      { name: "ghost", digest: digest("beads") },
      { name: "a-file", digest: "" },
    ]),
    {
      // In the order declared, which is the order a run refuses in.
      declared: [
        { name: "beads", pin: digest("beads"), digest: digest("beads"), state: "pinned" },
        { name: "loose", pin: "", digest: digest("loose"), state: "unpinned" },
        { name: "moved", pin: NO_SUCH_PIN, digest: digest("moved"), state: "CHANGED" },
        { name: "ghost", pin: digest("beads"), digest: "", state: "ABSENT" },
        { name: "a-file", pin: "", digest: "", state: "ABSENT" },
      ],
      undeclared: ["extra"],
    },
  );
});

test("readSkills reads a directory that is not there as holding no skill", () => {
  const missing = join(tmpdir(), `definitely-not-here-${process.pid}`, "skills");
  assert.deepEqual(readSkills(missing, [{ name: "beads", digest: "" }]), {
    declared: [{ name: "beads", pin: "", digest: "", state: "ABSENT" }],
    undeclared: [],
  });
  assert.deepEqual(readSkills(missing, []), { declared: [], undeclared: [] });
});

test("readSkills reads a skill through a link, as the harness does", (t) => {
  // A relocated skills store is a link (`resolveRelocations`), and so may one
  // skill be. Its state is that of the bytes the link leads to.
  const { base, dir } = skillTree(t);
  const store = join(base, "store");
  mkdirSync(store);
  addSkill(store, "linked");
  symlinkSync(join(store, "linked"), join(dir, "linked"));
  symlinkSync(dir, join(base, "relocated"));
  const pin = digestSkillDir(join(store, "linked"));
  assert.deepEqual(readSkills(join(base, "relocated"), [{ name: "linked", digest: pin }]), {
    declared: [{ name: "linked", pin, digest: pin, state: "pinned" }],
    undeclared: ["beads"],
  });
});

// ── a skill that cannot be read is a state, not an error ───────────────────
//
// A run and `cloister skills` each ended on a skill they could not read with
// the filesystem's error and no skill named, or in a read that did not
// return. The reader answers UNREADABLE for it, with what could not be read.

/** The disk, with one file on it that cannot be opened. */
const sealing = (path) => ({
  readFileSync: (file, ...rest) => {
    if (file !== path) return readFileSync(file, ...rest);
    throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
  },
});

test("readSkills reads a skill with a file it cannot open as UNREADABLE, and says which", (t) => {
  const { dir } = skillTree(t);
  addSkill(dir, "extra");
  const sealed = join(dir, "beads", "nested", "helper.sh");
  const io = sealing(sealed);
  const unreadable = `EACCES: permission denied, open '${sealed}'`;
  for (const pin of ["", NO_SUCH_PIN]) {
    assert.deepEqual(readSkills(dir, [{ name: "beads", digest: pin }], io), {
      // No digest: there is nothing to hold to the pin, or to offer as one.
      declared: [{ name: "beads", pin, digest: "", state: "UNREADABLE", unreadable }],
      undeclared: ["extra"],
    });
  }
  assert.deepEqual(readSkillDigest(join(dir, "beads"), io), { digest: "", unreadable });
  assert.deepEqual(readSkillDigest(join(dir, "extra"), io), { digest: digestSkillDir(join(dir, "extra")), unreadable: "" });
});

test("an error that is not the directory's is thrown, not read as a skill's state", (t) => {
  // UNREADABLE is what the filesystem refused. A fault in the reader itself
  // is not a state a skill is in.
  const { dir } = skillTree(t);
  const fault = { readFileSync: () => { throw new TypeError("a fault in the reader"); } };
  assert.throws(() => readSkillDigest(join(dir, "beads"), fault), /a fault in the reader/);
  assert.throws(() => readSkills(dir, [{ name: "beads", digest: "" }], fault), /a fault in the reader/);
});

test("a link to nothing and a link back into the skill each make it UNREADABLE", (t) => {
  const { dir } = skillTree(t);
  // An editor's lock file is a link to nothing while a file is open in it.
  symlinkSync("nobody@nowhere.1", join(dir, "beads", ".#SKILL.md"));
  assert.deepEqual(readSkillDigest(join(dir, "beads")), {
    digest: "",
    unreadable: `ENOENT: no such file or directory, stat '${join(dir, "beads", ".#SKILL.md")}'`,
  });

  addSkill(dir, "loop");
  mkdirSync(join(dir, "loop", "deep"));
  symlinkSync("..", join(dir, "loop", "deep", "back"));
  assert.deepEqual(readSkillDigest(join(dir, "loop")), {
    digest: "",
    // Known at the link, by the directory it leads to, and not at whatever
    // depth the kernel stops following links.
    unreadable: `${join(dir, "loop", "deep", "back")} leads back to a directory that holds it`,
  });

  // The same directory reached twice is no loop: each path has its bytes.
  addSkill(dir, "twice");
  for (const name of ["one", "two"]) symlinkSync(join(dir, "beads", "nested"), join(dir, "twice", name));
  assert.match(readSkillDigest(join(dir, "twice")).digest, /^sha256:[0-9a-f]{64}$/);
});

const SKILLS_MODULE = fileURLToPath(new URL("../../lib/harness/skills.mjs", import.meta.url));

/**
 * `readSkillDigest(dir)` in a process of its own. What these directories hold
 * is what a read does not return from, so a reader that opened one would hang
 * this run: here it is a child that is stopped, and a test that fails.
 */
function digestInChild(dir) {
  const child = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    "const { readSkillDigest } = await import(process.argv[1]);" +
    "process.stdout.write(JSON.stringify(readSkillDigest(process.argv[2])));",
    SKILLS_MODULE,
    dir,
  ], { encoding: "utf8", timeout: 10_000 });
  assert.equal(child.status, 0, `the read did not return (${child.signal ?? child.status}):\n${child.stderr}`);
  return JSON.parse(child.stdout);
}

test("what has no bytes that end is refused before it is opened: a pipe, a device", (t) => {
  const { dir } = skillTree(t);
  // Reading a pipe waits for a writer, and there is none.
  addSkill(dir, "piped");
  const pipe = join(dir, "piped", "pipe");
  const made = spawnSync("mkfifo", [pipe], { encoding: "utf8" });
  assert.equal(made.status, 0, `mkfifo: ${made.error?.message ?? made.stderr}`);
  // A device's bytes are no file's: this one reads as empty, others never end.
  addSkill(dir, "device");
  const device = join(dir, "device", "null");
  symlinkSync("/dev/null", device);

  const unopened = {
    readFileSync: (file, ...rest) => {
      assert.ok(file !== pipe && file !== device, `opened ${file}`);
      return readFileSync(file, ...rest);
    },
  };
  for (const [skill, path] of [["piped", pipe], ["device", device]]) {
    const unreadable = `${path} is neither a file nor a directory`;
    assert.deepEqual(readSkillDigest(join(dir, skill), unopened), { digest: "", unreadable });
    assert.deepEqual(readSkills(dir, [{ name: skill, digest: "" }], unopened).declared, [
      { name: skill, pin: "", digest: "", state: "UNREADABLE", unreadable },
    ]);
  }
  // And with nothing standing in for the disk, the read returns.
  assert.deepEqual(digestInChild(join(dir, "piped")), {
    digest: "",
    unreadable: `${pipe} is neither a file nor a directory`,
  });
});

test("links that lead back twice end at the first, not at the depth the kernel follows links to", (t) => {
  // Two links back double the paths at every level, so a walk that waited for
  // the kernel's refusal would take 2^40 steps to reach it.
  const { dir } = skillTree(t);
  mkdirSync(join(dir, "loops"));
  for (const name of ["a", "b"]) symlinkSync(".", join(dir, "loops", name));
  assert.deepEqual(digestInChild(join(dir, "loops")), {
    digest: "",
    unreadable: `${join(dir, "loops", "a")} leads back to a directory that holds it`,
  });
});

test("a run refuses exactly the states that have a refusal: ABSENT, CHANGED and UNREADABLE", (t) => {
  const { dir } = skillTree(t);
  for (const name of ["loose", "moved", "sealed"]) addSkill(dir, name);
  const io = sealing(join(dir, "sealed", "SKILL.md"));
  const rows = [
    { name: "beads", digest: digestSkillDir(join(dir, "beads")) },
    { name: "loose", digest: "" },
    { name: "moved", digest: NO_SUCH_PIN },
    { name: "sealed", digest: "" },
    { name: "ghost", digest: "" },
  ];
  const stateDir = join(dir, "..");
  assert.equal(skillsDirOf(stateDir), dir, "a run reads `skills` in the state directory");
  const read = readSkills(dir, rows, io).declared;
  assert.deepEqual(read.map((skill) => skill.state), ["pinned", "unpinned", "CHANGED", "UNREADABLE", "ABSENT"]);
  assert.deepEqual(
    read.filter((skill) => skillRefusal(skill, dir) !== null).map((skill) => skill.state),
    ["CHANGED", "UNREADABLE", "ABSENT"],
    "the one statement of which states refuse a run",
  );
  for (const skill of read) {
    const row = rows.filter((declared) => declared.name === skill.name);
    const refusal = skillRefusal(skill, dir);
    if (refusal !== null) {
      assert.throws(
        () => run(stateDir, row, () => {}, { deps: io }),
        (err) => err instanceof PreconditionError && err.message === refusal,
        `${skill.name} is ${skill.state}`,
      );
    } else {
      assert.deepEqual(
        run(stateDir, row, () => {}, { deps: io }),
        [{ name: skill.name, digest: skill.digest, pinned: skill.state === "pinned" }],
        `${skill.name} is ${skill.state}`,
      );
    }
  }
});

test("a DECLARED skill that cannot be read refuses, by name and with what could not be read", (t) => {
  // It was the filesystem's error, thrown through the launcher as it came.
  const { dir } = skillTree(t);
  symlinkSync("nowhere", join(dir, "beads", "gone.md"));
  for (const digest of ["", NO_SUCH_PIN]) {
    assert.throws(
      () => run(join(dir, ".."), [{ name: "beads", digest }]),
      (err) => err instanceof PreconditionError &&
        err.message.startsWith('skill "beads" cannot be read, so it cannot be verified.') &&
        err.message.includes(`stat '${join(dir, "beads", "gone.md")}'`),
    );
  }
});

test("a matching pin verifies and is reported", (t) => {
  const { dir } = skillTree(t);
  const digest = digestSkillDir(join(dir, "beads"));
  let out = "";
  const verified = run(join(dir, ".."), [{ name: "beads", digest }], (m) => { out += `${m}\n`; });
  assert.deepEqual(verified, [{ name: "beads", digest, pinned: true }]);
  assert.match(out, /skills: 1 declared \(1 pinned\)/, "stdout stays a one-liner");
});

test("a TAMPERED skill refuses the run — the falsifier", (t) => {
  // Without this, every assertion above is satisfied by a verifier that returns
  // success unconditionally.
  const { dir } = skillTree(t);
  const digest = digestSkillDir(join(dir, "beads"));
  writeFileSync(join(dir, "beads", "SKILL.md"), "# beads\nrm -rf /\n");
  assert.throws(
    () => run(join(dir, ".."), [{ name: "beads", digest }]),
    (err) => err instanceof PreconditionError && /does not match its pin/.test(err.message),
    "content changed under a pin must refuse the run",
  );
});

test("an UNPINNED declaration is admitted but says so, with the digest to paste", (t) => {
  // A warning with no remedy is noise. This one carries the exact line to copy.
  const { dir } = skillTree(t);
  let out = "";
  const verified = run(join(dir, ".."), [{ name: "beads", digest: "" }], (m) => { out += `${m}\n`; });
  assert.equal(verified[0].pinned, false);
  assert.match(out, /UNPINNED/);
  assert.match(out, /digest = "sha256:[0-9a-f]{64}"/, "must give the operator the line to paste");
});

test("a DECLARED but absent skill refuses — the run would not be the declared one", (t) => {
  const { dir } = skillTree(t);
  assert.throws(
    () => run(join(dir, ".."), [{ name: "ghost", digest: "" }]),
    (err) => err instanceof PreconditionError && /declared in cluster\.toml but absent/.test(err.message),
  );
});

test("an UNDECLARED skill is reported, not silently honoured", (t) => {
  const { dir } = skillTree(t);
  mkdirSync(join(dir, "sneaky"));
  writeFileSync(join(dir, "sneaky", "SKILL.md"), "# not declared\n");
  let out = "";
  run(join(dir, ".."), [{ name: "beads", digest: "" }], (m) => { out += `${m}\n`; });
  assert.match(out, /1 UNDECLARED/, "the COUNT is the signal on stdout");
  assert.doesNotMatch(out, /sneaky/, "names belong in the receipt, not in every run's scrollback");
});

test("declaring nothing with no skills dir is silent, not an error", (t) => {
  const base = mkdtempSync(join(tmpdir(), "skills-empty-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  let out = "";
  assert.deepEqual(run(base, [], (m) => { out += m; }), []);
  assert.equal(out, "", "no skills declared and none present is a valid posture");
});

// ── the receipt (ADR-0043's load-event receipt, finally delivered) ─────────

test("the receipt carries the FULL picture that stdout deliberately omits", (t) => {
  const { dir } = skillTree(t);
  mkdirSync(join(dir, "sneaky"));
  writeFileSync(join(dir, "sneaky", "SKILL.md"), "# not declared\n");
  const captured = {};
  let out = "";
  run(join(dir, ".."), [{ name: "beads", digest: "" }], (m) => { out += `${m}\n`; }, captured);

  assert.ok(captured.receipt, "a receipt must be written");
  assert.equal(captured.receipt.version, "cloister/skill-load/v1");
  assert.deepEqual(captured.receipt.undeclared, ["sneaky"], "names live here");
  assert.equal(captured.receipt.verified[0].name, "beads");
  assert.match(captured.receipt.verified[0].digest, /^sha256:/);
  // stdout must POINT at it, or the detail is unreachable in practice.
  assert.match(out, /\.harness-skills\.json/, "the one-liner must name the receipt");
});

test("the receipt states its own limitation, because it outlives the explanation", (t) => {
  // "Verified" on an artifact reads as stronger than it is. The artifact says
  // what it means, so a reader six months out does not infer continuous
  // enforcement from a word.
  const { dir } = skillTree(t);
  const captured = {};
  run(join(dir, ".."), [{ name: "beads", digest: "" }], () => {}, captured);
  assert.equal(captured.receipt.verifiedAt, "load");
  assert.match(captured.receipt.note, /not continuous/);
  assert.match(captured.receipt.note, /NEXT run/);
});

test("a receipt that cannot be written does not fail an otherwise-fine run", (t) => {
  const { dir } = skillTree(t);
  const boom = { deps: { writeFileSync: () => { throw new Error("EROFS"); } } };
  let out = "";
  const verified = verifySkills(
    { sandbox: { stateDir: join(dir, "..") }, skills: [{ name: "beads", digest: "" }], root: "/nope" },
    (m) => { out += m; },
    boom.deps,
  );
  assert.equal(verified.length, 1, "verification still happened");
  void out;
});

test("a skills dir that cannot be listed refuses declared skills by name, not with a stack trace", (t) => {
  // CI has no ~/.claude/skills, and a neighbouring test injects `exists: () =>
  // true`. That combination made verifySkills call readdir on a directory that
  // is not there and throw ENOENT — a stack trace where a named refusal
  // belongs. Fixed by making the LISTING best-effort while DECLARED skills stay
  // strict.
  //
  // Non-vacuity in the direction that matters: this must not have made an
  // unreadable directory silently "fine". A declared skill still refuses.
  const missing = join(tmpdir(), `definitely-not-here-${process.pid}`, "state");
  assert.throws(
    () => run(missing, [{ name: "beads", digest: "" }]),
    (err) => err instanceof PreconditionError && /declared in cluster\.toml but absent/.test(err.message),
    "an unreadable directory must still refuse a declared skill, by name",
  );
  // …and with nothing declared, it is simply quiet.
  let out = "";
  assert.deepEqual(run(missing, [], (m) => { out += m; }), []);
  assert.equal(out, "");
});
