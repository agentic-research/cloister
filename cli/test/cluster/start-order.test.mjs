// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0075 §23, ADR-0070 §4: what waits for others is started after them, on
// each placement that starts what it runs in an order of its own.
//
// Run with: node --test cli/test/cluster/start-order.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { inStartOrder } from "../../lib/cluster/start-order.mjs";

const ordered = (waits) => inStartOrder(Object.keys(waits), (name) => waits[name]);

test("each comes after every one it waits for, and otherwise as they are given", () => {
  assert.deepEqual(ordered({}), { order: [] });
  assert.deepEqual(ordered({ b: [], a: [], c: [] }), { order: ["b", "a", "c"] });
  assert.deepEqual(ordered({ gw: ["web", "db"], db: [], web: ["db"], idle: [] }), { order: ["db", "web", "gw", "idle"] });
});

test("the way from one back to itself is given where some wait for one another", () => {
  assert.deepEqual(ordered({ idle: [], a: ["b"], b: ["a"] }), { cycle: ["a", "b", "a"] });
  assert.deepEqual(ordered({ a: ["a"] }), { cycle: ["a", "a"] });
  // `gw` waits for the cycle, and is no part of it.
  assert.deepEqual(ordered({ gw: ["web"], web: ["db"], db: ["cache"], cache: ["web"] }), { cycle: ["web", "db", "cache", "web"] });
});

test("whatever waits for what, there is an order in which nothing comes before what it waits for, or a way round that shows there is none", () => {
  const waiting = fc.integer({ min: 1, max: 7 }).chain((size) => fc.array(fc.uniqueArray(fc.nat(size - 1)), { minLength: size, maxLength: size }));
  fc.assert(fc.property(waiting, (waits) => {
    const names = waits.map((_, i) => String(i));
    const waitsFor = (name) => waits[Number(name)].map(String);
    const found = inStartOrder(names, waitsFor);
    if ("order" in found) {
      assert.deepEqual([...found.order].sort(), [...names].sort());
      for (const [at, name] of found.order.entries()) for (const next of waitsFor(name)) assert.ok(found.order.indexOf(next) < at, `${next} before ${name}`);
      return;
    }
    const { cycle } = found;
    assert.ok(cycle.length > 1 && cycle[0] === cycle.at(-1));
    for (const [at, name] of cycle.slice(0, -1).entries()) assert.ok(waitsFor(name).includes(cycle[at + 1]), `${name} waits for ${cycle[at + 1]}`);
  }));
});
