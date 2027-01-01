// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-state.mjs — the state of a bundle that is placed
// `kubernetes` (ADR-0078 §4).
//
// A bundle that declares `state` is given it at STATE_PATH, by a claim of that name
// (PersistentVolumeClaim) in its own namespace. `cluster lower` writes the claim and
// what mounts it (`loweredState`), and `cluster k8s` holds a manifest that exists to
// the same (`heldState`).
//
// Two programs that write one store at once corrupt it, so one pod at a time has the
// claim. By the access mode ReadWriteOncePod the cluster holds that itself, whoever
// makes a pod. By another mode two pods may have it, and then what makes the bundle's
// pods has to make each once the last is gone. A StatefulSet does, and so does a Job
// whose podReplacementPolicy is Failed. A Deployment does not wait for that.

import { posix } from "node:path";

import { ownMember } from "../../../src/wire/json-object.ts";
import { documentText, yamlNode } from "../yaml-text.mjs";
import { isObject } from "./manifest-objects.mjs";
import { ownContainer } from "./manifest-starts.mjs";
import { STATE_PATH, stateName } from "./state.mjs";

const CLAIM = Object.freeze({ group: "", kind: "PersistentVolumeClaim" });
const DEPLOYMENT = Object.freeze({ group: "apps", kind: "Deployment" });
const JOB = Object.freeze({ group: "batch", kind: "Job" });
const POD = Object.freeze({ group: "", kind: "Pod" });
const STATEFUL_SET = Object.freeze({ group: "apps", kind: "StatefulSet" });

const list = (value) => (Array.isArray(value) ? value : []);
const quoted = (value) => JSON.stringify(value);
/** What `value` holds by the first of `names`, what that holds by the next, and so on. */
const within = (value, ...names) => names.reduce((held, name) => ownMember(held, name), value);

/** The access mode by which a cluster lets one pod at a time have a claim. */
const ONE_POD = "ReadWriteOncePod";

/**
 * How much a lowered claim asks for. A claim has to say, and how much a bundle keeps
 * differs by environment, so its operator writes that in the manifest, which has a
 * field for it (ADR-0070 §2).
 */
const CLAIMED = "1Gi";

/**
 * The group that the pod of a bundle with state is in. A new disk's root directory is
 * root's, where no other user may write, and the kubelet gives it to this group. Each
 * process of the pod is in the group, whatever user its image names, so any number does.
 */
const GROUP = 65532;

/** What a lowered pod calls the volume that holds its state. */
const VOLUME = "state";

/**
 * What `cluster lower` writes for a bundle's state: the claim, the fields of the
 * Deployment that runs its pod, of that pod and of its container, and what the
 * manifest's header says of them. All of it is empty for a bundle that declares none.
 *
 * It is a Deployment, as it is for a bundle with no state: one that comes to declare
 * state is then given it in place, where a workload of another kind would run beside
 * the one it replaces. `Recreate` ends the pod before the next one is made, which
 * would otherwise wait for the claim for good.
 *
 * The kubelet gives the volume to the pod's group once, while its root directory is
 * not that group's (`OnRootMismatch`). By its default it does so to every file at each
 * start, and opens to the group what a program keeps to itself.
 *
 * @param {object} bundle
 * @param {{namespace: string, labels?: object}} metadata the claim's, but for its name
 */
export function loweredState(bundle, metadata) {
  const name = stateName(bundle);
  if (name === "") return { objects: [], deployment: {}, pod: {}, container: {}, lines: [] };
  return {
    objects: [{
      apiVersion: "v1",
      kind: CLAIM.kind,
      metadata: { name, ...metadata },
      spec: { accessModes: [ONE_POD], resources: { requests: { storage: CLAIMED } } },
    }],
    deployment: { strategy: { type: "Recreate" } },
    pod: {
      securityContext: { fsGroup: GROUP, fsGroupChangePolicy: "OnRootMismatch" },
      volumes: [{ name: VOLUME, persistentVolumeClaim: { claimName: name } }],
    },
    container: { volumeMounts: [{ name: VOLUME, mountPath: STATE_PATH }] },
    lines: [
      `Its state is claim "${name}", which its container has at ${STATE_PATH}. One pod at a time has it`,
      `(${ONE_POD}), so each ends before the next starts. It begins empty.`,
      "",
      `The claim asks for ${CLAIMED}: write how much this environment needs before you apply it. It can`,
      "ask for more later where its storage class allows that, and never for less. Deleting it, or",
      "this namespace, deletes what it keeps where that class says so (reclaimPolicy: Delete).",
      "",
    ],
  };
}

/**
 * What `container` of `pod` has at STATE_PATH, in words (`has`): the name of the
 * claim, where it is one (`claim`), whether its StatefulSet makes that for the pod
 * (`own`), and whether it may not write there (`readOnly`).
 */
