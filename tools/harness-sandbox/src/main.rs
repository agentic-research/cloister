// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors
//
// cloister-harness — confine the harness to its run's confinement/v1 manifest,
// then exec it. The manifest is the one declaration (ADR-0042, amended
// 2026-12-22): this binary checks that the run's identity commits to it (§8),
// compiles it into nono's `CapabilitySet` itself, as ley-line-open's runtime
// compiles one (ley-line-open's ADR-0035, decision 1), applies that, and execs
// the harness. No second list of grants reaches it, so what the identity
// commits to is what is applied.
//
// Default deny, fail closed: a fresh `CapabilitySet` allows the whole network,
// so the network is blocked unless the manifest grants the one loopback port
// the harness dials (`connectLocal`), and a dimension of the manifest this
// binary does not apply refuses the run rather than being passed over.
//
// Credentials are cloister's vault-proxy job: the harness holds none. It
// starts from an empty environment and is given the variables the policy keeps
// from this process's and the ones it sets, and nothing else, and on Linux it
// holds no capability (ADR-0064, amended 2026-12-22).
//
// Usage: cloister-harness <policy.json>

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

use anyhow::{bail, Context, Result};
use nono::capability::{AccessMode, CapabilitySet, FsCapability};
use nono::Sandbox;
use serde::Deserialize;
use serde_json::Value;

/// The launch policy: the run's confinement/v1 manifest, the identity that
/// commits to it, and what the manifest does not model: the binary to exec,
/// and its whole environment, the variables kept and the ones set.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct HarnessPolicy {
    /// The confinement/v1 manifest, verbatim: everything the harness may reach
    /// (`capabilities_from_manifest`).
    manifest: Value,
    /// §8 (cloister-c80953): the identity whose certificate commits the
    /// manifest's digest. When present, the manifest is applied only if the
    /// certificate verifies against the master and commits that digest. Absent
    /// means there is no identity to hold it to: deployment-binding
    /// granularity, like the lease gate's `INTERLACE_ROOT_PUBKEY`, not a
    /// per-request bypass.
    #[serde(default)]
    commitment: Option<Commitment>,
    /// Env vars to SET in the confined harness (its base URL, the vault-proxy
    /// seam, and its scratch directory).
    #[serde(default)]
    env_set: BTreeMap<String, String>,
    /// Env vars the confined harness KEEPS from this process's environment,
    /// those of them it has. Its environment holds these and `env_set` and no
    /// other, so a credential the operator exported reaches it only if the
    /// policy names it (`harness_environment`).
    #[serde(default)]
    env_keep: Vec<String>,
    /// The harness binary to exec, confined.
    harness_bin: PathBuf,
    /// Args to pass to the harness.
    #[serde(default)]
    harness_args: Vec<String>,
}

/// The Interlace identity certificate that commits the manifest's digest, and
/// the CA master that anchors it. The digest is trusted only because the chain
/// verifies, and the manifest arrives apart from the certificate, so the check
/// is not circular.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Commitment {
    /// DER, base64url no-pad: a run certificate's `certDerB64Url`
    /// (cli/lib/harness/dev-authority.mjs).
    cert_der_b64url: String,
    /// Ed25519, 32 bytes, base64 standard: the run authority's `masterPubB64Std`.
    master_pub_b64std: String,
}

const VERSION: &str = "cloister/confinement/v1";

