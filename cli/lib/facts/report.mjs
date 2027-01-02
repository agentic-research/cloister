// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The inspect report: imported facts set beside cloister's declared graph
// (ADR-0073). It reads both and changes neither.
//
// Three kinds of finding, and what each one does NOT mean:
//   evidenced   a declared binding has a matching binding in the inputs.
//   unknown     a declared binding has none here. That is absence of evidence
//               in THESE inputs, not proof the edge is unenforced.
//   undeclared  the inputs bind one workload to another and cluster.toml
//               declares no such binding. It is reported. It is never adopted:
//               only a declaration grants (ADR-0070 §2).
//
// A declared binding is an env row bound to a connection: the name the
// connection's source reads (ADR-0075 §9). A Worker in the inputs is checked
// by its bindings; any other source, by what it is started with. A bundle
// that runs a workerd of its own (a host) is started with its args and then
// the address of each binding that leaves its workerd, on workerd's command
// line, and each such binding is held to the flag that gives it its address
// (ADR-0075 §14).
//
// A bundle of kind `workerd` is a Worker inside another bundle's workerd
// (ADR-0089 §3). It is no workload of its own, so no resource is joined to
// it by name, and an edge between two bundles of one workerd is a service
// binding in that host's workerd config, which no input here is.
//
// Every join here is exact equality on a mapped attribute. Nothing is matched
// by guessing at a resource's name.

import { ownMember } from "../../../src/wire/json-object.ts";
import { httpVersionsOf } from "../app-protocol.mjs";
import {
  FORWARDED_KINDS,
  checkableBundle,
  cloudRunLabel,
  cloudRunNamed,
  cloudSqlOf,
  envSource,
  environmentsOf,
  instanceLabel,
  isBundleTarget,
  isCloudRunTarget,
  isCloudSqlTarget,
  isExposed,
  isServiceTarget,
  isSocketPort,
  placementFor,
  placementName,
  portsFor,
  secretBorne,
  serviceHost,
  serviceLabel,
  serviceOf,
  toLabel,
  unplacedTarget,
} from "../cluster/connections.mjs";
import {
  PATH_DIFFERS, compareCommand, compareHostStart, compareImage, compareLimits, compareRunning, compareVariable, unboundServices,
} from "../cluster/bundle-start.mjs";
import { dialerOf, envRowsOf, hostNameOf, hostOf, isHosted, placedEnvRows } from "../cluster/hosts.mjs";
import { hostBindings } from "../cluster/worker-connections.mjs";
import { UNWIRED_ADDRESS } from "../cluster/workerd-bindings.mjs";
import { KUBELET_KINDS, kubeletExpand } from "../cluster/kubelet-values.mjs";
import { addressesIn, clusterService, oneUrl, schemePort } from "../cluster/manifest-addresses.mjs";
import { LIMIT_FIELDS } from "../cluster/limits.mjs";
import { decidedImage } from "../oci-artifact.mjs";
import { printedLine } from "../printed-text.mjs";
import { cloudRunAt, cloudRunCalled, cloudRunHost, cloudRunOf, cloudRunTarget, projectsIn, sameCloudRun, undecided, unshownOf } from "./cloud-run.mjs";
import { connectionNameOf, connectionNames, engineOf, firstOfEach, instanceAt, instanceCalled, instanceNamed, instanceOf, instancesIn, sameInstance } from "./cloud-sql.mjs";
import { PRESENT_BLOCKS, SHIPPED, WITHHELD_FIELDS, bindingTarget, isBlockAfterApply, isWorkloadBinding, pathWithheld, reasonOf, resolveBinding, resolveRelations, withheldSpots } from "./cloudflare.mjs";
import { AFTER_APPLY, SENSITIVE, entryOf, pairedRow, rowAt, within } from "./facts.mjs";
import { aliasesIn, sameSecret, secretCalled } from "./secret-names.mjs";

const SCRIPT = "cloudflare_workers_script";
const WRANGLER = "wrangler_worker";
const WORKER = "cloudflare_worker";
const VERSION = "cloudflare_worker_version";

/**
 * The sections a mapping declares, built from data alone. No resource type,
 * role or provider is named in this file: a type with a `report` block is
 * listed under its section with the attributes it says to show, and a type
 * with an `access` block contributes rows ("who may do what") to the resource
 * its relation resolves to. Adding a type, or a cloud, is a mapping entry.
 *
 * Access rows are read from the document and are NOT authoritative: a row
 * elsewhere (another module, the console) is invisible here. So a resource
 * with no row for a label says "unknown", never "none".
 */
/** The host a resource's address attribute names: its URL's, or the whole value where that is a host itself. Null where it names none. */
function addressHost(value) {
  if (typeof value !== "string") return null;
  return addressesIn(value).find((a) => a.hostPosition || a.written === value)?.host ?? null;
}

/**
 * What a resource's own strings say it calls: the edges of the graph that
 * nobody declared and the document implies.
 *
 * Two sources, both exact, and the report says which:
 *
 * - `address`: a string the resource starts with (an env value, an argument)
 *   holds the host of another reported resource's address. In a state
 *   document the address is concrete, so this is the usual source there.
 * - `configuration`: in a PLAN, the address is often unknown until apply, but
 *   the configuration records that the value is taken from another resource.
 *
 * In a workload whose containers kubelet starts, a string is read as kubelet
 * gives it to the container (`kubeletStrings`), so an address an env value
 * builds from another variable is read whole, and a port the text names
 * through a reference that is not shown is no known port.
 *
 * A host that is the address of two resources resolves to neither. Values are
 * never returned: only the target, and where the string was (an env var's
 * name, or "args").
 *
 * `services` is every Kubernetes Service the resource names by a cluster DNS
 * name, whether or not that Service is among the inputs: the name says which
 * Service it is, its name and namespace (`clusterService`), and the text gives
 * the port or its scheme implies one, else the port is null. In a plan, a
 * reference to a resource its mapping gives cluster DNS names (`hosts`) names
 * that Service too, at no known port, unless the value names it as well.
 *
 * A database Cloud SQL runs is dialled by an address of it, by its socket's
 * directory or by its connection name (cloud-sql.mjs), and a dial to one holds
 * it as its `instance`, and what it runs as its `engine`. The last two ways say
 * which one it is, so it need not be among the inputs: `to` and `section` are ""
 * then. `known` is the connection names a text is searched for, beside a
 * socket's directory.
 *
 * A dial to a service on Cloud Run holds which one it is as its `cloudRun`. It
 * need not be among the inputs: one of its addresses says which service it is, by
 * its project's number (cloud-run.mjs), and they may look one up that another
 * configuration makes, which is then dialled by any address of it or by a
 * reference to one. Where no resource here is known to be that one, `to` and
 * `section` are "". `serviceAt` gives the service that a host is an address of,
 * and `projects` is what the inputs show of each project.
 *
 * `onlyThrough` holds the dials made only through such names: for each, by
 * its section and target, the Services it was made through. A dial made only
 * through Services the declaration names as targets cloister does not place
 * is judged as those Services (ADR-0069 §1, amendment of 2026-12-08), not as
 * the workload behind one. A dial also made another way is not in it.
 */
/**
 * The resource a named one stands for.
 *
 * Some resources are an address for something else. A Kubernetes Service is
 * dialled by name, and what answers is the workload whose pods its selector
 * matches. A mapping says so with `standsFor`: the selector map on this
 * resource, the label map on the candidates, and the attributes both must
 * agree on (the namespace).
 *
 * Exactly one candidate must match. None, or several, resolves to nothing:
 * an edge is never guessed. A resource with no `standsFor` is itself.
 */
function standsFor(fact, facts) {
  const rule = entryOf(fact)?.report?.standsFor;
  if (!rule) return fact;
  const selector = Object.entries(fact.attrs.maps?.[rule.selector] ?? {});
  if (selector.length === 0) return null;
  const matches = facts.filter((candidate) => {
    if (!rule.toTypes.includes(candidate.type)) return false;
    if (!rule.scope.every((attr) => candidate.attrs[attr] !== undefined && candidate.attrs[attr] === fact.attrs[attr])) return false;
    const labels = candidate.attrs.maps?.[rule.labels] ?? {};
    return selector.every(([key, value]) => Object.hasOwn(labels, key) && labels[key] === value);
  });
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Whether anything answers at a resource, so that a value taken from it may be
 * its address. Nothing does at a namespace, whose name is a part of its
 * Services' addresses (`dialled` in its mapping), nor at a job, whose name is
 * what an API starts it by.
 */
function answers(fact) {
  const report = entryOf(fact)?.report;
  return report !== undefined && report.dialled !== false && report.bundle?.runs !== "job";
}

/** A `hosts` template with each `{attribute}` filled in, or null if one is missing. */
function fillHost(template, fact) {
  let missing = false;
  const host = template.replace(/\{([^}]+)\}/g, (_, key) => {
    const value = key === "name" ? fact.name : fact.attrs[key];
    if (typeof value !== "string" || value === "") { missing = true; return ""; }
    return value;
  });
  return missing ? null : host;
}

/** The Services `fact` is, by the cluster DNS names its mapping builds for it (`hosts`): `{service, namespace}` each. */
function clusterNames(fact) {
  const out = [];
  for (const template of entryOf(fact)?.report?.hosts ?? []) {
    const host = fillHost(template, fact);
    const named = host === null ? null : clusterService(host);
    if (named && !out.some((n) => n.service === named.service && n.namespace === named.namespace)) out.push(named);
  }
  return out;
}

function dialsOf(fact, entry, facts, kind, { addressed, firstOf, inNetwork, known, projects, serviceAt }) {
  const out = [];
  const serviceKey = (named) => `${named.service}\u0000${named.namespace}`;
  const add = (named, by, where, through, privately = false) => {
    // What was named may stand for the workload that answers there.
    const target = named ? standsFor(named, facts) : null;
    if (!target || target.address === fact.address) return;
    const keys = through.map(serviceKey);
    const existing = out.find((d) => d.address === target.address);
    const inside = insideOf(target, privately);
    if (existing) {
      // One way to it that needs no network is enough.
      existing.inside &&= inside;
      // The value itself is better evidence than the reference it was built from.
      if (existing.by === "configuration" && by === "address") Object.assign(existing, { by, where });
      existing.through = [...new Set([...existing.through, ...keys])];
      existing.plain ||= keys.length === 0;
      return;
    }
    const instance = instanceOf(target);
    const cloudRun = cloudRunOf(target, projects);
    out.push({
      address: target.address, to: target.name, section: entryOf(target)?.report?.section ?? "", by, where,
      ...(instance ? { instance, engine: engineOf(target) } : {}), ...(cloudRun ? { cloudRun } : {}),
      through: keys, plain: keys.length === 0, inside,
    });
  };
  // A Cloud SQL instance by its connection name: the resource it is, where one
  // of these inputs is it.
  const addInstance = (instance, where) => {
    const here = facts.find((f) => {
      const one = instanceOf(f);
      return one !== null && sameInstance(one, instance);
    });
    const address = connectionNameOf(instance);
    if (here) add(here, "address", where, []);
    else if (!out.some((d) => d.address === address)) out.push({ address, to: "", section: "", by: "address", where, instance, through: [], plain: true });
  };
  // A Cloud Run service, once: the resource it is, where one of these inputs is
  // it. `inside` is what says that it takes only what comes by a network.
  const addCloudRun = ({ cloudRun, inside }, by, where) => {
    const here = facts.find((f) => entryOf(f)?.report?.cloudRun && sameCloudRun(cloudRunOf(f, projects), cloudRun));
    if (here) add(here, by, where, []);
    else if (!out.some((d) => d.cloudRun && sameCloudRun(d.cloudRun, cloudRun))) out.push({ address: "", to: "", section: "", by, where, cloudRun, through: [], plain: true, inside });
  };
  // A Service by its cluster DNS name, once for each port it is named at.
  const byAddress = [];
  const byConfiguration = [];
  const addService = (list, named, port, by, where) => {
    if (list.some((s) => s.name === named.service && s.namespace === named.namespace && s.port === port)) return;
    list.push({ name: named.service, namespace: named.namespace, port, section: "", by, where });
  };
  // Each string as the container is started with it, where kubelet starts it.
  const started = kubeletStrings(fact, entry, facts, addressed);
  for (const dial of entry.report.dials ?? []) {
    for (const row of dial.map === undefined ? fact.attrs[dial.list] ?? [] : [fact.attrs.maps?.[dial.map] ?? {}]) {
      const strings = dial.strings ? (row[dial.strings] ?? []) : [row[dial.value ?? dial.key]];
      const where = dial.label && typeof row[dial.label] === "string" ? `${dial.prefix} ${row[dial.label]}` : dial.prefix;
      for (const value of strings) {
        if (typeof value !== "string") continue;
        if (dial.names === "cloudSql") {
          // Of an annotation: "Multiple values should be comma separated."
          // (https://docs.cloud.google.com/run/docs/reference/rest/v1/RevisionTemplate)
          for (const instance of value.split(",").map((name) => instanceNamed(name.trim()))) if (instance !== null) addInstance(instance, where);
          continue;
        }
        const text = started ? started(dial, row, value) : value;
        for (const { instance } of instancesIn(text, known)) addInstance(instance, where);
        for (const { host, port } of addressesIn(text)) {
          const named = clusterService(host);
          if (named) addService(byAddress, named, port, "address", where);
          const targets = addressed.get(host) ?? [];
          const service = targets.length === 0 ? serviceAt(host) : null;
          if (targets.length === 1) add(targets[0], "address", where, named ? [named] : [], inNetwork.has(host));
          else if (service) addCloudRun(service, "address", where);
        }
      }
    }
  }
  if (kind === "plan") {
    for (const attr of entry.report.references ?? []) {
      for (const address of fact.attrs.references?.[attr] ?? []) {
        // Where several resources are one database, a reference to any is to it.
        const referenced = facts.find((f) => f.address === address);
        const target = referenced && firstOf(referenced);
        // Where in the block the reference is written, when the configuration says.
        const sites = (fact.attrs.referenceSites?.[attr] ?? []).filter((s) => s.address === address);
        const { report, lookedUp } = (target && entryOf(target)) ?? {};
        if (lookedUp) {
          // A service of another configuration's is called by a reference to an
          // address of it (`uri`, `urls[0]`), and not by one to anything else.
          const site = sites.find(({ named }) => named.some((name) => [].concat(lookedUp.address).includes(name.replace(/\[[0-9]+\]/g, ""))));
          if (site) addCloudRun({ cloudRun: cloudRunOf(target, projects), inside: insideOf(target, false) }, "configuration", site.where);
        }
        if (!answers(target)) continue;
        const where = sites[0]?.where ?? attr;
        const names = clusterNames(target);
        for (const named of names) addService(byConfiguration, named, null, "configuration", where);
        const attributes = sites.flatMap((site) => site.named);
        add(target, "configuration", where, names, attributes.length > 0 && attributes.every((name) => name === report.cloudSql?.private));
      }
    }
  }
  // The value itself is better evidence than the reference it was built from:
  // where the value names a Service, a reference to it says nothing more.
  const services = [
    ...byAddress,
    ...byConfiguration.filter((c) => !byAddress.some((a) => a.name === c.name && a.namespace === c.namespace)),
  ];
  // Two targets of one name in one section are one entry: it is only
  // through Services when each of them is.
  const onlyThrough = new Map();
  const plainly = new Set();
  for (const d of out) {
    const key = `${d.section}\u0000${d.to}`;
    if (d.plain) { plainly.add(key); onlyThrough.delete(key); continue; }
    if (!plainly.has(key)) onlyThrough.set(key, [...new Set([...(onlyThrough.get(key) ?? []), ...d.through])]);
  }
  return { dials: out.map(({ address: _address, through: _through, plain: _plain, inside, ...dial }) => ({ ...dial, ...(inside ? { inside } : {}) })), services, onlyThrough };
}

/**
 * Where kubelet starts a workload's containers (`KUBELET_KINDS`), a function
 * that gives a string a dial reads, `(dial, row, written)`, as the container
 * is started with it: an env value from the rows before it, and a word of the
 * command or an argument from all of them (`readEnv`'s scope). A reference to
 * a variable whose text is shown is replaced by that text, and any other is
 * left as written, so the text around it is still read: a host, at no known
 * port where the reference stands for the port (`addressesIn`). Null for any
 * other workload, whose strings are read as written.
 */
function kubeletStrings(fact, entry, facts, addressed) {
  const rule = entry.report.bundle;
  if (!rule?.container || !KUBELET_KINDS.includes(rule.placement)) return null;
  const containers = (fact.attrs[rule.container.list] ?? []).map((row) => ({
    at: rowAt(row),
    env: readEnv(fact, rule.env, row, !pairedRow(row), facts, addressed, true),
  }));
  // A row of no container read here: none of its variables is known.
  const unseen = { held: new Map(), blind: "its container is not read" };
  const envList = rule.env ? rule.env.list ?? rule.env.configured : undefined;
  const starts = [rule.command?.strings, rule.args?.strings].filter((field) => field !== undefined);
  return (dial, row, written) => {
    const own = containers.find((c) => c.at === rowAt(row) || within(rowAt(row), c.at));
    if (dial.list === rule.container.list && starts.includes(dial.strings)) {
      return kubeletText(written, own?.env.scope ?? unseen, "of its env list").text;
    }
    if (envList !== undefined && dial.list === envList && dial.value === rule.env.value) {
      return kubeletText(written, own?.env.scope.before.get(row) ?? unseen, "before it in its env list").text;
    }
    return written;
  };
}

