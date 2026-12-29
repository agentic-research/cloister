use cloister_host_runtime::{
    Artifact, Backend, Confinement, EnvVar, ExecutionMode, FsAllowEntry, HostRuntime, LaunchPlan,
    RuntimeError,
};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

#[derive(Default)]
struct SpyBackend {
    calls: AtomicUsize,
}

impl Backend for SpyBackend {
    fn launch(&self, _plan: &LaunchPlan) -> Result<(), RuntimeError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

fn plan(mode: ExecutionMode) -> LaunchPlan {
    LaunchPlan {
        schema: "cloister/host-runtime/v1".into(),
        bundle: "mache".into(),
        mode,
        artifact: Artifact {
            image: "ghcr.io/agentic-research/mache".into(),
            digest: format!("sha256:{}", "a".repeat(64)),
            entrypoint: "/usr/bin/mache".into(),
            args: vec!["serve".into()],
        },
        confinement: Confinement::default(),
        workspace: "/workspace".into(),
        control_socket: "/run/cloister/host.sock".into(),
        environment: Vec::new(),
        workspace_access: String::new(),
        connections: Vec::new(),
        limits: Default::default(),
    }
}

#[test]
fn microvm_never_falls_back_to_the_process_backend() {
    let process = Arc::new(SpyBackend::default());
    let runtime = HostRuntime::new(Some(process.clone()), None);

    let err = runtime.launch(&plan(ExecutionMode::Microvm)).unwrap_err();
    assert!(matches!(
        err,
        RuntimeError::BackendUnavailable(ExecutionMode::Microvm)
    ));
    assert_eq!(process.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn process_mode_selects_only_the_process_backend() {
    let process = Arc::new(SpyBackend::default());
    let microvm = Arc::new(SpyBackend::default());
    let runtime = HostRuntime::new(Some(process.clone()), Some(microvm.clone()));

    runtime.launch(&plan(ExecutionMode::Process)).unwrap();
    assert_eq!(process.calls.load(Ordering::SeqCst), 1);
    assert_eq!(microvm.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn launch_plan_rejects_mutable_microvm_artifacts() {
    let mut plan = plan(ExecutionMode::Microvm);
    plan.artifact.digest.clear();
    let err = plan.validate().unwrap_err();
    assert!(err.to_string().contains("immutable sha256 digest"));
}

#[test]
fn launch_plan_rejects_relative_workspace_paths() {
    let mut plan = plan(ExecutionMode::Microvm);
    plan.workspace = "relative".into();
    let err = plan.validate().unwrap_err();
    assert!(err.to_string().contains("workspace"));
}

#[test]
fn launch_plan_rejects_non_canonical_paths_instead_of_normalizing_policy() {
    let mut ambiguous_workspace = plan(ExecutionMode::Microvm);
    ambiguous_workspace.workspace = "/workspace/../secret".into();
    let err = ambiguous_workspace.validate().unwrap_err();
    assert!(err.to_string().contains("canonical"), "{err}");

    let mut ambiguous_guest_path = plan(ExecutionMode::Microvm);
    ambiguous_guest_path.artifact.entrypoint = "/usr/bin/../bin/mache".into();
    let err = ambiguous_guest_path.validate().unwrap_err();
    assert!(err.to_string().contains("canonical"), "{err}");
}

/// The table the CLI's path rule is held to (`cli/lib/canonical-path.mjs`), so
/// the plan the CLI writes and the plan this runtime reads are read by one
/// rule: a workspace is a canonical absolute path. An fs grant, which no plan
/// of the CLI's holds, is a canonical prefix.
#[test]
fn launch_plan_reads_each_path_by_the_table_the_cli_reads_it_by() {
    let table: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../test/fixtures/canonical-paths.json"
        ))
        .unwrap(),
    )
    .unwrap();
    let cases = table["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let path = case["path"].as_str().unwrap();
        let mut workspace = plan(ExecutionMode::Process);
        workspace.workspace = path.into();
        assert_eq!(
            workspace.validate().is_ok(),
            case["absolute"].as_bool().unwrap(),
            "workspace {path:?}"
        );
        let mut prefix = plan(ExecutionMode::Process);
        prefix.confinement.fs.allow = vec![FsAllowEntry {
            path: path.into(),
            mode: String::new(),
        }];
        assert_eq!(
            prefix.validate().is_ok(),
            case["prefix"].as_bool().unwrap(),
            "fs.allow {path:?}"
        );
    }
}

#[test]
fn launch_plan_json_uses_manifest_compatible_camel_case_fields() {
    let mut plan = plan(ExecutionMode::Microvm);
    plan.confinement.credential_source = "vault".into();
    plan.confinement.network.allow_hosts = vec!["api.openai.com".into()];

    let json = serde_json::to_value(plan).unwrap();
    assert_eq!(json["controlSocket"], "/run/cloister/host.sock");
    assert_eq!(json["confinement"]["credentialSource"], "vault");
    assert_eq!(
        json["confinement"]["network"]["allowHosts"][0],
        "api.openai.com"
    );
    assert!(json.get("control_socket").is_none());
}

fn var(name: &str, value: &str) -> EnvVar {
    EnvVar {
        name: name.into(),
        value: value.into(),
    }
}

#[test]
fn validate_refuses_a_malformed_environment_by_name_and_never_value() {
    let secret = "s3cret-value";
    let cases: Vec<(&str, Vec<EnvVar>, &str)> = vec![
        ("empty name", vec![var("", secret)], "must not be empty"),
        ("name with =", vec![var("A=B", secret)], "A=B"),
        ("NUL in name", vec![var("A\0B", secret)], "NUL"),
        (
            "NUL in value",
            vec![var("GOOD", &format!("{secret}\0x"))],
            "GOOD",
        ),
        (
            "duplicate name",
            vec![var("DUP", secret), var("DUP", "b")],
            "declared twice",
        ),
    ];
    for (label, environment, expect) in cases {
        let mut p = plan(ExecutionMode::Microvm);
        p.environment = environment;
        let err = p.validate().expect_err(label);
        assert!(matches!(err, RuntimeError::InvalidPlan(_)), "{label}");
        let text = err.to_string();
        assert!(text.contains(expect), "{label}: {text}");
        assert!(!text.contains(secret), "{label}: leaked the value: {text}");
    }
    let mut ok = plan(ExecutionMode::Microvm);
    ok.environment = vec![var("A", "1"), var("B", "")];
    ok.validate().expect("a sound environment validates");
}

// ── connections (cloister/connections/v1): feature-independent refusals ────

fn conn_plan(grant_mode: Option<&str>) -> LaunchPlan {
    let mut p = plan(ExecutionMode::Microvm);
    if let Some(mode) = grant_mode {
        p.confinement.unix_socket.allow = vec![cloister_host_runtime::UnixSocketAllowEntry {
            path: "/run/cloister/orders.sock".into(),
            mode: mode.into(),
            guest_port: None,
        }];
    }
    p.connections = vec![cloister_host_runtime::PlanConnection {
        name: "orders-db".into(),
        app_protocol: "art.tcp".into(),
        endpoint: cloister_host_runtime::PlanEndpoint {
            unix: "/run/cloister/orders.sock".into(),
        },
        target: cloister_host_runtime::PlanTarget {
            tcp: cloister_host_runtime::PlanTcpTarget {
                host: "127.0.0.1".into(),
                port: 30306,
            },
        },
    }];
    p
}

fn refusal(p: &LaunchPlan) -> String {
    p.validate().unwrap_err().to_string()
}

#[test]
fn a_connection_with_a_connect_grant_validates() {
    conn_plan(Some("")).validate().unwrap();
}

#[test]
fn a_connect_grant_without_a_connection_is_a_legal_peer_channel() {
    let mut p = conn_plan(Some(""));
    p.connections.clear();
    p.validate().unwrap();
}

#[test]
fn a_connection_without_a_connect_grant_is_refused_by_name() {
    let message = refusal(&conn_plan(None));
    assert!(message.contains("orders-db"), "{message}");
    assert!(
        message.contains(
            "/run/cloister/orders.sock has no connect grant in confinement.unixSocket.allow"
        ),
        "{message}"
    );
}

#[test]
fn a_bridged_endpoint_must_not_be_bind_granted() {
    for mode in ["bind", "connect-bind"] {
        let message = refusal(&conn_plan(Some(mode)));
        assert!(message.contains("orders-db"), "{mode}: {message}");
    }
}

#[test]
fn an_unknown_app_protocol_is_refused_by_name() {
    let mut p = conn_plan(Some(""));
    p.connections[0].app_protocol = "art.udp".into();
    let message = refusal(&p);
    assert!(
        message.contains("orders-db") && message.contains("art.tcp"),
        "{message}"
    );
}

#[test]
fn an_out_of_range_port_is_refused_by_name() {
    for port in [0u32, 65536, 1_000_000] {
        let mut p = conn_plan(Some(""));
        p.connections[0].target.tcp.port = port;
        let message = refusal(&p);
        assert!(
            message.contains("orders-db") && message.contains("1-65535"),
            "{port}: {message}"
        );
    }
}
