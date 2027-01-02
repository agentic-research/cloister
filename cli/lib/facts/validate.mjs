// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Validate a facts mapping against the published spec it claims to follow
// (ADR-0073 §3). The attribute set is data; the spec is what keeps that data
// honest: a typo'd attribute, a secret, or a non-scalar cannot be mapped.

import { isRecord, ownMember } from "../../../src/wire/json-object.ts";
import { validateAppProtocol } from "../app-protocol.mjs";
import { FORWARDED_KINDS } from "../cluster/connections.mjs";
import { objectKind } from "./mapping.mjs";

const SCALARS = new Set(["string", "number", "bool"]);

/**
 * The nesting mode of each level of every list an entry reads, as the spec it
 * was validated against states it: "list" keeps the order the configuration
 * wrote, "set" keeps one of its own. Recorded here, where the spec is at hand,
 * and read by the importer, which pairs a row of the configuration with a row
 * of the plan only where the order is the same in both (ADR-0073, amendment
 * of 2026-12-04).
 */
const NESTING = new WeakMap();
function recordNesting(entry, path, attributes) {
  const modes = [];
  let level = attributes;
  for (const segment of path.split(".")) {
    const at = level?.[segment];
    modes.push(typeof at?.nesting_mode === "string" ? at.nesting_mode : "");
    level = at?.attributes;
  }
  if (!NESTING.has(entry)) NESTING.set(entry, new Map());
  NESTING.get(entry).set(path, Object.freeze(modes));
}

/** The nesting mode of each level of the list `path` an entry reads, or [] when it was not recorded. */
export const nestingOf = (entry, path) => NESTING.get(entry)?.get(path) ?? [];

/**
 * The attributes within one: a nested attribute's or a block's, or those of the
 * object that the provider types one attribute as, or as a list of (what a
 * first-version Cloud Run service says of itself, its `status`).
 */
function attributesWithin({ attributes, type, sensitive }) {
  const object = type?.[0] === "object" ? type : type?.[0] === "list" && type[1]?.[0] === "object" ? type[1] : undefined;
  return attributes ?? (object && Object.fromEntries(Object.entries(object[1]).map(([name, of]) => [name, { type: of, sensitive }])));
}

/** Walk a dotted attribute path through a spec attribute map; returns the leaf entry. */
function lookup(attributes, path, label) {
  let level = attributes;
  let entry;
  const segments = path.split(".");
  for (const [i, segment] of segments.entries()) {
    entry = level?.[segment];
    if (!entry) throw new Error(`mapping: unknown attribute "${label}${path}" (not in the published schema)`);
    if (entry.sensitive) throw new Error(`mapping: sensitive attribute "${label}${path}" cannot be mapped`);
    if (i < segments.length - 1) {
      level = attributesWithin(entry);
      if (!level) throw new Error(`mapping: "${label}${path}" is not a nested attribute`);
    }
  }
  return entry;
}

function scalar(attributes, path, label) {
  const entry = lookup(attributes, path, label);
  if (!SCALARS.has(entry.type)) {
    throw new Error(`mapping: attribute "${label}${path}" is not a scalar (string, number, bool)`);
  }
  return entry;
}

function block(attributes, path, label) {
  if (!lookup(attributes, path, label).attributes) throw new Error(`mapping: "${label}${path}" is not a block, so its presence is not what can be read`);
}

/**
 * Throws by name on the first violation.
 *
 * `objectSpecs` are the projections of the published schemas of the objects a
 * resource holds whole (a mapping's `objects`; ADR-0073, amendment of
 * 2026-11-23). A type that reads such an object is checked against it, and
 * the declaration itself against the provider's schema: the attribute that
 * holds the object, and the one that has it as the provider gives it to that
 * API, must each be one the provider leaves untyped.
 */
