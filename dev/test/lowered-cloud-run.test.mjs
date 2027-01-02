// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What dev/lowered-cloud-run.mjs holds a module to, and the stand-in for
// Google's API that it applies one to, with no Terraform: each request here is
// what Terraform's provider for Google sends for it. CI's `lowered-cloud-run`
// job applies the module itself.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { request as askProxy } from "node:http";
import { request as askServer } from "node:https";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { connect as connectTls } from "node:tls";

import { editToml } from "../../cli/test/fixtures/parsed.mjs";
import { testDirectory } from "../../cli/test/fixtures/run-session.mjs";
import { readCluster } from "../../cli/lib/cluster/cluster-directory.mjs";
import { testAuthority } from "../../lint/lib/x509.mjs";
import { HOSTS, standIn } from "../google-stand-in.mjs";
import { CLUSTER, ENV, differences, madeElsewhere } from "../lowered-cloud-run.mjs";

const authority = testAuthority("lowered-cloud-run-test");
const issued = authority.issue([...HOSTS]);

/**
 * Four bundles of the example, with what they call: `web` and the job `sweep`
 * call `store`, which calls a service that cloister does not place, `sweep`
 * calls `ledger`, which is made elsewhere, and `orders` has a database that
 * Cloud SQL runs.
 */
async function clusterOf(t, edit = () => {}) {
  const dir = testDirectory(t, "lowered-cloud-run-");
  writeFileSync(join(dir, "cluster.toml"), editToml(readFileSync(join(CLUSTER, "cluster.toml"), "utf8"), (doc) => {
    const kept = ["store", "web", "sweep", "ledger", "orders", "postgres", "rates"];
    doc.bundles = doc.bundles.filter(({ name }) => kept.includes(name));
    doc.connections = doc.connections.filter(({ from }) => kept.includes(from));
    edit(doc);
  }));
  return readCluster(dir);
}

/**
 * Sends one request as the provider does: by the API's own name, through the
 * proxy, to a server whose certificate the authority vouches for.
 *
 * @returns {Promise<{status: number, body: object}>}
 */
async function ask({ url }, { method = "POST", host, path, body }) {
  const { hostname, port } = new URL(url);
  const tunnel = await new Promise((done, fail) => {
    askProxy({ hostname, port, method: "CONNECT", path: `${host}:443` })
      .on("connect", ({ statusCode }, socket) => (statusCode === 200 ? done(socket) : (socket.destroy(), fail(new Error(`the proxy answered ${statusCode}`)))))
      .on("error", fail).end();
  });
  return new Promise((done, fail) => {
    askServer({ host, method, path, headers: { connection: "close" }, createConnection: () => connectTls({ socket: tunnel, servername: host, ca: authority.certificate }) }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    }).on("error", fail).end(body === undefined ? "" : JSON.stringify(body));
  });
}

const [IAM, RUN, SECRETS, , PROJECTS, BILLS, DATABASES] = HOSTS;
const PROJECT = "projects/example-project";
const THERE = `${PROJECT}/locations/us-central1`;
const IMAGE = "us-docker.pkg.dev/example-project/shop/NAME@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85";
const mail = (id) => `${id}@example-project.iam.gserviceaccount.com`;
const account = (accountId) => ({ host: IAM, path: `/v1/${PROJECT}/serviceAccounts?alt=json`, body: { accountId, serviceAccount: { displayName: accountId } } });
const grant = (host, object, role, ...ids) => ({ host, path: `/v${host === RUN ? 2 : 1}/${object}:setIamPolicy?alt=json`, body: { policy: { bindings: [{ role, members: ids.map((id) => `serviceAccount:${mail(id)}`) }] } } });
const mayCall = (service, ...ids) => grant(RUN, `${THERE}/services/${service}`, "roles/run.invoker", ...ids);
const INSIDE = [{ subnetwork: "inside" }];
const BY_THE_NETWORK = { egress: "ALL_TRAFFIC", networkInterfaces: INSIDE };

