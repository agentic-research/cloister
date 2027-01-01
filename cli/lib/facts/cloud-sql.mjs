// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A database that Cloud SQL runs, as a plan or a state shows it (ADR-0069 §1,
// amendment of 2027-01-01): which instance a resource is, which ones a text
// names, whether two are one, and the connection that is drafted to one.
//
// An instance is `{project, region, id}`, each "" where the inputs do not give
// it. Its ID is "used to uniquely identify your instance within the project"
// (https://docs.cloud.google.com/sql/docs/postgres/instance-settings), and a
// client is given its connection name, `<project>:<region>:<instance>`. A plan
// of an instance that is not made yet gives its project and, where the
// configuration states them, its ID and its region. It gives neither its
// connection name nor an address.

import { ownMember } from "../../../src/wire/json-object.ts";
import { CLOUD_SQL_SOCKETS, connectionToken, instanceLabel } from "../cluster/connections.mjs";
import { addressesIn } from "../cluster/manifest-addresses.mjs";
import { instanceNameProblem } from "../cluster/names.mjs";
import { entryOf } from "./facts.mjs";

/** A socket's directory in a text: at its start, or after what ends the word before it. */
const SOCKET = new RegExp(`(?<![A-Za-z0-9._-])${CLOUD_SQL_SOCKETS}([a-z0-9.:-]+)`, "g");

/** What, beside a connection name in a text, makes the two one longer name. */
const MORE_OF_A_NAME = /[A-Za-z0-9._:-]/;

/** The instance a connection name names, or null where `name` is not one. */
export function instanceNamed(name) {
  if (instanceNameProblem(name) !== null) return null;
  const parts = name.split(":");
  return { project: parts.slice(0, -2).join(":"), region: parts.at(-2), id: parts.at(-1) };
}

/** The instance a resource is, or null where its mapping does not say that it is one (`report.cloudSql`). */
export function instanceOf(fact) {
  const rule = entryOf(fact)?.report?.cloudSql;
  if (rule === undefined) return null;
  const given = (value) => (typeof value === "string" ? value : "");
  return { project: given(fact.attrs.ids?.[rule.project]), region: given(fact.attrs[rule.region]), id: fact.name };
}

/**
 * What a resource that is an instance runs, as `{version, appProtocol, port}`,
 * without the last two for an engine its mapping names no wire of. Null where
 * the inputs do not give its version.
 */
export function engineOf(fact) {
  const rule = entryOf(fact).report.cloudSql;
  const version = fact.attrs[rule.version];
  // "The database engine type and version", as POSTGRES_17
  // (https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances).
  return typeof version === "string" ? { version, ...ownMember(rule.engines, version.split("_")[0]) } : null;
}

/** An instance's connection name, or "" where the inputs do not give all of it. */
export const connectionNameOf = ({ project, region, id }) => (project && region && id ? `${project}:${region}:${id}` : "");

/** How a message names an instance, by what the inputs give of its name. */
export function instanceCalled(instance) {
  const name = connectionNameOf(instance);
  if (name !== "") return instanceLabel(name);
  const { project, id } = instance;
  if (id === "") return `a Cloud SQL instance${project === "" ? "" : ` of project "${project}"`} whose ${project === "" ? "project and ID" : "ID"} these inputs do not give`;
  return project === "" ? `${instanceLabel(id)}, whose project these inputs do not give` : `${instanceLabel(id)} of project "${project}"`;
}

/** Whether two are one instance, or null where the inputs do not give enough to say. */
export function sameInstance(a, b) {
  if (["project", "region", "id"].some((part) => a[part] !== "" && b[part] !== "" && a[part] !== b[part])) return false;
  return [a.project, b.project, a.id, b.id].includes("") ? null : true;
}

/**
 * A function that gives the first of `facts` that is the same instance as the
 * one it is given, or that one itself. A configuration may make an instance and
 * look it up too, and two files of it may each look one up.
 */
