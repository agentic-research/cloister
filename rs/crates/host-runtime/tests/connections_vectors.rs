#![cfg(feature = "llo-execution")]
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cloister's own plan-to-document path must reproduce LLO's vendored
// cloister/connections/v1 vectors byte for byte (test/fixtures/llo-connections-v1).

use cloister_host_runtime::execution::connections_document;
use cloister_host_runtime::{
    Artifact, Confinement, ExecutionMode, LaunchPlan, PlanConnection, PlanEndpoint, PlanTarget,
    PlanTcpTarget, UnixSocketAllowEntry,
};
use serde_json::Value;

const DIR: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../test/fixtures/llo-connections-v1/"
);

fn read(rel: &str) -> String {
    std::fs::read_to_string(format!("{DIR}{rel}")).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

fn plan_for(connections: Vec<PlanConnection>) -> LaunchPlan {
    LaunchPlan {
        schema: "cloister/host-runtime/v1".into(),
        bundle: "vectors".into(),
        mode: ExecutionMode::Microvm,
        artifact: Artifact {
            image: "ghcr.io/example/vectors".into(),
            digest: format!("sha256:{}", "a".repeat(64)),
            entrypoint: "/bin/agent".into(),
            args: Vec::new(),
        },
        confinement: Confinement::default(),
        workspace: "/tmp/workspace".into(),
        control_socket: "/tmp/control.sock".into(),
        environment: Vec::new(),
        workspace_access: String::new(),
        connections,
        limits: Default::default(),
    }
}

fn plan_from_document(canonical: &str) -> LaunchPlan {
    let doc: Value = serde_json::from_str(canonical).expect("canonical text is JSON");
    let mut connections = Vec::new();
    for c in doc["connections"].as_array().expect("connections array") {
        connections.push(PlanConnection {
            name: c["name"].as_str().unwrap().into(),
            app_protocol: c["appProtocol"].as_str().unwrap().into(),
            endpoint: PlanEndpoint {
                unix: c["endpoint"]["unix"].as_str().unwrap().into(),
            },
            target: PlanTarget {
                tcp: PlanTcpTarget {
                    host: c["target"]["tcp"]["host"].as_str().unwrap().into(),
                    port: c["target"]["tcp"]["port"].as_u64().unwrap() as u32,
                },
            },
        });
    }
    plan_for(connections)
}

fn digest_of(value: &Value) -> String {
    match value {
        Value::String(s) => s.trim_start_matches("blake3-256:").to_string(),
        Value::Object(o) => o["value"].as_str().unwrap().to_string(),
        other => panic!("unexpected digest shape {other}"),
    }
}

#[test]
fn every_accepted_case_reproduces_llos_bytes_and_digest() {
    let cases: Value = serde_json::from_str(&read("test-vectors/connections-cases.json")).unwrap();
    let mut accepted = 0;
    for case in cases["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let canonical = case["canonical"].as_str().unwrap();
        let mut plan = plan_from_document(canonical);
        // The plan's own rule: every endpoint needs a connect grant.
        plan.confinement.unix_socket.allow = plan
            .connections
            .iter()
            .map(|c| UnixSocketAllowEntry {
                path: c.endpoint.unix.clone(),
                mode: String::new(),
                guest_port: None,
            })
            .collect();
        let document = connections_document(&plan)
            .unwrap_or_else(|e| panic!("{name}: {e}"))
            .expect("case has connections");
        assert_eq!(
            String::from_utf8(document.canonical_bytes()).unwrap(),
            canonical,
            "{name}: canonical bytes"
        );
        assert_eq!(
            document.digest_hex(),
            digest_of(&case["connectionsDigest"]),
            "{name}: digest"
        );
        accepted += 1;
    }
    assert!(accepted >= 12, "only {accepted} accepted cases ran");
}

#[test]
fn the_pinned_documents_hash_to_their_pins() {
    let pins = read("CONNECTIONS_DIGESTS.blake3");
    let mut seen = 0;
    for line in pins
        .lines()
        .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
    {
        let (hex, path) = line.split_once("  ").expect("<hex>  <path>");
        let text = read(path);
        let plan = plan_from_document(&text);
        let mut plan = plan;
        plan.confinement.unix_socket.allow = plan
            .connections
            .iter()
            .map(|c| UnixSocketAllowEntry {
                path: c.endpoint.unix.clone(),
                mode: String::new(),
                guest_port: None,
            })
            .collect();
        let document = connections_document(&plan).unwrap().unwrap();
        assert_eq!(document.digest_hex(), hex, "{path}");
        seen += 1;
    }
    assert_eq!(seen, 2, "expected the canonical and multi pins");
}
