---
title: "ADR-0065: Receipts carry an origin set — confidence is derived from provenance, not declared"
status: Accepted (2026-12-30)
date: 2026-08-05
tags: [receipts, provenance, attestation, trust-boundary, apas, wire-format]
threat_model: docs/security/threat-model.md
tracking-bead: cloister-16f81c
---

## Context

`ReceiptCommitment` (`src/wire/receipts.ts:140`) commits to `nonce`,
`requestHash`, `status`, `bodyHash`, `headersHash`, `timestampMs`, `actorFp`,
`epoch`.

That is a complete account of **which bytes moved and who moved them**. It is
silent on **where the content came from**. A body cloister composed itself and a
body containing a README fetched from a hostile host hash identically well;
`bodyHash` is true of both and distinguishes neither.

So the receipt is the right artifact in the wrong vocabulary. It attests
transport integrity. It does not attest content provenance, and nothing else in
cloister does either.

### The asymmetry, stated exactly

cloister has trust labels — for **executors**:

- `trustedTier @2 :Bool` (`manifest/cluster.capnp:611`) — a workerd instance is
  trusted or not, enforced by lint Inv 6 against `input.workerdId`.
- `provenance @9 :Text` (`manifest/cluster.capnp:1045`) — where a harness target
  came from.

It has **none for data**. Grepping `provenance|origin|untrusted|trustLabel`
across `src/wire/receipts.ts` and `src/routes/bead-create-orchestrator.ts`
returns exactly one hit, and it is the string `"access-control-allow-origin"` in
a header denylist.

That asymmetry **is** the trusted-tool-loads-untrusted-input problem. Every
mechanism cloister has built bounds what a *compromised* tool can reach:
ADR-0013 slice grants, `confinement/v1` default-DENY dimensions, Inv 1's
no-egress rule, the vault proxy's credential custody. None of them say anything
about what a *correctly behaving* tool was told. A confined, attested,
correctly-functioning agent that reads a poisoned issue description and writes a
bead is operating entirely within its declared boundary, and every receipt on
that path verifies.

### Why this is exactly the APAS L3 → L4 line

`signet/docs/apas/agent-provenance-standard.md` §2 puts it in the same terms.
L3 (Isolated Execution) proves "the dispatch operated within declared
boundaries" and states in as many words what it does **not** prove: "The
dispatch's inputs were not poisoned." That is L4 (Verified Inputs).

Measured against L4's five requirements, cloister is closer than the spec's
`[TARGET — future]` label suggests, because cloister already sits on the seam
every input crosses:

| L4 requirement | cloister today |
|---|---|
| Work-item descriptions immutable, content-hashed | **Shipped** — `beads.content_hash`, BlobStore canonical bytes, ADR-0012 handoff. APAS names `BeadSpec::content_hash` as its reference implementation. |
| MCP server responses logged and hashed | Mechanism present (`bodyHash`); cloister *is* the proxy. Origin absent. |
| Model provider responses logged | Mechanism present — the vault proxy sees all of it. |
| System prompts / skills content-hashed and attested | Partial — ADR-0043 delivers them with load-event receipts, but does not distinguish them as *prompt inputs*. |
| Agent definition + runtime attested | Partial — `confinementDigest`, ADR-0041 image pins, ADR-0062 `executionMode`. No runtime SBOM. |

Three of five have the mechanism and lack only the vocabulary. The distance to
L4 is not five features; it is **one missing concept, absent in five places**.

## Decision

### 1. A receipt payload carries an origin set

An **origin set** is the set of sources the committed content derives from. It
travels with content through the pipeline and is committed in the receipt, so a
receipt says *content used*, not merely *bytes moved*.

### 2. An origin names a vouching authority, not a boolean

An entry is `(uri, vouchedBy)` — not `(uri, trusted: Bool)`.

`manifest/cluster.capnp:534` already argues this for a sibling field: *"A
REASON, not a boolean, for the same cause as `HarnessTarget.provenance`."* The
same cause applies with more force here, for a reason specific to provenance:

