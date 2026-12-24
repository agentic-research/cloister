// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The file system a confined run gives the agent, and the trees it keeps from
// it (ADR-0042, amended 2026-12-21).
//
// A run is served from trees outside its confinement. `wrangler dev` runs the
// gateway from the cloister checkout, and each companion Worker from a
// directory of its own, and each tree holds what the run keeps from the agent:
// the Worker's source, which wrangler reloads when it changes, so a write there
// is code the gateway runs with its keys and the network; and the files the
// gateway keeps its keys and state in, `.env.local` (the vault's key) and
// `.wrangler/` (its stored state). A grant that reaches one of those trees, to
// read it or to write it, hands the agent what its confinement is for. What a
// run gives the gateway, the custody key and the dev CA's master among it, is
// kept in a directory of the run's own, which no grant reaches either
// (`withheldTrees`, ADR-0042, amended 2026-12-22), and so are the receipts its
// harness shim verifies, which outlive it (ADR-0040, amended 2026-12-24).
//
// So a run's grants are one list (`runFilesystem`), which the run's confinement
// manifest states (`confinementManifest`) and which `withheldOverlaps` holds to
// the trees before anything is minted. Every grant is held, not only the roots a
// command names: a system directory every run reads holds a checkout placed
// beneath it as surely as a root does. The operator's credential directories
// are held the same way (`credentialTrees`): nono builds its rules from grants
// alone, so a grant that holds one cannot be narrowed, and is refused
// (ADR-0042, amended 2026-12-22).
//
// Two names of one directory are one directory. A path is read as the kernel
// resolves it when it applies a grant: every link followed, and each directory
// known by the file it is (its device and inode), so a link to a tree, the
// tree's name in another case on a volume that ignores case, and a bind mount
// of the tree are the tree. What a path lies beneath is read along its own
// ancestors, so a tree mounted a second time beneath a grant is not found there.

import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

import { STOP_GRACE_MS, endedWithin } from "../child-processes.mjs";
import { LaunchUsageError, PreconditionError } from "./types.mjs";

/**
 * A path the policy grants, with what the agent may do there, and what the
 * grant is, in the words a refusal names it by.
 *
 * @typedef {object} Grant
 * @property {string} path
 * @property {"read" | "readwrite"} access
 * @property {"directory" | "file"} type
 * @property {string} what
 * @property {boolean} workspace  One of the roots the run is asked for
 *   (`--repo`), rather than a path every confined run is granted.
 */

/**
 * A tree no grant of a confined run may reach: one the run is served from, or
 * a directory that holds the operator's credentials.
 *
 * @typedef {object} WithheldTree
 * @property {string} path
 * @property {string} what  What the tree is, as a refusal names it.
 * @property {string} why  Why no grant may reach it, as a refusal ends.
 */

/**
 * The system directories and files every confined run is granted
 * (./system-grants.mjs).
 *
 * @typedef {{readDirectories: string[], readWriteDirectories: string[], readFiles: string[]}} SystemGrants
 */

/**
 * The file-system calls that place a path, which a test replaces.
 *
 * @typedef {object} FileSystem
 * @property {(path: string) => string} realpath
 * @property {(path: string) => {dev: bigint, ino: bigint}} stat
 */

/** @type {FileSystem} */
const FILE_SYSTEM = {
  // The platform's realpath(3): it also writes each name in the case the
  // volume stores it, where Node's own does not.
  realpath: (path) => realpathSync.native(path),
  // Read whole: an inode number need not fit a double.
  stat: (path) => statSync(path, { bigint: true }),
};

/** How a run's scratch directory is named, which its removal checks. */
export const SCRATCH_PREFIX = "cloister-run-";

/**
 * What a confined run grants the agent on the file system: each path it may
 * read or write. Nothing else is reachable, since nono grants only what it is
 * given, so the run's confinement manifest states these and no more
 * (`confinementManifest`, each as `canonicalGrants` resolves it).
 *
 * @param {{workdirs: string[], label: string, stateDir: string, configFile: string,
 *   skillStore: string | null, scratchDir: string, installDir: string | null}} sandbox
 * @param {{runtimeDir: string, system: SystemGrants}} host
 * @returns {{grants: Grant[]}}
 */
