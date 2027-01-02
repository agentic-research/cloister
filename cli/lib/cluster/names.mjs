// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/names.mjs — what a cluster, and a bundle of it, may be
// called.
//
// A placement names what it makes for a cluster after the cluster, and what it
// makes for a bundle after the bundle. So a name is one that each program it is
// given to takes as it is written, and it is held when cluster.toml is parsed,
// in every cluster (`assertNames`; ADR-0025, amended 2026-12-28).
//
// Char scans, no regex (cloister-6f06cc).

const isLetter = (ch) => ch >= "a" && ch <= "z";
const isDigit = (ch) => ch >= "0" && ch <= "9";
const isLabelCharacter = (ch) => isLetter(ch) || isDigit(ch) || ch === "-";

/**
 * Why `name` is not a DNS-1123 label, or null: a-z, 0-9 and hyphen, 1-63
 * characters, with no hyphen at either end.
 */
export function dnsLabelProblem(name) {
  if (typeof name !== "string" || name === "") return "is empty";
  if (name.length > 63) return `is ${name.length} characters (at most 63)`;
  for (const ch of name) {
    if (!isLabelCharacter(ch)) return `contains ${JSON.stringify(ch)} (allowed: a-z, 0-9, hyphen)`;
  }
  if (name.startsWith("-") || name.endsWith("-")) return "starts or ends with a hyphen";
  return null;
}

/**
 * Why `name` is not a DNS-1035 label, or null. That is the rule Kubernetes
 * holds a Service's name to when it is created (`ValidateServiceName`,
 * pkg/apis/core/validation in Kubernetes 1.37, which is `IsDNS1035Label`,
 * k8s.io/apimachinery pkg/util/validation at v0.37.3): a DNS-1123 label
 * (`dnsLabelProblem`) whose first character is a letter. A cluster with
 * KEP-5311's `RelaxedServiceNameValidation` gate on takes any DNS-1123 label,
 * and a Service cloister writes is held to the rule every cluster takes.
 */
export function serviceNameProblem(name) {
  const problem = dnsLabelProblem(name);
  if (problem) return problem;
  return isLetter(name[0]) ? null : `starts with ${JSON.stringify(name[0])}, not a letter`;
}

/**
 * Why `name` is not one that Cloud Run gives a service, or null: "It must begin
 * with letter, and cannot end with hyphen; must contain fewer than 50
 * characters" (https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.services/create).
 */
export const cloudRunNameProblem = (name) => serviceNameProblem(name) ?? (name.length < 50 ? null : `is ${name.length} characters (at most 49)`);

/**
 * Why `region` is not a region of Google Cloud's, or null. `us-central1` is one,
 * and `global` is not: that is where a service of several regions is said to be.
 */
export function regionProblem(region) {
  const problem = dnsLabelProblem(region);
  if (problem) return problem;
  const [area, ...rest] = region.split("-");
  return rest.length > 0 && [...area].every(isLetter) ? null : "is not the name of a region, such as us-central1";
}

/**
 * Whether what a project of Google's is called is its number, and not its ID,
 * which starts with a letter
 * (https://docs.cloud.google.com/resource-manager/docs/creating-managing-projects).
 */
export const isProjectNumber = (project) => project !== "" && [...project].every(isDigit);

/**
 * Why `project` is neither the ID of a project of Google's nor its number, or
 * null. An ID is lowercase letters, digits and hyphens, and that of a project
 * under a domain has the domain and a colon before it, `example.com:shop`.
 */
export function projectProblem(project) {
  if (project === "") return "is empty";
  if (project.split(":").includes("")) return "has nothing on one side of a colon";
  for (const ch of project) {
    if (!isLabelCharacter(ch) && ch !== "." && ch !== ":") return `contains ${JSON.stringify(ch)} (allowed: a-z, 0-9, hyphen)`;
  }
  return null;
}

/**
 * Why `name` is not the connection name of a Cloud SQL instance, or null: the
 * instance's project, its region and its ID, with a colon between each two
 * ("The INSTANCE_CONNECTION_NAME uses the format project:region:instance-id",
 * https://docs.cloud.google.com/sql/docs/postgres/connect-run). The ID is
 * lowercase letters, numbers and hyphens, and starts with a letter
 * (https://docs.cloud.google.com/sql/docs/postgres/instance-settings). What
 * stands before the last two is the project's ID, whose form is the project's.
 */
export function instanceNameProblem(name) {
  if (name === "") return "is empty";
  const parts = name.split(":");
  if (parts.length < 3 || parts.includes("")) return "is not a project, a region and an instance, with a colon between each two";
  const problem = projectProblem(parts.slice(0, -2).join(":"));
  if (problem) return problem;
  for (const ch of parts.slice(-2).join("")) {
    if (!isLabelCharacter(ch)) return `contains ${JSON.stringify(ch)} (allowed: a-z, 0-9, hyphen)`;
  }
  const id = parts.at(-1);
  return isLetter(id[0]) ? null : `gives the instance an ID that starts with ${JSON.stringify(id[0])}, not a letter`;
}

/**
 * Why `name` is not one compose runs a project under, or null: a-z, 0-9,
 * hyphen and underscore, the first a letter or a digit. Compose refuses any
 * other given on its command line. One a file gives it changes, and says
 * nothing: it runs `My Shop` as `myshop`. dev/compose-up-images.mjs asks a real
 * compose which names it takes.
 */
export function clusterNameProblem(name) {
  if (name === "") return "is empty";
  for (const ch of name) {
    if (!isLabelCharacter(ch) && ch !== "_") return `contains ${JSON.stringify(ch)} (allowed: a-z, 0-9, hyphen, underscore)`;
  }
  return name[0] === "-" || name[0] === "_" ? `starts with ${JSON.stringify(name[0])}, not a letter or a digit` : null;
}

/**
 * Refuse a cluster for its name, or for a bundle's.
 *
 * Compose runs a cluster as the project of its name, and finds its containers,
 * networks and volumes by it (ADR-0078 §7).
 *
 * A bundle's name is its service under compose, which its peers dial, part of
 * its sockets' files (`<bundle>.<port>.sock`), and its directory, workload and
 * namespace under Kubernetes. A DNS label is each of those as it is written.
 * It has no dot, which separates a bundle from its port. It has no upper case,
 * so no two names are one on a filesystem that reads `Web` and `web` alike, as
 * macOS's does by default.
 *
 * @param {{metadata: {name: string}, bundles: Array<{name: string}>}} cluster
 */
export function assertNames({ metadata, bundles }) {
  const problem = clusterNameProblem(metadata.name);
  if (problem !== null) {
    throw new Error(
      `metadata.name ${JSON.stringify(metadata.name)} ${problem}. Compose runs a cluster as the project of its name, and ` +
        "keeps its state under it (ADR-0078 §7). If this cluster has run, name it as compose did, and it keeps its state: " +
        "`docker compose ls --all` lists the name",
    );
  }
  for (const { name } of bundles) {
    const why = dnsLabelProblem(name);
    if (why !== null) {
      throw new Error(
        `bundle ${JSON.stringify(name)}: its name ${why}. A bundle's name is a DNS label, since each placement names what ` +
          "it makes for the bundle after it: a service, a socket, a directory, a namespace (ADR-0078 §7)",
      );
    }
  }
}
