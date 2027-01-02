// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Reader for the documented `terraform show -json` / `tofu show -json`
// document (state or plan). Cloister runs neither tool: the operator renders
// the document and hands over the file (ADR-0070 §2, rendered output only).
//
// The raw `.tfstate` file is a different, undocumented format and is refused.

import { isRecord } from "../../../src/wire/json-object.ts";
import { printedLine } from "../printed-text.mjs";
import { atRow, mergeMarkers } from "./facts.mjs";

/** The only document major version this reader understands. */
export const SUPPORTED_FORMAT_MAJOR = 1;

/**
 * The rendered document whose text is `text`. A text that is no JSON is refused
 * with nothing of it repeated: it may hold a secret (ADR-0073 §4), and the
 * parser's own message quotes what it stopped at.
 *
 * @param {string} text
 */
export function parseShowJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("the Terraform document is not JSON; expected `terraform show -json` output");
  }
}

/**
 * Validate the document and return its managed resources, flattened across
 * modules, each as `{address, type, name, provider, values, markers}`.
 *
 * A plan document is read from `planned_values`; a state document from
 * `values`. A data source is no resource this configuration owns: it is what
 * the configuration looked up. Each is in `lookups`, in the same form, its type
 * written as Terraform begins its address, `data.<type>`. A plan has the ones
 * it has read in `prior_state`. One that waits for what the plan changes is
 * read once that is made, and is among the planned values, with what the
 * configuration gives of it (ADR-0073, amendments of 2027-01-01 and 2027-01-02).
 *
 * `markers` say which values are not read: those the document marks
 * sensitive, and in a plan those it knows only after apply (UNKNOWN), which
 * its `resource_changes` mark (ADR-0073, amendment of 2026-12-04). `partial`
 * is what a plan says of itself when it does not have every resource.
 */
export function readShowJson(document) {
  if (!isRecord(document)) {
    throw new Error("the Terraform document is not a JSON object");
  }
  if (typeof document.format_version !== "string") {
    if ("lineage" in document || "serial" in document) {
      throw new Error(
        "this looks like a raw .tfstate file, which is not a documented format. " +
          "Render it first: `terraform show -json > state.json` (or `tofu show -json`)",
      );
    }
    throw new Error("the Terraform document has no format_version; expected `terraform show -json` output");
  }
  const major = Number.parseInt(document.format_version.split(".")[0], 10);
  if (major !== SUPPORTED_FORMAT_MAJOR) {
    throw new Error(
      `Terraform document format_version ${JSON.stringify(document.format_version)} is not supported ` +
        `(this reader understands major version ${SUPPORTED_FORMAT_MAJOR})`,
    );
  }
  // A plan that failed is rendered with what could be planned, and nothing but
  // `errored` says that there was more.
  if (document.errored) {
    throw new Error(
      "the plan failed (its `errored` is true), so what could not be planned is missing from it. " +
        "Correct what `terraform plan` reported, then render the new plan",
    );
  }
  const root = document.planned_values?.root_module ?? document.values?.root_module;
  const kind = document.planned_values ? "plan" : "state";
  const resources = collect(root, "managed");
  const lookups = collect(root, "data");
  if (kind === "plan") {
    applyChanges(document.resource_changes, [...resources, ...lookups]);
    lookups.push(...collect(document.prior_state?.values?.root_module, "data"));
  }
  return {
    kind,
    formatVersion: document.format_version,
    partial: document.complete === false ? "the plan is not complete (its `complete` is false), as when it is made with `-target`" : "",
    resources,
    lookups,
    references: document.configuration ? readReferences(document.configuration) : new Map(),
    expressions: document.configuration ? readExpressions(document.configuration) : new Map(),
  };
}

/** Root-module resource address → its configuration expressions, as written. */
function readExpressions(configuration) {
  const out = new Map();
  for (const resource of configuration.root_module?.resources ?? []) {
    if (typeof resource?.address === "string" && resource.expressions && typeof resource.expressions === "object") {
      out.set(resource.address, resource.expressions);
    }
  }
  return out;
}

const CONSTANTS = new Set(["string", "number", "boolean"]);

/**
 * What the configuration says about one field of a row: a constant written in
 * the source, or what the value is taken from. Never a planned value: this is
 * how a row is read when the provider marks the whole list sensitive because
 * one element of it is.
 *
 *   { constant }                  a literal in the configuration
 *   { references, unresolved }    resources and lookups it is taken from, and
 *                                 anything else it names (a variable, a local)
 */
function configuredField(expression) {
  if (!isRecord(expression)) return undefined;
  if (Object.hasOwn(expression, "constant_value")) {
    return CONSTANTS.has(typeof expression.constant_value) ? { constant: expression.constant_value } : undefined;
  }
  if (!Array.isArray(expression.references)) return undefined;
  return sourcesOf(expression.references);
}