export function runFilesystem(sandbox, host) {
  const { system } = host;
  // ── relocate, don't narrow ────────────────────────────────────────────
  //
  // Two shared writable paths were reachable by anything the harness runs, and
  // NEITHER is fixable by narrowing a grant: nono's grants are a UNION, so a
  // read-only grant does not constrain a writable parent, and nono's library
  // applies no deny (a deny rule is its command line's, and a full deny
  // rather than a write-deny there). Measured, both times.
  //
  // What DOES work is changing where the bytes live:
  //
  //   SKILLS   ~/.claude/skills is inside a state dir that must stay writable
  //            (sessions, history, settings — 23 top-level files, and the set
  //            grows). Symlinking it to a store granted READ makes the subtree
  //            immutable while the state dir stays writable, because the
  //            symlink resolves to the target's grant. So a skill can no longer
  //            write a peer skill mid-run — the gap ADR-0061 explicitly did not
  //            close.
  //
  //   SCRATCH  /tmp was granted readwrite, so two confined runs shared it: a
  //            channel between runs that neither declared. Each run makes a
  //            directory of its own beneath the system's temporary directory,
  //            readable by its user alone, points TMPDIR at it, and removes it
  //            once the agent has ended (`removeScratch`), and /tmp is not
  //            granted at all. It was `.harness-scratch` in the checkout, which
  //            every run shared and none removed, and which put a path the
  //            agent writes inside the tree that serves the run.
  //
  // The second only works through THIS path. The `nono` CLI seeds /tmp in its
  // own defaults, so the same policy under `nono run` still leaks — the library
  // does not seed them, which is why the system grants are listed by hand
  // (./system-grants.mjs) and can decline to.
  //
  // The system grants no longer carry /tmp. /private/var/folders stays: macOS
  // puts the per-user temp there and confstr-based mktemp reaches it regardless
  // of TMPDIR, so denying it breaks tools rather than isolating them.
  /** @type {(path: string, access: Grant["access"], type: Grant["type"], what: string) => Grant} */
  const grant = (path, access, type, what) => ({ path, access, type, what, workspace: false });
  /** @type {Grant[]} */
  const grants = [
    ...system.readDirectories.map((path) =>
      grant(path, "read", "directory", `the system directory ${path}, which every confined run may read,`)),
    ...system.readFiles.map((path) =>
      grant(path, "read", "file", `the file ${path}, which every confined run may read,`)),
    ...system.readWriteDirectories.map((path) =>
      grant(path, "readwrite", "directory", `the system directory ${path}, which every confined run may write,`)),
    grant(host.runtimeDir, "readwrite", "directory", `the harness's runtime directory ${host.runtimeDir}`),
    // One grant per root the command names, read-write. A refusal blames a
    // root on the command (`refuseWithheld`), and the manifest states it as it
    // states the rest of this list.
    ...sandbox.workdirs.map((path) => ({
      ...grant(path, "readwrite", "directory", `${sandbox.label} ${path}`), workspace: true,
    })),
    grant(sandbox.stateDir, "readwrite", "directory", `the harness's state directory ${sandbox.stateDir}`),
    // The relocated skills store, granted READ. The state dir above stays
    // writable; this subtree does not, because `<stateDir>/skills` is a
    // symlink resolving here.
    ...(sandbox.skillStore
      ? [grant(sandbox.skillStore, "read", "directory", `the harness's skills store ${sandbox.skillStore}`)]
      : []),
    grant(sandbox.scratchDir, "readwrite", "directory", `the run's scratch directory ${sandbox.scratchDir}`),
    // The harness's config FILE, a sibling of its state dir rather than inside
    // it — `~/.claude` and `~/.claude.json` are two paths, and granting the
    // directory does not reach the file.
    //
    // Anthropic's own sandbox-runtime guidance says to allow BOTH
    // (code.claude.com/docs/en/sandbox-environments). Cloister granted only the
    // directory, and the result was `error: An internal error occurred
    // (EPERM)` — which masked a far better message: with the file granted,
    // `claude doctor` reports "claude.ai subscription auth not active" and
    // diagnoses the keychain itself.
    grant(sandbox.configFile, "readwrite", "file", `the harness's config file ${sandbox.configFile}`),
    // The harness's own install tree. `~/.local/bin/claude` is a shim into
    // `~/.local/share/claude/versions/<v>/`, so granting the executable's path
    // alone is not enough to run it.
    ...(sandbox.installDir
      ? [grant(sandbox.installDir, "read", "directory", `the harness's install tree ${sandbox.installDir}`)]
      : []),
  ];
  return { grants };
}

