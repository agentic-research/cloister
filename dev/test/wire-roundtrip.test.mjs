// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Substrate equivalence, direction 2 (ADR-0005, cloister-5183bc): capnp reads
// what our encoder writes, and our decoder reads what capnp writes back from
// it as the same value.
//
// For each fixture wire/cross-check-fixtures.capnp lists, with R the bytes
// capnp evaluates it to:
//
//     R  --our decode-->  V   --our encode-->  B  --capnp decode-->  T
//     T  --capnp encode-->  B'  --our decode-->  V'       and V' is V
//
// capnp refuses B when our encoder writes what is not Cap'n Proto, and V'
// differs from V when it writes another value. Direction 1 holds V to what
// the fixture declares: test/wire/cross-check.test.ts, which runs in workerd,
// where nothing can start capnp. So this half is a Node test.
//
// The fixtures are the capnp file's one list, read through the generator's
// reader (gen/test/wire-fixtures.test.mjs holds it to the file), so a
// fixture added there is taken through here with no edit.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { fixtureBytes, listFixtures } from "../../gen/wire-fixtures.mjs";
import { WORD, WireBuilder } from "../../src/wire/codec.ts";
import { decodeManifest, encodeManifest } from "../../src/wire/manifest.ts";
import { decodeToolCall, encodeToolCall } from "../../src/wire/tool-call.ts";
import { decodeToolResult, encodeToolResult } from "../../src/wire/tool-result.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
/** The schema of the wire types, which the fixtures file imports. */
const SCHEMA = "wire/cloister.capnp";

/**
 * Our codec for each member of `Fixture`'s union, and the name of its type in
 * the schema, which `capnp decode` and `capnp encode` take. A wire type
 * added to the union has no row here until its codec is written, and a
 * fixture of it fails below, by name.
 */
const CODECS = {
  manifest: { type: "Manifest", encode: encodeManifest, decode: decodeManifest },
  toolCall: { type: "ToolCall", encode: encodeToolCall, decode: decodeToolCall },
  toolResult: { type: "ToolResult", encode: encodeToolResult, decode: decodeToolResult },
};

function codecFor(fixture, codecs = CODECS) {
  if (!Object.hasOwn(codecs, fixture.member)) {
    throw new Error(`${fixture.name}: no codec is listed for \`${fixture.member}\`, the member of Fixture's union that holds it`);
  }
  return codecs[fixture.member];
}

/** `capnp <verb>` on `input` as a value of `type`, against this checkout's schema. */
function capnp(verb, type, input, encoding) {
  return execFileSync(
    "capnp",
    [verb, "--no-standard-import", SCHEMA, type],
    // PWD is the directory capnp runs in, which it checks.
    { cwd: ROOT, env: { ...process.env, PWD: ROOT }, input, encoding, stdio: ["pipe", "pipe", "pipe"] },
  );
}

/**
 * Take `fixture` through `codec` and through capnp. Throws when capnp
 * refuses what the codec's encoder wrote, or the value does not come back.
 */
function roundtrip(fixture, codec) {
  const value = codec.decode(new Uint8Array(fixtureBytes(fixture)));
  const ours = Buffer.from(codec.encode(value));
  let text;
  try {
    text = capnp("decode", codec.type, ours, "utf8");
  } catch (error) {
    throw new Error(`${fixture.name}: capnp refuses what our encoder wrote: ${error.stderr ?? error.message}`, { cause: error });
  }
  const theirs = capnp("encode", codec.type, text, null);
  assert.deepStrictEqual(
    codec.decode(new Uint8Array(theirs)),
    value,
    `${fixture.name}: capnp read our encoder's bytes as\n${text}which our decoder does not read as the fixture's value`,
  );
}

for (const fixture of listFixtures()) {
  test(`${fixture.name}: what our encoder writes for it, capnp reads, and it comes back as the same value`, () => {
    roundtrip(fixture, codecFor(fixture));
  });
}

/** A ToolCall whose `upstreamId` is the list of `bytes`, whether they are a Text or not. */
function callOf(bytes) {
  const message = new WireBuilder();
  const root = message.reserveWords(1);
  const pointers = message.reserveWords(3);
  message.writeStructPointer(root, pointers, 0, 3);
  message.writeData(pointers, bytes);
  message.writeText(pointers + WORD, "rsry_status");
  return message.finalize();
}

test("a list of bytes that is no Text is refused by capnp, and by our decoder", () => {
  for (const [what, bytes] of [["with no NUL at its end", Buffer.from("abc")], ["with nothing in it", new Uint8Array(0)]]) {
    const message = callOf(bytes);
    assert.throws(() => capnp("decode", "ToolCall", message, "utf8"), /text that is not NUL-terminated/, `capnp reads a list ${what}`);
    assert.throws(() => decodeToolCall(message), { message: "ToolCall.upstreamId: a Text ends with a NUL terminator, and this has none" }, `our decoder reads a list ${what}`);
  }
  // The same message with a Text there is one both read.
  const message = callOf(Buffer.from("abc\0"));
  assert.match(capnp("decode", "ToolCall", message, "utf8"), /upstreamId = "abc"/);
  assert.equal(decodeToolCall(message).upstreamId, "abc");
});

test("a fixture of a wire type with no codec listed is refused, by name", () => {
  const [fixture] = listFixtures();
  const { [fixture.member]: _unlisted, ...others } = CODECS;
  assert.throws(
    () => codecFor(fixture, others),
    { message: `${fixture.name}: no codec is listed for \`${fixture.member}\`, the member of Fixture's union that holds it` },
  );
  // A name every object has is not a codec.
  assert.throws(() => codecFor({ name: "x", member: "toString" }), /no codec is listed for `toString`/);
});

test("an encoder that writes another value, or what is not Cap'n Proto, does not pass", () => {
  const fixture = listFixtures().find((candidate) => candidate.name === "toolCallBasic");
  assert.ok(fixture, "the fixture this test reads is listed");
  const codec = codecFor(fixture);
  roundtrip(fixture, codec);

  // Two text fields, written in each other's place: capnp reads the bytes,
  // as a value the fixture does not declare.
  const swapped = { ...codec, encode: (value) => codec.encode({ ...value, upstreamId: value.toolName, toolName: value.upstreamId }) };
  assert.throws(() => roundtrip(fixture, swapped), (error) => {
    assert.equal(error.name, "AssertionError");
    assert.match(error.message, /toolCallBasic: capnp read our encoder's bytes as/);
    assert.match(error.message, /upstreamId = "rsry_status"/);
    return true;
  });

  // The message, cut short of the size its header gives.
  const cut = { ...codec, encode: (value) => codec.encode(value).subarray(0, -8) };
  assert.throws(() => roundtrip(fixture, cut), /toolCallBasic: capnp refuses what our encoder wrote/);
});
