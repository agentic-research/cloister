// SPDX-License-Identifier: AGPL-3.0-or-later

#[cfg(feature = "llo-execution")]
pub mod execution;
#[cfg(feature = "llo-execution")]
pub mod issue;

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const HOST_RUNTIME_SCHEMA: &str = "cloister/host-runtime/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionMode {
    Process,
    Microvm,
}

impl fmt::Display for ExecutionMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Process => f.write_str("process"),
            Self::Microvm => f.write_str("microvm"),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Artifact {
    pub image: String,
    pub digest: String,
    pub entrypoint: String,
    #[serde(default)]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Confinement {
    #[serde(default)]
    pub fs: ConfinementFs,
    #[serde(default)]
    pub network: ConfinementNetwork,
    #[serde(default)]
    pub port: ConfinementPort,
    #[serde(default)]
    pub credential_source: String,
    /// confinement/v1 §6 `unixSocket.allow`: the channels the workload holds.
    ///
    /// On the microVM tier each grant becomes exactly one vsock↔UNIX-socket
    /// mapping, and a guest started without socket hijacking has no other
    /// way out — no NIC, no implicit vsock. So this list is not a filter over
    /// a network the guest already has; it is the complete set of channels
    /// that exist. No entry, no channel (cloister-77870d).
    #[serde(default)]
    pub unix_socket: ConfinementUnixSocket,
}

