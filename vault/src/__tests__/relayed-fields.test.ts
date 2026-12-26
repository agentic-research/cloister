// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which lines of a message's header section a relay hands on
// (../relayed-fields.ts). What the vault leaves out besides is in
// vault.test.ts, what the gateway's own relays do in
// test/routes/relay.test.ts, and what the harness shim does, on the wire, in
// lint/test/harness-shim-relay.test.mjs.

import { describe, expect, it } from "vitest";
import { connectionFields, relayedFields } from "../relayed-fields.ts";

describe("relayedFields", () => {
  it("hands on each line in its order, by its lowercase name", () => {
    expect(relayedFields([["Set-Cookie", "a=1, b"], ["X-Two", " 2 "], ["set-cookie", "c=3"]])).toEqual([
      ["set-cookie", "a=1, b"],
      ["x-two", " 2 "],
      ["set-cookie", "c=3"],
    ]);
  });

  it.each([
    "Connection",
    "Keep-Alive",
    "Proxy-Connection",
    "TE",
    "Transfer-Encoding",
    "Upgrade",
    "Trailer",
    "Expect",
    "Proxy-Authenticate",
    "Proxy-Authorization",
  ])("leaves out %s, which is one connection's in any message", (name) => {
    expect(relayedFields([["a", "1"], [name, "said of it"], ["b", "2"]])).toEqual([["a", "1"], ["b", "2"]]);
  });

  it("leaves out each field the message's Connection names, on any of its lines and in any case", () => {
    expect(relayedFields([
      ["X-One", "1"],
      ["Connection", "close, x-ONE ,, X-Two"],
      ["x-two", "2"],
      ["connection", "X-Three"],
      ["X-Three", "3"],
      ["X-Four", "4"],
    ])).toEqual([["x-four", "4"]]);
  });

  it("takes no other field for the one that names them", () => {
    expect(relayedFields([["X-Connection", "x-one"], ["X-One", "1"]])).toEqual([["x-connection", "x-one"], ["x-one", "1"]]);
  });
});

describe("connectionFields", () => {
  it("names the fields left out, each once and in lowercase, and none the message has no line of", () => {
    const fields: Array<[string, string]> = [
      ["Connection", "close, X-Hop, X-Absent, not a name"],
      ["X-Hop", "1"],
      ["x-hop", "2"],
      ["TE", "trailers"],
      ["X-Kept", "3"],
    ];
    expect(connectionFields(fields)).toEqual(new Set(["connection", "x-hop", "te"]));
    // So each is a name `Headers` takes, whatever the message's Connection says.
    const headers = new Headers(fields);
    for (const name of connectionFields(headers)) headers.delete(name);
    expect([...headers]).toEqual([["x-kept", "3"]]);
  });

  it("names none of a message that has none", () => {
    expect(connectionFields(new Headers({ "x-kept": "1" }))).toEqual(new Set());
  });
});