/** A workload's own principal, as an access row would write it, or "". */
function principalOf(fact, rule) {
  if (!rule) return "";
  const value = fact.attrs[rule.attr];
  return typeof value === "string" && value !== "" ? rule.principal.replace("{}", () => value) : "";
}

/**
 * The one container a bundle is drafted from (ADR-0074, amendments of
 * 2026-11-26 and 2026-12-03). A bundle is one process, and a workload may run
 * several containers. With one, it is that one. With several, it is the one
 * the platform says serves, where it says (`serving`: Cloud Run and Knative
 * let only that container have a port), and otherwise none: which container
 * is the workload is not guessed, and two are never merged into one.
 *
 * `named` is the container the operator named for this workload
 * (`inspect --draft --container`). Where the inputs do not say which
 * container it is, the named one is (`named: true`). Where they do, it must
 * be that one. A name that matches no container, or more than one, or
 * contradicts the inputs is `refused`, with why, and no container is chosen.
 */
function containerOf(fact, rule, named, unread) {
  const rows = fact.attrs[rule.list] ?? [];
  const names = rows.map((row, i) => (typeof row.name === "string" && row.name !== "" ? row.name : `#${i + 1}`));
  // With a container the document does not give, the ones read are not all
  // it runs, so none of them is the only one, or the one that serves.
  const read = unread ? null : readContainer(fact, rule, rows);
  if (named === undefined) return { chosen: read, names };
  const matching = rows.filter((_, i) => names[i] === named);
  if (matching.length !== 1) {
    const runs = rows.length === 0 ? "these inputs show none of its containers" : `it runs ${names.map((n) => `"${n}"`).join(", ")}`;
    return { chosen: null, names, refused: matching.length === 0 ? `"${fact.name}" runs no container "${named}"; ${runs}` : `"${fact.name}" runs ${matching.length} containers named "${named}"` };
  }
  // With one container, a name that matches is that one; so a contradiction
  // is only ever with the container the platform says serves.
  if (read !== null && read !== matching[0]) {
    return { chosen: null, names, refused: `the container of "${fact.name}" that serves is "${names[rows.indexOf(read)]}", not "${named}"` };
  }
  return { chosen: matching[0], names, ...(read === null ? { named: true } : {}) };
}

/** The container the inputs say a workload is: its only one, or the one that serves. Null when they do not say. */
function readContainer(fact, rule, rows) {
  if (rows.length <= 1) return rows[0] ?? null;
  if (rule.serving === undefined) return null;
  const serving = rows.filter((row) => (fact.attrs[rule.serving] ?? []).some((inner) => within(rowAt(inner), rowAt(row))));
  return serving.length === 1 ? serving[0] : null;
}

/** The fields of a list row that were not read, each with why (cloudflare.mjs WITHHELD_FIELDS). */
const hiddenIn = (row) => ownMember(row, WITHHELD_FIELDS) ?? {};
const hiddenField = (row, field) => ownMember(hiddenIn(row), field);

/**
 * The bundle a workload would be drafted as: its placement kind, image and
 * ports, as the mapping says to read them. A port carries the app_protocol
 * label its wire maps to. A workload that declares no port is given the
 * provider's default when the mapping states one, and that is recorded, so a
 * draft can say the port was assumed and not read.
 *
 * What the document has and does not give is said, with why (marked
 * sensitive, known only after apply, or not of the type meant), and never read
 * as absent: a default does not stand in for it, and an image, an argument or
 * a port that is there unread is not one that is not there (ADR-0073,
 * amendments of 2026-12-04 and 2027-01-01).
 */
function bundleOf(fact, rule, facts, withRun, { addressed, projects, serviceAt }, named) {
  // A container the document does not give is one these inputs cannot choose, or draft.
  const containersWithheld = rule.container ? reasonOf(withheldSpots(fact, rule.container.list).map(({ why }) => why)) : undefined;
  const container = rule.container ? containerOf(fact, rule.container, named, containersWithheld !== undefined) : { chosen: null, names: [] };
  // What is read about a process is read from its container only.
  const mine = (rows) => (container.chosen ? rows.filter((row) => within(rowAt(row), rowAt(container.chosen))) : rows);
  const place = container.chosen ? rowAt(container.chosen) : undefined;
  const image = rule.image && container.chosen && typeof container.chosen[rule.image.value] === "string" ? container.chosen[rule.image.value] : "";
  const imageWithheld = rule.image && container.chosen ? hiddenField(container.chosen, rule.image.value) : undefined;
  const ports = [];
  // A default stands in for what is absent, never for what the document
  // withholds: a port that is there, unread, is not a port that is not there.
  // The one exception is a list of ports the plan knows only after apply as a
  // whole: what is not set there, the provider sets, and the mapping states
  // what it sets. A `dynamic` block a plan's configuration does not show
  // looks the same, so the default is assumed, and said to be.
  let portsWithheld;
  let portsAfterApply = false;
  if (rule.ports) {
    const spots = withheldSpots(fact, rule.ports.list, place);
    if (spots.length && spots.every(({ why, whole }) => why === AFTER_APPLY && whole)) portsAfterApply = true;
    else portsWithheld = reasonOf(spots.map(({ why }) => why));
    for (const row of mine(fact.attrs[rule.ports.list] ?? [])) {
      const portWithheld = hiddenField(row, rule.ports.port);
      if (portWithheld) { portsWithheld = reasonOf([portsWithheld, portWithheld]); continue; }
      const port = row[rule.ports.port];
      if (port === undefined) continue;
      if (!Number.isInteger(port)) { portsWithheld = reasonOf([portsWithheld, "given as something other than a whole number"]); continue; }
      // An unnamed port is served the provider's default way. One whose name
      // is withheld is served a way these inputs do not show.
      const nameWithheld = hiddenField(row, rule.ports.name);
      const stated = typeof row[rule.ports.name] === "string" && row[rule.ports.name] !== "";
      const wire = stated ? row[rule.ports.name] : nameWithheld ? "" : rule.ports.default?.name ?? "";
      const appProtocol = Object.hasOwn(rule.wires ?? {}, wire) ? rule.wires[wire] : "";
      // Where a port's name is free text, a protocol read from it is a
      // convention, and the draft says it was not declared.
      ports.push({
        name: wire, port, appProtocol, assumed: false, byConvention: rule.ports.byConvention === true && appProtocol !== "",
        ...(nameWithheld ? { nameWithheld } : {}),
      });
    }
    if (ports.length === 0 && portsWithheld === undefined && rule.ports.default) {
      const { name, port } = rule.ports.default;
      ports.push({ name, port, appProtocol: rule.wires[name], assumed: true, ...(portsAfterApply ? { knownAfterApply: true } : {}) });
    } else if (portsAfterApply) {
      // Ports were read beside them, or there is no default to assume: the
      // ones known only after apply are not read, as any withheld one is.
      portsWithheld = reasonOf([portsWithheld, AFTER_APPLY]);
    }
  }
  // Its CPU and memory limits (ADR-0088 §5). Not secrets: the report carries them.
  const limits = rule.limits && container.chosen ? limitsOf(fact, rule, container.chosen) : undefined;
  const strings = (ref) => (ref && container.chosen ? container.chosen[ref.strings] ?? [] : []);
  const unreadStrings = (ref) => (ref && container.chosen ? hiddenField(container.chosen, ref.strings) : undefined);
  const bundle = {
    placement: rule.placement, runs: rule.runs ?? "service", image, ports, exposure: exposureOf(fact, rule.exposure), network: networkOf(fact, rule.network),
    // Every container the workload runs, and the one this bundle is (null
    // when it runs several and nothing says which serves). Whether the
    // operator named it, or why their choice cannot be used.
    containers: container.names,
    container: container.chosen ? container.names[(fact.attrs[rule.container.list] ?? []).indexOf(container.chosen)] : null,
    ...(container.named ? { containerNamed: true } : {}),
    ...(container.refused ? { containerRefused: container.refused } : {}),
    ...(containersWithheld ? { containersWithheld } : {}),
    ...(imageWithheld ? { imageWithheld } : {}),
    ...(portsWithheld ? { portsWithheld } : {}),
    ...(limits ? { limits } : {}),
  };
  // What it is started with is read only when a caller is going to write a
  // manifest from it, or hold it to a bundle. The report never carries it: an
  // argument or an env value may hold an address or worse, and the report is
  // printed.
  if (withRun) {
    // The configuration's env rows are this container's only where the plan
    // pairs the container with the configuration that wrote it. A `dynamic`
    // block the configuration does not show puts another container in that
    // place, and its rows are not this one's.
    const unpaired = container.chosen !== null && !pairedRow(container.chosen);
    const configured = rule.env?.configured !== undefined && fact.attrs.configured?.[rule.env.configured] !== undefined;
    // Each variable, read once: as the value check holds it, and as the draft
    // carries it, and as kubelet gives it to a container it starts.
    const env = container.chosen ? readEnv(fact, rule.env, container.chosen, unpaired, facts, addressed, KUBELET_KINDS.includes(rule.placement)) : null;
    // Arguments that are there unread are not no arguments. Nor are ones of
    // which one is no text, or ones kubelet expands a reference in that these
    // inputs cannot resolve: what the container is started with is then not
    // known (`kubeletText`).
    const startList = (ref, called) => {
      const list = strings(ref);
      const withheld = list.every((item) => typeof item === "string") ? unreadStrings(ref) : "given with an item that is not text";
      if (withheld) return { list: [], withheld };
      if (!env?.scope) return { list };
      const out = [];
      for (const item of list) {
        const started = kubeletText(item, env.scope, "of its env list");
        if (started.unknown) return { list: [], unknown: `kubelet expands ${started.unknown.ref} in its ${called}, and ${started.unknown.why}` };
        out.push(started.text);
      }
      return { list: out };
    };
    const { list: args, withheld: argsWithheld, unknown: argsUnknown } = startList(rule.args, "arguments");
    const { list: command, withheld: commandWithheld, unknown: commandUnknown } = startList(rule.command, "command");
    bundle.run = {
      args, command, env: env ? env.drafted : null,
      // The workload whose address a URL is in these inputs, by name, or
      // null: asked of what it is started with, when that is compared.
      reaches: (url) => addressedBy(url, fact, facts, addressed)?.target.name ?? null,
      // The Cloud Run service that a URL is an address of, whether or not it is
      // one of these inputs; null where these do not say, and where more than one
      // of them has that address.
      cloudRunAt: (url) => {
        const host = wholeUrl(url)?.url.hostname;
        const has = addressed.get(host) ?? [];
        if (has.length > 1) return null;
        return has.length === 1 ? cloudRunOf(has[0], projects) : serviceAt(host)?.cloudRun ?? null;
      },
      // The Cloud SQL instance a host is the address of, or null, and those
      // that a text names otherwise.
      instanceAt: (host) => instanceAt(host, addressed),
      instancesIn: (text) => instancesIn(text, connectionNames(facts)),
      // Whether `host` is an address of its own.
      isOwn: (host) => {
        const has = addressed.get(host) ?? [];
        return has.length === 1 && standsFor(has[0], facts)?.address === fact.address;
      },
      // What the mapping reads at all: what it does not read is not shown.
      reads: { image: Boolean(rule.image), command: Boolean(rule.command), args: Boolean(rule.args), ports: Boolean(rule.ports), limits: Boolean(rule.limits) },
      // Whether the platform serves only the ports a container declares.
      portsOnly: rule.ports?.only === true,
      shown: env,
    };
    // The variables the platform sets itself, by name, and for the one that
    // holds the port it serves the container on, that port, where it is shown.
    const served = ports.length === 1 && portsWithheld === undefined ? ports[0] : undefined;
    // What its secrets are called, where a name of one may give a project: by
    // which name it goes here, and whether two names are one secret's.
    if (rule.env?.secretManager !== undefined) {
      const own = fact.attrs.ids?.[rule.env.secretManager.project] ?? "";
      bundle.run.secrets = { called: (name) => secretCalled(name, own, projects), same: (a, b) => sameSecret(a, b, own, projects) };
    }
    bundle.run.platform = new Map((rule.env?.platform ?? []).map((name) => [name, name === rule.env.port ? served : undefined]));
    if (unpaired && configured) bundle.run.envUnplaced = true;
    if (argsWithheld) bundle.run.argsWithheld = argsWithheld;
    if (commandWithheld) bundle.run.commandWithheld = commandWithheld;
    // Why what kubelet gives for a reference in them is not known.
    if (argsUnknown) bundle.run.argsUnknown = argsUnknown;
    if (commandUnknown) bundle.run.commandUnknown = commandUnknown;
    // Read from the values and no configuration (a state, an object held
    // whole, or a configuration not paired with it): a list the document
    // withholds is missing here.
    if (!configured || unpaired || rule.env?.list !== undefined) bundle.run.envFromValues = true;
  }
  return bundle;
}

/**
 * The limits a workload's container states (ADR-0088 §5), as
 * `{ stated, withheld }`. `stated` holds each limit the container states, as
 * the document gives it: a string, or a value that is not one (a quantity may
 * be a number). `withheld` says why a limit that is there was not read, by
 * name, or under "" for all of them. `blocks` counts the resources blocks
 * where a container has more than one, which its schema does not allow.
 *
 * The map is on the container's own row (an object held whole), or on a row
 * of a list within it (a provider's `resources` block).
 */
function limitsOf(fact, rule, chosen) {
  const { list, map } = rule.limits;
  const own = list === rule.container.list;
  const rows = own ? [chosen] : (fact.attrs[list] ?? []).filter((row) => within(rowAt(row), rowAt(chosen)));
  const spots = own ? [] : withheldSpots(fact, list, rowAt(chosen));
  const withheld = {};
  const whole = reasonOf([...spots.map(({ why }) => why), ...rows.map((row) => hiddenField(row, map))]);
  if (whole !== undefined) withheld[""] = whole;
  if (rows.length > 1) return { stated: {}, withheld, blocks: rows.length };
  const stated = {};
  const [row] = rows;
  if (!row) return { stated, withheld };
  for (const field of LIMIT_FIELDS) {
    const why = hiddenField(row, `${map}.${field}`);
    if (why !== undefined) withheld[field] = why;
    else if (row[map] && Object.hasOwn(row[map], field)) stated[field] = row[map][field];
  }
  return { stated, withheld };
}

/**
 * Whether the inputs say the workload can be reached from outside its network.
 *
 * `expose` is "cluster" or "edge", the word a port's `expose` uses, when the
 * provider's setting is one the mapping sorts. It is "" when the setting is
 * not in the document, or holds a value the mapping does not list: that is
 * unknown, never a default. Null when the mapping names no such setting.
 */
function exposureOf(fact, rule) {
  if (!rule) return null;
  // With a key, the setting is one entry of a map the entry reads (a label).
  const value = rule.key === undefined ? fact.attrs[rule.attr] : fact.attrs.maps?.[rule.attr]?.[rule.key];
  const setting = typeof value === "string" ? value : "";
  const expose = rule.cluster.includes(setting) ? "cluster" : rule.edge.includes(setting) ? "edge" : "";
  // A value the mapping leaves unsorted on purpose says why.
  const why = Object.hasOwn(rule.unsorted ?? {}, setting) ? rule.unsorted[setting] : "";
  // A setting the document has and does not give is not one it does not state.
  const withheld = setting === "" ? pathWithheld(fact, rule.attr) : undefined;
  return { attr: rule.key === undefined ? rule.attr : `${rule.attr}["${rule.key}"]`, setting, expose, ...(why ? { why } : {}), ...(withheld ? { withheld } : {}) };
}

/**
 * What a workload sends by a network of its operator's: `sends` is "all" of its
 * traffic, what goes to a "private" address alone, or "none"; "some" where these
 * inputs do not say which of the first two, and "" where they say nothing of it.
 * `says` is what they have. Null when the mapping names no such setting.
 */
function networkOf(fact, rule) {
  if (!rule) return null;
  const { map, list, egress } = rule;
  const unread = map === undefined ? reasonOf(withheldSpots(fact, list).map(({ why }) => why)) : pathWithheld(fact, map);
  if (unread !== undefined) return { sends: "", says: `its ${map ?? list} is ${unread}` };
  const row = map === undefined ? fact.attrs[list]?.[0] : fact.attrs.maps?.[map];
  if (map === undefined ? row === undefined : !rule.keys.some((key) => ownMember(row, key) !== undefined)) {
    return { sends: "none", says: map === undefined ? `it has no ${list}` : `its ${map} has no ${rule.keys.join(" or ")}` };
  }
  const setting = ownMember(row, egress);
  const at = map === undefined ? `${list} ${egress}` : `${map}["${egress}"]`;
  const hidden = map === undefined ? hiddenField(row, egress) : undefined;
  if (hidden) return { sends: "some", says: `its ${at} is ${hidden}` };
  const value = setting || rule.default;
  const sends = rule.all.includes(value) ? "all" : rule.private.includes(value) ? "private" : "some";
  return { sends, says: `its ${at} is ${value === setting ? value : `not set, which is ${value}`}${sends === "some" ? ", which the mapping does not sort" : ""}` };
}

/**
 * What says that `target` takes only what comes by a network, or null where it
 * does not or these inputs do not say. Of a database it is that what names it
 * gives its private address alone (`privately`), which is in one. Of a workload
 * it is its exposure: it is not reached from outside, or the mapping says why
 * that is not known.
 */
function insideOf(target, privately) {
  const { report, lookedUp } = entryOf(target) ?? {};
  if (report?.cloudSql) return privately ? { private: true } : null;
  const exposure = exposureOf(target, lookedUp ? lookedUp.exposure : report?.bundle?.exposure);
  return exposure && (exposure.expose === "cluster" || exposure.why) ? exposure : null;
}

