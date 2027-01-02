// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a plan's configuration writes for each thing that is planned (ADR-0073,
// amendment of 2027-01-02).
//
// `planned_values` has each resource as often as it is made, by its whole
// address. `configuration` has it where it is written: once, in its module,
// however often the module is called and the resource is made. There an
// expression names things as its module does. `google_x.y` is the one of the
// same module, and `var.x` is what the module is called with. So each
// expression is read here for one planned resource, with each thing it names
// by its whole address, and a module's variable or output followed to what
// gives it its value. Where that is text that the source writes out, it is
// taken from nothing.
//
// A plan does not show how an expression is written, only what it names, and
// none is evaluated here.

import { isRecord, ownMember } from "../../../src/wire/json-object.ts";
import { atRow } from "./facts.mjs";

// Terraform's identifiers are Unicode identifiers, with `-` allowed after the first character.
const NAME = /[\p{ID_Start}_][\p{ID_Continue}-]*/uy;
/** Which one of several: `[0]`, or `["a"]`. */
const KEY = /\[(?:[0-9]+|"(?:[^"\\]|\\.)*")\]/uy;

/** What `pattern` matches in `text` right at `from`, or undefined. */
function read(pattern, text, from) {
  pattern.lastIndex = from;
  return pattern.exec(text)?.[0];
}

/**
 * The steps of an address or of a reference, each a name with the keys after
 * it, and where the name ends. Undefined where `text` is neither.
 */
function stepsOf(text) {
  const steps = [];
  for (let at = 0; at < text.length;) {
    if (steps.length > 0 && text[at++] !== ".") return undefined;
    const name = read(NAME, text, at);
    if (name === undefined) return undefined;
    at += name.length;
    const step = { name, end: at, keys: [] };
    for (let key; (key = read(KEY, text, at)) !== undefined; at += key.length) step.keys.push(key);
    steps.push(step);
  }
  return steps;
}

/** The first word of a reference to what is neither a resource nor a lookup. */
const NEITHER = new Set(["var", "local", "module", "each", "count", "path", "terraform"]);

/**
 * The resource or the lookup that the first steps of `text` are of: `written`,
 * as its module writes it, and `key`, which one of several. Undefined where
 * they are of something else.
 */
function resourceOf(text, [head, ...rest] = []) {
  const [name, ...more] = head?.name === "data" ? rest.slice(1) : rest;
  if (!name || NEITHER.has(head.name)) return undefined;
  return { written: text.slice(0, name.end), key: name.keys[0] ?? "", more };
}

/**
 * What an address is of: `calls`, each call of a module on the way with its
 * key, and then the resource or the lookup, as its module writes it, with its
 * type. Undefined where it is none.
 */
export function partsOf(address) {
  let steps = stepsOf(address);
  let of = address;
  const calls = [];
  while (steps?.[1] && steps[0].name === "module") {
    calls.push({ name: steps[1].name, key: steps[1].keys[0] ?? "" });
    of = of.slice(steps[1].end + calls.at(-1).key.length + 1);
    steps = stepsOf(of);
  }
  const found = resourceOf(of, steps);
  return found?.more.length === 0 ? { calls, written: found.written, type: found.written.slice(0, found.written.lastIndexOf(".")) } : undefined;
}

/** Whether `form` names a part of what `of` names. */
const isPartOf = (form, of) => form.startsWith(`${of}.`) || form.startsWith(`${of}[`);

/**
 * Each thing that `references` names, as the tool writes it: as it is named in
 * the expression, then each shorter form of that, down to the thing itself. Of
 * a module that is called several times over, one call is the shortest form.
 */
function thingsIn(references) {
  const things = [];
  for (const form of references) {
    if (typeof form !== "string") continue;
    const last = things.at(-1)?.at(-1);
    const ends = last === undefined || (last.startsWith("module.") && stepsOf(last)?.length === 2);
    if (!ends && isPartOf(last, form)) things.at(-1).push(form);
    else things.push([form]);
  }
  return things;
}

/** The key under which a resource's reference table carries where each reference is written. */
export const SITES = Symbol("reference sites");

const sorted = (names) => [...new Set(names)].sort();

/** Each of `things` once. */
const distinct = (things) => [...new Map(things.map((thing) => [JSON.stringify(thing), thing])).values()];

