// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The flags that say where another repository's Worker listens (ADR-0078 §5,
// amended 2026-12-26), by the wrangler that is given them. What the pinned one
// does with them is held in cli/test/harness/run-wrangler.test.mjs, and that
// each launcher gives them in cli/test/harness/run-ends.test.mjs and
// dev/test/cluster-dev.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";

import { listenArgs } from "../../lib/dev/wrangler-listen.mjs";

const WORKER = ["--ip", "127.0.0.1"];
const DEBUGGER = ["--inspector-ip", "127.0.0.1"];

test("wrangler is told to listen at 127.0.0.1, and its debugger too from the first release that takes the flag", () => {
  for (const version of ["4.61.0", "4.61.1", "4.91.0", "4.100.0", "5.0.0", "5.2.3", "10.0.0"]) {
    assert.deepEqual(listenArgs(version), [...WORKER, ...DEBUGGER], version);
  }
  // One before it ends at a flag it does not know, and its debugger listens at
  // 127.0.0.1 by itself.
  for (const version of ["4.60.0", "4.6.1", "4.0.0", "3.114.0", "3.61.0", "2.0.0"]) {
    assert.deepEqual(listenArgs(version), WORKER, version);
  }
});

test("a program whose version nothing reads is told where the Worker listens alone", () => {
  assert.deepEqual(listenArgs(), WORKER);
  assert.deepEqual(listenArgs(undefined), WORKER);
  assert.deepEqual(listenArgs("a release of the operator's own"), WORKER);
});
