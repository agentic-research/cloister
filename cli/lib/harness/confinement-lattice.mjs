// SPDX-License-Identifier: AGPL-3.0-or-later
//
// confinement-lattice — the meet of two cloister/confinement/v1 documents, as
// the spec defines it (README §7 "Meet"), and the order it induces.
//
// ## Why this exists
//
// Cloudflare's Agent Access Model (2026-08) proposes a "Trust Ratchet": a
// protected event narrows a run's capabilities, and they never widen again.
// ADR-0068 observes that confinement documents are ordered by what they
// permit, so a ratchet step is a meet, `state = meet(state, restriction)`, and
// a runner need only check that the state refines the document a certificate
// commits to (`leq`), not that it equals it.
//
// ## What v1 defines, and what it does not
//
// confinement/v1 defines the meet for its two list clauses only. §4 `port`
// and §3 `network.connectLocal` meet by set intersection: a grant survives
// when both documents carry it, compared as canonical grants, so an omitted
// address and an explicit "127.0.0.1" do not meet, and neither do "0.0.0.0"
// and an address it covers. Every other dimension must be equal on both
// sides, or the meet is refused, naming the dimension: v1 defines no meet for
// path prefixes, host patterns, socket modes or vault backends, and a runner
// MUST refuse rather than invent one.
//
// So this meet narrows listeners and local connections, and refuses the rest.
// ADR-0068's meets for the other dimensions are a proposal to ley-line-open:
// implemented here, they would decide policy no document stated, and yield a
// refinement no conforming runner computes.
//
// It is held to every meet and refusal ley-line-open pins, in both operand
// orders, as §9 holds a second implementation
// (cli/test/harness/confinement-lattice.test.mjs).
//
// ## What this does NOT do
//
// Enforce anything, or change what `cloister run` emits. Nothing computes a
// restriction from an event, and ley-line-open's runner checks that a carried
// document equals the one it compiled, not that it refines it: that is
// ADR-0068's ask.
//
// ## Why it lives beside the emitter
//
// `launch.mjs` produces the documents this orders, and ADR-0067's finding was
// that a check agreeing with a document nobody emits proves nothing. The
// tests order the emitted documents too.

import { isRecord } from "../../../src/wire/json-object.ts";
import { canonicalJson } from "./confinement-canonical.mjs";

/**
 * @typedef {Record<string, any>} Confinement a confinement/v1 document the
 *   pinned schema admits
 */

export const CONFINEMENT_VERSION = "cloister/confinement/v1";

/**
 * The section of confinement/v1 that defines each of its dimensions (§1), so a
 * refusal names a dimension as the spec and ley-line-open's runner name it:
 * `§2 fs.allow`. A dimension the table does not hold is named by its path
 * alone. The test holds the table to the dimensions the pinned schema defines,
 * and to the section its description of each cites.
 */
export const DIMENSION_SECTIONS = Object.freeze({
  fs: "§2",
  network: "§3",
  port: "§4",
  credentialSource: "§5",
  unixSocket: "§6",
});

/** The two clauses v1 meets by set intersection, by path. */
const LIST_CLAUSES = [["port"], ["network", "connectLocal"]];

/**
 * @param {readonly string[]} path
 * @returns {boolean}
 */
function isListClause(path) {
  return LIST_CLAUSES.some((clause) => clause.length === path.length && clause.every((key, i) => key === path[i]));
}

/**
 * A document in §7's canonical form, as an object: its keys in byte order,
 * each list clause one element or a sorted list, and no block that grants
 * nothing.
 *
 * @param {Confinement} document
 * @returns {Confinement}
 */
function canonical(document) {
  return JSON.parse(canonicalJson(document));
}

/**
 * A list clause's grants. §7 writes one grant as the grant itself.
 *
 * @param {unknown} clause
 * @returns {unknown[]}
 */
function grantsOf(clause) {
  if (clause === undefined) return [];
  return Array.isArray(clause) ? clause : [clause];
}

/**
 * Every value of a document that two operands must hold equal, by path: each
 * leaf of its canonical form but the two list clauses. A list is a leaf, and
 * a dimension v1 adds is one too, so the meet refuses a difference in it
 * before it has a name here.
 *
 * @param {Confinement} document
 * @returns {Map<string, string>}
 */
function heldEqual(document) {
  /** @type {Map<string, string>} */
  const values = new Map();
  /**
   * @param {unknown} value
   * @param {string[]} path
   */
  const visit = (value, path) => {
    if (isRecord(value)) {
      for (const [key, inner] of Object.entries(value)) {
        if (!isListClause([...path, key])) visit(inner, [...path, key]);
      }
      return;
    }
    values.set(path.join("."), JSON.stringify(value));
  };
  const { version: _version, ...dimensions } = canonical(document);
  visit(dimensions, []);
  return values;
}