/**
 * Why what the workload called `from` sends may not get to what `dial` found,
 * which is called `to`, or "". What goes to a private address goes by any
 * network the workload is in. A service's own address is a name, and the
 * network says what it stands for.
 */
function notCarried(from, to, network, dial) {
  const { inside } = dial;
  if (!network || !inside || network.sends === "all" || (inside.private && network.sends !== "none" && network.sends !== "")) return "";
  const sends = {
    none: `nothing "${from}" sends does (${network.says})`,
    private: `"${from}" sends by one only what goes to a private address (${network.says}): whether that address is private there is up to the network's name server`,
  }[network.sends] ?? `what "${from}" sends by one is not known (${network.says})`;
  const takes = `which ${inside.private || inside.expose === "cluster" ? "takes" : "may take"} only what comes by a network`;
  return `"${from}" has ${inside.private ? "a private" : "the"} address of ${to} (${dialHow(dial)}), ${takes}${inside.private ? "" : ` (its ${inside.attr} is ${inside.setting})`}, and ${sends}`;
}

/**
 * The workload a literal value is the address of, and what follows the
 * address, when the WHOLE value is one URL whose host is the address of
 * exactly one workload. Anything else is not an address this can carry.
 */
function addressedBy(value, fact, facts, addressed) {
  const whole = wholeUrl(value);
  if (!whole) return null;
  const targets = addressed.get(whole.url.hostname) ?? [];
  if (targets.length !== 1) return null;
  const target = standsFor(targets[0], facts);
  if (!target || target.address === fact.address || !entryOf(target)?.report?.bundle) return null;
  return { target, path: whole.path };
}

/** `text` as one URL that holds no user or password (`oneUrl`), which is an address and a path alone; else null. */
function wholeUrl(text) {
  const whole = oneUrl(text);
  return whole === null || whole.url.username || whole.url.password ? null : whole;
}

/**
 * A workerd address read as a URL's host and port, `http://<address>`, when
 * it is exactly `<host>:<port>` or `[<ipv6>]:<port>` and the URL parser reads
 * it back unchanged. Null for anything else: a socket (`unix:<path>`), an
 * address with no port, or text the parser would change.
 */
function hostAndPort(address) {
  if (!URL.canParse(`http://${address}`)) return null;
  const url = new URL(`http://${address}`);
  // The parser drops a port the scheme implies.
  const port = url.port === "" ? 80 : Number(url.port);
  return `${url.hostname}:${port}` === address ? `http://${address}` : null;
}

/**
 * The Service a whole address names (ADR-0069 §1, amendment of 2026-12-08):
 * `{ service, namespace, port, path }`, where the port is the one the URL
 * states or its scheme implies, and null when neither gives one. Null when
 * `text` is not one URL whose host is a cluster DNS name (`clusterService`).
 * The Service need not be among the inputs: the name says which one it is.
 */
function serviceAddressed(text) {
  const whole = wholeUrl(text);
  const named = whole ? clusterService(whole.url.hostname) : null;
  if (!named) return null;
  const { url, path } = whole;
  return { ...named, port: url.port !== "" ? Number(url.port) : schemePort(url.protocol.slice(0, -1)), path };
}

/**
 * What the value of a configured expression may differ with. With nothing, it
 * is text that the configuration writes out: where it is used, or where it
 * gives it to a module (`given`).
 */
const namedIn = (expression) => [...(expression.references ?? []), ...(expression.unresolved ?? [])];

/** What a configured expression is taken from, in words. */
const takenFrom = (expression) => [...namedIn(expression), ...(expression.given ?? [])].join(", ") || "an expression that names nothing";

/** A value as a platform that expands no reference starts a process with it: as written. */
const AS_WRITTEN = (text) => ({ text, refs: [] });

/**
 * `text` as kubelet starts a container with it (`kubeletExpand`), from what
 * `scope` says each variable holds: `{ text, refs, unknown? }`.
 *
 * `scope.held` is each variable by name, as `heldBy` gives it, and
 * `scope.blind` is why which variables the container has is not known (a row
 * not read, which may set any name), or undefined. A reference to a variable
 * whose text is shown is replaced by that text, and `refs` records it, with
 * whether a draft carries that text. Any other reference is
 * left as written, and `unknown` is the first of them, with why: what kubelet
 * gives in its place is not known. A name no row sets is one of them: kubelet
 * takes it from a ConfigMap or Secret the container reads as a whole, or from
 * the variables it sets for each Service, and leaves it as written only where
 * neither sets it. `where` says which rows were looked at.
 */
function kubeletText(text, scope, where) {
  const refs = [];
  let unknown;
  const out = kubeletExpand(text, (name) => {
    const held = scope.blind === undefined ? scope.held.get(name) : undefined;
    const why = scope.blind ?? (held === undefined
      ? `no row ${where} sets ${name}: kubelet takes it from a ConfigMap or a Secret read as a whole, or from a variable it sets for a Service, which these inputs do not read, or else leaves it as written`
      : held.unknown === undefined ? undefined : `the value of ${name} is not shown (${held.unknown})`);
    if (why !== undefined) {
      unknown ??= { ref: `$(${name})`, why };
      return undefined;
    }
    refs.push({ name, carried: held.carried });
    return held.text;
  });
  return { text: out, refs, ...(unknown ? { unknown } : {}) };
}

/**
 * An env value as kubelet starts the container with it, from the rows before
 * it (`kubeletText`): `{ text, refs }`, or `{ unknown }`, why it is not known.
 */
const kubeletValue = (scope) => (text) => {
  const started = kubeletText(text, scope, "before it in its env list");
  return started.unknown ? { unknown: `kubelet expands ${started.unknown.ref} in it, and ${started.unknown.why}` } : started;
};

/**
 * What a variable holds, for a reference to it: `{ text, carried }`, where
 * `carried` is whether a draft carries its text to another environment (a
 * literal the source writes, or a workload's address, which the draft names),
 * or `{ unknown }`, why its text is not shown.
 */
const heldBy = ({ shown, drafted }) =>
  shown.text !== undefined ? { text: shown.text, carried: drafted.kind !== "unknown" }
    : shown.secret !== undefined ? { unknown: "it is read from a secret, whose value is not read" }
      : { unknown: shown.unknown };

/**
 * Each variable a workload's container is started with, read once for the
 * value check and for the draft (ADR-0074 §4, decision 3; §5.3). Reading both
 * from one place keeps them in step: a draft checks clean against the
 * document it came from, but for the variables it says it did not carry.
 *
 * `rows` is what each variable is, by name, as exactly as the inputs show it.
 * The value check reads it:
 *
 *   { text }           the text it is set to: a literal the source writes, or
 *                      a value the document knows.
 *   { secret, key }    read from the named secret, at the key or version
 *                      written: "" when none is.
 *   { unknown }        why its value is not shown exactly.
 *
 * `drafted` is what of each can be carried to another placement, in the order
 * the rows are given. The draft reads it:
 *
 *   constant   a literal the source writes: the same wherever it is applied,
 *              but for a workload's address in it.
 *   workload   another workload's address, which differs in every placement
 *              and is what lowering writes: one whole address and what follows
 *              it, or a value taken from exactly one workload that the
 *              document does not show (what follows it is then not known).
 *   secret     a reference to a named secret. The reference is carried; the
 *              value is never in the document. `written` is whether the
 *              configuration writes the name and key out, so that they are the
 *              same wherever it is applied.
 *   unknown    anything else, named with why: a value taken from something
 *              that may differ by environment (a variable), or one not shown.
 *
 * The names are read from the rows as the document gives them, which hold a
 * row a `dynamic` block writes too; the configuration says what a row is
 * where the plan pairs this container with it. `unread` is why a name not
 * listed may still be set (a row not read, or not read with its name), or
 * undefined when every row of the container's env list was read. `only` is the
 * mapping's: whether that list is the only part of the spec that sets a
 * variable.
 *
 * With `kubelet`, the container is one kubelet starts (`KUBELET_KINDS`), and
 * each value is read as kubelet gives it to the container: a reference to a
 * variable a row before it sets is replaced by that row's text, in the order
 * the container gives its rows, and a value holding a reference that cannot
 * be resolved so is not shown (`kubeletText`). `scope` is then what each
 * variable holds at the end of the list, which kubelet expands the command
 * and the arguments from, and `scope.before` is, for each row the document
 * gives, what kubelet expands that row's value from. It is null otherwise.
 */
function readEnv(fact, rule, chosen, unpaired, facts, addressed, kubelet = false) {
  const rows = new Map();
  const drafted = [];
  // What each variable holds, for kubelet's references to it.
  const scope = kubelet ? { held: new Map(), blind: undefined, before: new Map() } : null;
  if (!rule) {
    const unread = "the mapping reads no env for this kind of workload";
    if (scope) scope.blind = unread;
    return { rows, drafted, unread, only: false, scope };
  }
  const place = rowAt(chosen);
  const inContainer = (list) => (Array.isArray(list) ? list.filter((row) => within(rowAt(row), place)) : []);
  const unread = [];
  // The rows the document gives: every one, with its value where it is known.
  const key = rule.list ?? rule.configured;
  const readsRows = (entryOf(fact)?.lists ?? []).some((list) => list.path.split(".").pop() === key);
  const given = new Map();
  // Each row in the order the document gives them, which is the container's:
  // by its name, or as a row whose name was not read.
  const givenOrder = [];
  let listUnread;
  if (!readsRows) unread.push("the mapping reads its env only from the configuration, which does not show a row a `dynamic` block writes");
  else {
    const why = reasonOf(withheldSpots(fact, key, place).map(({ why: reason }) => reason));
    if (why) {
      listUnread = `its env list is ${why}, in whole or in part, and was not read`;
      unread.push(listUnread);
    }
    for (const row of inContainer(fact.attrs[key])) {
      const name = row[rule.name];
      const nameWhy = hiddenField(row, rule.name);
      if (typeof name === "string" && name !== "") {
        given.set(name, [...(given.get(name) ?? []), row]);
        givenOrder.push({ name, row });
      } else if (nameWhy) {
        const unnamed = `the name of a row of its env list is ${nameWhy} and was not read`;
        unread.push(unnamed);
        givenOrder.push({ unread: unnamed, row });
      }
    }
  }
  // The configuration's rows: a literal or a secret as the source wrote it,
  // and what a value is taken from.
  const written = new Map();
  const writtenOrder = [];
  if (rule.configured !== undefined && !unpaired) {
    for (const row of inContainer(fact.attrs.configured?.[rule.configured])) {
      const name = row[rule.name]?.constant;
      if (typeof name === "string" && name !== "") {
        written.set(name, [...(written.get(name) ?? []), row]);
        writtenOrder.push({ name });
      } else if (!readsRows) {
        // A row named by an expression is in the rows given, by its name, where they are read.
        const unnamed = "a row of its env list is named by an expression, and the rows as the plan gives them are not read";
        unread.push(unnamed);
        writtenOrder.push({ unread: unnamed });
      }
    }
  }
  const read = (name, expand) => {
    const valueRows = given.get(name) ?? [];
    const sourceRows = written.get(name) ?? [];
    return valueRows.length > 1 || sourceRows.length > 1
      ? notShown("it is set more than once in its container")
      : oneVariable(valueRows[0], sourceRows[0], rule, fact, facts, addressed, expand);
  };
  // kubelet expands each value from the rows before it, in the container's
  // order: the document's, where its rows are read. A row not read may set
  // any name, so from it on no reference is resolved, nor anywhere in a list
  // read only in part.
  const variables = new Map();
  if (scope) {
    scope.blind = readsRows ? listUnread : unread[0];
    for (const step of readsRows ? givenOrder : writtenOrder) {
      if (step.row) scope.before.set(step.row, { held: new Map(scope.held), blind: scope.blind });
      if (step.unread !== undefined) {
        scope.blind ??= step.unread;
        continue;
      }
      const variable = read(step.name, kubeletValue(scope));
      variables.set(step.name, variable);
      scope.held.set(step.name, heldBy(variable));
    }
  }
  // In the order the source writes them, then any only the document gives (a
  // `dynamic` block's): a provider may give a set of rows in an order of its own.
  for (const name of new Set([...written.keys(), ...given.keys()])) {
    // A row the walk does not reach (one the configuration writes and the
    // document does not give) is in a place in the list that is not shown.
    const variable = variables.get(name) ??
      read(name, scope ? kubeletValue({ held: new Map(), blind: scope.blind ?? "where it is in its env list is not shown" }) : AS_WRITTEN);
    rows.set(name, variable.shown);
    drafted.push({ name, ...variable.drafted });
  }
  return {
    rows,
    drafted,
    unread: unread.length ? [...new Set(unread)].join("; ") : undefined,
    only: rule.only === true,
    scope,
  };
}

/** A variable whose value is not shown exactly, so it is not carried: why, in both views. `from` is what it is taken from. */
const notShown = (why, from = []) => ({ shown: { unknown: why }, drafted: { kind: "unknown", from, why } });

/**
 * One variable, from the row the document gives (`given`) and the row the
 * configuration writes (`source`), either of which may be missing: what it is
 * (`shown`) and what of it can be carried (`drafted`). `expand` gives a value
 * as the process is started with it: as written, or as kubelet gives it
 * (`kubeletValue`).
 */
function oneVariable(given, source, rule, fact, facts, addressed, expand = AS_WRITTEN) {
  // Text, exactly, as the process is started with it. An address is carried
  // as one wherever it came from; other text is carried only as the literal
  // the source writes (`written`), and only where what kubelet expands in it
  // is carried too.
  const exactly = (value, written, otherwise, given) => {
    const started = expand(value);
    if (started.unknown) return notShown(started.unknown);
    const { text } = started;
    const dialled = addressedBy(text, fact, facts, addressed);
    if (dialled) {
      return {
        shown: { text },
        drafted: { kind: "workload", to: dialled.target.name, section: entryOf(dialled.target).report.section, path: dialled.path },
      };
    }
    const varying = [...new Set(started.refs.filter((ref) => !ref.carried).map((ref) => `$(${ref.name})`))];
    if (written && varying.length) {
      return { shown: { text }, drafted: { kind: "unknown", from: [], why: `it holds ${varying.join(" and ")}, which kubelet expands to text that may differ by environment` } };
    }
    return { shown: { text }, drafted: written ? { kind: "constant", value: text, ...(given ? { given } : {}) } : otherwise };
  };
  // An object held whole is one expression (ADR-0073, amendment of
  // 2026-11-23): the configuration says what it takes from, and not which
  // value took what. So what is in it is written out only where the object
  // takes from nothing. With no configuration for it (a state), where a value
  // came from is not known.
  const object = rule.list === undefined ? undefined : fact.attrs.takenFrom;
  const objectFrom = object ? namedIn(object) : [];
  const writtenOut = object !== undefined && objectFrom.length === 0;
  const secret = secretOf(given, source, rule, fact, writtenOut && !object.given);
  if (secret) return secret;
  if (given?.[PRESENT_BLOCKS]?.[rule.from]) return notShown("its value is taken from something cloister does not read, such as a ConfigMap or a field of the pod");
  const knownValue = () => {
    if (!given) return {};
    const why = hiddenField(given, rule.value);
    if (why) return { withheld: why };
    const value = given[rule.value];
    // A row without text that takes its value from nowhere else is an empty
    // one, where the mapping says what would show that it does (`from`).
    if (value === undefined) return rule.from === undefined ? {} : { value: "" };
    return typeof value === "string" ? { value } : { withheld: "given as something other than text" };
  };
  if (source) {
    const value = source[rule.value];
    if (value !== undefined && Object.hasOwn(value, "constant")) return exactly(String(value.constant), true);
    if (value !== undefined) {
      // Taken from elsewhere: the value is what the document says it is,
      // where it knows it, and is carried only as an address. Where it does
      // not, a value taken from exactly one workload is drafted as that
      // workload's address, and what may follow it is not known. One that
      // differs with nothing is the source's own text, and is carried.
      const from = namedIn(value);
      const known = knownValue();
      if (known.value !== undefined) return exactly(known.value, from.length === 0, { kind: "unknown", from, why: `it is taken from ${takenFrom(value)}, which may differ by environment` }, value.given);
      const targets = value.references.map((address) => facts.find((f) => f.address === address)).map((f) => (answers(f) ? standsFor(f, facts) : undefined));
      const workloads = targets.filter((f) => f && entryOf(f)?.report?.bundle);
      const one = workloads.length === 1 && targets.length === 1 && value.unresolved.length === 0;
      const said = notShown(`its value is taken from ${takenFrom(value)}, and ${known.withheld ? `is ${known.withheld}` : "these inputs do not show it"}`, from);
      return one ? { ...said, drafted: { kind: "workload", to: workloads[0].name, section: entryOf(workloads[0]).report.section } } : said;
    }
  }
  // No configuration says how its value is written: a state, an object held
  // whole, or a row a `dynamic` block writes. It is shown, and not whether it
  // is the same in every environment.
  const known = knownValue();
  if (known.withheld) return notShown(`its value is ${known.withheld} and was not read`);
  if (known.value !== undefined) {
    return exactly(known.value, writtenOut, { kind: "unknown", from: objectFrom, why: rule.list !== undefined
      ? `its value is written in an object that takes values from ${objectFrom.length ? objectFrom.join(", ") : "something these inputs do not show"}, and the configuration does not say which of them, if any, it came from`
      : `${source ? "the configuration writes no value for it, and it is empty here" : "these inputs show its value and not how it is written"}, so whether it is the same in every environment is not known` }, object?.given);
  }
  return notShown(source ? "the configuration writes no value or secret for it, and the plan shows none" : "these inputs do not show its value, or where it comes from");
}

