---
status: Proposed
date: 2026-08-05
amends: ADR-0040
tracking-bead: cloister-67f767
---

# ADR-0064 — A harness credential env var belongs to an auth mode, not to a target

- **Status:** Proposed (2026-08-05)
- **Tracking bead:** `cloister-67f767`
- **Amends:** ADR-0040 (harness control/credential/audit plane) — keeps its
  custody/audit split, gives `stripEnv` the mode-awareness that split implies.
- **Pairs with:** ADR-0024 (`cloister/credential-isolation/v1`), ADR-0042
  (turnkey dev run).

Amended 2026-12-22, below: a confined harness's environment holds what its
run's policy names and nothing else, so these variables are what a
declaration may not give it; and on Linux the harness holds no capability.

## Context

`HarnessTarget.stripEnv` states its own purpose in `manifest/cluster.capnp`:

> Credential env vars scrubbed before exec, so a confined harness cannot see a
> key even if the operator exported one — **which would otherwise let it bypass
> the proxy by calling the provider directly.**

For `claude-code` the list is `["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]`.

`claude setup-token` mints a long-lived subscription credential in
`CLAUDE_CODE_OAUTH_TOKEN`. It is a credential env var by exactly the definition
above, and it is not in the list — it appears nowhere in the tree.

So an operator who runs `setup-token` and launches in **custody** mode gets the
API key vaulted and stripped as designed, and the OAuth token handed to the
confined harness.

### What that is, precisely

Narrower than first filed, and the correction matters because it changes the
priority. `src/harness-shim/index.ts` strips the `authorization` header unless
`HARNESS_SHIM_PRESERVE_AUTH` is set, and `launch.mjs` sets that **only in audit
mode**. So the token cannot reach the provider through cloister's proxy: the
header is removed and the vaulted key is injected. The request that leaves is
the authorized one, and it is receipted.

What remains is a least-privilege violation rather than a bypass: a confined
process is handed a live subscription credential it was never granted and has no
use for. Inert alone. Exfiltrable in combination with `cloister-2d420c`, where a
macOS harness could open a listener — which is why fixing either breaks the
chain, and why this ADR is not urgent on its own.

### Why one flat list cannot express the fix

Audit mode **requires** that variable in the harness environment. `vaultProxy`'s
`passthrough` injection exists for it: *"inject NOTHING. Forward the caller's own
request + auth headers to the upstream and emit the receipt. For
OAuth-subscription harnesses (Claude Code Max) where there is no key to vault —
cloister provides audit (receipts), not custody."*

So the same variable must be **stripped in custody and kept in audit**.
`launch.mjs` applies `env_strip: target.stripEnv` unconditionally, with no
knowledge of the resolved `AuthPlan`. Adding the token to `stripEnv` breaks
audit; leaving it out breaks custody. The list is asking the wrong question — it
asks *which target* rather than *which mode*.

## Decision

**A credential env var is declared against the auth mode that legitimately uses
it, and `env_strip` is computed from the resolved `AuthPlan`.**

Add one field to `HarnessTarget`, at a new ordinal, per the append-only rule:

```capnp
# Env var carrying a SUBSCRIPTION credential — one the harness authenticates
# with directly, rather than one cloister vaults on its behalf.
#
# Distinct from apiKeyEnv, and the distinction is the whole field: a key in
# apiKeyEnv is vaulted and injected at the proxy, so the harness never holds
# it. A subscription token cannot be vaulted — there is nothing for cloister
# to inject, because the credential IS the caller's own identity. Audit mode
# exists for exactly that case.
#
# STRIPPED in custody: the harness has a vaulted key and this would let it
# reach the provider on a second, unreceipted path.
# RETAINED in audit: it is the only credential the run has.
subscriptionTokenEnv @N :Text;
```

`resolveAuth` already returns `{mode: "custody", apiKey} | {mode: "audit"}`.
`buildPolicy` computes:

- **custody** — `stripEnv ∪ {apiKeyEnv} ∪ {subscriptionTokenEnv}`
- **audit** — `stripEnv ∪ {apiKeyEnv}`, retaining `subscriptionTokenEnv`

