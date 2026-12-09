// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A value as kubelet starts a container with it.
//
// kubelet expands a variable reference, `$(NAME)`, in a container's `command`,
// in its `args`, and in the `value` of each of its `env` entries, from the
// container's environment. `$$` is one `$`, so `$$(NAME)` is the text
// `$(NAME)`. A reference to a name the environment does not hold is left as
// written, and a `$` before any other character is itself. That is the API
// reference's account of the three fields, and kubelet reads them in one pass,
// left to right (`expansion` in kubernetes/kubernetes, third_party/forked).
// A value taken from a Secret or a ConfigMap is not expanded.
//
// `kubeletExpand` is that pass. `cluster k8s` reads an operator's manifest with
// it (manifest-addresses.mjs), `inspect` reads a workload in a plan with it
// (facts/report.mjs), and the lowering writes each value through
// `kubeletLiteral`, which doubles every `$`: the pass reads each `$$` back as
// one `$`, so the container is given the value as cluster.toml declares it,
// whatever its environment holds. `task smoke:lowered-kind` reads each value
// back from a running container's /proc (dev/process-values.mjs).

/**
 * `text` as kubelet gives it to a container: each `$(NAME)` replaced by what
 * `lookup(NAME)` returns, or left as written when it returns undefined; each
 * `$$` one `$`; every other character as it is.
 *
 * @param {string} text
 * @param {(name: string) => string | undefined} lookup
 */
export function kubeletExpand(text, lookup) {
  let out = "";
  let at = 0;
  for (let i = text.indexOf("$"); i !== -1 && i + 1 < text.length; i = text.indexOf("$", at)) {
    out += text.slice(at, i);
    const next = text[i + 1];
    if (next === "$") {
      out += "$";
      at = i + 2;
    } else if (next === "(" && text.indexOf(")", i + 2) !== -1) {
      const close = text.indexOf(")", i + 2);
      const name = text.slice(i + 2, close);
      const value = lookup(name);
      out += value === undefined ? `$(${name})` : value;
      at = close + 1;
    } else {
      // An unclosed `$(` and a `$` before anything else are themselves.
      out += `$${next}`;
      at = i + 2;
    }
  }
  return out + text.slice(at);
}

/** `text`, written so that kubelet gives it to a container as it is: every `$` doubled. */
export function kubeletLiteral(text) {
  return text.replaceAll("$", () => "$$");
}

/**
 * The pass each forwarded placement kind puts a container's command, args and
 * env values through before its process is given them (ADR-0074 §4,
 * amendment of 2026-12-09): `kubelet` on `kubernetes`, and on `knative`,
 * whose revisions run as pods, and `none` on `cloudRun`, which gives the
 * container the text as written. Cloud Run's API reference says "Variable
 * references are not supported in Cloud Run" (v1 Container, of each of the
 * three; v2, of an env value). It names every forwarded kind, and a test
 * holds it to `FORWARDED_KINDS`, so a kind added there is decided here.
 */
export const VALUE_PASS = Object.freeze({ kubernetes: "kubelet", knative: "kubelet", cloudRun: "none" });

/**
 * The placement kinds whose containers kubelet starts. A value is written for
 * one of them through `kubeletLiteral` (emit-workload.mjs), and `inspect`
 * reads a workload of one through `kubeletExpand` (facts/report.mjs).
 */
export const KUBELET_KINDS = Object.freeze(Object.keys(VALUE_PASS).filter((kind) => VALUE_PASS[kind] === "kubelet"));
