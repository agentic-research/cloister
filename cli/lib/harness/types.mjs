// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness launch pipeline, typed. Three phases with one-way data flow:
//
//   resolvePlan(request)        reads config + stats paths. WRITES NOTHING,
//                               MINTS NOTHING.
//   performSetup(plan)          the ONLY code that mints or writes files.
//   launchSession(plan, setup)  the ONLY code that spawns children.
//
// A phase's input type is the previous phase's output type, and each output
// type has exactly ONE producer. So "launch without minting" and "mint before
// preflight" are not expressible as calls that type-check — the two ordering
// bugs this file exists to make unrepresentable are today enforced only by the
// order of statements in a 426-line script:
//
//   cloister-eb27ae  minted a cert, THEN discovered .env.local was missing,
//                    leaving a stray key per attempt.
//   cloister-eb33d4  --help fell through to the main path and minted.
//
// Types alone do not enforce anything unless something checks them. `scripts/`
// is NOT in the root tsconfig (which covers src/**/*.ts only) and has no
// checkJs, so JSDoc here would be decoration. cli/lib/harness/tsconfig.json
// turns it on for this directory and `task lint:harness-types` runs it — the
// same shape as src/harness-shim's standalone tsconfig + lint:shim, which
// exists for exactly this reason.

/** @typedef {0|1|2} ExitCode */

/**
 * Operator-facing misuse: bad flag, unknown target, unsupported mode.
 *
 * Callers map this to exit 2, matching harness-targets.mjs's UsageError
 * convention ("callers exit 2 rather than stack-trace"). resolvePlan re-throws
 * that UsageError as-is so there is one vocabulary, not two.
 */
export class LaunchUsageError extends Error {}

/**
 * A missing prerequisite of the SECURITY-RELEVANT step: .env.local absent, the
 * confine binary unbuildable, the harness executable unresolvable.
 *
 * Thrown from resolvePlan — i.e. BEFORE minting. That is the cloister-eb27ae
 * invariant expressed as an ordering of TYPES rather than an ordering of
 * statements: performSetup cannot run without a LaunchPlan, and a LaunchPlan
 * only exists once every precondition passed.
 *
 * `exitCode` preserves today's observable codes: a missing .env.local exits 1,
 * toolchain and exec-resolution failures exit 2.
 */
export class PreconditionError extends Error {
  /**
   * @param {string} message
   * @param {ExitCode} [exitCode]
   */
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "PreconditionError";
    this.exitCode = exitCode;
  }
}

/**
 * Kernel confinement as REQUESTED, before resolution.
 *
 * @typedef {object} SandboxRequest
 * @property {"nono"} provider    The only provider. An unknown string is a
 *                                LaunchUsageError at the bin boundary, so this
 *                                type never carries one.
 * @property {string[]} workdirs  The writable roots, in the order given. The
 *                                FIRST is the primary and becomes the harness's
 *                                cwd, so order is meaningful and is never sorted.
 *                                Absolutized by resolvePlan. Required: none is
 *                                assumed, and none may reach a tree the run is
 *                                served from (./run-filesystem.mjs).
 * @property {string|null} [harnessBin]  Declared executable override.
 * @property {string[]} [harnessArgs]    Passed through to the harness verbatim.
 * @property {string} [label]            How the door spells a root in errors
 *                                       (`--repo`, `HARNESS_WORKDIRS`), so one
 *                                       validator can speak both vocabularies.
 */

/**
 * What the CALLER wants, before any resolution.
 *
 * Both bins construct one — harness-dev.mjs from argv + process.env, cli-run.mjs
 * from its already-parsed args with no env round-trip. Nothing downstream of
 * this type reads process.argv or process.env, which is what lets `cloister run`
 * call the pipeline directly instead of spawning node to re-parse an
 * environment it just constructed.
 *
 * @typedef {object} LaunchRequest
 * @property {string}      root        Repo root, absolute.
 * @property {string|null} targetName  null ⇒ the declared default target.
 * @property {boolean}     setupOnly
 * @property {boolean}     wantsAudit  --audit was passed explicitly.
 * @property {Record<string, string|undefined>} credentialEnv
 *                                     Where the target's declared key env var is
 *                                     read from, AFTER the target is known —
 *                                     which env var to read is the target's
 *                                     declaration, so the door cannot resolve it
 *                                     in advance without restating that mapping.
 *                                     Both doors pass process.env: an API key is
 *                                     genuinely an operator-supplied environment
 *                                     value, unlike the roots a run is confined
 *                                     to, which are arguments and travel as them.
 * @property {SandboxRequest|null} sandbox  null ⇒ unconfined.
 * @property {string} [shimPort]       As the operator writes it
 *                                     (HARNESS_SHIM_PORT); 8799 when absent
 *                                     or empty (`requestedShimPort`).
 */

