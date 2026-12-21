// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors
//
// cloister-harness — apply kernel confinement from a DECLARED, default-deny
// capability manifest, then exec the harness. This is the "actual binary" that
// replaces the hand-assembled `nono run -a … --block-net --open-port … -- claude`
// CLI flags that used to live in dev/harness-dev.mjs.
//
// Design commitments (each maps to a user requirement):
//   - DON'T REINVENT: the filesystem/network capability format IS nono's own
//     `CapabilityManifest` (JSON-Schema-generated, the same type the CLI compiles
//     profiles down to). We embed it verbatim and let nono's
//     `CapabilitySet::try_from` do the derive. cloister only adds the launch
//     concerns nono's manifest does not model: which binary to exec, the env to
//     set/strip, and an optional keystore-resolved credential.
//   - DEFAULT DENY, FAIL CLOSED: a fresh `CapabilitySet` defaults network to
//     `AllowAll` and nono's manifest makes the network section optional — so a
//     missing/loose network stanza would silently grant the whole internet and
//     let the harness bypass the vault proxy. We REFUSE to apply unless the
//     manifest explicitly declares `network.mode = Blocked | Proxy`. Deny is the
//     default by refusal, checked at the enforcement point.
//   - UNISON: the manifest is the kernel-plane half of one declaration; the
//     cloister plane (vault slice, the single localhost egress = the vault-proxy
//     seam, lease scope) is the other half. S1b derives this manifest from the
//     capnp bundle via the schema-bridge IR so both halves share one source.
//
// Credentials are cloister's vault-proxy job (do NOT use nono's own credential
// proxy — no double-proxy). The optional keystore field exists only to resolve a
// secret that would otherwise live in the macOS Keychain (audit mode) BEFORE the
// sandbox seals Keychain access off, and hand it to the harness narrowly.
//
// Usage: cloister-harness <policy.json>

use std::collections::BTreeMap;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

use anyhow::{bail, Context, Result};
use nono::manifest::{CapabilityManifest, NetworkMode};
use nono::capability::{CapabilitySet, NetworkMode as CapNetworkMode};
use nono::Sandbox;
use serde::Deserialize;

/// The launch policy: nono's capability manifest (not reinvented) plus the
/// cloister-side launch concerns nono's manifest does not model.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct HarnessPolicy {
    /// nono's own capability manifest — filesystem grants + network mode + ports.
    /// This is the declared, default-deny capability contract; we consume it as-is.
    capabilities: CapabilityManifest,
    /// Env vars to SET in the confined harness (e.g. ANTHROPIC_BASE_URL → the
    /// vault-proxy seam).
    #[serde(default)]
    env_set: BTreeMap<String, String>,
    /// Env vars to STRIP before exec — credentials must never enter the confined
    /// harness's environment (cloister injects them at the proxy).
    #[serde(default)]
    env_strip: Vec<String>,
    /// Optional: resolve a secret from a nono keystore URI (`keychain://`,
    /// `op://`, `apple-password://`, `env://`, `file://`) BEFORE confining — the
    /// keystore is reachable here, deliberately not after `Sandbox::apply` — and
    /// inject it under `dest_env`. Solves the audit-mode Keychain credential
    /// without granting the confined harness blanket Keychain access.
    #[serde(default)]
    credential: Option<Credential>,
    /// Optional §8 confinement commitment (cloister-c80953). When present, the
    /// runner verifies — BEFORE the irreversible `Sandbox::apply` — that the
    /// confinement it is about to enforce matches the digest committed in the
    /// workload's Interlace identity cert, and fail-closes on drift. Absent means
    /// there is no commitment to check: deployment-binding granularity, like the
    /// lease gate's `INTERLACE_ROOT_PUBKEY` switch — NOT a per-request bypass.
    #[serde(default)]
    confinement: Option<ConfinementCommitment>,
    /// The harness binary to exec, confined.
    harness_bin: PathBuf,
    /// Args to pass to the harness.
    #[serde(default)]
    harness_args: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Credential {
    service: String,
    uri: String,
    dest_env: String,
}