/// The rules the sandbox applies: the manifest's canonical form (§7, the
/// object the digest is taken over) compiled into nono's `CapabilitySet`, as
/// ley-line-open's runtime compiles one (`compile_capabilities`,
/// `ley-line-open:rs/ll-open/runtime/src/backends/libkrun/confinement.rs`).
/// Each dimension the manifest declares is applied, or refuses the run by
/// name, since a sandbox that applied less would not be the one committed. A
/// null field and a block that grants nothing are not in the canonical form.
///
///   fs.allow       A path that ends in `/` is a directory and everything
///                  beneath it (nono's `allow_path`), any other a file
///                  (`allow_file`). A string grants read, `{"path", "mode":
///                  "rw"}` read and write. nono grants the path the kernel
///                  resolves, so the manifest must write that path (§2).
///   network        `connectLocal`, one port: the harness may dial it on
///                  loopback and may not bind (nono's one-way `proxy_only`,
///                  cloister-2d420c). With none the network is blocked.
///                  `allowHosts` is refused, since nono filters by port, not
///                  by host, and so is a second port.
///   anything else  (`port`, `unixSocket`, `credentialSource`, `workspace`,
///                  `resources`, …) is refused: this binary applies none.
fn capabilities_from_manifest(manifest: &Value) -> Result<CapabilitySet> {
    let canonical = canonical_value(manifest);
    let fields = canonical.as_object().context("the confinement manifest is not a JSON object")?;
    let version = fields.get("version").unwrap_or(&Value::Null);
    if version.as_str() != Some(VERSION) {
        bail!("the confinement manifest's version is {version}, not \"{VERSION}\"");
    }
    let mut caps = CapabilitySet::new();
    let mut port = None;
    for (key, value) in fields {
        match key.as_str() {
            "version" => {}
            "fs" => {
                let fs = value.as_object().context("`fs` is not an object")?;
                for (key, allow) in fs {
                    if key != "allow" {
                        bail!("the confinement manifest declares `fs.{key}`, which cloister-harness does not apply");
                    }
                    for entry in allow.as_array().context("`fs.allow` is not a list")? {
                        caps.add_fs(fs_capability(entry)?);
                    }
                }
            }
            "network" => {
                let network = value.as_object().context("`network` is not an object")?;
                for (key, granted) in network {
                    port = match (key.as_str(), granted.as_u64()) {
                        ("connectLocal", Some(n)) => Some(u16::try_from(n).ok().filter(|n| *n > 0).with_context(
                            || format!("`network.connectLocal` grants {n}, which is not a TCP port"),
                        )?),
                        ("connectLocal", None) => bail!(
                            "`network.connectLocal` grants {granted}; cloister-harness applies one port, \
                             the one the harness dials, since nono's one-way grant names one"
                        ),
                        ("allowHosts", _) => bail!(
                            "`network.allowHosts` grants {granted}, and nono filters by port, not by \
                             host, so cloister-harness cannot apply it"
                        ),
                        _ => bail!("the confinement manifest declares `network.{key}`, which cloister-harness does not apply"),
                    };
                }
            }
            other => bail!(
                "the confinement manifest declares `{other}`, which cloister-harness does not apply, \
                 so the sandbox would not be the one the manifest states"
            ),
        }
    }
    Ok(match port {
        Some(port) => caps.proxy_only(port),
        None => caps.block_network(),
    })
}

/// One `fs.allow` entry as nono grants it, refused unless the manifest writes
/// the path the kernel resolves (§2): nono grants the resolved path, so a link,
/// or a path written with `.`, `..` or `//`, would grant one the manifest does
/// not name.
fn fs_capability(entry: &Value) -> Result<FsCapability> {
    let (written, access) = match entry {
        Value::String(path) => (path.as_str(), AccessMode::Read),
        Value::Object(grant) => match (grant.get("path").and_then(Value::as_str), grant.get("mode")) {
            (Some(path), Some(mode)) if grant.len() == 2 && mode == "rw" => (path, AccessMode::ReadWrite),
            _ => bail!("an `fs.allow` entry is a path, or {{\"path\", \"mode\": \"rw\"}}, not {entry}"),
        },
        _ => bail!("an `fs.allow` entry is a path, or {{\"path\", \"mode\": \"rw\"}}, not {entry}"),
    };
    let directory = written.ends_with('/');
    let path = if directory && written != "/" { &written[..written.len() - 1] } else { written };
    let cap = if directory { FsCapability::new_dir(path, access) } else { FsCapability::new_file(path, access) }
        .with_context(|| format!("granting {written}"))?;
    let resolved = cap.resolved.to_string_lossy();
    let canonical = if directory && resolved != "/" { format!("{resolved}/") } else { resolved.into_owned() };
    if canonical != written {
        bail!(
            "the confinement manifest grants {written}, which the kernel resolves to {canonical}: \
             a manifest writes each path as the kernel resolves it (§2)"
        );
    }
    Ok(cap)
}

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
/// a network dimension this binary cannot apply, which it refuses, and for the
/// same reason: a confinement that is weaker than the manifest says is worse than
/// one that fails loudly.
///
/// Cloister's manifest grants one loopback port, `connectLocal`, so on a
/// Landlock V4+ kernel this returns `None` or `BlockAll`. `ProxyOnly` means the
/// kernel is older than the manifest needs, and that is a deployment fact worth
/// surfacing at launch rather than discovering as a connection that should have
/// been denied and was not.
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