/** What is asked for when the module of those bundles is applied, in an order that works, by what each request is for. */
const asApplied = () => ({
  storeAccount: account("store-cloud-run"),
  pin: grant(SECRETS, `${PROJECT}/secrets/store-pin`, "roles/secretmanager.secretAccessor", "store-cloud-run"),
  ratesKey: grant(SECRETS, "projects/other-project/secrets/rates-key", "roles/secretmanager.secretAccessor", "store-cloud-run"),
  store: {
    host: RUN, path: `/v2/${THERE}/services?alt=json&serviceId=store`,
    body: {
      ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY",
      template: {
        serviceAccount: mail("store-cloud-run"),
        containers: [{
          name: "store", image: IMAGE.replace("NAME", "store"), args: ["--listen", "0.0.0.0:8080"],
          // A set there, which comes in an order of its own.
          env: [
            { name: "RATES_KEY", valueSource: { secretKeyRef: { secret: "projects/other-project/secrets/rates-key", version: "latest" } } },
            { name: "MODE", value: "full" }, { name: "PIN", valueSource: { secretKeyRef: { secret: "store-pin", version: "3" } } },
            { name: "RATES_URL", value: "https://rates-210987654321.us-central1.run.app" },
          ],
          ports: [{ name: "http1", containerPort: 8080 }], resources: { cpuIdle: true, limits: { cpu: "1", memory: "512Mi" } },
        }],
      },
    },
  },
  ordersAccount: account("orders"),
  password: grant(SECRETS, `${PROJECT}/secrets/orders-db-password`, "roles/secretmanager.secretAccessor", "orders"),
  orders: {
    host: RUN, path: `/v2/${THERE}/services?alt=json&serviceId=orders`,
    body: {
      ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY",
      template: {
        serviceAccount: mail("orders"), vpcAccess: { egress: "PRIVATE_RANGES_ONLY", networkInterfaces: INSIDE },
        containers: [{
          name: "orders", image: IMAGE.replace("NAME", "orders"), args: ["--database", "postgres://orders@10.20.0.3:5432/orders"],
          env: [
            { name: "DB_HOST", value: "10.20.0.3" }, { name: "DB_PORT", value: "5432" },
            { name: "DB_PASSWORD", valueSource: { secretKeyRef: { secret: "orders-db-password", version: "2" } } },
          ],
          ports: [{ name: "http1", containerPort: 8080 }],
        }],
      },
    },
  },
  webAccount: account("shop-web"),
  sweepAccount: account("sweep-cloud-run"),
  // Each grant is added to what is there, so the last has them all.
  webCallsStore: mayCall("store", "shop-web"),
  sweepCallsStore: mayCall("store", "shop-web", "sweep-cloud-run"),
  sweepCallsLedger: mayCall("shop-ledger", "sweep-cloud-run"),
  web: {
    host: RUN, path: `/v2/${THERE}/services?alt=json&serviceId=shop-web`,
    body: {
      ingress: "INGRESS_TRAFFIC_ALL", invokerIamDisabled: true,
      template: {
        serviceAccount: mail("shop-web"), vpcAccess: BY_THE_NETWORK,
        containers: [{
          name: "web", image: IMAGE.replace("NAME", "web"), command: ["/web"], args: ["--store", "store-h4sh3dname-uc.a.run.app:443", "--name", 'the "shop"'],
          env: [{ name: "STORE_URL", value: "https://store-h4sh3dname-uc.a.run.app/v1" }, { name: "FIRST_PAGE", value: "https://store-h4sh3dname-uc.a.run.app/v1/items?page=1" }],
          ports: [{ name: "h2c", containerPort: 9000 }],
        }],
      },
    },
  },
  sweep: {
    host: RUN, path: `/v2/${THERE}/jobs?alt=json&jobId=sweep`,
    body: {
      template: {
        template: {
          serviceAccount: mail("sweep-cloud-run"), vpcAccess: BY_THE_NETWORK, maxRetries: 3,
          containers: [{
            name: "sweep", image: IMAGE.replace("NAME", "sweep"), resources: { limits: { memory: "512Mi" } },
            args: ["--store=https://store-h4sh3dname-uc.a.run.app", "--ledger=https://shop-ledger-123456789012.us-central1.run.app"],
          }],
        },
      },
    },
  },
});

