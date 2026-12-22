// SPDX-License-Identifier: AGPL-3.0-or-later

import { constants } from "node:os";

/**
 * The signals that ask a command to stop: Ctrl-C (SIGINT), SIGTERM, a closed
 * terminal (SIGHUP) and Ctrl-\ (SIGQUIT). Each ends, at once, a Node process
 * that does not listen for it, and what that process started then runs on
 * with nothing to stop it. So a command that starts processes listens for
 * all four, and stops what it started before it ends: `cloister cluster up`
 * its runs (cli/lib/cluster/up.mjs) and its compose cluster
 * (cli/lib/cluster/compose-up.mjs), the dev launcher its bundles
 * (dev/cluster-dev.mjs), a run of the Node tests its tests
 * (cli/lib/dev/test-runner.mjs), and `cloister run` and `cloister dev` what
 * they start (`listenForStop`, ./child-processes.mjs).
 *
 * SIGKILL is not one: no process hears it, so a command that is killed
 * outright stops nothing.
 */
export const STOP_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]);

/**
 * The status a shell gives a process that a signal ended: 128 plus the
 * signal's number. A command that stops for a signal exits with it, and so
 * reports a child that a signal ended.
 *
 * @param {string} signal
 */
export const signalStatus = (signal) => 128 + /** @type {Record<string, number>} */ (constants.signals)[signal];