/**
 * The harness's own per-uid runtime directory under /tmp.
 *
 * Claude Code creates `/tmp/claude-<uid>` regardless of TMPDIR — it is a fixed
 * path, not a temp-file lookup — so dropping the blanket /tmp grant produced,
 * on a real run:
 *
 *     EPERM: operation not permitted, mkdir '/tmp/claude-501'
 *
 * `claude doctor` does NOT hit this, which is why the change looked safe when
 * it was verified with it. Only a full launch surfaced it.
 *
 * Granted as the SPECIFIC path rather than restoring /tmp: this is one
 * directory scoped to the current uid, so the cross-run channel that the
 * blanket grant opened — any confined run reading and writing any other run's
 * /tmp files — stays closed.
 *
 * @param {number | string} uid
 */
export function harnessRuntimeDir(uid) {
  return `/tmp/claude-${uid}`;
}

/** Why no grant reaches a tree a run is served from, as a refusal ends. */
const SERVED =
  "A tree a run is served from holds the source wrangler dev runs, which it reloads when it changes, " +
  "and the files the gateway keeps its keys and state in (.env.local, .wrangler/), so a confined " +
  "run grants the agent nothing that reaches one (ADR-0042). To have an agent work on cloister itself, " +
  "give it a checkout of its own (git worktree add) and serve the run from this one.";

/** Why no grant reaches the directory runs keep their variables in, as a refusal ends. */
const RUN_VARIABLES =
  "Each run keeps what it gives the gateway, in custody the harness's key, in a directory of its own " +
  "there, so a confined run grants the agent nothing that reaches it (ADR-0042, amended 2026-12-22). " +
  "Name a directory that does not hold it, or set CLOISTER_STATE_DIR to move it.";

/** Why no grant reaches the directory runs keep their receipts in, as a refusal ends. */
const RUN_RECEIPTS =
  "Each run keeps there the gateway's receipts its harness shim verifies, with what each commits to, " +
  "the operator's record of what the gateway answered, so a confined run grants the agent nothing that " +
  "reaches it (ADR-0040, amended 2026-12-24). Name a directory that does not hold it, or set " +
  "CLOISTER_STATE_DIR to move it.";

/** Why no grant reaches a credential directory, as a refusal ends. */
const CREDENTIALS =
  "A directory that holds your credentials is reached by no grant of a confined run: the sandbox " +
  "applies grants alone, so one cannot be carved out of a grant that holds it (ADR-0042, amended " +
  "2026-12-22). Name a directory that holds none of them.";

/**
 * The trees a run is served from: the checkout the gateway runs from, and the
 * directory of each companion Worker the run starts.
 *
 * @param {string} root
 * @param {{service: string, envVar: string, dir: string | null}[]} companions
 * @returns {WithheldTree[]}
 */
export function servingTrees(root, companions) {
  return [
    { path: root, what: "the checkout that serves this run", why: SERVED },
    ...companions.flatMap((companion) => (companion.dir
      ? [{
          path: resolve(companion.dir),
          what: `the directory companion Worker ${companion.service} runs from (${companion.envVar})`,
          why: SERVED,
        }]
      : [])),
  ];
}

/**
 * The directories in the operator's home that hold their credentials.
 *
 * @param {string} home
 * @returns {WithheldTree[]}
 */
export function credentialTrees(home) {
  return [".ssh", ".aws", ".config/gcloud"].map((name) => ({
    path: join(home, name),
    what: "a directory that holds your credentials",
    why: CREDENTIALS,
  }));
}

/**
 * The trees no grant of a confined run may reach.
 *
 * @param {string} root
 * @param {{service: string, envVar: string, dir: string | null}[]} companions
 * @param {string} home
 * @param {{runs: string, receipts: string}} state  the directory each run keeps
 *   its gateway variables in, and the one each keeps the receipts its shim
 *   verifies in (`resolveInstallLayout().harnessRuns`, `.harnessReceipts`)
 */
