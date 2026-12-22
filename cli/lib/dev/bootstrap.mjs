// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister dev bootstrap`: what the local Worker needs from a checkout's
// `.env.local`, added where the file does not give it (ADR-0014; ADR-0042).
//
// `wrangler dev` binds `.env.local` over wrangler.toml's `[vars]`, which
// declare each name below empty. The file is the operator's: bootstrap reads
// it as `wrangler dev` binds it (`wranglerReads`), adds each name it needs
// that the file does not set, after what is there, and changes nothing the
// file holds, but its mode. A value the file sets that the Worker cannot use
// is named, never shown, and then nothing is written.
//
// It adds:
// - VAULT_KEK_SOURCE, `env://DEV_VAULT_KEK`, the source of the vault's key,
//   and DEV_VAULT_KEK, 32 random bytes in hex, where the source is that one
//   (ADR-0014). The vault keeps what it stores under that key, which is why
//   bootstrap never replaces one.
// - INTERLACE_ROOT_PUBKEY, the authority's public key, from a local notme or
//   from signet, when either answers.
// - INTERLACE_ACTOR_FP, the fingerprint of that key, which the runtime
//   derives from the key as the CA bundle's verifier reads it.
//
// Each value is read as the runtime reads it, by the runtime's own functions
// where they load here. What bootstrap adds is written by `envFileText`, the
// writer held to wrangler's reader, and the file with it added is read again
// first, since a file's last line can read otherwise once a line follows it:
// `NAME:` as the last line binds nothing, and once a line follows it, takes
// that line as its value. So it is written only when every value reads as
// before, each added one as written, and nothing more; and it is appended, so
// nothing before it is written again.

import { randomBytes } from "node:crypto";
import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync, chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { boundText } from "../../../src/core-env.ts";
import {
  ActorFingerprintError,
  fingerprintFromPubkey,
  resolveActorFingerprint,
} from "../../../src/routes/actor-fingerprint.ts";
import { rootPublicKeyBytes } from "../../../src/storage/bundle-canonical.ts";
import { runInGroup } from "../child-processes.mjs";
import { envFileArgs, envFileText, wranglerReads } from "./wrangler-env-files.mjs";

const KEY_VAR = "DEV_VAULT_KEK";
const KEY_SOURCE_VAR = "VAULT_KEK_SOURCE";
const KEY_SOURCE = `env://${KEY_VAR}`;
const PUBKEY_VAR = "INTERLACE_ROOT_PUBKEY";
const ACTOR_FP_VAR = "INTERLACE_ACTOR_FP";
/** Once had bootstrap fetch the key again over the one the file set. */
const RETIRED_REFRESH = "INTERLACE_PUBKEY_REFRESH";

/** What a `.env.local` bootstrap makes opens with. */
const HEADER = [
  "# The values wrangler dev binds into this checkout's local Worker, over",
  "# wrangler.toml's [vars]. Git ignores this file, and only you can read it:",
  "# DEV_VAULT_KEK is the key the local vault keeps what it stores under, and",
  "# without it what the vault holds cannot be read.",
  "#",
  "# cloister dev bootstrap adds a value the Worker needs where this file sets",
  "# none, and changes none that it sets.",
  "",
  "",
].join("\n");

/** What opens each addition to a `.env.local` that was there. */
const ADDED = "# Added by cloister dev bootstrap.\n";

/** A refusal of a `.env.local` bootstrap cannot add to as it is. */
export class BootstrapError extends Error {}

/**
 * @typedef {{ok: true, pubkey: string, via: string} | {ok: false, why: string}} PubkeyFetch
 */

/**
 * What bootstrap adds to a `.env.local` whose values, as wrangler reads them,
 * are `values`, and what keeps it from adding anything: each problem names a
 * variable and never its value. It asks an authority for its key only when
 * the file sets none and nothing else stands in the way.
 *
 * @param {Map<string, string>} values
 * @param {{env: Record<string, string | undefined>, random: (size: number) => Buffer,
 *          fetchPubkey: () => Promise<PubkeyFetch>}} deps
 * @returns {Promise<{additions: Map<string, string>, problems: string[], notes: string[]}>}
 */
