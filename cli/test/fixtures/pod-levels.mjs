// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pods that ask for something of the node they run on, or of what holds them
// there, and which of them Kubernetes' level `baseline` refuses, by its release
// 1.37: what the API server of kind 0.33.0 answered of each on 2026-12-31, given
// to `kubectl create --dry-run=server` in a namespace labelled as those that
// `cluster k8s` writes. Beside that, what `cluster k8s` says of a workload whose
// pods are so.
//
// The level says nothing of a pod's priority. `KEPT_OUT` are the pods that the quota
// `cluster k8s` writes beside it keeps out of such a namespace, which the same API
// server refused by that on 2027-01-01.
//
// cli/test/cluster/k8s-privileges.test.mjs holds `cluster k8s` to this, and
// dev/pod-levels.mjs asks the cluster CI makes again.

import { held } from "./kubernetes-cluster.mjs";

const app = (context = {}, more = {}, name = "app") => ({ name, image: "example.com/app:1", securityContext: { ...held(), ...context }, ...more });
/** A pod with these fields, whose container says that it keeps nothing. */
const pod = (fields, metadata = {}) => ({ metadata, spec: { containers: [app()], ...fields } });
/** A pod whose container says this of itself besides, and has these fields. */
const container = (context, more) => ({ metadata: {}, spec: { containers: [app(context, more)] } });
const volume = (source) => pod({ volumes: [{ name: "data", ...source }] });
const adding = (...add) => container({ capabilities: { add, drop: ["ALL"] } });
const sysctl = (name) => pod({ securityContext: { sysctls: [{ name, value: "1" }] } });
const selinux = (options) => container({ seLinuxOptions: options });
const byAnnotation = (profile) => pod({}, { annotations: { "container.apparmor.security.beta.kubernetes.io/app": profile } });
const calling = (host, over = "httpGet") => ({ [over]: { port: 8080, host } });
// Kubernetes takes no container that is privileged and may gain no rights.
const PRIVILEGED = { privileged: true, allowPrivilegeEscalation: undefined };

/** What `cluster k8s` says of a container in such a pod: that it `asks` for `what`, by a field with `value`. */
const asks = (what, field, value, name = "app") => `container "${name}" asks for ${what} (${field} ${JSON.stringify(value)})`;
const EVERY_RIGHT = (name) => [asks("every right of root's over its node", "securityContext.privileged", true, name), `container "${name}" may gain rights (allowPrivilegeEscalation)`];
const NODE_CALLS = (field, host) => asks("a call that its node makes", `${field}.host`, host);
const NO_LIST = 'that Kubernetes\' level "baseline" admits for no pod';

/**
 * A pod that the level takes, or refuses, by what the pod is; what `cluster k8s`
 * says of it, after the workload's name; and whether that is all, or `null` where
 * another check of its refuses the pod first (a port on the node, ADR-0070 §3).
 */
const taken = (what, asked, ...said) => ({ what, pod: asked, refused: false, said });
const refused = (what, asked, ...said) => ({ what, pod: asked, refused: true, said });

