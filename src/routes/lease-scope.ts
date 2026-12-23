// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The lease scope grammar (interlace-spec 0.2.0-draft SCOPES.md; ADR-0007,
// amended 2026-12-23): what a certificate's scope claim says, what a request
// needs of a lease, and whether a scope covers what a request needs.
//
// A scope is "*", or a kind and that kind's components: `tool:<name>:<target>`,
// `disclosure:<peer>`, `oci:<operation>:<repository>` and
// `vault:<operation>:<service>`. A component is "*", which stands for every
// value at its place, or a value, written one way: each octet of the value's
// UTF-8 that is a letter, a digit, "-", ".", "_", "~" or "/" as itself, and
// every other octet percent-encoded with uppercase hex (RFC 3986 §2.1). So a
// scope has one spelling, and two scopes are the same scope exactly when
// their texts are equal. A scope covers a need of its kind when each of its
// components is "*" or the need's component at that place; no prefix of a
// scope's text is ever compared.

/** Each kind of scope, and the number of components it has (SCOPES.md §2). */
const KINDS = { tool: 2, disclosure: 1, oci: 2, vault: 2 } as const;

/** A kind of scope. */
export type ScopeKind = keyof typeof KINDS;

/** The component that stands for every value at its place, and the scope that covers every scope. */
export const EVERY = "*";

declare const SCOPE: unique symbol;

/**
 * A scope as the grammar reads it. Only `readScope` and `scopeOf` make one,
 * so each is a scope the grammar defines, in its one spelling.
 */
export interface Scope {
  readonly [SCOPE]: true;
  /** Its spelling: what a certificate's scope claim, or a token's scope, carries. */
  readonly text: string;
  /** Its kind, or "*" for the scope that covers every scope. */
  readonly kind: ScopeKind | typeof EVERY;
  /** Each component as it is written: "*", or a value's spelling. "*" has none. */
  readonly components: readonly string[];
}

/**
 * A rule of the grammar a text breaks (SCOPES.md §2), named as the spec's
 * vectors name it: its kind is none the grammar defines (`kind`), it has the
 * wrong number of components (`arity`), a component is empty (`empty`), a
 * "%" is not followed by two uppercase hex digits (`percent`), it
 * percent-encodes an octet written as itself (`itself`), it writes as itself
 * a character written percent-encoded (`character`), or its octets are not
 * well-formed UTF-8 (`utf8`).
 */
export type ScopeRule = "kind" | "arity" | "empty" | "percent" | "itself" | "character" | "utf8";

/** A text read as a scope, or the rule it breaks and why, in words. */
export type ScopeReading =
  | { readonly ok: true;  readonly scope: Scope }
  | { readonly ok: false; readonly rule: ScopeRule; readonly refusal: string };

/** What a request needs of a lease: a valid lease alone, or one whose scope covers a scope (SCOPES.md §4). */
export type LeaseNeed = typeof LEASE_ALONE | Scope;

/** The need of a request that acts on nothing a scope names: a valid lease alone. */
export const LEASE_ALONE = "lease" as const;

const HEX = "0123456789ABCDEF";
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const UTF8_ENCODER = new TextEncoder();

/** Read `text` as a scope. Every scope a certificate or a token carries is read here. */
export function readScope(text: string): ScopeReading {
  if (text === EVERY) return { ok: true, scope: made(EVERY, EVERY, []) };
  const [kind = "", ...components] = text.split(":");
  if (!isKind(kind)) return refused("kind", `its kind is none of ${Object.keys(KINDS).join(", ")}`);
  const arity = KINDS[kind];
  if (components.length !== arity) {
    return refused("arity", `a ${kind} scope has ${arity} component${arity === 1 ? "" : "s"}, and it has ${components.length}`);
  }
  for (const [place, component] of components.entries()) {
    if (component === EVERY) continue;
    const problem = valueProblem(component);
    if (problem !== null) return refused(problem.rule, `its component ${place + 1} ${problem.words}`);
  }
  return { ok: true, scope: made(text, kind, components) };
}

/**
 * The scope of `kind` that names these values, in order. A value that is
 * text the grammar can write is its spelling; anything else (no value, a
 * number, an object, the empty text, text with a lone surrogate) names no
 * value, so its component is "*": a request that names no value at a place
 * asks for every value there, and only a scope with "*" at that place covers
 * it (SCOPES.md §4).
 */
export function scopeOf<K extends ScopeKind>(kind: K, values: Values<K> & readonly unknown[]): Scope {
  if (values.length !== KINDS[kind]) {
    throw new Error(`a ${kind} scope has ${KINDS[kind]} components; ${values.length} were given`);
  }
  const components = values.map((value) => (typeof value === "string" ? valueText(value) : null) ?? EVERY);
  return made([kind, ...components].join(":"), kind, components);
}