**Trust is deployment-relative and the ingest point does not know it.** A host
an internal deployment trusts is one a federated peer does not. A boolean baked
in at fetch time freezes one deployment's answer into bytes that outlive it and
travel to peers who would answer differently. Naming the authority defers the
trust decision to whoever evaluates the receipt, against *their* trust set —
which is how `resolveLeaseGate` already treats CA authority, and how the
disclosure endpoint already treats peer attestations.

An origin with no vouching authority is representable and means exactly that:
ingested, unvouched. It is not an error. It is the common case for anything an
agent fetched off the open web, and being able to *say so* is the point.

### 3. Confidence is DERIVED from the origin set, never declared

This is the enforcement answer, and it is deliberately not a new field to set.

A `confidence` an author writes is a **claim**. A confidence computed from the
origin set is a **fact**. Nothing may assert full confidence in a fact whose
origin set is unvouched-only; that is not a rule applied to the value, it is a
consequence of how the value is obtained.

Every other authority question in cloister already resolves this way and
fail-closed: `resolveLeaseGate` treats *no authority at all* as enforce-then-fail
rather than off (ADR-0053); confinement dimensions are default-DENY with no
unrestricted mode; the capability matchmaker fails the build on unsatisfied,
ambiguous, self-provided or cyclic declarations rather than resolving one
arbitrarily (ADR-0027/0054). An unvouched-only origin set is the same shape as
an empty authority, and gets the same answer.

### 4. Mint at ingest, union at compose — and rail it

- A stage that **ingests** external content mints an origin entry for it.
- A stage that **composes** content unions its inputs' origin sets.
- A stage that emits content with an empty origin set, when its inputs' were
  non-empty, is a bug.

That last line is the rail, and it is the load-bearing half of this ADR. **A
field set at one hop and dropped at the next is strictly worse than no field**:
it reads as verified provenance while being a guess, and a consumer that trusts
it is worse off than one that knew nothing. This is the identical failure to
`cloister-d2ba07`, where a digest was computed faithfully — correct BLAKE3 over
correct canonical bytes — of a document that was never schema-valid. The
mechanism was sound and the meaning was false.

Per CLAUDE.md's standing rule, the rail lands in the same change as the field.

### 5. Enforcement at write time

The check belongs where the substrate decides, not where a consumer reads.
Write time is a boundary; attestation time and read time are labels. ADR-0054's
"the model parses, the substrate decides" settles this.

Concretely: `src/routes/bead-create-orchestrator.ts` already runs the ADR-0012
four-step handoff and writes `peer_attestations` rows against the authorizing
cert, and `beads.content_hash` already links a bead row to its canonical bytes.
Origin travels on that existing path.

Writing a bead whose origin set is unvouched-only is **not refused** — an agent
summarising a fetched page is a legitimate workflow and refusing it would push
users to strip provenance to get work done, which is the worst possible outcome.
What is refused is *attesting it as though it were vouched*. The row records
what it is.

## Scope — phased, smallest load-bearing slice first

1. **`bead_create`.** The one state-boundary write already participating in the
   §13.4 audit chain. Smallest slice that is end-to-end real rather than
   decorative.
2. **MCP proxy responses.** Where cloister sees the most untrusted content and
   already computes `bodyHash`.
3. **Skills and system prompts** (ADR-0043 load-event receipts), which closes
   L4's fourth requirement.

Phase 1 alone does not reach L4. It is chosen because a provenance mechanism
proven on one real path is worth more than one declared across three.

## What this does NOT claim

Stated explicitly, because a provenance feature invites all three overclaims.

**Origin is not safety.** A vouched host serving attacker-controlled content
yields a vouched origin. Origin sets bound *accountability* — who vouched, so
who is answerable — not content safety. Anyone reading this ADR as "poisoned
input is now solved" has read it wrong. L4 is "Verified Inputs", and verified
means attributable, not benign.

**Origin sets are disclosure surface.** Source URIs in a receipt are metadata
about what an agent read. The disclosure endpoint's constant-time 404 and
HMAC-signed cursors exist because peer-existence was an oracle (threat model
§9); origin sets are a richer oracle on the same surface. Extending the threat
model is a prerequisite for phase 2, not a follow-up — per CLAUDE.md, a new seam
means the model is extended first.

