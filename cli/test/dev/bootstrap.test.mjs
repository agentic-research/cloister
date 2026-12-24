// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister dev bootstrap` (cli/lib/dev/bootstrap.mjs): what it adds to a
// checkout's .env.local, and that it changes nothing the file sets.
// `planEnvLocal` decides from what wrangler reads in the file: these hold each
// rule, and the fingerprint to the runtime's own derivation, which reads the
// key as the CA bundle's verifier reads it (rootPublicKeyBytes) and digests it
// (fingerprintFromPubkey). `bootstrapLocalDev` reads the file, and the file
// with what it adds, through this checkout's wrangler, in a directory of the
// test's own. Fixture values only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { BootstrapError, bootstrapLocalDev, planEnvLocal } from "../../lib/dev/bootstrap.mjs";
import { StopRequested } from "../../lib/child-processes.mjs";
import { EnvFileError, wranglerReads } from "../../lib/dev/wrangler-env-files.mjs";
import { nodeProgram, stillRuns, within } from "../fixtures/stand-ins.mjs";
import { fingerprintFromPubkey } from "../../../src/routes/actor-fingerprint.ts";

/** This checkout, whose wrangler reads each file. */
const REPO = fileURLToPath(new URL("../../..", import.meta.url));

/** A key whose base64 holds `/`, so the two alphabets write it differently. */
const KEY = Buffer.alloc(32, 0xff);
const KEY_TEXT = KEY.toString("base64");
const FP = await fingerprintFromPubkey(new Uint8Array(KEY));
const OTHER_FP = `sha256:${"0".repeat(64)}`;

/** The bytes bootstrap draws a vault key from, in a test, and the key. */
const random = (/** @type {number} */ size) => Buffer.alloc(size, 0xab);
const NEW_KEY = "ab".repeat(32);

/** What bootstrap adds to a file that sets none of what the Worker needs. */
const VAULT = Object.freeze({ VAULT_KEK_SOURCE: "env://DEV_VAULT_KEK", DEV_VAULT_KEK: NEW_KEY });

/** An authority that answers with the key. */
const ANSWERED = Object.freeze({ ok: true, pubkey: KEY_TEXT, via: "the fixture's authority" });

/**
 * What `planEnvLocal` decides of a file whose values wrangler reads as
 * `values`, an authority answering `fetched` when it is asked; and how many
 * times it was asked.
 */
async function plan(values, { env = {}, fetched = { ok: false, why: "the fixture has none" } } = {}) {
  let asked = 0;
  const planned = await planEnvLocal(new Map(Object.entries(values)), {
    env,
    random,
    fetchPubkey: async () => { asked++; return fetched; },
  });
  return { ...planned, additions: Object.fromEntries(planned.additions), asked };
}

test("a file that sets nothing is given the vault's source and a new key, and the authority's key and its fingerprint when one answers", async () => {
  const answered = await plan({}, { fetched: ANSWERED });
  assert.deepEqual(answered.additions, { ...VAULT, INTERLACE_ROOT_PUBKEY: KEY_TEXT, INTERLACE_ACTOR_FP: FP });
  assert.deepEqual(answered.problems, []);
  assert.equal(answered.asked, 1);
  const unanswered = await plan({});
  assert.deepEqual(unanswered.additions, VAULT);
  assert.deepEqual(unanswered.problems, []);
  assert.ok(unanswered.notes.some((note) => note.includes("the fixture has none")), "it says why it added no key");
});

test("a value the file sets is kept, and nothing is asked for again", async () => {
  const set = { ...VAULT, DEV_VAULT_KEK: "the operator's key", INTERLACE_ROOT_PUBKEY: KEY_TEXT, INTERLACE_ACTOR_FP: FP };
  const kept = await plan(set, { fetched: { ok: true, pubkey: "another key", via: "another authority" } });
  assert.deepEqual(kept, { ...kept, additions: {}, problems: [], asked: 0 });
});

