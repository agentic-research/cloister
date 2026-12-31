// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An input's connection names a socket only when it dials one (ADR-0051 §5), and
// an input that names a vault service is reached through it alone (ADR-0092
// §6). The parser and the resolver read that rule in one place.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connectionProblem, udsSocketPath, vaultServiceProblem } from "../../lib/cluster/input-connection.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

const BASE = `[metadata]\nname = "connection-probe"\nversion = "0.0.1"\n`;

test("an input with no connection, or one at its defaults, dials no socket", () => {
  for (const input of [
    { name: "x" },
    { name: "x", connection: { transport: { unset: null }, socketPath: "", vaultSlice: "" } },
    { name: "x", connection: { transport: "unset" } },
    { name: "x", connection: {} },
  ]) {
    assert.equal(connectionProblem(input), null);
    assert.equal(udsSocketPath(input), null);
  }
});

test("a uds connection dials the socket it names, as written, whichever form its transport is read in", () => {
  // The parser reads the union as capnp does; the resolver reads the word a file writes.
  for (const transport of [{ uds: null }, "uds"]) {
    const input = { name: "x", connection: { transport, socketPath: "/run/cloister-uds/x.sock" } };
    assert.equal(connectionProblem(input), null);
    assert.equal(udsSocketPath(input), "/run/cloister-uds/x.sock");
  }
});

test("a uds connection names its socket as a canonical absolute path", () => {
  const refusals = {
    "": 'input "x" declares connection.transport = "uds" with no socketPath: a uds connection names the socket to dial (ADR-0051 §5)',
    "run/x.sock": 'input "x" declares connection.socketPath = "run/x.sock", which is not a canonical absolute path: the socket is dialed as written, so name it from /, with no empty, . or .. segment, no trailing slash and no NUL (ADR-0051 §5)',
    // The resolver once trimmed the path; it is dialed as written now.
    " /run/x.sock": 'input "x" declares connection.socketPath = " /run/x.sock", which is not a canonical absolute path: the socket is dialed as written, so name it from /, with no empty, . or .. segment, no trailing slash and no NUL (ADR-0051 §5)',
    "/run/../x.sock": 'input "x" declares connection.socketPath = "/run/../x.sock", which is not a canonical absolute path: the socket is dialed as written, so name it from /, with no empty, . or .. segment, no trailing slash and no NUL (ADR-0051 §5)',
    // Another spelling of /run/x.sock, and a path that names a directory.
    "/run//x.sock": 'input "x" declares connection.socketPath = "/run//x.sock", which is not a canonical absolute path: the socket is dialed as written, so name it from /, with no empty, . or .. segment, no trailing slash and no NUL (ADR-0051 §5)',
    "/run/x.sock/": 'input "x" declares connection.socketPath = "/run/x.sock/", which is not a canonical absolute path: the socket is dialed as written, so name it from /, with no empty, . or .. segment, no trailing slash and no NUL (ADR-0051 §5)',
  };
  for (const [socketPath, refusal] of Object.entries(refusals)) {
    const input = { name: "x", connection: { transport: { uds: null }, socketPath } };
    assert.equal(connectionProblem(input), refusal);
    assert.throws(() => udsSocketPath(input), { message: refusal });
  }
});

test("a socketPath beside any other transport is refused, not carried undialed", () => {
  for (const transport of [{ unset: null }, "unset", undefined]) {
    const input = { name: "x", connection: { transport, socketPath: "/run/x.sock" } };
    const refusal =
      'input "x" declares connection.socketPath with transport = "unset", which dials no socket: only a uds connection reads one. ' +
      'Write transport = "uds" beside it, or remove socketPath (ADR-0051 §5)';
    assert.equal(connectionProblem(input), refusal);
    assert.throws(() => udsSocketPath(input), { message: refusal });
  }
});

test("an input that names a vault service is reached no other way: what stands beside the name would be read by nothing", () => {
  const uds = { transport: { uds: null }, socketPath: "/run/x.sock" };
  for (const [beside, names] of [
    [{ serviceBinding: "TOOLS" }, ["serviceBinding"]],
    [{ urlBinding: "TOOLS_URL" }, ["urlBinding"]],
    [{ connection: uds }, ["connection"]],
    [{ connection: { transport: "uds" } }, ["connection"]],
    [{ urlBinding: "TOOLS_URL", connection: uds, serviceBinding: "TOOLS" }, ["serviceBinding", "urlBinding", "connection"]],
  ]) {
    const input = { name: "x", vaultService: "tools", ...beside };
    const refusal =
      `input "x" gives vaultService and ${names.join(" and ")}: the vault makes its requests, at the URL the service "tools" ` +
      `declares, so nothing would read ${names.join(" or ")}. Give vaultService alone, or leave it out (ADR-0092 §6)`;
    assert.equal(connectionProblem(input), refusal);
    assert.throws(() => udsSocketPath(input), { message: refusal });
  }
  // An empty name names nothing, and a connection at its defaults is none.
  for (const input of [
    { name: "x", vaultService: "tools" },
    { name: "x", vaultService: "tools", serviceBinding: "", urlBinding: "", connection: { transport: { unset: null }, socketPath: "" } },
    { name: "x", vaultService: "", serviceBinding: "TOOLS", urlBinding: "TOOLS_URL" },
  ]) {
    assert.equal(connectionProblem(input), null);
    assert.equal(udsSocketPath(input), null);
  }
  assert.equal(udsSocketPath({ name: "x", vaultService: "", connection: uds }), "/run/x.sock");
});