/**
 * Auth, resolved.
 *
 * A tagged union so "custody without a key" is not a representable state. Today
 * that correlation is two independent variables plus a runtime check.
 *
 * @typedef {{mode: "custody", apiKey: string} | {mode: "audit"}} AuthPlan
 */

/**
 * Kernel confinement, fully resolved.
 *
 * THE EXISTENCE of this object means: nono was requested, the confine binary
 * exists, workdir and stateDir are absolute, and the harness executable
 * resolved to an absolute path.
 *
 * There is deliberately no `{enabled: boolean}` — absence (null) is the only
 * "off". A boolean would make "confined run whose provider was never applied"
 * a representable state, which is precisely the failure that would be silent.
 *
 * @typedef {object} SandboxPlan
 * @property {"nono"} provider
 * @property {string} confineBin   Absolute path to cloister-harness; existence-checked.
 * @property {string[]} workdirs   Absolute. The roots the run is asked for, in
 *                                 order: the first is the harness's cwd. The run's
 *                                 manifest grants each read-write.
 * @property {string} stateDir     Absolute.
 * @property {string|null} skillStore  Where a RELOCATED skills tree lives, when
 *                                 `<stateDir>/skills` is a symlink. Granted
 *                                 READ, so the subtree is immutable while the
 *                                 state dir stays writable — a read grant
 *                                 cannot narrow a writable parent, so the fix
 *                                 is to move the bytes, not the grant.
 * @property {string} scratchDir   Per-run scratch, replacing the shared /tmp
 *                                 grant: a directory of the run's own beneath
 *                                 the system's temporary directory, made when
 *                                 the agent starts and removed once it has
 *                                 ended. Two runs no longer share a writable
 *                                 path neither declared.
 * @property {string} configFile   The harness config FILE — a SIBLING of the
 *                                 state dir (`~/.claude.json` beside
 *                                 `~/.claude`), so granting the directory does
 *                                 not reach it. Anthropic's sandbox-runtime
 *                                 guidance names both.
 * @property {string|null} installDir  The harness's install tree, DERIVED from
 *                                 the resolved executable rather than declared
 *                                 — a manifest field would restate it and rot.
 * @property {string} harnessBin   Absolute: declared entryPoint or $PATH-resolved.
 * @property {string[]} harnessArgs
 * @property {{grants: import("./run-filesystem.mjs").Grant[]}} filesystem
 *                                 What the run grants on the file system, each
 *                                 path as the kernel resolves it, held to the
 *                                 trees no grant may reach when it was resolved.
 *                                 The run's manifest states this list.
 */

