// SPDX-License-Identifier: AGPL-3.0-or-later
//
// capability-matchmaker — ADR-0027's matchmaker algorithm (cloister-e059ea).
//
// WHAT THIS IS
//
// `manifest/cluster.capnp` already declares the capability lattice on every
// input — `provides @5 :List(Text)` (studs out) and `requires @6 :List(Text)`
// (anti-studs in) — and its own comments promise that "the matchmaker at compose
// time connects studs ↔ anti-studs" and "surfaces an error if no input satisfies
// a `requires`". Nothing resolved them. This is that resolver.
//
// WHY IT MATTERS BEYOND WIRING (ADR-0054)
//
// ADR-0054 splits dispatch into a NEURAL half (parse natural language into a
// formal capability request) and a SYMBOLIC half (adjudicate that request
// against the committed manifest). This is the symbolic half's foundation: it
// needs no model, it is exhaustively verifiable offline, and — the property the
// constrained-decoding experiment could not provide — an unsatisfiable request
// produces a PRECISE ERROR naming what is missing, rather than a plausible
// wrong answer. A mis-parse fails closed here instead of dispatching the wrong
// capability with a valid-looking shape.
//
// SCOPE (phase 1)
//
// What a capability is called (ADR-0028), and steps 1, 2 and 4 of the ADR-0027
// algorithm — the pure resolution core:
//   1. collect every `provides` into a provider index
//   2. resolve every `requires` (unsatisfied → error; ambiguous → error)
//   4. reject cycles in the resulting require-graph
// Steps 3 (capability-typed route binding) and 5 (emit the wired manifest) touch
// the capnp emitters and are deliberately a later increment; they compose on top
// of the bindings this returns.
//
// No regex, per the operator's standing rule.

import { canonicalDecimalValue } from "../../../src/wire/decimal.ts";
import { kebabProblem } from "../app-protocol.mjs";

/** What each capability's name starts with, and what stands before its version. */
const NAMESPACE = "cloister/";
const VERSION = "/v";

/** The identifiers ADR-0028 tells apart from a capability's name, by how each starts. */
const OTHER_KINDS = [
  ["urn:signet:", "it names a grant, which a certificate carries"],
  ["wimse:", "it names a workload, as a certificate's subject does"],
];

/**
 * Why `text` is not a capability's name, or null when it is one:
 * `cloister/<name>/v<n>` (ADR-0028), the name in kebab-case and the version a
 * whole number. The matchmaker compares names as they are written, so a
 * capability has one: no leading zero in its version, and no digest after it.
 */
export function capabilityProblem(text) {
  const other = OTHER_KINDS.find(([start]) => text.startsWith(start));
  if (other !== undefined) return other[1];
  if (!text.startsWith(NAMESPACE)) return `it does not start with "${NAMESPACE}"`;
  const end = text.lastIndexOf(VERSION);
  if (end <= NAMESPACE.length) return `it has no name followed by "${VERSION}<n>"`;
  const name = text.slice(NAMESPACE.length, end);
  const nameProblem = kebabProblem(name);
  if (nameProblem !== null) return `"${name}" is not in kebab-case: ${nameProblem}`;
  const version = text.slice(end + VERSION.length);
  if (version.includes("@")) return "nothing reads a digest after its version";
  return canonicalDecimalValue(version) === null ? `"${version}" is not a whole number with no leading zero` : null;
}

/**
 * Hold what each input provides and requires to the name of a capability.
 * Throws one Error for all the values that are none, with where each stands
 * and why.
 *
 * @param {ReadonlyArray<{name: string, provides?: readonly string[], requires?: readonly string[]}>} inputs
 */
