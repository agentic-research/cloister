import { describe, expect, it } from "vitest";
import { joined } from "../../src/wire/bytes.ts";

describe("joined", () => {
  it("is each part in turn, in bytes of its own, and no bytes of no parts", () => {
    const whole = Uint8Array.of(1, 2, 3, 4, 5);
    const parts = [whole.subarray(1, 3), new Uint8Array(0), whole.subarray(4), whole.subarray(0, 1)];
    const one = joined(parts);
    expect(one).toEqual(Uint8Array.of(2, 3, 5, 1));
    whole.fill(0);
    expect(one).toEqual(Uint8Array.of(2, 3, 5, 1));
    expect(joined([])).toEqual(new Uint8Array(0));
  });
});
