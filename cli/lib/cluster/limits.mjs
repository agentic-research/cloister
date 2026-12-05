// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bundle's CPU and memory limits, declared once (ADR-0088).
//
// Each is written as a Kubernetes quantity and read here as one exact number,
// a ratio of two BigInts and never a float, so every placement applies the
// number declared:
//
//   - kubernetes and knative write the declared text as the container's
//     resources.limits (emit-workload.mjs);
//   - compose writes a CFS quota and period and a byte count
//     (emit-compose.mjs);
//   - a launch plan carries the same integers, which the host runtime copies
//     into LLO's ResourceLimits (runtime-plan.mjs, ADR-0084 §5).
//
// assertLimits refuses, when cluster.toml is read, a value any of them would
// round, cap or read in other units (ADR-0088 §2).

/** cgroup v2's default `cpu.max` period, in microseconds, which LLO names DEFAULT_CPU_PERIOD_US. */
export const CPU_PERIOD_US = 100_000;

/**
 * Each limit a bundle may declare, and the unit every placement applies it
 * in: CPU in whole millicores, memory in whole bytes (ADR-0088 §2). The keys
 * are BundleLimits' fields, which a test holds them to: a field added there
 * and not here would be declarable and applied nowhere.
 */
const UNITS = Object.freeze({
  cpu: Object.freeze({ scale: 1000n, unit: "millicores", fraction: "has more than three decimal places, which Kubernetes rounds up: a CPU limit is a whole number of millicores" }),
  memory: Object.freeze({ scale: 1n, unit: "bytes", fraction: "is not a whole number of bytes: compose and LLO size memory in bytes, and Kubernetes would keep the fraction" }),
});

/** The limits a bundle may declare, by BundleLimits' field names. */
export const LIMIT_FIELDS = Object.freeze(Object.keys(UNITS));

/** The unit a limit's amount is in: "millicores" or "bytes". */
export const limitUnit = (field) => UNITS[field].unit;

/** Microseconds of CPU per period that one millicore is, at CPU_PERIOD_US. */
const QUOTA_US_PER_MILLICORE = BigInt(CPU_PERIOD_US / 1000);

/** The most a Kubernetes quantity holds before it is capped: 2^63-1. */
const MAX_QUANTITY = 2n ** 63n - 1n;

// The grammar Kubernetes publishes for a Quantity (its API schema's
// io.k8s.apimachinery.pkg.api.resource.Quantity), with an exponent that is a
// whole number: a fractional power of ten is not a fixed-point number.
//   <signedNumber> = [+-]? ( digits [. digits?] | . digits )
//   <suffix>       = binarySI | decimalSI | e<signed digits> | E<signed digits>
const QUANTITY = /^([+-]?)(?:([0-9]+)(?:\.([0-9]*))?|\.([0-9]+))(Ki|Mi|Gi|Ti|Pi|Ei|[eE][+-]?[0-9]+|[mkMGTPE])?$/;

const BINARY_SI = Object.freeze({ Ki: 10n, Mi: 20n, Gi: 30n, Ti: 40n, Pi: 50n, Ei: 60n });
const DECIMAL_SI = Object.freeze({ m: -3n, k: 3n, M: 6n, G: 9n, T: 12n, P: 15n, E: 18n });

/**
 * The exact value of a Kubernetes quantity, as `{ num, den }` (BigInts, den a
 * power of ten), or `{ refused }` saying why the text names no fixed-point
 * number. The value may be zero or negative; what a limit may be is
 * `limitValue`'s question.
 */
