// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `wholeAnswer` (lint/lib/whole-answer.mjs) settles however an answer ends.

import assert from "node:assert/strict";
import { request } from "node:http";
import { createServer } from "node:net";
import { test } from "node:test";

import { BrokenAnswer, wholeAnswer } from "../lib/whole-answer.mjs";

/**
 * What `wholeAnswer` says of a request to a server on loopback that writes
 * `answer` in one piece, and ends the connection by `ending` once the client
 * has read it: when it has its head, or at once where there is none.
 */
async function answered(t, answer, ending) {
  let asked;
  const server = createServer((socket) => {
    asked = socket.on("error", () => {});
    socket.once("data", () => (answer === "" ? ending(socket) : socket.write(answer)));
  });
  await new Promise((listening) => server.listen({ host: "127.0.0.1", port: 0 }, listening));
  t.after(() => new Promise((closed) => server.close(closed)));
  const req = request({ host: "127.0.0.1", port: server.address().port, agent: false });
  req.on("response", () => ending(asked));
  return wholeAnswer(req.end());
}

const closes = (socket) => socket.end();
const resets = (socket) => socket.resetAndDestroy();

test("an answer that arrives whole is its status, its headers and its text", { timeout: 30_000 }, async (t) => {
  assert.deepEqual(
    await answered(t, "HTTP/1.1 404 Not Found\r\ncontent-length: 4\r\nx-of: this\r\n\r\n\u00e9\u00e8", closes),
    { status: 404, headers: { "content-length": "4", "x-of": "this" }, text: "\u00e9\u00e8" },
  );
});

for (const [how, ending] of [["is closed", closes], ["is reset", resets]]) {
  test(`an answer whose connection ${how} before its end is a BrokenAnswer, which says what arrived of it`, { timeout: 30_000 }, async (t) => {
    const broke = (what) => (error) => {
      assert.ok(error instanceof BrokenAnswer, String(error));
      assert.equal(error.message, `an answer of 200 broke off after ${what}`);
      return true;
    };
    const head = "HTTP/1.1 200 OK\r\ncontent-length: 273\r\n\r\n";
    await assert.rejects(answered(t, head, ending), broke("its head"));
    await assert.rejects(answered(t, `${head}{"jso`, ending), broke(JSON.stringify('{"jso')));
    const chunked = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n4\r\nfour\r\n";
    await assert.rejects(answered(t, chunked, ending), broke(JSON.stringify("four")));
  });

  test(`a request whose connection ${how} before an answer begins fails with its own error`, { timeout: 30_000 }, async (t) => {
    await assert.rejects(answered(t, "", ending), { code: "ECONNRESET" });
  });
}
