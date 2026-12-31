// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A command nobody reads: whoever read its standard output has gone before it
// writes a word there, as `head` has once it has its lines. The write fails in
// the command, so a test that asks what the command does then runs it whole.

import { spawn } from "node:child_process";

/**
 * How Node, started with `argv`, ends when nobody reads its standard output,
 * and what it says on its standard error. One that has not ended in 30 seconds
 * is killed.
 *
 * @param {string[]} argv
 * @param {{cwd?: string, env?: Record<string, string | undefined>}} [options]
 * @returns {Promise<{status: number | null, signal: string | null, stderr: string}>}
 */
export function unread(argv, options = {}) {
  const child = spawn(process.execPath, argv, { ...options, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, killSignal: "SIGKILL" });
  child.stdout.destroy();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ text) => { stderr += text; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status, signal) => resolve({ status, signal, stderr }));
  });
}