test("the vault's source: one of the operator's own is given no key, an empty one is a problem, and bootstrap's own is read trimmed, as the vault reads it", async () => {
  const own = await plan({ VAULT_KEK_SOURCE: "keychain://cloister/dev" });
  assert.deepEqual(own.additions, {});
  assert.deepEqual(own.problems, []);
  for (const empty of ["", "  "]) {
    const refused = await plan({ VAULT_KEK_SOURCE: empty }, { fetched: ANSWERED });
    assert.match(refused.problems.join("\n"), /^VAULT_KEK_SOURCE is set empty/);
    assert.equal(refused.asked, 0, "nothing is asked for while a problem stands");
  }
  const spaced = await plan({ VAULT_KEK_SOURCE: "  env://DEV_VAULT_KEK " });
  assert.deepEqual(spaced.additions, { DEV_VAULT_KEK: NEW_KEY });
});

test("an empty vault key is a problem: the vault reads no key from it, and bootstrap replaces none", async () => {
  const refused = await plan({ DEV_VAULT_KEK: "" });
  assert.match(refused.problems.join("\n"), /^DEV_VAULT_KEK is set empty/);
  assert.equal(refused.asked, 0);
});

test("INTERLACE_PUBKEY_REFRESH is retired: bootstrap fetches no key over one the file sets", async () => {
  const refused = await plan({}, { env: { INTERLACE_PUBKEY_REFRESH: "1" }, fetched: ANSWERED });
  assert.match(refused.problems.join("\n"), /^INTERLACE_PUBKEY_REFRESH is retired/);
  assert.equal(refused.asked, 0);
});

test("the fingerprint added is the one the runtime derives from the key: either alphabet, padded or not", async () => {
  const texts = [KEY_TEXT, KEY_TEXT.replace(/=+$/, ""), KEY.toString("base64url")];
  assert.equal(new Set(texts).size, 3, "the three texts differ");
  for (const text of texts) {
    const derived = await plan({ ...VAULT, INTERLACE_ROOT_PUBKEY: text });
    assert.deepEqual(derived.additions, { INTERLACE_ACTOR_FP: FP }, `${text} is read as the key`);
  }
});