export function firstOfEach(facts) {
  const instances = facts.map((fact) => ({ fact, instance: instanceOf(fact) })).filter(({ instance }) => instance !== null);
  return (fact) => {
    const instance = instanceOf(fact);
    return (instance === null ? undefined : instances.find((one) => sameInstance(one.instance, instance))?.fact) ?? fact;
  };
}

/** The connection names of the instances among `facts`, where the inputs give all of one. */
export const connectionNames = (facts) => facts.map(instanceOf).filter((instance) => instance !== null).map(connectionNameOf).filter((name) => name !== "");

/**
 * The instances `text` names, as `{instance, at, end, socket}`: each whose
 * socket's directory it holds, whatever the inputs have, and each of `known`,
 * connection names, that it holds by itself.
 */
export function instancesIn(text, known) {
  const found = [...text.matchAll(SOCKET)]
    .map((match) => ({ instance: instanceNamed(match[1]), at: match.index, end: match.index + match[0].length, socket: true }))
    .filter(({ instance }) => instance !== null);
  for (const name of known) {
    for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
      const end = at + name.length;
      if (MORE_OF_A_NAME.test((text[at - 1] ?? "") + (text[end] ?? "")) || found.some((f) => f.at < at && at < f.end)) continue;
      found.push({ instance: instanceNamed(name), at, end, socket: false });
    }
  }
  return found;
}

/**
 * The instance that `host`, what a workload is given as one, belongs to: its
 * socket's directory, or an address that one resource of these inputs is
 * dialled at (`addressed`, the resources by host). Null where it is neither.
 */
export function instanceAt(host, addressed) {
  if (host.startsWith(CLOUD_SQL_SOCKETS)) return instanceNamed(host.slice(CLOUD_SQL_SOCKETS.length));
  const there = addressed.get(addressesIn(host)[0]?.host) ?? [];
  return there.length === 1 ? instanceOf(there[0]) : null;
}

/**
 * The connection to an instance of the bundle that is drafted of its caller, as
 * `{connection}`, or as `{not}`, why there is none and what to write by hand.
 *
 * `from` is the bundle, placed `kind` in `env`, `engine` what the instance runs
 * (`engineOf`), null where these inputs do not have it, and `taken` the names of
 * the connections `from` has.
 */
export function draftedConnection(instance, { from, env, kind, engine, taken }) {
  // The parser takes such a target of no other placement yet.
  if (kind !== "cloudRun") return { not: `only a bundle placed cloudRun may dial a database Cloud SQL runs, and "${from}" is placed ${kind}` };
  const unsaid = ["project", "region"].filter((part) => instance[part] === "").concat(instance.id === "" ? ["ID"] : []);
  const why = unsaid.length > 0 ? `these inputs do not give its ${unsaid.join(" and ")}, which its connection name has`
    : engine === null ? "these inputs do not say what it runs"
      : engine.appProtocol === undefined ? `it runs ${engine.version}, and the label of what that speaks is a vendor's`
        : taken.includes(instance.id) ? `"${from}" has a connection named "${instance.id}"`
          : null;
  const { appProtocol = "<its label>", port = "<its port>" } = engine ?? {};
  if (why === null) return { connection: { from, name: instance.id, appProtocol, targets: [{ env, cloudSql: { instance: connectionNameOf(instance), port } }] } };
  const name = instance.id === "" || taken.includes(instance.id) ? "<a name>" : instance.id;
  const named = ["project", "region", "id"].map((part) => instance[part] || `<its ${part === "id" ? "ID" : part}>`).join(":");
  return {
    not: `${why}. Write it by hand: a connection named "${name}" with appProtocol = "${appProtocol}", whose target for env = "${env}" has ` +
      `cloudSql = { instance = "${named}", port = ${port} }, and ${connectionToken("HOST", name)} where the program is given its host`,
  };
}