*Amended 2026-12-22: the policy strips no list. It names what the harness
keeps and what the run sets, and these sets are what a declaration may not
give it (below).*

For `claude-code`, `subscriptionTokenEnv = "CLAUDE_CODE_OAUTH_TOKEN"`. `codex`
declares none and is unaffected — it is `authModes = ["custody"]` only.

### The rail

A field that must be listed somewhere is a field someone forgets. `task lint`
gains a check: **every credential-shaped env var a declared harness understands
appears in exactly one of `apiKeyEnv`, `subscriptionTokenEnv`, or `stripEnv`.**

The bug this ADR fixes was never the missing string — it was that nothing
related the list to the invariant the schema comment states. A rail that only
checked "is the token in stripEnv" would pass the moment someone added it and
say nothing about the next credential.

## Alternatives considered

**Add it to `stripEnv` and drop audit mode.** Smallest change, and it deletes
the only path a Claude subscription can take through cloister. Audit is a
deliberate ADR-0040 posture — receipts without custody — not a gap.

**Strip it in both modes and have cloister vault the OAuth token.** Tempting:
the vault proxy already supports `authorizationBearer`, `credentialHeaders` is
generic over the credential string, and custody with a subscription would be
strictly better than audit. **Unverified, and it is the deciding fact** — nobody
has established that a `setup-token` credential authenticates as
`Authorization: Bearer` against the API rather than being Claude-Code-client
scoped. One request settles it. If it works, this ADR is superseded by a better
one and audit becomes a fallback rather than the subscription path. Recorded
here so that check is not lost.

**Leave it and document.** What the tree does today. Acceptable while the
composite risk needs `cloister-2d420c` too, and 2d420c is now fixed — so the
argument for leaving it has weakened rather than strengthened.

## Consequences

- One schema field, append-only, no ordinal renumbering.
- `env_strip` becomes a function of the auth plan, which is where the
  custody/audit distinction already lives. *Amended 2026-12-22: `env_strip`
  is replaced by `env_keep`, and the run's policy names what the harness's
  environment holds (below).*
- Targets declaring no subscription token are unaffected.
- The README claim *"You need an API key, not a Claude subscription"* becomes
  false and should be corrected in the same change — audit mode already shipped,
  and `setup-token` completes it.

## Amendment 2026-12-22 — a confined harness's environment is named, not stripped (`cloister-ca2582`)

**The harness was given the operator's environment less a list.** The
Decision above computes the list from the auth plan, and the sandbox removed
it and handed the harness every other variable. A list of what to remove
names the credentials someone wrote down for that target, so every other
variable the operator's shell held reached the agent: another provider's key,
a cloud's credentials, a forge's token, whatever the operator had exported
for other work.

### Decision

**The run's policy names what the harness's environment holds, and
`cloister-harness` gives it that and nothing else.** The policy's `env_strip`
is replaced by `env_keep`, the names the binary copies from its own
environment when it has them, beside `env_set`, the values the run sets. The
binary starts the harness from an empty environment, so a variable reaches the
agent only if the policy names it, and the policy holds the names of what it
keeps, so no value of the operator's is written to disk. The binary refuses a
name no environment can carry (empty, or holding `=` or NUL), a name the
policy keeps or sets twice, and a value holding NUL (`harness_environment`,
`tools/harness-sandbox/src/main.rs`). A policy that still says `env_strip` is
refused, as every field the binary does not read is.

What a run keeps and sets is one function, `environmentNames`
(`cli/lib/harness/environment.mjs`):

- **Every harness keeps what sudo keeps when it resets an environment**, the
  prior art for running a command with a known environment rather than the
  caller's: the minimal environment `env_reset` runs a command in (`TERM`,
  `PATH`, `HOME`, `MAIL`, `SHELL`, `LOGNAME`, `USER`), and what its `env_check`
  keeps when the value passes its check (`COLORTERM`, `LANG`, `LANGUAGE`,
  `LINGUAS`, `TZ`, and the `LC_*` the C library reads, held to what `locale`
  prints). sudo's default `env_keep` holds more, which stays out: `KRB5CCNAME`
  names a credential cache, `DISPLAY`, `XAUTHORITY` and `XAUTHORIZATION` reach
  the operator's X server, and `COLORS`, `LS_COLORS`, `PS1`, `PS2`, `HOSTNAME`
  and `XDG_CURRENT_DESKTOP` are a shell's or a desktop's.