/**
 * The dimensions besides the two list clauses in which two documents differ,
 * each named as the spec names it, in one order whichever document is first.
 *
 * @param {Confinement} left
 * @param {Confinement} right
 * @returns {string[]}
 */
function differingDimensions(left, right) {
  const ours = heldEqual(left);
  const theirs = heldEqual(right);
  const paths = new Set([...ours.keys(), ...theirs.keys()]);
  return [...paths]
    .filter((path) => ours.get(path) !== theirs.get(path))
    .map((path) => {
      const section = DIMENSION_SECTIONS[/** @type {keyof typeof DIMENSION_SECTIONS} */ (path.split(".")[0])];
      return section === undefined ? path : `${section} ${path}`;
    })
    .sort();
}

/**
 * @param {Confinement} left
 * @param {Confinement} right
 */
function sameContract(left, right) {
  if (left.version !== CONFINEMENT_VERSION || right.version !== CONFINEMENT_VERSION) {
    throw new Error(
      `the meet is defined on ${CONFINEMENT_VERSION} only; got ` +
      `${JSON.stringify(left.version)} and ${JSON.stringify(right.version)}. ` +
      `Two versions are two contracts, and meeting them would produce a ` +
      `document neither runner agreed to.`,
    );
  }
}

/**
 * The meet of two confinement/v1 documents, the policy both permit (README §7
 * "Meet"), in canonical form.
 *
 * The listener grants and local ports both documents carry, compared as
 * canonical grants, with every other dimension as the two hold it equal. An
 * empty intersection omits its clause, so a meet with nothing in common is the
 * document that never declared it. Two documents that differ in any other
 * dimension are refused, naming each: v1 gives those no meet.
 *
 * Commutative and idempotent, and meeting the result with either operand
 * again changes nothing. It can only drop a grant, so `state = meet(state,
 * restriction)` narrows and cannot widen.
 *
 * @param {Confinement} left
 * @param {Confinement} right
 * @returns {Confinement}
 */
export function meet(left, right) {
  sameContract(left, right);
  const differing = differingDimensions(left, right);
  if (differing.length > 0) {
    throw new Error(
      `confinement/v1 defines a meet for §4 port and §3 network.connectLocal only, ` +
      `and the two documents differ in ${differing.join(", ")}, which v1 gives ` +
      `no meet for (README §7 "Meet")`,
    );
  }
  const ours = canonical(left);
  const theirs = canonical(right);
  // Each grant of a canonical document has its keys in byte order, so its
  // JSON text is the canonical grant.
  const grants = new Set(grantsOf(theirs.port).map((grant) => JSON.stringify(grant)));
  const ports = new Set(grantsOf(theirs.network?.connectLocal));
  return canonical({
    ...ours,
    port: grantsOf(ours.port).filter((grant) => grants.has(JSON.stringify(grant))),
    network: {
      ...ours.network,
      connectLocal: grantsOf(ours.network?.connectLocal).filter((port) => ports.has(port)),
    },
  });
}

/**
 * Fold a sequence of restrictions onto an initial document. THE RATCHET.
 *
 * Order-independent and duplicate-insensitive, because the meet is
 * associative, commutative and idempotent, so enforcement points need to
 * agree on an event SET, never an event ORDER. A restriction that differs
 * from the state in a dimension v1 gives no meet for is refused, as the meet
 * refuses it.
 *
 * @param {Confinement} initial
 * @param {readonly Confinement[]} restrictions
 * @returns {Confinement}
 */
export function ratchet(initial, restrictions) {
  return restrictions.reduce((state, restriction) => meet(state, restriction), initial);
}

/**
 * Does `a` refine `b`: is it at most as permissive?
 *
 * DEFINED VIA THE MEET: `a ≤ b` exactly when `a ∧ b = a`, so there is one
 * implementation of the order and no second opinion to drift from it. Under
 * v1 that is: every dimension but the two list clauses equal, and each
 * listener grant and local port `a` carries also carried by `b`. Two
 * documents the meet refuses are not ordered, so neither refines the other.
 *
 * @param {Confinement} a
 * @param {Confinement} b
 * @returns {boolean}
 */
export function leq(a, b) {
  sameContract(a, b);
  return differingDimensions(a, b).length === 0 && canonicalJson(meet(a, b)) === canonicalJson(a);
}
