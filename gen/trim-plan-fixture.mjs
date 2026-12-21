#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Trim a `terraform show -json` PLAN down to what the facts mappings read
// (ADR-0073), so a real public plan can be committed as a fixture without the
// rest of the document. Keeps:
//   - format_version;
//   - planned_values resources of MAPPED types, with only their mapped
//     attributes (a list row's fields, lists of strings and maps) and the
//     matching sensitive_values entries;
//   - resource_changes for those addresses, with only `change.after_unknown`,
//     reduced to the same attributes: it says which of them the plan knows
//     only after apply, and the importer refuses a plan without it (ADR-0073,
//     amendment of 2026-12-04). A deposed object's change is not read, and is
//     not kept;
//   - configuration.root_module.resources for those addresses, with
//     expressions reduced to { references } for the type's referenceAttrs,
//     the constants of the fields it reads from the configuration, and, for
//     each path it reads from the planned values, the blocks on the way to it
//     and whether the attribute is written there (as `{}`, or
//     `{ references }`): a value the plan knows only after apply is read as
//     not set only where the configuration does not write it.
// Everything else is dropped. Output has sorted keys, so it is deterministic.
//
// `--whole` keeps planned_values and the root module's configuration whole,
// for a mapping whose plans this trimmer's path walk does not follow
// (Kubernetes: a single nested block is a list of one there). It drops the
// provider configuration and everything outside these, and keeps of each
// change only `after_unknown`, as the trim does.
//
//   node gen/trim-plan-fixture.mjs [--whole] <plan.show.json> <out.json>

import { readFileSync, writeFileSync } from "node:fs";

import { expandMapping } from "../cli/lib/facts/mapping.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const FACTS = new URL("../cli/lib/facts/mappings/", import.meta.url);
// The Kubernetes mapping is not here: its plans render single nested blocks as
// lists of one, which this trimmer's path walk does not follow. Its fixture
// is kept whole (`--whole`).
const MAPPINGS = ["cloudflare.json", "google.json"].map((f) => expandMapping(JSON.parse(readFileSync(new URL(f, FACTS), "utf8"))));
const own = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined);
const entryOf = (type) => MAPPINGS.map((m) => own(m.types, type)).find(Boolean);

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  }
  return value;
}

// A single nested block is rendered as a list of one. A scalar path reads
// through it, and is written back in the same shape, so the trimmed document
// is still what the tool renders.
const single = (o) => (Array.isArray(o) ? (o.length === 1 ? o[0] : undefined) : o);
const getPath = (obj, path) => path.split(".").reduce((o, k) => {
  const at = single(o);
  return at && typeof at === "object" ? at[k] : undefined;
}, obj);
function setPath(obj, path, value, source) {
  const parts = path.split(".");
  const last = parts.pop();
  let level = obj;
  let from = source;
  for (const part of parts) {
    from = single(from)?.[part];
    if (Array.isArray(from)) {
      level[part] ??= [{}];
      level = level[part][0];
    } else {
      level = level[part] ??= {};
    }
  }
  level[last] = value;
}
const pick = (row, keys) =>
  row && typeof row === "object" && !Array.isArray(row)
    ? Object.fromEntries(keys.filter((k) => Object.hasOwn(row, k)).map((k) => [k, row[k]]))
    : row;

/** Copy only the mapped scalar paths and list rows from `source`, in the same shape. */
function reduce(source, entry) {
  const out = {};
  // Lists may nest (a block inside a block), so every mapped list's fields are
  // gathered per path first, and the structure is then copied down to them.
  const keep = new Map();
  for (const list of entry.lists ?? []) {
    keep.set(list.path, [...(keep.get(list.path) ?? []), ...(list.read ?? []), ...(list.strings ?? []), ...(list.maps ?? [])]);
  }
  for (const top of new Set([...keep.keys()].map((path) => path.split(".")[0]))) {
    const copied = copyLists(source[top], top, keep);
    if (copied !== undefined) out[top] = copied;
  }
  // Scalars after the lists: a scalar inside a block a list also passes
  // through (`template.service_account` beside `template.containers`) is set
  // into the block already copied, not replaced by it.
  for (const path of [entry.name, ...(entry.read ?? []), ...(entry.ids ?? [])].filter(Boolean)) {
    const v = getPath(source, path);
    if (v !== undefined && (typeof v !== "object" || v === null)) setPath(out, path, v, source);
  }
  // A list of strings, a map, and an attribute read only for whether it is
  // there are each read whole, so each is kept whole.
  for (const path of [...(entry.strings ?? []), ...(entry.maps ?? []), ...(entry.present ?? [])]) {
    const v = getPath(source, path);
    if (v !== undefined) setPath(out, path, v, source);
  }
  return out;
}