export function withheldTrees(root, companions, home, state) {
  return [
    ...servingTrees(root, companions),
    ...credentialTrees(home),
    { path: state.runs, what: "the directory runs keep the gateway's variables in", why: RUN_VARIABLES },
    { path: state.receipts, what: "the directory runs keep the receipts their harness shim verifies in", why: RUN_RECEIPTS },
  ];
}

/** How a grant stands to a tree, as a refusal says it. */
const STANDING = { same: "is", inside: "lies inside", holds: "holds" };

/**
 * Each way a grant reaches a withheld tree: the grant is the tree, lies inside
 * it, or holds it. Each is said as a line of a refusal.
 *
 * @param {Grant[]} grants
 * @param {WithheldTree[]} trees
 * @param {FileSystem} [io]
 * @returns {{grant: Grant, line: string, why: string}[]}
 */
export function withheldOverlaps(grants, trees, io = FILE_SYSTEM) {
  const placed = trees.map((tree) => ({ tree, at: locate(tree.path, io) }));
  /** @type {{grant: Grant, line: string, why: string}[]} */
  const overlaps = [];
  for (const grant of grants) {
    const at = locate(grant.path, io);
    for (const { tree, at: treeAt } of placed) {
      const how = relation(at, treeAt);
      if (how === "apart") continue;
      overlaps.push({
        grant,
        line: `${grant.what} ${STANDING[how]} ${tree.what}${how === "same" ? "" : ` (${tree.path})`}.`,
        why: tree.why,
      });
    }
  }
  return overlaps;
}

/**
 * The refusal of grants that reach withheld trees: each, and why none may.
 *
 * @param {{line: string, why: string}[]} overlaps
 */
export function withheldRefusal(overlaps) {
  return [
    ...overlaps.map(({ line }) => line),
    ...new Set(overlaps.map(({ why }) => why)),
  ].join("\n");
}

/**
 * Refuse grants that reach a withheld tree: as a fault of the command when a
 * root it names is among them, and of the machine otherwise.
 *
 * @param {{grant: Grant, line: string, why: string}[]} overlaps
 */
export function refuseWithheld(overlaps) {
  if (!overlaps.length) return;
  if (overlaps.some(({ grant }) => grant.workspace)) throw new LaunchUsageError(withheldRefusal(overlaps));
  throw new PreconditionError(withheldRefusal(overlaps), 2);
}

/**
 * Validate a set of writable roots, in the order given.
 *
 * Lives HERE, not at a door, because it is a property of the confinement rather
 * than of one command's argument syntax: the run's confinement manifest states
 * each root it is given, so any door that can add a root can make it name one
 * tree twice, or a root inside another as if it narrowed something. Putting the
 * check in `cloister run` only would leave HARNESS_WORKDIRS='["/a","/a/b"]'
 * accepted — the same defect, reachable by the other door, with the CLI's tests
 * still green.
 *
 * Two roots are compared as the kernel resolves them (`relation`), so a link
 * to a root, or the root's name in another case on a volume that ignores case,
 * is the root given twice, and every root lies inside `/`.
 *
 * `label` supplies the caller's vocabulary so the message names what the person
 * actually typed (`--repo` or the env var), without a second implementation.
 *
 * @param {string[]} dirs Absolute, already resolved.
 * @param {string} label
 * @param {FileSystem} [io]
 */