/// Empty this process's capability sets, so the harness it execs holds none
/// (ADR-0064, amended 2026-12-22). A run grants /proc, and Landlock refuses a
/// confined process the environment and memory map of a process outside its
/// domain there, unless, as measured on Linux 6.18, it holds CAP_SYS_ADMIN or
/// CAP_PERFMON: a harness root starts would hold both. bubblewrap leaves a
/// sandboxed process no capability by default. no_new_privs keeps the exec
/// from granting the sets back, as it would to root: applying the sandbox sets
/// it, and it is set here again, so this does not rest on how nono applies it.
#[cfg(target_os = "linux")]
fn drop_capabilities() -> Result<()> {
    use libc::c_ulong;
    #[repr(C)]
    struct Header {
        version: u32,
        pid: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Sets {
        effective: u32,
        permitted: u32,
        inheritable: u32,
    }
    // _LINUX_CAPABILITY_VERSION_3, whose sets are two 32-bit words each.
    let header = Header { version: 0x2008_0522, pid: 0 };
    let none = [Sets { effective: 0, permitted: 0, inheritable: 0 }; 2];
    let (one, zero): (c_ulong, c_ulong) = (1, 0);
    let clear = libc::PR_CAP_AMBIENT_CLEAR_ALL as c_ulong;
    // SAFETY: each call takes scalars, or pointers to values that outlive it,
    // and only lowers this process's own privileges.
    unsafe {
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, one, zero, zero, zero) != 0 {
            bail!("prctl(PR_SET_NO_NEW_PRIVS): {}", std::io::Error::last_os_error());
        }
        if libc::prctl(libc::PR_CAP_AMBIENT, clear, zero, zero, zero) != 0 {
            bail!("prctl(PR_CAP_AMBIENT_CLEAR_ALL): {}", std::io::Error::last_os_error());
        }
        if libc::syscall(libc::SYS_capset, &header as *const Header, none.as_ptr()) != 0 {
            bail!("capset: {}", std::io::Error::last_os_error());
        }
    }
    Ok(())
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
/// a two-way channel was the defect. `capabilities_from_manifest` compiles
/// `connectLocal` into nono's one-way `proxy_only(port)` instead, which leaves
/// `localhost_ports` empty and whose macOS emission is a single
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

/// Verify the §8 confinement commitment, fail-closed. Authenticates the identity
/// cert against the master pubkey, extracts the committed `confinementDigest`, and
/// checks it byte-for-byte against the BLAKE3-256 of the §7-canonical manifest the
/// runner is about to apply. Any failure — bad encoding, invalid cert chain, no
/// committed digest, or a digest mismatch — is an error; the caller bails before
/// `Sandbox::apply`.
fn verify_confinement_commitment(manifest: &Value, c: &Commitment) -> Result<()> {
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

    let computed = confinement_digest(manifest);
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
fn confinement_digest(manifest: &Value) -> [u8; 32] {
    *blake3::hash(canonical_bytes(manifest).as_bytes()).as_bytes()
}

/// The §7 canonical text of a confinement/v1 manifest: every rule of README §7,
/// as ley-line-open builds the canonical form (`ConfinementManifest::
/// canonical_value`), and as the launcher writes the bytes the dev certificate
/// commits to (cli/lib/harness/confinement-canonical.mjs). Keys sorted in byte
/// order at every level, a two-space indent, no trailing newline, a null field
/// omitted, and each clause in the form `canonical_clauses` gives it. The tests
/// hold it to every case the vendored vectors pin.
fn canonical_bytes(manifest: &Value) -> String {
    let pretty = serde_json::to_string_pretty(&canonical_value(manifest)).expect("serialize confinement manifest");
    pretty.trim_end_matches('\n').to_owned()
}

/// The canonical form itself, which the digest is taken over and the sandbox
/// compiles. Clauses first and keys last: with serde_json's `preserve_order`,
/// which feature unification can turn on, removing a key moves another into
/// its place, so nothing is removed once the keys are sorted.
fn canonical_value(manifest: &Value) -> Value {
    sort_keys_deep(&canonical_clauses(manifest))
}

/// The address §4 binds when a grant names none.
const DEFAULT_BIND_ADDRESS: &str = "127.0.0.1";

/// The manifest with each clause in the form §7 writes it; keys are sorted
/// afterwards. A `port` or `network.connectLocal` list of one element is that
/// element, of two or more a list in canonical order, and of none omitted
/// (rule 5). A block that grants nothing is omitted, as LLO omits it: an empty
/// `fs.allow`, `unixSocket.allow` or `network.allowHosts`, and a `network` left
/// with neither clause.
fn canonical_clauses(manifest: &Value) -> Value {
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

fn is_empty_list(value: &Value) -> bool {
    value.as_array().is_some_and(Vec::is_empty)
}

/// A list clause in canonical form (§7 rule 5): one element is the element, two
/// or more a list in `order`, none omitted. A value that is not a list stays.
fn list_clause(
    map: &mut serde_json::Map<String, Value>,
    key: &str,
    order: impl Fn(&Value, &Value) -> std::cmp::Ordering,
) {
    let Some(Value::Array(items)) = map.get(key) else {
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
            map.insert(key.to_owned(), Value::Array(items));
        }
    }
}

/// §7 rule 5's order for `port` grants: `bind`, then the address the grant
/// binds, with §4's default applied. Each grant keeps its own spelling.
fn port_order(grant: &Value) -> (Option<u64>, &str) {
    (
        grant.get("bind").and_then(Value::as_u64),
        grant
            .get("address")
            .and_then(Value::as_str)
            .unwrap_or(DEFAULT_BIND_ADDRESS),
    )
}

/// Rebuild a JSON value with its object keys in byte order (`String`'s own
/// order) at every level, leaving out a null field (§7). Sorted explicitly, so
/// the result does not depend on whether `preserve_order` is on. Array order
/// is significant and kept; scalars pass through.
fn sort_keys_deep(value: &Value) -> Value {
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

/// The confined harness's whole environment: each variable `keep` names that
/// this process has (`inherited`), then each `set` gives. A name is refused
/// when it is empty or holds `=` or NUL, which no environment can carry, and
/// when the policy names it twice, kept and set or kept twice, since then the
/// policy says two things of one variable. A value set with a NUL is refused.
fn harness_environment(
    keep: &[String],
    set: &BTreeMap<String, String>,
    inherited: impl Fn(&str) -> Option<OsString>,
) -> Result<Vec<(OsString, OsString)>> {
    let mut named = BTreeSet::new();
    for name in keep.iter().chain(set.keys()) {
        if name.is_empty() || name.contains('=') || name.contains('\0') {
            bail!("{name:?} is not the name of an environment variable");
        }
        if !named.insert(name.as_str()) {
            bail!("the policy names {name} twice: it keeps or sets each variable once");
        }
    }
    if let Some(name) = set.iter().find_map(|(name, value)| value.contains('\0').then_some(name)) {
        bail!("the value the policy sets for {name} holds a NUL, which no environment can carry");
    }
    let kept = keep
        .iter()
        .filter_map(|name| inherited(name).map(|value| (OsString::from(name), value)));
    let given = set.iter().map(|(name, value)| (OsString::from(name), OsString::from(value)));
    Ok(kept.chain(given).collect())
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

    // §8 (cloister-c80953): before anything is applied, the manifest about to
    // be applied is the one the run's identity commits to, or nothing runs.
    if let Some(commitment) = policy.commitment.as_ref() {
        verify_confinement_commitment(&policy.manifest, commitment)
            .context("§8 confinement commitment verification failed")?;
        eprintln!(
            "cloister-harness: §8 confinement commitment verified — the manifest to be applied \
             matches the identity-committed digest"
        );
    }

    let caps = capabilities_from_manifest(&policy.manifest)
        .context("compiling the confinement manifest")?;
    let environment =
        harness_environment(&policy.env_keep, &policy.env_set, |name| std::env::var_os(name))
            .context("the harness's environment")?;

    // Apply — IRREVERSIBLE. After this, this process and everything it execs can
    // only touch what the manifest granted (Seatbelt on macOS, Landlock on Linux).
    //
    // nono 0.70 renamed `apply` → `apply_auto`, and the two platforms now return
    // DIFFERENT types. That is not cosmetic, so they are handled separately
    // rather than papered over with a `let _ =`.
    apply_confinement(&caps).context("applying the nono sandbox")?;
    #[cfg(target_os = "linux")]
    drop_capabilities().context("emptying the harness's capability sets")?;

    // Exec the harness, confined, with the environment the policy states and no
    // other: nothing this process inherited reaches it unless the policy keeps it.
    let mut cmd = Command::new(&policy.harness_bin);
    cmd.args(&policy.harness_args);
    cmd.env_clear();
    cmd.envs(environment);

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
    fn canonical_manifest() -> Value {
        serde_json::from_str(CANONICAL_VECTOR).expect("the canonical vector is JSON")
    }

    /// Mint a currently-valid dev cert committing `digest`, with the master that
    /// anchors it; callers swap the master to simulate a bad anchor.
    fn commitment(digest: Option<[u8; 32]>) -> Commitment {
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
        Commitment {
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
            let vectors: Value = serde_json::from_str(text).expect(file);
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
        let c = commitment(Some(confinement_digest(&m)));
        verify_confinement_commitment(&m, &c).expect("a manifest matching the commitment must verify");
    }

    #[test]
    fn rejects_on_manifest_tamper() {
        // Cert commits the canonical digest; the enforced manifest is widened.
        let committed = confinement_digest(&canonical_manifest());
        let mut tampered = canonical_manifest();
        tampered["fs"]["allow"] =
            serde_json::json!(["/etc/hosts", "/", { "path": "/var/lib/bundle-X/", "mode": "rw" }]);
        let c = commitment(Some(committed));
        let err = verify_confinement_commitment(&tampered, &c).unwrap_err();
        assert!(
            format!("{err:#}").contains("confinement drift"),
            "expected drift rejection, got: {err:#}"
        );
    }

    #[test]
    fn rejects_when_cert_commits_no_digest() {
        let c = commitment(None);
        let err = verify_confinement_commitment(&canonical_manifest(), &c).unwrap_err();
        assert!(
            format!("{err:#}").contains("commits no confinementDigest"),
            "expected no-commitment rejection, got: {err:#}"
        );
    }

    #[test]
    fn rejects_when_master_pubkey_wrong() {
        let m = canonical_manifest();
        let mut c = commitment(Some(confinement_digest(&m)));
        // Swap in an unrelated master → the chain no longer verifies.
        c.master_pub_b64std = b64std(key().verifying_key().as_bytes());
        let err = verify_confinement_commitment(&m, &c).unwrap_err();
        assert!(
            format!("{err:#}").contains("cert chain verify failed"),
            "expected chain-verify rejection, got: {err:#}"
        );
    }
}

#[cfg(test)]
mod environment_tests {
    use super::*;

    fn names(env: &[(OsString, OsString)]) -> Vec<&str> {
        env.iter().map(|(name, _)| name.to_str().unwrap()).collect()
    }

    #[test]
    fn the_harness_gets_what_is_kept_and_set_and_nothing_else() {
        let operator = |name: &str| match name {
            "HOME" => Some(OsString::from("/home/operator")),
            "PATH" => Some(OsString::from("/usr/bin")),
            "FAKE_OPERATOR_SECRET" => Some(OsString::from("never-passed")),
            _ => None,
        };
        let keep = vec!["HOME".to_string(), "PATH".to_string(), "LANG".to_string()];
        let set = BTreeMap::from([("TMPDIR".to_string(), "/tmp/cloister-run-0".to_string())]);
        let env = harness_environment(&keep, &set, operator).unwrap();
        // LANG is kept but unset here, so it is absent; the secret is never named.
        assert_eq!(names(&env), ["HOME", "PATH", "TMPDIR"]);
        assert_eq!(env[0].1, OsString::from("/home/operator"));
        assert_eq!(env[2].1, OsString::from("/tmp/cloister-run-0"));
        let none = harness_environment(&[], &BTreeMap::new(), operator).unwrap();
        assert!(none.is_empty(), "a policy that keeps and sets nothing gives an empty environment");
    }

    #[test]
    fn a_variable_named_twice_or_malformed_is_refused() {
        let nothing = |_: &str| None;
        let set = BTreeMap::from([("TMPDIR".to_string(), "/x".to_string())]);
        for (keep, set, why) in [
            (vec!["TMPDIR".to_string()], set.clone(), "names TMPDIR twice"),
            (vec!["HOME".to_string(), "HOME".to_string()], BTreeMap::new(), "names HOME twice"),
            (vec![String::new()], BTreeMap::new(), "not the name"),
            (vec!["A=B".to_string()], BTreeMap::new(), "not the name"),
            (vec!["A\0B".to_string()], BTreeMap::new(), "not the name"),
            (Vec::new(), BTreeMap::from([("A=B".to_string(), "x".to_string())]), "not the name"),
            (Vec::new(), BTreeMap::from([("A".to_string(), "x\0y".to_string())]), "holds a NUL"),
        ] {
            let error = harness_environment(&keep, &set, nothing).unwrap_err().to_string();
            assert!(error.contains(why), "{keep:?} {set:?}: {error}");
        }
    }
}

#[cfg(test)]
mod compile_tests {
    //! The manifest is compiled whole or refused: each dimension it declares is
    //! applied as written, or names itself in the refusal.
    use super::*;
    use nono::capability::NetworkMode;
    use serde_json::json;
    use std::path::Path;

    /// A directory of the test's own, by the path the kernel resolves, with a
    /// file and a link to the directory in it; removed when dropped.
    struct Tree(PathBuf);
    impl Tree {
        fn new(name: &str) -> Tree {
            let base = std::fs::canonicalize(std::env::temp_dir()).unwrap();
            let dir = base.join(format!("cloister-harness-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("d")).unwrap();
            std::fs::write(dir.join("f"), "").unwrap();
            std::os::unix::fs::symlink(dir.join("d"), dir.join("link")).unwrap();
            Tree(dir)
        }
        fn at(&self, rest: &str) -> String {
            format!("{}/{rest}", self.0.display())
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn compile(fields: Value) -> Result<CapabilitySet> {
        let mut manifest = json!({ "version": VERSION });
        manifest.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        capabilities_from_manifest(&manifest)
    }

    fn refusal(fields: Value) -> String {
        format!("{:#}", compile(fields).expect_err("refused"))
    }

    #[test]
    fn each_grant_is_applied_as_written_and_the_shim_port_is_one_way() {
        let tree = Tree::new("grants");
        let caps = compile(json!({
            "fs": { "allow": [tree.at("d/"), { "path": tree.at("f"), "mode": "rw" }] },
            "network": { "connectLocal": [8799] },
        }))
        .expect("compiles");
        let fs = caps.fs_capabilities();
        assert_eq!(fs.len(), 2);
        assert_eq!((fs[0].resolved.as_path(), fs[0].is_file, fs[0].access), (Path::new(&tree.at("d")), false, AccessMode::Read));
        assert_eq!((fs[1].resolved.as_path(), fs[1].is_file, fs[1].access), (Path::new(&tree.at("f")), true, AccessMode::ReadWrite));
        // cloister-2d420c: nono's macOS emitter adds bind and inbound when
        // `localhost_ports` is not empty, so the one-way grant leaves it empty.
        match caps.network_mode() {
            NetworkMode::ProxyOnly { port, bind_ports } => assert_eq!((*port, bind_ports.len()), (8799, 0)),
            other => panic!("expected ProxyOnly, got {other:?}"),
        }
        assert!(caps.localhost_ports().is_empty() && caps.tcp_connect_ports().is_empty());
    }

    #[test]
    fn no_network_and_blocks_that_grant_nothing_block_it() {
        for fields in [
            json!({}),
            json!({ "network": { "allowHosts": [], "connectLocal": [] }, "port": null, "unixSocket": { "allow": [] } }),
        ] {
            let caps = compile(fields.clone()).expect("compiles");
            assert!(matches!(caps.network_mode(), NetworkMode::Blocked), "{fields}");
            assert!(caps.fs_capabilities().is_empty());
        }
    }

    #[test]
    fn a_path_the_kernel_resolves_to_another_is_refused() {
        let tree = Tree::new("canonical");
        for (written, says) in [
            (tree.at("link/"), "resolves to"),
            (tree.at("d/./"), "resolves to"),
            (tree.at("d//"), "resolves to"),
            (tree.at("d/../d/"), "resolves to"),
            (tree.at("d"), "granting"),
            (tree.at("f/"), "granting"),
            (tree.at("absent/"), "granting"),
            // Relative: cargo runs the tests in the crate's directory, which holds src/.
            ("src/".to_owned(), "resolves to"),
        ] {
            let refused = refusal(json!({ "fs": { "allow": [written] } }));
            assert!(refused.contains(says), "{written}: {refused}");
        }
    }

    #[test]
    fn a_dimension_it_does_not_apply_is_refused_by_name() {
        for (fields, names) in [
            (json!({ "network": { "allowHosts": ["example.com"] } }), "allowHosts"),
            (json!({ "network": { "connectLocal": [8799, 9443] } }), "connectLocal"),
            (json!({ "network": { "connectLocal": 70000 } }), "connectLocal"),
            (json!({ "port": { "bind": 8080 } }), "`port`"),
            (json!({ "credentialSource": "env://KEY" }), "`credentialSource`"),
            (json!({ "unixSocket": { "allow": ["/run/x.sock"] } }), "`unixSocket`"),
            (json!({ "workspace": "/w" }), "`workspace`"),
            (json!({ "fs": { "allow": [{ "path": "/", "mode": "ro" }] } }), "fs.allow"),
            (json!({ "fs": { "allow": [{ "path": "/", "mode": "rw", "owner": "x" }] } }), "fs.allow"),
            (json!({ "fs": { "deny": ["/"] } }), "fs.deny"),
            (json!({ "version": "cloister/confinement/v2" }), "version"),
        ] {
            let refused = refusal(fields.clone());
            assert!(refused.contains(names), "{fields}: {refused}");
        }
    }
}