/**
 * The secret one variable is read from, in both views, or why it is not known
 * which one. Undefined where neither row says that it reads one.
 *
 * Its name and its key are each as the configuration writes them out, which is
 * read where the document withholds the row. Otherwise they are what the
 * document's own row has, wherever the configuration takes them from, and where
 * there is no configuration of it: a state, or a row a `dynamic` block writes
 * (ADR-0074 §4, amendment of 2027-01-01). `writtenOut` is whether what the
 * document gives is known to be written out all the same.
 *
 * The name may be one that the workload itself gives a secret (an alias): the
 * secret is then the one it stands for, by the name the document gives that.
 */
function secretOf(given, source, rule, fact, writtenOut) {
  const part = (field) => {
    const expression = source?.[field];
    const constant = expression !== undefined && Object.hasOwn(expression, "constant") ? String(expression.constant) : undefined;
    if (constant) return { text: constant, written: true };
    if (typeof given?.[field] === "string") return { text: given[field], written: writtenOut || (expression !== undefined && namedIn(expression).length === 0 && !expression.given) };
    const hidden = given && hiddenField(given, field);
    if (expression === undefined || constant === "") return { hidden };
    return { taken: `is taken from ${takenFrom(expression)}, and ${hidden ? `is ${hidden}` : "these inputs do not show it"}` };
  };
  const [name, key] = [part(rule.secret), part(rule.secretVersion)];
  if (name.taken) return notShown(`it reads a secret whose name ${name.taken}`);
  if (name.text === undefined) {
    if (name.hidden) return notShown(`the secret it may read is ${name.hidden} and was not read`);
    return source?.[rule.secret] === undefined ? undefined : notShown("it reads a secret, and the configuration writes no name for it");
  }
  if (key.taken) return notShown(`it reads a secret at a key or version that ${key.taken}`);
  if (key.hidden) return notShown(`the key of the secret it reads is ${key.hidden} and was not read`);

  const aliases = rule.secretManager?.aliases;
  // Where a plan knows the block with them only after apply, as a whole,
  // nothing is written in it, and a provider names no secret. A `dynamic`
  // block whose rows are not known yet looks the same. That there is no such
  // name is therefore assumed, and said to be, as a port is (bundleOf).
  const assumed = aliases && isBlockAfterApply(fact, aliases.map) ? `that it gives no secret a name of its own, in ${aliases.key}, is assumed, since the plan knows that only after apply` : undefined;
  const why = aliases && !assumed && pathWithheld(fact, aliases.map);
  if (why) return notShown(`what it calls secrets itself, in ${aliases.key}, is ${why} and was not read, so which secret it reads is not known`);
  const aliased = aliases && aliasesIn(fact.attrs.maps?.[aliases.map]?.[aliases.key] ?? "").get(name.text);
  const secret = aliased ?? name.text;
  const written = name.written && aliased === undefined && (key.text === undefined || key.written);
  return {
    shown: { secret, key: key.text ?? "", assumed },
    drafted: { kind: "secret", secret, version: key.text ?? "", written, ...(assumed ? { assumed } : {}) },
  };
}

/** The keys of the lists `entry` reads that `fact` withholds for `why`, in whole or in part. */
function listsWithheld(fact, entry, why) {
  return (entry.lists ?? []).map((list) => list.path.split(".").pop()).filter((key) =>
    withheldSpots(fact, key).some((spot) => spot.why === why) ||
    (fact.attrs[key] ?? []).some((row) => Object.values(hiddenIn(row)).includes(why)));
}

/**
 * The keys of the lists an edge is read from (the entry's dials) that `fact`
 * withholds for `why` where a dial reads: the list, or the field of a row the
 * dial takes its value from. An image or a port that is not read holds no
 * edge, so it is not why one was not found. What holds the names of Cloud SQL
 * instances is called that: the provider's own key for it is another for each.
 */