export async function planEnvLocal(values, { env, random, fetchPubkey }) {
  /** @type {Map<string, string>} */
  const additions = new Map();
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const notes = [];
  if (env[RETIRED_REFRESH]) {
    problems.push(
      `${RETIRED_REFRESH} is retired: bootstrap changes no value .env.local sets. To fetch ${PUBKEY_VAR} ` +
      `again, remove it and ${ACTOR_FP_VAR} from .env.local, and run cloister dev bootstrap.`,
    );
  }

  // The vault's key: the source it is read from, and the key where the source
  // is bootstrap's. The vault reads the source trimmed (`kekSourceSpec`,
  // src/vault-store.ts) and a key as its text, none when it is empty
  // (`bindingText`, src/core-env.ts).
  const source = values.get(KEY_SOURCE_VAR);
  if (source === undefined) {
    additions.set(KEY_SOURCE_VAR, KEY_SOURCE);
    notes.push(`added ${KEY_SOURCE_VAR}, ${KEY_SOURCE}`);
  } else if (source.trim() === "") {
    problems.push(
      `${KEY_SOURCE_VAR} is set empty, and the vault reads its key from where it names: ` +
      "name the source of its key there, or remove the line for bootstrap to add its own.",
    );
  } else {
    notes.push(`kept ${KEY_SOURCE_VAR}`);
  }
  if ((source ?? KEY_SOURCE).trim() === KEY_SOURCE) {
    const key = values.get(KEY_VAR);
    if (key === undefined) {
      additions.set(KEY_VAR, random(32).toString("hex"));
      notes.push(`added ${KEY_VAR}, a new key: 32 random bytes, in hex`);
    } else if (boundText(key) === undefined) {
      problems.push(
        `${KEY_VAR} is set empty, and the vault reads no key from it: remove the line for bootstrap to add one.`,
      );
    } else {
      notes.push(`kept ${KEY_VAR}`);
    }
  } else if (source !== undefined && source.trim() !== "") {
    notes.push(`${KEY_SOURCE_VAR} names a source of your own, which bootstrap adds no key for`);
  }
  // The fingerprint, as the runtime reads it (`resolveActorFingerprint`),
  // which refuses a malformed one whatever the key. Its refusal quotes the
  // value, so bootstrap says its own.
  const fp = values.get(ACTOR_FP_VAR);
  /** @type {string | null | undefined} */
  let readFp;
  let fpRead = true;
  try {
    readFp = fp === undefined ? undefined : resolveActorFingerprint("", { [ACTOR_FP_VAR]: fp });
  } catch (error) {
    if (!(error instanceof ActorFingerprintError)) throw error;
    problems.push(
      `${ACTOR_FP_VAR} is not a fingerprint the runtime reads, which refuses it whatever the key: ` +
      `write the fingerprint of ${PUBKEY_VAR} there, or remove the line for bootstrap to add it.`,
    );
    fpRead = false;
  }

  // The authority's key, as the CA bundle's source reads it: none when empty
  // (`rootPublicKey`, src/storage/ca-bundle-source.ts), else the bytes
  // `rootPublicKeyBytes` reads. None is asked for while a value the file sets
  // stands in the way, since nothing is written then.
  let pubkey = values.get(PUBKEY_VAR);
  /** @type {string | null} where a key bootstrap adds comes from */
  let fetchedVia = null;
  if (pubkey !== undefined) {
    notes.push(boundText(pubkey) === undefined
      ? `kept ${PUBKEY_VAR}, which is empty, so the Worker reads no key from it`
      : `kept ${PUBKEY_VAR}`);
  } else if (problems.length === 0) {
    const fetched = await fetchPubkey();
    if (fetched.ok) {
      pubkey = fetched.pubkey;
      fetchedVia = fetched.via;
    } else {
      notes.push(
        `added no ${PUBKEY_VAR}: no authority answered (${fetched.why}). To add it, start a local notme ` +
        "or put signet on PATH and run cloister dev bootstrap again, or write it into .env.local yourself",
      );
    }
  }
  if (pubkey === undefined || boundText(pubkey) === undefined) {
    if (fp === undefined) notes.push(`added no ${ACTOR_FP_VAR}: there is no ${PUBKEY_VAR} to derive it from`);
    else if (fpRead) notes.push(`kept ${ACTOR_FP_VAR}`);
    return { additions, problems, notes };
  }
  const derived = await actorFingerprintOf(pubkey);
  if (derived.error !== undefined) {
    problems.push(fetchedVia === null
      ? `${PUBKEY_VAR} is not a key the runtime reads: ${derived.error}.`
      : `the key ${fetchedVia} answers with is not one the runtime reads: ${derived.error}.`);
    return { additions, problems, notes };
  }
  if (fetchedVia !== null) {
    additions.set(PUBKEY_VAR, pubkey);
    notes.push(`added ${PUBKEY_VAR}, from ${fetchedVia}`);
  }
  if (!fpRead) return { additions, problems, notes };
  if (readFp === undefined) {
    additions.set(ACTOR_FP_VAR, derived.fingerprint);
    notes.push(`added ${ACTOR_FP_VAR}, ${derived.fingerprint}, the fingerprint of ${PUBKEY_VAR}`);
  } else if (readFp === null) {
    notes.push(`kept ${ACTOR_FP_VAR}, which is empty, so the runtime reads no fingerprint from it`);
  } else if (readFp === derived.fingerprint) {
    notes.push(`kept ${ACTOR_FP_VAR}, the fingerprint of ${PUBKEY_VAR}`);
  } else {
    problems.push(
      `${ACTOR_FP_VAR} is not the fingerprint of ${PUBKEY_VAR}, which is ${derived.fingerprint}: ` +
      "write that there, or remove the line for bootstrap to add it.",
    );
  }
  return { additions, problems, notes };
}