**This does not make cloister L4-conformant.** It supplies the missing concept.
Two of the five requirements stay partial afterwards, and APAS L4 also wants a
runtime SBOM that ADR-0041's image pins only approximate.

## Alternatives considered

**Do nothing; document the gap.** The status quo, and it is what makes L4
unreachable rather than merely unimplemented. Receipts already look like
provenance to a reader — they are signed, they are chained, they name an actor —
so the gap is actively misleading, not just absent.

**A boolean trust label at ingest.** Cheaper, and wrong for the reason in
Decision 2: it freezes one deployment's trust answer into bytes that travel to
peers with different answers. It also cannot express "ingested, unvouched" as
distinct from "ingested, judged untrustworthy", and those are different facts.

**Reuse `trustedTier`.** Wrong axis. It labels executors; this labels data. The
whole finding is that cloister conflated having the former with having the
latter.

**Label at read time — let consumers decide.** Preserves flexibility and
provides no boundary. A consumer that forgets to check is indistinguishable from
one that checked and passed, which is the property `lint:silent-swallow` and the
gate-integrity rails exist to deny elsewhere.

**Full information-flow typing.** The rigorous answer, and not available:
cloister proxies opaque content it cannot type, and a mechanism that only works
on content cloister parses would miss the MCP responses that matter most.

## Consequences

- **The signed commitment changes shape.** Adding a key to the canonical-CBOR
  map changes the bytes under the signature, so this is a receipt-version
  concern: verifiers must accept both, and pre-origin receipts stay verifiable
  as what they are — receipts that make no provenance claim. Absent must not be
  readable as vouched. That is the same fail-closed reading `resolveCABundle`
  gives an absent CA.
- Origin propagation becomes a property every content-composing stage owes,
  enforced by rail rather than discipline.
- `bead_create`'s attestation rows gain a provenance dimension the §13.4 audit
  can use, and the threat model gains a seam to cover.
- The receipt stops being a transport artifact and becomes a provenance one,
  which is the vocabulary L4 is written in.

## Notes

This is the third instance in one session of a single defect class: an artifact
asserting a property of its own provenance that nothing verified. `notme-ebc9af`
— a cert hardcoding `authMethod: "passkey"` for an invite-authenticated session.
`cloister-d2ba07` — a digest over a document that was never schema-valid. Here —
a receipt that reads as provenance while committing only to transport. In each
case the substrate recorded what it was handed and presented it as what it had
established.

Decision 3 is the general fix for that class, which is why it is stated as
*derived, never declared* rather than as a validation rule. A validation rule
can be forgotten at one call site. A derivation has no call site to forget.

## Amendment 2026-12-26 — a set says when its sources are not all named (cloister-ca2582)

**Context.** Of what an upstream answers, the gateway wrote one origin: the
endpoint it asked, which cloister vouches for. That is a fact about the
channel. An upstream may pass on what it read elsewhere, a file, a page or
another server's answer, and none says whether it does. So the set held the
endpoint and left the rest out, and nothing in it said so. Decision 3's
derivation reads what a set holds, and the threat model has a set that leaves
sources out derive no better than `origin-asserted` (§21.0).

Two formats that list what went into a thing say whether the list is whole.
The SLSA provenance npm writes for a package built on GitLab names the
repository as its one material, and says `completeness.materials: false`
(npm 10.9.9). A CycloneDX 1.6 composition says whether it is `complete`,
`incomplete` or `unknown`, among others.

**Decision.**

- The set of what an upstream answers holds two origins: the endpoint, which
  cloister vouches for, and `interlace:unnamed-origin`, which nobody does. The
  second says that the content may derive from sources the set does not name.
  Its name is Interlace's, as a peer's is, since any writer of a set may have
  to say it.
- Decision 3 stands as it was. A set is `origin-attested` where its reader
  trusts the authority that vouches for each member, and no reader trusts an
  origin nobody vouches for. So a set that holds the unnamed origin is
  `origin-asserted` to every reader, and so is every union with it.
- One function writes both (`upstreamOrigins`, `src/wire/origin.ts`), and no
  other file of the gateway's code writes an origin entry
  (`lint:origin-derivation`), so no stage writes the first and forgets the
  second.
