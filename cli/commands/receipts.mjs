// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister receipts verify <log>`: the check of a receipt log, by whoever
// holds it (RECEIPTS.md §2.2.2; ADR-0040, amended 2026-12-26). This reads the
// command line and the files, and says what came of the check, which is
// cli/lib/harness/receipt-audit.mjs's.

import { createReadStream, readFileSync } from "node:fs";

import { helpFor } from "../help.mjs";
import { EXIT_FINDINGS } from "../lib/fail-on.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";
import { auditReceipts, pinnedActor, publishedActor } from "../lib/harness/receipt-audit.mjs";
import { createOutputContext } from "../lib/output.mjs";
import { asciiText } from "../lib/printed-text.mjs";
import { readReceiptPin } from "../../src/harness-shim/receipt-pin.ts";
import { fingerprintOf } from "../../src/routes/actor-fingerprint.ts";

/** The command line asks for nothing this command does. */
class UsageError extends Error {}

/** The check could not be made. */
class NotChecked extends Error {}

/**
 * @param {string[]} argv the arguments after `receipts`
 * @param {{output?: ReturnType<typeof createOutputContext>, env?: NodeJS.ProcessEnv}} [deps]
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, { env = process.env, output = createOutputContext({ env }) } = {}) {
  const { log, error: errLog } = output;
  // Help is the declaration's (cli/help.mjs), however main is reached.
  const help = helpFor(["receipts", ...argv]);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  const [sub, ...rest] = argv;
  if (sub === undefined) {
    errLog(helpFor(["receipts", "--help"]));
    return 2;
  }
  try {
    if (sub !== "verify") throw new UsageError(`unknown receipts command ${JSON.stringify(sub)}`);
    return await verify(parseFlags("receipts verify", rest), { log, errLog });
  } catch (error) {
    if (error instanceof UsageError || error instanceof FlagsError) {
      errLog(`cloister receipts: ${error.message}`);
      return 2;
    }
    if (error instanceof NotChecked) {
      errLog(`cloister receipts: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/**
 * @param {Record<string, any>} flags `receipts verify`'s, by key
 * @param {{log: (text: string) => void, errLog: (text: string) => void}} out
 */
async function verify(flags, { log, errLog }) {
  const actor = await namedActor(flags);
  const { verified, refused } = await fromFile(flags.log, () => auditReceipts(createReadStream(flags.log), actor));
  const lines = verified.length + refused.length;
  if (flags.json) {
    const { declaredOutput } = await import("../lib/output-format.mjs");
    const audit = { actor: fingerprintOf(actor.fingerprint), verified, refused };
    log(JSON.stringify(await declaredOutput("ReceiptAudit", audit), null, 2));
  } else if (lines > 0) {
    // A reason may quote the receipt it refuses, which anyone may have written.
    for (const { line, reason } of refused) log(`line ${line}: ${asciiText(reason)}`);
    log(`verified ${verified.length} of ${lines} lines${verified.length > 0 ? `: ${signed(verified, actor)}` : ""}`);
  }
  if (lines === 0) {
    errLog(`cloister receipts: ${flags.log} holds no record, so nothing was checked`);
    return 1;
  }
  return refused.length > 0 ? EXIT_FINDINGS : 0;
}

/**
 * The actor the flags name, which the log's receipts are held to.
 *
 * @param {Record<string, any>} flags
 */
async function namedActor({ key, epoch, actor, index }) {
  if (index !== undefined) {
    if (key !== undefined) throw new UsageError("--key and --index each say whose receipts these should be; give one");
    if (epoch !== undefined || actor !== undefined) throw new UsageError("--epoch and --actor go with --key; an index names both itself");
    const text = await fromFile(index, () => readFileSync(index, "utf8"));
    try {
      return publishedActor(text);
    } catch (error) {
      if (error instanceof RangeError) throw new NotChecked(`${index} is not a discovery index this reads: ${error.message}`);
      throw error;
    }
  }
  if (key === undefined) {
    throw new UsageError(
      "say whose receipts these should be, with --key <key>, the gateway's receipt key, or --index <file>, a saved " +
      "copy of its /.well-known/interlace/index.json. Each line carries the key the shim used, but whoever writes " +
      "the log writes that too, so it shows nothing of the gateway",
    );
  }
  try {
    return pinnedActor(readReceiptPin({ key, epoch, actorFp: actor }, { key: "--key", epoch: "--epoch", actorFp: "--actor" }));
  } catch (error) {
    if (error instanceof RangeError) throw new UsageError(error.message);
    throw error;
  }
}

/**
 * What `read` makes of the file at `path`. A file the system refuses is one
 * nothing was checked by.
 *
 * @template T
 * @param {string} path
 * @param {() => T | Promise<T>} read
 */
async function fromFile(path, read) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Error && "syscall" in error) throw new NotChecked(`${path} could not be read (${error.code})`);
    throw error;
  }
}

/**
 * Who signed the receipts in `verified`, at which epochs, and from when to
 * when, by the signer's own clock.
 *
 * @param {import("../lib/harness/receipt-audit.mjs").VerifiedReceipt[]} verified at least one
 * @param {import("../lib/harness/receipt-audit.mjs").Actor} actor
 */
function signed(verified, actor) {
  const epochs = [...new Set(verified.map((receipt) => receipt.epoch))];
  let [first, last] = [Infinity, -Infinity];
  for (const { signedMs } of verified) {
    first = Math.min(first, signedMs);
    last = Math.max(last, signedMs);
  }
  return `signed by ${fingerprintOf(actor.fingerprint)} at epoch ${epochs.join(" and ")}, from ${time(first)} to ${time(last)}`;
}

/** `ms` as a time, or as it is where no `Date` holds it: the signer chose it. */
function time(/** @type {number} */ ms) {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? `${ms} ms` : date.toISOString();
}
