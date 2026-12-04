// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Resource facts (ADR-0073).
//
// A fact is something an infrastructure tool's rendered output says exists:
// a Worker script, a route, a tunnel, a database. Facts are IMPORTED. They are
// never GRANTED. Only a declaration in cluster.toml grants anything
// (ADR-0070 §2: forwarded specs are parsed, not owned).
//
// That rule is carried by the shape, not by reviewer discipline. A fact has
// exactly the keys in FACT_KEYS, and none of them can hold an edge, a
// connection or a grant. `makeFact` refuses any other key by name, so an
// importer cannot smuggle authority into the graph even by accident.

/** Every key a fact may have. There is no grant, connection or edge key. */
export const FACT_KEYS = Object.freeze(["source", "address", "type", "name", "attrs"]);

/** Keys that would carry authority. Named so the refusal can say why. */
const AUTHORITY_KEYS = new Set([
  "grant", "grants", "connection", "connections", "edge", "edges", "wire", "wires", "allow", "allows",
]);

/**
 * Build one frozen fact.
 *
 * `attrs` is a flat or shallow-nested record of allowlisted, non-secret
 * values. `relations` inside attrs are OBSERVATIONS ("this script's config
 * names that script"); the report shows them beside declarations and nothing
 * consumes them as authority.
 */
/**
 * The mapping entry that read a fact, held on the fact itself. A symbol, and
 * not enumerable, so it is no field of the fact: JSON, the report and every
 * walk over a fact's values never see it.
 */
const ENTRY = Symbol("the entry that read this fact");

/**
 * The mapping entry that read `fact`, or undefined for a fact no mapping
 * entry read (a wrangler config's). What a fact means is asked of the entry
 * that read it, never looked up again by its type: a run may read with
 * entries a checkout supplies (ADR-0073, amendment of 2026-11-24).
 */
export const entryOf = (fact) => (fact && typeof fact === "object" ? fact[ENTRY] : undefined);

/**
 * Where a list row sits in the document: the index of each list item on its
 * path, joined by dots ("0.1.2" is the third env row of the second container
 * of the first template). Held like a fact's entry, as no field of the row,
 * so a row's own fields are only what the mapping read. A row of a list
 * nested in another is within the outer row whose place begins its own.
 */
const AT = Symbol("where this row is in the document");
export const rowAt = (row) => (row && typeof row === "object" ? row[AT] : undefined);

/**
 * Whether a row of the planned values is paired with the configuration that
 * wrote it: the configuration's row in the same place is this one. A plan's
 * configuration does not show a `dynamic` block, so its lists can be shorter
 * than the plan's, and a row in the same place is then another row. They are
 * paired only where every list on the way holds as many rows in both, in an
 * order both keep (cloudflare.mjs rowsAt). A configured row is read as part
 * of a planned row only where this holds.
 */
const PAIRED = Symbol("the configuration in this row's place wrote it");
export const pairedRow = (row) => (row && typeof row === "object" ? row[PAIRED] === true : false);

export function atRow(row, at, paired = false) {
  Object.defineProperty(row, AT, { value: at, enumerable: false });
  if (paired) Object.defineProperty(row, PAIRED, { value: true, enumerable: false });
  return row;
}
/** True when `inner` (a row's place) is within the row at `outer`. */
export const within = (inner, outer) => typeof inner === "string" && typeof outer === "string" && inner.startsWith(`${outer}.`);

export function makeFact(fields, { entry } = {}) {
  for (const key of Object.keys(fields)) {
    if (AUTHORITY_KEYS.has(key)) {
      throw new Error(
        `a resource fact cannot carry "${key}": discovered infrastructure is never authority (ADR-0073)`,
      );
    }
    if (!FACT_KEYS.includes(key)) {
      throw new Error(`a resource fact has no "${key}" field (allowed: ${FACT_KEYS.join(", ")})`);
    }
  }
  for (const key of ["source", "address", "type"]) {
    if (typeof fields[key] !== "string" || fields[key] === "") {
      throw new Error(`a resource fact needs a non-empty "${key}"`);
    }
  }
  const fact = printable({
    source: fields.source,
    address: fields.address,
    type: fields.type,
    name: typeof fields.name === "string" ? fields.name : "",
    attrs: fields.attrs ?? {},
  });
  if (entry !== undefined) Object.defineProperty(fact, ENTRY, { value: entry, enumerable: false });
  return deepFreeze(fact);
}

/**
 * Every string in a fact comes from a document someone else wrote, and the
 * report prints it. A name holding a newline or a terminal escape could forge
 * a report line (a fake "evidenced" finding) or repaint the screen. So control
 * characters, including line breaks, become U+FFFD before a fact exists. The
 * JSON report gets the same strings.
 */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