export function validateMapping(mapping, spec, objectSpecs = []) {
  // One projection or several (Kubernetes' own kinds, a CRD's): a kind must be in exactly one.
  const specs = Array.isArray(objectSpecs) ? objectSpecs : [objectSpecs];
  const resources = spec?.resources ?? {};
  const objects = mapping.objects ?? {};
  if (!isRecord(objects)) throw new Error("mapping: \"objects\" must be a table");
  for (const [type, object] of Object.entries(objects)) {
    const where = `objects.${type}`;
    if (!isRecord(object)) throw new Error(`mapping: ${where} must be a table`);
    onlyKeys(object, ["attr", "given", "by"], where);
    if (!isText(object.attr) || object.attr.includes(".")) throw new Error(`mapping: ${where} needs an "attr": the attribute that holds the object`);
    if (!isText(object.given) || object.given.includes(".") || object.given === object.attr) {
      throw new Error(`mapping: ${where} needs a "given": another attribute, which has the object as the provider gives it to its API`);
    }
    if (!Array.isArray(object.by) || object.by.length === 0 || !object.by.every((f) => isText(f) && !/[\s.]/.test(f)) || new Set(object.by).size !== object.by.length) {
      throw new Error(`mapping: ${where} "by" must list the object's fields that say what it is, each once`);
    }
    if (Object.hasOwn(mapping.types ?? {}, type)) throw new Error(`mapping: ${type} is read as the objects it holds, and cannot also be a type`);
    if (!resources[type]) throw new Error(`mapping: unknown resource type "${type}" (${where}, not in the provider spec)`);
    for (const attr of [object.attr, object.given]) {
      const held = lookup(resources[type].attributes, attr, `${type}.`);
      if (held.type !== "dynamic") throw new Error(`mapping: ${type}.${attr} is typed by the provider; map its paths, not an object`);
    }
  }
  const attrsOf = (type, where) => {
    const held = objectKind(mapping, type);
    if (held) {
      if (!held.object) throw new Error(`mapping: type "${type}" names "${held.resourceType}", which the mapping does not declare under "objects"`);
      if (held.values.length !== held.object.by.length || held.values.some((v) => v === "")) {
        throw new Error(`mapping: type "${type}" must name ${held.resourceType} and its ${held.object.by.join(" and ")}, one space apart`);
      }
      const found = specs.filter((s) => Object.hasOwn(s?.objects ?? {}, held.kind));
      if (found.length === 0) {
        throw new Error(`mapping: type "${type}" reads a kind, ${held.kind}, that no object spec defines (${specs.map((s) => s?.api).join(", ") || "none given"})`);
      }
      if (found.length > 1) throw new Error(`mapping: kind ${held.kind} is defined by more than one object spec (${found.map((s) => s.api).join(", ")})`);
      return found[0].objects[held.kind].attributes;
    }
    if (!resources[type]) throw new Error(`mapping: unknown resource type "${type}" (${where})`);
    return resources[type].attributes;
  };
  // A key the format does not define is refused, at every level: a mistyped
  // `lists` would otherwise read nothing, and say nothing.
  onlyKeys(mapping, ["provider", "types", "objects", "bindingRelations"], "the mapping");
  for (const [type, entry] of Object.entries(mapping.types ?? {})) {
    if (!isRecord(entry)) throw new Error(`mapping: ${type} must be a table`);
    onlyKeys(entry, ENTRY_KEYS, type);
    const attributes = attrsOf(type, "not in the provider spec");
    const held = objectKind(mapping, type);
    const here = `${type}.`;
    if (entry.name !== undefined) scalar(attributes, entry.name, here);
    for (const path of [...(entry.read ?? []), ...(entry.ids ?? [])]) scalar(attributes, path, here);
    // A reference attribute only has to exist (and not be sensitive): it is
    // whatever the configuration wires into it, and only its references are read.
    // An object held whole is one expression in the configuration. Where in
    // it a reference sits, and which row a value came from, is not written,
    // so neither its references nor its rows are read from there.
    if (held) {
      if (entry.referenceAttrs !== undefined) {
        throw new Error(`mapping: ${here}referenceAttrs: an object held whole is one expression, and where a reference sits in it is not written`);
      }
      if (entry.configLists !== undefined) {
        throw new Error(`mapping: ${here}configLists: an object held whole has no rows in the configuration; read its rows with "lists"`);
      }
    } else {
      for (const path of entry.referenceAttrs ?? []) lookup(attributes, path, `${here}referenceAttrs.`);
    }
    // A configured list is read from the plan's configuration: the same
    // block, as the source wrote it. Every field must be a scalar the
    // provider does not mark sensitive, so a constant copied from it is one
    // the provider itself treats as public.
    for (const list of entry.configLists ?? []) {
      if (!isRecord(list) || !isText(list.path) || !Array.isArray(list.fields) || list.fields.length === 0) {
        throw new Error(`mapping: ${here}configLists needs a "path" and a non-empty "fields" list`);
      }
      onlyKeys(list, ["path", "fields"], `${here}configLists`);
      const nested = lookup(attributes, list.path, here);
      if (!nested.attributes) throw new Error(`mapping: configured list "${here}${list.path}" is not a nested attribute`);
      for (const field of list.fields) scalar(nested.attributes, field, `${here}${list.path}.`);
    }
    for (const list of entry.lists ?? []) {
      const nested = lookup(attributes, list.path, here);
      if (!nested.attributes) throw new Error(`mapping: list "${here}${list.path}" is not a nested attribute`);
      recordNesting(entry, list.path, attributes);
      // Each names attributes of a row by path, so a bare string is not
      // read as the list of its letters.
      for (const field of ["read", "strings", "maps", "present"]) {
        if (list[field] !== undefined && !(Array.isArray(list[field]) && list[field].every(isText))) {
          throw new Error(`mapping: list "${here}${list.path}" ${field} must be a list of attribute paths`);
        }
      }
      for (const path of list.read ?? []) scalar(nested.attributes, path, `${here}${list.path}.`);
      for (const path of list.present ?? []) block(nested.attributes, path, `${here}${list.path}.`);
      // `strings` names attributes of a row that are themselves lists of
      // strings (a container's `args`), read whole.
      for (const path of list.strings ?? []) {
        const leaf = lookup(nested.attributes, path, `${here}${list.path}.`);
        const [collection, element] = Array.isArray(leaf.type) ? leaf.type : [];
        if (!["list", "set"].includes(collection) || element !== "string") {
          throw new Error(`mapping: "${here}${list.path}.${path}" is not a list of strings`);
        }
      }
      // `maps` names maps on each row (a container's resource limits), read
      // whole as an entry's map is. A Kubernetes quantity is a string or a
      // number (`dynamic`): a value that is not a string is kept as it is,
      // and what reads it says whether it can be read exactly.
      for (const path of list.maps ?? []) {
        const leaf = lookup(nested.attributes, path, `${here}${list.path}.`);
        const [collection, element] = Array.isArray(leaf.type) ? leaf.type : [];
        if (collection !== "map" || !["string", "dynamic"].includes(element)) {
          throw new Error(`mapping: "${here}${list.path}.${path}" is not a map of strings or of quantities`);
        }
      }
    }
    // `strings`: an attribute that is a list of strings (an IAM binding's
    // members), read whole or not at all, as a list row's `strings` is.
    for (const path of entry.strings ?? []) {
      const leaf = lookup(attributes, path, here);
      const [collection, element] = Array.isArray(leaf.type) ? leaf.type : [];
      if (!["list", "set"].includes(collection) || element !== "string") throw new Error(`mapping: "${here}${path}" is not a list of strings`);
    }
    // `present`: a block whose being there is what is read (an IAM grant's
    // condition, or what a variable's value is taken from). Its fields need not
    // be known for it to count.
    for (const path of entry.present ?? []) block(attributes, path, here);
    // A map read whole: it must be a map of strings the provider does not
    // mark sensitive. Nothing else can be read as a set of pairs.
    for (const path of entry.maps ?? []) {
      const leaf = lookup(attributes, path, here);
      const [collection, element] = Array.isArray(leaf.type) ? leaf.type : [];
      if (collection !== "map" || element !== "string") throw new Error(`mapping: "${here}${path}" is not a map of strings`);
    }
    for (const rel of entry.relations ?? []) {
      scalar(attributes, rel.attr, here);
      checkTarget(rel, attrsOf, `${here}${rel.attr}`);
      checkScope(rel, attributes, attrsOf(rel.toType, "relation target"), `${here}${rel.attr}`);
    }
    // After the paths are checked, so a path that is not a value is refused as that.
    checkListKeys(type, entry);
    checkReport(type, entry, mapping.types, attributes);
  }
  const bindingList = mapping.types?.cloudflare_workers_script?.lists?.find((l) => l.path === "bindings");
  const bindingAttrs = bindingList && resources.cloudflare_workers_script?.attributes.bindings?.attributes;
  for (const [bindingType, relations] of Object.entries(mapping.bindingRelations ?? {})) {
    for (const rel of relations) {
      if (bindingAttrs) scalar(bindingAttrs, rel.attr, `binding(${bindingType}).`);
      checkTarget(rel, attrsOf, `binding(${bindingType}).${rel.attr}`);
    }
  }
}

