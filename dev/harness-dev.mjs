// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cloister — the turnkey local run (ADR-0042). One command:
//
//   1. make the run's certificate authority: a dev master, held in memory,
//      which issues each Interlace cert the lease shim asks for, each valid
//      as long as the gateway's declared maximum (cli/lib/harness/dev-authority.mjs)
//   2. write the gateway's variables in a directory of the run's own, outside
//      the checkout, which `wrangler dev` is named after .env.local, so it
//      binds the dev-mode seams: CLOISTER_MODE=dev + DEV_CA_MASTER/EPOCH +
//      DEV_ALLOWED_SUBS + DEV_PASSTHROUGH_SERVICES, and in custody the
//      service's credential, under the name its declaration gives
//   3. launch cloister (`task dev`, :8787) + the lease shim (:8799)
//   4. print the target's base-URL export — point the harness at it
//
// ── This file is a DOOR, not the room ─────────────────────────────────────
//
// The orchestration above lives in cli/lib/harness/launch.mjs. This file
// translates argv + process.env into a LaunchRequest and maps thrown errors to
// exit codes. That is the whole job.
//
// It used to BE the orchestration, which meant `cloister run` could only
// re-launch it — serializing its parsed flags back into environment variables
// and spawning node to re-parse them. Reading process.env here and nowhere
// downstream is what makes the environment an operator interface
// (`SANDBOX=nono HARNESS_WORKDIR=<abs> node dev/harness-dev.mjs`) rather than a
// channel cloister uses to talk to itself.
//
// WHICH harness is a declared profile: `--target claude-code | codex` selects a
// row in cli/lib/harness/targets.mjs, and every provider-specific value comes
// from that row. No provider literals here — `lint:harness-target-literals`
// enforces it, so adding a third harness is a new row and no edit to this path.
// Per cloister-742e19 + ADR-0057.
//
// The API key comes from the target's declared key env var. It is written to
// that file, readable by the operator alone, and injected INSIDE the vault DO
// — never into the harness's environment. Everything here is dev-only +
// runtime-only; lint:no-dev-mode forbids any dev-mode name in committed config,
// and the render a credential written as a literal.
//
// Prereq: run `task dev:bootstrap` once (writes .env.local, which the local
// Worker is started with). `--setup-only` makes the run's authority, has it issue
// a cert and writes the variables, then removes what it wrote, without
// launching: a check of the setup.

import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { loadHarnessConfig, targetNames } from "../cli/lib/harness/targets.mjs";
import { StopRequested, endWith } from "../cli/lib/child-processes.mjs";
import { launch, LaunchUsageError, PreconditionError } from "../cli/lib/harness/launch.mjs";
import { HARNESS_ENV } from "../cli/surface.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ── --help, before ANY side effect (cloister-eb33d4) ──────────────────────
//
// `--help` used to fall through to the main path, so asking what the command
// does MINTED AN EPHEMERAL DEV MASTER AND CERT and wrote the key to disk. `--help` is
// what you type when you do not yet know what something does; making it the most
// side-effectful path inverts that, and the side effect was minting a credential.
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(
    `cloister — launch a harness against a local cloister, kernel-confined.\n\n` +
    `  --target <name>   harness to launch (default: the declared DEFAULT_TARGET)\n` +
    `  --setup-only      make the run's authority, issue a cert and write the\n` +
    `                    gateway's variables, then remove them; launch nothing\n` +
    `  --audit           forward harness auth and emit a receipt; no key vaulted\n` +
    `  --help            this text — mints nothing, writes nothing\n\n` +
    `  SANDBOX=nono      apply the declared default-deny confinement profile\n` +
    `  ${HARNESS_ENV.workdirs}  JSON array of writable roots (first is the harness cwd)\n` +
    `  ${HARNESS_ENV.workdir}   single writable root; the one-path spelling\n` +
    `                    one of the two is required under SANDBOX, and names no\n` +
    `                    tree the run is served from, this checkout included\n\n` +
    `Prereq: \`task dev:bootstrap\` once (writes .env.local). Checked before minting.\n` +
    `Or, first-party: \`cloister run --harness <name> --repo <abs> [--repo <abs> …]\`\n`,
  );
  process.exit(0);
}

/**
 * The writable roots, from the operator's environment.
 *
 * HARNESS_WORKDIRS (JSON array) is authoritative; HARNESS_WORKDIR is the
 * single-path spelling that predates it and still works on its own. When both
 * are set they must AGREE on the primary — a disagreement is refused rather than
 * resolved, because either choice silently confines the harness to a tree the
 * caller did not name, and that failure looks exactly like success.
 *
 * Neither names no root, which the shared validator refuses: a run is confined
 * to the roots it is given and no other. It once took the directory it was
 * started in, which is the checkout that serves the run when it is started
 * where the checkout's tasks run (ADR-0042, amended 2026-12-21).
 */
