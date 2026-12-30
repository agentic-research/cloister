// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The solver lint/lib/read-flow.mjs follows a value with (lint/lib/fixed-point.mjs).
//
// The values here are sets of small numbers, each written as the bits of one
// number. Value i is its own set and what each value it reads gives.

import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import fc from "fast-check";

import { solver } from "../lib/fixed-point.mjs";

const SETS = { empty: 0, key: (set) => set };
const membersOf = (set) => Array.from({ length: 32 - Math.clz32(set) }, (_, at) => at).filter((at) => (set >> at) & 1);
const everyIndex = (size) => Array.from({ length: size }, (_, at) => at);

/**
 * What the solver gives each value, asked for in order, and how many times it
 * had a value found. One that `calls` what it reads reads each value named in
 * it too, so what it reads depends on what is found.
 */
function solved(values) {
  const read = solver();
  let found = 0;
  const valueOf = (at) => read(String(at), SETS, () => {
    found += 1;
    let set = values[at].own;
    for (const { of, calls } of values[at].reads) {
      const given = valueOf(of);
      set |= given;
      if (calls) for (const named of membersOf(given)) set |= valueOf(named);
    }
    return set;
  });
  return { sets: everyIndex(values.length).map(valueOf), found };
}

/** The least sets that satisfy every definition: each applied to what is known, until none adds anything. */
function least(values) {
  const sets = values.map(() => 0);
  for (let grown = true; grown;) {
    grown = false;
    values.forEach(({ own, reads }, at) => {
      let set = own;
      for (const { of, calls } of reads) {
        set |= sets[of];
        if (calls) for (const named of membersOf(sets[of])) set |= sets[named];
      }
      if (set !== sets[at]) grown = true;
      sets[at] = set;
    });
  }
  return sets;
}

/** Every list of up to `most` of the numbers below `size`, each in it once. */
function listsOf(size, most) {
  const lists = [[]];
  for (const list of lists) {
    if (list.length < most) lists.push(...everyIndex(size).filter((at) => !list.includes(at)).map((at) => [...list, at]));
  }
  return lists;
}

test("of four values that each read up to two, in either order, each is given all it reaches", () => {
  // Every numbering of a graph is among them, so each of its values is the first asked for in one.
  const size = 4;
  const lists = listsOf(size, 2);
  for (let graph = 0; graph < lists.length ** size; graph++) {
    const reads = everyIndex(size).map((at) => lists[Math.floor(graph / lists.length ** at) % lists.length]);
    const values = reads.map((list, at) => ({ own: 1 << at, reads: list.map((of) => ({ of, calls: false })) }));
    const { sets } = solved(values);
    const wanted = least(values);
    if (sets.some((set, at) => set !== wanted[at])) assert.fail(`of ${JSON.stringify(reads)}: ${sets}, not ${wanted}`);
  }
});

test("where what a value reads depends on what is found, each is given the least set that satisfies its definition", () => {
  const values = fc.integer({ min: 1, max: 8 }).chain((size) => fc.array(fc.record({
    own: fc.option(fc.nat({ max: size - 1 }), { nil: null }).map((at) => (at === null ? 0 : 1 << at)),
    reads: fc.array(fc.record({ of: fc.nat({ max: size - 1 }), calls: fc.boolean() }), { maxLength: 4 }),
  }), { minLength: size, maxLength: size }));
  fc.assert(fc.property(values, (given) => assert.deepEqual(solved(given).sets, least(given))), { numRuns: 10_000 });
});

test("a value is found once, and values that all read one another a bounded number of times, not once for each path", () => {
  const every = everyIndex(30);
  const reading = (readsOf) => every.map((at) => ({ own: 1 << at, reads: readsOf(at).map((of) => ({ of, calls: false })) }));
  const found = (values) => runInNewContext("run()", { run: () => solved(values).found }, { timeout: 5_000 });
  // Each reads the two after it, so many paths lead to the last.
  assert.equal(found(reading((at) => every.slice(at + 1, at + 3))), every.length);
  assert.ok(found(reading(() => every)) <= every.length ** 3);
});

test("a value that never settles is refused by its name", () => {
  const read = solver();
  const lengths = { empty: 0, key: (length) => length };
  const longer = () => read("a list longer than itself", lengths, () => longer() + 1);
  assert.throws(() => runInNewContext("run()", { run: longer }, { timeout: 5_000 }), {
    message: "a value does not settle in 64 rounds: a list longer than itself",
  });
});
