// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Conformance: cloister's §7 canonical JSON for confinement/v1, hashed by the
// substrate BLAKE3, reaches every confinementDigest ley-line-open pins (README
// §9, condition 2): the canonical vector's, and each case's in the port-list
// and guest-port vectors. The vectors are LLO's own, vendored from the release
// cloister pins (test/fixtures/llo-confinement-v1, gen/vendor-llo-spec.mjs).
//
// The canonical JSON is the CLI's `canonicalJson`
// (cli/lib/harness/confinement-canonical.mjs), cloister's one copy in
// JavaScript. The confinement lattice compares manifests by it, and a run's
// authority hashes the run's manifest as it writes it (`confinementDigest`,
// cli/lib/harness/dev-authority.mjs), so the bytes each certificate the run
// issues commits to are this function's. The BLAKE3 is LLO's own, through the wasm
// bridge (src/wire/cas-hash.ts). cli/test/harness/confinement-canonical.test.mjs
// compares the same output with each case's canonical text, where a failure
// shows the difference, and holds the canonical vector to the digest LLO's
// CONFINEMENT_DIGESTS.blake3 pins.
//
// The harness runner (tools/harness-sandbox) recomputes the digest in Rust and
// checks it against the identity certificate before Sandbox::apply
// (cloister-c80953); its tests hold its canonicalizer to the same vectors.

import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../cli/lib/harness/confinement-canonical.mjs";
import { blake3Hex } from "../../src/wire/cas-hash.ts";
import canonicalVector from "../fixtures/llo-confinement-v1/test-vectors/manifest-canonical.json";
import guestPort from "../fixtures/llo-confinement-v1/test-vectors/manifest-guest-port.json";
import portList from "../fixtures/llo-confinement-v1/test-vectors/manifest-port-list.json";

interface CanonicalCase {
  name: string;
  input: unknown;
  canonical: string;
  confinementDigest: string;
}

const PREFIX = "blake3-256:";

const digest = (manifest: unknown): string => blake3Hex(new TextEncoder().encode(canonicalJson(manifest)));

const CASES: [string, CanonicalCase][] = [
  ...(portList.cases as CanonicalCase[]).map((c): [string, CanonicalCase] => [`manifest-port-list.json ${c.name}`, c]),
  ...(guestPort.cases as CanonicalCase[]).map((c): [string, CanonicalCase] => [`manifest-guest-port.json ${c.name}`, c]),
];

describe("confinement/v1 §7 canonical JSON, hashed by the substrate BLAKE3", () => {
  it("reads every case the vendored vectors carry", () => {
    // A vector file that grew a case on a bump is tested on that case without
    // an edit here; one that lost every case would pass vacuously.
    expect(CASES.length).toBe(portList.cases.length + guestPort.cases.length);
    expect(CASES.length).toBeGreaterThan(0);
  });

  it.each(CASES)("%s reaches its pinned confinementDigest", (_name, c) => {
    expect(c.confinementDigest.startsWith(PREFIX)).toBe(true);
    expect(digest(c.input)).toBe(c.confinementDigest.slice(PREFIX.length));
  });

  it("digests the canonical vector as the case LLO calls the pinned vector", () => {
    // manifest-port-list.json's first case is manifest-canonical.json's
    // document, and its description says its digest is the one
    // CONFINEMENT_DIGESTS.blake3 pins.
    const pinned = (portList.cases as CanonicalCase[]).find((c) => c.name === "port-scalar-is-the-pinned-vector");
    expect(pinned).toBeDefined();
    expect(digest(canonicalVector)).toBe(pinned?.confinementDigest.slice(PREFIX.length));
  });

  it("is key-order invariant at every level", () => {
    const shuffled = {
      version: "cloister/confinement/v1",
      port: { bind: 8443, address: "127.0.0.1" },
      network: { allowHosts: ["*.telemetry.example.com", "api.example.com"] },
      credentialSource: "keychain://bundle-X-credentials",
      fs: { allow: ["/etc/hosts", { path: "/var/lib/bundle-X/", mode: "rw" }] },
    };
    expect(digest(shuffled)).toBe(digest(canonicalVector));
  });

  it("omits null and undefined fields, as §7 says", () => {
    expect(digest({ ...canonicalVector, workspace: null, scratch: undefined })).toBe(digest(canonicalVector));
  });
});
