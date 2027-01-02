// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A service that Cloud Run runs, as an address names it (ADR-0074 §4, amendment
// of 2027-01-01).
//
// Google gives a service two addresses. One has a part that Google chooses, so
// the inputs show it once the service is made. The other "lets you predict the
// service URL before the service is created":
//
//   https://[TAG---]SERVICE_NAME-PROJECT_NUMBER.REGION.run.app
//
// (https://docs.cloud.google.com/run/docs/triggering/https-request). A program
// may be given that one in the first plan, where no service has an address yet,
// and it says which service it is: the one of that name, in that region, of the
// project with that number.
//
// A service is `{name, region, project}`, the name and the region "" where the
// inputs do not give one, and the project by its ID and its number
// (google-projects.mjs).
//
// It may be one that another configuration makes, and these inputs look up
// (`lookedUp`, in its mapping). It is no workload of theirs, and what is read of
// it is what a call to it needs (ADR-0073, amendment of 2027-01-02).

import { cloudRunLabel, connectionToken, isCloudRunTarget } from "../cluster/connections.mjs";
import { predictedHost } from "../cluster/emit-cloud-run.mjs";
import { addressesIn } from "../cluster/manifest-addresses.mjs";
import { cloudRunNameProblem, regionProblem } from "../cluster/names.mjs";
import { entryOf } from "./facts.mjs";
import { projectsOf, sameProject } from "./google-projects.mjs";

/** The host of an address that says which service it is, in its parts: a name, a number and a region. */
const PREDICTED = /^([^.]+)-([0-9]+)\.([^.]+)\.run\.app$/;

/**
 * The service that `host` says it is an address of, or null. In Google's other
 * address `a` stands where a region does in this one. One with a tag
 * leads to the revision that has the tag, and is not read. Google's rule for a
 * name does not keep `---` out of one, so where the tag ends is not always known
 * (https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.services/create).
 */
export function cloudRunAt(host, projects) {
  const [, name, number, region] = PREDICTED.exec(host) ?? [];
  return name === undefined || name.includes("---") || cloudRunNameProblem(name) || regionProblem(region) ? null : { name, region, project: projects(number) };
}

/** What the mapping of a resource says of it: of one these inputs make its `report`, and of one they look up its `lookedUp`. */
const saidOf = (fact) => entryOf(fact)?.lookedUp ?? entryOf(fact)?.report;

/**
 * The service a resource is, or null where its mapping does not say that it is
 * one (`cloudRun`). One that runs in several regions is in none of its own: its
 * location is "global"
 * (https://docs.cloud.google.com/run/docs/multiple-regions).
 */
export function cloudRunOf(fact, projects) {
  const rule = saidOf(fact)?.cloudRun;
  if (rule === undefined) return null;
  const region = fact.attrs[rule.region] ?? "";
  return { name: fact.name, region: regionProblem(region) ? "" : region, project: projects(fact.attrs.ids[rule.project] ?? "") };
}

/** The service that a connection's target names (ADR-0069 §1, amendment of 2027-01-02), or null of any other target. */
export function cloudRunTarget(target, projects) {
  if (!isCloudRunTarget(target)) return null;
  const { name, region, project } = target.cloudRun;
  return { name, region, project: projects(project) };
}

/** The host of a service's address that can be predicted, or "" where the inputs do not show all it is made of. */
export const cloudRunHost = ({ name, region, project }) => ([name, project.number, region].every(Boolean) ? predictedHost(name, project.number, region).join("") : "");

/** Whether two are one service, or null where the inputs do not show enough to say. */
export function sameCloudRun(a, b) {
  const same = [...["name", "region"].map((part) => (a[part] === "" || b[part] === "" ? null : a[part] === b[part])), sameProject(a.project, b.project)];
  return same.includes(false) ? false : same.includes(null) ? null : true;
}

/**
 * How a message names a service, by what the inputs show of it: its project by
 * its ID, or by its number alone. `beside` is one of another project, which the
 * message names too: where that is by its number, this one's is given as well.
 */
