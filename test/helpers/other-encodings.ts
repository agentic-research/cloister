// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test helper: the other ways to write a DER value.
//
// DER gives each value one encoding (X.690 §10 and §11), and BER, which it
// restricts, gives a value many. A reader that takes some of the others, or
// that passes over an element it does not use, answers the same for bytes
// that differ, so its answer does not say which bytes it was given.
// `otherEncodings` writes a value again with one element changed, for every
// element and every change below, and with each length around it set to match.
// A test asks a reader about each when what counts is the bytes themselves.

/** One element (X.690 §8.1): its tag, what it holds, and how its length is written. */
interface Element {
  readonly tag: number;
  /** The elements a constructed value holds, or a primitive one's octets. */
  readonly contents: readonly Element[] | Uint8Array;
  /** Its length written in one octet more than it needs. */
  readonly wideLength?: boolean;
}

/** What a change puts in an element's place, or undefined where it does not apply. */
type Change = (element: Element) => readonly Element[] | undefined;

const BOOLEAN = 0x01;
const INTEGER = 0x02;
const BIT_STRING = 0x03;
const NULL = 0x05;
const UTC_TIME = 0x17;
const GENERALIZED_TIME = 0x18;
/** The bit of a tag that says the value is constructed (X.690 §8.1.2.5). */
const CONSTRUCTED = 0x20;

/** A change to a primitive value's octets, where its tag is `tag`. */
const octets = (tag: number, rewrite: (held: Uint8Array) => Element): Change => ({ tag: is, contents }) =>
  is === tag && contents instanceof Uint8Array ? [rewrite(contents)] : undefined;

const CHANGES: readonly { readonly what: string; readonly change: Change }[] = [
  { what: "its length in an octet more than it needs", change: (each) => [{ ...each, wideLength: true }] },
  { what: "a FALSE before it", change: (each) => [{ tag: BOOLEAN, contents: Uint8Array.of(0) }, each] },
  { what: "a NULL after it", change: (each) => [each, { tag: NULL, contents: new Uint8Array(0) }] },
  { what: "a context-specific element after it", change: (each) => [each, { tag: 0x81, contents: Uint8Array.of(0) }] },
  {
    what: "a string in one segment",
    change: (each) => each.contents instanceof Uint8Array ? [{ tag: each.tag | CONSTRUCTED, contents: [each] }] : undefined,
  },
  { what: "an INTEGER with a leading zero", change: octets(INTEGER, (held) => ({ tag: INTEGER, contents: Uint8Array.of(0, ...held) })) },
  ...[1, 2, 3, 4, 5, 6, 7].map((unused) => ({
    what: `a BIT STRING that says ${unused} of its bits are unused`,
    change: octets(BIT_STRING, (held) => ({ tag: BIT_STRING, contents: Uint8Array.of(unused, ...held.subarray(1)) })),
  })),
  {
    what: "a UTCTime as a GeneralizedTime",
    change: octets(UTC_TIME, (held) => ({ tag: GENERALIZED_TIME, contents: Uint8Array.of(0x32, 0x30, ...held) })),
  },
];

/**
 * `der` written each other way: what was changed, the place of the element it
 * was changed at (the index of each element on the way to it), and the bytes.
 */
export function otherEncodings(der: Uint8Array): { what: string; bytes: Uint8Array<ArrayBuffer> }[] {
  const value = elements(der);
  return CHANGES.flatMap(({ what, change }) =>
    changedOnce(value, change).map(({ at, list }) => ({ what: `${what}, at ${at}`, bytes: written(list) })));
}

/** `list` with `change` made at one element, once for each element it applies to, at any depth. */
function changedOnce(list: readonly Element[], change: Change, around = ""): { at: string; list: readonly Element[] }[] {
  return list.flatMap((element, index) => {
    const at = `${around}/${index}`;
    const inPlace = (put: readonly Element[]) => [...list.slice(0, index), ...put, ...list.slice(index + 1)];
    const here = change(element);
    const within = element.contents instanceof Uint8Array ? [] : changedOnce(element.contents, change, at);
    return [
      ...(here === undefined ? [] : [{ at, list: inPlace(here) }]),
      ...within.map((each) => ({ at: each.at, list: inPlace([{ ...element, contents: each.list }]) })),
    ];
  });
}

/** The elements `der` holds, one after another. */
function elements(der: Uint8Array): Element[] {
  const list: Element[] = [];
  for (let at = 0; at < der.length;) {
    const tag = der[at]!;
    const first = der[at + 1]!;
    const more = first < 0x80 ? 0 : first & 0x7f;
    const length = more === 0 ? first : der.subarray(at + 2, at + 2 + more).reduce((sum, octet) => sum * 0x100 + octet, 0);
    const held = der.slice(at + 2 + more, at + 2 + more + length);
    list.push({ tag, contents: (tag & CONSTRUCTED) === 0 ? held : elements(held) });
    at += 2 + more + length;
  }
  return list;
}

function written(list: readonly Element[]): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(list.flatMap(({ tag, contents, wideLength = false }) => {
    const held = contents instanceof Uint8Array ? contents : written(contents);
    return [tag, ...lengthOctets(held.length, wideLength), ...held];
  }));
}

/** A length in the fewest octets that hold it, as DER writes one (X.690 §10.1), or in one more. */
function lengthOctets(length: number, wide: boolean): number[] {
  if (length < 0x80) return wide ? [0x81, length] : [length];
  const digits: number[] = wide ? [0] : [];
  for (let shift = 8 * Math.floor(Math.log2(length) / 8); shift >= 0; shift -= 8) digits.push((length >> shift) & 0xff);
  return [0x80 | digits.length, ...digits];
}
