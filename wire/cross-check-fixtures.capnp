# cross-check-fixtures.capnp — reference encodings for the substrate-equivalence
# proof in Phase 2D-codec.D (cloister-5183bc).
#
# `fixtures` is the one list of them, and capnp is its reader: a fixture is
# added here and nowhere else. gen/wire-fixtures.mjs asks capnp for the list
# and for each fixture's bytes, from the repository's root:
#   capnp eval --no-standard-import wire/cross-check-fixtures.capnp fixtures -o json
#   capnp eval --no-standard-import wire/cross-check-fixtures.capnp 'fixtures.all[0].manifest' -b
#
# Both directions of the proof follow the list:
#   1. The bytes are written to test/wire/fixtures/canonical.ts, each under
#      its fixture's name. test/wire/cross-check.test.ts decodes them with
#      our hand-rolled decoder and says what each decodes to; it fails on a
#      fixture it says nothing of.
#   2. dev/test/wire-roundtrip.test.mjs takes each through our encoder and
#      back through capnp's.
# If the values match, our codec interoperates with the capnp reference.

@0xc1c0c0c0c0c0c1c0;
# A relative import, as cloister.capnp's of go.capnp is: it names the schema
# beside this file, so the fixtures are evaluated against the schema of the
# checkout they are in, with no import path. An absolute one needs an import
# root holding a `cloister/` directory, and in a worktree the root found was
# the main checkout's parent, so a worktree's fixtures read another branch's
# schema.
using Wire = import "cloister.capnp";

struct Fixture {
  # A value of one wire type, and the name its bytes are exported under in
  # test/wire/fixtures/canonical.ts. The generator holds a name to what capnp
  # takes as a const's: a lowercase letter, then letters and digits.
  name @0 :Text;
  union {
    manifest   @1 :Wire.Manifest;
    toolCall   @2 :Wire.ToolCall;
    toolResult @3 :Wire.ToolResult;
  }
}

struct Fixtures {
  # `capnp eval` writes a struct as JSON and refuses a bare list, so the list
  # is this struct's one field.
  all @0 :List(Fixture);
}

const fixtures :Fixtures = (all = [
  # ── Manifest fixtures ─────────────────────────────────────────────────────

  (name = "manifestCanonical", manifest = (
    sequence    = 42,
    publicKey   = 0x"1111111111111111111111111111111111111111111111111111111111111111",
    signature   = 0x"22222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222",
    contentHash = 0x"3333333333333333333333333333333333333333333333333333333333333333",
  )),
  (name = "manifestZeroSequence", manifest = (
    sequence    = 0,
    publicKey   = 0x"0000000000000000000000000000000000000000000000000000000000000000",
    signature   = 0x"00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    contentHash = 0x"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  )),

  # ── ToolCall fixtures ─────────────────────────────────────────────────────

  (name = "toolCallBasic", toolCall = (
    upstreamId    = "rosary",
    toolName      = "rsry_status",
    argumentsJson = 0x"7b7d",  # "{}"
  )),
  (name = "toolCallEmpty", toolCall = (
    upstreamId    = "",
    toolName      = "",
    # argumentsJson omitted intentionally. Acceptance of literal-empty Data
    # forms (`0x""`, `[]`) varies between capnp compiler versions and isn't
    # mandated by the spec (capnproto.org/language.html § Constants shows
    # only non-empty `0x"…"` examples). The portable form is to omit the
    # field; defaulted Data is the empty list, which is what we want here.
  )),
  (name = "toolCallWithArgs", toolCall = (
    upstreamId    = "leyline",
    toolName      = "lsp_hover",
    # canonical JSON: {"col":5,"file":"/x/foo.rs","line":10}
    argumentsJson = 0x"7b22636f6c223a352c2266696c65223a222f782f666f6f2e7273222c226c696e65223a31307d",
  )),
  (name = "toolCallByteOrderMark", toolCall = (
    # A Text that starts with a byte order mark: the mark is part of it.
    upstreamId    = "\xef\xbb\xbfrosary",
    toolName      = "rsry_status",
    argumentsJson = 0x"7b7d",  # "{}"
  )),

  # ── ToolResult fixtures ──────────────────────────────────────────────────

  (name = "toolResultEmpty", toolResult = (
    content = [],
    isError = false,
  )),
  (name = "toolResultErrorEmpty", toolResult = (
    content = [],
    isError = true,
  )),
  (name = "toolResultText", toolResult = (
    content = [
      (body = (text = "hello world")),
    ],
    isError = false,
  )),
  (name = "toolResultResource", toolResult = (
    content = [
      # raw bytes "opaque"
      (body = (resource = 0x"6f7061717565")),
    ],
    isError = false,
  )),
  (name = "toolResultBinary", toolResult = (
    content = [
      (body = (binary = (
        data     = 0x"89504e47",  # PNG signature first 4 bytes
        mimeType = "image/png",
      ))),
    ],
    isError = false,
  )),
  (name = "toolResultMixed", toolResult = (
    content = [
      (body = (text = "first")),
      (body = (binary = (data = 0x"010203", mimeType = "application/octet-stream"))),
      (body = (resource = 0x"6f706171756532")),
      (body = (text = "last")),
    ],
    isError = false,
  )),
  (name = "toolResultErrorWithText", toolResult = (
    content = [
      (body = (text = "tool failed: missing 'file' argument")),
    ],
    isError = true,
  )),
]);