/**
 * `scope` attributes are compared on BOTH resources, so each must be a
 * non-sensitive scalar on both types, or the join would compare against
 * something the mapping never reads. `stripPrefix` is one literal string.
 */
function checkScope(rel, attributes, targetAttributes, from) {
  if (rel.scope !== undefined) {
    if (!Array.isArray(rel.scope) || rel.scope.length === 0) throw new Error(`mapping: relation ${from} "scope" must be a non-empty list of attributes`);
    for (const attr of rel.scope) {
      if (typeof attr !== "string") throw new Error(`mapping: relation ${from} "scope" must be a non-empty list of attributes`);
      scalar(attributes, attr, `${from} scope `);
      scalar(targetAttributes, attr, `${rel.toType} scope `);
    }
  }
  if (rel.stripPrefix !== undefined && (typeof rel.stripPrefix !== "string" || rel.stripPrefix === "")) {
    throw new Error(`mapping: relation ${from} "stripPrefix" must be a non-empty string`);
  }
}

/** Every key a mapping entry may have, once `like` is resolved. */
const ENTRY_KEYS = ["name", "read", "ids", "strings", "present", "referenceAttrs", "maps", "lists", "configLists", "relations", "report", "access", "project", "lookedUp"];

/** Keys a fact's attrs already hold, which a list read under its own name would overwrite. */
const RESERVED_ATTRS = new Set(["ids", "maps", "present", "references", "referenceSites", "configured", "takenFrom", "withheld"]);

/**
 * A list is kept in a fact's attrs under the last segment of its path, and
 * what of it was withheld under that key in `withheld.lists`. Two lists under
 * one key, a key the attrs already use, or a key a read or strings path also
 * writes would overwrite each other. Each is refused by name.
 */
function checkListKeys(type, entry) {
  const keys = new Map();
  for (const list of entry.lists ?? []) {
    if (!isRecord(list) || !isText(list.path)) throw new Error(`mapping: ${type} lists needs a "path" on every list`);
    onlyKeys(list, ["path", "read", "strings", "maps", "present"], `${type} lists`);
    const key = list.path.split(".").pop();
    if (keys.has(key)) throw new Error(`mapping: ${type} lists "${keys.get(key)}" and "${list.path}" would both be kept as "${key}"`);
    if (RESERVED_ATTRS.has(key)) throw new Error(`mapping: ${type} list "${list.path}" would be kept as "${key}", which a fact already uses`);
    for (const paths of ["read", "strings"]) {
      if ((entry[paths] ?? []).includes(key)) throw new Error(`mapping: ${type} list "${list.path}" would be kept as "${key}", which its "${paths}" list also writes`);
    }
    keys.set(key, list.path);
  }
}
const isText = (v) => typeof v === "string" && v !== "";
function onlyKeys(table, allowed, where) {
  for (const key of Object.keys(table)) {
    if (!allowed.includes(key)) throw new Error(`mapping: ${where} has unknown key "${key}"`);
  }
}

/**
 * `report` and `access` say how a type appears in the inspect report, and
 * `project` and `lookedUp` what the report takes from it of others. They may only name
 * attributes the entry already lists under `read`, which the checks above hold
 * to the provider spec: the report cannot show, or decide on, anything the
 * importer was not allowed to read.
 */