/**
 * Everything setup and launch consume.
 *
 * Produced ONLY by resolvePlan(), which runs every precondition check. So
 * holding a LaunchPlan is proof the preflight passed AND that nothing has been
 * minted or written yet.
 *
 * @typedef {object} LaunchPlan
 * @property {string} root
 * @property {import("./targets.mjs").HarnessTarget} target
 *                                         The harness-targets.mjs row.
 * @property {any} service                 The vaultProxyServices row.
 * @property {readonly import("./targets.mjs").VaultProxyService[]} services
 *                                         Every row, whose credential bindings
 *                                         a run sets, its own to the key.
 * @property {readonly import("./targets.mjs").SkillDeclaration[]} skills
 *                                         Declared skills, verified BEFORE
 *                                         minting (ADR-0061).
 * @property {AuthPlan} auth
 * @property {SandboxPlan|null} sandbox
 * @property {CompanionWorker[]} companions  The Workers a launch starts beside
 *                                         cloister; none for --setup-only.
 * @property {number} shimPort
 * @property {string} baseUrl
 * @property {boolean} setupOnly
 * @property {number} certificateLifetimeSeconds  How long each certificate
 *                                         the run's authority issues is
 *                                         valid: the gateway's declared
 *                                         maximum, longer than the time a
 *                                         signed request may take to reach it.
 * @property {string} runDir              The run's own directory, named and
 *                                         NOT yet made: performSetup makes it
 *                                         and writes the gateway's variables
 *                                         there, beneath a directory no grant
 *                                         of a confined run reaches.
 * @property {string} receiptLog          The file the run's shim keeps the
 *                                         receipts it verifies in, named for
 *                                         the run and made by the shim,
 *                                         beneath a directory no grant of a
 *                                         confined run reaches; it outlives
 *                                         the run when it holds any.
 * @property {object | null} confinementManifest  The confinement/v1 manifest
 *                                         a confined run's certificates commit
 *                                         to and its sandbox applies, built
 *                                         from its grants; null for a run that
 *                                         confines nothing.
 */

/**
 * Produced ONLY by performSetup().
 *
 * The proof-token that the run's authority was made and the gateway's
 * variables were written. launchSession() REQUIRES one, so launching without
 * having made the authority does not type-check.
 *
 * @typedef {object} SetupArtifacts
 * @property {import("./dev-authority.mjs").DevAuthority} authority  The run's
 *                                      certificate authority, which issues the
 *                                      shim's certificates and the sandbox's.
 * @property {import("./receipt-signer.mjs").ReceiptSignerServer} receiptSigner
 *                                      The authority's receipt signer, which
 *                                      the gateway asks on the host's loopback
 *                                      address, and teardown stops.
 * @property {string} runDir             The run's own directory, which holds
 *                                      what it writes for the processes it
 *                                      starts: its variables file, its
 *                                      wranglers' directories and its
 *                                      sandbox's policy. Teardown removes it
 *                                      whole.
 * @property {string} variablesPath      What the run gives the gateway, the
 *                                      file wrangler dev binds after .env.local.
 * @property {WranglerDirs} wrangler     The run's own directories for each
 *                                      `wrangler dev` it starts.
 */

/**
 * The directories each `wrangler dev` a run starts is given, made in the run's
 * own directory (`wranglerEnvironment`, ./environment.mjs).
 *
 * @typedef {object} WranglerDirs
 * @property {string} tmpDir       Its temporary directory (TMPDIR), where
 *                                 Miniflare keeps its files.
 * @property {string} registryDir  The run's dev registry
 *                                 (WRANGLER_REGISTRY_PATH), which pairs the
 *                                 run's Workers with each other alone.
 */

/**
 * A running launch.
 *
 * The launch phase owns long-lived children and outlives a normal return, which
 * is why it is a handle rather than a promise of a value. `done` resolves once
 * the run has ended and everything it started has: when the harness exits,
 * when the router or the shim ends first, or when the run is stopped
 * (`launchSession`). `shutdown()` ends it once: every caller awaits the same
 * teardown.
 *
 * @typedef {object} HarnessSession
 * @property {Promise<SessionEnd>} done
 * @property {(end?: SessionEnd, cause?: unknown) => Promise<void>} shutdown  Idempotent.
 * @property {any|null} confined  The confined child, or null when unconfined.
 *                                Non-null iff plan.sandbox was non-null —
 *                                asserted by rail, since this is the pairing
 *                                whose breakage would be silent.
 */

/**
 * How a run ended: the status `cloister run` exits with, and the signal that
 * ended the harness or stopped the run, if one did.
 *
 * @typedef {object} SessionEnd
 * @property {number|null} code
 * @property {string|null} signal
 */

/**
 * Re-exported so the pipeline's own typedefs can name it without every consumer
 * reaching back into harness-targets.mjs.
 *
 * @typedef {import("./targets.mjs").HarnessTarget} HarnessTarget
 */