test("a key text the runtime cannot read is a problem, from the file or from an authority, and no fingerprint is derived", async () => {
  // Node's Buffer skips a character outside the alphabet and decodes the rest;
  // the runtime refuses the text, so no fingerprint of it is the key's.
  const unread = [
    [`${KEY_TEXT.slice(0, 10)}!${KEY_TEXT.slice(10)}`, /is not base64 \(RFC 4648 §4 or §5\)/],
    [`${KEY_TEXT} trailing`, /is not base64 \(RFC 4648 §4 or §5\)/],
    ...[1, 31, 33, 64].map((length) => [Buffer.alloc(length, 0xff).toString("base64"), new RegExp(`is ${length} bytes`)]),
  ];
  for (const [text, why] of unread) {
    const inFile = await plan({ ...VAULT, INTERLACE_ROOT_PUBKEY: text });
    assert.match(inFile.problems.join("\n"), /^INTERLACE_ROOT_PUBKEY is not a key the runtime reads: /);
    assert.match(inFile.problems.join("\n"), why);
    assert.deepEqual(inFile.additions, {});
    const answered = await plan(VAULT, { fetched: { ok: true, pubkey: text, via: "the fixture's authority" } });
    assert.match(answered.problems.join("\n"), /^the key the fixture's authority answers with is not one the runtime reads: /);
    assert.deepEqual(answered.additions, {});
  }
});

test("a fingerprint the file sets: the key's is kept, an empty one is kept, another is a problem naming the key's, and a malformed one is a problem", async () => {
  const withKey = { ...VAULT, INTERLACE_ROOT_PUBKEY: KEY_TEXT };
  for (const fp of [FP, ""]) {
    const kept = await plan({ ...withKey, INTERLACE_ACTOR_FP: fp });
    assert.deepEqual([kept.additions, kept.problems], [{}, []], JSON.stringify(fp));
  }
  const other = await plan({ ...withKey, INTERLACE_ACTOR_FP: OTHER_FP });
  assert.deepEqual(other.problems, [
    `INTERLACE_ACTOR_FP is not the fingerprint of INTERLACE_ROOT_PUBKEY, which is ${FP}: write that there, or remove the line for bootstrap to add it.`,
  ]);
  // Malformed, it is refused whatever the key, unshown, and no key is asked for.
  const malformed = await plan({ ...VAULT, INTERLACE_ACTOR_FP: "sha256:fixture-secret" }, { fetched: ANSWERED });
  assert.deepEqual(malformed.problems, [
    "INTERLACE_ACTOR_FP is not a fingerprint the runtime reads, which refuses it whatever the key: " +
    "write the fingerprint of INTERLACE_ROOT_PUBKEY there, or remove the line for bootstrap to add it.",
  ]);
  assert.equal(malformed.asked, 0);
  // Each problem is said at once: an unreadable key beside it too. Beside a
  // key it reads, nothing is added in its place.
  const both = await plan({ ...VAULT, INTERLACE_ACTOR_FP: "sha256:not-hex", INTERLACE_ROOT_PUBKEY: "AA" });
  assert.equal(both.problems.length, 2, both.problems.join("\n"));
  const besideKey = await plan({ ...withKey, INTERLACE_ACTOR_FP: "sha256:not-hex" });
  assert.deepEqual([besideKey.additions, besideKey.problems.length], [{}, 1]);
});

test("with no key, or an empty one, no fingerprint is derived or checked, and none is asked for over an empty one", async () => {
  const empty = await plan({ ...VAULT, INTERLACE_ROOT_PUBKEY: "" }, { fetched: ANSWERED });
  assert.deepEqual([empty.additions, empty.problems, empty.asked], [{}, [], 0]);
  const emptyWithFp = await plan({ ...VAULT, INTERLACE_ROOT_PUBKEY: "", INTERLACE_ACTOR_FP: OTHER_FP });
  assert.deepEqual([emptyWithFp.additions, emptyWithFp.problems], [{}, []]);
});

/** What this checkout's wrangler reads from a file holding `text`. */
const readWithRepo = (/** @type {Uint8Array} */ text) => wranglerReads({ checkout: REPO, text, spawn });

/** As `readWithRepo`, as an object. */
async function readAsWrangler(text) {
  return Object.fromEntries(await readWithRepo(Buffer.from(text)));
}

/** A fetch on a machine with no network. */
const offline = async () => { throw new TypeError("fetch failed: the fixture has no network"); };

/** A checkout's directory of the test's own, with `.env.local` holding `text` when it is given. */
function checkout(t, text, mode = 0o600) {
  const root = mkdtempSync(join(tmpdir(), "cloister-bootstrap-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (text !== undefined) {
    writeFileSync(join(root, ".env.local"), text);
    chmodSync(join(root, ".env.local"), mode);
  }
  return root;
}

/**
 * Bootstrap `root` offline, with no signet, reading with this checkout's
 * wrangler: what it returned, logged and said was wrong.
 */
async function bootstrap(root, { env = {}, fetchImpl = offline, readEnvText = readWithRepo, stop, spawnWith = spawn } = {}) {
  const logged = [];
  const errors = [];
  const result = await bootstrapLocalDev({
    root,
    env: { SIGNET_BIN: join(root, "no-signet-here"), ...env },
    fetchImpl,
    spawn: spawnWith,
    random,
    stop,
    readEnvText,
    log: (line) => logged.push(line),
    errLog: (line) => errors.push(line),
  });
  return { ...result, logged: logged.join("\n"), errors: errors.join("\n") };
}

/** The mode of a file, as `ls` writes its permissions. */
const modeOf = (path) => statSync(path).mode & 0o777;

test("a checkout with no .env.local is given one, made readable by you alone, that wrangler reads as bootstrap wrote it", async (t) => {
  // Made so, not narrowed once made: under a mask that leaves others read,
  // nothing is narrowed.
  const mask = process.umask(0o022);
  t.after(() => process.umask(mask));
  const root = checkout(t);
  const done = await bootstrap(root);
  assert.equal(done.status, 0, done.errors);
  const file = join(root, ".env.local");
  assert.equal(modeOf(file), 0o600);
  assert.ok(!done.logged.includes("made it readable by you alone"), done.logged);
  assert.deepEqual(await readAsWrangler(readFileSync(file)), VAULT);
  assert.deepEqual(done.added, Object.keys(VAULT));
  assert.ok(readFileSync(file, "utf8").startsWith("# "), "it opens with what it is");
  assert.ok(!done.logged.includes(NEW_KEY), "the key is not shown");
});

test("what bootstrap adds goes after what the file holds, which it writes nowhere else, and wrangler reads each value as before", async (t) => {
  const original = [
    "# the operator's own",
    "export OPERATOR_A=1",
    "OPERATOR_B: two",
    'OPERATOR_C="x#y" # kept',
    "OPERATOR_D='$OPERATOR_A expands'",
    "OPERATOR_E='a line",
    "and the next'",
    `INTERLACE_ROOT_PUBKEY=${KEY_TEXT}`,
    "OPERATOR_F=the last line ends with no line feed",
  ].join("\r\n");
  const root = checkout(t, original);
  const before = await readAsWrangler(original);
  const done = await bootstrap(root, { fetchImpl: async () => assert.fail("a key the file sets is not fetched") });
  assert.equal(done.status, 0, done.errors);
  const after = readFileSync(join(root, ".env.local"));
  assert.equal(after.subarray(0, Buffer.byteLength(original)).toString(), original, "what the file held is as it was");
  // Its last line ended, and what bootstrap adds marked as its.
  assert.ok(after.subarray(Buffer.byteLength(original)).toString().startsWith("\n\n# Added by cloister dev bootstrap.\n"));
  assert.deepEqual(await readAsWrangler(after), { ...before, ...VAULT, INTERLACE_ACTOR_FP: FP });
  assert.deepEqual(done.added, [...Object.keys(VAULT), "INTERLACE_ACTOR_FP"]);
});

test("an empty .env.local is given what bootstrap adds from its first line", async (t) => {
  const root = checkout(t, "");
  const done = await bootstrap(root);
  assert.equal(done.status, 0, done.errors);
  const after = readFileSync(join(root, ".env.local"), "utf8");
  assert.ok(after.startsWith("# Added by cloister dev bootstrap.\n"), after.split("\n")[0]);
  assert.deepEqual(await readAsWrangler(after), VAULT);
});

test("a file that sets every value is left as it is, and made readable by you alone", async (t) => {
  const original = `${Object.entries(VAULT).map(([name, value]) => `${name}=${value}`).join("\n")}\n` +
    `INTERLACE_ROOT_PUBKEY=${KEY_TEXT}\nINTERLACE_ACTOR_FP=${FP}\n`;
  const root = checkout(t, original, 0o644);
  const done = await bootstrap(root, { fetchImpl: async () => assert.fail("nothing is fetched") });
  assert.equal(done.status, 0, done.errors);
  assert.equal(readFileSync(join(root, ".env.local"), "utf8"), original);
  assert.equal(modeOf(join(root, ".env.local")), 0o600);
  assert.match(done.logged, /its mode was 0644, and is 0600/);
  assert.deepEqual(done.added, []);
});

test("a last line that reads otherwise once a line follows it: the file is left as it is, its values unshown", async (t) => {
  // `NAME:` as a file's last line binds nothing, and once a line follows it,
  // takes that line as its value.
  const original = "OPERATOR_SECRET=fixture-secret\nNOTE:";
  assert.deepEqual(await readAsWrangler(original), { OPERATOR_SECRET: "fixture-secret" });
  assert.deepEqual(await readAsWrangler(`${original}\nNEXT=1\n`), { OPERATOR_SECRET: "fixture-secret", NOTE: "NEXT=1" });
  const root = checkout(t, original, 0o640);
  await assert.rejects(bootstrap(root), (error) => error instanceof BootstrapError &&
    error.message.includes("NOTE") && !error.message.includes("fixture-secret") && !error.message.includes(NEW_KEY));
  assert.equal(readFileSync(join(root, ".env.local"), "utf8"), original);
  assert.equal(modeOf(join(root, ".env.local")), 0o640, "nothing changes, its mode neither");
});

test("the file with what bootstrap adds is written only when it reads as the file did, each addition as written, and nothing more", async (t) => {
  // A reader that reads the file with the addition otherwise, as another
  // wrangler might: each way is refused, naming the value and not showing it.
  const original = "OPERATOR_SECRET=fixture-secret\n";
  for (const name of ["OPERATOR_SECRET", "DEV_VAULT_KEK", "UNWRITTEN"]) {
    const root = checkout(t, original);
    let reads = 0;
    const readOtherwise = async (/** @type {Uint8Array} */ text) => {
      const read = await readWithRepo(text);
      if (reads++ > 0) read.set(name, "fixture-otherwise");
      return read;
    };
    await assert.rejects(bootstrap(root, { readEnvText: readOtherwise }), (error) => error instanceof BootstrapError &&
      error.message.includes(`wrangler would read ${name} otherwise`) && !error.message.includes("fixture-"), name);
    assert.equal(readFileSync(join(root, ".env.local"), "utf8"), original, name);
  }
});

test("a value the Worker cannot use is named, never shown, and nothing is written", async (t) => {
  const original = `OPERATOR_SECRET=fixture-secret\nDEV_VAULT_KEK=\nINTERLACE_ROOT_PUBKEY=${KEY_TEXT}\nINTERLACE_ACTOR_FP=${OTHER_FP}\n`;
  const root = checkout(t, original, 0o644);
  const done = await bootstrap(root);
  assert.equal(done.status, 1);
  assert.match(done.errors, /DEV_VAULT_KEK is set empty/);
  assert.match(done.errors, /INTERLACE_ACTOR_FP is not the fingerprint of INTERLACE_ROOT_PUBKEY/);
  for (const value of ["fixture-secret", OTHER_FP]) assert.ok(!`${done.errors}${done.logged}`.includes(value), value);
  assert.equal(readFileSync(join(root, ".env.local"), "utf8"), original);
  assert.equal(modeOf(join(root, ".env.local")), 0o644);
});

test("a link is followed: what bootstrap adds goes into the file it names, and the link stays", async (t) => {
  const root = checkout(t);
  const target = join(root, "elsewhere.env");
  writeFileSync(target, "OPERATOR=kept\n", { mode: 0o600 });
  symlinkSync(target, join(root, ".env.local"));
  const done = await bootstrap(root);
  assert.equal(done.status, 0, done.errors);
  assert.ok(lstatSync(join(root, ".env.local")).isSymbolicLink());
  assert.deepEqual(await readAsWrangler(readFileSync(target)), { OPERATOR: "kept", ...VAULT });
});

test("a link to no file is refused, and nothing is made", async (t) => {
  const root = checkout(t);
  symlinkSync(join(root, "missing.env"), join(root, ".env.local"));
  await assert.rejects(bootstrap(root), BootstrapError);
  assert.equal(existsSync(join(root, "missing.env")), false);
});

test("a file with a vault beside it, which dotenv can read in its place, is refused before it is read, and none is made beside a vault", async (t) => {
  const VAULT = 'DOTENV_VAULT_DEVELOPMENT="fixture"\n';
  const readEnvText = async () => assert.fail("nothing is read");
  const root = checkout(t, "OPERATOR=kept\n");
  writeFileSync(join(root, ".env.local.vault"), VAULT);
  await assert.rejects(bootstrap(root, { readEnvText }), EnvFileError);
  assert.equal(readFileSync(join(root, ".env.local"), "utf8"), "OPERATOR=kept\n");
  const none = checkout(t);
  writeFileSync(join(none, ".env.local.vault"), VAULT);
  await assert.rejects(bootstrap(none, { readEnvText }), EnvFileError);
  assert.equal(existsSync(join(none, ".env.local")), false);
});

test("a file that changes while bootstrap reads it is left as it changed", async (t) => {
  const root = checkout(t, "OPERATOR=first\n");
  const file = join(root, ".env.local");
  let reads = 0;
  const changing = async (/** @type {Uint8Array} */ text) => {
    if (++reads === 1) writeFileSync(file, "OPERATOR=second\n");
    return readWithRepo(text);
  };
  await assert.rejects(bootstrap(root, { readEnvText: changing }), (error) => error instanceof BootstrapError &&
    error.message.includes("changed while bootstrap read it"));
  assert.equal(readFileSync(file, "utf8"), "OPERATOR=second\n");
});

test("a file made while bootstrap reads is not written over", async (t) => {
  const root = checkout(t);
  const file = join(root, ".env.local");
  const making = async (/** @type {Uint8Array} */ text) => {
    writeFileSync(file, "OPERATOR=made\n");
    return readWithRepo(text);
  };
  await assert.rejects(bootstrap(root, { readEnvText: making }), BootstrapError);
  assert.equal(readFileSync(file, "utf8"), "OPERATOR=made\n");
});

test("a stop ends bootstrap, while it waits on an authority or on wrangler, and nothing is written", async (t) => {
  const asked = new StopRequested("SIGTERM");
  const root = checkout(t, "OPERATOR=kept\n");
  const atFetch = new AbortController();
  const stopping = async () => {
    atFetch.abort(asked);
    throw new DOMException("This operation was aborted", "AbortError");
  };
  await assert.rejects(bootstrap(root, { stop: atFetch.signal, fetchImpl: stopping }), (error) => error === asked);
  assert.equal(readFileSync(join(root, ".env.local"), "utf8"), "OPERATOR=kept\n");
  // A stop once wrangler's reader has started ends its process group.
  const atRead = new AbortController();
  const started = [];
  const spawnThenStop = (/** @type {any[]} */ ...args) => {
    const child = spawn(...args);
    started.push(child);
    // Once runInGroup waits on it, as a signal heard then is.
    queueMicrotask(() => atRead.abort(asked));
    return child;
  };
  const stoppedRead = (/** @type {Uint8Array} */ text) => wranglerReads({ checkout: REPO, text, spawn: spawnThenStop, stop: atRead.signal });
  await assert.rejects(bootstrap(root, { readEnvText: stoppedRead }), (error) => error === asked);
  assert.equal(started.length, 1);
  assert.notEqual(started[0].exitCode ?? started[0].signalCode, null, "the reader has ended");
  assert.equal(readFileSync(join(root, ".env.local"), "utf8"), "OPERATOR=kept\n");
  // A stop while signet runs ends its process group.
  writeFileSync(join(root, "wait.mjs"), "setTimeout(() => {}, 30_000);\n");
  const signet = nodeProgram(join(root, "signet"), join(root, "wait.mjs"));
  const atSignet = new AbortController();
  /** @type {import("node:child_process").ChildProcess[]} */
  const ran = [];
  const spawnSignetThenStop = (/** @type {any[]} */ ...args) => {
    const child = spawn(...args);
    ran.push(child);
    queueMicrotask(() => atSignet.abort(asked));
    return child;
  };
  const stoppedAtSignet = bootstrap(root, { env: { SIGNET_BIN: signet }, stop: atSignet.signal, spawnWith: spawnSignetThenStop });
  await assert.rejects(within(stoppedAtSignet, () => "bootstrap, stopped while signet runs"), (error) => error === asked);
  assert.equal(ran.length, 1);
  assert.equal(stillRuns(/** @type {number} */ (ran[0].pid)), false, "signet has ended");
  assert.equal(readFileSync(join(root, ".env.local"), "utf8"), "OPERATOR=kept\n");
});

test("bootstrap reads with the reader of the checkout it bootstraps", async (t) => {
  const root = checkout(t);
  mkdirSync(join(root, "cli", "lib", "dev"), { recursive: true });
  symlinkSync(join(REPO, "cli", "lib", "dev", "wrangler-read.mjs"), join(root, "cli", "lib", "dev", "wrangler-read.mjs"));
  const done = await bootstrapLocalDev({
    root,
    env: { SIGNET_BIN: join(root, "no-signet-here") },
    fetchImpl: offline,
    spawn,
    random,
    log: () => {},
    errLog: () => {},
  });
  assert.equal(done.status, 0);
  assert.deepEqual(await readAsWrangler(readFileSync(join(root, ".env.local"))), VAULT);
  // A checkout without one is refused, and nothing is written.
  const bare = checkout(t);
  await assert.rejects(
    bootstrapLocalDev({
      root: bare, env: { SIGNET_BIN: join(bare, "no-signet-here") }, fetchImpl: offline, spawn, random, log: () => {}, errLog: () => {},
    }),
    EnvFileError,
  );
  assert.equal(existsSync(join(bare, ".env.local")), false);
});