function checkReport(type, entry, types = {}, attributes = {}) {
  const read = entry.read ?? [];
  // `project`: this resource is a project of Google's, whose ID is the name the
  // entry reads. It says where its number is (google-projects.mjs).
  if (entry.project !== undefined) {
    if (!isRecord(entry.project)) throw new Error(`mapping: ${type}.project must be a table`);
    onlyKeys(entry.project, ["number"], `${type}.project`);
    if (!isText(entry.name)) throw new Error(`mapping: ${type}.project is for an entry that reads a "name", which is the project's ID`);
    if (!read.includes(entry.project.number)) throw new Error(`mapping: ${type}.project number "${entry.project.number}" is not in its "read" list`);
  }
  // `lookedUp`: this resource is a service on Cloud Run that another
  // configuration makes. It is no workload of these inputs, so it has no
  // report. What the rules for one that is made are about, this entry reads.
  if (entry.lookedUp !== undefined) {
    if (!isRecord(entry.lookedUp)) throw new Error(`mapping: ${type}.lookedUp must be a table`);
    onlyKeys(entry.lookedUp, ["address", "cloudRun", "exposure"], `${type}.lookedUp`);
    if (!isText(entry.name) || entry.report !== undefined) throw new Error(`mapping: ${type}.lookedUp is for an entry that reads a "name" and has no "report"`);
    const { address, cloudRun, exposure } = entry.lookedUp;
    const taken = [
      ...[].concat(address).map((attr) => [attr, "read", "strings"]), [cloudRun.project, "ids"], [cloudRun.region, "read"],
      [exposure.attr, exposure.key === undefined ? "read" : "maps"],
    ];
    for (const [attr, ...lists] of taken) {
      if (!lists.some((list) => (entry[list] ?? []).includes(attr))) throw new Error(`mapping: ${type}.lookedUp takes "${attr}", which is not in its "${lists.join('" or "')}" list`);
    }
  }
  if (entry.report !== undefined) {
    const { report } = entry;
    if (!isRecord(report) || !isText(report.section) || !Array.isArray(report.show)) {
      throw new Error(`mapping: ${type}.report needs a "section" title and a "show" list`);
    }
    onlyKeys(report, ["section", "show", "address", "hosts", "standsFor", "dialled", "dials", "references", "bundle", "unchecked", "cloudSql", "cloudRun"], `${type}.report`);
    // `dialled`: false of a resource nothing answers at, as a namespace. A
    // reference to any other resource of a report is a dial to it.
    if (report.dialled !== undefined && report.dialled !== false) {
      throw new Error(`mapping: ${type}.report dialled may be false alone: a resource is dialled unless its entry says it is not`);
    }
    // `unchecked`: a setting that turns an access check off (Cloud Run's
    // invoker_iam_disabled). When it is true, the label is granted to anyone
    // the network lets through. It must be a bool the entry reads, and the
    // label one an access type gives this type.
    if (report.unchecked !== undefined) {
      const { unchecked } = report;
      const where = `${type}.report unchecked`;
      if (!isRecord(unchecked)) throw new Error(`mapping: ${where} must be a table`);
      onlyKeys(unchecked, ["attr", "label"], where);
      if (!read.includes(unchecked.attr) || lookup(attributes, unchecked.attr, `${type}.`).type !== "bool") {
        throw new Error(`mapping: ${where} needs an "attr" that is a bool in the entry's "read" list`);
      }
      const labels = Object.values(types).filter((e) => e.access && (e.relations ?? []).some((r) => r.toType === type)).flatMap((e) => Object.values(e.access.roles));
      if (!labels.includes(unchecked.label)) throw new Error(`mapping: ${where} label "${unchecked.label}" is not one an access type gives ${type}`);
    }
    // `cloudSql`: this resource is a database Cloud SQL runs, whose ID is the
    // name the entry reads (ADR-0069 §1, amendment of 2027-01-01). It says
    // where the rest of its connection name is, and its version, and what each
    // engine speaks by what its version starts with. `private` is the address
    // it has in a network alone.
    if (report.cloudSql !== undefined) {
      const { cloudSql } = report;
      const where = `${type}.report cloudSql`;
      if (!isRecord(cloudSql)) throw new Error(`mapping: ${where} must be a table`);
      onlyKeys(cloudSql, ["project", "region", "version", "engines", "private"], where);
      if (!(entry.ids ?? []).includes(cloudSql.project)) throw new Error(`mapping: ${where} project "${cloudSql.project}" is not in its "ids" list`);
      for (const key of ["region", "version"]) {
        if (!read.includes(cloudSql[key])) throw new Error(`mapping: ${where} ${key} "${cloudSql[key]}" is not in its "read" list`);
      }
      if (cloudSql.private !== undefined && ![].concat(report.address).includes(cloudSql.private)) throw new Error(`mapping: ${where} private "${cloudSql.private}" is not one of its "address"`);
      if (!isRecord(cloudSql.engines) || Object.keys(cloudSql.engines).length === 0) throw new Error(`mapping: ${where} needs a non-empty "engines" table`);
      for (const [engine, speaks] of Object.entries(cloudSql.engines)) {
        if (!isRecord(speaks)) throw new Error(`mapping: ${where} engine "${engine}" must be a table`);
        onlyKeys(speaks, ["appProtocol", "port"], `${where} engine "${engine}"`);
        const problem = validateAppProtocol(speaks.appProtocol);
        if (problem) throw new Error(`mapping: ${where} engine "${engine}" appProtocol ${problem}`);
        if (!Number.isInteger(speaks.port) || speaks.port < 1 || speaks.port > 65535) throw new Error(`mapping: ${where} engine "${engine}" port must be 1-65535`);
      }
    }
    // `cloudRun`: this resource is a service Cloud Run runs, whose name is the
    // one the entry reads. It says where its project and its region are, which
    // an address of it that can be predicted is made of (cloud-run.mjs).
    if (report.cloudRun !== undefined) {
      const { cloudRun } = report;
      const where = `${type}.report cloudRun`;
      if (!isRecord(cloudRun)) throw new Error(`mapping: ${where} must be a table`);
      onlyKeys(cloudRun, ["project", "region"], where);
      if (!(entry.ids ?? []).includes(cloudRun.project)) throw new Error(`mapping: ${where} project "${cloudRun.project}" is not in its "ids" list`);
      if (!read.includes(cloudRun.region)) throw new Error(`mapping: ${where} region "${cloudRun.region}" is not in its "read" list`);
    }
    // `hosts`: names this resource answers to that are built from what it
    // reads. Every `{attribute}` must be one the entry reads, or `{name}`.
    if (report.hosts !== undefined) {
      if (!Array.isArray(report.hosts) || report.hosts.length === 0 || !report.hosts.every(isText)) {
        throw new Error(`mapping: ${type}.report hosts must be a non-empty list of templates`);
      }
      for (const template of report.hosts) {
        const keys = [...template.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
        if (keys.length === 0) throw new Error(`mapping: ${type}.report hosts "${template}" names no attribute: a fixed host is not a resource's address`);
        for (const key of keys) {
          if (key !== "name" && !read.includes(key)) throw new Error(`mapping: ${type}.report hosts uses "{${key}}", which is not in its "read" list`);
        }
        if (/[{}]/.test(template.replace(/\{[^{}]*\}/g, ""))) throw new Error(`mapping: ${type}.report hosts "${template}" has an unclosed brace`);
      }
    }
    // `standsFor`: this resource is an address for another one, found by a
    // selector map here matching a label map there. Both maps must be read,
    // and the scope attributes must be read on both sides.
    if (report.standsFor !== undefined) {
      const rule = report.standsFor;
      const where = `${type}.report standsFor`;
      if (!isRecord(rule)) throw new Error(`mapping: ${where} must be a table`);
      onlyKeys(rule, ["selector", "labels", "toTypes", "scope"], where);
      if (!isText(rule.selector) || !(entry.maps ?? []).includes(rule.selector)) throw new Error(`mapping: ${where} selector must be one of the entry's "maps"`);
      if (!Array.isArray(rule.toTypes) || rule.toTypes.length === 0) throw new Error(`mapping: ${where} needs a non-empty "toTypes" list`);
      if (!Array.isArray(rule.scope) || !rule.scope.every(isText)) throw new Error(`mapping: ${where} "scope" must be a list of attributes`);
      for (const attr of rule.scope) if (!read.includes(attr)) throw new Error(`mapping: ${where} scope "${attr}" is not in its "read" list`);
      for (const toType of rule.toTypes) {
        const target = ownMember(types, toType);
        if (!target) throw new Error(`mapping: ${where} names "${toType}", which this mapping does not describe`);
        if (!isText(rule.labels) || !(target.maps ?? []).includes(rule.labels)) throw new Error(`mapping: ${where} labels "${rule.labels}" is not one of ${toType}'s "maps"`);
        for (const attr of rule.scope) if (!(target.read ?? []).includes(attr)) throw new Error(`mapping: ${where} scope "${attr}" is not read by ${toType}`);
      }
    }
    for (const attr of report.show) {
      if (!read.includes(attr)) throw new Error(`mapping: ${type}.report shows "${attr}", which is not in its "read" list`);
    }
    // `address`: what the resource is dialled at. One attribute it reads, or
    // several (a URL, and every URL it answers on), each in its "read" list or
    // a list of strings in its "strings" list.
    const addresses = report.address === undefined ? [] : Array.isArray(report.address) ? report.address : [report.address];
    if (report.address !== undefined && (addresses.length === 0 || addresses.some((a) => !read.includes(a) && !(entry.strings ?? []).includes(a)))) {
      throw new Error(`mapping: ${type}.report address "${addresses.join(", ")}" is not in its "read" or "strings" list`);
    }
    // `dials`: where this resource's own strings may name another resource's
    // address. Each names one of the entry's lists and a field that list
    // reads. One that `names` what it holds, Cloud SQL instances, holds their
    // connection names alone, and may be a key of one of the entry's maps.
    const lists = new Map((entry.lists ?? []).map((list) => [list.path.split(".").pop(), list]));
    for (const dial of report.dials ?? []) {
      const ofMap = isRecord(dial) && dial.map !== undefined;
      if (!isRecord(dial) || !isText(dial.prefix) || !(ofMap ? (entry.maps ?? []).includes(dial.map) : lists.has(dial.list))) {
        throw new Error(`mapping: ${type}.report dials needs a "prefix" and a "list" the entry reads, or one of its "maps"`);
      }
      onlyKeys(dial, ofMap ? ["map", "key", "names", "prefix"] : ["list", "value", "label", "strings", "names", "prefix"], `${type}.report dials`);
      if (dial.names !== undefined && dial.names !== "cloudSql") throw new Error(`mapping: ${type}.report dials names "${dial.names}", and can name cloudSql alone`);
      if (ofMap) {
        if (!isText(dial.key) || dial.names === undefined) throw new Error(`mapping: ${type}.report dials on map "${dial.map}" needs a "key", and "names" for what it holds`);
        continue;
      }
      const list = lists.get(dial.list);
      for (const key of ["value", "label"]) {
        if (dial[key] !== undefined && !(list.read ?? []).includes(dial[key])) {
          throw new Error(`mapping: ${type}.report dials ${key} "${dial[key]}" is not read from list "${dial.list}"`);
        }
      }
      if (dial.strings !== undefined && !(list.strings ?? []).includes(dial.strings)) {
        throw new Error(`mapping: ${type}.report dials strings "${dial.strings}" is not read from list "${dial.list}"`);
      }
      if ((dial.value === undefined) === (dial.strings === undefined)) {
        throw new Error(`mapping: ${type}.report dials on list "${dial.list}" needs exactly one of "value" or "strings"`);
      }
    }
    for (const attr of report.references ?? []) {
      if (!(entry.referenceAttrs ?? []).includes(attr)) {
        throw new Error(`mapping: ${type}.report references "${attr}", which is not in its "referenceAttrs"`);
      }
    }
    // `bundle`: this type is a workload, and how one is drafted as a bundle
    // (ADR-0074 §3, §6). The mapping names the placement kind its workloads
    // satisfy, so a provider is added here and not in cloister's code. Only a
    // forwarded kind may be named: cloister does not build these.
    if (report.bundle !== undefined) {
      const { bundle } = report;
      const where = `${type}.report bundle`;
      if (!isRecord(bundle) || !FORWARDED_KINDS.includes(bundle.placement)) {
        throw new Error(`mapping: ${where} needs a "placement" that is one of ${FORWARDED_KINDS.join(", ")}`);
      }
      onlyKeys(bundle, ["placement", "runs", "container", "image", "args", "command", "env", "ports", "wires", "exposure", "network", "identity", "limits"], where);
      // `container`: the list of the workload's containers. A bundle is one
      // container (ADR-0074, amendment of 2026-11-26): what it is started
      // with is read from that one, never merged from several. `serving`
      // names a list only the container that serves has rows in, where the
      // platform says so (Cloud Run's and Knative's ports).
      const nested = (key) => lists.has(key) && bundle.container !== undefined && lists.has(bundle.container.list) &&
        lists.get(key).path.startsWith(`${lists.get(bundle.container.list).path}.`);
      const readsProcess = ["image", "args", "command", "env", "ports", "limits"].some((key) => bundle[key] !== undefined);
      if (readsProcess && bundle.container === undefined) {
        throw new Error(`mapping: ${where} needs a "container": the list of the workload's containers, so that one container is drafted and several are never merged`);
      }
      if (bundle.container !== undefined) {
        const { container } = bundle;
        if (!isRecord(container) || !lists.has(container.list)) throw new Error(`mapping: ${where} container needs a "list" the entry reads`);
        onlyKeys(container, ["list", "serving"], `${where} container`);
        if (container.serving !== undefined && !nested(container.serving)) {
          throw new Error(`mapping: ${where} container serving "${container.serving}" must be a list the entry reads within each container`);
        }
        for (const key of ["image", "args", "command"]) {
          if (bundle[key] !== undefined && bundle[key].list !== container.list) {
            throw new Error(`mapping: ${where} ${key} must be read from the container list "${container.list}"`);
          }
        }
        if (bundle.ports !== undefined && !nested(bundle.ports.list)) throw new Error(`mapping: ${where} ports must be a list within each container`);
        // `limits`: the container's CPU and memory limits (ADR-0088 §5), a
        // map read on the container's own row or on a row within it (a
        // provider's resources block).
        if (bundle.limits !== undefined) {
          const { limits } = bundle;
          if (!isRecord(limits)) throw new Error(`mapping: ${where} limits must be a table`);
          onlyKeys(limits, ["list", "map"], `${where} limits`);
          if (limits.list !== container.list && !nested(limits.list)) {
            throw new Error(`mapping: ${where} limits must be read from the container list "${container.list}" or a list within each container`);
          }
          if (!isText(limits.map) || !(lists.get(limits.list).maps ?? []).includes(limits.map)) {
            throw new Error(`mapping: ${where} limits needs a "map" that list "${limits.list}" reads in its "maps"`);
          }
        }
        if (bundle.env?.list !== undefined && !nested(bundle.env.list)) throw new Error(`mapping: ${where} env must be a list within each container`);
        if (bundle.env?.configured !== undefined) {
          const configured = (entry.configLists ?? []).find((list) => list.path.split(".").pop() === bundle.env.configured);
          if (configured && !configured.path.startsWith(`${lists.get(container.list).path}.`)) {
            throw new Error(`mapping: ${where} env must be configured within each container`);
          }
        }
      }
      // `identity`: who the workload runs as, and how an access row names
      // that principal. The attribute must be one the entry reads; the
      // template holds exactly one `{}`, where the attribute's value goes.
      if (bundle.identity !== undefined) {
        const { identity } = bundle;
        if (!isRecord(identity)) throw new Error(`mapping: ${where} identity must be a table`);
        onlyKeys(identity, ["attr", "principal"], `${where} identity`);
        if (!read.includes(identity.attr)) throw new Error(`mapping: ${where} identity attr "${identity.attr}" is not in its "read" list`);
        if (!isText(identity.principal) || identity.principal.split("{}").length !== 2) {
          throw new Error(`mapping: ${where} identity principal must hold exactly one "{}", where the attribute's value goes`);
        }
      }
      // `exposure`: the attribute that says whether the workload can be
      // reached from outside its network, and which of its values mean which.
      // It is what a port's `expose` is compared with (ADR-0074).
      // With a `key`, the setting is one key of a map the entry reads (a
      // label). A value may mean only one of the two, or none: a Knative
      // Service's visibility label can make it cluster-local, and no value of
      // it says it is public.
      if (bundle.exposure !== undefined) {
        const { exposure } = bundle;
        if (!isRecord(exposure)) throw new Error(`mapping: ${where} exposure must be a table`);
        onlyKeys(exposure, ["attr", "key", "cluster", "edge", "unsorted"], `${where} exposure`);
        if (exposure.key === undefined ? !read.includes(exposure.attr) : !isText(exposure.key) || !(entry.maps ?? []).includes(exposure.attr)) {
          throw new Error(exposure.key === undefined
            ? `mapping: ${where} exposure needs an "attr" that is in the entry's "read" list`
            : `mapping: ${where} exposure with a "key" needs an "attr" that is one of the entry's "maps"`);
        }
        const values = [];
        for (const key of ["cluster", "edge"]) {
          if (!Array.isArray(exposure[key]) || !exposure[key].every(isText)) {
            throw new Error(`mapping: ${where} exposure needs "${key}" to be a list of values`);
          }
          values.push(...exposure[key]);
        }
        if (values.length === 0) throw new Error(`mapping: ${where} exposure sorts no value as "cluster" or "edge"`);
        if (new Set(values).size !== values.length) {
          throw new Error(`mapping: ${where} exposure lists one value as both "cluster" and "edge"`);
        }
        // `unsorted`: a value left unsorted on purpose, and why. What the
        // value does not say is said, rather than sorted one way.
        if (exposure.unsorted !== undefined) {
          if (!isRecord(exposure.unsorted)) throw new Error(`mapping: ${where} exposure "unsorted" must be a table of value → why`);
          for (const [value, why] of Object.entries(exposure.unsorted)) {
            if (!isText(why)) throw new Error(`mapping: ${where} exposure unsorted "${value}" needs a reason`);
            if (values.includes(value)) throw new Error(`mapping: ${where} exposure lists "${value}" as sorted and unsorted`);
          }
        }
      }
      // `network`: what puts the workload in a network of its operator's, and
      // the setting of it, `egress`, that says which of its traffic goes by
      // that network: "all" of it, or what goes to a "private" address alone.
      // `default` is what it is where it is not set. A block puts it there, or
      // one of some `keys` of a map, which has the setting too. A workload with
      // neither sends nothing by a network.
      if (bundle.network !== undefined) {
        const { network } = bundle;
        if (!isRecord(network)) throw new Error(`mapping: ${where} network must be a table`);
        const ofMap = network.map !== undefined;
        onlyKeys(network, [...(ofMap ? ["map", "keys"] : ["list"]), "egress", "all", "private", "default"], `${where} network`);
        const listed = (key) => Array.isArray(network[key]) && network[key].length > 0 && network[key].every(isText);
        if (ofMap && (!(entry.maps ?? []).includes(network.map) || !listed("keys") || !isText(network.egress))) {
          throw new Error(`mapping: ${where} network with a "map" needs it to be one of the entry's "maps", and "keys" and an "egress" of it`);
        }
        if (!ofMap && !(lists.get(network.list)?.read ?? []).includes(network.egress)) throw new Error(`mapping: ${where} network needs a "list" the entry reads and an "egress" it reads from it`);
        for (const key of ["all", "private"]) if (!listed(key)) throw new Error(`mapping: ${where} network needs "${key}" to be a list of values`);
        const values = [...network.all, ...network.private];
        if (new Set(values).size !== values.length) throw new Error(`mapping: ${where} network lists one value as both "all" and "private"`);
        if (!values.includes(network.default)) throw new Error(`mapping: ${where} network default "${network.default}" is in neither "all" nor "private"`);
      }
      // How the workload runs: until it is stopped, or to completion.
      if (bundle.runs !== undefined && !["service", "job"].includes(bundle.runs)) {
        throw new Error(`mapping: ${where} "runs" must be "service" or "job"`);
      }
      for (const key of ["args", "command"]) {
        if (bundle[key] === undefined) continue;
        onlyKeys(bundle[key], ["list", "strings"], `${where} ${key}`);
        if (!isRecord(bundle[key]) || !lists.has(bundle[key].list) || !(lists.get(bundle[key].list).strings ?? []).includes(bundle[key].strings)) {
          throw new Error(`mapping: ${where} ${key} needs a "list" the entry reads and a "strings" attribute it reads from it`);
        }
      }
      // `env`: where a workload's environment is read. From the
      // configuration (`configured`, a configList) where the source has rows;
      // from the values (`list`, a list the entry reads) where it does not:
      // an object held whole is one expression.
      if (bundle.env !== undefined) {
        const { env } = bundle;
        if (!isRecord(env)) throw new Error(`mapping: ${where} env must be a table`);
        onlyKeys(env, ["configured", "list", "name", "value", "from", "secret", "secretVersion", "secretManager", "only", "platform", "port"], `${where} env`);
        // `only`: the env list is the only part of a container's spec that
        // sets a variable (ADR-0074 §4, amendment of 2026-12-04). A variable
        // a bundle sets that the list does not is then a difference. Without
        // it, the spec may set it elsewhere (a Kubernetes container's
        // envFrom), and that is not known. `platform`: variables the platform
        // sets in the container itself, so the plan never lists them. `port`:
        // the one of them that holds the number the container is served on.
        if (env.only !== undefined && env.only !== true) {
          throw new Error(`mapping: ${where} env "only" must be true, or left out`);
        }
        if (env.platform !== undefined) {
          if (!Array.isArray(env.platform) || env.platform.length === 0 || !env.platform.every(isText)) {
            throw new Error(`mapping: ${where} env "platform" must be a list of variable names`);
          }
          if (new Set(env.platform).size !== env.platform.length) throw new Error(`mapping: ${where} env "platform" lists a variable twice`);
        }
        if (env.port !== undefined && (!(env.platform ?? []).includes(env.port) || bundle.ports === undefined)) {
          throw new Error(`mapping: ${where} env "port" must be one of its "platform" variables, in a bundle that reads "ports"`);
        }
        if ((env.configured === undefined) === (env.list === undefined)) {
          throw new Error(`mapping: ${where} env needs exactly one of "configured" (a configList) or "list" (a list the entry reads)`);
        }
        let fields;
        if (env.configured !== undefined) {
          const configured = (entry.configLists ?? []).find((list) => list.path.split(".").pop() === env.configured);
          if (!configured) throw new Error(`mapping: ${where} env needs a "configured" list the entry declares in configLists`);
          fields = { of: `configured list "${env.configured}"`, names: configured.fields };
        } else {
          if (!lists.has(env.list)) throw new Error(`mapping: ${where} env "list" must be a list the entry reads`);
          fields = { of: `list "${env.list}"`, names: lists.get(env.list).read ?? [] };
        }
        // `secretManager`: its secrets are Google Secret Manager's, which
        // names one by its project (secret-names.mjs). It says where the
        // workload's own project is and, where a workload may give secrets
        // names of its own, in which map's entry it does.
        if (env.secretManager !== undefined) {
          const { secretManager } = env;
          if (!isRecord(secretManager) || env.secret === undefined) throw new Error(`mapping: ${where} env secretManager must be a table, beside a "secret"`);
          onlyKeys(secretManager, ["project", "aliases"], `${where} env secretManager`);
          if (!(entry.ids ?? []).includes(secretManager.project)) throw new Error(`mapping: ${where} env secretManager project "${secretManager.project}" is not in its "ids" list`);
          const { aliases } = secretManager;
          if (aliases !== undefined) {
            if (!isRecord(aliases) || !(entry.maps ?? []).includes(aliases.map) || !isText(aliases.key)) throw new Error(`mapping: ${where} env secretManager aliases needs a "map" the entry reads and a "key" of it`);
            onlyKeys(aliases, ["map", "key"], `${where} env secretManager aliases`);
          }
        }
        for (const key of ["name", "value", "secret", "secretVersion"]) {
          if (key === "name" || key === "value" ? !isText(env[key]) : env[key] !== undefined && !isText(env[key])) {
            throw new Error(`mapping: ${where} env needs "name" and "value" fields`);
          }
          if (env[key] !== undefined && !fields.names.includes(env[key])) {
            throw new Error(`mapping: ${where} env ${key} "${env[key]}" is not a field of ${fields.of}`);
          }
        }
        // `from`: the block of a row whose value is taken from elsewhere. A
        // provider gives such a row an empty value, or none, so a row without
        // text has an empty value only where that block is not there. It is
        // asked of the rows the document gives, which say what secret one
        // reads too (ADR-0074 §4, amendment of 2027-01-01).
        if (env.from !== undefined) {
          const key = env.configured ?? env.list;
          const rows = lists.get(key);
          if (!(rows?.present ?? []).includes(env.from)) throw new Error(`mapping: ${where} env from "${env.from}" is not in "present" of a list "${key}" the entry reads`);
          for (const field of [env.secret, env.secretVersion]) {
            if (field !== undefined && !(rows.read ?? []).includes(field)) throw new Error(`mapping: ${where} env has a "from", and list "${key}" does not read "${field}"`);
          }
        }
      }
      const readFrom = (ref, keys, what) => {
        if (!isRecord(ref) || !lists.has(ref.list)) throw new Error(`mapping: ${where} ${what} needs a "list" the entry reads`);
        for (const key of keys) {
          if (!(lists.get(ref.list).read ?? []).includes(ref[key])) {
            throw new Error(`mapping: ${where} ${what} ${key} "${ref[key]}" is not read from list "${ref.list}"`);
          }
        }
      };
      if (bundle.image !== undefined) {
        onlyKeys(bundle.image, ["list", "value"], `${where} image`);
        readFrom(bundle.image, ["value"], "image");
      }
      // A wire is the provider's name for how a port is served; its value is
      // the app_protocol label a drafted port carries.
      const wires = bundle.wires ?? {};
      if (!isRecord(wires)) throw new Error(`mapping: ${where} wires must be a table`);
      for (const [wire, label] of Object.entries(wires)) {
        const problem = validateAppProtocol(label);
        if (problem) throw new Error(`mapping: ${where} wires "${wire}": appProtocol ${problem}`);
      }
      if (bundle.ports !== undefined) {
        onlyKeys(bundle.ports, ["list", "name", "port", "default", "byConvention", "only"], `${where} ports`);
        // `byConvention`: on this provider a port's name is free text, and
        // reading a protocol from it is a convention. The draft then says so.
        if (bundle.ports.byConvention !== undefined && typeof bundle.ports.byConvention !== "boolean") {
          throw new Error(`mapping: ${where} ports "byConvention" must be true or false`);
        }
        // `only`: the platform serves only the ports a container declares, so
        // a port a bundle listens on that the container does not declare is a
        // difference (ADR-0074 §4). Without it (a Kubernetes container's ports
        // are informational), that is not known.
        if (bundle.ports.only !== undefined && bundle.ports.only !== true) {
          throw new Error(`mapping: ${where} ports "only" must be true, or left out`);
        }
        readFrom(bundle.ports, ["name", "port"], "ports");
        const fallback = bundle.ports.default;
        if (fallback !== undefined) {
          onlyKeys(fallback, ["name", "port"], `${where} ports default`);
          if (!Number.isInteger(fallback.port) || fallback.port < 1 || !Object.hasOwn(wires, fallback.name)) {
            throw new Error(`mapping: ${where} ports default needs a "port" number and a "name" that is one of its wires`);
          }
        }
        if (Object.keys(wires).length === 0) throw new Error(`mapping: ${where} declares ports and no "wires"`);
      }
    }
  }
  if (entry.access !== undefined) {
    const { access } = entry;
    if (!isRecord(access) || !isRecord(access.roles) || Object.keys(access.roles).length === 0) {
      throw new Error(`mapping: ${type}.access needs "role", "principal" and a non-empty "roles" table`);
    }
    onlyKeys(access, ["role", "principal", "principals", "condition", "roles", "publicPrincipals"], `${type}.access`);
    if (!read.includes(access.role)) throw new Error(`mapping: ${type}.access role "${access.role}" is not in its "read" list`);
    // One principal per row (a member), or a list of them (a binding's members).
    if ((access.principal === undefined) === (access.principals === undefined)) {
      throw new Error(`mapping: ${type}.access needs exactly one of "principal" (in its "read" list) or "principals" (in its "strings" list)`);
    }
    if (access.principal !== undefined && !read.includes(access.principal)) throw new Error(`mapping: ${type}.access principal "${access.principal}" is not in its "read" list`);
    if (access.principals !== undefined && !(entry.strings ?? []).includes(access.principals)) {
      throw new Error(`mapping: ${type}.access principals "${access.principals}" is not in its "strings" list`);
    }
    // `condition`: a block that, when there, makes the grant conditional.
    if (access.condition !== undefined && !(entry.present ?? []).includes(access.condition)) {
      throw new Error(`mapping: ${type}.access condition "${access.condition}" is not in its "present" list`);
    }
    for (const [role, label] of Object.entries(access.roles)) {
      if (!isText(label)) throw new Error(`mapping: ${type}.access role "${role}" needs a label`);
    }
    if (access.publicPrincipals !== undefined && !(Array.isArray(access.publicPrincipals) && access.publicPrincipals.every(isText))) {
      throw new Error(`mapping: ${type}.access "publicPrincipals" must be a list of strings`);
    }
    if ((entry.relations ?? []).length === 0) {
      throw new Error(`mapping: ${type}.access needs a relation: an access row belongs to the resource its relation resolves to`);
    }
  }
}

function checkTarget(rel, attrsOf, from) {
  let attributes;
  try {
    attributes = attrsOf(rel.toType, "relation target");
  } catch {
    throw new Error(`mapping: relation ${from} targets unknown type "${rel.toType}"`);
  }
  try {
    // One attribute, or a list of alternatives tried in order.
    const alternatives = Array.isArray(rel.toAttr) ? rel.toAttr : [rel.toAttr];
    if (alternatives.length === 0) throw new Error("mapping: toAttr lists no attribute");
    for (const toAttr of alternatives) scalar(attributes, toAttr, `${rel.toType}.`);
  } catch (error) {
    throw new Error(`mapping: relation ${from} targets bad attribute: ${error.message.replace(/^mapping: /, "")}`);
  }
}
