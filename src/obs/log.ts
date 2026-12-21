// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Structured operational logging for the trust/IO surface (cloister-bd7e51).
//
// ONE shape for every operational log: `{target, op, outcome, ...fields}` as a
// single JSON line. `target` = which component (ca_bundle, notme_fetcher,
// trust_store, vault); `op` = the operation in flight; `outcome` = its result,
// stable across emits so it stays greppable. This is the trust-store alarm
// convention, promoted to the whole trust surface so an operational-log audit
// (threat model §13.2 "silence is evidence") can query ONE schema instead of
// re-parsing prose strings — the cloister-3ad090 class, where an ad-hoc
// `console.warn("...")` buried WHY behind an unstructured message and cost a P2
// debugging session. `lint:log-shape` enforces that no new ad-hoc string log
// lands on the trust surface; this helper is the sanctioned way to emit one.
//
// Secret-material fields are redacted before emit (defense in depth): even
// though callers pass only public data today, a field later named `token` /
// `kek` / `secret` can never leak through this path. Public crypto material
// (pubkey, signature, fingerprint, certDer, kid, epoch) is NOT secret and is
// logged as-is — redaction is a curated denylist, never a guess.
//
// A caught value goes in one field, `err`, passed whole: logEvent writes it as
// `{type, message, cause?}` (`describeError`), whatever was thrown, so a log of
// one reads the same wherever it is written. JSON writes an Error as its
// enumerable properties, which for most is `{}`, so an Error given in any other
// field, at any depth, is written the same way. pino's `err` serializer is the
// prior art.
//
// SCOPE — this is NOT the other structured-output domains, which keep their own
// schemas intentionally:
//   • Receipts / metrics — the `{kind:"receipt"|"metric"}` ReceiptEmitter /
//     MetricEmitter interface (a consumer contract).
//   • The §13.4 denial-audit plane — `buildDenialAuditEntry` from the vault
//     package (an attestable audit row).
//   • The `cloister/credential-isolation/v1` error schema (§13.7.6, versioned).
// Those are not operational logs and do not route through here.

/** Console sink to route to. `warn` = degraded, `error` = failure, `info` = normal. */
export type LogLevel = "info" | "warn" | "error";

/**
 * A structured operational-log event. `target`/`op`/`outcome` are the required
 * spine; any additional fields carry structured context and are redacted for
 * secret-material key names before emit.
 */
export interface LogEvent {
  /** Which component emitted this — a snake_case noun (e.g. `ca_bundle`). */
  readonly target: string;
  /** The operation in flight — a snake_case verb phrase (e.g. `fetch`). */
  readonly op: string;
  /** The result — snake_case, kept stable across emits so it stays greppable. */
  readonly outcome: string;
  /**
   * A value a catch clause caught, passed whole. It is written as
   * {@link describeError} writes it, whatever was thrown.
   */
  readonly err?: unknown;
  /** Extra structured context. Secret-material field names are redacted. */
  readonly [field: string]: unknown;
}

// Field-NAME markers that carry secret material. Matched case-insensitively as
// a substring, so `masterKek`, `authToken`, `apiSecret`, `privateKey` all
// redact. Public crypto material (pubkey, signature, fingerprint, kid, cert*,
// epoch) is intentionally ABSENT — logging it is fine and often necessary for
// triage.
const SECRET_FIELD_MARKERS = [
  "secret",
  "token",
  "kek",
  "password",
  "passphrase",
  "credential",
  "privatekey",
  "private_key",
  "authorization",
  "cookie",
] as const;

/** The value a redacted field is replaced with. */
export const REDACTED = "[redacted]";

function isSecretFieldName(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_FIELD_MARKERS.some((marker) => lower.includes(marker));
}

/**
 * Replace the values of secret-material fields with {@link REDACTED}, leaving
 * every other field untouched. Shallow — nested objects are not descended into,
 * because operational-log fields are flat scalars by convention. Pure; exported
 * for tests.
 */
export function redactSecrets(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = isSecretFieldName(key) ? REDACTED : value;
  }
  return out;
}

/**
 * A caught value as a log writes it. For an Error, `type` and `message` are its
 * `name` and `message`, read as `Error.prototype.toString` reads them
 * (ECMA-262 §20.5.3.4: no name is "Error", no message is ""), and `cause` is
 * its cause, written the same way. A value that is not an Error is written as
 * its kind (`typeof`, or "null") and its text (`String`). Nothing else is read:
 * no stack, and none of an Error's own properties, so nothing the field-name
 * redaction would have caught reaches the log through one.
 */
export interface ErrorDescription {
  readonly type: string;
  readonly message: string;
  readonly cause?: ErrorDescription;
}

/** How many causes deep a description goes. A longer chain is cut there. */
export const CAUSE_DEPTH = 8;

/** The message of a value whose reading threw (a getter, a `toString`, a Proxy's trap). */
export const UNREADABLE = "(reading it threw)";

/**
 * Describe a caught value, whatever was thrown. It never throws: reading the
 * value is the one thing that can, and where it does the description keeps
 * the kind, which `typeof` gives without reading the value, and says the rest
 * was unreadable. A cause already written above is left out, so a cycle ends.
 */
export function describeError(thrown: unknown): ErrorDescription {
  return describe(thrown, new Set(), 0);
}

function describe(thrown: unknown, written: Set<unknown>, depth: number): ErrorDescription {
  const kind = thrown === null ? "null" : typeof thrown;
  try {
    if (!(thrown instanceof Error)) return { type: kind, message: String(thrown) };
    written.add(thrown);
    const name: unknown = thrown.name;
    const message: unknown = thrown.message;
    const description = {
      type: name === undefined ? "Error" : String(name),
      message: message === undefined ? "" : String(message),
    };
    if (depth === CAUSE_DEPTH || !("cause" in thrown)) return description;
    const cause: unknown = thrown.cause;
    return written.has(cause) ? description : { ...description, cause: describe(cause, written, depth + 1) };
  } catch {
    return { type: kind, message: UNREADABLE };
  }
}

/** `JSON.stringify`'s replacer for a log line: an Error is written as {@link describeError} writes it. */
function writeErrors(_key: string, value: unknown): unknown {
  return value instanceof Error ? describeError(value) : value;
}

/**
 * Emit one structured operational-log line. `target`/`op`/`outcome` lead the
 * object (stable spine); the remaining fields are redacted for secret-material
 * names and merged after. `err` is written as {@link describeError} writes it,
 * and so is an Error in any other field, at any depth. Exactly one JSON object
 * per line, on the level-appropriate console sink.
 */
export function logEvent(level: LogLevel, event: LogEvent): void {
  const { target, op, outcome, ...rest } = event;
  const fields = redactSecrets(rest);
  if (Object.hasOwn(fields, "err")) fields.err = describeError(fields.err);
  const line = JSON.stringify({ target, op, outcome, ...fields }, writeErrors);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}