function dialsWithheld(fact, entry, why) {
  const keys = [];
  for (const dial of entry.report.dials ?? []) {
    const field = dial.value ?? dial.strings;
    const unread = dial.map !== undefined ? pathWithheld(fact, dial.map) === why : withheldSpots(fact, dial.list).some((spot) => spot.why === why) ||
      (fact.attrs[dial.list] ?? []).some((row) => hiddenField(row, field) === why);
    const key = dial.names === undefined ? dial.list : "list of Cloud SQL instances";
    if (unread && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** The report's declared sections. Exported for the draft, which reads the same resources. */
export const sectionsOf = (facts, kind, options) => declaredSections(facts, kind, options);

/**
 * `registry` is the mappings the facts were read with (importFacts returns
 * it): its entries declare the sections, in their order, and each section
 * holds the facts its entry read. `containers` is the container the operator
 * named for a workload, by the workload's name (`inspect --draft --container`).
 * `databases` is the connection names of the Cloud SQL instances cluster.toml
 * names: a text may hold one that no resource here is. `projects` is what the
 * facts show of each project of Google's.
 */
function declaredSections(facts, kind, { withRun = false, registry = SHIPPED, containers = new Map(), databases = [], projects = projectsIn(facts) } = {}) {
  const readBy = (entry) => facts.filter((f) => entryOf(f) === entry);
  const entries = registry.mappedEntries();
  const sections = new Map();
  // host → the resources reached there, for every type that declares an address,
  // and the hosts that are a database's private address.
  const addressed = new Map();
  const inNetwork = new Set();
  // host → a service on Cloud Run that these inputs look up, which is no resource of theirs.
  const lookedUp = new Map();
  // A database that several of these resources are is listed once, and is at each address of any of them.
  const firstOf = firstOfEach(facts);
  for (const [, entry] of entries) {
    const said = entry.report ?? entry.lookedUp;
    if (!said) continue;
    for (const fact of readBy(entry)) {
      const hosts = [];
      // One address attribute, or several; a list of strings is every URL it answers on.
      for (const attr of [].concat(said.address ?? [])) {
        const value = fact.attrs[attr];
        for (const one of Array.isArray(value) ? value : [value]) hosts.push(addressHost(one));
        if (attr === said.cloudSql?.private) inNetwork.add(addressHost(value));
      }
      // Names a resource answers to that are built, not stored: a cluster
      // DNS name is made of a Service's name and namespace.
      for (const template of said.hosts ?? []) hosts.push(fillHost(template, fact));
      // And the one Google gives a service by its name and its project's number.
      const service = cloudRunOf(fact, projects);
      if (service) hosts.push(cloudRunHost(service));
      for (const host of hosts.filter(Boolean)) {
        if (entry.lookedUp) lookedUp.set(host, { cloudRun: service, inside: insideOf(fact, false) });
        else addressed.set(host, [...new Set([...(addressed.get(host) ?? []), firstOf(fact)])]);
      }
    }
  }
  // The service on Cloud Run that `host` is an address of, where no resource here has it.
  const serviceAt = (host) => {
    const cloudRun = cloudRunAt(host, projects);
    return lookedUp.get(host) ?? (cloudRun && { cloudRun, inside: null });
  };
  const known = new Set([...databases, ...connectionNames(facts)]);
  for (const [type, entry] of entries) {
    if (!entry.report) continue;
    const accessTypes = entries.filter(([, e]) => e.access && (e.relations ?? []).some((r) => r.toType === type));
    const labels = [...new Set(accessTypes.flatMap(([, e]) => Object.values(e.access.roles)))];
    const resources = readBy(entry).filter((fact) => firstOf(fact) === fact).map((fact) => {
      const access = [];
      for (const [, accessEntry] of accessTypes) {
        const rule = accessEntry.access;
        for (const row of readBy(accessEntry)) {
          const role = row.attrs[rule.role];
          // A member row names one principal; a binding names a list of them.
          const who = rule.principals ?? rule.principal;
          const principals = rule.principals !== undefined ? row.attrs[rule.principals] ?? [] : [row.attrs[rule.principal]];
          // A role or a principal the document has and does not give is not
          // one it does not grant: the row is said, unread, and with why
          // (ADR-0073, amendment of 2026-12-04). A role not read may be any.
          const roleUnread = pathWithheld(row, rule.role);
          const whoUnread = pathWithheld(row, who);
          // Own property only: the role comes from the document.
          if (!roleUnread && (typeof role !== "string" || !Object.hasOwn(rule.roles, role))) continue;
          if (!resolveRelations(row, facts, kind).some((r) => r.to?.address === fact.address)) continue;
          const label = roleUnread ? "" : rule.roles[role];
          // A grant made under a condition holds only when the condition does,
          // and cloister does not evaluate one. It is never evidence that the
          // grant holds, and it is said to be conditional.
          const conditional = rule.condition !== undefined && row.attrs.present?.[rule.condition] === true;
          const notRead = roleUnread ? { unread: rule.role, unreadReason: roleUnread } : whoUnread ? { unread: who, unreadReason: whoUnread } : null;
          if (notRead) {
            const named = whoUnread ? [] : principals.filter((p) => typeof p === "string" && p !== "");
            for (const principal of named.length ? named : [""]) {
              access.push({ label, principal, public: false, ...(conditional ? { conditional: true } : {}), ...notRead });
            }
            continue;
          }
          for (const principal of principals) {
            if (typeof principal !== "string" || principal === "") continue;
            if (access.some((a) => a.label === label && a.principal === principal && (a.conditional === true) === conditional)) continue;
            access.push({ label, principal, public: (rule.publicPrincipals ?? []).includes(principal), ...(conditional ? { conditional: true } : {}) });
          }
        }
      }
      // A setting that turns the check off grants the label to anyone the
      // network lets through. The plan says so, so it is read as that, as a
      // public member row would be (Cloud Run's invoker_iam_disabled).
      const unchecked = entry.report.unchecked;
      if (unchecked && fact.attrs[unchecked.attr] === true) {
        access.push({ label: unchecked.label, principal: `anyone, since ${unchecked.attr} is true`, public: true, setting: true });
      } else if (unchecked && pathWithheld(fact, unchecked.attr)) {
        // Whether the check is off is not known, so neither is who may call it.
        access.push({ label: unchecked.label, principal: "", public: false, unread: unchecked.attr, unreadReason: pathWithheld(fact, unchecked.attr), setting: true });
      }
      const { dials, services, onlyThrough } = dialsOf(fact, entry, facts, kind, { addressed, firstOf, inNetwork, known, projects, serviceAt });
      const instance = instanceOf(fact);
      const cloudRun = cloudRunOf(fact, projects);
      return {
        name: fact.name,
        attrs: Object.fromEntries(entry.report.show.map((attr) => [attr, fact.attrs[attr] ?? ""])),
        access,
        dials,
        // The Services it names by a cluster DNS name, among the inputs or not,
        // and the dials it makes only through such names.
        services,
        onlyThrough,
        // A type that declares what it dials is a workload: it can be the
        // source of a connection.
        dialer: Boolean(entry.report.dials),
        // Who it runs as, in the form an access row names a principal, when
        // the mapping says where that is and the document states it.
        identity: principalOf(fact, entry.report.bundle?.identity),
        // Why it is not stated, when the document has it and does not give it.
        identityWithheld: entry.report.bundle?.identity ? pathWithheld(fact, entry.report.bundle.identity.attr) ?? "" : "",
        // What a bundle drafted from this resource would hold (ADR-0074 §3),
        // for a type whose mapping says it is a workload.
        bundle: entry.report.bundle ? bundleOf(fact, entry.report.bundle, facts, withRun, { addressed, projects, serviceAt }, containers.get(fact.name)) : null,
        // A list the document marks sensitive, or the plan knows only after
        // apply, is not read, in whole or in part. Say so: "no edge found"
        // would otherwise read as "no edge".
        withheld: listsWithheld(fact, entry, SENSITIVE),
        knownAfterApply: listsWithheld(fact, entry, AFTER_APPLY),
        // Of those, the ones an edge is read from, where it would be: what
        // explains an edge not found, by why.
        dialsUnread: { [SENSITIVE]: dialsWithheld(fact, entry, SENSITIVE), [AFTER_APPLY]: dialsWithheld(fact, entry, AFTER_APPLY) },
        // For a database Cloud SQL runs: which one it is, and what it runs.
        ...(instance ? { instance, engine: engineOf(fact) } : {}),
        // For a service Cloud Run runs: which one it is.
        ...(cloudRun ? { cloudRun } : {}),
      };
    });
    if (resources.length === 0) continue;
    const title = entry.report.section;
    const section = sections.get(title) ?? { title, accessLabels: [], resources: [] };
    for (const label of labels) if (!section.accessLabels.includes(label)) section.accessLabels.push(label);
    section.resources.push(...resources.map((r) => ({ ...r, accessLabels: labels })));
    sections.set(title, section);
  }
  return [...sections.values()];
}

/** A route pattern's host: the text before the first "/". Null when it holds a wildcard. */
function routeHost(pattern) {
  const host = pattern.split("/")[0];
  return host === "" || host.includes("*") ? null : host;
}

/**
 * Declared connections beside the edges the inputs imply.
 *
 * A bundle and a resource are the same thing when they have the same name,
 * exactly. Nothing else joins them. Three findings, with the same meanings
 * the binding findings have:
 *
 *   evidenced   a declared connection's source is started with something that
 *               names its target.
 *   unknown     no such thing was found in THESE inputs. That is absence of
 *               evidence: the address may come from a secret, or a file.
 *   undeclared  a declared bundle dials something, and cluster.toml declares
 *               no connection for it. Reported, never adopted.
 *
 * A port's `expose` is compared the same way with what the inputs say about
 * reaching the workload from outside its network, where a mapping names that
 * setting: evidenced, unknown, or `contradicted` when the two disagree.
 *
 * `unlisted` is the workloads in the inputs that cluster.toml has no bundle
 * for: with a hand-written cluster.toml, the services nobody added.
 *
 * A connection whose source is a Worker in these inputs is checked by the
 * Worker's bindings instead (`connectionRefs`), since a Worker reaches a
 * target through a binding and is started with nothing that names one.
 * `workerBundles` names those sources, and `unjoined` the bundles a Worker
 * here matches without being known to be theirs (`joinWorkers`).
 *
 * A connection between two bundles of one workerd is `unknown` too, by what
 * it is: a service binding in that host's workerd config (ADR-0089 §4).
 */
/**
 * Resources joined to bundles by name (ADR-0074 §4). With --env, the name is
 * the one the bundle goes by in that environment: its placement row's
 * `name`, when it has one. Everything that reads the join then speaks in
 * bundle names, so a resource called `orders-api-prod` is the bundle
 * `orders`. And a resource called `orders` there is not: that bundle goes by
 * another name in that environment, and a name means one thing in one.
 *
 * A Worker inside another bundle's workerd is no workload: it runs in its
 * host's process (ADR-0089 §3). So no resource is that bundle, whatever the
 * resource is called, and a workload by its name is one cluster.toml does
 * not list.
 */
function joinByName(sections, cluster, env) {
  const hostedIn = new Map((cluster?.bundles ?? []).filter(isHosted).map((b) => [b.name, hostNameOf(b)]));
  const bundles = new Set((cluster?.bundles ?? []).filter((b) => !isHosted(b)).map((b) => b.name));
  const called = new Map();
  const goesBy = new Map();
  const renamed = [];
  for (const b of cluster?.bundles ?? []) {
    const checkable = checkableBundle(b);
    if (env !== undefined) {
      const name = placementName(checkable, env);
      if (name !== null && name !== b.name) {
        called.set(name, b.name);
        goesBy.set(b.name, name);
      }
    } else if ((checkable.placements ?? []).some((p) => (p.name ?? "") !== "")) {
      renamed.push(b.name);
    }
  }
  // The bundle a name in the inputs is in this environment, or null. A
  // resource keeps its own name; `bundleName` is what it joins by.
  const bundleCalled = (name) => (called.has(name) ? called.get(name) : bundles.has(name) && !goesBy.has(name) ? name : null);
  // A bundle is what runs: a database or a queue of its name is not it.
  const runs = new Set(sections.flatMap((s) => s.resources.filter((r) => r.bundle).map((r) => `${s.title}\u0000${r.name}`)));
  const resources = sections.flatMap((s) => s.resources.map((r) => ({
    ...r,
    bundleName: bundleCalled(r.name),
    dials: (r.dials ?? []).map((d) => ({ ...d, runs: runs.has(`${d.section}\u0000${d.to}`) })).map((d) => ({ ...d, bundleName: d.runs ? bundleCalled(d.to) : null })),
    section: s.title,
  })));
  return {
    resources,
    renamed,
    bundleCalled,
    // The workloads of a bundle's name. A Kubernetes Service, a namespace or
    // a database may have it too, and runs nothing.
    named: (bundleName) => resources.filter((r) => r.bundleName === bundleName && r.bundle),
    // A bundle by the name it is looked for by here, and why a name in the
    // inputs is no bundle: none has it, or the bundle that does goes by another.
    lookedFor: (bundleName) => (goesBy.has(bundleName) ? `"${goesBy.get(bundleName)}" (what "${bundleName}" is called in "${env}")` : `"${bundleName}"`),
    noBundle: (name) => (goesBy.has(name)
      ? `has no bundle called "${name}" in "${env}": the bundle "${name}" goes by "${goesBy.get(name)}" there`
      : hostedIn.has(name)
        ? `has no workload named "${name}": the bundle "${name}" is a Worker inside "${hostedIn.get(name)}"'s workerd, and runs in that bundle's process`
        : `has no bundle named "${name}"`),
  };
}

function compareConnections(join, cluster, env, projects, workerBundles = new Set(), unjoined = new Map()) {
  const { resources, renamed, named, bundleCalled, lookedFor, noBundle } = join;
  // The bundle whose workload dials a connection: the one that declares it,
  // or the host of a Worker inside one, whose process dials it (ADR-0089 §4).
  // A connection is named by what declares it, and looked for in the
  // workload that dials it.
  const byName = new Map((cluster?.bundles ?? []).map((b) => [b.name, b]));
  const dialerFor = (c) => dialerOf(c, byName);
  const inside = (c, dialer) => (dialer === c.from ? "" : `, whose workerd runs the Worker "${c.from}",`);
  const declared = [];
  // Of those that reach a database Cloud SQL runs: which one, and the wire.
  const databases = new Map();
  // Of those that reach a service on Cloud Run that cloister does not place: which one.
  const services = new Map();
  // Of those that reach a bundle: whose port cluster.toml lets callers of any kind reach.
  const forAnyone = new Set();
  for (const c of cluster?.connections ?? []) {
    for (const t of c.targets ?? []) {
      if (env !== undefined && t.env !== env) continue;
      const row = { from: c.from, name: c.name, env: t.env, ...farEnd(t) };
      declared.push(row);
      if (row.cloudSql) databases.set(row, { database: instanceNamed(row.cloudSql.instance), appProtocol: c.appProtocol });
      if (row.cloudRun) services.set(row, cloudRunTarget(t, projects));
      if (isBundleTarget(t) && portsFor(checkableBundle(byName.get(t.bundle)), t.env).find((p) => p.name === t.port).expose === "edge") forAnyone.add(row);
    }
  }
  /** Whether dial `d` is to a service on Cloud Run that no workload here is known to be. */
  const elsewhere = (d) => d.section === "" && d.cloudRun !== undefined;
  /**
   * What these inputs show of such a service beside `bundle` (`besideBundle`), or
   * null where it is none of that bundle's: it goes by another name, or its name
   * is not given and the rest of it is another's.
   */
  const inPlaceOf = (bundle, { cloudRun }) => {
    if (cloudRun.name !== "" && bundleCalled(cloudRun.name) !== bundle) return null;
    const beside = besideBundle(cloudRun, bundle, join);
    return cloudRun.name === "" && beside.is ? null : beside;
  };
  /** Whether dial `d` is to what connection `c` reaches, or null where these inputs do not show enough to say. */
  const isTo = (c, d) => {
    const { database } = databases.get(c) ?? {};
    if (database) return d.instance ? sameInstance(d.instance, database) : false;
    if (services.has(c)) return d.cloudRun ? sameCloudRun(d.cloudRun, services.get(c)) : false;
    return c.to !== "" && elsewhere(d) ? (inPlaceOf(c.to, d)?.unknown ? null : false) : d.bundleName === c.to;
  };
  const inSecret = secretBorne(cluster?.bundles, env);
  const findings = [];
  // Without --env there is no one environment to take a name from.
  if (renamed.length) {
    findings.push({
      kind: "unknown",
      unchecked: true,
      reason: `${renamed.map((n) => `"${n}"`).join(", ")} ${renamed.length === 1 ? "goes" : "go"} by another name in some environment; pass --env <name> so resources are matched by it`,
    });
  }
  // With --env, what cluster.toml places in that environment beside what the
  // inputs hold. A name matches only exactly (ADR-0074 §4). Where the two
  // named their workloads differently nothing joined: the workloads were
  // listed as having no bundle, and the report found nothing to say (#389).
  if (env !== undefined && cluster) {
    if (!environmentsOf(cluster).has(env)) {
      findings.push({
        kind: "unknown",
        unchecked: true,
        reason: `cluster.toml places nothing in "${env}", so no workload in these inputs could be matched to a bundle. A bundle that runs there needs a "${env}" placement row, with name = "<what it is called there>" when that is not its own name`,
      });
    } else {
      for (const b of cluster.bundles ?? []) {
        const row = (checkableBundle(b).placements ?? []).find((p) => p.env === env);
        // A constructed placement is built by cloister, so no input describes it.
        if (!row || !FORWARDED_KINDS.includes(row.kind) || named(b.name).length) continue;
        const name = row.name || b.name;
        findings.push({
          kind: "unknown",
          placement: { bundle: b.name, env, name },
          reason: `it is placed ${row.kind} in "${env}", and no workload in these inputs is named "${name}". If it goes by another name there, its "${env}" placement row says so: name = "<that name>"`,
        });
      }
    }
  }
  for (const connection of declared) {
    // What a database runs is its own, whatever its caller is given of it.
    const { database, appProtocol } = databases.get(connection) ?? {};
    const engine = database && resources.find((r) => r.instance && sameInstance(r.instance, database))?.engine;
    if (engine && appProtocol.startsWith("art.") && engine.appProtocol !== appProtocol) {
      findings.push({ kind: "contradicted", connection, reason: `the instance runs ${engine.version}, which does not speak ${appProtocol}` });
      continue;
    }
    if (workerBundles.has(connection.from)) {
      // Checked through the Worker's bindings, by the env rows bound to it.
      const bound = envRowsOf(declaredBundle(cluster, connection.from)).filter((row) => row.connection === connection.name);
      if (bound.length === 0) {
        findings.push({ kind: "unknown", connection, reason: `"${connection.from}" is a Worker in these inputs, and no env row is bound to connection "${connection.name}", so there is no binding name to look for` });
      }
      continue;
    }
    if (unjoined.has(connection.from)) {
      // A Worker here may be it, and which is not known: neither "no Worker
      // of its name" nor a binding of one is a thing these inputs show.
      findings.push({ kind: "unknown", connection, reason: `"${connection.from}" is joined to no Worker: ${unjoined.get(connection.from)}, so no Worker's bindings were read for it` });
      continue;
    }
    const shared = sharedHost(cluster, connection.from, connection.to);
    if (shared !== null) {
      // No workload dials this edge: it does not leave the process. The
      // source always names a Worker, and is not one in these inputs.
      const worker = declaredBundle(cluster, connection.from)?.workerdServiceName ?? "";
      findings.push({
        kind: "unknown",
        connection,
        reason: `"${connection.from}" and "${connection.to}" run in one workerd, "${shared}"'s, so this edge is a service binding in that bundle's workerd config, and no input here is a workerd config` +
          (worker === "" ? "" : `. A Worker "${worker}" in the inputs is checked by its bindings (pass --wrangler <file>)`),
      });
      continue;
    }
    const from = dialerFor(connection);
    const sources = named(from);
    if (sources.length === 0) {
      // A source that declares the Worker it runs as is checked by that
      // Worker's bindings when the Worker is in the inputs. It is not, so say
      // which Worker was looked for as well, by the name the bundle declares.
      const worker = declaredBundle(cluster, connection.from)?.workerdServiceName ?? "";
      const runs = from === connection.from ? "it" : `"${connection.from}"`;
      const alsoWorker = worker === "" ? "" : `, and no Worker "${worker}", the one ${runs} runs as (pass --wrangler <file>)`;
      const where = from === connection.from ? "" : `, the workload the Worker "${connection.from}" runs inside`;
      findings.push({ kind: "unknown", connection, reason: `no workload named ${lookedFor(from)} in these inputs${where}${alsoWorker}` });
      continue;
    }
    if (sources.length > 1) {
      findings.push({ kind: "unknown", connection, reason: `more than one workload named ${lookedFor(from)} in these inputs (${sources.map((r) => r.section).join(", ")})` });
      continue;
    }
    const [source] = sources;
    const service = connection.service ?? null;
    // A Service is evidenced by a dial at its port, or at no port the text
    // gives. A dial to it at another port is not this connection.
    const atService = service ? (source.services ?? []).filter((d) => d.name === service.name && d.namespace === service.namespace) : [];
    const dial = service ? atService.find((d) => d.port === null || d.port === service.port) : source.dials.find((d) => isTo(connection, d));
    const maybe = source.dials.find((d) => isTo(connection, d) === null);
    const cloudRun = services.get(connection);
    // A Cloud Run service that has the bundle's name, and is another here.
    const another = connection.to === "" ? undefined : source.dials.find((d) => elsewhere(d) && inPlaceOf(connection.to, d)?.is);
    const target = service ? serviceLabel(service) : database ? instanceLabel(connection.cloudSql.instance) : cloudRun ? cloudRunLabel(connection.cloudRun) : `"${connection.to}"`;
    const uncarried = dial && notCarried(from, target, source.bundle.network, dial);
    if (uncarried) {
      findings.push({ kind: "unknown", connection, reason: uncarried });
    } else if (dial) {
      findings.push({ kind: "evidenced", connection, dial: { section: dial.section, by: dial.by, where: dial.where } });
    } else if (atService.length) {
      const ports = [...new Set(atService.map((d) => d.port))].join(" and ");
      findings.push({
        kind: "unknown",
        connection,
        reason: `"${from}"${inside(connection, from)} names ${target} at port ${ports} (${atService.map(dialHow).join(", ")}), and the connection reaches port ${service.port}`,
      });
    } else if (maybe) {
      const [called, why] = database ? [instanceCalled(maybe.instance), "which may be this one"]
        : [cloudRunCalled(maybe.cloudRun), cloudRun ? `which may be this one: ${undecided(maybe.cloudRun, cloudRun)}` : inPlaceOf(connection.to, maybe).unknown];
      findings.push({ kind: "unknown", connection, reason: `"${from}"${inside(connection, from)} dials ${called} (${dialHow(maybe)}), ${why}` });
    } else if (another) {
      findings.push({ kind: "unknown", connection, reason: `"${from}"${inside(connection, from)} dials ${cloudRunCalled(another.cloudRun)} (${dialHow(another)}), and "${connection.to}" in these inputs is ${inPlaceOf(connection.to, another).is}` });
    } else if (connection.to !== "" && named(connection.to).length === 0) {
      // What is no bundle need not be among the inputs: a Service cloister does
      // not place is known by its cluster DNS name, a database Cloud SQL runs by
      // its connection name, and a service on Cloud Run by an address of it.
      findings.push({ kind: "unknown", connection, reason: `no workload named ${lookedFor(connection.to)} in these inputs` });
    } else {
      const withheld = notReadClause(source.dialsUnread[SENSITIVE], SENSITIVE) + notReadClause(source.dialsUnread[AFTER_APPLY], AFTER_APPLY);
      const declaredIn = inSecret.get(`${connection.from}\u0000${connection.name}`);
      if (declaredIn) {
        // Still unknown: nothing was observed. But the operator has said
        // where the address is, and that is why nothing could be.
        findings.push({ kind: "unknown", connection, declaredIn, reason: `cluster.toml says its address is in secret "${declaredIn.secret}" (env ${declaredIn.env}). A secret's value is never read, so this edge is declared, not observed` });
      } else {
        findings.push({ kind: "unknown", connection, reason: `nothing "${from}"${inside(connection, from)} is started with names ${target}${service ? ` (${serviceHost(service)})` : ""} in these inputs${withheld}` });
      }
    }
  }
  // The Services the declaration names as targets cloister does not place. A
  // cluster DNS name of one is known to be no bundle's. Any other may be a
  // bundle's Service, by a name these inputs do not join, so it is not judged.
  const serviceKey = (name, namespace) => `${name}\u0000${namespace}`;
  const unplacedServices = new Set(declared.filter((c) => c.service).map((c) => serviceKey(c.service.name, c.service.namespace)));
  /**
   * Whether a connection of the bundle that `resource` is says what there is to
   * say of `dial`: it reaches what is dialled, or it may, and no other dial here
   * is to what it reaches. A service on Cloud Run that has a bundle's name, and
   * may be that bundle's, is taken for it whatever else is dialled.
   */
  const saidOf = (resource, dial) => declared.filter((c) => dialerFor(c) === resource.bundleName).some((c) => {
    const reached = isTo(c, dial);
    return reached || (reached === null && ((c.to !== "" && dial.cloudRun.name !== "") || !resource.dials.some((d) => isTo(c, d))));
  });
  /**
   * Whether a dial to such a service is listed and not judged: cluster.toml has
   * no way to declare it of a workload that runs elsewhere than on Cloud Run, and
   * it may be the workload's own address.
   */
  const onlyListed = (resource, dial) => resource.bundle.placement !== "cloudRun" || (resource.cloudRun !== undefined && sameCloudRun(dial.cloudRun, resource.cloudRun) !== false);
  /** Why cluster.toml has no connection for `dial`, and what it would take. */
  const notDeclared = (bundleName, dial) => {
    if (dial.bundleName !== null || elsewhere(dial)) return "declares no such connection";
    if (dial.runs) return noBundle(dial.to);
    const kind = env === undefined ? null : placementFor(checkableBundle(byName.get(bundleName)), env);
    if (!dial.instance) return "has no way to declare it yet: a connection reaches a bundle, a Service cloister does not place, a database Cloud SQL runs or a Cloud Run service cloister does not place";
    return kind === null || kind === "cloudRun"
      ? "declares no such connection"
      : `has no way to declare it yet: only a bundle placed cloudRun may dial a database Cloud SQL runs, and "${bundleName}" is placed ${kind} in "${env}"`;
  };
  for (const resource of resources) {
    if (!resource.dialer || resource.bundleName === null) continue;
    for (const dial of resource.dials) {
      if (saidOf(resource, dial) || (elsewhere(dial) && onlyListed(resource, dial))) continue;
      // Made only through such Services: judged as them, below, and not as
      // the workload behind one.
      const through = resource.onlyThrough?.get(`${dial.section}\u0000${dial.to}`) ?? [];
      if (dial.bundleName === null && through.length > 0 && through.every((k) => unplacedServices.has(k))) continue;
      findings.push({
        kind: "undeclared",
        from: resource.bundleName,
        dial: {
          to: dial.bundleName ?? dial.to, section: dial.section, by: dial.by, where: dial.where,
          ...(dial.instance ? { instance: dial.instance } : {}), ...(elsewhere(dial) ? { cloudRun: dial.cloudRun } : {}),
        },
        reason: notDeclared(resource.bundleName, dial),
      });
    }
    for (const dial of resource.services ?? []) {
      const key = serviceKey(dial.name, dial.namespace);
      if (!unplacedServices.has(key)) continue;
      const mine = declared.filter((c) => dialerFor(c) === resource.bundleName && c.service && serviceKey(c.service.name, c.service.namespace) === key);
      if (mine.some((c) => dial.port === null || c.service.port === dial.port)) continue;
      findings.push({
        kind: "undeclared",
        from: resource.bundleName,
        dial: { to: "", section: "", by: dial.by, where: dial.where, service: { name: dial.name, namespace: dial.namespace, port: dial.port ?? 0 } },
        reason: mine.length
          ? `declares no connection to it at port ${dial.port}: ${mine.map((c) => `connection "${c.name}"${c.from === resource.bundleName ? "" : ` of the Worker "${c.from}"`} reaches port ${c.service.port}`).join(" and ")}`
          : "declares no such connection",
      });
    }
  }
  // Who the inputs let CALL each target, beside the declared connections.
  // An access row is the provider's own enforcement of an edge: it names a
  // principal, and a workload's principal is who it runs as.
  //
  // What a document can show is who IS granted. It cannot show that nobody
  // else is: a grant may be made in another module, at a wider scope, or by
  // hand. So a row is evidence for an edge, a public row contradicts a
  // private one, and the absence of a row is unknown, never "refused". Where
  // cluster.toml lets callers of any kind reach the port (expose = "edge"), a
  // public row is what it declares, and grants this caller too.
  for (const target of resources) {
    if (target.bundleName === null) continue;
    for (const label of target.accessLabels ?? []) {
      const rows = (target.access ?? []).filter((a) => a.label === label);
      const callers = declared.filter((c) => c.to === target.bundleName);
      const open = rows.filter((a) => a.public);
      // A row the document has and does not give, in part, may grant the
      // label to anyone: a role not read is any role.
      const unread = (target.access ?? []).filter((a) => a.unread && (a.label === label || a.label === ""));
      for (const connection of callers) {
        const access = { from: connection.from, to: connection.to, name: connection.name, env: connection.env, label };
        // Who calls is the workload that dials, and it runs as one principal
        // for every Worker inside it.
        const caller = dialerFor(connection);
        const sources = named(caller);
        const identity = sources.length === 1 ? sources[0].identity : "";
        const granted = (a) => `${a.principal}${a.conditional ? " (under a condition)" : ""}`;
        const anyone = forAnyone.has(connection);
        const admitting = rows.filter((a) => (identity !== "" && a.principal === identity) || (anyone && a.public));
        const held = admitting.find((a) => !a.conditional);
        if (open.length && !anyone) {
          findings.push({ kind: "contradicted", access, reason: `${label} is granted to ${open.map(granted).join(", ")}, so it is not only "${caller}" that may call it` });
        } else if (unread.length && !(anyone && held)) {
          findings.push({ kind: "unknown", access, reason: `${unread.map(unreadRow).join("; ")}, so who may call it is not known from these inputs` });
        } else if (held) {
          findings.push({ kind: "evidenced", access, principal: held.principal });
        } else if (admitting.length) {
          findings.push({ kind: "unknown", access, reason: `${label} is granted to ${admitting[0].principal} only under a condition, which cloister does not evaluate` });
        } else if (identity === "") {
          const why = sources.length === 1 ? sources[0].identityWithheld : "";
          findings.push({ kind: "unknown", access, reason: why ? `who "${caller}" runs as is ${why}, so it was not read` : `these inputs do not state who "${caller}" runs as` });
        } else {
          findings.push({ kind: "unknown", access, reason: `no ${label} row in these inputs names ${identity}; a row made elsewhere is not visible here` });
        }
      }
      // A row for a workload that declares no connection to this target.
      for (const row of rows.filter((a) => !a.public && !a.unread)) {
        const holder = resources.filter((r) => r.identity === row.principal);
        if (holder.length !== 1 || holder[0].bundleName === target.bundleName) continue;
        if (callers.some((c) => dialerFor(c) === holder[0].bundleName)) continue;
        const from = holder[0].bundleName ?? holder[0].name;
        const undeclared = target.bundle.runs === "job"
          ? `has no way to declare it yet: a connection reaches a port, and the job "${target.bundleName}" serves none`
          : "declares no such connection";
        findings.push({ kind: "undeclared", access: { from, to: target.bundleName, label }, reason: holder[0].bundleName !== null ? undeclared : noBundle(holder[0].name) });
      }
    }
  }
  // A port's `expose` beside what the inputs say about reaching the workload
  // from outside. Same name, same thing; same three-way answer.
  for (const b of cluster?.bundles ?? []) {
    const same = named(b.name).filter((r) => r.bundle?.exposure);
    if (same.length !== 1) continue;
    const { attr, setting, expose } = same[0].bundle.exposure;
    // With --env, the port as that environment's placement declares it.
    const ports = env === undefined ? b.ports ?? [] : portsFor(checkableBundle(b), env);
    for (const port of ports.filter((p) => p.expose === "cluster" || p.expose === "edge")) {
      const exposure = { bundle: b.name, port: port.name, expose: port.expose, section: same[0].section };
      if (expose === "") {
        const { why, withheld } = same[0].bundle.exposure;
        const unstated = withheld ? `its ${attr} is ${withheld}, so it was not read` : `these inputs do not state its ${attr}`;
        findings.push({ kind: "unknown", exposure, reason: setting === "" ? unstated : why ? `its ${attr} is ${setting}: ${why}` : `its ${attr} is ${setting}, which the mapping does not sort` });
      } else if (expose === port.expose) {
        findings.push({ kind: "evidenced", exposure, setting: `${attr} ${setting}` });
      } else {
        findings.push({
          kind: "contradicted",
          exposure,
          reason: expose === "edge"
            ? `its ${attr} is ${setting}, so it can be reached from outside`
            : `its ${attr} is ${setting}, so it cannot be reached from outside`,
        });
      }
    }
  }
  const unlisted = cluster ? resources.filter((r) => r.dialer && r.bundleName === null).map((r) => ({ name: r.name, section: r.section })) : [];
  return { declared, findings, unlisted };
}

/**
 * What each workload runs, beside what its bundle declares (ADR-0074 §4,
 * decisions 3 and 4). With --env only. A bundle is held to the one workload
 * the join names in that environment, where its placement row there is a
 * kind the inputs describe, and to the container its row names or the
 * inputs say serves.
 *
 * Each field is compared exactly: the kind it is placed as, `runs`, which
 * container it is, the image (by digest where both give one), the command
 * and arguments it is started with, each env row, and each port it is
 * reached on. A difference is `contradicted`, a value the bundle does not
 * hold is `undeclared`, and what the inputs do not show exactly is
 * `unknown`. A finding names the field, never the value: an argument or an
 * env value may hold an address or worse, and the report is printed.
 *
 * `lock` is the parsed cluster.lock.toml: a bundle's image is the one every
 * placement runs, decided from cluster.toml and the lock (`decidedImage`,
 * ADR-0083 §1), by the digest the declaration writes or the lock pins.
 * `locked` holds the image as a locked run does (`compareImage`).
 */
function compareRuns(join, cluster, env, lock, locked, projects) {
  const findings = [];
  for (const b of cluster?.bundles ?? []) {
    const external = b.kind?.external;
    if (!external) continue;
    const checkable = checkableBundle(b);
    const row = checkable.placements.find((p) => p.env === env);
    // A constructed placement is built by cloister, so no input describes it.
    if (!row || !FORWARDED_KINDS.includes(row.kind)) continue;
    // No workload of its name is the placement finding compareConnections makes.
    const workloads = join.named(b.name);
    if (workloads.length === 0) continue;
    const name = placementName(checkable, env);
    if (workloads.length > 1) {
      findings.push({
        kind: "unknown",
        value: { bundle: b.name, workload: name, env, field: "workload", name: "", section: "" },
        reason: `more than one workload in these inputs is named ${join.lookedFor(b.name)} (${workloads.map((w) => w.section).join(", ")}), so which one runs it is not known`,
      });
      continue;
    }
    const [w] = workloads;
    const { run } = w.bundle;
    const at = (field, fieldName = "") => ({ bundle: b.name, workload: w.name, env, field, name: fieldName, section: w.section });
    const say = (field, fieldName, kind, basis) => findings.push({ kind, value: at(field, fieldName), ...basis });

    // What the placement row says, beside what the inputs describe.
    if (w.bundle.placement === row.kind) say("placement", "", "evidenced", { matched: `the inputs describe a ${row.kind} workload` });
    else say("placement", "", "contradicted", { reason: `its "${env}" placement row says ${row.kind}, and the inputs describe a ${w.bundle.placement} workload (${w.section})` });
    compareRunning(external, w.bundle.runs, (kind, basis) => say("runs", "", kind, basis));

    // Which container is the bundle. Everything below is read from it alone.
    const named = row.container ?? "";
    if (w.bundle.containersWithheld) {
      say("container", named, "unknown", { reason: `its containers are ${w.bundle.containersWithheld}, in whole or in part, and were not read, so which one is the bundle is not known` });
      continue;
    }
    if (w.bundle.containerRefused) {
      say("container", named, "contradicted", { reason: `its "${env}" placement row names it, and ${w.bundle.containerRefused}` });
      continue;
    }
    if (w.bundle.container === null) {
      const { containers } = w.bundle;
      const reason = containers.length === 0
        ? "these inputs show none of its containers"
        : `it runs ${containers.length} containers (${containers.map((c) => `"${c}"`).join(", ")}) and nothing says which is the bundle: its "${env}" placement row names it, container = "<name>"`;
      say("container", "", "unknown", { reason });
      continue;
    }
    if (named !== "") {
      const matched = w.bundle.containers.length === 1
        ? "it runs one container, by that name"
        : w.bundle.containerNamed ? "it runs a container by that name" : "it runs a container by that name, and it is the one that serves";
      say("container", named, "evidenced", { matched });
    }

    compareImage(decidedImage(lock, b.name, cluster), w.bundle, run, (kind, basis) => say("image", "", kind, basis), locked);
    // A host is started with its args and then the address of each binding
    // that leaves its workerd (ADR-0075 §14).
    const here = { reaches: run.reaches, instanceAt: run.instanceAt, cloudRunAt: run.cloudRunAt, join, cluster, env, projects };
    const held = { bundle: b, env, judge: addressJudge(b, here) };
    const bindings = hostBindings(cluster, b);
    if (bindings.length === 0) compareCommand(held, run, (kind, basis) => say("command", "", kind, basis));
    else {
      const start = compareHostStart(held, run, (kind, basis) => say("command", "", kind, basis));
      compareBindings(bindings, start, here, (fieldName, kind, basis) => say("binding", fieldName, kind, basis));
    }
    compareEnv(held, run, here, (fieldName, kind, basis) => say("env", fieldName, kind, basis));
    comparePorts(portsFor(checkable, env).filter(isExposed), w.bundle, run, (fieldName, kind, basis) => say("port", fieldName, kind, basis));
    compareLimits(external, w.bundle, run, (fieldName, kind, basis) => say("limit", fieldName, kind, basis));
  }
  return findings;
}

/** What connection `name` of bundle `from` reaches in `env`, or undefined where it has no target there. */
const targetIn = (cluster, from, name, env) => (cluster.connections ?? []).find((c) => c.from === from && c.name === name)?.targets?.find((t) => t.env === env);

/** Why an address given for a connection with no target here is held to nothing. */
const noTarget = (named, env) => ({ reason: `${named} has no target in "${env}", so the bundle holds no address for it there` });

/** What a connection's target is called in these inputs: what stands in place of a bundle, or its bundle by the name it goes by. */
const calledHere = (target, join) => unplacedTarget(target)?.label ?? join.lookedFor(target.bundle);

/**
 * A Cloud Run service that an address says it is of, beside `bundle`, which no
 * workload here is known to be: why it is not known whether the two are one
 * (`unknown`), or what the bundle is here instead (`is`). In words, each.
 */
function besideBundle(service, bundle, join) {
  const here = join.named(bundle);
  if (here.length === 0) return { unknown: `and no workload in these inputs is named ${join.lookedFor(bundle)}` };
  const may = here.find(({ cloudRun }) => cloudRun && sameCloudRun(service, cloudRun) === null);
  if (may) return { unknown: `which may be "${bundle}": these inputs do not give ${unshownOf(service, may.cloudRun).what}` };
  return { is: here.map(({ cloudRun, name, section }) => (cloudRun ? cloudRunCalled(cloudRun, service) : `"${name}" (${section})`)).join(" or ") };
}

/**
 * Why `url`, what the workload is given for one of the bundle's connections, is
 * not an address of `target`, which the connection reaches here:
 * `{kind: "contradicted" | "unknown", reason}`, or null where it is one.
 *
 * A Service cloister does not place is reached by its cluster DNS name at the
 * declared port, whatever the inputs hold, and the text is read by the URL
 * parser, exactly. A short name may reach it too, through the pod's DNS search
 * path, which these inputs do not state. A bundle is reached by an address of
 * the workload the join names for it, whose scheme and port are the
 * placement's, so they are not compared. An address of a Cloud Run service may
 * say which one it is of where no workload here is known to have it. It is then
 * another's, or these inputs do not show whose (`besideBundle`). One that
 * cloister does not place is reached by any address of it, and is known by its
 * name, its region and its project.
 *
 * `named` is the connection, in words. The rest is how the reader says what it
 * holds: `is` and `binds` before and after whose address it is, and what a text
 * that is no address of a Service (`noService`) or a workload (`noWorkload`) is.
 */
function addressOff(url, target, { reaches, cloudRunAt, join, env, projects }, { named, is, binds, noService, noWorkload }) {
  if (isServiceTarget(target)) {
    const s = serviceOf(target);
    const at = serviceAddressed(url);
    if (at === null) return { kind: "unknown", reason: `${noService}, so whether it reaches ${serviceLabel(s)}, which ${named} reaches in "${env}", is not shown` };
    if (at.service !== s.name || at.namespace !== s.namespace) {
      return { kind: "contradicted", reason: `${is} the address of ${serviceLabel({ name: at.service, namespace: at.namespace })}${binds} ${named}, which reaches ${serviceLabel(s)} in "${env}"` };
    }
    if (at.port === null) return { kind: "unknown", reason: `it states no port, and its scheme implies none, so whether it reaches port ${s.port}, which ${named} reaches, is not shown` };
    return at.port === s.port ? null : { kind: "contradicted", reason: `it reaches port ${at.port} of ${serviceLabel(s)}, and ${named} reaches port ${s.port}` };
  }
  const to = reaches(url);
  if (isCloudRunTarget(target)) {
    const { label } = unplacedTarget(target);
    const given = cloudRunAt(url);
    if (given === null && to === null) return { kind: "unknown", reason: `${noWorkload}, so whether it reaches ${label} is not shown` };
    const wanted = cloudRunTarget(target, projects);
    const same = given !== null && sameCloudRun(given, wanted);
    if (same) return null;
    const whose = `${is} the address of ${given === null ? `"${to}"` : cloudRunCalled(given)}`;
    return same === null
      ? { kind: "unknown", reason: `${whose}, which may be the one that ${named} reaches: ${undecided(given, wanted)}` }
      : { kind: "contradicted", reason: `${whose}${binds} ${named}, which in "${env}" reaches ${label}` };
  }
  const service = to === null ? cloudRunAt(url) : null;
  if (service !== null) {
    const beside = besideBundle(service, target.bundle, join);
    const given = `${is} the address of ${cloudRunCalled(service)}`;
    return beside.unknown
      ? { kind: "unknown", reason: `${given}, ${beside.unknown}` }
      : { kind: "contradicted", reason: `${given}${binds} ${named}, which in "${env}" reaches ${beside.is}` };
  }
  if (to === null) return { kind: "unknown", reason: `${noWorkload}, so whether it reaches "${target.bundle}" is not shown` };
  const bundle = join.bundleCalled(to);
  // A target no workload here is named for has no address in these inputs to
  // be compared with, as its connection finding says.
  if (bundle === null && join.named(target.bundle).length === 0) {
    return { kind: "unknown", reason: `${is} the address of "${to}", which is no bundle's name in "${env}", and no workload in these inputs is named ${join.lookedFor(target.bundle)}, which ${named} reaches there` };
  }
  return bundle === target.bundle
    ? null
    : { kind: "contradicted", reason: `${is} the address of "${to}"${bundle === null ? "" : ` (the bundle "${bundle}")`}${binds} ${named}, which reaches "${target.bundle}" in "${env}"` };
}

/**
 * `addressOff` of a host where the workload is given `instance`, a database
 * Cloud SQL runs, or the connection reaches one. One may be given by an address
 * of it in these inputs or by its socket's directory, which has no port.
 */
function instanceOff(instance, url, target, { reaches, join, env }, named) {
  const called = calledHere(target, join);
  const same = isCloudSqlTarget(target) ? instance && sameInstance(instance, instanceNamed(cloudSqlOf(target).instance)) : false;
  if (same) return null;
  const workload = reaches(url);
  const other = same === false ? instanceCalled(instance) : workload === null ? null : `"${workload}"`;
  return other === null
    ? { kind: "unknown", reason: `these inputs do not show whether what it is given for ${named} is the address of ${called}, which that connection reaches in "${env}"` }
    : { kind: "contradicted", reason: `it is given the address of ${other} for ${named}, which reaches ${called} in "${env}"` };
}

/**
 * What says whether an address the workload is given, where the bundle's text
 * names one of its connections (ADR-0078 §5), is that connection's
 * (`compareCommand`, `compareVariable`). A URL and a host are held as a
 * variable bound to the connection is (`addressOff`), and one of a database
 * Cloud SQL runs by which database it is (`instanceOff`). A number that stands
 * by itself, or beside a host, is the one cluster.toml says a peer dials there.
 */
function addressJudge(b, here) {
  const { join, cluster, env } = here;
  return ({ connection, form, text }) => {
    const named = `connection "${connection}"`;
    const target = targetIn(cluster, b.name, connection, env);
    if (!target) return { kind: "unknown", ...noTarget(named, env) };
    const called = calledHere(target, join);
    const dialled = unplacedTarget(target)?.port ??
      portsFor(checkableBundle(declaredBundle(cluster, target.bundle)), env).find((p) => p.name === target.port).port;
    const [host, number] = { HOST: [text], PORT: [undefined, text], ADDR: /^(.*):([0-9]+)$/.exec(text)?.slice(1) }[form] ?? [];
    if (form !== "PORT") {
      const url = host === undefined ? text : `http://${host}:${dialled}`;
      const instance = host === undefined ? null : here.instanceAt(host);
      const off = instance !== null || isCloudSqlTarget(target) ? instanceOff(instance, url, target, here, named) : addressOff(url, target, here, {
        named, is: "it is given", binds: " for",
        noService: `what it is given for ${named} is not the name of a Service`,
        noWorkload: `what it is given for ${named} is not the address of one workload in these inputs`,
      });
      if (off) return off;
    }
    if (number !== undefined && number !== String(dialled)) {
      return { kind: "contradicted", reason: `it is given port ${number} for ${named}, which reaches port ${dialled} of ${called} in "${env}"` };
    }
    const what = { HOST: "the host", PORT: `port ${number}` }[form] ?? "the address";
    return { kind: "evidenced", matched: `${what} of ${called} for ${named}` };
  };
}

/**
 * Each env row the bundle declares, beside the variable of that name in the
 * workload's container, and each variable the container sets that the
 * bundle does not. A row bound to a connection holds the address of its
 * target in this environment: the workload's text must be the whole address
 * of what the connection reaches (`addressOff`), with the same path after it.
 * A variable the platform sets itself is in no list. One that holds the port
 * the workload is served on is held to that port.
 */
function compareEnv(started, { shown, platform, secrets }, here, say) {
  if (shown === null) return;
  const held = secrets === undefined ? started : { ...started, sameSecret: secrets.same };
  const { bundle: b, env } = held;
  const declared = new Set();
  // A bundle that names a Worker declares no variable but the gateway's
  // configuration values (ADR-0090 §5): its other rows are service bindings.
  for (const row of placedEnvRows(b)) {
    declared.add(row.name);
    const port = shown.rows.has(row.name) || shown.unread ? undefined : platform.get(row.name);
    const variable = port ? { text: String(port.port) } : shown.rows.get(row.name);
    const rests = port ? servedOn(port) : envSource(row, b, env) === "secret" ? variable?.assumed : undefined;
    const one = (kind, basis) => say(row.name, kind, rests === undefined ? basis : restingOn(rests, basis));
    if (variable === undefined) {
      // A variable not shown is not set only where every row was read, and
      // the env list is the only part of the spec that sets one.
      if (shown.unread) one("unknown", { reason: shown.unread });
      else if (platform.has(row.name)) one("unknown", { reason: "the platform sets it itself, so these inputs do not show it" });
      else if (!shown.only) one("unknown", { reason: "the workload's env list does not set it, and its spec may set it elsewhere (from a ConfigMap or a Secret as a whole), which these inputs do not read" });
      else compareVariable(row, undefined, held, one);
      continue;
    }
    if (variable.unknown) { one("unknown", { reason: variable.unknown }); continue; }
    if (compareVariable(row, variable, held, one)) continue;
    // Bound to a connection: the address of its target here.
    const named = `connection "${row.connection}"`;
    const target = targetIn(here.cluster, b.name, row.connection, env);
    if (!target) { one("unknown", noTarget(named, env)); continue; }
    const off = addressOff(variable.text, target, here, {
      named, is: "it is", binds: ", and the bundle binds it to",
      noService: "its text is not one URL whose host is a cluster DNS name",
      noWorkload: "its text is not the whole address of one workload in these inputs",
    });
    if (off) one(off.kind, { reason: off.reason });
    else if (wholeUrl(variable.text).path !== (row.path ?? "")) one("contradicted", { reason: PATH_DIFFERS });
    else one("evidenced", { matched: `the address of ${calledHere(target, here.join)}${atPort(target)}, the target of ${named}, with the same path` });
  }
  // A bundle that names a Worker: each of its rows bound to a connection is a
  // service binding of that Worker, which no variable sets.
  const bindings = new Set((b.workerdServiceName ?? "") === "" ? [] : envRowsOf(b).filter((row) => (row.connection ?? "") !== "").map((row) => row.name));
  for (const name of shown.rows.keys()) {
    if (declared.has(name)) continue;
    say(name, "undeclared", {
      reason: bindings.has(name)
        ? `the bundle reads it as a service binding of the Worker "${b.workerdServiceName}", which workerd gives it from its config and not from a variable: ` +
          "a binding's address is on workerd's command line (ADR-0075 §14)"
        : "the workload sets it, and the bundle declares no such variable",
    });
  }
}

/** What a variable that the platform sets to the port it serves the workload on is known by. */
const servedOn = ({ port, assumed }) =>
  `the platform sets it itself, to ${port}, ${assumed ? "this provider's default, assumed because the workload declares no port" : "the port it serves the workload on"}`;

/** A finding's basis, with what it rests on. */
const restingOn = (what, { matched, reason }) => (matched === undefined ? { reason: `${reason}: ${what}` } : { matched: `${matched}: ${what}` });

/**
 * Each binding of a Worker in the bundle's workerd whose connection leaves
 * it, beside the address the workload's command line gives its external
 * service (workerd takes the last one given, in the bundle's args or after
 * them). The address is held to the
 * connection's target in this environment as a variable's is
 * (`compareEnv`): the address of the workload the join names for it, or the
 * Service's cluster DNS name at its port. A binding given no address keeps
 * the one its workerd config writes, where nothing answers. An address given
 * after the bundle's args for a service no binding declares stops workerd
 * before it serves, since a config generated from cluster.toml defines no
 * service of that name.
 */
function compareBindings(bindings, start, here, say) {
  const { cluster, env } = here;
  for (const r of bindings) {
    // A Worker inside the host is named by its external service: the host may
    // read a binding of the same name, and the flag names the service.
    const hosted = r.bundle !== r.host;
    const one = (kind, basis) => say(hosted ? r.service : r.name, kind, basis);
    const binds = hosted ? `the Worker "${r.bundle}" inside it binds` : "the bundle binds";
    if (start.unread) { one("unknown", { reason: start.unread }); continue; }
    const named = `connection "${r.connection}"`;
    const target = targetIn(cluster, r.bundle, r.connection, env);
    if (!target) { one("unknown", noTarget(named, env)); continue; }
    const given = start.flags.filter((f) => f.service === r.service);
    if (given.length === 0) {
      one("contradicted", { reason: `the workload gives workerd no address for its external service "${r.service}", which keeps the image's ${UNWIRED_ADDRESS}, where nothing answers` });
      continue;
    }
    const url = hostAndPort(given[given.length - 1].address);
    if (url === null) { one("unknown", { reason: "its address is not a host and a port, so what it reaches is not shown" }); continue; }
    const off = addressOff(url, target, here, {
      named, is: "it is", binds: `, and ${binds} it to`,
      noService: "its host is not a cluster DNS name",
      noWorkload: "its address is not one workload's address in these inputs",
    });
    if (off) one(off.kind, { reason: off.reason });
    else one("evidenced", { matched: `the address of ${calledHere(target, here.join)}${atPort(target)}, the target of ${named}` });
  }
  if (start.unread) return;
  for (const { service, reason } of unboundServices(start.after, bindings)) say(service, "undeclared", { reason });
}

/**
 * Each port the bundle can be reached on in this placement, beside the port
 * its container declares with that number, and each port the container
 * declares that the bundle does not. A protocol is compared where the
 * inputs declare it: a Cloud Run or Knative port's name is the version of HTTP
 * it is served as, which carries what the program speaks over it (gRPC, MCP).
 * Where a port's name is free text (Kubernetes) it says nothing exact, and
 * only the number is compared.
 */
function comparePorts(declared, bundle, run, say) {
  const listens = new Set();
  for (const p of declared) {
    listens.add(p.listen);
    const one = (kind, basis) => say(p.name, kind, basis);
    if (isSocketPort(p)) { one("unknown", { reason: "it is a unix socket, which these inputs do not describe" }); continue; }
    if (!run.reads.ports) { one("unknown", { reason: "the mapping does not read ports for this kind of workload" }); continue; }
    const same = bundle.ports.filter((q) => q.port === p.listen);
    if (same.length > 1) { one("unknown", { reason: "the workload declares that number more than once" }); continue; }
    if (same.length === 0) {
      // A port not declared is not served only where the platform serves
      // only the ports a container declares (the mapping's `ports.only`).
      if (bundle.portsWithheld) one("unknown", { reason: `a port the workload declares is ${bundle.portsWithheld} and was not read` });
      else if (!run.portsOnly) one("unknown", { reason: `the workload declares no port ${p.listen}, and a port a container does not declare may still be served` });
      else one("contradicted", { reason: `the bundle listens on ${p.listen}, and the workload declares no such port` });
      continue;
    }
    const [q] = same;
    if (q.nameWithheld) { one("unknown", { reason: `it declares that number; its name, which says how it is served, is ${q.nameWithheld} and was not read` }); continue; }
    const assumed = q.assumed ? `${q.port} is this provider's default, assumed because the workload declares none` : "";
    if (q.byConvention) {
      one("evidenced", { matched: `${assumed || "the same number"}; a port's name is free text here, so its protocol is not compared`, label: `port "${p.name}" (by number)` });
      continue;
    }
    if (q.appProtocol === "") { one("unknown", { reason: `it declares that number, served as "${q.name}", which the mapping does not sort into a protocol` }); continue; }
    const label = assumed ? { label: `port "${p.name}" (the provider's default)` } : {};
    const versions = httpVersionsOf(p.appProtocol);
    if (q.appProtocol === p.appProtocol) one("evidenced", { matched: assumed ? `${assumed}, with its protocol` : "the same number and protocol", ...label });
    else if (versions === null) one("unknown", { reason: `it is served as "${q.name}", and cloister does not know whether that carries ${p.appProtocol}` });
    else if (versions.includes(q.appProtocol)) one("evidenced", { matched: `${assumed || "the same number"}, served as "${q.name}", which carries ${p.appProtocol}`, ...label });
    else one("contradicted", { reason: `it is served as "${q.name}", which is not ${p.appProtocol}` });
  }
  for (const q of bundle.ports) {
    if (!listens.has(q.port)) say(String(q.port), "undeclared", { reason: q.assumed ? `the workload is reached on ${q.port}, this provider's default, and the bundle declares no port it can be reached on with that number` : `the workload declares port ${q.port}, and the bundle declares no port it can be reached on with that number` });
  }
}

/** "; its env is marked sensitive and was not read", or "" for no keys. */
function notReadClause(keys, why) {
  if (keys.length === 0) return "";
  const one = keys.length === 1;
  return `; its ${keys.join(" and ")} ${one ? "is" : "are"} ${why} and ${one ? "was" : "were"} not read`;
}

/** An access row read in part, in words: what of it was not read, and why. */
function unreadRow(a) {
  // A setting that turns the check off is the resource's own attribute.
  if (a.setting) return `its ${a.unread} is ${a.unreadReason}`;
  // A row whose role was not read may grant any.
  const row = a.label === "" ? "a row" : `a row granting ${a.label}`;
  return `in ${row}, the ${a.unread} is ${a.unreadReason}${a.principal ? ` (the row names ${a.principal})` : ""}`;
}

/** " at port 8080" of a Service cloister does not place, whose port is compared, and nothing of a bundle's. */
const atPort = (target) => (isServiceTarget(target) ? ` at port ${serviceOf(target).port}` : "");

/** The bundle cluster.toml declares by this name, or undefined. */
function declaredBundle(cluster, name) {
  return (cluster?.bundles ?? []).find((b) => b.name === name);
}

/**
 * The bundle whose workerd both ends of an edge run in, when they are two
 * bundles of one host (ADR-0089 §4), or null.
 */
function sharedHost(cluster, from, to) {
  const byName = new Map((cluster?.bundles ?? []).map((b) => [b.name, b]));
  const a = hostOf(byName.get(from), byName)?.name;
  const b = hostOf(byName.get(to), byName)?.name;
  return from !== to && a !== undefined && a === b ? a : null;
}

/**
 * The Workers in the inputs, joined to the bundles that are them, exactly. A
 * Worker is the bundle that names it in `workerdServiceName`, or the bundle
 * of its own name.
 *
 * A Worker's name is private to its host (ADR-0089 §2), so two bundles may
 * name one Worker, and nothing in these inputs says whose workerd a Worker is
 * in. A Worker that more than one bundle matches, or a bundle that more than
 * one Worker matches, is joined to none: `ambiguous` says each, `unjoined`
 * says why of each bundle left out, and nothing here picks the first.
 *
 * @returns {{bundleOf: Map<string, object>, workerOf: Map<string, object>, ambiguous: string[], unjoined: Map<string, string>}}
 *   `bundleOf` by Worker name; `workerOf` and `unjoined` by bundle name
 */
function joinWorkers(workers, bundles) {
  const matches = (worker, bundle) => bundle.workerdServiceName === worker.name || bundle.name === worker.name;
  const how = (worker, bundle) => (bundle.workerdServiceName === worker.name ? `"${bundle.name}" names it in workerdServiceName` : `"${bundle.name}" is named as it`);
  const bundlesOf = new Map(workers.map((w) => [w.name, bundles.filter((b) => matches(w, b))]));
  const workersOf = new Map(bundles.map((b) => [b.name, workers.filter((w) => matches(w, b))]));
  const ambiguous = [];
  const unjoined = new Map();
  for (const worker of workers) {
    const claimed = bundlesOf.get(worker.name);
    if (claimed.length < 2) continue;
    ambiguous.push(
      `the Worker "${worker.name}" in these inputs is matched by ${claimed.length} bundles: ${claimed.map((b) => how(worker, b)).join(", and ")}. ` +
        "A Worker's name is its own only within its host, and these inputs do not say whose workerd it is in, so it is joined to none of them and their bindings are not checked",
    );
    for (const b of claimed) unjoined.set(b.name, `the Worker "${worker.name}" in these inputs is matched by ${claimed.length} bundles`);
  }
  for (const bundle of bundles) {
    // A Worker has one name here, so a bundle matches at most the one it
    // names and the one named as it.
    if (workersOf.get(bundle.name).length < 2) continue;
    ambiguous.push(
      `the bundle "${bundle.name}" matches 2 Workers in these inputs: "${bundle.workerdServiceName}", which it names in workerdServiceName, and "${bundle.name}", by its own name. ` +
        "Which one it runs as is not known from these inputs, so it is joined to neither and its bindings are not checked",
    );
    if (!unjoined.has(bundle.name)) unjoined.set(bundle.name, `it matches 2 Workers in these inputs, "${bundle.workerdServiceName}" and "${bundle.name}"`);
  }
  const bundleOf = new Map();
  const workerOf = new Map();
  for (const worker of workers) {
    const [bundle] = bundlesOf.get(worker.name);
    if (!bundle || unjoined.has(bundle.name)) continue;
    bundleOf.set(worker.name, bundle);
    workerOf.set(bundle.name, worker);
  }
  return { bundleOf, workerOf, ambiguous, unjoined };
}

/**
 * What a connection's target row names, as a declared edge holds it: a bundle
 * (`to`), or what stands in place of one, a Service cloister does not place
 * (`service`), a database Cloud SQL runs (`cloudSql`) or a service on Cloud Run
 * (`cloudRun`), by ADR-0069 §1's amendments of 2026-12-08, 2027-01-01 and
 * 2027-01-02.
 */
const farEnd = (t) => ({
  to: t.bundle ?? "",
  ...(isServiceTarget(t) ? { service: serviceOf(t) } : {}),
  ...(isCloudSqlTarget(t) ? { cloudSql: cloudSqlOf(t) } : {}),
  ...(isCloudRunTarget(t) ? { cloudRun: cloudRunNamed(t) } : {}),
});

/**
 * Every name a bundle reads through a connection, as `{from, to, binding}`:
 * an env row bound to a connection (ADR-0075 §9), once for each target the
 * connection has in `env`, or in any env when `env` is undefined, with the far
 * end that target names (`farEnd`). This is what a `[[wires]]` row declared,
 * and what a Worker's binding is held to.
 */
function connectionRefs(cluster, env) {
  const refs = [];
  const seen = new Set();
  for (const b of cluster?.bundles ?? []) {
    // A hosted Worker declares its rows too, where its kind keeps them.
    for (const row of envRowsOf(b)) {
      if (!row.connection) continue;
      const c = (cluster.connections ?? []).find((x) => x.from === b.name && x.name === row.connection);
      for (const t of c?.targets ?? []) {
        if (env !== undefined && t.env !== env) continue;
        const ref = { from: b.name, binding: row.name, ...farEnd(t) };
        const key = [ref.from, toLabel(ref), ref.binding].join("\u0000");
        if (seen.has(key)) continue;
        seen.add(key);
        refs.push(ref);
      }
    }
  }
  return refs;
}

/** Why a Worker's binding is not among the declared ones, exactly. */
function undeclaredBindingReason(cluster, bundleName, binding, env) {
  const row = envRowsOf(declaredBundle(cluster, bundleName)).find((r) => r.name === binding);
  if (row?.connection) {
    return `binds it to connection "${row.connection}", which has no target${env === undefined ? "" : ` in env "${env}"`}`;
  }
  return "declares no connection bound to it";
}

/** What a workload dials, in words: a resource of these inputs by its name, and a database, or a service that is none of them, by what they give of it. */
const dialCalled = (dial) => (dial.instance ? instanceCalled(dial.instance) : dial.to === "" && dial.cloudRun ? cloudRunCalled(dial.cloudRun) : toLabel(dial));

/** How a dialled edge was found, in words. */
const dialHow = (dial) => (dial.by === "address" ? dial.where : `referenced by configuration in ${dial.where}`);

/** A value finding's field, in words: `image`, `env "LOG_LEVEL"`, `port "http"`. */
const valueField = (value) => (value.name ? `${value.field} "${value.name}"` : value.field);

/**
 * `checkout` is what the checkout supplied, from readWithCheckout
 * (checkout.mjs): its files, and each kind it added or changed. The report
 * says what checked each kind, so a reviewer sees the check grow.
 *
 * `lock` is the parsed cluster.lock.toml ({} when there is none), so a
 * bundle's image is compared as every placement runs it (ADR-0083).
 */
export function buildReport({ facts, skipped, kind, formatVersion, partial, registry }, cluster, { env, checkout = null, lock = {}, locked = false } = {}) {
  const byType = (type) => facts.filter((f) => f.type === type);

  // Workers: Terraform scripts, Terraform Workers with their versions, and
  // wrangler configs. One name is listed once. A cloudflare_worker and the
  // version whose worker_id resolves to it are ONE workload.
  const workerMap = new Map();
  const versionsOf = (worker) =>
    byType(VERSION).filter((v) => resolveRelations(v, facts, kind)[0]?.to?.address === worker.address);
  for (const fact of [...byType(SCRIPT), ...byType(WORKER), ...byType(WRANGLER)]) {
    const w = workerMap.get(fact.name) ?? { name: fact.name, terraform: false, wrangler: false, bindings: [], seen: new Set(), withheld: undefined, references: new Set() };
    const isTf = fact.type !== WRANGLER;
    w[isTf ? "terraform" : "wrangler"] = true;
    for (const part of fact.type === WORKER ? [fact, ...versionsOf(fact)] : [fact]) {
      // Bindings the document has and does not give, and why.
      if (isTf) w.withheld = reasonOf([w.withheld, ...withheldSpots(part, "bindings").map(({ why }) => why)]);
      for (const address of part.attrs.references?.bindings ?? []) w.references.add(address);
      for (const b of part.attrs.bindings ?? []) {
        if (w.seen.has(b.name)) continue;
        w.seen.add(b.name);
        w.bindings.push(b);
      }
    }
    workerMap.set(fact.name, w);
  }
  // A wrangler config gives the bindings a Terraform document withholds.
  const workers = [...workerMap.values()].map(({ seen: _seen, ...w }) => ({ ...w, withheld: w.wrangler ? undefined : w.withheld }));

  // Observation only: what the configuration wires into a Worker's bindings
  // beyond the targets its bindings already resolve to. It is not a finding.
  const referencedByConfiguration = workers.flatMap((w) => {
    const resolved = new Set(w.bindings.map((b) => resolveBinding(b, facts).to?.address).filter(Boolean));
    // What it looks up is nothing that this configuration wires in.
    return [...w.references].sort().filter((address) => !resolved.has(address) && !address.startsWith("data.")).map((address) => {
      const [type, tfName] = address.split(".");
      const target = facts.find((f) => f.address === address);
      return { workload: w.name, type, name: target?.name || tfName };
    });
  });

  const bundles = cluster?.bundles ?? [];
  const refs = connectionRefs(cluster, env);
  const workerJoin = joinWorkers(workers, bundles);
  const bundleOfScript = (scriptName) => workerJoin.bundleOf.get(scriptName);
  const scriptOfBundle = (bundleName) => workerJoin.workerOf.get(bundleName);

  const workloads = workers.map((worker) => ({
    name: worker.name,
    bundle: bundleOfScript(worker.name)?.name ?? "",
    source: worker.terraform && worker.wrangler ? "both" : worker.wrangler ? "wrangler" : "terraform",
    bindingsWithheld: worker.withheld === SENSITIVE,
    bindingsKnownAfterApply: worker.withheld === AFTER_APPLY,
    bindings: worker.bindings.map((b) => ({
      name: b.name,
      type: b.type,
      target: describeTarget(b, facts),
      workload: isWorkloadBinding(b),
    })),
  }));

  const findings = [...(partial ? [`${partial}. What it leaves out is not checked`] : []), ...workerJoin.ambiguous]
    .map((reason) => ({ kind: "unknown", unchecked: true, reason }));
  // A declared binding whose source is a Worker in these inputs is held to the
  // Worker's bindings. Any other source is a workload, and compareConnections
  // reads what it is started with.
  const workerBundles = new Set(bundles.filter((b) => scriptOfBundle(b.name)).map((b) => b.name));
  for (const ref of refs) {
    const script = scriptOfBundle(ref.from);
    if (!script) continue;
    if (script.withheld) {
      findings.push({ kind: "unknown", wire: ref, reason: `"${script.name}"'s bindings are ${script.withheld} and were not read` });
      continue;
    }
    const binding = script.bindings.find((b) => b.name === ref.binding);
    if (binding) {
      findings.push({ kind: "evidenced", wire: ref, binding: { type: binding.type, target: describeTarget(binding, facts) } });
    } else {
      findings.push({ kind: "unknown", wire: ref, reason: `"${script.name}" has no binding named ${ref.binding} in these inputs` });
    }
  }
  for (const script of workers) {
    const bundle = bundleOfScript(script.name);
    if (!bundle) continue;
    const declared = new Set(refs.filter((r) => r.from === bundle.name).map((r) => r.binding));
    for (const binding of script.bindings) {
      if (!isWorkloadBinding(binding) || declared.has(binding.name)) continue;
      findings.push({
        kind: "undeclared",
        from: bundle.name,
        binding: { name: binding.name, type: binding.type, target: bindingTarget(binding) },
        reason: undeclaredBindingReason(cluster, bundle.name, binding.name, env),
      });
    }
  }

  // With --env, what each workload runs is held to its bundle, in the
  // container its placement row there names (ADR-0074 §4, decision 4). The
  // row is keyed by the name the bundle goes by there, as a resource is.
  const checkValues = env !== undefined && cluster !== undefined && cluster !== null;
  const containers = new Map();
  if (checkValues) {
    for (const b of bundles) {
      const row = (b.placements ?? []).find((p) => p.env === env);
      if ((row?.container ?? "") !== "") containers.set(placementName(checkableBundle(b), env), row.container);
    }
  }
  const databases = (cluster?.connections ?? []).flatMap((c) => c.targets ?? []).filter(isCloudSqlTarget).map((t) => cloudSqlOf(t).instance);
  const projects = projectsIn(facts);
  const sections = declaredSections(facts, kind, { registry, withRun: checkValues, containers, databases, projects });
  const join = joinByName(sections, cluster, env);
  const connections = compareConnections(join, cluster, env, projects, workerBundles, workerJoin.unjoined);
  // A locked check holds each workload's image to its bundle's: with no
  // workload compared it would pass having checked nothing.
  if (locked && !checkValues) {
    throw new Error("internal: a locked check compares each workload's image with its bundle's, which needs an environment and a cluster");
  }
  const values = checkValues ? compareRuns(join, cluster, env, lock, locked, projects) : [];

  const workerNames = new Set(workers.map((w) => w.name));
  const routes = byType("cloudflare_workers_route").map((f) => {
    const script = f.attrs.script ?? "";
    return { pattern: f.attrs.pattern ?? "", script, resolved: script === "" || workerNames.has(script) };
  });

  // Request paths: a route and a tunnel ingress rule that name the same host, by exact string equality.
  const requestPaths = [];
  for (const config of byType("cloudflare_zero_trust_tunnel_cloudflared_config")) {
    const [tunnelRelation] = resolveRelations(config, facts, kind);
    const tunnel = tunnelRelation?.to?.name || "(unnamed)";
    for (const rule of config.attrs.ingress ?? []) {
      if (!rule.hostname) continue;
      for (const route of routes) {
        if (routeHost(route.pattern) !== rule.hostname) continue;
        requestPaths.push({ host: rule.hostname, script: route.script || "(no script)", tunnel, service: rule.service ?? "(not stated)" });
      }
    }
  }

  return {
    document: { kind: kind ?? null, formatVersion: formatVersion ?? null },
    workloads,
    referencedByConfiguration,
    routes,
    requestPaths,
    tunnels: byType("cloudflare_zero_trust_tunnel_cloudflared").map((f) => f.name),
    ingress: byType("cloudflare_zero_trust_tunnel_cloudflared_config").flatMap((f) => f.attrs.ingress),
    privateServices: byType("cloudflare_connectivity_directory_service").map((f) => ({
      name: f.name,
      type: f.attrs.type ?? "",
      httpPort: f.attrs.http_port ?? null,
      httpsPort: f.attrs.https_port ?? null,
    })),
    access: byType("cloudflare_zero_trust_access_application").map((f) => ({
      name: f.name, domain: f.attrs.domain ?? "", type: f.attrs.type ?? "", policies: f.attrs.policies,
    })),
    storage: [
      ...byType("cloudflare_workers_kv_namespace").map((f) => ({ kind: "kv", name: f.name })),
      ...byType("cloudflare_d1_database").map((f) => ({ kind: "d1", name: f.name })),
      ...byType("cloudflare_r2_bucket").map((f) => ({ kind: "r2", name: f.name })),
    ],
    // What a workload is started with was read to be compared, and is never
    // carried: an argument or an env value may hold an address or worse.
    sections: sections.map((s) => ({
      ...s,
      resources: s.resources.map((r) => (r.bundle?.run ? { ...r, bundle: withoutRun(r.bundle) } : r)),
    })),
    dns: byType("cloudflare_dns_record").map((f) => ({ name: f.name, type: f.attrs.type ?? "", proxied: f.attrs.proxied === true })),
    declared: refs,
    declaredConnections: connections.declared,
    unlisted: connections.unlisted,
    findings: [...findings, ...connections.findings, ...values],
    skipped,
    checkout,
    locked,
  };
}

/** A drafted bundle without what it is started with. */
function withoutRun({ run: _run, ...bundle }) {
  return bundle;
}

/** A binding's target by NAME where the mapping's relations resolve one; never a raw id. */
function describeTarget(binding, facts) {
  if (isWorkloadBinding(binding)) {
    const name = bindingTarget(binding);
    // A Durable Object binding with no script named is a class in the SAME
    // Worker: that is what an omitted `script_name` means in both the
    // provider's and wrangler's schema.
    if (!name) return binding.type === "durable_object_namespace" ? `(this Worker${binding.class_name ? `, class ${binding.class_name}` : ""})` : "(not stated)";
    return resolveBinding(binding, facts).to ? name : `${name} (not in this document)`;
  }
  if (binding.type === "kv_namespace" || binding.type === "d1") {
    const { to } = resolveBinding(binding, facts);
    if (to) return to.name;
    return binding.type === "kv_namespace" ? "(a KV namespace not in this document)" : "(a D1 database not in this document)";
  }
  if (binding.type === "r2_bucket") return resolveBinding(binding, facts).to?.name ?? binding.bucket_name ?? "(not stated)";
  if (binding.type === "queue") return binding.queue_name ?? "(not stated)";
  return "";
}

export function renderReport(report) {
  const lines = [];
  const section = (title) => { lines.push("", title); };
  const { kind, formatVersion } = report.document;
  lines.push(
    (kind ? `Terraform ${kind} document (format ${formatVersion}). ` : "No Terraform document given. ") +
      "Read-only: nothing was run or written.",
  );
  if (report.locked) {
    lines.push("Locked: each workload's image is held to the digest cluster.toml writes or cluster.lock.toml pins for its bundle, and any other is contradicted (ADR-0083 §5).");
  }
  if (report.checkout) {
    // What the checkout changed about the check comes first: it is what a
    // reviewer of the checkout has to see (ADR-0073, amendment of 2026-11-24).
    section("Checked with the checkout's files:");
    for (const k of report.checkout.kinds) {
      lines.push(`  ${k.kind}: schema ${k.schema}${k.replaced ? `, replacing ${k.replaced}` : ""}; read by ${k.entry === "cloister" ? "cloister's entry" : k.entry}`);
    }
    for (const f of report.checkout.files) {
      const where = [f.from, f.env && `for ${f.env}`].filter(Boolean).join(", ");
      lines.push(`  file: ${f.file} (${f.holds}, ${where})${f.applies ? "" : "  not read for this environment"}`);
    }
  }

  section("Discovered workloads:");
  if (report.workloads.length === 0) lines.push("  (none)");
  for (const w of report.workloads) {
    const where = w.source === "both" ? "  (in both)" : w.source === "wrangler" ? "  (wrangler)" : "";
    lines.push(`  ${w.name}  Worker${where}${w.bundle ? `  → bundle "${w.bundle}"` : "  (not in cluster.toml)"}`);
    if (w.bindingsWithheld) lines.push("    bindings: marked sensitive, not read");
    if (w.bindingsKnownAfterApply) lines.push("    bindings: known only after apply, not read");
    for (const b of w.bindings) lines.push(`    ${b.name}  ${b.type}${b.target ? `  → ${b.target}` : ""}`);
  }
  const list = (title, rows) => { if (rows.length) { section(title); for (const r of rows) lines.push(`  ${r}`); } };
  list("Referenced by configuration:", report.referencedByConfiguration.map((r) =>
    `${r.workload}: bindings reference ${r.type} ${r.name}`));
  list("Routes:", report.routes.map((r) =>
    `${r.pattern}  → ${r.script ? (r.resolved ? r.script : `${r.script} (not in this document)`) : "(no script)"}`));
  list("Request paths:", report.requestPaths.map((p) =>
    `${p.host}: route → ${p.script}; tunnel ${p.tunnel} → ${p.service}`));
  list("Tunnels:", report.tunnels);
  list("Tunnel ingress:", report.ingress.map((r) => `${r.hostname ?? "(catch-all)"}${r.path ? r.path : ""}  → ${r.service ?? "(not stated)"}`));
  list("Private services:", report.privateServices.map((s) => {
    const ports = [s.httpPort != null && `http ${s.httpPort}`, s.httpsPort != null && `https ${s.httpsPort}`].filter(Boolean).join(", ");
    return `${s.name}  ${s.type || "type not stated"}${ports ? `  (${ports})` : ""}`;
  }));
  list("Access applications:", report.access.map((a) => `${a.name}  ${a.domain}  (${a.type || "type not stated"}; ${a.policies.length} polic${a.policies.length === 1 ? "y" : "ies"})`));
  list("Storage:", report.storage.map((s) => `${s.kind}  ${s.name}`));
  for (const declared of report.sections) {
    section(`${declared.title}:`);
    for (const r of declared.resources) {
      lines.push(`  ${[r.name, ...Object.values(r.attrs)].filter((v) => v !== "").join("  ")}`);
      for (const a of r.access) {
        // A row read in part says what of it was not, and why.
        if (a.unread) lines.push(`    ${a.label || "(any role)"}: ${a.principal || "(not read)"}${a.conditional ? "  (under a condition)" : ""}  (its ${a.unread} is ${a.unreadReason}, so it was not read)`);
        else lines.push(`    ${a.label}: ${a.principal}${a.conditional ? "  (under a condition)" : ""}${a.public ? "  (public)" : ""}`);
      }
      for (const key of r.withheld) lines.push(`    ${key}: withheld (the document marks it sensitive, so it was not read)`);
      for (const key of r.knownAfterApply) lines.push(`    ${key}: withheld (the plan knows it only after apply, so it was not read)`);
      for (const d of r.dials) lines.push(`    dials: ${dialCalled(d)}  (${[d.section, dialHow(d)].filter(Boolean).join("; ")})`);
      for (const label of r.accessLabels) {
        // A row whose role was not read may grant any of them.
        if (!r.access.some((a) => a.label === label || (a.unread && a.label === ""))) lines.push(`    ${label}: unknown (no access row in this document; access rows are non-authoritative)`);
      }
    }
  }
  list("DNS names:", report.dns.map((d) => `${d.name}  ${d.type}${d.proxied ? "  proxied" : ""}`));

  section("Declared bindings (cluster.toml env rows bound to a connection):");
  if (report.declared.length === 0) lines.push("  (none, or no cluster.toml given)");
  for (const d of report.declared) lines.push(`  ${d.from} → ${toLabel(d)}  as ${d.binding}`);

  if (report.declaredConnections.length) {
    section("Declared connections (cluster.toml):");
    for (const c of report.declaredConnections) lines.push(`  ${c.from} → ${toLabel(c)}  as ${c.name}  (env ${c.env})`);
  }
  if (report.unlisted.length) {
    section("In these inputs, with no bundle in cluster.toml:");
    for (const r of report.unlisted) lines.push(`  ${r.name}  (${r.section})`);
  }

  section("Findings:");
  if (report.findings.length === 0) lines.push("  (none)");
  // What a bundle's workload runs: the fields that match, on one line per
  // bundle, and every other field on a line of its own.
  const matching = new Map();
  for (const f of report.findings) {
    if (f.value && f.kind === "evidenced") matching.set(f.value.bundle, [...(matching.get(f.value.bundle) ?? []), f]);
  }
  const listed = new Set();
  for (const f of report.findings) {
    if (f.value) {
      const { bundle, workload, env } = f.value;
      const as = workload !== bundle ? ` (as "${workload}")` : "";
      if (f.kind === "evidenced") {
        if (listed.has(bundle)) continue;
        listed.add(bundle);
        lines.push(`  evidenced   ${bundle} in env ${env}${as}, as declared: ${matching.get(bundle).map((m) => m.label ?? valueField(m.value)).join(", ")}`);
      } else {
        const what = f.value.field === "workload" ? `${bundle} in env ${env}` : `${bundle} ${valueField(f.value)} in env ${env}${as}`;
        lines.push(`  ${f.kind.padEnd(11)} ${what}: ${f.reason}`);
      }
    } else if (f.access) {
      const edge = `${f.access.from} → ${f.access.to} (${f.access.label})`;
      if (f.kind === "evidenced") lines.push(`  evidenced   ${edge}: granted to ${f.principal}`);
      else if (f.kind === "undeclared") lines.push(`  undeclared  ${edge}: the inputs grant it, and cluster.toml ${f.reason}`);
      else lines.push(`  ${f.kind.padEnd(11)} ${edge}: ${f.reason}`);
    } else if (f.exposure) {
      const what = `${f.exposure.bundle} port "${f.exposure.port}" expose = "${f.exposure.expose}"`;
      lines.push(f.kind === "evidenced" ? `  evidenced   ${what}: ${f.setting}` : `  ${f.kind.padEnd(11)} ${what}: ${f.reason}`);
    } else if (f.placement) {
      lines.push(`  unknown     ${f.placement.bundle} in env ${f.placement.env}: ${f.reason}`);
    } else if (f.connection) {
      const edge = `${f.connection.from} → ${toLabel(f.connection)} (connection "${f.connection.name}", env ${f.connection.env})`;
      lines.push(`  ${f.kind.padEnd(11)} ${edge}: ${f.kind === "evidenced" ? dialHow(f.dial) : f.reason}`);
    } else if (f.kind === "undeclared" && f.dial) {
      lines.push(`  undeclared  ${f.from} dials ${dialCalled(f.dial)} (${[f.dial.section, dialHow(f.dial)].filter(Boolean).join("; ")}), and cluster.toml ${f.reason}`);
    } else if (f.kind === "evidenced") {
      lines.push(`  evidenced   ${f.wire.from} → ${toLabel(f.wire)} (${f.wire.binding}): bound as ${f.binding.type}${f.binding.target ? ` → ${f.binding.target}` : ""}`);
    } else if (f.kind === "unknown" && f.unchecked) {
      lines.push(`  unknown: ${f.reason}`);
    } else if (f.kind === "unknown") {
      lines.push(`  unknown     ${f.wire.from} → ${toLabel(f.wire)} (${f.wire.binding}): ${f.reason}`);
    } else {
      lines.push(`  undeclared  ${f.from} binds ${f.binding.name} (${f.binding.type}${f.binding.target ? ` → ${f.binding.target}` : ""}), and cluster.toml ${f.reason}`);
    }
  }
  lines.push(
    "",
    "A finding changes nothing. Discovered resources are facts, not grants: only a",
    "declaration in cluster.toml authorizes an edge (ADR-0073).",
  );
  const skipped = Object.entries(report.skipped).sort(([a], [b]) => a.localeCompare(b));
  if (skipped.length) {
    lines.push("", "Not read (no mapping for these resource types):");
    for (const [type, count] of skipped) lines.push(`  ${count}  ${type}`);
  }
  return lines.map(printedLine).join("\n");
}