/** @type {Array<{what: string, pod: {metadata: object, spec: object}, refused: boolean, said: string[] | null}>} */
export const PODS = [
  taken("nothing", pod({})),
  refused("its node's network", pod({ hostNetwork: true }), "asks for its node's network (hostNetwork true)"),
  refused("its node's processes", pod({ hostPID: true }), "asks for its node's processes (hostPID true)"),
  refused("its node's shared memory", pod({ hostIPC: true }), "asks for its node's shared memory (hostIPC true)"),
  { ...refused("a port on its node", container({}, { ports: [{ containerPort: 8080, hostPort: 8080 }] })), said: null },

  refused("a directory of its node's", volume({ hostPath: { path: "/srv" } }), 'asks for its node\'s files (volume "data", hostPath "/srv")'),
  taken("a volume by a claim", volume({ persistentVolumeClaim: { claimName: "data" } })),
  taken("a volume over the network", volume({ nfs: { server: "192.0.2.1", path: "/srv" } }), 'asks for a volume that Kubernetes\' level "restricted" admits for no pod (volume "data", nfs)'),
  taken("an image as a volume", volume({ image: { reference: "example.com/data:1" } })),

  refused("to be privileged", container(PRIVILEGED), ...EVERY_RIGHT("app")),
  refused("an init container that is privileged", pod({ initContainers: [app(PRIVILEGED, {}, "init")] }), ...EVERY_RIGHT("init")),
  // Its release 1.35 is the first to take this one, of a pod in a user namespace of its own. The API refuses it of any other pod.
  taken("what its runtime masks in /proc", { metadata: {}, spec: { hostUsers: false, containers: [app({ procMount: "Unmasked" })] } },
    asks("what its runtime masks in /proc", "securityContext.procMount", "Unmasked")),
  ...["AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "MKNOD", "NET_BIND_SERVICE", "SETFCAP", "SETGID", "SETPCAP", "SETUID", "SYS_CHROOT"]
    .map((right) => taken(`the right ${right}`, adding(right), `container "app" adds ${right} (capabilities.add)`)),
  ...["ALL", "NET_ADMIN", "NET_RAW", "SYS_PTRACE", "net_bind_service", "CAP_CHOWN"]
    .map((right) => refused(`the right ${right}`, adding(right), `container "app" adds ${right} (capabilities.add)`)),
  refused("a right that it drops too", container({ capabilities: { add: ["NET_ADMIN"], drop: ["ALL", "NET_ADMIN"] } }), 'container "app" adds NET_ADMIN (capabilities.add)'),

  refused("no filter on a pod's system calls", pod({ securityContext: { seccompProfile: { type: "Unconfined" } } }),
    'asks for system calls that nothing filters (securityContext.seccompProfile.type "Unconfined")'),
  refused("no filter on a container's", container({ seccompProfile: { type: "Unconfined" } }),
    asks("system calls that nothing filters", "securityContext.seccompProfile.type", "Unconfined"), 'container "app" has no filter on its system calls (seccompProfile)'),
  taken("a filter that its node keeps", container({ seccompProfile: { type: "Localhost", localhostProfile: "mine.json" } })),
  refused("no AppArmor profile for a pod", pod({ securityContext: { appArmorProfile: { type: "Unconfined" } } }),
    'asks for no AppArmor profile (securityContext.appArmorProfile.type "Unconfined")'),
  refused("none for a container", container({ appArmorProfile: { type: "Unconfined" } }), asks("no AppArmor profile", "securityContext.appArmorProfile.type", "Unconfined")),
  refused("none, by annotation", byAnnotation("unconfined"), 'asks for no AppArmor profile (annotation container.apparmor.security.beta.kubernetes.io/app "unconfined")'),
  taken("a profile that its node keeps", container({ appArmorProfile: { type: "Localhost", localhostProfile: "mine" } })),
  taken("one, by annotation", byAnnotation("localhost/mine")),
  ...["container_t", "container_init_t", "container_kvm_t", "container_engine_t"].map((type) => taken(`the SELinux type ${type}`, selinux({ type }))),
  ...["spc_t", "container_logreader_t"].map((type) => refused(`the SELinux type ${type}`, selinux({ type }), asks(`an SELinux type ${NO_LIST}`, "securityContext.seLinuxOptions.type", type))),
  refused("an SELinux type for a pod", pod({ securityContext: { seLinuxOptions: { type: "spc_t" } } }), `asks for an SELinux type ${NO_LIST} (securityContext.seLinuxOptions.type "spc_t")`),
  refused("an SELinux user", selinux({ user: "system_u" }), asks("an SELinux user of its own", "securityContext.seLinuxOptions.user", "system_u")),
  refused("an SELinux role", selinux({ role: "system_r" }), asks("an SELinux role of its own", "securityContext.seLinuxOptions.role", "system_r")),
  taken("an SELinux level", selinux({ level: "s0:c1,c2" })),
  refused("a place among its node's processes",
    { metadata: {}, spec: { hostNetwork: true, securityContext: { windowsOptions: { hostProcess: true, runAsUserName: "NT AUTHORITY\\SYSTEM" } }, containers: [app()].map(({ securityContext: _, ...rest }) => rest) } },
    "asks for its node's network (hostNetwork true)", "asks for a place among its node's processes (securityContext.windowsOptions.hostProcess true)",
    'container "app" drops none of the rights its runtime gives (capabilities.drop), may gain rights (allowPrivilegeEscalation) and has no filter on its system calls (seccompProfile)'),

  ...[
    "kernel.shm_rmid_forced", "net.ipv4.ip_local_port_range", "net.ipv4.ip_local_reserved_ports", "net.ipv4.ip_unprivileged_port_start", "net.ipv4.ping_group_range",
    "net.ipv4.tcp_fin_timeout", "net.ipv4.tcp_keepalive_intvl", "net.ipv4.tcp_keepalive_probes", "net.ipv4.tcp_keepalive_time", "net.ipv4.tcp_notsent_lowat",
    "net.ipv4.tcp_rmem", "net.ipv4.tcp_slow_start_after_idle", "net.ipv4.tcp_syncookies", "net.ipv4.tcp_wmem",
  ].map((name) => taken(`the kernel setting ${name}`, sysctl(name))),
  ...["kernel.msgmax", "kernel/shm_rmid_forced", "net.core.somaxconn", "net.ipv4.tcp_congestion_control", "vm.overcommit_memory"]
    .map((name) => refused(`the kernel setting ${name}`, sysctl(name), `asks for a kernel setting ${NO_LIST} (sysctl "${name}")`)),

  ...["192.0.2.1", "127.0.0.1", "::1", "localhost"]
    .map((host) => refused(`a probe of ${host}`, container({}, { livenessProbe: calling(host) }), NODE_CALLS("livenessProbe.httpGet", host))),
  refused("a probe of a host over TCP", container({}, { readinessProbe: calling("192.0.2.1", "tcpSocket") }), NODE_CALLS("readinessProbe.tcpSocket", "192.0.2.1")),
  refused("a probe of a host at the start", container({}, { startupProbe: calling("192.0.2.1") }), NODE_CALLS("startupProbe.httpGet", "192.0.2.1")),
  refused("a call of a host as it starts", container({}, { lifecycle: { postStart: calling("192.0.2.1") } }), NODE_CALLS("lifecycle.postStart.httpGet", "192.0.2.1")),
  refused("one of a host over TCP as it stops", container({}, { lifecycle: { preStop: calling("192.0.2.1", "tcpSocket") } }), NODE_CALLS("lifecycle.preStop.tcpSocket", "192.0.2.1")),
  taken("a probe of itself", container({}, { livenessProbe: calling("") })),
  taken("a call of itself as it stops", container({}, { lifecycle: { preStop: { httpGet: { port: 8080 } } } })),
];

/** @type {Array<{what: string, pod: {metadata: object, spec: object}, said: string[]}>} */
export const KEPT_OUT = ["system-cluster-critical", "system-node-critical"].map((priorityClassName) => ({
  what: `the priority ${priorityClassName}`,
  pod: pod({ priorityClassName }),
  said: [`asks for a place that the cluster keeps for its own pods (priorityClassName "${priorityClassName}")`],
}));