/// The §8 confinement commitment: the confinement/v1 manifest this workload is
/// bound to, plus the Interlace identity cert that commits its digest and the CA
/// master pubkey that anchors the chain. The runner recomputes the manifest's
/// digest and checks it against the cert-committed one — the manifest and the
/// cert arrive from independent plumbing, and the digest is only trusted because
/// the chain verifies, so this is a genuine (non-circular) attestation.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ConfinementCommitment {
    /// The confinement/v1 ConfinementManifest, verbatim. Canonicalized (§7) and
    /// BLAKE3-hashed here; the result must equal the cert-committed digest.
    manifest: serde_json::Value,
    /// The workload's Interlace identity cert (DER), base64url no-pad — the
    /// encoding `mint-dev-cert` emits as `certDerB64Url`.
    cert_der_b64url: String,
    /// The CA master pubkey (Ed25519, 32 bytes), base64 standard — the chain
    /// verification anchor; `mint-dev-cert`'s `masterPubB64Std`.
    master_pub_b64std: String,
}

/// Verify the §8 confinement commitment, fail-closed. Authenticates the identity
/// cert against the master pubkey, extracts the committed `confinementDigest`, and
/// checks it byte-for-byte against the BLAKE3-256 of the §7-canonical manifest the
/// runner is about to enforce. Any failure — bad encoding, invalid cert chain, no
/// committed digest, or a digest mismatch — is an error; the caller bails before
/// `Sandbox::apply`.
/// Apply the sandbox, handling the platform split nono 0.70 introduced.
///
/// macOS returns `Result<()>` — Seatbelt is applied inline and there is nothing
/// further to do.
///
/// Linux returns a `SeccompNetFallback` describing what the kernel could NOT do
/// via Landlock alone, and two of its three variants are not "already done":
///
///   None      Landlock covered it (ABI V4+), or no filtering was requested.
///   BlockAll  the seccomp filter is installed INLINE — deny every non-AF_UNIX
///             socket. Complete on return.
///   ProxyOnly connect/bind are TRAPPED to a supervisor that must poll a notify
///             fd for port-level filtering to happen at all.
///
/// `cloister-harness` execs the harness immediately and never becomes a
/// supervisor, so `ProxyOnly` would mean the port allowance silently does not
/// take effect. We therefore REFUSE it rather than proceed — the same posture as
/// the non-blocked network mode this binary already rejects, and for the same
/// reason: a confinement that is weaker than the manifest says is worse than one
/// that fails loudly.
///
/// Cloister's own policy asks for `network.mode = blocked` with a single
/// localhost port, so on a Landlock V4+ kernel this returns `None` or
/// `BlockAll`. `ProxyOnly` means the kernel is older than the policy needs, and
/// that is a deployment fact worth surfacing at launch rather than discovering
/// as a connection that should have been denied and was not.
#[cfg(target_os = "linux")]
fn apply_confinement(caps: &CapabilitySet) -> Result<()> {
    //  is a PRIVATE module (`mod linux;`); the enum is
    // re-exported from `sandbox` itself. Reaching through the module path
    // compiles nowhere — and on macOS this arm is cfg'd out, so it compiled
    // nowhere LOCALLY either. CI found it, which is the arrangement working.
    use nono::sandbox::SeccompNetFallback;
    match Sandbox::apply_auto(caps)? {
        SeccompNetFallback::None | SeccompNetFallback::BlockAll => Ok(()),
        SeccompNetFallback::ProxyOnly { proxy_port, .. } => bail!(
            "nono returned ProxyOnly network filtering (proxy_port {proxy_port}), which \
             requires a supervisor to poll a seccomp notify fd. cloister-harness execs the \
             harness directly and has no supervisor, so the port allowance would NOT be \
             enforced. Refusing rather than running with weaker confinement than the \
             manifest declares. This kernel's Landlock ABI is below V4; upgrade it, or run \
             the harness under a supervisor that can service the notify fd."
        ),
    }
}

