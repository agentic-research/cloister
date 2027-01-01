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
// A service is `{name, region, project}`, the region "" where the inputs do not
// give one, and the project by its ID and its number (google-projects.mjs).

import { predictedHost } from "../cluster/emit-cloud-run.mjs";
import { addressesIn } from "../cluster/manifest-addresses.mjs";
import { entryOf } from "./facts.mjs";
import { projectsOf, sameProject } from "./google-projects.mjs";

/** A region's name. In Google's other address of a service, `a` stands where it does in this one. */
const REGION = /^[a-z]+-[a-z0-9-]+$/;

/** The host of an address that says which service it is, in its parts: a name, a number and a region. */
const PREDICTED = /^([a-z][a-z0-9-]*)-([0-9]+)\.([a-z0-9-]+)\.run\.app$/;

/**
 * The service that `host` says it is an address of, or null. One with a tag
 * leads to the revision that has the tag, and is not read. Google's rule for a
 * name does not keep `---` out of one, so where the tag ends is not always known
 * (https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.services/create).
 */
export function cloudRunAt(host, projects) {
  const [, name, number, region] = PREDICTED.exec(host) ?? [];
  return name === undefined || name.includes("---") || !REGION.test(region) ? null : { name, region, project: projects(number) };
}

/**
 * The service a resource is, or null where its mapping does not say that it is
 * one (`report.cloudRun`). One that runs in several regions is in none of its
 * own: its location is "global"
 * (https://docs.cloud.google.com/run/docs/multiple-regions).
 */
export function cloudRunOf(fact, projects) {
  const rule = entryOf(fact)?.report?.cloudRun;
  if (rule === undefined) return null;
  const region = fact.attrs[rule.region] ?? "";
  return { name: fact.name, region: REGION.test(region) ? region : "", project: projects(fact.attrs.ids[rule.project] ?? "") };
}

/** The host of a service's address that can be predicted, or "" where the inputs do not show all it is made of. */
export const cloudRunHost = ({ name, region, project }) => ([name, project.number, region].every(Boolean) ? predictedHost(name, project.number, region).join("") : "");

/** Whether two are one service, or null where the inputs do not show enough to say. */
export function sameCloudRun(a, b) {
  const region = a.region === "" || b.region === "" ? null : a.region === b.region;
  const same = [a.name === b.name, region, sameProject(a.project, b.project)];
  return same.includes(false) ? false : same.includes(null) ? null : true;
}

/**
 * How a message names a service, by what the inputs show of it: its project by
 * its ID, or by its number alone. `beside` is one of another project, which the
 * message names too: where that is by its number, this one's is given as well.
 */
export function cloudRunCalled({ name, region, project }, beside) {
  const number = beside?.project.id === "" && project.number !== "" ? `, whose number is ${project.number}` : "";
  const of = project.id !== "" ? ` of project "${project.id}"${number}` : project.number !== "" ? ` of the project whose number is ${project.number}` : "";
  return `the Cloud Run service "${name}"${region === "" ? "" : ` in ${region}`}${of}`;
}

/** What the inputs do not give of a service of theirs, where it is not known whether an address is its own. */
export const unshownOf = ({ region, project }) => (region === "" ? "its region" : project.id === "" ? "its project" : `the number of project "${project.id}"`);

/**
 * The projects of these inputs (`projectsOf`): each that they describe
 * (`project`, in its mapping), and each that a service of theirs is in which
 * has an address with the project's number.
 */
export function projectsIn(facts) {
  const unknown = projectsOf([]);
  const shown = facts.flatMap((fact) => {
    const { project, report } = entryOf(fact) ?? {};
    if (project !== undefined) return [[fact.name, fact.attrs[project.number]]];
    const service = cloudRunOf(fact, unknown);
    if (service === null) return [];
    return [].concat(report.address)
      .flatMap((attr) => fact.attrs[attr] ?? [])
      .flatMap((url) => addressesIn(url).map(({ host }) => cloudRunAt(host, unknown)))
      .filter((at) => at !== null)
      .map((at) => [service.project.id, at.project.number]);
  });
  // One that these inputs do not name is no one's.
  return projectsOf(shown.filter(([id]) => id));
}