- A peer says the same of the sources it declares by naming that origin among
  them (`bead_create`'s `origins`, whose schema tells it how). Nobody vouches
  for it there either, so a reader that trusts the peer does not take its list
  for the whole.
- A stored set is read whole or not at all (`parseOrigins`). An entry that
  cannot be read is a source the rest would be read without, so a set that
  holds one makes no claim.

**Consequences.**

- `origins_hash` in the receipt for a proxied tool call is the digest of the
  new set. What the key means is as it was (interlace-spec 0.2.0-draft
  RECEIPTS.md §2.1). The gateway keeps no copy of that set: it writes the set
  from its declaration for each answer.
- No set the gateway writes of what it fetched reaches `origin-attested`
  today. One can when its upstream names the sources of an answer, under an
  authority its reader trusts. How an upstream would say them, and what holds
  it to them, is not decided here.
- What an `mcpProxy` backend's upstream answers has a set. The backends of the
  other kinds that ask a peer, the catalogues `tools/list` merges, and the
  vault's upstreams have none yet, and derive `origin-unknown`. Decision 4
  owes each one (`cloister-16f81c`; threat model §21, row 21.7).

Rejected:

- A flag, on the set or on the endpoint's entry, as those two formats have it.
  A reader that does not know the flag takes the set for whole, and a union
  needs a rule of its own to carry it. The rule there is reads a member nobody
  vouches for as it should, and a union keeps every member.
- A field by which an operator declares that an upstream's content is its own.
  It would raise the word by a claim nothing checks, which decision 3 rules
  out.
- The endpoint once more, vouched for by nobody. It would say that nobody
  stands behind the endpoint, and cloister does.
- No origin for the endpoint. That drops the one thing cloister saw.

Tests: `test/wire/origin.test.ts`, `test/manifest/mcp-proxy-dynamic.test.ts`,
`test/spec/interlace-receipts.test.ts`, `lint/test/origin-derivation.test.mjs`.

## Amendment 2026-12-26 — the set is specified, with vectors (cloister-ca2582)

**Context.** A receipt commits to a set by its digest, and whoever is given
the set derives for itself what it supports (decision 3). So two
implementations have to write one set as the same bytes and derive by the same
rule. Both rules were in cloister's module alone (`src/wire/origin.ts`). The
threat model had what `origin-attested` means still to be fixed by published
vectors (§21, row 21.6). The module also read a set from any JSON that gave
one, in any order, so many texts could say one thing where only one of them
has the digest.

**Decision.**

- interlace-spec 0.2.0-draft
  [ORIGINS.md](../../interlace-spec/0.2.0-draft/ORIGINS.md) defines the set:
  what an origin and an authority are, the set's one text, its digest, and
  what a reader derives. Its vectors (`test-vectors/origins.json`) hold each.
  What `origin-attested` means is that rule, which anyone can run, and no
  authority is asked for it.
- The text is the one cloister already writes: RFC 8785's form of the list,
  ordered by `uri` and then `vouchedBy`, each by its UTF-16 code units. No
  digest changes.
- A set is read from that text and from no other (`parseOrigins`). JSON in
  another order, with white space, or with an origin or a member twice makes
  no claim. Neither does a set that holds an empty `uri`, text no UTF-8
  encodes, or the unnamed origin under an authority.
- The digest is over the text alone, so it does not hide a set that can be
  guessed. ORIGINS.md says so (§7). The sets committed today name the endpoint
  asked and nothing it read, and row 21.3 of the threat model has the rest
  open: it comes before a receipt commits to sources that were read.

**Consequences.** Any other implementation that writes a set, or is given one,
can be held to the same file. No code of the gateway's reads a stored set back
yet: a row keeps it for whoever is given it, by a surface that is still to be
decided (ORIGINS.md §9).

Rejected:

- A set read from any JSON that gives it, with the digest checked over the text
  as it was given. A member written twice is one origin to one parser and
  another to the next, so two readers of one text would not have one set.
- CBOR, which the commitment is written in. A row keeps its set as text, and
  each digest made so far is over that text.
- A salt in the digest now. Whoever is given the set needs the salt too, so
  what gives a set decides it, and nothing does yet.

Tests: `test/spec/interlace-origins.test.ts`, `test/wire/origin.test.ts`.