export function workdirsFromEnv(env = process.env) {
  const one = env[HARNESS_ENV.workdir];
  const many = env[HARNESS_ENV.workdirs];
  if (!many) return one ? [resolve(one)] : [];

  let parsed;
  try {
    parsed = JSON.parse(many);
  } catch (e) {
    throw new LaunchUsageError(`${HARNESS_ENV.workdirs} is not valid JSON: ${e.message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((p) => typeof p !== "string")) {
    throw new LaunchUsageError(
      `${HARNESS_ENV.workdirs} must be a non-empty JSON array of paths.`,
    );
  }
  const dirs = parsed.map((p) => resolve(p));
  if (one && resolve(one) !== dirs[0]) {
    throw new LaunchUsageError(
      `${HARNESS_ENV.workdir} (${resolve(one)}) disagrees with the first ` +
      `${HARNESS_ENV.workdirs} entry (${dirs[0]}). Refusing rather than picking: the ` +
      `primary workspace is the harness's cwd and is not something to guess.`,
    );
  }
  return dirs;
}

/** argv + env → LaunchRequest. The only place either is read. */
export function requestFromEnv(argv = process.argv, env = process.env) {
  const sandboxProvider = env[HARNESS_ENV.sandbox] ?? "";
  if (sandboxProvider && sandboxProvider !== HARNESS_ENV.sandboxProvider) {
    throw new LaunchUsageError(
      `unknown SANDBOX provider ${JSON.stringify(sandboxProvider)} ` +
      `(supported: ${HARNESS_ENV.sandboxProvider}).`,
    );
  }
  const targetIdx = argv.indexOf("--target");
  return {
    root: ROOT,
    targetName: targetIdx >= 0 ? argv[targetIdx + 1] ?? null : null,
    setupOnly: argv.includes("--setup-only"),
    wantsAudit: argv.includes("--audit"),
    credentialEnv: env,
    shimPort: env.HARNESS_SHIM_PORT ?? undefined,
    sandbox: sandboxProvider
      ? {
          provider: HARNESS_ENV.sandboxProvider,
          workdirs: workdirsFromEnv(env),
          // So a duplicate/nested pair reported by the shared validator names
          // what the operator actually typed, not the CLI's flag.
          label: HARNESS_ENV.workdirs,
          harnessBin: env[HARNESS_ENV.harnessBin] || null,
          harnessArgs: env[HARNESS_ENV.harnessArgs] ? JSON.parse(env[HARNESS_ENV.harnessArgs]) : [],
        }
      : null,
  };
}

/**
 * Map a thrown pipeline error to the exit code and message this bin has always
 * produced. One vocabulary: a stop → its signal's status, LaunchUsageError → 2,
 * PreconditionError → its own code, anything else rethrows with a stack.
 *
 * The launch hears every request to stop, and ends the session for it
 * (`launch`, cli/lib/harness/launch.mjs), as it does for `cloister run`.
 */
export async function runBin(request, deps = {}) {
  const errLog = deps.errLog ?? ((m) => process.stderr.write(`${m}\n`));
  try {
    const { session } = await launch(request, { ...deps, errLog });
    if (!session) return 0;
    const end = await session.done;
    return end.code ?? 0;
  } catch (err) {
    if (err instanceof StopRequested) return err.exitCode;
    if (err instanceof LaunchUsageError) {
      errLog(`cloister — ${err.message}`);
      try {
        const cfg = await loadHarnessConfig(resolve(request.root, "cluster.toml"));
        if (cfg.targets.length) {
          errLog(`  usage: node dev/harness-dev.mjs --target <${targetNames(cfg.targets).join("|")}>`);
        }
      } catch { /* lint-allow-silent: the usage hint is a nicety; the error above is the report */ }
      return 2;
    }
    if (err instanceof PreconditionError) {
      errLog(`cloister — ${err.message}`);
      return err.exitCode;
    }
    throw err;
  }
}

if (startedAsScript(import.meta)) {
  let request;
  try {
    request = requestFromEnv();
  } catch (e) {
    process.stderr.write(`cloister — ${e.message}\n`);
    process.exit(2);
  }
  const code = await runBin(request);
  // A run a signal stopped ends by it, once what was written is written.
  if (code !== null) endWith(code, { now: true });
}