/// macOS: Seatbelt is applied inline and returns nothing to service.
///
/// ⚠ "NOTHING TO SERVICE" IS NOT "FULLY ENFORCED", and the difference is a real
/// gap this arm currently accepts silently — `cloister-2d420c`.
///
/// Seatbelt cannot filter bind or inbound by port. nono says so at the emission
/// site and emits both rules UNQUALIFIED whenever localhost TCP is permitted at
/// all, which is exactly what cloister's `--open-port <shim>` policy asks for
/// (locked nono 0.70.0, `src/sandbox/macos.rs:812`):
///
///     // Seatbelt cannot filter bind/inbound by port
///     profile.push_str("(allow network-bind)\n");
///     profile.push_str("(allow network-inbound)\n");
///
/// Outbound IS port-filtered, so "external connects fail EPERM" holds. Bind and
/// inbound are not, and inbound is not even limited to localhost — a confined
/// harness can open a listener on any interface and serve whatever it can read.
/// That path does not traverse the vault proxy and emits no receipt.
///
/// CLOSED as of cloister-2d420c. The asymmetry below is real and is no longer
/// load-bearing, because cloister stopped asking for the dimension that trips it.
///
/// Seatbelt DOES filter outbound per port. What it cannot filter per port is
/// bind/inbound — and nono's `localhost_ports` list, being a BIDIRECTIONAL IPC
/// grant, emits `(allow network-bind)` + `(allow network-inbound)` unqualified
/// whenever it is non-empty. The harness only ever dials the shim, so asking for
/// a two-way channel was the defect. `main()` now derives a one-way
/// `ProxyOnly { port, bind_ports: [] }` instead, whose macOS emission is a single
/// `(allow network-outbound (remote tcp "localhost:PORT"))`.
///
/// Measured on macOS 26.6 against that profile shape, with a passing control:
/// connect to the granted port succeeds, `bind()` is EPERM, connect to any other
/// port is EPERM, and bind succeeds when `network-bind` + `network-inbound` are
/// granted (which is what makes the denial meaningful rather than a broken probe).
///
/// Two earlier hypotheses recorded here are WRONG and kept only so nobody
/// re-derives them: that the fix was moving the shim to a UNIX socket (stock
/// harnesses cannot dial AF_UNIX — Claude Code's proxy parser requires a URL
/// host, Codex proxies over loopback TCP), and that nono emits bind/inbound
/// "whenever localhost TCP is permitted at all" (it emits neither for
/// `ProxyOnly` with empty lists).
#[cfg(not(target_os = "linux"))]
fn apply_confinement(caps: &CapabilitySet) -> Result<()> {
    Sandbox::apply_auto(caps)?;
    Ok(())
}

fn verify_confinement_commitment(c: &ConfinementCommitment) -> Result<()> {
    use base64::Engine;

    let cert_der = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(c.cert_der_b64url.trim())
        .context("decoding confinement.cert_der_b64url (base64url)")?;
    let master_pub = base64::engine::general_purpose::STANDARD
        .decode(c.master_pub_b64std.trim())
        .context("decoding confinement.master_pub_b64std (base64 standard)")?;

    // Authenticate the identity cert against the CA master — the trust anchor. A
    // digest trusted without a verified cert would be circular; the committed
    // digest is load-bearing only because this chain verifies.
    let claims = leyline_sign::cert_chain::verify_cert_chain(&cert_der, &master_pub)
        .map_err(|e| anyhow::anyhow!("confinement cert chain verify failed: {e:?}"))?;

    let committed = claims.confinement_digest.ok_or_else(|| {
        anyhow::anyhow!(
            "confinement commitment present but the identity cert commits no confinementDigest \
             (Interlace extension OID .1.7 absent) — refusing to confine against an unbound manifest"
        )
    })?;

    let computed = confinement_digest(&c.manifest);
    if computed != committed {
        bail!(
            "confinement drift: the manifest to be enforced digests to {} but the identity cert \
             commits {} — refusing to apply an un-attested confinement",
            hex(&computed),
            hex(&committed),
        );
    }
    Ok(())
}

/// BLAKE3-256 of a confinement/v1 manifest's §7 canonical bytes.
fn confinement_digest(manifest: &serde_json::Value) -> [u8; 32] {
    *blake3::hash(canonical_bytes(manifest).as_bytes()).as_bytes()
}