export function validateWorkdirSet(dirs, label, io = FILE_SYSTEM) {
  if (!dirs.length) {
    throw new LaunchUsageError(`${label} is required: name the ONLY directory the harness may touch`);
  }
  const placed = dirs.map((dir) => locate(dir, io));
  for (let i = 0; i < dirs.length; i++) {
    for (let j = i + 1; j < dirs.length; j++) {
      const how = relation(placed[i], placed[j]);
      // DUPLICATE: two roots, one tree, which the document states once.
      if (how === "same") {
        throw new LaunchUsageError(
          `${label} ${dirs[i]} given twice${dirs[i] === dirs[j] ? "" : ` (as ${dirs[j]})`}. One tree is ` +
          `one grant: name it once.`,
        );
      }
      // NESTED: the same thing in slower motion. The inner grant adds nothing
      // the outer one did not already give, and reads as if it narrowed something.
      if (how !== "apart") {
        const [inner, outer] = how === "inside" ? [dirs[i], dirs[j]] : [dirs[j], dirs[i]];
        throw new LaunchUsageError(
          `${label} ${inner} is inside ${label} ${outer}. The inner grant adds ` +
          `nothing — the outer one already grants it, writable — so it reads as ` +
          `a narrowing it is not. Drop one.`,
        );
      }
    }
  }
  return dirs;
}

/**
 * Where `path` is, as the kernel resolves it.
 *
 * `real` is the path with every link followed; `chain` names each directory
 * from it up to `/` by the file it is (device and inode). A path that does not
 * exist yet (the run's scratch directory, before the run makes it) is placed
 * by its nearest ancestor that does, with the rest appended as written, and
 * `exists` is false.
 *
 * @param {string} path  absolute
 * @param {FileSystem} io
 * @returns {{real: string, exists: boolean, chain: string[]}}
 */
function locate(path, io) {
  /** @type {string[]} */
  const rest = [];
  let at = path;
  /** @type {string} */
  let real;
  for (;;) {
    try {
      real = io.realpath(at);
      break;
    } catch (error) {
      const code = /** @type {{code?: unknown}} */ (error)?.code;
      // A path that is missing, or runs through a file, is placed by an
      // ancestor. Anything else (a loop, a directory it may not search) leaves
      // it unplaced, and what cannot be placed cannot be shown apart.
      if ((code !== "ENOENT" && code !== "ENOTDIR") || at === dirname(at)) {
        throw new PreconditionError(
          `${path} cannot be resolved (${typeof code === "string" ? code : String(error)}), so a run ` +
          `cannot tell what it reaches.`,
          2,
        );
      }
      rest.unshift(basename(at));
      at = dirname(at);
    }
  }
  /** @type {string[]} */
  const chain = [];
  for (let dir = real; ; dir = dirname(dir)) {
    const { dev, ino } = io.stat(dir);
    chain.push(`${dev}:${ino}`);
    if (dir === dirname(dir)) break;
  }
  return { real: rest.length ? join(real, ...rest) : real, exists: rest.length === 0, chain };
}

/**
 * How `a` stands to `b`: the same directory, inside it, holding it, or apart.
 * A path that exists is known by the file it is, so it is found on the other's
 * chain under whatever name the other reaches it by; one that does not is known
 * by its path.
 *
 * @param {ReturnType<typeof locate>} a
 * @param {ReturnType<typeof locate>} b
 * @returns {"same" | "inside" | "holds" | "apart"}
 */
function relation(a, b) {
  const aInB = b.exists ? a.chain.includes(b.chain[0]) : beneath(a.real, b.real);
  const bInA = a.exists ? b.chain.includes(a.chain[0]) : beneath(b.real, a.real);
  if (aInB && bInA) return "same";
  if (aInB) return "inside";
  if (bInA) return "holds";
  return "apart";
}

/**
 * True when `child` is `parent` or lies beneath it, read as paths: a path
 * relation, not a substring one, so `/tmp/repo` does not hold `/tmp/repo-two`.
 *
 * @param {string} child @param {string} parent
 */