impl Confinement {
    /// Refuse every grant the microVM tier cannot apply, naming each one.
    ///
    /// A microVM guest has no network card and no host path. Its only channels
    /// are the §6 grants in `unix_socket`, which `cloister runtime plan`
    /// derives from declared ports and connections. LLO folds nothing else
    /// into a guest: §2 paths would widen what LLO grants itself, §4 needs
    /// socket hijacking, which is off and not plan-reachable, and §3 egress
    /// and §5 credentials have no mapping. Each of these, if it were accepted,
    /// would be a grant the run silently did not have.
    ///
    /// `validate` applies this to every microvm plan, so `validate` and `run`
    /// agree, and cluster.toml refuses the same grants on a microvm bundle
    /// before a plan is emitted (`cli/lib/cluster/confinement.mjs`).
    pub fn check_microvm_grants(&self) -> Result<(), RuntimeError> {
        let mut uncarried = Vec::new();
        if !self.fs.allow.is_empty() {
            uncarried.push("fs.allow");
        }
        if !self.network.allow_hosts.is_empty() {
            uncarried.push("network.allowHosts");
        }
        if self.port.bind != 0 || !self.port.address.is_empty() {
            uncarried.push("port");
        }
        if !self.credential_source.is_empty() {
            uncarried.push("credentialSource");
        }
        if uncarried.is_empty() {
            return Ok(());
        }
        Err(RuntimeError::InvalidPlan(format!(
            "a microvm plan carries only confinement/v1 §6 unixSocket grants, derived from declared ports and connections; this one also grants {}, which the microVM tier cannot apply, so it is refused rather than run without {}",
            uncarried.join(", "),
            if uncarried.len() == 1 { "it" } else { "them" },
        )))
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ConfinementUnixSocket {
    #[serde(default)]
    pub allow: Vec<UnixSocketAllowEntry>,
}

/// One §6 grant. `mode` follows `fs.allow`'s convention: empty is the narrow
/// default (connect-only), and widening is spelled out — `bind` (serve without
/// dial) or `connect-bind`.
///
/// `guestPort` (confinement/v1 §6, since LLO v0.28.0, ADR-0046 Q7) presents the
/// channel to an UNMODIFIED workload as TCP on the guest's loopback: with
/// connect the workload dials `127.0.0.1:guestPort` and reaches exactly this
/// peer; with `bind` it listens there and only this channel reaches it. It is
/// committed in the attested digest, so the address is allocated by the
/// issuer, never chosen by the workload.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct UnixSocketAllowEntry {
    pub path: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_port: Option<u16>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ConfinementFs {
    #[serde(default)]
    pub allow: Vec<FsAllowEntry>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct FsAllowEntry {
    pub path: String,
    #[serde(default)]
    pub mode: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ConfinementNetwork {
    #[serde(default)]
    pub allow_hosts: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ConfinementPort {
    #[serde(default)]
    pub bind: u16,
    #[serde(default)]
    pub address: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LaunchPlan {
    pub schema: String,
    pub bundle: String,
    pub mode: ExecutionMode,
    pub artifact: Artifact,
    #[serde(default)]
    pub confinement: Confinement,
    pub workspace: PathBuf,
    pub control_socket: PathBuf,
    /// The bundle's declared environment, in declaration order. Values are
    /// stored in the plan and are not secrets; credentials go through vault
    /// slices.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub environment: Vec<EnvVar>,
    /// The bundle's declared workspace (ADR-0078): "read" or "write", empty
    /// for none. The bundle is given `workspace` at /work. Present only when
    /// declared, so a plan for a bundle that declares none is unchanged.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub workspace_access: String,
    /// Bridged edges (cloister/connections/v1): each names a channel socket
    /// the workload dials and the TCP target the host reaches on its behalf.
    /// Validated here; the document is built in `execution`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub connections: Vec<PlanConnection>,
    /// The bundle's declared CPU and memory limits (ADR-0088), in LLO's units,
    /// as `runtime plan` computed them. Present only when declared, so a plan
    /// for a bundle that declares none is unchanged.
    #[serde(default, skip_serializing_if = "PlanLimits::is_empty")]
    pub limits: PlanLimits,
}

/// A bundle's declared limits as a launch plan carries them: bytes of memory,
/// and a CFS quota of microseconds per period. Zero is a dimension the bundle
/// does not declare. Copied into LLO's `ResourceLimits` as they are; deciding
/// them is `runtime plan`'s (ADR-0084 §5).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PlanLimits {
    #[serde(default)]
    pub memory_bytes: u64,
    #[serde(default)]
    pub cpu_quota_us: u64,
    #[serde(default)]
    pub cpu_period_us: u64,
}

impl PlanLimits {
    /// Whether the plan declares no limit at all.
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PlanConnection {
    pub name: String,
    pub app_protocol: String,
    pub endpoint: PlanEndpoint,
    pub target: PlanTarget,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PlanEndpoint {
    pub unix: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PlanTarget {
    pub tcp: PlanTcpTarget,
}

/// `port` is `u32` so an out-of-range number is refused by connection name
/// instead of failing to deserialize anonymously.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PlanTcpTarget {
    pub host: String,
    pub port: u32,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EnvVar {
    pub name: String,
    pub value: String,
}

impl LaunchPlan {
    pub fn validate(&self) -> Result<(), RuntimeError> {
        if self.schema != HOST_RUNTIME_SCHEMA {
            return Err(RuntimeError::InvalidPlan(format!(
                "unsupported schema {:?}; expected {HOST_RUNTIME_SCHEMA}",
                self.schema
            )));
        }
        if self.bundle.trim().is_empty() {
            return Err(RuntimeError::InvalidPlan("bundle must not be empty".into()));
        }
        if self.artifact.image.trim().is_empty() {
            return Err(RuntimeError::InvalidPlan(
                "artifact.image must not be empty".into(),
            ));
        }
        if !is_sha256_digest(&self.artifact.digest) {
            return Err(RuntimeError::InvalidPlan(
                "artifact requires an immutable sha256 digest".into(),
            ));
        }
        if !is_canonical_absolute_path(Path::new(&self.artifact.entrypoint)) {
            return Err(RuntimeError::InvalidPlan(
                "artifact.entrypoint must be a canonical absolute guest path".into(),
            ));
        }
        if !is_canonical_absolute_path(&self.workspace) {
            return Err(RuntimeError::InvalidPlan(
                "workspace must be a canonical absolute host path".into(),
            ));
        }
        if !is_canonical_absolute_path(&self.control_socket) {
            return Err(RuntimeError::InvalidPlan(
                "controlSocket must be a canonical absolute host path".into(),
            ));
        }
        if self.mode == ExecutionMode::Microvm {
            self.confinement.check_microvm_grants()?;
        }
        if !self.workspace_access.is_empty() {
            if !["read", "write"].contains(&self.workspace_access.as_str()) {
                return Err(RuntimeError::InvalidPlan(format!(
                    "workspaceAccess must be read or write, or absent: {:?}",
                    self.workspace_access
                )));
            }
            // A declared need is provided or refused, never dropped
            // (ADR-0078). Until this runtime can give a guest a workspace, a
            // microvm plan that declares one is refused by name rather than
            // started without it.
            if self.mode == ExecutionMode::Microvm {
                return Err(RuntimeError::InvalidPlan(format!(
                    "bundle {:?} declares the workspace ({}), and this host runtime cannot give a microVM one yet: ley-line-open serves a workspace only to a run started with a RunSpec and RunGrant, which cloister does not issue yet (cloister-dc4a53). Refusing rather than starting it without",
                    self.bundle, self.workspace_access
                )));
            }
        }
        for entry in &self.confinement.fs.allow {
            if !is_canonical_prefix(&entry.path) {
                return Err(RuntimeError::InvalidPlan(format!(
                    "confinement fs path must be canonical and absolute: {:?}",
                    entry.path
                )));
            }
            if !entry.mode.is_empty() && entry.mode != "rw" {
                return Err(RuntimeError::InvalidPlan(format!(
                    "confinement fs mode must be empty or rw: {:?}",
                    entry.mode
                )));
            }
        }
        for entry in &self.confinement.unix_socket.allow {
            // A leaf, not a tree: the microVM tier maps one vsock port per
            // endpoint, and a directory grant has no endpoint to map. A
            // canonical absolute path takes no trailing slash.
            if !is_canonical_absolute_path(Path::new(&entry.path)) {
                return Err(RuntimeError::InvalidPlan(format!(
                    "confinement unixSocket path must be a canonical absolute socket path: {:?}",
                    entry.path
                )));
            }
            // sun_path holds 104 bytes on macOS and 108 on Linux, NUL
            // included. Past that, libkrun's listening proxy fails to bind and
            // only logs a warning, so the declared channel silently does not
            // exist — found by running a 120-byte path on a live guest.
            if entry.path.len() > MAX_UNIX_SOCKET_PATH {
                return Err(RuntimeError::InvalidPlan(format!(
                    "confinement unixSocket path is {} bytes; this platform's socket paths hold at most {MAX_UNIX_SOCKET_PATH}: {:?}",
                    entry.path.len(),
                    entry.path
                )));
            }
            if !["", "bind", "connect-bind"].contains(&entry.mode.as_str()) {
                return Err(RuntimeError::InvalidPlan(format!(
                    "confinement unixSocket mode must be empty (connect), bind, or connect-bind: {:?}",
                    entry.mode
                )));
            }
            // LLO refuses these too; refusing here names the plan, not a
            // worker-side compile error, and a bad plan never reaches LLO.
            match entry.guest_port {
                Some(0) => {
                    return Err(RuntimeError::InvalidPlan(format!(
                        "confinement unixSocket guestPort for {:?} must be 1-65535",
                        entry.path
                    )));
                }
                Some(port) if entry.mode == "connect-bind" => {
                    return Err(RuntimeError::InvalidPlan(format!(
                        "confinement unixSocket guestPort {port} cannot be carried by the connect-bind grant {:?}: one guest port cannot be both the dial presentation's listener and the workload's",
                        entry.path
                    )));
                }
                _ => {}
            }
        }
        // Names are quoted, values never are: a value may be sensitive and an
        // error is logged.
        let mut seen_names = std::collections::BTreeSet::new();
        for var in &self.environment {
            if var.name.is_empty() {
                return Err(RuntimeError::InvalidPlan(
                    "environment variable name must not be empty".into(),
                ));
            }
            if var.name.contains('=') {
                return Err(RuntimeError::InvalidPlan(format!(
                    "environment variable name {:?} must not contain '='",
                    var.name
                )));
            }
            if var.name.contains('\0') {
                return Err(RuntimeError::InvalidPlan(format!(
                    "environment variable name {:?} must not contain NUL",
                    var.name
                )));
            }
            if var.value.contains('\0') {
                return Err(RuntimeError::InvalidPlan(format!(
                    "environment variable {:?} value must not contain NUL",
                    var.name
                )));
            }
            if !seen_names.insert(var.name.as_str()) {
                return Err(RuntimeError::InvalidPlan(format!(
                    "environment variable {:?} is declared twice",
                    var.name
                )));
            }
        }
        let mut ports: Vec<u16> = self
            .confinement
            .unix_socket
            .allow
            .iter()
            .filter_map(|entry| entry.guest_port)
            .collect();
        ports.sort_unstable();
        if let Some(pair) = ports.windows(2).find(|pair| pair[0] == pair[1]) {
            return Err(RuntimeError::InvalidPlan(format!(
                "confinement unixSocket guestPort {} is presented by two grants",
                pair[0]
            )));
        }
        for connection in &self.connections {
            let name = &connection.name;
            if connection.app_protocol != "art.tcp" {
                return Err(RuntimeError::InvalidPlan(format!(
                    "connection {name:?}: appProtocol must be \"art.tcp\", got {:?}",
                    connection.app_protocol
                )));
            }
            let port = connection.target.tcp.port;
            if !(1..=65535).contains(&port) {
                return Err(RuntimeError::InvalidPlan(format!(
                    "connection {name:?}: target port {port} must be 1-65535"
                )));
            }
            let path = &connection.endpoint.unix;
            let grants = || {
                self.confinement
                    .unix_socket
                    .allow
                    .iter()
                    .filter(move |entry| &entry.path == path)
            };
            if grants().any(|entry| entry.mode == "bind" || entry.mode == "connect-bind") {
                return Err(RuntimeError::InvalidPlan(format!(
                    "connection {name:?}: endpoint {path} is granted bind in confinement.unixSocket.allow; a bridged endpoint is connect-only"
                )));
            }
            if !grants().any(|entry| entry.mode.is_empty() || entry.mode == "connect") {
                return Err(RuntimeError::InvalidPlan(format!(
                    "connection {name:?}: endpoint {path} has no connect grant in confinement.unixSocket.allow"
                )));
            }
        }
        Ok(())
    }
}

/// Longest UNIX socket path the platform's `sockaddr_un.sun_path` holds,
/// excluding the terminating NUL.
#[cfg(target_os = "macos")]
const MAX_UNIX_SOCKET_PATH: usize = 103;
#[cfg(not(target_os = "macos"))]
const MAX_UNIX_SOCKET_PATH: usize = 107;

/// A canonical absolute path, in the form realpath(3) returns: from `/`, with
/// no empty, `.` or `..` segment, no trailing slash but the root's, and no NUL.
/// The CLI holds the same rule (`cli/lib/canonical-path.mjs`), and
/// `test/fixtures/canonical-paths.json` holds both to one table.
fn is_canonical_absolute_path(path: &Path) -> bool {
    path.to_str().is_some_and(is_canonical_absolute)
}

fn is_canonical_absolute(value: &str) -> bool {
    !value.contains('\0')
        && (value == "/"
            || value.strip_prefix('/').is_some_and(|rest| {
                rest.split('/')
                    .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
            }))
}

/// A canonical confinement/v1 §2 prefix: a canonical absolute path, or one
/// other than the root followed by a slash, the spelling the spec's canonical
/// vector gives a directory (`/var/lib/bundle-X/`).
fn is_canonical_prefix(value: &str) -> bool {
    is_canonical_absolute(value)
        || value
            .strip_suffix('/')
            .is_some_and(|directory| directory != "/" && is_canonical_absolute(directory))
}

fn is_sha256_digest(value: &str) -> bool {
    ["sha256:", "blake3-256:"].iter().any(|prefix| {
        value
            .strip_prefix(prefix)
            .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
    })
}

pub trait Backend: Send + Sync {
    fn launch(&self, plan: &LaunchPlan) -> Result<(), RuntimeError>;
}

/// Create the missing parent directories of every bind grant's socket, mode
/// 0700, before a launch (cloister-991e65, S4).
///
/// LLO does not create them: its pre-start check (`check_channel_host_ends`,
/// invariant I4, `ley-line-open-bb2143`) refuses a serve mapping whose
/// directory does not exist, and libkrun binds the socket only in an existing
/// directory. `cloister runtime plan` puts every channel under `--channel-dir`
/// (default `/tmp/cloister-host-runtime/ch`), so the first run on a host would
/// otherwise be refused for want of a `mkdir`.
///
/// Only bind (`bind`, `connect-bind`) grants are prepared: a connect grant's
/// socket is a peer's, and its directory is that peer's to create. A parent
/// that exists but is not a directory, a symlink included, is refused rather
/// than followed — the grant names a path, and the socket must land there.
/// Directories that already exist are left with their own mode.
pub fn prepare_channel_dirs(plan: &LaunchPlan) -> Result<(), RuntimeError> {
    use std::os::unix::fs::DirBuilderExt;
    for entry in &plan.confinement.unix_socket.allow {
        if entry.mode != "bind" && entry.mode != "connect-bind" {
            continue;
        }
        let parent = Path::new(&entry.path).parent().ok_or_else(|| {
            RuntimeError::InvalidPlan(format!(
                "confinement unixSocket path {:?} has no parent directory",
                entry.path
            ))
        })?;
        match std::fs::symlink_metadata(parent) {
            Ok(metadata) if metadata.is_dir() => {}
            Ok(_) => {
                return Err(RuntimeError::InvalidPlan(format!(
                    "the directory of confinement unixSocket bind path {:?} exists but is not a directory: {}",
                    entry.path,
                    parent.display()
                )));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(parent)
                    .map_err(|error| {
                        RuntimeError::Backend(format!(
                            "create channel directory {}: {error}",
                            parent.display()
                        ))
                    })?;
            }
            Err(error) => {
                return Err(RuntimeError::Backend(format!(
                    "inspect channel directory {}: {error}",
                    parent.display()
                )));
            }
        }
    }
    Ok(())
}

/// Write one diagnostic line to stderr, IGNORING write errors.
///
/// `eprintln!` panics when stderr cannot be written. Under `cluster up`, stderr
/// is a pipe to the supervisor; when the supervisor dies (the exact case
/// `--stop-on-stdin-eof` handles) that pipe is gone, and a panic in the stop
/// thread meant no cancel and no exit — observed live: after `kill -9` of `up`
/// both host runtimes survived, one with its worker still running
/// (cloister-991e65). Every message on the stop path goes through this.
#[macro_export]
macro_rules! note {
    ($($arg:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr(), $($arg)*);
    }};
}

/// Block until `reader` reaches end-of-file (or fails), then call `on_eof`
/// once. Data read before then is discarded.
///
/// `cloister cluster up` hands each host runtime a stdin pipe it never writes
/// to and never closes. The pipe closes only when `up` itself goes away —
/// including `kill -9` and crashes, which no signal handler sees — so EOF on
/// stdin means "your supervisor is gone": stop the run (cloister-991e65).
/// A read error is treated the same way: the supervisor can no longer be
/// seen, and a run nobody can stop is the outcome this exists to prevent.
pub fn watch_for_eof<R: std::io::Read>(mut reader: R, on_eof: impl FnOnce()) {
    let mut buf = [0u8; 256];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    on_eof();
}

pub struct HostRuntime {
    process: Option<Arc<dyn Backend>>,
    microvm: Option<Arc<dyn Backend>>,
}

impl HostRuntime {
    pub fn new(process: Option<Arc<dyn Backend>>, microvm: Option<Arc<dyn Backend>>) -> Self {
        Self { process, microvm }
    }

    pub fn launch(&self, plan: &LaunchPlan) -> Result<(), RuntimeError> {
        plan.validate()?;
        let backend = match plan.mode {
            ExecutionMode::Process => self.process.as_ref(),
            ExecutionMode::Microvm => self.microvm.as_ref(),
        }
        .ok_or(RuntimeError::BackendUnavailable(plan.mode))?;
        backend.launch(plan)
    }
}

#[derive(Debug, Error)]
pub enum RuntimeError {
    #[error("invalid launch plan: {0}")]
    InvalidPlan(String),
    #[error("{0} execution backend is unavailable; refusing an unconstrained fallback")]
    BackendUnavailable(ExecutionMode),
    #[error("execution backend failed: {0}")]
    Backend(String),
    /// The launch was accepted and the workload ran, then ended in failure.
    /// Distinct from `Backend` so a caller never reads "the guest's process
    /// exited non-zero" as "the runtime refused the plan", or the reverse.
    #[error("the workload ran and failed: {0}")]
    RunFailed(String),
    /// The run was stopped because it reached its wall-clock ceiling. Not the
    /// workload failing: a service runs until stopped, and the ceiling is
    /// cloister's default, not the workload's (ley-line-open-e6b1bb asks LLO
    /// for "no ceiling" for services). Kept distinct so a supervisor never
    /// reports the deadline as a crash (cloister-991e65).
    #[error("the run reached its wall-clock ceiling and was stopped (not a workload failure; ley-line-open-e6b1bb): {0}")]
    WallClockExceeded(String),
}

/// `cloister-host-runtime run`'s exit status when a run is stopped at its
/// wall-clock ceiling — 124, the status `timeout(1)` uses for the same event,
/// so a supervisor can tell it from a workload failure (1) without parsing
/// text. `cloister cluster up` reads it.
pub const EXIT_WALL_CLOCK: i32 = 124;