/**
 * Sort what an expression names into addresses, of resources and of lookups,
 * and everything else: a variable, a local, or a name this reader cannot
 * classify. Total: every string named is an address kept, a path into
 * one (`google_x.y.uri` beside `google_x.y`, which that address stands for),
 * or "unresolved". Nothing named is dropped, so "names nothing" follows only
 * from an expression that names nothing.
 */
function sourcesOf(named) {
  const strings = (Array.isArray(named) ? named : []).filter((r) => typeof r === "string");
  const references = resourceReferences(strings);
  const within = (r) => references.some((a) => r === a || r.startsWith(`${a}.`) || r.startsWith(`${a}[`));
  return { references, unresolved: [...new Set(strings.filter((r) => !within(r)))].sort() };
}

/**
 * What one attribute's whole expression takes its value from: the resources
 * and the lookups it references, and anything else it names (a variable, a
 * local). Both empty means the value is written in the source: its literals,
 * and files read from the module. Undefined when the configuration has no
 * expression for it, so nothing is known.
 */
export function expressionSources(expression) {
  if (!isRecord(expression)) return undefined;
  return sourcesOf(expression.references);
}

/**
 * The rows of the nested block list at `path` in a resource's configuration,
 * each reduced to the named `fields`. A field is a dotted path through single
 * nested blocks (`value_source.secret_key_ref.secret`).
 */
export function configuredRows(expressions, path, fields) {
  // Each row keeps its place, as a row of the planned values does
  // (cloudflare.mjs rowsAt): a block is a list in both, item for item.
  let level = [{ node: expressions, at: [] }];
  for (const segment of path.split(".")) {
    level = level.flatMap(({ node, at }) => {
      const inner = isRecord(node) ? node[segment] : undefined;
      return Array.isArray(inner) ? inner.map((item, index) => ({ node: item, at: [...at, index] })) : [];
    });
  }
  const rows = [];
  for (const { node, at } of level) {
    if (!node || typeof node !== "object") continue;
    const row = {};
    for (const field of fields) {
      let at = node;
      const segments = field.split(".");
      for (const segment of segments.slice(0, -1)) {
        const inner = isRecord(at) ? at[segment] : undefined;
        at = Array.isArray(inner) ? inner[0] : undefined;
      }
      const value = configuredField(at && typeof at === "object" ? at[segments.at(-1)] : undefined);
      if (value) row[field] = value;
    }
    if (Object.keys(row).length) rows.push(atRow(row, at.join(".")));
  }
  return rows;
}

/** Prefixes of a `references` entry that is neither a managed resource nor a lookup. */
const NOT_AN_ADDRESS = ["var.", "local.", "module.", "each.", "count.", "path.", "terraform."];
// Terraform's identifiers are Unicode identifiers, with `-` allowed after the first character.
const NAME_PART = /^[\p{ID_Start}_][\p{ID_Continue}-]*$/u;

/** Keep only entries that are exactly an address: `<type>.<name>`, a managed resource's, or `data.<type>.<name>`, a lookup's. */
export function resourceReferences(references) {
  const out = new Set();
  for (const entry of Array.isArray(references) ? references : []) {
    if (typeof entry !== "string" || NOT_AN_ADDRESS.some((p) => entry.startsWith(p))) continue;
    const parts = (entry.startsWith("data.") ? entry.slice("data.".length) : entry).split(".");
    if (parts.length === 2 && parts.every((p) => NAME_PART.test(p))) out.add(entry);
  }
  return [...out].sort();
}

/**
 * Per managed resource address in the ROOT module: top-level attribute name ->
 * sorted addresses its expression references. Child modules are
 * skipped on purpose: their addresses are prefixed `module.<name>.` and their
 * expressions live under `module_calls`, so a reference there would not name
 * an address this reader imports with confidence.
 */
function readReferences(configuration) {
  const out = new Map();
  for (const resource of configuration.root_module?.resources ?? []) {
    // No mode check: what a data source refers to is here too, and is not asked for.
    if (typeof resource?.address !== "string") continue;
    const byAttr = {};
    const sites = {};
    for (const [attr, expression] of Object.entries(resource.expressions ?? {})) {
      const found = deepReferences(expression, attr);
      const refs = resourceReferences(found.flatMap((site) => site.references));
      if (refs.length === 0) continue;
      byAttr[attr] = refs;
      // Where each one is written, for a reference inside a nested block, and
      // which attributes of the resource it names.
      sites[attr] = found.flatMap((site) => resourceReferences(site.references).map((address) => ({
        address,
        where: site.where,
        named: site.references.filter((r) => typeof r === "string" && r.startsWith(`${address}.`)).map((r) => r.slice(address.length + 1)),
      })));
    }
    // Not enumerable: `byAttr` stays exactly the attr → addresses table it was.
    Object.defineProperty(byAttr, SITES, { value: sites });
    out.set(resource.address, byAttr);
  }
  return out;
}

