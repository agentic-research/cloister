# interlace-spec 0.2.0 amendment: the origin set (what a receipt's `origins_hash` commits to)

> **Status**: Draft, 2026-12-26.
> **Target version**: interlace-spec 0.2.0. [0.1.0](../0.1.0/README.md) has no
> origin set, and nothing of it changes here.
> **Tracking bead**: `cloister-ca2582`.
> **Defines**: the set whose digest is `origins_hash` in a receipt's
> commitment ([RECEIPTS.md](RECEIPTS.md) §2.1).
> **Vectors**: [`test-vectors/origins.json`](test-vectors/origins.json) (§6).

## 1. Background

A receipt commits to the bytes a recipient answered with. Where their content
came from is another question: a gateway passes on what a server behind it
answered, which that server may have read elsewhere, and a peer's request may
hold what the peer fetched. An origin set lists the sources the content
derives from and, for each, who says so. A receipt commits to the set by its
digest, so a set shown later can be checked against the answer it was written
for.

Two implementations agree on that digest only when they write one set as the
same bytes, and on what a set supports only when they conclude it by one
rule. This document fixes both.

## 2. The set

An **origin** is two texts:

- `uri` names a source the content derives from. It is never empty. It is
  compared as text, and nothing resolves it.
- `vouchedBy` names the authority that says the content derives from that
  source (§2.1). The empty text says that nobody does.

Each is text that UTF-8 encodes, so neither holds a lone surrogate.

An **origin set** holds no two origins equal in both texts. One `uri` that two
authorities vouch for is two origins, since each of them says it.

Content made of parts derives from the sources of every part, so its set is
the union of theirs. A set that leaves a source out reads as though it held
them all, so a recipient that records the sources a peer declares records
every one, or refuses the request.

### 2.1 Authorities

| `vouchedBy` | Who says the content derives from `uri` |
|---|---|
| the empty text | Nobody |
| `interlace:peer/<fp>` | The peer whose request declared it, `<fp>` being the `interlace-peer` value of its certificate (0.1.0 §1.4) |
| any other text | An authority named by the recipient that wrote the set, itself among them |

Names that begin `interlace:` are this specification's. Of those, a recipient
writes the one above alone.

A recipient vouches, under a name of its own, for what it saw itself, such as
which server it asked. A source a peer declares goes under the peer's name:
the recipient cannot check it, and the peer answers for it.

Two recipients may give one name to different authorities. So a reader trusts
a name only in the sets of a recipient whose names it knows. A receipt says
which recipient wrote its set (`actor_fp`).

### 2.2 The unnamed origin

```json
{"uri":"interlace:unnamed-origin","vouchedBy":""}
```

This origin says that the content may derive from sources the set does not
name. Nobody vouches for it: an origin with this `uri` and an authority is
malformed (§5).

- A recipient that asks a server whose answer does not say where it came from
  writes two origins, the server it asked and this one.
- A peer whose declared sources are not all it has names this `uri` among
  them. The recipient records it as it stands above, and not under the peer's
  name.

It is an origin, not a flag beside the set, so a union keeps it, and a reader
that has never heard of it reads the set by the same rule (§5).

## 3. Canonical text

A set is written one way: as the JSON array of its origins, each an object
whose two members are `uri` and `vouchedBy`, in the form RFC 8785 (JCS) gives
it. So it holds no white space, `uri` comes before `vouchedBy`, and a string
escapes only what RFC 8785 §3.2.2.2 has it escape.

RFC 8785 leaves an array in the order it has. A set's is by `uri`, and by
`vouchedBy` where two are equal, each compared by its UTF-16 code units, as
RFC 8785 §3.2.3 compares the names of an object's members.

The empty set is `[]`.

## 4. Digest

`origins_hash` is the SHA-256 of the canonical text in UTF-8. The empty set
has none: the commitment for an answer whose set is empty holds no
`origins_hash` (RECEIPTS.md §2.1).

## 5. Reading a set

A reader given a set beside the receipt that commits to it first checks that
the SHA-256 of the text it was given is the receipt's `origins_hash`, and
takes nothing from a text that fails.

A text is a set only when it is that set's canonical text (§3), with each
origin as §2 has it. Any other text is malformed, JSON that gives the same
origins in another form included. A reader takes no origin from a malformed
text: the ones it could read would read as all there are.

What a set supports depends on which authorities its reader trusts. So each
reader derives it, and no set, receipt or record states it:

1. **`origin-unknown`**, when there is no origin to read: no set was given, it
   is malformed, or it is empty.
2. **`origin-attested`**, when the reader trusts the authority of every origin
   in the set. The empty text names no authority, and no reader trusts it.
3. **`origin-asserted`**, in every other case.

So a set that holds the unnamed origin is never `origin-attested`, whatever
its reader trusts, and neither is a union with one.

## 6. Vectors

[`test-vectors/origins.json`](test-vectors/origins.json) holds the unnamed
origin (`unnamed_origin`) and three lists:

- `sets`: the parts a set is the union of, each as its writer gathered it; the
  set's canonical text; and its digest, `null` for the empty set.
- `derivations`: a set, by its name; whom a reader trusts, in words (`trusts`)
  and as names (`trusted`); and what the set derives for that reader. Some of
  the lists of names hold the empty text, which changes nothing.
- `malformed`: a text that is no set's canonical text, and what is wrong with
  it. Each derives `origin-unknown`, whatever its reader trusts.

A conforming implementation reproduces every entry. The file is ASCII, so it
writes any other character as an escape. In the canonical text that the file's
JSON gives, the character stands as itself.

## 7. Security considerations

- **A digest does not hide a set that can be guessed.** It is over the set's
  text and nothing else, so whoever holds a receipt can hash a guess and
  compare. A receipt goes to whoever is sent the answer.
- **A set says what its writer wrote.** Nothing in it shows that a source was
  left out, or that the unnamed origin belongs there and is missing. The
  recipient that signed the receipt answers for it.
- **An origin is not a judgment of its content.** `origin-attested` says that
  authorities the reader trusts name the content's sources. It does not say
  that a source is honest, or that the content is true or safe to act on.

## 8. Reference implementation (informational)

cloister writes, reads and digests a set, and derives what it supports, in
[`src/wire/origin.ts`](../../src/wire/origin.ts). Its MCP edge commits to the
set of what an `mcpProxy` backend's upstream answers
([`src/manifest/backends/mcp-proxy.ts`](../../src/manifest/backends/mcp-proxy.ts)),
and `bead_create` records the sources a peer declares
([`src/routes/bead-create-orchestrator.ts`](../../src/routes/bead-create-orchestrator.ts)).
It vouches as `cloister/lease-gate`.
[`test/spec/interlace-origins.test.ts`](../../test/spec/interlace-origins.test.ts)
runs every vector.

## 9. Open questions

1. **Giving a set to a reader.** This version defines no surface that gives
   one. Which one does, what scope a request for it needs, and whether the
   digest then covers a value that keeps a guess from being checked (§7) are
   open.
2. **Names across recipients.** A recipient that composes content from
   another's answer holds a set whose names are the other's (§2.1). How it
   writes them in a set of its own is open.