/**
 * Injectable seams, so the pipeline is testable without spawning a toolchain.
 *
 * Every field is optional and defaults to the real thing. A test supplies the
 * two or three it needs; nothing in the pipeline reaches for a global directly.
 *
 * @typedef {object} LaunchDeps
 * @property {Function} [spawn]
 * @property {(path: string, data: string, options?: {mode?: number, flag?: string}) => void} [writeFileSync]
 * @property {(path: string, options?: object) => void} [rmSync]
 * @property {(path: string) => boolean} [exists]
 * @property {(root: string) => void} [assertConfigSourcesSafe]  Refuses a
 *   checkout whose config sources a launch would not read as written
 *   (`../dev/config-sources.mjs`).
 * @property {(message: string) => void} [errLog]
 * @property {(url: string, timeoutMs: number, signal?: AbortSignal) => Promise<void>} [waitForHealth]
 * @property {(url: string, timeoutMs: number, signal?: AbortSignal) => Promise<void>} [waitForPort]
 * @property {(child: any) => Promise<"ended" | "killed" | "running">} [stopGroup]
 *   Stops a child's process group (../child-processes.mjs).
 * @property {(ports: number[]) => void | Promise<void>} [assertPortsFree]
 * @property {AbortSignal} [stop]  Aborted, with a StopRequested, when the run
 *   is asked to stop (`launch` listens).
 * @property {(options: object) => import("../child-processes.mjs").StopListening} [listenForStop]
 *   Where `launch` hears a request to stop.
 * @property {typeof import("./dev-authority.mjs").devAuthority} [devAuthority]
 *   Makes the run's certificate authority (./dev-authority.mjs).
 * @property {typeof import("./receipt-signer.mjs").serveReceiptSigner} [serveReceiptSigner]
 *   Serves the authority's receipt signer to the run's gateway (./receipt-signer.mjs).
 * @property {(manifest: object) => Promise<Uint8Array>} [confinementDigest]
 *   The digest a confined run's certificates commit to; the CAS module's
 *   BLAKE3 of the manifest's canonical bytes by default (`confinementDigest`,
 *   ./dev-authority.mjs).
 * @property {Record<string,string|undefined>} [env]
 * @property {() => string} [homedir]  The home directory a target's state
 *                                     directory is under.
 * @property {typeof import("./targets.mjs").loadHarnessConfig} [loadHarnessConfig]
 * @property {Function} [resolveNativeHelper]
 * @property {Function} [startLocalRouter]
 * @property {(dir: string) => import("../dev/wrangler-bin.mjs").InstalledWrangler | null} [wranglerBin]
 *   The wrangler installed for a companion's directory (../dev/wrangler-bin.mjs).
 * @property {(o: {root: string, env?: Record<string,string|undefined>, log?: (m: string) => void, stop?: AbortSignal,
 *   modules?: ReadonlyArray<import("../dev/worker-artifacts.mjs").WorkerWasm>}) => Promise<void>} [ensureWorkerArtifacts]
 * @property {(root: string, env: Record<string,string|undefined>) => CompanionWorker[]} [companionWorkers]
 *   The Workers a launch starts beside cloister; the checkout's wrangler.toml
 *   by default.
 * @property {(options: {home: string}) => import("./run-filesystem.mjs").SystemGrants} [systemGrants]
 *   The system paths every confined run is granted (./system-grants.mjs).
 * @property {() => number} [getuid]  Whose runtime directory a run grants.
 * @property {() => string} [tmpdir]  Where a run makes its scratch directory.
 * @property {(path: string) => string} [realpathSync]
 *   Follows the harness's executable to the install tree a run grants, and a
 *   relocated skills link to its store.
 * @property {(path: string, options: {recursive?: boolean, mode: number}) => void} [mkdirSync]
 * @property {(path: string) => {size: number}} [statSync]
 *   Reads the size of the run's receipt log once its shim has stopped.
 * @property {(dir: string) => {status: number | null, error?: Error}} [removeTree]
 *   Removes the run's scratch directory once the agent has ended.
 */

/**
 * A Worker a launch starts beside cloister (`resolveCompanionWorkers`).
 *
 * @typedef {{binding: string, service: string, dir: string | null, envVar: string, port: number}} CompanionWorker
 */

export {};