/// The §7 canonical text of a confinement/v1 manifest: every rule of README §7,
/// as ley-line-open builds the canonical form (`ConfinementManifest::
/// canonical_value`), and as the launcher writes the bytes the dev certificate
/// commits to (cli/lib/harness/confinement-canonical.mjs). Keys sorted in byte
/// order at every level, a two-space indent, no trailing newline, a null field
/// omitted, and each clause in the form `canonical_clauses` gives it. The tests
/// hold it to every case the vendored vectors pin.
fn canonical_bytes(manifest: &serde_json::Value) -> String {
    // Clauses first and keys last: with serde_json's `preserve_order`, which
    // feature unification can turn on, removing a key moves another into its
    // place, so nothing is removed once the keys are sorted.
    let sorted = sort_keys_deep(&canonical_clauses(manifest));
    let pretty = serde_json::to_string_pretty(&sorted).expect("serialize confinement manifest");
    pretty.trim_end_matches('\n').to_owned()
}

/// The address §4 binds when a grant names none.
const DEFAULT_BIND_ADDRESS: &str = "127.0.0.1";

/// The manifest with each clause in the form §7 writes it; keys are sorted
/// afterwards. A `port` or `network.connectLocal` list of one element is that
/// element, of two or more a list in canonical order, and of none omitted
/// (rule 5). A block that grants nothing is omitted, as LLO omits it: an empty
/// `fs.allow`, `unixSocket.allow` or `network.allowHosts`, and a `network` left
/// with neither clause.
fn canonical_clauses(manifest: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    let Value::Object(source) = manifest else {
        return manifest.clone();
    };
    let mut doc = source.clone();
    for block in ["fs", "unixSocket"] {
        if doc
            .get(block)
            .and_then(|held| held.get("allow"))
            .is_some_and(is_empty_list)
        {
            doc.remove(block);
        }
    }
    let network_granted_nothing = match doc.get_mut("network") {
        Some(Value::Object(network)) => {
            if network.get("allowHosts").is_some_and(is_empty_list) {
                network.remove("allowHosts");
            }
            list_clause(network, "connectLocal", |a, b| a.as_u64().cmp(&b.as_u64()));
            network.is_empty()
        }
        _ => false,
    };
    if network_granted_nothing {
        doc.remove("network");
    }
    list_clause(&mut doc, "port", |a, b| port_order(a).cmp(&port_order(b)));
    Value::Object(doc)
}

fn is_empty_list(value: &serde_json::Value) -> bool {
    value.as_array().is_some_and(Vec::is_empty)
}

/// A list clause in canonical form (§7 rule 5): one element is the element, two
/// or more a list in `order`, none omitted. A value that is not a list stays.
fn list_clause(
    map: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
    order: impl Fn(&serde_json::Value, &serde_json::Value) -> std::cmp::Ordering,
) {
    let Some(serde_json::Value::Array(items)) = map.get(key) else {
        return;
    };
    let mut items = items.clone();
    match items.len() {
        0 => {
            map.remove(key);
        }
        1 => {
            map.insert(key.to_owned(), items.remove(0));
        }
        _ => {
            items.sort_by(|a, b| order(a, b));
            map.insert(key.to_owned(), serde_json::Value::Array(items));
        }
    }
}

/// §7 rule 5's order for `port` grants: `bind`, then the address the grant
/// binds, with §4's default applied. Each grant keeps its own spelling.
fn port_order(grant: &serde_json::Value) -> (Option<u64>, &str) {
    (
        grant.get("bind").and_then(serde_json::Value::as_u64),
        grant
            .get("address")
            .and_then(serde_json::Value::as_str)
            .unwrap_or(DEFAULT_BIND_ADDRESS),
    )
}

