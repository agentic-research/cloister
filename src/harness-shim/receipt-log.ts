// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The receipts the harness shim keeps (RECEIPTS.md §2.5, §2.6). Each receipt
// the gateway signs for an answer the shim holds to one, once it verifies
// (./index.ts), is kept with what an auditor checks it against at any later
// time (§2.2.2): the request its lease signed, as the canonical bytes the lease
// is over (interlace-spec §3.2), which hold the method, the URL, the time, the
// nonce and the body; and the answer's status, the headers the receipt commits
// to and its body, as the shim received them. The file the shim's settings name
// holds them, one record a line (JSON Lines), and the shim relays an answer
// once its record is on the disk, as a write-ahead log acknowledges a write:
// the harness holds no answer whose receipt the operator does not hold
// (ADR-0040, amended 2026-12-24).
//
// An error this module throws or rejects with names the system's code for
// what failed (ENOENT, EACCES, ENOSPC, …) and never the file's path, which
// the operator's setting names.

import { closeSync, fdatasync, fstatSync, openSync, readSync, write, writeSync } from "node:fs";

/** The format each line of a receipt log is written in. */
export const KEPT_RECEIPT_VERSION = "cloister/kept-receipt/v1";

/** One line of a receipt log: a receipt, and what it commits to. */
export interface KeptReceipt {
  version: typeof KEPT_RECEIPT_VERSION;
  /** The `Interlace-Receipt` header's value, as the answer carried it. */
  receipt: string;
  /** The base64 of the request's canonical bytes, which its lease signed. */
  request: string;
  /** The answer's status. */
  status: number;
  /** Each header of the answer the receipt commits to, as `committedHeaders` reads it (src/wire/receipts.ts). */
  headers: Record<string, string>;
  /** The base64 of the answer's body, as it arrived. */
  body: string;
  /** The base64 of the public key the shim checked the receipt against. */
  key: string;
  /** The shim's clock as the answer arrived, in Unix milliseconds. */
  arrivedMs: number;
}

/** A receipt log, open to append to. */
export interface ReceiptLog {
  /**
   * Append `record` as one line, and resolve once it is on the disk. Records
   * are written one at a time, in the order they are given. After a record
   * cannot be written, every later one is refused, and none is written, so no
   * record follows a line written in part.
   */
  keep(record: KeptReceipt): Promise<void>;
  /** Close the file, once no record is being written. */
  close(): void;
}

/** What the log asks of the file system, as `node:fs` does it. */
export interface LogFiles {
  openSync: typeof openSync;
  fstatSync: typeof fstatSync;
  readSync: typeof readSync;
  writeSync: typeof writeSync;
  write: typeof write;
  fdatasync: typeof fdatasync;
  closeSync: typeof closeSync;
}

const NODE_FILES: LogFiles = { openSync, fstatSync, readSync, writeSync, write, fdatasync, closeSync };

const LF = 0x0a;

/** The system's code for a call that failed, which Node's errors carry. */
function systemCode(error: unknown): string {
  const code = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "no system error code";
}

/**
 * Open the regular file at `path` to append records to, making it, readable
 * and writable by its owner alone, when there is none. A file that ends in
 * part of a line, as one whose writer stopped while it wrote can, is given the
 * line's end first, so the next record starts a line of its own and the part
 * stays as it was written. Throws why the file is not one a log can be.
 */
export function openReceiptLog(path: string, files: LogFiles = NODE_FILES): ReceiptLog {
  let fd: number;
  try {
    fd = files.openSync(path, "a+", 0o600);
  } catch (error) {
    throw new Error(`it cannot be opened to append to (${systemCode(error)})`, { cause: error });
  }
  let regular: boolean;
  try {
    const stat = files.fstatSync(fd);
    regular = stat.isFile();
    if (regular && stat.size > 0) {
      const last = new Uint8Array(1);
      files.readSync(fd, last, 0, 1, stat.size - 1);
      if (last[0] !== LF) files.writeSync(fd, new Uint8Array([LF]));
    }
  } catch (error) {
    files.closeSync(fd);
    throw new Error(`it cannot be read and written (${systemCode(error)})`, { cause: error });
  }
  if (!regular) {
    files.closeSync(fd);
    // A device, such as /dev/null, would take every record and keep none.
    throw new Error("it is not a regular file");
  }

  /** The record that could not be written, which ends the log. */
  let broken: { code: string } | null = null;
  /** The record given last, which the next waits for. */
  let last: Promise<void> = Promise.resolve();

  const appended = (bytes: Uint8Array) => new Promise<void>((resolve, reject) => {
    const from = (offset: number) => {
      // A file opened to append is written at its end, wherever that is.
      files.write(fd, bytes, offset, bytes.length - offset, null, (error, written) => {
        if (error) reject(error);
        else if (written === 0) reject(new Error("the file system wrote none of the record"));
        else if (offset + written < bytes.length) from(offset + written);
        else resolve();
      });
    };
    from(0);
  });
  const synced = () => new Promise<void>((resolve, reject) => {
    files.fdatasync(fd, (error) => (error ? reject(error) : resolve()));
  });

  return {
    keep(record) {
      const line = new TextEncoder().encode(`${JSON.stringify(record)}\n`);
      const kept = last.then(async () => {
        if (broken !== null) {
          throw new Error(`the log stopped at an earlier record that could not be written (${broken.code})`);
        }
        try {
          await appended(line);
          await synced();
        } catch (error) {
          broken = { code: systemCode(error) };
          throw new Error(`the record could not be written (${broken.code})`, { cause: error });
        }
      });
      // The next record waits for this one, whatever becomes of it; this
      // one's caller hears how it went.
      last = kept.then(() => undefined, () => undefined);
      return kept;
    },
    close() {
      files.closeSync(fd);
    },
  };
}