function atStatePath({ object, spec }, container) {
  const mount = list(container.spec.volumeMounts).find((one) => posix.resolve("/", String(ownMember(one, "mountPath"))) === STATE_PATH);
  if (mount === undefined) return { has: "nothing" };
  const volume = ownMember(mount, "name");
  // A set's own claim is mounted by the name of its template, before a volume of that name.
  const templates = isObject(object, STATEFUL_SET) ? list(ownMember(object.spec, "volumeClaimTemplates")) : [];
  const own = templates.some((one) => within(one, "metadata", "name") === volume);
  const source = ownMember(list(spec.volumes).find((one) => ownMember(one, "name") === volume), "persistentVolumeClaim");
  const claim = own ? `${volume}-${object.metadata?.name}-${within(object.spec, "ordinals", "start") ?? 0}` : ownMember(source, "claimName");
  return {
    has: claim === undefined ? `volume ${quoted(volume)}, which is no claim,` : `claim ${quoted(claim)}`,
    claim, own, readOnly: [mount, source].some((one) => ownMember(one, "readOnly") === true),
  };
}

/** Whether `object` has one pod at most, and makes the next only once the last is gone. */
function hasOnePod(object) {
  const given = (field) => ownMember(object.spec, field);
  return isObject(object, POD) || (isObject(object, STATEFUL_SET) && (given("replicas") ?? 1) <= 1) ||
    (isObject(object, JOB) && given("podReplacementPolicy") === "Failed" && (given("parallelism") ?? 1) <= 1);
}

/**
 * Whether a Deployment of one pod ends it before the next one is ready. It does by
 * `Recreate`, and by a rolling update that makes no pod beyond those it is to have, or
 * that lets one be away. A percentage of one pod that is to be away is rounded down.
 */
function endsFirst({ strategy }) {
  const { maxSurge, maxUnavailable } = ownMember(strategy, "rollingUpdate") ?? {};
  return ownMember(strategy, "type") === "Recreate" || [0, "0%"].includes(maxSurge) || maxUnavailable >= 1 || maxUnavailable === "100%";
}

/** `value` as YAML, each of its lines indented. */
const block = (value) => documentText([], yamlNode(value)).trimEnd().replace(/^/gm, "  ");

/**
 * What a bundle's manifest says of the state it declares, held to ADR-0078 §4: its
 * container has the claim of that name at STATE_PATH, and one pod at a time has the
 * claim. Nothing is found for a bundle that declares none: what a manifest adds is its
 * operator's. Nor where its manifest does not say which container is the bundle, which
 * `heldStart` says.
 *
 * @param {object} bundle a bundle of the parsed cluster.toml, placed "kubernetes" in `env`
 * @param {object} read
 * @param {string} read.env
 * @param {Parameters<typeof import("./manifest-starts.mjs").heldStart>[1]["pods"]} read.pods what its files run
 * @param {Array<{objects: Array<object>}>} read.files its files
 * @returns {{differs: Array<{objects: Array<object>, said: string, instead: string[]}>,
 *            notes: Array<{kind: "unknown", text: string, more: string}>}} `differs` is
 *   what is refused, by the file it is in, with what to write
 */
export function heldState(bundle, { env, pods, files }) {
  const differs = [];
  const notes = [];
  const state = stateName(bundle);
  const { pod, container } = state === "" ? {} : ownContainer(bundle, env, pods);
  if (container === undefined) return { differs, notes };
  const differ = (objects, said, ...instead) => differs.push({ objects, said, instead });

  const { object, objects, workload } = pod;
  const its = `${workload} container ${quoted(container.name)}`;
  const { has, claim, own, readOnly } = atStatePath(pod, container);
  const lowered = loweredState(bundle, { namespace: bundle.name });
  const found = files.flatMap((file) => file.objects.filter((o) => isObject(o, CLAIM) && o.metadata?.name === state).map((o) => ({ file, modes: list(ownMember(o.spec, "accessModes")) })));
  if (claim !== state) {
    differ(
      objects, `${its} has ${has} at ${STATE_PATH}, and ${quoted(bundle.name)} declares state ${quoted(state)}`,
      `In the pod of ${workload} write:\n${block(lowered.pod)}`, `In its container ${quoted(container.name)}:\n${block(lowered.container)}`,
      ...(found.length > 0 ? [] : [`And the claim beside it, with how much this environment needs:\n${block(lowered.objects[0])}`]),
    );
  } else if (readOnly) {
    differ(objects, `${its} has its state at ${STATE_PATH} read-only`, `Take readOnly: true out of that volume and its mount, in ${workload}.`);
  }
  if (isObject(object, DEPLOYMENT) && !endsFirst(object.spec)) {
    differ(objects, `${workload} starts its next pod before it ends the last, which has the claim`, `In the spec of ${workload} write:\n${block(lowered.deployment)}`);
  }
  if (own || hasOnePod(object)) return { differs, notes };
  for (const { file, modes } of found.filter((one) => !one.modes.includes(ONE_POD))) {
    differ(
      file.objects, `claim ${quoted(state)} has accessModes [${modes.join(", ")}], by which two pods may have it at once, and ${workload} may run two`,
      `Write accessModes: [${ONE_POD}] in claim ${quoted(state)}. One that is on the cluster keeps the mode it was made with. For that one, have a StatefulSet of ` +
        "one replica run the pod, or a Job with podReplacementPolicy: Failed: each makes its next pod once the last is gone. " +
        `Delete ${workload} before you apply what replaces it, since both would run.`,
    );
  }
  if (found.length === 0 && claim === state) {
    notes.push({
      kind: "unknown",
      text: `${quoted(bundle.name)}: claim ${quoted(state)}, its state, is in none of its files, so whether one pod at a time has it is not read`,
      more: "write the claim in its manifest, or list the file that has it in its placement row (extraManifests)",
    });
  }
  return { differs, notes };
}
