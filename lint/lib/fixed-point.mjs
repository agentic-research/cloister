// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Values defined by one another, found together.
//
// What a recursive function gives is defined by what it gives. The answer
// wanted is the least one that satisfies every definition, so it is found from
// below: a value asked for while it is being found is taken for what is known
// of it, nothing at first, and is found again, a round at a time, until a
// round finds nothing new.
//
// What a round finds of the values on the way rests on what it took the
// unsettled one for. It is kept for that round, is where the next one starts
// from, and settles with the value it rests on, as Tarjan's algorithm closes a
// strongly connected component. So a value is found once a round, not once for
// each path that leads to it.

/** How many rounds a value is given to settle in. */
const MAX_ROUNDS = 64;

/**
 * A reader of values by key, which finds each once.
 *
 * `read(key, domain, define)` answers what `define` gives, which may read any
 * value, this one too, and may only grow as what it reads grows. `domain` says
 * what nothing is (`empty`), and tells two values apart by `key(value)`.
 */
export function solver() {
  const settled = new Map();
  const live = new Map();
  const stack = [];
  /** What this round found of each value that rests on an unsettled one, in the order it was found. */
  const resting = new Map();
  /** What the round before it found of each. */
  const lastRound = new Map();
  /** How many values have been begun. */
  let begun = 0;
  /** Takes what has come to rest since `resting` held `size` values. */
  const takeResting = (size) => {
    if (resting.size === size) return [];
    const taken = [...resting].slice(size);
    for (const [key] of taken) resting.delete(key);
    return taken.map(([key, { value }]) => [key, value]);
  };
  return (key, domain, define) => {
    const done = settled.get(key);
    if (done !== undefined) return done;
    const top = stack[stack.length - 1];
    const found = resting.get(key);
    if (found !== undefined) {
      top.low = Math.min(top.low, found.low);
      return found.value;
    }
    const running = live.get(key);
    if (running !== undefined) {
      running.asked = true;
      top.low = Math.min(top.low, running.index);
      return running.value;
    }
    // `index` is the value's place in the order they are begun in, and `low`
    // the earliest place it rests on. A place on the stack would not do: it is
    // another value's once this one has come to rest.
    const frame = { index: begun++, value: lastRound.get(key) ?? domain.empty, low: Infinity, asked: false };
    const before = resting.size;
    live.set(key, frame);
    stack.push(frame);
    let value;
    try {
      for (let round = 0; ; round++) {
        if (round === MAX_ROUNDS) throw new Error(`a value does not settle in ${MAX_ROUNDS} rounds: ${key}`);
        value = define();
        if (!frame.asked || domain.key(value) === domain.key(frame.value)) break;
        for (const [inner, last] of takeResting(before)) lastRound.set(inner, last);
        Object.assign(frame, { value, asked: false });
      }
    } finally {
      stack.pop();
      live.delete(key);
    }
    if (frame.low < frame.index) {
      resting.set(key, { value, low: frame.low });
      top.low = Math.min(top.low, frame.low);
    } else {
      settled.set(key, value);
      for (const [inner, last] of takeResting(before)) settled.set(inner, last);
    }
    return value;
  };
}