test("the vault service an input names is one the gateway declares, whose credential a binding holds, and the input runs outside the cluster", () => {
  const services = [{ name: "tools", credentialBinding: "TOOLS_TOKEN" }, { name: "issues", credentialBinding: "" }];
  const problem = (vaultService, cluster = {}) => vaultServiceProblem({ name: "x", vaultService }, { host: undefined, services, ...cluster });
  assert.equal(problem("tools"), null);
  assert.equal(problem("Tools"), 'input "x" names the vault service "Tools", which no [[gateway.vaultProxyServices]] entry declares (declared: issues, tools) (ADR-0092 §6)');
  assert.equal(problem("tools", { services: [] }), 'input "x" names the vault service "tools", which no [[gateway.vaultProxyServices]] entry declares (declared: none) (ADR-0092 §6)');
  assert.equal(
    problem("issues"),
    'input "x" names the vault service "issues", which names no credentialBinding, so the vault has no credential to make its requests with: ' +
      "name the binding of the secret the input's server asks for (ADR-0092 §6)",
  );
  assert.equal(
    problem("tools", { host: "web" }),
    'input "x" names the vault service "tools", and it runs in bundle "web" of this cluster. The vault asks a host outside, and the gateway ' +
      "reaches a bundle by a connection: give the input the connection's serviceBinding in place of vaultService, or, if it runs outside the " +
      "cluster, a name no bundle has and no tenancy.host (ADR-0092 §6)",
  );
  // One that names none is none of the vault's, wherever it runs.
  for (const vaultService of ["", undefined]) assert.equal(problem(vaultService, { host: "web", services: [] }), null);
});

test("a transport that is not one member of its union is named, not read as unset", () => {
  for (const transport of [{}, { uds: null, unset: null }, null, 7]) {
    assert.throws(() => connectionProblem({ name: "x", connection: { transport } }), /which is not one member of its union$/);
  }
});

test("the parser refuses what the rule refuses, for every input, in the rule's words", async () => {
  const toml =
    `${BASE}\n[inputs.a]\nref = "x"\n[inputs.a.connection]\nsocketPath = "/run/a.sock"\n` +
    `\n[inputs.b]\nref = "y"\n[inputs.b.connection]\ntransport = "uds"\n`;
  await assert.rejects(parseTomlToCluster(toml), {
    message: [
      connectionProblem({ name: "a", connection: { socketPath: "/run/a.sock" } }),
      connectionProblem({ name: "b", connection: { transport: "uds" } }),
    ].join("\n"),
  });
  const read = await parseTomlToCluster(`${BASE}\n[inputs.a]\nref = "x"\n[inputs.a.connection]\ntransport = "uds"\nsocketPath = "/run/a.sock"\n`);
  assert.equal(udsSocketPath(read.inputs[0]), "/run/a.sock");
});

test("the parser holds the vault service of every input, where the input runs and what the gateway declares read from the file", async () => {
  const service = (name, binding) =>
    `\n[[gateway.vaultProxyServices]]\nname = "${name}"\nupstreamBaseUrl = "https://${name}.example/mcp"\ninjection = "authorizationBearer"\n${binding}`;
  const SERVICES = `${service("tools", 'credentialBinding = "TOOLS_TOKEN"\n')}${service("issues", "")}`;
  const services = [{ name: "tools", credentialBinding: "TOOLS_TOKEN" }, { name: "issues", credentialBinding: "" }];
  const input = ({ name, vaultService, more = "" }) => `\n[inputs.${name}]\nref = "x"\nvaultService = "${vaultService}"\n${more}`;
  const WEB = '\n[[bundles]]\nname = "web"\nkind = "external"\ntier = "cluster"\n[bundles.external]\nimage = "web:dev"\n';
  const wrong = [
    { name: "typo", vaultService: "tool" },
    { name: "keyless", vaultService: "issues" },
    // One runs in the bundle of its name, and one in the host it declares.
    { name: "web", vaultService: "tools", host: "web" },
    { name: "placed", vaultService: "tools", host: "web", more: '[inputs.placed.tenancy]\nhost = "web"\n' },
  ];
  const right = input({ name: "right", vaultService: "tools" });
  await assert.rejects(parseTomlToCluster(`${BASE}${SERVICES}${WEB}${right}${wrong.map(input).join("")}`), {
    message: wrong.map(({ host, ...one }) => vaultServiceProblem(one, { host, services })).join("\n"),
  });
  const read = await parseTomlToCluster(`${BASE}${SERVICES}${WEB}${right}`);
  assert.equal(read.inputs[0].vaultService, "tools");
  // One that names another way beside it is refused in that rule's words, as a uds connection is.
  await assert.rejects(parseTomlToCluster(`${BASE}${SERVICES}${input({ name: "both", vaultService: "tools", more: 'serviceBinding = "TOOLS"\n' })}`), {
    message: connectionProblem({ name: "both", vaultService: "tools", serviceBinding: "TOOLS" }),
  });
});