/** Copy `value` at `path`, keeping only mapped list fields and the containers that lead to them. */
function copyLists(value, path, keep) {
  if (value === undefined) return undefined;
  // A marker such as `true` (a whole list is sensitive) is not a container: keep it as it is.
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => copyLists(item, path, keep));
  const out = keep.has(path) ? pick(value, keep.get(path)) : {};
  for (const next of keep.keys()) {
    if (!next.startsWith(`${path}.`)) continue;
    const key = next.slice(path.length + 1).split(".")[0];
    if (Object.hasOwn(out, key) && keep.has(`${path}.${key}`) === false) continue;
    const copied = copyLists(value[key], `${path}.${key}`, keep);
    if (copied !== undefined) out[key] = copied;
  }
  return out;
}

/** An expression reduced to what the importer reads: `references`, and the constant `name` of a row. */
function trimExpression(expression) {
  if (Array.isArray(expression)) return expression.map(trimExpression);
  if (!expression || typeof expression !== "object") return undefined;
  if (Array.isArray(expression.references)) return { references: expression.references };
  const out = {};
  for (const [key, value] of Object.entries(expression)) {
    if (key === "name" && typeof value?.constant_value === "string") out.name = { constant_value: value.constant_value };
    else if (key !== "constant_value") {
      const inner = trimExpression(value);
      if (inner !== undefined && (Array.isArray(inner) ? inner.length : Object.keys(inner).length)) out[key] = inner;
    }
  }
  return out;
}

/** Copy the constants of a configured list's mapped fields into the trimmed expressions. */
function keepConfigured(source, target, list) {
  const walk = (from, to, segments) => {
    if (!Array.isArray(from) || !Array.isArray(to)) return;
    from.forEach((node, i) => {
      if (!node || typeof node !== "object" || !to[i]) return;
      if (segments.length === 0) {
        for (const field of list.fields) {
          const parts = field.split(".");
          let a = node;
          let b = to[i];
          for (const part of parts.slice(0, -1)) {
            a = Array.isArray(a?.[part]) ? a[part][0] : undefined;
            if (!a) break;
            b[part] = Array.isArray(b[part]) && b[part][0] ? b[part] : [{}];
            b = b[part][0];
          }
          const leaf = a?.[parts.at(-1)];
          if (leaf && Object.hasOwn(leaf, "constant_value") && ["string", "number", "boolean"].includes(typeof leaf.constant_value)) {
            b[parts.at(-1)] = { constant_value: leaf.constant_value };
          }
        }
        return;
      }
      walk(node[segments[0]], to[i][segments[0]], segments.slice(1));
    });
  };
  const [top, ...rest] = list.path.split(".");
  walk(source?.[top], target[top], rest);
}

/**
 * What the configuration says about one path the importer reads: the blocks
 * on the way to it, element for element, and whether the attribute is written
 * there. No value is kept: an attribute written is `{}`, or `{ references }`
 * when it names something. A path through anything but a block stops there.
 */
function written(node, segments) {
  if (segments.length === 0) return writtenLeaf(node);
  if (Array.isArray(node)) return node.map((item) => written(item, segments));
  if (!node || typeof node !== "object") return undefined;
  const [head, ...rest] = segments;
  return Object.hasOwn(node, head) ? { [head]: written(node[head], rest) } : {};
}
const writtenLeaf = (expression) => {
  if (Array.isArray(expression)) return expression.map(writtenLeaf);
  if (expression && typeof expression === "object" && Array.isArray(expression.references)) return { references: expression.references };
  return {};
};

/** Two reductions of one configuration, as one: lists item for item, objects key for key. */
function merge(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (Array.isArray(a) && Array.isArray(b)) return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => merge(a[i], b[i]));
  const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (isObject(a) && isObject(b)) {
    const out = { ...a };
    for (const [key, value] of Object.entries(b)) out[key] = merge(a[key], value);
    return out;
  }
  return b;
}

