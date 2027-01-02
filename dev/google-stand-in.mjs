// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/google-stand-in.mjs — stands in for the parts of Google's API that Terraform's
// provider asks when it makes a Cloud Run service or job, the account it runs as, and who
// may call it or read a secret, and when it looks up a project or a database that Cloud SQL
// runs (dev/lowered-cloud-run.mjs). It makes nothing and needs no account: it keeps what it
// is sent, and answers as if it had made it.
//
// The provider reaches it by the API's own names, as an operator's reaches Google: this is
// the proxy that HTTPS_PROXY names, and a request for one of HOSTS gets to a server here,
// under a certificate of an authority that SSL_CERT_FILE names. One for any other host is
// refused, and kept too.
//
// It refuses what could not work there, so that a module that makes things in the wrong
// order fails here as well: a workload whose account is not made, or may not read a secret
// that the workload is given, and a grant on a service that is not there. Each secret is:
// its operator makes them, and a module names them.

import { createServer as createProxy } from "node:http";
import { createServer } from "node:https";

import { instanceNamed } from "../cli/lib/facts/cloud-sql.mjs";

/**
 * The names of Google's API this answers to. The fourth says whose a token is,
 * which some releases of the provider ask as they start, the next two what a
 * project is, and who pays for it, and the last what a database is.
 */
export const HOSTS = Object.freeze([
  "iam.googleapis.com", "run.googleapis.com", "secretmanager.googleapis.com", "openidconnect.googleapis.com", "cloudresourcemanager.googleapis.com", "cloudbilling.googleapis.com",
  "sqladmin.googleapis.com",
]);

/** Each project there is, by its ID, and its number, which is in the address that Google says it gives a service. */
export const PROJECTS = Object.freeze({ "example-project": "123456789012", "other-project": "210987654321" });

export const READS_SECRETS = "roles/secretmanager.secretAccessor";

/**
 * The two hosts that answer for a service of `project`, which goes by its ID or
 * its number: the one Google says it gives a service of that name, and the one
 * that is known once the service is made
 * (https://docs.cloud.google.com/run/docs/triggering/https-request).
 */
export const hostsOf = (service, region, project) => [`${service}-${PROJECTS[project] ?? project}.${region}.run.app`, `${service}-h4sh3dname-uc.a.run.app`];

const DONE = Object.freeze({
  generation: "1", observedGeneration: "1", etag: '"1"', createTime: "2027-01-01T00:00:00Z", updateTime: "2027-01-01T00:00:00Z",
  terminalCondition: { type: "Ready", state: "CONDITION_SUCCEEDED" },
});

const refusal = (code, status, message) => [code, { error: { code, status, message } }];

/** A database by its name, `projects/…`, and what Cloud SQL's API says of it. */
function database({ instance, address }) {
  const { project, region, id: name } = instanceNamed(instance);
  return [`projects/${project}/instances/${name}`, {
    name, project, region, connectionName: instance, databaseVersion: "POSTGRES_17", ipAddresses: [{ type: "PRIVATE", ipAddress: address }], settings: { settingsVersion: "1" },
  }];
}

