#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Trim a `terraform show -json` document, a plan or a state, down to what the
// facts mappings read (ADR-0073), so a real one can be committed as a fixture
// without the rest. Keeps:
//   - format_version, and what a plan says of itself: that it failed
//     (`errored`), or whether it has every resource (`complete`);
//   - the resources that a mapping reads (`planned_values`, or a state's
//     `values`), each with only what is at a path the mapping reads or on the
//     way to one (a list, or the block around an attribute), and the same of
//     its sensitive_values; and so of the data sources that a mapping reads,
//     which a plan has in `prior_state`, or, where one waits for the apply,
//     among its planned values;
//   - of a plan, resource_changes for those addresses, with only
//     `change.after_unknown`, reduced to the same paths: it says which of them
//     the plan knows only after apply, and the importer refuses a plan without
//     it (ADR-0073, amendment of 2026-12-04). A deposed object's change is not
//     read, and is not kept;
//   - and the configuration of those resources, in the root module or in the
//     one that makes them, with of each expression only what the importer
//     reads: `{ references }` of one it looks for a reference in, the constant
//     of a field it reads from the configuration, and of one at a path it
//     reads from the planned values, `{}`, that it is written. A value the plan
//     knows only after apply is read as not set only where the configuration
//     does not write it;
//   - and of each module, what one of those expressions leads to: the output
//     it names, the argument its module is called with, the variable that is
//     left at its default, or what there is one of each for. Of a text, only
//     that it is there.
// Everything else is dropped. Output has sorted keys, so it is deterministic.
//
//   node gen/trim-plan-fixture.mjs <plan-or-state.show.json> <out.json>

import { readFileSync, writeFileSync } from "node:fs";

import { SHIPPED } from "../cli/lib/facts/cloudflare.mjs";
import { configurationOf, partsOf } from "../cli/lib/facts/configuration.mjs";
import { heldObject } from "../cli/lib/facts/mapping.mjs";
import { sortKeys } from "../cli/lib/facts/object-spec.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

/**
 * What the importer reads of `resource`, by path: `values`, in its planned
 * values; `constants`, in its configuration; and `named`, the attributes there
 * it looks for references in. Undefined for a resource no mapping reads.
 *
 * Of a resource that holds an object of another API whole, each path of the
 * object is in two attributes: as it is written, and as the API is given it.
 * Its configuration is one expression.
 */
function reads(resource) {
  const { entry } = SHIPPED.entryFor(resource.mode === "data" ? { ...resource, type: `data.${resource.type}` } : resource);
  if (!entry) return undefined;
  const fields = (lists, keys) => (lists ?? []).flatMap((list) => keys.flatMap((key) => (list[key] ?? []).map((field) => `${list.path}.${field}`)));
  const values = [
    ...["name", "read", "ids", "strings", "maps"].flatMap((key) => entry[key] ?? []),
    ...fields(entry.lists, ["read", "strings", "maps"]),
    // Of a block that is asked only whether it is there, nothing in it is read:
    // no field of it has this path, so it is kept empty.
    ...[...(entry.present ?? []), ...fields(entry.lists, ["present"])].map((path) => `${path}.`),
  ];
  const object = SHIPPED.mappings.map((mapping) => heldObject(mapping, resource.type)).find(Boolean);
  if (object) {
    const held = [object.attr, object.given].flatMap((attr) => [...object.by, ...values].map((path) => `${attr}.${path}`));
    return { values: held, constants: [], named: [object.attr] };
  }
  return { values, constants: fields(entry.configLists, ["fields"]), named: entry.referenceAttrs ?? [] };
}

const below = (at, key) => (at === "" ? key : `${at}.${key}`);
/** Whether `path` is `at`, or within it. */
const isIn = (path, at) => `${path}.`.startsWith(`${at}.`);

/**
 * `node` with only what is at one of `paths` or on the way to one. A list adds
 * nothing to the path of its items: a list of rows and a single nested block,
 * which is rendered as a list of one, are both passed through. What is at a
 * path is kept whole, and so is a marker that stands for all below it.
 */
