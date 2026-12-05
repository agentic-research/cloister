// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0088 / ADR-0084 §5: a launch plan carries a bundle's declared limits, and
// the host runtime copies them into LLO's ResourceLimits. A declared limit is
// asked for whatever the tier enforces, so LLO refuses by name what a tier
// cannot apply, and never rounds.

#![cfg(feature = "llo-execution")]

use cloister_host_runtime::execution::{default_limits, plan_limits};
use cloister_host_runtime::{LaunchPlan, PlanLimits};
use leyline_runtime::EnforcedCeilings;

const MIB: u64 = 1024 * 1024;

#[test]
fn a_declared_limit_is_asked_for_where_the_tier_cannot_enforce_it() {
    let native = EnforcedCeilings::wall_clock_only();
    let declared = PlanLimits {
        memory_bytes: 512 * MIB,
        ..Default::default()
    };
    let limits = plan_limits(&declared, &native);
    assert_eq!(limits.memory.limit, 512 * MIB);
    let refused = native
        .check(&limits)
        .expect_err("no mechanism applies a memory ceiling");
    assert!(refused.to_string().contains("memory.limit"), "{refused}");
    // With nothing declared, nothing is asked for that the tier cannot apply.
    native
        .check(&plan_limits(&PlanLimits::default(), &native))
        .expect("the defaults are asked for only where enforced");
}

#[test]
fn a_limit_the_hypervisor_cannot_size_is_refused_not_rounded() {
    let hypervisor = EnforcedCeilings::hypervisor_backed();
    let half_a_vcpu = PlanLimits {
        cpu_quota_us: 50_000,
        cpu_period_us: 100_000,
        ..Default::default()
    };
    let refused = hypervisor
        .check(&plan_limits(&half_a_vcpu, &hypervisor))
        .expect_err("libkrun sizes whole vCPUs");
    assert!(refused.to_string().contains("whole vCPUs"), "{refused}");
    let not_whole_mib = PlanLimits {
        memory_bytes: 500_000_000,
        ..Default::default()
    };
    let refused = hypervisor
        .check(&plan_limits(&not_whole_mib, &hypervisor))
        .expect_err("libkrun sizes whole MiB");
    assert!(refused.to_string().contains("whole MiB"), "{refused}");
}

#[test]
fn the_plan_s_numbers_are_copied_not_recomputed() {
    // `runtime plan` writes cgroup v2's default period; the host runtime still
    // copies the period the plan carries, as it copies every number.
    let hypervisor = EnforcedCeilings::hypervisor_backed();
    let declared = PlanLimits {
        memory_bytes: 3 * MIB,
        cpu_quota_us: 100_000,
        cpu_period_us: 50_000,
    };
    let limits = plan_limits(&declared, &hypervisor);
    assert_eq!(
        (limits.memory.limit, limits.cpu.quota, limits.cpu.period),
        (3 * MIB, 100_000, 50_000)
    );
    hypervisor
        .check(&limits)
        .expect("two whole vCPUs and whole MiB");
}

#[test]
fn an_undeclared_dimension_keeps_the_default() {
    let hypervisor = EnforcedCeilings::hypervisor_backed();
    let memory_only = PlanLimits {
        memory_bytes: 256 * MIB,
        ..Default::default()
    };
    let limits = plan_limits(&memory_only, &hypervisor);
    let defaults = default_limits(&hypervisor);
    assert_eq!(limits.memory.limit, 256 * MIB);
    assert_eq!(limits.cpu, defaults.cpu);
    assert_eq!(limits.wall_time_ms, defaults.wall_time_ms);
}

#[test]
fn the_plan_field_is_absent_when_nothing_is_declared_and_closed_to_other_keys() {
    // orders declares no limits (cli/test/cluster/declared-connections.test.mjs).
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../test/fixtures/runtime-plan/orders.plan.json");
    let plan: LaunchPlan = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert!(plan.limits.is_empty());
    let written = serde_json::to_value(&plan).unwrap();
    assert!(written.get("limits").is_none(), "{written}");
    let parsed: PlanLimits =
        serde_json::from_str(r#"{"memoryBytes":1048576,"cpuQuotaUs":100000,"cpuPeriodUs":100000}"#)
            .unwrap();
    assert_eq!(parsed.memory_bytes, MIB);
    assert!(serde_json::from_str::<PlanLimits>(r#"{"cpuMillis":500}"#).is_err());
}
