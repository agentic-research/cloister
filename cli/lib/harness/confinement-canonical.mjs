// SPDX-License-Identifier: AGPL-3.0-or-later
//
// confinement-canonical — the canonical text of a cloister/confinement/v1
// document (README §7), the bytes its confinementDigest is taken over.
//
// Two readers: the launcher writes a run's manifest with it, so the dev
// certificate commits to these bytes (`performSetup`, ./launch.mjs), and the
// lattice compares documents by it (./confinement-lattice.mjs). It sits apart
// from the lattice because the lattice is algebra the launch path does not
// run, and this is the form the launch path writes.

/**
 * §7 canonical JSON: every rule of confinement/v1 §7, as ley-line-open builds
 * the canonical form (`ConfinementManifest::canonical_value`). Keys sorted in
 * byte order at every level, a two-space indent, no trailing newline, and a
 * null or undefined field omitted. A `port` or `network.connectLocal` list of
 * one element is that element, of two or more a list in canonical order, and
 * of none omitted (rule 5). A block that grants nothing is omitted, as LLO
 * omits it: an empty `fs.allow`, `unixSocket.allow` or `network.allowHosts`,
 * and a `network` left with neither clause.
 *
 * Cloister's one copy of §7's canonical form in JavaScript. Nothing here
 * hashes: the lattice (./confinement-lattice.mjs) compares two documents by
 * their canonical text, and needs no BLAKE3 to.
 * `test/wire/confinement-digest.test.ts` hashes this output with the substrate
 * BLAKE3 and holds it to every case LLO pins (the vendored
 * `test/fixtures/llo-confinement-v1`), so two manifests the lattice calls
 * equal are two a certificate's digest calls equal.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  return JSON.stringify(sortKeysDeep(canonicalClauses(value)), null, 2);
}

/** The address §4 binds when a grant names none. */
const DEFAULT_BIND_ADDRESS = "127.0.0.1";

/**
 * Byte order of the strings' UTF-8, which is the order of their code points.
 * JavaScript's own comparison reads UTF-16 code units, which differ from it
 * above U+FFFF.
 *
 * @param {string} a
 * @param {string} b
 */
function byteOrder(a, b) {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = /** @type {number} */ (x[i].codePointAt(0)) - /** @type {number} */ (y[i].codePointAt(0));
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/**
 * §7 rule 5's order for `port` grants: `bind`, then the address the grant
 * binds, with §4's default applied. Each grant keeps its own spelling.
 *
 * @param {any} a
 * @param {any} b
 */
function portOrder(a, b) {
  return (a?.bind - b?.bind) || byteOrder(a?.address ?? DEFAULT_BIND_ADDRESS, b?.address ?? DEFAULT_BIND_ADDRESS);
}

/**
 * A list clause in canonical form (§7 rule 5): one element is the element, two
 * or more a sorted list, none nothing. A value that is not a list is itself.
 *
 * @param {unknown} value
 * @param {(a: any, b: any) => number} order
 */
function listClause(value, order) {
  if (!Array.isArray(value)) return value;
  if (value.length === 0) return undefined;
  if (value.length === 1) return value[0];
  return [...value].sort(order);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isEmptyList(value) {
  return Array.isArray(value) && value.length === 0;
}

/**
 * The document with each clause in the form §7 writes it. Keys are sorted
 * afterwards, so this only chooses values.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
function canonicalClauses(value) {
  if (!isRecord(value)) return value;
  const doc = { ...value };
  for (const block of ["fs", "unixSocket"]) {
    const held = doc[block];
    if (isRecord(held) && isEmptyList(held.allow)) delete doc[block];
  }
  if (isRecord(doc.network)) {
    const network = { ...doc.network };
    if (isEmptyList(network.allowHosts)) delete network.allowHosts;
    network.connectLocal = listClause(network.connectLocal, (a, b) => a - b);
    if (network.connectLocal === undefined) delete network.connectLocal;
    if (Object.keys(network).length === 0) delete doc.network;
    else doc.network = network;
  }
  doc.port = listClause(doc.port, portOrder);
  if (doc.port === undefined) delete doc.port;
  return doc;
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const out = {};
    const source = /** @type {Record<string, unknown>} */ (value);
    for (const key of Object.keys(source).sort(byteOrder)) {
      const v = source[key];
      if (v === null || v === undefined) continue;
      out[key] = sortKeysDeep(v);
    }
    return out;
  }
  return value;
}