/**
 * A plan's configuration, to ask what it writes for one thing that is planned,
 * by its address: `{ expressions, references }`, or undefined where it shows
 * nothing of it.
 *
 * `expressions` is as the document has it, but for each expression that is no
 * constant. That is what the expression takes its value from:
 *
 *   { references, unresolved, given, named }
 *
 * the address of each resource and lookup; anything else that it names, such
 * as a variable of the root module or a local; each variable of a module that
 * is text here, as the module is called or by default; and which attributes it
 * names of each address. Nothing that it names is dropped, so where all are
 * empty the source writes the value out where it is used.
 *
 * `references` is each attribute's addresses (SITES says where in it each is
 * written). Whatever is read on the way is added to `seen`.
 *
 * @param {object} configuration
 * @param {Set<object>} [seen]
 */
export function configurationOf(configuration, seen = new Set()) {
  /** The module that `name` calls in the module of `scope`, and where its names are looked up. */
  const calledIn = (scope, { name, keys }) => {
    const call = ownMember(ownMember(scope.module, "module_calls"), name);
    return { module: ownMember(call, "module"), at: `${scope.at}module.${name}${keys[0] ?? ""}.`, call, caller: { ...scope, block: call } };
  };

  /** What each expression takes its value from, by each module it is read in. */
  const known = new Map();

  /**
   * What `expression` takes its value from, in `scope`: each resource or lookup
   * by its `address`, with the attributes `named` of it, each variable of a
   * module that is `given` a text, and anything else as `other`. Undefined
   * while that is being read: an expression that leads to itself is in no
   * configuration that a tool takes.
   */
  const takenFrom = (expression, scope) => {
    const here = known.get(expression) ?? new Map();
    if (!here.has(scope.at)) {
      seen.add(expression);
      known.set(expression, here.set(scope.at, undefined));
      const references = ownMember(expression, "references");
      here.set(scope.at, distinct(Array.isArray(references) ? thingsIn(references).flatMap((forms) => followed(forms, references, scope)) : []));
    }
    return here.get(scope.at);
  };

  /** What one thing that `references` names takes its value from, with each of its `forms` there. */
  const followed = (forms, references, scope) => {
    const [named] = forms;
    const steps = stepsOf(named) ?? [];
    const [head, of, output] = steps;
    const itself = [{ other: `${head?.name === "terraform" ? "" : scope.at}${named}` }];
    /** What `expression` takes its value from, where the whole of it is named. Of a part of it, all that is known is that it is text where the whole is. */
    const at = (expression, where, whole) => {
      const found = isRecord(expression) ? takenFrom(expression, where) : undefined;
      return found && (whole || found.every(({ given }) => given !== undefined)) ? found : itself;
    };
    if (head?.name === "var" && of && scope.call) {
      const given = [{ given: `${scope.at}var.${of.name}` }];
      const expression = ownMember(ownMember(scope.call, "expressions"), of.name);
      if (expression !== undefined) {
        const found = at(expression, scope.caller, steps.length === 2 && of.keys.length === 0);
        return found.length > 0 ? found : given;
      }
      // What the call leaves out is as the module has it: text, where it says so.
      const variable = ownMember(ownMember(scope.module, "variables"), of.name);
      seen.add(variable);
      return isRecord(variable) && Object.hasOwn(variable, "default") ? given : itself;
    }
    if (head?.name === "each" || head?.name === "count") {
      // What a resource or a module is made for, each or so many times. One
      // that names nothing is not in the configuration at all.
      if (!scope.block) return itself;
      return at(ownMember(scope.block, head.name === "each" ? "for_each_expression" : "count_expression") ?? {}, { ...scope, block: undefined }, false);
    }
    if (head?.name === "module" && output) {
      const inner = calledIn(scope, of);
      return at(ownMember(ownMember(ownMember(inner.module, "outputs"), output.name), "expression"), inner, steps.length === 3 && output.keys.length === 0);
    }
    // The shortest form of a resource or a lookup is its type and its name. Of
    // a kind of thing that is not known here (`ephemeral.x.y`), it is longer.
    const found = resourceOf(named, steps);
    if (!found || !references.includes(found.written)) return itself;
    const one = `${found.written}${found.key}`;
    return [{ address: `${scope.at}${one}`, named: forms.filter((form) => form.startsWith(`${one}.`)).map((form) => form.slice(one.length + 1)) }];
  };

  /** A block of the configuration, with what each of its expressions takes its value from. A list is of blocks, always. */
  const block = (written, scope) => Object.fromEntries(Object.entries(written).map(([key, value]) => {
    if (Array.isArray(value)) return [key, value.map((inner) => (isRecord(inner) ? block(inner, scope) : inner))];
    if (!isRecord(value) || Object.hasOwn(value, "constant_value")) return [key, value];
    if (Object.keys(value).length > 0 && !Array.isArray(value.references)) return [key, block(value, scope)];
    const found = Map.groupBy(takenFrom(value, scope), ({ address }) => address);
    const others = found.get(undefined) ?? [];
    found.delete(undefined);
    return [key, {
      references: sorted(found.keys()),
      unresolved: sorted(others.flatMap(({ other = [] }) => other)),
      given: sorted(others.flatMap(({ given = [] }) => given)),
      named: sorted(found.keys()).map((address) => ({ address, named: found.get(address).flatMap(({ named }) => named) })),
    }];
  }));

  return (address) => {
    const parts = partsOf(address);
    let scope = { module: configuration.root_module, at: "" };
    for (const { name, key } of parts?.calls ?? []) scope = calledIn(scope, { name, keys: [key] });
    const resources = ownMember(scope.module, "resources");
    const resource = Array.isArray(resources) ? resources.find((r) => ownMember(r, "address") === parts?.written) : undefined;
    if (!isRecord(ownMember(resource, "expressions"))) return undefined;
    const expressions = block(resource.expressions, { ...scope, block: resource });
    return { expressions, references: referencesIn(expressions) };
  };
}