function onTheWay(node, paths, at = "") {
  if (paths.includes(at) || node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((item) => onTheWay(item, paths, at));
  return Object.fromEntries(Object.entries(node)
    .filter(([key]) => paths.some((path) => isIn(path, below(at, key))))
    .map(([key, value]) => [key, onTheWay(value, paths, below(at, key))]));
}

/** A block of the configuration, or an attribute's expression, with only what `read` says is read of it: `{}` of one that is only written. */
function configured(node, read, at = "") {
  if (Array.isArray(node)) return node.map((item) => configured(item, read, at));
  const isNamed = read.named.some((attr) => isIn(at, attr));
  if (Array.isArray(node.references)) return isNamed ? node : {};
  // A row's own name says which row a reference is in.
  if (Object.hasOwn(node, "constant_value")) return read.constants.includes(at) || (isNamed && at.endsWith(".name")) ? node : {};
  return Object.fromEntries(Object.entries(node)
    .map(([key, value]) => [key, configured(value, read, below(at, key))])
    .filter(([key, value]) => read.values.some((path) => isIn(path, below(at, key))) || says(value)));
}
const says = (value) => (Array.isArray(value) ? value.some(says) : Object.keys(value).length > 0);

/** `{ [key]: value }` of each pair whose value has anything in it. */
const thatSay = (pairs) => Object.fromEntries(pairs.filter(([, value]) => says(value)));
const mapped = (object, of) => Object.entries(object ?? {}).map(([name, value]) => [name, of(value, name)]);

/** What the importer reads of a plan's `configuration`, for `kept`: what is read of each resource, by its address. */
function configurationRead(configuration, kept) {
  // A resource is written once, however often its module is called and it is made.
  const asWritten = (calls, resource) => [...calls, resource].join("/");
  const made = [...kept].map(([address, read]) => ({ address, read, parts: partsOf(address) }));
  const readAt = new Map(made.map(({ read, parts }) => [asWritten(parts.calls.map(({ name }) => name), parts.written), read]));
  const resourcesRead = (module, calls) => ({
    ...module,
    resources: (module.resources ?? [])
      .filter((r) => r.mode !== "data" && readAt.has(asWritten(calls, r.address)))
      .map((r) => ({ ...r, expressions: configured(r.expressions, readAt.get(asWritten(calls, r.address))) })),
    module_calls: Object.fromEntries(mapped(module.module_calls, (call, name) => ({ ...call, module: resourcesRead(call.module, [...calls, name]) }))),
  });
  const root = resourcesRead(configuration.root_module, []);

  const followed = new Set();
  const read = configurationOf({ root_module: root }, followed);
  for (const { address } of made) read(address);

  const isFollowed = ([, expression]) => expression !== undefined && followed.has(expression);
  const followedIn = (expressions) => Object.fromEntries(Object.entries(expressions ?? {}).filter(isFollowed)
    .map(([name, { references }]) => [name, references ? { references } : {}]));
  const oneOfEach = ({ for_each_expression, count_expression }) => followedIn({ for_each_expression, count_expression });
  const moduleRead = (module) => ({
    resources: module.resources.map((r) => ({ address: r.address, type: r.type, name: r.name, expressions: r.expressions, ...oneOfEach(r) })),
    ...thatSay([
      ["variables", Object.fromEntries(Object.entries(module.variables ?? {}).filter(isFollowed).map(([name, variable]) => [name, Object.hasOwn(variable, "default") ? { default: null } : {}]))],
      ["outputs", Object.fromEntries(mapped(followedIn(Object.fromEntries(mapped(module.outputs, ({ expression }) => expression))), (expression) => ({ expression })))],
      ["module_calls", thatSay(mapped(module.module_calls, (call) => {
        const { resources, ...rest } = moduleRead(call.module);
        const inner = { ...(resources.length > 0 ? { resources } : {}), ...rest };
        return says(inner) ? { expressions: followedIn(call.expressions), ...oneOfEach(call), module: inner } : {};
      }))],
    ]),
  });
  return { root_module: moduleRead(root) };
}

/** `document`, a parsed plan or state, with only what the facts mappings read of it. */
export function trimmed(document) {
  const kept = new Map();
  const walk = (module, modes) => [
    ...(module.resources ?? []).flatMap((r) => {
      const read = modes.includes(r.mode) ? reads(r) : undefined;
      if (!read) return [];
      kept.set(r.address, read);
      return [{
        address: r.address, mode: r.mode, type: r.type, name: r.name, provider_name: r.provider_name,
        values: onTheWay(r.values, read.values),
        sensitive_values: onTheWay(r.sensitive_values, read.values),
      }];
    }),
    ...(module.child_modules ?? []).flatMap((child) => walk(child, modes)),
  ];
  const rooted = (resources) => ({ root_module: { resources } });
  // A state has no changes and no configuration.
  if (!document.planned_values) {
    return sortKeys({ format_version: document.format_version, values: rooted(walk(document.values.root_module, ["managed", "data"])) });
  }
  const resources = walk(document.planned_values.root_module, ["managed", "data"]);
  const lookups = walk(document.prior_state?.values?.root_module ?? {}, ["data"]);
  const changes = document.resource_changes
    .filter((c) => kept.has(c.address) && !Object.hasOwn(c, "deposed"))
    .map((c) => ({ address: c.address, mode: c.mode, type: c.type, name: c.name, change: { after_unknown: onTheWay(c.change.after_unknown, kept.get(c.address).values) } }));
  const ofItself = ["errored", "complete"].filter((key) => Object.hasOwn(document, key)).map((key) => [key, document[key]]);
  return sortKeys({
    format_version: document.format_version,
    ...Object.fromEntries(ofItself),
    planned_values: rooted(resources),
    ...(lookups.length > 0 ? { prior_state: { values: rooted(lookups) } } : {}),
    resource_changes: changes,
    configuration: configurationRead(document.configuration, kept),
  });
}

if (startedAsScript(import.meta)) {
  const [input, output, extra] = process.argv.slice(2);
  if (!input || !output || extra !== undefined) {
    console.error("usage: trim-plan-fixture.mjs <plan-or-state.show.json> <out.json>");
    process.exit(2);
  }
  writeFileSync(output, `${JSON.stringify(trimmed(JSON.parse(readFileSync(input, "utf8"))), null, 2)}\n`);
  console.log(`wrote ${output}`);
}
