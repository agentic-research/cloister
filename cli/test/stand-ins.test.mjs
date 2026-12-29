// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a test waits with (cli/test/fixtures/stand-ins.mjs). A wait that never
// failed would let a test pass over code that does nothing.

import assert from "node:assert/strict";
import { test } from "node:test";

import { eventually, within } from "./fixtures/stand-ins.mjs";

test("eventually asks until it is answered, and gives the answer", async () => {
  const answers = [undefined, false, "", "here"];
  assert.equal(await eventually(async () => answers.shift(), () => "never said"), "here");
  assert.deepEqual(answers, []);
});

test("eventually fails once its time has passed, saying how things then stand", async () => {
  let asked = 0;
  const late = eventually(() => { asked += 1; }, () => `asked ${asked} times`, 100);
  await assert.rejects(late, (error) => {
    assert.ok(asked > 1, `asked ${asked} times`);
    assert.equal(error.message, `after 100 ms: asked ${asked} times`);
    return true;
  });
});

test("within gives what a promise settles with, and fails of one that does not settle in its time", async () => {
  const never = () => new Promise(() => {});
  assert.equal(await within(Promise.resolve("done"), () => "never said"), "done");
  await assert.rejects(within(Promise.reject(new Error("refused")), () => "never said"), { message: "refused" });
  await assert.rejects(within(never(), () => "the program runs", 20), { message: "not settled within 20 ms: the program runs" });
});