/** Every path the importer reads from the planned values of a resource of `entry`'s type, and from its configuration's lists. */
function readPaths(entry) {
  const paths = [entry.name, ...(entry.read ?? []), ...(entry.ids ?? []), ...(entry.strings ?? []), ...(entry.maps ?? [])].filter(Boolean);
  for (const list of [...(entry.lists ?? []), ...(entry.configLists ?? [])]) {
    paths.push(list.path);
    for (const field of [...(list.read ?? []), ...(list.strings ?? []), ...(list.maps ?? []), ...(list.fields ?? [])]) paths.push(`${list.path}.${field}`);
  }
  return paths;
}

/**
 * Each managed resource change for an address in `kept`, with only what the
 * importer reads of it: its address, and `after_unknown`, which `reduceUnknown`
 * reduces when it is an object (`true` marks the whole value unknown). A
 * deposed object's change is not read, and is not kept.
 */
function changesOf(plan, kept, reduceUnknown) {
  return (plan.resource_changes ?? [])
    .filter((c) => c?.mode === "managed" && kept.has(c.address) && !Object.hasOwn(c, "deposed"))
    .map((c) => {
      const unknown = c.change?.after_unknown;
      const isObject = unknown !== null && typeof unknown === "object" && !Array.isArray(unknown);
      return { address: c.address, mode: c.mode, type: c.type, name: c.name, change: { after_unknown: isObject ? reduceUnknown(unknown, c.type) : unknown } };
    });
}

/** The plan with its planned values and root module's configuration whole (`--whole`). */
export function wholePlan(plan) {
  const kept = new Set();
  const walk = (module) => {
    for (const r of module.resources ?? []) if (r?.mode === "managed") kept.add(r.address);
    for (const child of module.child_modules ?? []) walk(child);
  };
  walk(plan.planned_values?.root_module ?? {});
  return sortKeys({
    format_version: plan.format_version,
    planned_values: plan.planned_values,
    resource_changes: changesOf(plan, kept, (unknown) => unknown),
    configuration: { root_module: plan.configuration?.root_module ?? {} },
  });
}

export function trimPlan(plan) {
  const kept = new Set();
  const planned = [];
  const walk = (module) => {
    for (const r of module.resources ?? []) {
      const entry = r?.mode === "managed" ? entryOf(r.type) : undefined;
      if (!entry) continue;
      kept.add(r.address);
      planned.push({
        address: r.address, mode: r.mode, type: r.type, name: r.name, provider_name: r.provider_name,
        values: reduce(r.values ?? {}, entry),
        sensitive_values: reduce(r.sensitive_values ?? {}, entry),
      });
    }
    for (const child of module.child_modules ?? []) walk(child);
  };
  walk(plan.planned_values?.root_module ?? {});
  const changes = changesOf(plan, kept, (unknown, type) => reduce(unknown, entryOf(type)));
  const configuration = (plan.configuration?.root_module?.resources ?? [])
    .filter((r) => kept.has(r.address))
    .map((r) => {
      const entry = entryOf(r.type);
      let expressions = {};
      for (const path of readPaths(entry)) expressions = merge(expressions, written(r.expressions ?? {}, path.split(".")));
      for (const attr of entry.referenceAttrs ?? []) {
        const trimmed = trimExpression(r.expressions?.[attr]);
        if (trimmed !== undefined && (Array.isArray(trimmed) ? trimmed.length : Object.keys(trimmed).length)) expressions[attr] = merge(expressions[attr], trimmed);
      }
      // The fields the mapping reads from the configuration keep their constants.
      for (const list of entry.configLists ?? []) keepConfigured(r.expressions, expressions, list);
      return { address: r.address, type: r.type, name: r.name, expressions };
    });
  return sortKeys({
    format_version: plan.format_version,
    planned_values: { root_module: { resources: planned } },
    resource_changes: changes,
    configuration: { root_module: { resources: configuration } },
  });
}

if (startedAsScript(import.meta)) {
  const args = process.argv.slice(2);
  const whole = args[0] === "--whole";
  const [input, output, extra] = whole ? args.slice(1) : args;
  if (!input || !output || extra !== undefined) {
    console.error("usage: trim-plan-fixture.mjs [--whole] <plan.show.json> <out.json>");
    process.exit(2);
  }
  const plan = JSON.parse(readFileSync(input, "utf8"));
  writeFileSync(output, `${JSON.stringify(whole ? wholePlan(plan) : trimPlan(plan), null, 2)}\n`);
  console.log(`wrote ${output}`);
}
