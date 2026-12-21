// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness shim's entry. `cloister run` starts it as `node
// src/harness-shim/main.ts` (HARNESS_SHIM, cli/lib/harness/launch.mjs), and
// Node strips its types. It only starts the shim, so it asks nothing of how it
// was started; the shim itself is index.ts, which tests import.

import { startShim } from "./index.ts";

startShim((k) => process.env[k]);