/** Whether `granted` covers `needed` (SCOPES.md §3): "*", or the same kind with each component "*" or the need's. */
export function covers(granted: Scope, needed: Scope): boolean {
  if (granted.kind === EVERY) return true;
  if (granted.kind !== needed.kind) return false;
  return granted.components.every((component, place) => component === EVERY || component === needed.components[place]);
}

/** Whether a lease whose scope is `granted` meets `need`. */
export function meets(granted: Scope, need: LeaseNeed): boolean {
  return need === LEASE_ALONE || covers(granted, need);
}

/** What a log or a refusal says of `need`: the scope's text, or none for a valid lease alone. */
export function needText(need: LeaseNeed): string | null {
  return need === LEASE_ALONE ? null : need.text;
}

/**
 * A value's spelling (SCOPES.md §2), or null for text the grammar has none
 * for: the empty text, and text with a lone surrogate, which no UTF-8 encodes.
 */
export function valueText(value: string): string | null {
  if (value === "" || !wellFormed(value)) return null;
  let text = "";
  for (const octet of UTF8_ENCODER.encode(value)) {
    text += writtenAsItself(octet) ? String.fromCharCode(octet) : `%${HEX[octet >> 4]}${HEX[octet & 0xF]}`;
  }
  return text;
}

type Values<K extends ScopeKind> = Tuple<(typeof KINDS)[K]>;
type Tuple<N extends number, T extends unknown[] = []> = T["length"] extends N ? T : Tuple<N, [...T, unknown]>;

function made(text: string, kind: ScopeKind | typeof EVERY, components: readonly string[]): Scope {
  return Object.freeze({ text, kind, components: Object.freeze([...components]) }) as Scope;
}

function refused(rule: ScopeRule, refusal: string): ScopeReading {
  return { ok: false, rule, refusal };
}

function isKind(kind: string): kind is ScopeKind {
  return Object.hasOwn(KINDS, kind);
}

/** A letter, a digit, "-", ".", "_" or "~" (RFC 3986 §2.3, unreserved), or "/". */
function writtenAsItself(octet: number): boolean {
  return (octet >= 0x41 && octet <= 0x5A) || (octet >= 0x61 && octet <= 0x7A) || (octet >= 0x30 && octet <= 0x39)
    || octet === 0x2D || octet === 0x2E || octet === 0x5F || octet === 0x7E || octet === 0x2F;
}

/** The value of an uppercase hex digit, or -1 for any other text, the empty text included. */
function hexDigit(text: string): number {
  return text.length === 1 ? HEX.indexOf(text) : -1;
}

/** The rule `component` breaks as a value's spelling, and why in words, or null when it is one. */
function valueProblem(component: string): { readonly rule: ScopeRule; readonly words: string } | null {
  if (component === "") return { rule: "empty", words: "is empty" };
  const octets: number[] = [];
  for (let at = 0; at < component.length; at++) {
    const unit = component.charCodeAt(at);
    if (unit === 0x25) {
      const high = hexDigit(component.charAt(at + 1));
      const low  = hexDigit(component.charAt(at + 2));
      if (high < 0 || low < 0) return { rule: "percent", words: "has a percent sign that two uppercase hex digits do not follow" };
      const octet = high * 16 + low;
      if (writtenAsItself(octet)) return { rule: "itself", words: "percent-encodes an octet that is written as itself" };
      octets.push(octet);
      at += 2;
    } else if (writtenAsItself(unit)) {
      octets.push(unit);
    } else {
      return { rule: "character", words: "has a character that is written percent-encoded" };
    }
  }
  try {
    UTF8.decode(new Uint8Array(octets));
  } catch (err) {
    // A fatal decoder throws a TypeError for octets that are not UTF-8 (Encoding Standard §4.2).
    if (err instanceof TypeError) return { rule: "utf8", words: "encodes octets that are not well-formed UTF-8" };
    throw err;
  }
  return null;
}

/** Whether every surrogate in `text` is half of a pair (ECMA-262 IsStringWellFormedUnicode). */
function wellFormed(text: string): boolean {
  for (let at = 0; at < text.length; at++) {
    const unit = text.charCodeAt(at);
    if (unit >= 0xD800 && unit <= 0xDBFF) {
      const next = text.charCodeAt(at + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
      at++;
    } else if (unit >= 0xDC00 && unit <= 0xDFFF) {
      return false;
    }
  }
  return true;
}