function printable(value) {
  if (typeof value === "string") return value.replace(CONTROL, "\ufffd");
  if (Array.isArray(value)) return value.map(printable);
  if (value && typeof value === "object") {
    const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [printable(k), printable(v)]));
    // A row's place is not a field, and is carried over as one is not.
    if (rowAt(value) !== undefined) atRow(out, rowAt(value), pairedRow(value));
    return out;
  }
  return value;
}

export function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/**
 * Copy `keys` from `values`, leaving out any the document marks sensitive.
 *
 * `sensitive` is the document's `sensitive_values` sibling: `true` for a
 * sensitive scalar, or a nested object/list for a container that holds
 * sensitive leaves. A key is copied only when its marker is absent, `false`,
 * or an empty container. An attribute this importer was not told about is
 * never copied at all: the allowlist is the first rule and this is the second.
 */
export function pickPublic(values, sensitive, keys) {
  const out = {};
  if (!values || typeof values !== "object") return out;
  // A row's marker must be an object (or absent). Anything else is malformed: read nothing.
  if (sensitive !== undefined && (sensitive === null || typeof sensitive !== "object" || Array.isArray(sensitive))) return out;
  for (const key of keys) {
    if (!Object.hasOwn(values, key)) continue;
    const value = values[key];
    if (value === null || value === undefined || value === "") continue;
    // `pickPublic` copies scalars only, and a well-formed document marks a
    // sensitive scalar `true` and omits a public one. Any other marker on a
    // scalar is malformed, so the value is dropped: fail closed.
    const marker = sensitive?.[key];
    if (marker !== undefined && marker !== false) continue;
    if (typeof value === "object") continue; // nested values are read by their adapter, key by key
    out[key] = value;
  }
  return out;
}

/**
 * True when a marker says any part of the value is not read: the document
 * marks it sensitive, or the plan knows it only after apply (UNKNOWN).
 */
export function isMarked(marker) {
  if (marker === undefined || marker === false) return false;
  if (Array.isArray(marker)) return marker.some(isMarked);
  if (marker !== null && typeof marker === "object") return Object.values(marker).some(isMarked);
  // `true`, UNKNOWN, and anything a well-formed document would not put here
  // ("true", 1, null): fail closed.
  return true;
}

/**
 * The leaf that marks a value the plan knows only after apply, among a
 * resource's markers (ADR-0073, amendment of 2026-12-04). Every marker but
 * `undefined` and `false` keeps its value from being read, so whatever
 * withholds a sensitive value withholds this one too. This one says why.
 */
export const UNKNOWN = Symbol("known only after apply");

/** Why a value is not read. */
export const SENSITIVE = "marked sensitive";
export const AFTER_APPLY = "known only after apply";

/**
 * Why `marker` keeps its value from being read: AFTER_APPLY when every part
 * it marks is UNKNOWN, SENSITIVE when any part is anything else. Undefined
 * when it marks nothing.
 */
export function whyMarked(marker) {
  const leaves = [];
  const walk = (m) => {
    if (m === undefined || m === false) return;
    if (Array.isArray(m)) m.forEach(walk);
    else if (m !== null && typeof m === "object") Object.values(m).forEach(walk);
    else leaves.push(m);
  };
  walk(marker);
  if (leaves.length === 0) return undefined;
  return leaves.every((leaf) => leaf === UNKNOWN) ? AFTER_APPLY : SENSITIVE;
}

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const ownAt = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined);

/**
 * One marker tree from a resource's sensitivity markers and a plan's
 * `after_unknown` for it, which marks each value the plan knows only after
 * apply `true` (ADR-0073, amendment of 2026-12-04). What either marks is
 * marked: a value `after_unknown` marks becomes UNKNOWN, and one both mark is
 * said to be sensitive. Both mirror the value, one entry per element of a
 * list, so an element one of them has no entry for, or a shape the two do not
 * share, is malformed and marks what it is on: fail closed.
 */
export function mergeMarkers(sensitive, unknown) {
  if (unknown === undefined || unknown === false) return sensitive;
  if (unknown === true) return isMarked(sensitive) ? true : UNKNOWN;
  if (sensitive === true) return true;
  const none = sensitive === undefined || sensitive === false;
  if (Array.isArray(unknown)) {
    if (none) return unknown.map((u) => mergeMarkers(undefined, u));
    if (!Array.isArray(sensitive)) return true;
    const length = Math.max(sensitive.length, unknown.length);
    return Array.from({ length }, (_, i) => (i < sensitive.length && i < unknown.length ? mergeMarkers(sensitive[i], unknown[i]) : true));
  }
  if (isRecord(unknown)) {
    if (!none && !isRecord(sensitive)) return true;
    const keys = new Set([...(none ? [] : Object.keys(sensitive)), ...Object.keys(unknown)]);
    return Object.fromEntries([...keys].map((key) => [key, mergeMarkers(none ? undefined : ownAt(sensitive, key), ownAt(unknown, key))]));
  }
  return true;
}