export function assertCapabilityNames(inputs) {
  const problems = [];
  for (const input of inputs) {
    for (const field of ["provides", "requires"]) {
      for (const text of input[field] ?? []) {
        const problem = capabilityProblem(text);
        if (problem === null) continue;
        problems.push(
          `input "${input.name}" ${field} ${JSON.stringify(text)}, which is not a capability's name, ` +
            `${NAMESPACE}<name>${VERSION}<n> (ADR-0028): ${problem}`,
        );
      }
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

/** Raised for every unsatisfiable input. Carries a machine-readable `code`. */
export class MatchError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "MatchError";
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Step 1 — index every capability an input claims to provide.
 * Returns Map<capability, inputName[]> with insertion order preserved so error
 * messages are deterministic (a nondeterministic error message is a flaky test
 * waiting to happen).
 */
export const SUBSTRATE_PROVIDER = "<substrate>";

export function collectProviders(inputs, substrateProvides = []) {
  const providers = new Map();
  // The substrate is itself a provider. cloister implements some capabilities
  // in its own src/ rather than delegating to an input, as it does ADR-0024's
  // `cloister/credential-isolation/v1` (the vault proxy). Modelling only inputs
  // as providers made a correct declaration (`requires` on a substrate
  // capability) look unsatisfiable; wiring the gate surfaced exactly that.
  for (const cap of substrateProvides) {
    if (!providers.has(cap)) providers.set(cap, []);
    if (!providers.get(cap).includes(SUBSTRATE_PROVIDER)) {
      providers.get(cap).push(SUBSTRATE_PROVIDER);
    }
  }
  for (const input of inputs) {
    for (const cap of input.provides ?? []) {
      if (!providers.has(cap)) providers.set(cap, []);
      const list = providers.get(cap);
      // A single input listing the same capability twice is a declaration bug,
      // but it must not make the capability look ambiguous with itself.
      if (!list.includes(input.name)) list.push(input.name);
    }
  }
  return providers;
}

/**
 * Step 2 — bind every `requires` to exactly one provider.
 *
 * Two providers of one capability are refused, and an operator keeps one. The
 * ADR leaves a declared choice between them to the first cluster that needs
 * both.
 *
 * Returns { bindings: Array<{ consumer, capability, provider }> }.
 * Throws MatchError on the first unsatisfiable requirement.
 */
export function resolveRequires(inputs, providers) {
  const bindings = [];
  for (const input of inputs) {
    for (const cap of input.requires ?? []) {
      const candidates = providers.get(cap) ?? [];

      if (candidates.length === 0) {
        throw new MatchError(
          "unsatisfied",
          `input "${input.name}" requires "${cap}" but no input provides it`,
          { consumer: input.name, capability: cap },
        );
      }

      // Self-satisfaction is not wiring — an input cannot fulfil its own
      // anti-stud, or the lattice degenerates.
      // The substrate is always "external" to an input, so a capability cloister
      // provides never trips the self-provision check.
      const external = candidates.filter((c) => c !== input.name);
      if (external.length === 0) {
        throw new MatchError(
          "self-provided",
          `input "${input.name}" requires "${cap}" but only provides it to itself`,
          { consumer: input.name, capability: cap },
        );
      }

      if (external.length > 1) {
        throw new MatchError(
          "ambiguous",
          `input "${input.name}" requires "${cap}"; ambiguous between ${external.join(", ")}` +
            ` — keep one, and leave "${cap}" out of every other input's \`provides\``,
          { consumer: input.name, capability: cap, candidates: external },
        );
      }

      bindings.push({ consumer: input.name, capability: cap, provider: external[0] });
    }
  }
  return { bindings };
}

/**
 * Step 4 — reject cycles in the require-graph (consumer depends on provider).
 * Iterative DFS with an explicit stack; returns the first cycle found as a path
 * so the error can name it, rather than just asserting one exists.
 */
export function detectCycle(bindings) {
  const edges = new Map();
  for (const b of bindings) {
    if (!edges.has(b.consumer)) edges.set(b.consumer, []);
    edges.get(b.consumer).push(b.provider);
  }
  const UNVISITED = 0, IN_PROGRESS = 1, DONE = 2;
  const state = new Map();
  const parent = new Map();

  for (const start of edges.keys()) {
    if ((state.get(start) ?? UNVISITED) !== UNVISITED) continue;
    const stack = [start];
    while (stack.length > 0) {
      const node = stack[stack.length - 1];
      const st = state.get(node) ?? UNVISITED;
      if (st === UNVISITED) {
        state.set(node, IN_PROGRESS);
        for (const next of edges.get(node) ?? []) {
          const ns = state.get(next) ?? UNVISITED;
          if (ns === IN_PROGRESS) {
            // Walk parents back to `next` to render the cycle path.
            const path = [node];
            let cur = node;
            while (cur !== next && parent.has(cur)) {
              cur = parent.get(cur);
              path.push(cur);
            }
            path.reverse();
            path.push(next);
            return path;
          }
          if (ns === UNVISITED) {
            parent.set(next, node);
            stack.push(next);
          }
        }
      } else {
        if (st === IN_PROGRESS) state.set(node, DONE);
        stack.pop();
      }
    }
  }
  return null;
}

/**
 * Run the resolution core (steps 1, 2, 4) over a list of inputs.
 *
 * Returns { providers, bindings } on success. Throws MatchError — never a
 * partial or best-effort result — on any unsatisfiable input. Fail-closed is the
 * point: a request the lattice cannot satisfy must be REJECTED, not approximated.
 */
export function matchCapabilities(inputs, { substrateProvides = [] } = {}) {
  if (!Array.isArray(inputs)) {
    throw new MatchError("bad-input", "matchCapabilities expects an array of inputs");
  }
  const seen = new Set();
  for (const input of inputs) {
    if (typeof input?.name !== "string" || input.name === "") {
      throw new MatchError("bad-input", "every input needs a non-empty string name");
    }
    if (seen.has(input.name)) {
      throw new MatchError("duplicate-input", `input "${input.name}" is declared more than once`);
    }
    seen.add(input.name);
  }

  const providers = collectProviders(inputs, substrateProvides);
  const { bindings } = resolveRequires(inputs, providers);

  const cycle = detectCycle(bindings);
  if (cycle !== null) {
    throw new MatchError("cycle", `cycle in capability graph: ${cycle.join(" → ")}`, { cycle });
  }

  return { providers, bindings };
}