/**
 * Every `references` entry under one top-level expression, with where it sits.
 *
 * A plain attribute's expression is `{ references: [...] }`. A nested block's
 * is a list of objects that hold more expressions (a Cloud Run service's
 * `template` holds `containers`, which hold `env`, whose `value` is the
 * expression that references another resource). All of them belong to the
 * top-level attribute they sit under.
 */
function deepReferences(expression, key, out = [], list = key) {
  if (Array.isArray(expression)) {
    // The rows of the list named `key`.
    for (const item of expression) deepReferences(item, key, out, key);
    return out;
  }
  if (!expression || typeof expression !== "object") return out;
  if (Array.isArray(expression.references)) {
    out.push({ references: expression.references, where: key });
    return out;
  }
  // A row that states its own name as a constant (`env { name = "X" }`) lends
  // it to the references in its other fields: "env X", never the value.
  const named = typeof expression.name?.constant_value === "string" ? `${list} ${expression.name.constant_value}` : null;
  for (const [inner, value] of Object.entries(expression)) {
    const before = out.length;
    deepReferences(value, inner, out, inner);
    if (named && value && typeof value === "object" && Array.isArray(value.references)) {
      for (const site of out.slice(before)) site.where = named;
    }
  }
  return out;
}

/** A resource's sensitivity markers: an object, or `true` when they are malformed (fail closed). */
function markersOf(markers) {
  if (markers === undefined) return {};
  return isRecord(markers) ? markers : true;
}

/**
 * Mark, in each planned resource, and in each lookup that waits, what the plan
 * knows only after apply.
 *
 * `planned_values` leave such a value out, or render it null, as they do a
 * value that is not set, so the two cannot be told apart there. The plan's
 * change for the resource can: its `after_unknown` mirrors the planned value
 * with `true` at each value known only after apply. Terraform and OpenTofu
 * render `planned_values` from the same changes as `resource_changes`, so a
 * plan of either has a change for every planned resource. A document without
 * one cannot say what is unknown, and is refused rather than read as if
 * nothing were. A deposed object is one a replacement left behind, which the
 * plan destroys: its change is not the current object's.
 */
function applyChanges(changes, resources) {
  if (changes !== undefined && !Array.isArray(changes)) throw new Error("the plan's resource_changes is not a list");
  const byAddress = new Map();
  for (const entry of changes ?? []) {
    if (typeof entry?.address !== "string" || Object.hasOwn(entry, "deposed")) continue;
    if (byAddress.has(entry.address)) {
      throw new Error(`the plan describes two changes for ${printedLine(entry.address)} (resource_changes), and a resource's current object has one`);
    }
    byAddress.set(entry.address, entry.change);
  }
  for (const resource of resources) {
    const address = printedLine(resource.address);
    if (!byAddress.has(resource.address)) {
      throw new Error(
        `the plan describes no change for ${address} (resource_changes). A plan leaves out a value it knows only ` +
          `after apply, or renders it null, and its changes say which values those are; without them, nothing absent from ` +
          `${address} can be told from unknown. Render the plan whole with \`terraform show -json\`, or keep ` +
          "resource_changes when trimming one",
      );
    }
    const unknown = byAddress.get(resource.address)?.after_unknown;
    // `true` marks the whole value unknown; an object marks its parts.
    if (unknown !== true && !isRecord(unknown)) {
      throw new Error(`the plan's change for ${address} has no after_unknown object, which says what the plan knows only after apply`);
    }
    resource.markers = mergeMarkers(resource.markers, unknown);
  }
}

/** The key under which a resource's reference table carries where each reference is written. */
export const SITES = Symbol("reference sites");

/** What of `mode` is in a module and the ones within it, resources or data sources; none where there is no module. */
function collect(module, mode, out = []) {
  for (const resource of module?.resources ?? []) {
    if (resource?.mode !== mode) continue;
    if (typeof resource.type !== "string" || typeof resource.address !== "string") continue;
    out.push({
      address: resource.address,
      type: mode === "data" ? `data.${resource.type}` : resource.type,
      name: typeof resource.name === "string" ? resource.name : "",
      provider: typeof resource.provider_name === "string" ? resource.provider_name : "",
      values: resource.values && typeof resource.values === "object" ? resource.values : {},
      // No markers means nothing is marked. Markers that are not an object
      // are malformed, and mark the whole resource: nothing of it is read.
      markers: markersOf(resource.sensitive_values),
    });
  }
  for (const child of module?.child_modules ?? []) collect(child, mode, out);
  return out;
}