/** A stand-in that has been asked for all of that, as `edit` changes it, with each answer that was no 200. */
async function applied(t, cluster, edit = () => {}) {
  const google = await standIn(issued, madeElsewhere(cluster, ENV));
  t.after(() => google.close());
  const requests = asApplied();
  edit(requests);
  const refusals = {};
  for (const [what, request] of Object.entries(requests)) {
    const { status, body } = await ask(google, request);
    if (status !== 200) refusals[what] = `${status}: ${body.error.message}`;
  }
  return { google, refusals };
}

/** The requests in another order: `what` right after `other`. */
function moved(requests, what, other) {
  const entries = Object.entries(requests).filter(([name]) => name !== what);
  entries.splice(entries.findIndex(([name]) => name === other) + 1, 0, [what, requests[what]]);
  for (const name of Object.keys(requests)) delete requests[name];
  Object.assign(requests, Object.fromEntries(entries));
}

let cluster;
before(async (t) => { cluster = await clusterOf(t); });
after(() => { cluster = undefined; });

test("what is there beforehand is each service made elsewhere, and each database once, at an address of its own", async (t) => {
  const [orders, ledger] = ["orders", "ledger"].map((id) => `example-project:us-central1:${id}`);
  const cluster = await clusterOf(t, (doc) => doc.connections.push(
    { name: "orders-db", from: "store", appProtocol: "art.postgres", targets: [{ env: "prod", cloudSql: { instance: orders, port: 5432 } }] },
    { name: "ledger-db", from: "orders", appProtocol: "art.mysql", targets: [{ env: "prod", cloudSql: { instance: ledger, port: 3306 } }] },
  ));
  assert.deepEqual(madeElsewhere(cluster, ENV), {
    services: [`${THERE}/services/shop-ledger`],
    databases: [{ instance: orders, address: "10.20.0.3" }, { instance: ledger, address: "10.20.0.4" }],
  });
});

test("a module that makes what cluster.toml declares differs in nothing", async (t) => {
  const { google, refusals } = await applied(t, cluster);
  assert.deepEqual({ refusals, refused: google.refused, differs: differences(cluster, ENV, google) }, { refusals: {}, refused: [], differs: [] });
  assert.equal(google.asked.length, Object.keys(asApplied()).length);
  // Another's project goes by its number as well, and its service is in a region of its own.
  const calling = (change) => clusterOf(t, (doc) => { Object.assign(doc.connections.find((c) => c.name === "rates").targets[1].cloudRun, change); });
  assert.deepEqual(differences(await calling({ project: "210987654321" }), ENV, google), []);
  const inEurope = await calling({ region: "europe-west1" });
  const asked = await applied(t, inEurope, ({ store }) => { containerOf(store).env[3].value = "https://rates-210987654321.europe-west1.run.app"; });
  assert.deepEqual(differences(inEurope, ENV, asked.google), []);
});

