// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Reader for the documented `terraform show -json` / `tofu show -json`
// document (state or plan). Cloister runs neither tool: the operator renders
// the document and hands over the file (ADR-0070 §2, rendered output only).
//
// The raw `.tfstate` file is a different, undocumented format and is refused.

import { isRecord } from "../../../src/wire/json-object.ts";
import { printedLine } from "../printed-text.mjs";
import { configurationOf } from "./configuration.mjs";
import { mergeMarkers } from "./facts.mjs";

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
 * `configured` gives what a plan's configuration writes for a resource, by its
 * address (`configurationOf`); a state has none.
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
    configured: kind === "plan" && isRecord(document.configuration) ? configurationOf(document.configuration) : () => undefined,
  };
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
