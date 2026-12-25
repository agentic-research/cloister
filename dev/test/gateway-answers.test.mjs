// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/gateway-answers.mjs names each answer that is not the expected one, and
// exits so that `task cluster:test` can tell. That a gateway gives the
// expected ones is held where one runs (gen/test/emit-workerd-code.test.mjs).
//
// Run with:
//   node --test dev/test/gateway-answers.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";

const SCRIPT = resolve(import.meta.dirname, "../gateway-answers.mjs");

/** Run the script on `args`. A run that fails rejects with its exit code and what it wrote. */
const asked = (...args) => promisify(execFile)(process.execPath, [SCRIPT, ...args], { timeout: 60_000 });

/** Each line of `stdout`, up to what it says was expected. */
const found = (stdout) => stdout.trimEnd().split("\n").map((line) => line.split(", not ")[0]);

test("an answer is named when its status, what it says or its form is not the expected one, and the rest are asked for", async (t) => {
  const answers = {
    "/health": [503, '{"status":"ok"}'],
    "/.well-known/mcp-registry/v0.1/servers": [200, '{"servers":[]}'],
    "/identity/health": [200, "ok"],
    "/mcp": [503, "CA bundle unavailable"],
  };
  const server = createServer((req, res) => {
    const [status, content] = answers[req.url];
    res.writeHead(status).end(content);
  });
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => new Promise((closed) => server.close(closed)));
  await assert.rejects(asked(`http://127.0.0.1:${server.address().port}`), ({ code, stdout, stderr }) => {
    assert.deepEqual({ code, stderr, found: found(stdout) }, {
      code: 1,
      stderr: "",
      found: [
        'FAIL  GET /health is answered 503 "{\\"status\\":\\"ok\\"}"',
        'FAIL  GET /.well-known/mcp-registry/v0.1/servers is answered 200 "{\\"servers\\":[]}"',
        "ok    GET /identity/health",
        'FAIL  POST /mcp is answered 503 "CA bundle unavailable"',
      ],
    });
    return true;
  });
});

test("a request nothing answers is named with why", async () => {
  await assert.rejects(asked("unix:/nowhere/gateway.sock"), ({ code, stdout }) => {
    assert.deepEqual({ code, found: found(stdout) }, {
      code: 1,
      found: ["GET /health", "GET /.well-known/mcp-registry/v0.1/servers", "GET /identity/health", "POST /mcp"].map((request) => `FAIL  ${request} is not answered: ENOENT`),
    });
    return true;
  });
});

test("with no address it says how it is run, and asks nothing", async () => {
  await assert.rejects(asked(), { code: 2, stdout: "", stderr: "usage: node dev/gateway-answers.mjs http://localhost:8787 | unix:<socket path>\n" });
});
