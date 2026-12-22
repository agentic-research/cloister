// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Runs `clusterUp` in its own process with the fake host runtime, so tests can
// send it REAL signals (and SIGKILL it). Usage: node driver.mjs <cluster-dir>
// Prints "UP EXIT <code>" and ends as the CLI's root does (bin/cloister.mjs):
// with that code, or by the signal that stopped it.

import { join } from "node:path";
import { tableAdmits } from "../../../fixtures/platform-admits-table.mjs";
import { endWith } from "../../../../lib/child-processes.mjs";
import { clusterUp } from "../../../../lib/cluster/up.mjs";

const fake = join(import.meta.dirname, "../../../fixtures/fake-host-runtime.mjs");
const code = await clusterUp({
  root: process.argv[2],
  env: "local",
  deps: {
    rootfsInCas: () => ({ present: true, casRoot: "/cas" }),
    guestPlatform: () => "linux/arm64",
    platformAdmits: tableAdmits({
      "linux/arm64": { admitted: ["linux/arm64"], overlapping: ["linux/arm64"] },
    }),
    hostRuntime: { command: process.execPath, args: [fake], env: process.env },
    pollMs: 10,
  },
});
console.log(`UP EXIT ${code}`);
endWith(code);