export function cloudRunCalled({ name, region, project }, beside) {
  const number = beside?.project.id === "" && project.id !== "" && project.number !== "" ? `, whose number is ${project.number}` : "";
  const label = cloudRunLabel({ name, region, project: project.id, projectNumber: project.number });
  return name === "" ? `a ${label} whose name these inputs do not give` : `the ${label}${number}`;
}

/**
 * What the inputs do not give, where they do not show whether two are one
 * service (`sameCloudRun`), as `{what, number}`. Where one names its project by
 * its ID and the other by its number, that is the number of the first one's, and
 * `number` is the one they would share. It is "" where more than that is missing.
 */
export function unshownOf(a, b) {
  const part = ["name", "region"].find((one) => a[one] === "" || b[one] === "")
    ?? ([a, b].some(({ project }) => project.id === "" && project.number === "") ? "project" : null);
  if (part !== null) return { what: `its ${part}`, number: "" };
  const [named, numbered] = a.project.id === "" ? [b.project, a.project] : [a.project, b.project];
  return { what: `the number of project "${named.id}"`, number: numbered.number };
}

/**
 * Why it is not known whether `dialled`, a service that a workload is given the
 * address of, is the one that a connection reaches, and what would say.
 */
export function undecided(dialled, reached) {
  const { what, number } = unshownOf(dialled, reached);
  return `these inputs do not give ${what}${number && `. If it is ${number}, cluster.toml can name the project as they do`}`;
}

/**
 * The connection to a service that none of these inputs is, of the bundle that
 * is drafted of its caller, as `{connection}`, or as `{not}`, why there is none
 * and what to write by hand.
 *
 * `from` is the bundle, placed `kind` in `env`, and `taken` the names of the
 * connections it has. What the service speaks is not in the inputs: it serves
 * HTTP, and which label says that best is its caller's to know.
 */
export function draftedCall({ name, region, project }, { from, env, kind, taken }) {
  // The parser takes such a target of no other placement yet.
  if (kind !== "cloudRun") return { not: `only a bundle placed cloudRun may call a Cloud Run service cloister does not place, and "${from}" is placed ${kind}` };
  const service = { name, region, project: project.id || project.number };
  const unsaid = Object.keys(service).filter((part) => service[part] === "");
  const why = unsaid.length > 0 ? `these inputs do not give its ${unsaid.join(" and ")}`
    : taken.includes(name) ? `"${from}" has a connection named "${name}"`
      : null;
  if (why === null) return { connection: { from, name, appProtocol: "art.http", targets: [{ env, cloudRun: service }] } };
  const called = name === "" || taken.includes(name) ? "<a name>" : name;
  return {
    not: `${why}. Write it by hand: a connection named "${called}" with appProtocol = "art.http", whose target for env = "${env}" has ` +
      `cloudRun = { ${Object.entries(service).map(([part, value]) => `${part} = "${value || `<its ${part}>`}"`).join(", ")} }, ` +
      `and ${connectionToken("URL", called)} where the program is given its address`,
  };
}

/**
 * The projects of these inputs (`projectsOf`): each that they describe
 * (`project`, in its mapping), and each that a service of theirs is in which
 * has an address with the project's number.
 */
export function projectsIn(facts) {
  const unknown = projectsOf([]);
  const shown = facts.flatMap((fact) => {
    const { project } = entryOf(fact) ?? {};
    if (project !== undefined) return [[fact.name, fact.attrs[project.number]]];
    const service = cloudRunOf(fact, unknown);
    if (service === null) return [];
    return [].concat(saidOf(fact).address)
      .flatMap((attr) => fact.attrs[attr] ?? [])
      .flatMap((url) => addressesIn(url).map(({ host }) => cloudRunAt(host, unknown)))
      .filter((at) => at !== null)
      .map((at) => [service.project.id, at.project.number]);
  });
  // One that these inputs do not name is no one's.
  return projectsOf(shown.filter(([id]) => id));
}