/** Each attribute of `expressions` that names a resource or a lookup: their addresses. SITES has where in it each is written, and which attributes it names. */
function referencesIn(expressions) {
  const sites = Object.fromEntries(Object.entries(expressions).map(([attr, value]) => [attr, sitesIn(value, attr)]).filter(([, found]) => found.length > 0));
  const references = Object.fromEntries(Object.entries(sites).map(([attr, found]) => [attr, sorted(found.map(({ address }) => address))]));
  // Not enumerable: the table is each attribute's addresses, and nothing else.
  return Object.defineProperty(references, SITES, { value: sites });
}

/**
 * Every address that what is under one top-level attribute names, and where.
 *
 * A plain attribute is one expression. A nested block is a list of objects that
 * hold more (a Cloud Run service's `template` holds `containers`, which hold
 * `env`, whose `value` names another resource). All of them belong to the
 * top-level attribute they sit under.
 */
function sitesIn(value, where) {
  if (Array.isArray(value)) return value.flatMap((row) => sitesIn(row, where));
  if (!isRecord(value)) return [];
  if (Array.isArray(value.named)) return value.named.map((one) => ({ address: one.address, where, named: one.named }));
  // A row that states its own name as a constant (`env { name = "X" }`) lends
  // it to the references in its other fields: "env X", never the value.
  const name = typeof value.name?.constant_value === "string" ? `${where} ${value.name.constant_value}` : undefined;
  return Object.entries(value).flatMap(([key, inner]) => sitesIn(inner, name !== undefined && Array.isArray(ownMember(inner, "named")) ? name : key));
}

const CONSTANTS = new Set(["string", "number", "boolean"]);

/**
 * What the configuration says about one field of a row: a constant written in
 * the source, or what the value is taken from. Never a planned value: this is
 * how a row is read when the provider marks the whole list sensitive because
 * one element of it is.
 */
function configuredField(expression) {
  if (!isRecord(expression)) return undefined;
  if (Object.hasOwn(expression, "constant_value")) return CONSTANTS.has(typeof expression.constant_value) ? { constant: expression.constant_value } : undefined;
  return expressionSources(expression);
}

/**
 * What one attribute's whole expression takes its value from, and where that is
 * text a module is given, by which variable (`given`). Nothing at all means the
 * value is written in the source: its literals, and files read from the module.
 * Undefined when the configuration has no expression for it, so nothing is
 * known.
 */
export function expressionSources(expression) {
  if (!isRecord(expression)) return undefined;
  const { references = [], unresolved = [], given = [] } = expression;
  return { references, unresolved, ...(given.length > 0 ? { given } : {}) };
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