- **In audit, the harness also keeps its subscription token**, the one
  credential the run has, as the Decision above says.
- **The run sets** the variable the target reads the shim's address from
  (`baseUrlEnv`), and `TMPDIR`, `TMP` and `TEMP` to the run's scratch
  directory (ADR-0042, amended 2026-12-21).
- **A declaration that says two things of one variable is refused** where it
  is read (`loadHarnessConfig`), for every mode a target declares: a name kept
  that the target reads a credential from (`credentialVariables`: `stripEnv`,
  `apiKeyEnv`, and in custody `subscriptionTokenEnv`), kept twice (a
  subscription token every harness keeps), kept and set, set twice, set and a
  credential, and the variable that moves the harness's state kept or set
  (ADR-0061, amended 2026-12-22). A mode no run has is refused there too
  (`declaredModes`, `cli/lib/harness/targets.mjs`): a run reads only whether
  audit is declared, so a misspelled mode would be one nothing reads. A
  confined run asks it again of the mode it resolves, before anything is
  minted (`resolvePlan`), since it can resolve one its target does not
  declare: custody, for a target that declares no mode.

`stripEnv` keeps its meaning, the variables a target reads a credential from,
and now says what a declaration may not give the harness. `cloister run
--dry-run` names the whole environment in each mode a target declares, by
name.

**On Linux, the harness holds no capability.** A run grants `/proc`
read-only, and Landlock refuses a confined process the environment and memory
map of each process outside its domain there, as it refuses it ptrace. Measured
on Linux 6.18 (Landlock ABI 7), a confined process whose effective set held
`CAP_SYS_ADMIN` or `CAP_PERFMON`, either alone, read them, and one that held
neither, `CAP_SYS_PTRACE` alone included, was refused. A harness root starts
holds every capability. So `cloister-harness` empties its permitted,
effective, inheritable and ambient sets before it execs the harness
(`drop_capabilities`), as bubblewrap leaves a sandboxed process no capability
by default, and sets `no_new_privs`, which keeps the exec from granting them
back as it grants them to root; applying the sandbox sets it too, and it is
set again so this does not rest on how nono applies it. The capabilities of a
user namespace the harness makes are that namespace's, and did not let the
read through.

### Tests

- `cli/test/harness/environment.test.mjs`: what each mode keeps and sets, each
  refusal, and every name `locale` prints kept.
- `cli/test/harness/confinement-shape.test.mjs`: the policy of every declared
  harness in each mode it declares, and no key's value in it.
- `cli/test/harness/harness-targets.test.mjs`: a declaration that says two
  things of one variable, or declares a mode no run has, is refused where it
  is read, and a run is refused in the mode it resolves before it mints
  anything.
- `cli/test/harness/cli-run.test.mjs`: what the dry run prints, names only.
- `tools/harness-sandbox/test/cloister-harness-binary.test.mjs`: the harness's
  environment is what the policy keeps and sets, and nothing else; a name
  given twice runs nothing; the harness's capability sets are empty and
  `no_new_privs` is set; and another process's environment is refused through
  `/proc`. Run as an unprivileged user, the last two pass whatever the binary
  does with capabilities, so CI also runs the file as root
  (`task test:harness-binary:root`), where they fail without the drop.

### What this leaves

- A variable a harness needs beyond these is not given to it, and no field
  declares one. The first target that needs one needs that field, declared,
  like the rest, in its `[[gateway.harnessTargets]]` row.
- macOS has no capabilities to drop. Whether Seatbelt keeps a confined process
  from another process's environment (`KERN_PROCARGS2`, which `ps -E` reads)
  is not yet tested.