/// Rebuild a JSON value with its object keys in byte order (`String`'s own
/// order) at every level, leaving out a null field (§7). Sorted explicitly, so
/// the result does not depend on whether `preserve_order` is on. Array order
/// is significant and kept; scalars pass through.
fn sort_keys_deep(value: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Object(map) => {
            let sorted: serde_json::Map<String, Value> = map
                .iter()
                .filter(|(_, v)| !v.is_null())
                .map(|(k, v)| (k.clone(), sort_keys_deep(v)))
                .collect::<std::collections::BTreeMap<_, _>>()
                .into_iter()
                .collect();
            Value::Object(sorted)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(sort_keys_deep).collect()),
        other => other.clone(),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn main() -> Result<()> {
    let policy_path = std::env::args()
        .nth(1)
        .context("usage: cloister-harness <policy.json>")?;
    let policy: HarnessPolicy = serde_json::from_str(
        &std::fs::read_to_string(&policy_path)
            .with_context(|| format!("reading policy {policy_path}"))?,
    )
    .with_context(|| format!("parsing policy {policy_path}"))?;

    if !Sandbox::is_supported() {
        bail!("nono sandbox unsupported on this platform");
    }

    // nono's own semantic validation of the manifest.
    policy
        .capabilities
        .validate()
        .context("capability manifest failed nono validation")?;

    // DEFAULT-DENY, FAIL CLOSED. `CapabilitySet` defaults network to AllowAll and
    // the manifest's network section is optional — so we refuse to confine unless
    // the manifest explicitly declares a deny-by-default network mode. Without
    // this, an omitted/loose network stanza would let the harness reach the whole
    // internet and bypass the vault proxy.
    match policy.capabilities.network.as_ref().map(|n| &n.mode) {
        Some(NetworkMode::Blocked) | Some(NetworkMode::Proxy) => {}
        other => bail!(
            "default-deny violated: capabilities.network.mode must be \"blocked\" or \"proxy\" \
             (the harness's only egress is the vault-proxy seam); got {other:?}"
        ),
    }

    // §8 identity-digest verify (cloister-c80953). BEFORE we confine, prove the
    // manifest we are about to enforce is the one the workload's Interlace
    // identity commits to. Fail-closed — drift here means the confinement was
    // tampered relative to the signed commitment, so we refuse to apply it. No-op
    // when the policy carries no commitment (deployment-binding granularity).
    if let Some(commitment) = policy.confinement.as_ref() {
        verify_confinement_commitment(commitment)
            .context("§8 confinement commitment verification failed")?;
        eprintln!(
            "cloister-harness: §8 confinement commitment verified — the manifest to be enforced \
             matches the identity-committed digest"
        );
    }

    // Resolve the credential BEFORE applying the sandbox — the keystore/Keychain
    // is still reachable here; after Sandbox::apply it deliberately is not.
    let secret = policy
        .credential
        .as_ref()
        .map(|c| nono::keystore::load_secret_by_ref(&c.service, &c.uri))
        .transpose()
        .context("resolving credential from the nono keystore")?;

    // The derive: nono's manifest → CapabilitySet (nono's own converter), then
    // ONE override that closes cloister-2d420c.
    //
    // `ports.localhost` is nono's BIDIRECTIONAL IPC list, and its macOS emitter
    // adds `(allow network-bind)` + `(allow network-inbound)` UNQUALIFIED
    // whenever it is non-empty. That is nono's contract working, not a nono bug:
    // we asked for a two-way channel and were given one. The harness only ever
    // DIALS the shim, so the request was wrong.
    //
    // `NetworkMode::ProxyOnly { port, bind_ports: [] }` is the one-way form. Its
    // macOS emission is exactly `(allow network-outbound (remote tcp
    // "localhost:PORT"))` with no bind and no inbound, and on Landlock V4+ it is
    // a `NetPort` ConnectTcp rule with no BindTcp. Measured on macOS 26.6 with a
    // passing control: connect to the granted port succeeds, `bind()` is EPERM,
    // connect to any other port is EPERM.
    //
    // Why the port is stripped from the manifest rather than only overriding the
    // mode: the emitter checks `localhost_ports` NON-EMPTY as its trigger, so
    // leaving the list populated re-adds bind/inbound underneath the override.
    // Both halves are required, which is the kind of pairing a comment has to
    // state because the code cannot.
    //
    // Not reachable through the manifest surface alone: `manifest_convert.rs`
    // hardcodes `ProxyOnly { port: 0 }` ("the CLI fills in the actual proxy
    // port"), so a library embedder cannot name it. Filed upstream; the override
    // below is not a workaround for a defect so much as use of the API nono's
    // own CLI uses.
    let proxy_port: Option<u16> = policy
        .capabilities
        .network
        .as_ref()
        .and_then(|n| n.ports.as_ref())
        .and_then(|p| p.localhost.first())
        .and_then(|p| u16::try_from(p.get()).ok());

    let mut manifest = policy.capabilities.clone();
    if let Some(net) = manifest.network.as_mut() {
        if let Some(ports) = net.ports.as_mut() {
            ports.localhost.clear();
        }
    }
    let mut caps = CapabilitySet::try_from(&manifest)
        .context("converting capability manifest to a CapabilitySet")?;
    if let Some(port) = proxy_port {
        caps.set_network_mode_mut(CapNetworkMode::ProxyOnly {
            port,
            bind_ports: Vec::new(),
        });
    }

    // Apply — IRREVERSIBLE. After this, this process and everything it execs can
    // only touch what the manifest granted (Seatbelt on macOS, Landlock on Linux).
    //
    // nono 0.70 renamed `apply` → `apply_auto`, and the two platforms now return
    // DIFFERENT types. That is not cosmetic, so they are handled separately
    // rather than papered over with a `let _ =`.
    apply_confinement(&caps).context("applying the nono sandbox")?;

    // Exec the harness, confined. env_strip removes inherited credentials;
    // env_set points it at the vault-proxy seam; the optional resolved secret is
    // injected narrowly under its dest env var.
    let mut cmd = Command::new(&policy.harness_bin);
    cmd.args(&policy.harness_args);
    for k in &policy.env_strip {
        cmd.env_remove(k);
    }
    for (k, v) in &policy.env_set {
        cmd.env(k, v);
    }
    if let (Some(cred), Some(secret)) = (&policy.credential, &secret) {
        cmd.env(&cred.dest_env, secret.as_str());
    }

    // On success, exec() replaces this process and never returns; it only returns
    // an io::Error on failure.
    Err(cmd.exec()).with_context(|| format!("exec {}", policy.harness_bin.display()))
}

#[cfg(test)]
mod tests {
    //! §8 identity-digest verify (cloister-c80953). Proves the runner's own
    //! canonicalizer reaches every canonical form and digest confinement/v1
    //! pins, then that a cert-committed digest is enforced fail-closed: accept
    //! on match, reject on manifest tamper, on a cert that commits no digest,
    //! and on a wrong master.
    use super::*;
    use ed25519_dalek::SigningKey;
    use leyline_sign::cert_chain::tests_helpers::mint_test_cert;
    use rand::RngCore;
    use rand::rngs::OsRng;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn key() -> SigningKey {
        let mut seed = [0u8; 32];
        OsRng.fill_bytes(&mut seed);
        SigningKey::from_bytes(&seed)
    }

    fn now() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    }

    fn b64url(b: &[u8]) -> String {
        use base64::Engine;
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
    }
    fn b64std(b: &[u8]) -> String {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(b)
    }

    // LLO's confinement/v1 vectors and digest pin, vendored from the release
    // cloister pins (test/fixtures/llo-confinement-v1, gen/vendor-llo-spec.mjs).
    // The CLI's canonicalizer is held to the same files.
    const CANONICAL_VECTOR: &str = include_str!(
        "../../../test/fixtures/llo-confinement-v1/test-vectors/manifest-canonical.json"
    );
    const DIGEST_PINS: &str =
        include_str!("../../../test/fixtures/llo-confinement-v1/CONFINEMENT_DIGESTS.blake3");
    const CASE_FILES: [(&str, &str); 2] = [
        (
            "manifest-port-list.json",
            include_str!(
                "../../../test/fixtures/llo-confinement-v1/test-vectors/manifest-port-list.json"
            ),
        ),
        (
            "manifest-guest-port.json",
            include_str!(
                "../../../test/fixtures/llo-confinement-v1/test-vectors/manifest-guest-port.json"
            ),
        ),
    ];

    /// The confinement/v1 canonical vector, which CONFINEMENT_DIGESTS.blake3 pins.
    fn canonical_manifest() -> serde_json::Value {
        serde_json::from_str(CANONICAL_VECTOR).expect("the canonical vector is JSON")
    }

    /// Mint a currently-valid dev cert committing `digest`, wrapped as a commitment
    /// carrying `manifest`. Returns (commitment, master pubkey b64std) so callers
    /// can swap the master to simulate a bad anchor.
    fn commitment(manifest: serde_json::Value, digest: Option<[u8; 32]>) -> ConfinementCommitment {
        let master = key();
        let ephemeral = key();
        let cert = mint_test_cert(
            &master,
            &ephemeral,
            now() - 300,
            now() + 3600,
            Some(1),
            Some("sha256:deadbeef"),
            Some("*"),
            digest,
        );
        ConfinementCommitment {
            manifest,
            cert_der_b64url: b64url(&cert),
            master_pub_b64std: b64std(master.verifying_key().as_bytes()),
        }
    }

    #[test]
    fn canonicalizer_reproduces_llo_v1_pin() {
        let pin = DIGEST_PINS
            .lines()
            .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
            .find_map(|line| {
                line.split_once("  ")
                    .filter(|(_, path)| *path == "test-vectors/manifest-canonical.json")
                    .map(|(digest, _)| digest)
            })
            .expect("CONFINEMENT_DIGESTS.blake3 pins manifest-canonical.json");
        // The vector is written in canonical form, so the canonicalizer leaves
        // it as it is.
        assert_eq!(canonical_bytes(&canonical_manifest()), CANONICAL_VECTOR);
        assert_eq!(hex(&confinement_digest(&canonical_manifest())), pin);
    }

    #[test]
    fn canonicalizer_reaches_every_pinned_case() {
        let mut checked = 0;
        for (file, text) in CASE_FILES {
            let vectors: serde_json::Value = serde_json::from_str(text).expect(file);
            let cases = vectors["cases"].as_array().expect("a vector file carries cases");
            assert!(!cases.is_empty(), "{file} carries no cases");
            for case in cases {
                let name = case["name"].as_str().unwrap_or("?");
                let canonical = case["canonical"].as_str().expect("each case pins its text");
                assert_eq!(canonical_bytes(&case["input"]), canonical, "{file} {name}");
                let digest = case["confinementDigest"]
                    .as_str()
                    .and_then(|d| d.strip_prefix("blake3-256:"))
                    .expect("each case pins a blake3-256 digest");
                assert_eq!(hex(&confinement_digest(&case["input"])), digest, "{file} {name}");
                checked += 1;
            }
        }
        assert!(checked > 0);
    }

    #[test]
    fn canonicalizer_omits_null_fields_and_blocks_that_grant_nothing() {
        // LLO reads an empty allow list as no grant and builds the canonical form
        // from what it read, so each of these digests as the bare document.
        let bare = serde_json::json!({ "version": "cloister/confinement/v1" });
        for doc in [
            serde_json::json!({ "version": "cloister/confinement/v1", "workspace": null }),
            serde_json::json!({ "version": "cloister/confinement/v1", "fs": { "allow": [] } }),
            serde_json::json!({ "version": "cloister/confinement/v1", "unixSocket": { "allow": [] } }),
            serde_json::json!({ "version": "cloister/confinement/v1", "network": { "allowHosts": [] } }),
            serde_json::json!({ "version": "cloister/confinement/v1", "network": { "connectLocal": [] } }),
            serde_json::json!({ "version": "cloister/confinement/v1", "port": [] }),
        ] {
            assert_eq!(canonical_bytes(&doc), canonical_bytes(&bare), "{doc}");
        }
    }

    #[test]
    fn accepts_when_manifest_matches_commitment() {
        let m = canonical_manifest();
        let d = confinement_digest(&m);
        let c = commitment(m, Some(d));
        verify_confinement_commitment(&c).expect("a manifest matching the commitment must verify");
    }

    #[test]
    fn rejects_on_manifest_tamper() {
        // Cert commits the canonical digest; the enforced manifest is widened.
        let committed = confinement_digest(&canonical_manifest());
        let mut tampered = canonical_manifest();
        tampered["fs"]["allow"] =
            serde_json::json!(["/etc/hosts", "/", { "path": "/var/lib/bundle-X/", "mode": "rw" }]);
        let c = commitment(tampered, Some(committed));
        let err = verify_confinement_commitment(&c).unwrap_err();
        assert!(
            format!("{err:#}").contains("confinement drift"),
            "expected drift rejection, got: {err:#}"
        );
    }

    #[test]
    fn rejects_when_cert_commits_no_digest() {
        let c = commitment(canonical_manifest(), None);
        let err = verify_confinement_commitment(&c).unwrap_err();
        assert!(
            format!("{err:#}").contains("commits no confinementDigest"),
            "expected no-commitment rejection, got: {err:#}"
        );
    }

    #[test]
    fn rejects_when_master_pubkey_wrong() {
        let m = canonical_manifest();
        let d = confinement_digest(&m);
        let mut c = commitment(m, Some(d));
        // Swap in an unrelated master → the chain no longer verifies.
        c.master_pub_b64std = b64std(key().verifying_key().as_bytes());
        let err = verify_confinement_commitment(&c).unwrap_err();
        assert!(
            format!("{err:#}").contains("cert chain verify failed"),
            "expected chain-verify rejection, got: {err:#}"
        );
    }
}

