// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The names by which a workload on Cloud Run reads the secrets that Secret
// Manager keeps (ADR-0074 §4, amendment of 2027-01-01).
//
// A secret of the workload's own project goes by its ID alone, and one of
// another project by its ID with the project's,
// `projects/{project}/secrets/{secretName}`
// (https://docs.cloud.google.com/run/docs/reference/rest/v2/Container). The
// long form is given for a secret of the workload's own project too: it is the
// `id` that Terraform has for a secret it makes. And the project in it is given
// by its ID or by its number. So two names may be one secret's, and that they
// differ does not say that two secrets are meant.
//
// `projects` gives what the inputs show of a project (google-projects.mjs).

import { sameProject } from "./google-projects.mjs";

/** A secret's name with its project's. */
const WITH_PROJECT = /^projects\/([^/]+)\/secrets\/([^/]+)$/;

/** The project and the ID of the secret that `name` is to a workload of project `own`. */
function parts(name, own) {
  const [, project, id] = WITH_PROJECT.exec(name) ?? [name, own, name];
  return { project, id };
}

/** What a secret is called in project `own`: its ID alone, where it is one of that project's. */
export function secretCalled(name, own, projects) {
  const { project, id } = parts(name, own);
  return sameProject(projects(project), projects(own)) ? id : name;
}

/**
 * Whether two names are one secret's, to a workload of project `own` ("" where
 * that is not shown): true, false, or why the two do not say.
 */
export function sameSecret(a, b, own, projects) {
  const [x, y] = [parts(a, own), parts(b, own)];
  if (x.id !== y.id) return false;
  const same = x.project === y.project || sameProject(projects(x.project), projects(y.project));
  if (same !== null) return same;
  return x.project === "" || y.project === ""
    ? "one of its two names here gives a project, and these inputs do not show which project the workload is in, so whether both are one secret's is not known"
    : "one of its two names here gives a project by its number, and these inputs do not show which project that is, so whether both are one secret's is not known";
}

/**
 * The names a service gives secrets itself, each with the secret it stands
 * for. Cloud Run's v1 API reads a secret of another project by such an alias,
 * and each is written `<alias>:projects/<project-id|project-number>/secrets/<secret-name>`,
 * with commas between them, in one annotation
 * (https://docs.cloud.google.com/run/docs/reference/rest/v1/Container).
 */
export function aliasesIn(annotation) {
  const aliases = new Map();
  for (const one of annotation.split(",")) {
    const colon = one.indexOf(":");
    if (colon > 0) aliases.set(one.slice(0, colon).trim(), one.slice(colon + 1).trim());
  }
  return aliases;
}