/**
 * The actor fingerprint of the root public key written as `text`, by the
 * runtime's own functions: the key as the CA bundle's verifier reads
 * `INTERLACE_ROOT_PUBKEY` (`rootPublicKeyBytes`), digested by
 * `fingerprintFromPubkey`. So it is the fingerprint of the key the runtime
 * verifies with, and a key text the runtime cannot read is reported, never
 * digested: `{ error }` says why.
 *
 * @param {string} text
 * @returns {Promise<{fingerprint: string, error?: undefined} | {error: string}>}
 */
async function actorFingerprintOf(text) {
  let key;
  try {
    key = rootPublicKeyBytes(text);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  return { fingerprint: await fingerprintFromPubkey(key) };
}

/**
 * The key a local notme publishes, from its CA bundle.
 *
 * @param {string} url @param {typeof fetch} fetchImpl @param {AbortSignal | undefined} stop
 * @returns {Promise<{ok: true, pubkey: string} | {ok: false, why: string}>}
 */
async function fetchNotmePubkey(url, fetchImpl, stop) {
  if (!url) return { ok: false, why: "NOTME_DEV_URL is empty" };
  let response;
  try {
    response = await fetchImpl(`${url}/internal/ca-bundle`, { signal: stop });
  } catch (error) {
    stop?.throwIfAborted();
    return { ok: false, why: `${url} did not answer: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!response.ok) return { ok: false, why: `${url} answered HTTP ${response.status}` };
  let bundle;
  try {
    bundle = await response.json();
  } catch {
    stop?.throwIfAborted();
    return { ok: false, why: `${url} answered with no JSON` };
  }
  const key = bundle?.keys?.[bundle.keyId];
  return typeof key === "string" && key
    ? { ok: true, pubkey: key }
    : { ok: false, why: `${url}'s CA bundle names no key for its keyId` };
}

/**
 * The key signet's authority answers with, run in a group of its own and
 * stopped with the command.
 *
 * @param {{env: Record<string, string | undefined>, spawn: Function, stop?: AbortSignal}} deps
 * @returns {Promise<{ok: true, pubkey: string} | {ok: false, why: string}>}
 */
async function fetchSignetPubkey({ env, spawn, stop }) {
  const signet = env.SIGNET_BIN || "signet";
  const args = ["authority", "pubkey"];
  if (env.SIGNET_AUTHORITY_URL) args.push("--url", env.SIGNET_AUTHORITY_URL);
  let ran;
  try {
    ran = await runInGroup(signet, args, { spawn, env, stdout: "capture", stderr: "capture", stop });
  } catch (error) {
    stop?.throwIfAborted();
    return { ok: false, why: `${signet} did not start: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (ran.status !== 0) {
    const [first = ""] = ran.stderr.trim().split("\n");
    return { ok: false, why: `${signet} exited ${ran.status ?? ran.signal}${first ? `: ${first}` : ""}` };
  }
  const pubkey = ran.stdout.trim();
  return pubkey ? { ok: true, pubkey } : { ok: false, why: `${signet} wrote no key` };
}

/**
 * The authority's public key: a local notme's, else signet's.
 *
 * @param {{env: Record<string, string | undefined>, fetchImpl: typeof fetch,
 *          spawn: Function, stop?: AbortSignal}} deps
 * @returns {Promise<PubkeyFetch>}
 */
async function fetchAuthorityPubkey({ env, fetchImpl, spawn, stop }) {
  const notmeUrl = env.NOTME_DEV_URL ?? "http://localhost:8788";
  const notme = await fetchNotmePubkey(notmeUrl, fetchImpl, stop);
  if (notme.ok) return { ok: true, pubkey: notme.pubkey, via: `the local notme at ${notmeUrl}` };
  const signet = await fetchSignetPubkey({ env, spawn, stop });
  if (signet.ok) {
    return { ok: true, pubkey: signet.pubkey, via: env.SIGNET_AUTHORITY_URL ? `signet's authority at ${env.SIGNET_AUTHORITY_URL}` : "signet" };
  }
  return { ok: false, why: `notme: ${notme.why}; signet: ${signet.why}` };
}

/** The bytes of `path`, or null when there is no file there. */
function bytesAt(path) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Refuse the additions unless wrangler reads `candidate`, the file with them
 * added, as it read the file and each addition as written.
 *
 * @param {Buffer} candidate
 * @param {Map<string, string>} values what wrangler read from the file
 * @param {Map<string, string>} additions
 * @param {(text: Uint8Array) => Promise<Map<string, string>>} readEnvText
 * @param {string} envLocal
 */
async function assertReadAsWritten(candidate, values, additions, readEnvText, envLocal) {
  const read = await readEnvText(candidate);
  const otherwise = [
    ...[...values].filter(([name, value]) => read.get(name) !== value).map(([name]) => name),
    ...[...additions].filter(([name, value]) => read.get(name) !== value).map(([name]) => name),
    ...[...read.keys()].filter((name) => !values.has(name) && !additions.has(name)),
  ];
  if (otherwise.length > 0) {
    throw new BootstrapError(
      `${envLocal} is left as it is: with ${[...additions.keys()].join(", ")} added after what it holds, ` +
      `wrangler would read ${otherwise.join(", ")} otherwise. A file's last line can read otherwise once a ` +
      "line follows it: end it as you mean it, and run cloister dev bootstrap again.",
    );
  }
}

/**
 * Add to the checkout's `.env.local` what the local Worker needs and the file
 * does not set, or make it with those values, and leave it readable by its
 * owner alone. Nothing is written when a value it sets is one the Worker
 * cannot use: status 1, and each problem said.
 *
 * @param {{root?: string, env?: Record<string, string | undefined>, fetchImpl?: typeof fetch,
 *          spawn?: Function, random?: (size: number) => Buffer, log?: (line: string) => void,
 *          errLog?: (line: string) => void, stop?: AbortSignal,
 *          readEnvText?: (text: Uint8Array) => Promise<Map<string, string>>}} [options]
 * @returns {Promise<{status: number, envLocal: string, added: string[]}>}
 */
export async function bootstrapLocalDev({
  root = process.cwd(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  spawn = nodeSpawn,
  random = randomBytes,
  log = console.log,
  errLog = console.error,
  stop,
  readEnvText = (text) => wranglerReads({ checkout: root, text, spawn, stop }),
} = {}) {
  const envLocal = resolve(root, ".env.local");
  // A file each launch would refuse is refused before anything is read.
  envFileArgs([envLocal]);
  const original = bytesAt(envLocal);
  const values = original === null ? new Map() : await readEnvText(original);
  const { additions, problems, notes } = await planEnvLocal(values, {
    env,
    random,
    fetchPubkey: () => fetchAuthorityPubkey({ env, fetchImpl, spawn, stop }),
  });
  if (problems.length > 0) {
    errLog(`cloister dev bootstrap: ${envLocal} is left as it is:`);
    for (const problem of problems) errLog(`  ${problem}`);
    return { status: 1, envLocal, added: [] };
  }

  if (additions.size > 0) {
    const written = envFileText(Object.fromEntries(additions));
    const addition = original === null
      ? HEADER + written
      : (original.length === 0 ? "" : original.at(-1) === 0x0a || original.at(-1) === 0x0d ? "\n" : "\n\n") +
        ADDED + written;
    const candidate = original === null ? Buffer.from(addition) : Buffer.concat([original, Buffer.from(addition)]);
    await assertReadAsWritten(candidate, values, additions, readEnvText, envLocal);
    if (original === null) {
      try {
        writeFileSync(envLocal, candidate, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST") throw error;
        throw new BootstrapError(
          `${envLocal} is a link to no file, or was made while bootstrap read it: nothing was written`,
        );
      }
    } else {
      const now = bytesAt(envLocal);
      if (now === null || !now.equals(original)) {
        throw new BootstrapError(`${envLocal} changed while bootstrap read it: nothing was written. Run it again.`);
      }
      appendFileSync(envLocal, addition);
    }
  }

  // It holds the vault's key: readable by its owner alone.
  const mode = statSync(envLocal).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    chmodSync(envLocal, mode & 0o700);
    notes.push(`made it readable by you alone: its mode was ${octal(mode)}, and is ${octal(mode & 0o700)}`);
  }

  log(`cloister dev bootstrap: ${envLocal}`);
  if (additions.size === 0) log("  nothing to add");
  for (const note of notes) log(`  ${note}`);
  log("");
  log("Next:");
  log("  cloister dev serve   # the local Worker on :8787");
  log("  task lint            # the full test gate");
  return { status: 0, envLocal, added: [...additions.keys()] };
}

/** @param {number} mode */
function octal(mode) {
  return `0${mode.toString(8).padStart(3, "0")}`;
}