export function readQuantity(text) {
  const match = typeof text === "string" ? QUANTITY.exec(text) : null;
  if (!match) {
    return {
      refused: "is not a quantity in the grammar Kubernetes publishes, with a whole exponent if any: a number with an " +
        "optional suffix, as \"500m\", \"2\", \"1.5\", \"512Mi\" or \"1G\"",
    };
  }
  const [, sign, whole = "", fraction = "", bare = "", suffix = ""] = match;
  const digits = `${whole}${fraction}${bare}`;
  const decimals = BigInt(fraction.length + bare.length);
  let mantissa = BigInt(digits);
  let binary = 0n;
  // The power of ten the digits are scaled by, before the binary suffix.
  let power = -decimals;
  if (Object.hasOwn(BINARY_SI, suffix)) binary = BINARY_SI[suffix];
  else if (Object.hasOwn(DECIMAL_SI, suffix)) power += DECIMAL_SI[suffix];
  else if (suffix !== "") power += BigInt(suffix.slice(1));
  if (sign === "-") mantissa = -mantissa;
  if (mantissa === 0n) return { value: { num: 0n, den: 1n } };
  // Bounded before a power is computed, so "1e999999999" is refused rather
  // than built: past these, the value is more than 2^63-1, or has more than
  // three decimal places, whatever the digits are.
  const significant = BigInt(digits.replace(/^0+/, "").length);
  if (power > 19n) return { refused: "is more than 2^63-1 in magnitude, which Kubernetes caps" };
  if (-power > significant + 19n + 3n) return { refused: "has more than three decimal places, which Kubernetes rounds up" };
  const scaled = mantissa * 2n ** binary;
  return power >= 0n
    ? { value: { num: scaled * 10n ** power, den: 1n } }
    : { value: { num: scaled, den: 10n ** -power } };
}

/** Whether two exact values are the same number. */
export function sameQuantity(a, b) {
  return a.num * b.den === b.num * a.den;
}

/**
 * A declared limit's value, in the unit every placement applies it in:
 * millicores for `cpu`, bytes for `memory`. `{ amount }` (a BigInt), or
 * `{ refused }` saying why the value is not one exact limit (ADR-0088 §2).
 */
export function limitValue(field, text) {
  if (!Object.hasOwn(UNITS, field)) throw new Error(`no limit is named ${JSON.stringify(field)}: the limits are ${LIMIT_FIELDS.join(" and ")}`);
  const { scale, fraction } = UNITS[field];
  const read = readQuantity(text);
  if (read.refused) return read;
  const { num, den } = read.value;
  if (num <= 0n) return { refused: "is not more than zero, and a limit of zero or less bounds nothing: omit the field to declare none" };
  if (num > MAX_QUANTITY * den) return { refused: "is more than 2^63-1, which Kubernetes caps" };
  if ((num * scale) % den !== 0n) return { refused: fraction };
  return { amount: (num * scale) / den };
}

/** The limits table a bundle declares, `{ cpu, memory }`, each "" when not declared. */
function declaredText(bundle) {
  const limits = bundle?.kind?.external?.limits ?? {};
  return Object.fromEntries(LIMIT_FIELDS.map((field) => [field, limits[field] ?? ""]));
}

/**
 * A bundle's declared limits, each with the text it was declared as and its
 * amount: `{ cpu: { text, millicores } | null, memory: { text, bytes } | null }`.
 * Throws, naming the bundle and the field, on a value that is not exact.
 */
export function bundleLimits(bundle) {
  const declared = declaredText(bundle);
  const out = Object.fromEntries(LIMIT_FIELDS.map((field) => [field, null]));
  for (const field of LIMIT_FIELDS) {
    const text = declared[field];
    if (text === "") continue;
    const value = limitValue(field, text);
    if (value.refused) {
      throw new Error(`bundle ${JSON.stringify(bundle.name)} [bundles.external.limits] ${field} ${JSON.stringify(text)} ${value.refused} (ADR-0088 §2)`);
    }
    out[field] = { text, [limitUnit(field)]: value.amount };
  }
  return out;
}

/** Whether a bundle declares any limit. */
export function declaresLimits(bundle) {
  return Object.values(declaredText(bundle)).some((text) => text !== "");
}

/** The CFS quota, in microseconds per CPU_PERIOD_US, that a number of millicores is. */
export function cpuQuotaUs(millicores) {
  return millicores * QUOTA_US_PER_MILLICORE;
}

/**
 * Refuse a declared limit that is not one exact number, when cluster.toml is
 * read (ADR-0088 §2).
 *
 * @param {Array<object>} bundles validated bundles (the parseTomlToCluster shape)
 */
export function assertLimits(bundles) {
  for (const bundle of bundles) bundleLimits(bundle);
}
