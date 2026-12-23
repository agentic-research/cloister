// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness shim's entry. `cloister run` starts it as `node
// src/harness-shim/main.ts` (HARNESS_SHIM, cli/lib/harness/launch.mjs), and
// Node strips its types. The shim itself is index.ts, which tests import.
//
// A run starts the shim with a Node IPC channel, which Node gives the process
// as `process.send` and `process.on("message")`, and the shim asks the run
// for each certificate over it (./certificate-source.ts). Its certificates
// are the run's, so the shim stops when the channel closes: Node closes it
// when the run ends, however it ends.

import { startShim, type RunChannel } from "./index.ts";

const send = process.send;
const channel: RunChannel | null = send === undefined ? null : {
  send: (message, callback) => {
    send.call(process, message, callback);
  },
  onMessage: (listener) => {
    process.on("message", listener);
  },
  onDisconnect: (listener) => {
    process.on("disconnect", listener);
  },
};
startShim((k) => process.env[k], channel);
channel?.onDisconnect(() => {
  // eslint-disable-next-line no-console -- operator-facing diagnostic
  console.error("harness-shim: the run that started the shim has ended, and so does the shim");
  process.exit(0);
});
