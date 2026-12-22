// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An input's connection names a socket only when it dials one (ADR-0051 §5),
// and the parser and the resolver read that rule in one place.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connectionProblem, udsSocketPath } from "../../lib/cluster/input-connection.mjs";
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