/** What the stand-in holds, and its answer to a request: a status and a body. */
function googleHolding({ services = [], databases = [] }) {
  /** Each object by its name: `projects/…`. */
  const made = new Map([...services.map((name) => [name, { name, ...DONE }]), ...databases.map(database)]);
  /** Who may do what with an object, by its name. */
  const policies = new Map();

  const holds = (role, member, name) => (policies.get(name)?.bindings ?? []).some((b) => b.role === role && b.members.includes(member));

  /** Why a workload cannot be made, or null. */
  function notYet({ serviceAccount, containers }, project) {
    if (!made.has(`projects/${project}/serviceAccounts/${serviceAccount}`)) return `service account ${serviceAccount} does not exist`;
    const read = containers.flatMap(({ env = [] }) => env).flatMap(({ valueSource }) => (valueSource ? [valueSource.secretKeyRef.secret] : []));
    const unread = read.map((secret) => (secret.startsWith("projects/") ? secret : `projects/${project}/secrets/${secret}`))
      .find((name) => !holds(READS_SECRETS, `serviceAccount:${serviceAccount}`, name));
    return unread ? `${serviceAccount} may not read ${unread}` : null;
  }

  function answerTo({ method, path, query, body }) {
    const name = path.replace(/^\/(?:v[12]|sql\/v1beta4)\//, "");
    if (name === "userinfo") return [200, { sub: "1", email: "operator@example.com" }];
    const [, projectId, bill] = /^projects\/([^/:]+)(\/billingInfo)?$/.exec(name) ?? [];
    if (method === "GET" && projectId) {
      // It says the same of a project that is not there as of one that may not be read.
      if (!Object.hasOwn(PROJECTS, projectId)) return refusal(403, "PERMISSION_DENIED", `no project ${projectId}, or it may not be read`);
      return [200, bill ? { name, projectId, billingEnabled: false } : { projectId, projectNumber: PROJECTS[projectId], name: projectId, lifecycleState: "ACTIVE" }];
    }
    const asked = /^(.*):(get|set)IamPolicy$/.exec(name);
    if (asked) {
      const [, object, verb] = asked;
      if (!/\/secrets\/[^/]+$/.test(object) && !made.has(object)) return refusal(404, "NOT_FOUND", `${object} does not exist`);
      if (verb === "set") policies.set(object, { ...body.policy, etag: "BwY=" });
      return [200, policies.get(object) ?? { version: 1, etag: "BwX=" }];
    }
    if (method === "GET" && made.has(name)) return [200, made.get(name)];
    const [, project, , region, kind] = name.split("/");
    if (method === "POST" && name.endsWith("/serviceAccounts")) {
      const email = `${body.accountId}@${project}.iam.gserviceaccount.com`;
      const account = { ...body.serviceAccount, name: `${name}/${email}`, projectId: project, uniqueId: "1", email, etag: "MQ==" };
      if (made.has(account.name)) return refusal(409, "ALREADY_EXISTS", `${account.name} is there`);
      made.set(account.name, account);
      return [200, account];
    }
    const id = { services: query.serviceId, jobs: query.jobId }[kind];
    if (method === "POST" && id !== undefined) {
      const object = { ...body, name: `${name}/${id}`, uid: id, ...DONE };
      if (made.has(object.name)) return refusal(409, "ALREADY_EXISTS", `${object.name} is there`);
      const why = notYet(kind === "jobs" ? body.template.template : body.template, project);
      if (why) return refusal(400, "FAILED_PRECONDITION", `${object.name}: ${why}`);
      if (kind === "services") {
        object.urls = hostsOf(id, region, project).map((host) => `https://${host}`);
        object.uri = object.urls.at(-1);
      }
      made.set(object.name, object);
      // A long-running operation that has ended, with what it made.
      return [200, { name: `projects/${project}/locations/${region}/operations/${id}`, done: true, response: object }];
    }
    return refusal(404, "NOT_FOUND", `the stand-in has no ${method} ${path}`);
  }
  return { made, policies, answerTo };
}

/**
 * Starts it, on this machine's loopback.
 *
 * @param {{key: string, certificate: string}} issued a certificate for HOSTS
 * @param {{services?: string[], databases?: {instance: string, address: string}[]}} [there]
 *   what is there before it is asked for anything: each service by its whole
 *   name, `projects/…/locations/…/services/…`, and each database by its
 *   connection name, with its private address
 * @returns {Promise<{url: string, asked: object[], refused: string[], made: Map, policies: Map, close: () => Promise<void>}>}
 *   where HTTPS_PROXY is to point; each request it answered, in order, with
 *   the status it was given; each host it was asked for and is not; each
 *   object it has, and who may do what with one, by the object's name; and
 *   what ends it
 */
export async function standIn({ key, certificate }, there = {}) {
  const asked = [];
  const refused = [];
  const { made, policies, answerTo } = googleHolding(there);
  const server = createServer({ key, cert: certificate }, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url, `https://${req.headers.host}`);
      const sent = Buffer.concat(chunks).toString("utf8");
      const request = { method: req.method, path: decodeURIComponent(url.pathname), query: Object.fromEntries(url.searchParams), body: sent === "" ? null : JSON.parse(sent) };
      const [status, body] = answerTo(request);
      asked.push({ ...request, status });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  const proxy = createProxy((req, res) => {
    refused.push(req.url);
    res.writeHead(403);
    res.end();
  });
  proxy.on("connect", (req, socket, head) => {
    if (!HOSTS.some((host) => req.url === `${host}:443`)) {
      refused.push(req.url);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.unshift(head);
    server.emit("connection", socket);
  });
  await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${proxy.address().port}`, asked, refused, made, policies,
    close: () => new Promise((done) => {
      proxy.close(() => done());
      proxy.closeAllConnections();
      server.closeAllConnections();
    }),
  };
}