const DIGEST = IMAGE.split("@")[1];
const containerOf = ({ body: { template } }) => (template.template ?? template).containers[0];
const sent = (what, from, to) => `"${what[0]}" declares ${what[1]} ${from}, and Google is sent ${to}`;
const differing = [
  ["another image", ({ store }) => { containerOf(store).image = IMAGE.replace("NAME", "other"); },
    [sent(["store", "image"], `"us-docker.pkg.dev/example-project/shop/store@${DIGEST}"`, `image "us-docker.pkg.dev/example-project/shop/other@${DIGEST}"`)]],
  ["no command", ({ web }) => { delete containerOf(web).command; }, [sent(["web", "command[0]"], '"/web"', 'args[0] "--store"')]],
  ["an argument with a character of another", ({ web }) => { containerOf(web).args[3] = "the “shop”"; }, [sent(["web", "args[3]"], '"the \\"shop\\""', 'args[3] "the \\u201cshop\\u201d"')]],
  ["an argument that is left out", ({ web }) => { containerOf(web).args[3] = null; }, [sent(["web", "args[3]"], '"the \\"shop\\""', 'args[3] "nothing at all"')]],
  ["an argument more", ({ store }) => { containerOf(store).args.push("--more"); }, [sent(["store", "env MODE"], '"full"', 'args[2] "--more"')]],
  ["an address of another service", ({ sweep }) => { containerOf(sweep).args[0] = "--store=https://shop-web-h4sh3dname-uc.a.run.app"; }, [sent(["sweep", "args[0]"], '"--store=https://<store>"', 'args[0] "--store=https://<web>"')]],
  ["an address in another project", ({ store }) => { containerOf(store).env[3].value = "https://rates-123456789012.us-central1.run.app"; },
    [sent(["store", "env RATES_URL"], '"https://<rates in us-central1 of 210987654321>"', 'env RATES_URL "https://rates-123456789012.us-central1.run.app"')]],
  ["another value", ({ store }) => { containerOf(store).env[1].value = "fast"; }, [sent(["store", "env MODE"], '"full"', 'env MODE "fast"')]],
  ["no value", ({ store }) => { delete containerOf(store).env[1].value; }, [sent(["store", "env MODE"], '"full"', 'env MODE ""')]],
  ["a variable more", ({ sweep }) => { containerOf(sweep).env = [{ name: "MORE", value: "1" }]; }, [sent(["sweep", "memory limit"], '"512Mi"', 'env MORE "1"')]],
  ["another version of a secret", ({ store }) => { containerOf(store).env[2].valueSource.secretKeyRef.version = "4"; }, [sent(["store", "env PIN"], '"version 3 of store-pin"', 'env PIN "version 4 of store-pin"')]],
  ["another limit", ({ store }) => { containerOf(store).resources.limits.cpu = "2"; }, [sent(["store", "cpu limit"], '"1"', 'cpu limit "2"')]],
  ["another version of HTTP", ({ web }) => { containerOf(web).ports[0].name = "http1"; }, [sent(["web", "port"], '"h2c 9000"', 'port "http1 9000"')]],
  ["another port", ({ web }) => { containerOf(web).ports[0].containerPort = 8080; }, [sent(["web", "port"], '"h2c 9000"', 'port "h2c 8080"')]],
  ["a service that anyone may call", ({ store }) => { store.body.invokerIamDisabled = true; }, [sent(["store", "reached by"], '"INGRESS_TRAFFIC_INTERNAL_ONLY, by its callers"', 'reached by "INGRESS_TRAFFIC_INTERNAL_ONLY, by anyone"')]],
  ["a service that is reached from outside", ({ store }) => { store.body.ingress = "INGRESS_TRAFFIC_ALL"; }, [sent(["store", "reached by"], '"INGRESS_TRAFFIC_INTERNAL_ONLY, by its callers"', 'reached by "INGRESS_TRAFFIC_ALL, by its callers"')]],
  ["the address of another database", ({ orders }) => { containerOf(orders).env[0].value = "10.20.0.4"; },
    [sent(["orders", "env DB_HOST"], '"<example-project:us-central1:orders>"', 'env DB_HOST "10.20.0.4"')]],
  ["a program with no way to its database", ({ orders }) => { delete orders.body.template.vpcAccess; },
    [sent(["orders", "leaves by"], '"PRIVATE_RANGES_ONLY through inside"', 'leaves by "Cloud Run\'s own network"')]],
  ["a program that sends all by the network of its database", ({ orders }) => { orders.body.template.vpcAccess = BY_THE_NETWORK; },
    [sent(["orders", "leaves by"], '"PRIVATE_RANGES_ONLY through inside"', 'leaves by "ALL_TRAFFIC through inside"')]],
  ["a caller that does not leave by the network", ({ sweep }) => { delete sweep.body.template.template.vpcAccess; }, [sent(["sweep", "leaves by"], '"ALL_TRAFFIC through inside"', 'leaves by "Cloud Run\'s own network"')]],
  ["a second container", ({ web }) => { web.body.template.containers.push({ name: "sidecar", image: "other" }); }, ['"web" declares nothing more, and Google is sent another container "sidecar"']],
  ["two that run as one account", ({ web }) => { web.body.template.serviceAccount = mail("store-cloud-run"); }, [
    `"web" runs as ${mail("store-cloud-run")}, and so does another`, 'cluster.toml has it that "web" may call "store", and nothing grants that',
    `cluster.toml has no use for a grant that is made: serviceAccount:${mail("shop-web")} roles/run.invoker ${THERE}/services/store`,
  ]],
  ["a job that is not made", (requests) => { delete requests.sweep; }, [
    `"sweep" has no ${THERE}/jobs/sweep`,
    ...[`${THERE}/services/shop-ledger`, `${THERE}/services/store`].map((object) => `cluster.toml has no use for a grant that is made: serviceAccount:${mail("sweep-cloud-run")} roles/run.invoker ${object}`),
  ]],
  ["a call that nothing lets through", (requests) => { delete requests.sweepCallsLedger; }, ['cluster.toml has it that "sweep" may call "ledger", and nothing grants that']],
  ["a grant to anyone", ({ sweepCallsStore }) => { sweepCallsStore.body.policy.bindings[0].members.push("allUsers"); }, [`cluster.toml has no use for a grant that is made: allUsers roles/run.invoker ${THERE}/services/store`]],
  ["a secret that its bundle is not given", (requests) => { requests.other = grant(SECRETS, `${PROJECT}/secrets/other`, "roles/secretmanager.secretAccessor", "shop-web"); },
    [`cluster.toml has no use for a grant that is made: serviceAccount:${mail("shop-web")} roles/secretmanager.secretAccessor ${PROJECT}/secrets/other`]],
  ["a caller that is made before it may call", (requests) => moved(requests, "web", "webAccount"), ['"web" is made before it may call "store"']],
];
for (const [what, edit, lines] of differing) {
  test(`what is made is held to cluster.toml: ${what}`, async (t) => {
    const { google, refusals } = await applied(t, cluster, edit);
    assert.deepEqual(refusals, {});
    assert.deepEqual(differences(cluster, ENV, google).sort(), [...lines].sort());
  });
}