#[cfg(test)]
mod connect_only_tests {
    use super::*;

    /// cloister-2d420c: the derived CapabilitySet must ask nono for a ONE-WAY
    /// channel to the shim.
    ///
    /// Asserted against the two inputs nono's macOS emitter actually keys on:
    ///
    ///   - `network_mode == ProxyOnly { bind_ports: [] }` → emits
    ///     `(allow network-outbound (remote tcp "localhost:PORT"))`
    ///   - `localhost_ports` EMPTY → suppresses `(allow network-bind)` and
    ///     `(allow network-inbound)`, which that emitter adds unqualified
    ///     whenever the list is non-empty
    ///
    /// Either alone is insufficient — leaving the list populated re-adds bind
    /// underneath the mode override — so both are pinned. nono does not export
    /// its profile generator, so this asserts the preconditions rather than the
    /// emitted text; the emitted behaviour was measured on macOS 26.6 (connect
    /// granted → OK, bind → EPERM, connect ungranted → EPERM, with a
    /// bind-succeeds-when-granted control).
    fn derive(port: u16) -> CapabilitySet {
        let json = format!(
            r#"{{"harness_bin":"/bin/true","harness_args":[],"env_set":{{}},"env_strip":[],
                "capabilities":{{"version":"1.0.0","filesystem":{{"read_write":["/tmp"]}},
                "network":{{"mode":"proxy","ports":{{"localhost":[{port}]}}}}}}}}"#
        );
        let policy: HarnessPolicy = serde_json::from_str(&json).expect("policy parses");
        let proxy_port: Option<u16> = policy
            .capabilities
            .network
            .as_ref()
            .and_then(|n| n.ports.as_ref())
            .and_then(|p| p.localhost.first())
            .and_then(|p| u16::try_from(p.get()).ok());
        let mut manifest = policy.capabilities.clone();
        if let Some(net) = manifest.network.as_mut() {
            if let Some(ports) = net.ports.as_mut() {
                ports.localhost.clear();
            }
        }
        let mut caps = CapabilitySet::try_from(&manifest).expect("converts");
        if let Some(p) = proxy_port {
            caps.set_network_mode_mut(CapNetworkMode::ProxyOnly {
                port: p,
                bind_ports: Vec::new(),
            });
        }
        caps
    }

    #[test]
    fn the_shim_port_becomes_a_connect_only_proxy_grant() {
        match derive(8799).network_mode() {
            CapNetworkMode::ProxyOnly { port, bind_ports } => {
                assert_eq!(*port, 8799, "the declared shim port must reach nono");
                assert!(
                    bind_ports.is_empty(),
                    "a non-empty bind_ports re-adds network-bind + network-inbound"
                );
            }
            other => panic!("expected ProxyOnly, got {other:?}"),
        }
    }

    #[test]
    fn localhost_ports_is_emptied_or_bind_comes_back() {
        // The half that is easy to forget: the emitter's trigger is the LIST,
        // not the mode. This is the regression that would silently restore an
        // unenforced listener while the mode still read ProxyOnly.
        assert!(
            derive(8799).localhost_ports().is_empty(),
            "localhost_ports must be empty — it is nono's bidirectional-IPC list \
             and its presence emits (allow network-bind) + (allow network-inbound)"
        );
    }
}