function beneath(child, parent) {
  return child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

/**
 * The grants as the kernel applies them, which the run's confinement manifest
 * states (`confinementManifest`; ADR-0042, amended 2026-12-22): each path as
 * nono resolves it when it applies the grant, every link followed (a path that
 * does not exist yet, the run's scratch directory, by its nearest ancestor that
 * does), and two grants that resolve to one path made one, read-write when
 * either is, since grants are a union. The sandbox refuses a path that resolves
 * to another.
 *
 * @param {Grant[]} grants
 * @param {FileSystem} [io]
 * @returns {Grant[]}
 */
export function canonicalGrants(grants, io = FILE_SYSTEM) {
  /** @type {Map<string, Grant>} */
  const byPath = new Map();
  for (const grant of grants) {
    const path = locate(grant.path, io).real;
    const held = byPath.get(path);
    if (!held) {
      byPath.set(path, { ...grant, path });
    } else if (held.type !== grant.type) {
      throw new PreconditionError(
        `${grant.what} and ${held.what} are one path, ${path}, granted as a ${grant.type} and as a ` +
        `${held.type}, so a run cannot say which it grants.`,
        2,
      );
    } else if (grant.access === "readwrite" && held.access !== "readwrite") {
      byPath.set(path, { ...grant, path });
    }
  }
  return [...byPath.values()];
}

/**
 * Where a run's scratch directory goes: a name of its own beneath the system's
 * temporary directory, resolved. The run makes it when it starts the agent
 * (`makeScratch`), and removes it once the agent has ended (`removeScratch`).
 *
 * @param {string} temporary  the system's temporary directory (`os.tmpdir()`)
 * @param {FileSystem} [io]
 */
export function scratchPath(temporary, io = FILE_SYSTEM) {
  let real;
  try {
    real = io.realpath(temporary);
  } catch (error) {
    throw new PreconditionError(
      `the system's temporary directory ${temporary} cannot be resolved ` +
      `(${String(/** @type {{code?: unknown}} */ (error)?.code ?? error)}); a run makes its scratch ` +
      `directory there. Set TMPDIR to a directory that exists.`,
      2,
    );
  }
  return join(real, `${SCRATCH_PREFIX}${randomUUID()}`);
}

/**
 * Make the run's scratch directory. With no `recursive`, `mkdir` fails when
 * anything is at the path, a link among them, so the run writes into a
 * directory it made; the mode leaves it to the operator's user alone.
 *
 * @param {string} dir
 * @param {(path: string, options: {mode: number}) => void} mkdir
 */
export function makeScratch(dir, mkdir) {
  try {
    mkdir(dir, { mode: 0o700 });
  } catch (error) {
    throw new PreconditionError(
      `the run's scratch directory ${dir} could not be made ` +
      `(${String(/** @type {{code?: unknown}} */ (error)?.code ?? error)}). A run makes it beneath the ` +
      `system's temporary directory: set TMPDIR to a directory you can write.`,
      2,
    );
  }
}

/**
 * Remove the run's scratch directory once the agent has ended.
 *
 * The agent wrote that tree, and a process it started can outlive it. Node's
 * recursive removal walks a tree by path, so a process still running beside it
 * can turn a directory into a link between two of its steps, and the removal
 * then deletes what the link names, with the operator's permissions. The
 * system's `rm -r` walks the tree through the directories it has opened and
 * follows no link (fts(3), physical), so it removes the tree and nothing else,
 * whatever still runs.
 *
 * It waits for the agent first, so the tree is still: the run has sent it TERM,
 * and it is sent KILL if it has not ended within the grace. What it cannot
 * remove, it names.
 *
 * @param {string} dir
 * @param {import("../child-processes.mjs").ChildLike | null} agent
 * @param {{log: (message: string) => void, graceMs?: number,
 *   removeTree?: (dir: string) => {status: number | null, error?: Error}}} io
 */
export async function removeScratch(dir, agent, { log, graceMs = STOP_GRACE_MS, removeTree = systemRemove }) {
  // What this removes is a directory a run made: a guard on the one call here
  // that deletes a tree.
  if (!basename(dir).startsWith(SCRATCH_PREFIX)) {
    throw new Error(`refusing to remove ${dir}: it is not a run's scratch directory`);
  }
  if (agent && !(await endedWithin(agent, graceMs))) {
    agent.kill("SIGKILL");
    if (!(await endedWithin(agent, graceMs))) {
      log(`cloister — the agent has not ended, so its scratch directory is left at ${dir}`);
      return;
    }
  }
  const result = removeTree(dir);
  if (result.error || result.status !== 0) {
    log(
      `cloister — the run's scratch directory ${dir} was not removed: ` +
      `${result.error ? result.error.message : `rm exited ${result.status}`}`,
    );
  }
}

/** @param {string} dir */
function systemRemove(dir) {
  return spawnSync("rm", ["-rf", "--", dir], { stdio: ["ignore", "ignore", "inherit"], timeout: 60_000 });
}