test("of two that call each other, either may be made before it may call", async (t) => {
  const around = await clusterOf(t, (doc) => doc.connections.push({ name: "web", from: "store", appProtocol: "art.http2", targets: [{ env: ENV, bundle: "web", port: "web" }] }));
  const { google, refusals } = await applied(t, around, (requests) => {
    requests.storeCallsWeb = mayCall("shop-web", "store-cloud-run");
    moved(requests, "web", "webAccount");
  });
  assert.deepEqual({ refusals, differs: differences(around, ENV, google) }, { refusals: {}, differs: [] });
});

test("the stand-in refuses what could not work there, and keeps each request with its answer", async (t) => {
  const refusalOf = async (edit) => (await applied(t, cluster, edit)).refusals;
  assert.deepEqual(await refusalOf((requests) => { delete requests.storeAccount; }), {
    store: `400: ${THERE}/services/store: service account ${mail("store-cloud-run")} does not exist`,
    webCallsStore: `404: ${THERE}/services/store does not exist`, sweepCallsStore: `404: ${THERE}/services/store does not exist`,
  });
  assert.deepEqual(await refusalOf((requests) => moved(requests, "pin", "store")), {
    store: `400: ${THERE}/services/store: ${mail("store-cloud-run")} may not read ${PROJECT}/secrets/store-pin`,
    webCallsStore: `404: ${THERE}/services/store does not exist`, sweepCallsStore: `404: ${THERE}/services/store does not exist`,
  });
  assert.deepEqual(await refusalOf((requests) => { requests.sweepAccount = requests.webAccount; requests.sweep = requests.web; }), {
    sweepAccount: `409: ${PROJECT}/serviceAccounts/${mail("shop-web")} is there`, sweep: `409: ${THERE}/services/shop-web is there`,
  });

  const { google } = await applied(t, cluster);
  const get = async (host, path) => ask(google, { method: "GET", host, path });
  const { body: store } = await get(RUN, `/v2/${THERE}/services/store`);
  assert.deepEqual([store.uri, store.urls], ["https://store-h4sh3dname-uc.a.run.app", ["https://store-123456789012.us-central1.run.app", "https://store-h4sh3dname-uc.a.run.app"]]);
  assert.deepEqual((await get(SECRETS, `/v1/${PROJECT}/secrets/store-pin:getIamPolicy`)).body.bindings, asApplied().pin.body.policy.bindings);
  // A project has the number that is in those addresses. Its lookup asks who pays for it, too.
  assert.deepEqual((await get(PROJECTS, `/v1/${PROJECT}?alt=json`)).body, { projectId: "example-project", projectNumber: "123456789012", name: "example-project", lifecycleState: "ACTIVE" });
  assert.deepEqual((await get(BILLS, `/v1/${PROJECT}/billingInfo?alt=json`)).body, { name: `${PROJECT}/billingInfo`, projectId: "example-project", billingEnabled: false });
  assert.equal((await ask(google, { host: PROJECTS, path: `/v1/${PROJECT}`, body: {} })).status, 404);
  // Another's has a number of its own, and one that is not there may not be read.
  assert.equal((await get(PROJECTS, "/v1/projects/other-project")).body.projectNumber, "210987654321");
  for (const [host, path] of [[PROJECTS, "/v1/projects/no-project"], [BILLS, "/v1/projects/no-project/billingInfo"]]) assert.equal((await get(host, path)).status, 403);
  // A database that cluster.toml names is there, at the address its program is given.
  const database = (await get(DATABASES, `/sql/v1beta4/${PROJECT}/instances/orders?alt=json`)).body;
  assert.deepEqual([database.connectionName, database.ipAddresses], ["example-project:us-central1:orders", [{ type: "PRIVATE", ipAddress: "10.20.0.3" }]]);
  assert.equal((await get(DATABASES, `/sql/v1beta4/${PROJECT}/instances/other`)).status, 404);
  assert.equal((await get(RUN, `/v2/${THERE}/services/other`)).status, 404);
  assert.deepEqual(google.asked.at(-1), { method: "GET", path: `/v2/${THERE}/services/other`, query: {}, body: null, status: 404 });
});

test("the stand-in is Google's API and no other host, and keeps which others it is asked for", async (t) => {
  const google = await standIn(issued);
  t.after(() => google.close());
  await assert.rejects(ask(google, { method: "GET", host: "checkpoint-api.example", path: "/" }), new Error("the proxy answered 403"));
  // A request with no TLS is one that a proxy is given whole.
  const { hostname, port } = new URL(google.url);
  const status = await new Promise((done, fail) => {
    askProxy({ hostname, port, path: "http://metadata.example/token", agent: false }, (res) => { res.resume(); done(res.statusCode); }).on("error", fail).end();
  });
  assert.equal(status, 403);
  assert.deepEqual({ refused: google.refused, asked: google.asked }, { refused: ["checkpoint-api.example:443", "http://metadata.example/token"], asked: [] });
});
