// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-state.mjs — the state a bundle keeps where it is placed
// on Kubernetes (ADR-0078 §4).
//
// A bundle that declares `state` is given it at STATE_PATH, by a claim of that name
// (PersistentVolumeClaim) in its own namespace. `cluster lower` writes the claim and
// what mounts it (`loweredState`), and `cluster k8s` holds a manifest that exists to
// the same (`heldState`).
//
// Two programs that write one store at once corrupt it, so one pod at a time has the
// claim. By the access mode ReadWriteOncePod the cluster holds that itself, whoever
// makes a pod. By another, what runs the pod is what holds it: a StatefulSet makes its
// next pod once the last is gone, and a Deployment does not wait for that.

import { ownMember } from "../../../src/wire/json-object.ts";
import { isObject } from "./manifest-objects.mjs";
import { STATE_PATH, stateName } from "./state.mjs";

const list = (value) => (Array.isArray(value) ? value : []);
const quoted = (value) => JSON.stringify(value);

const CLAIM = Object.freeze({ group: "", kind: "PersistentVolumeClaim" });
const STATEFUL_SET = Object.freeze({ group: "apps", kind: "StatefulSet" });

/** The access mode by which a cluster lets one pod at a time have a claim. */
const ONE_POD = "ReadWriteOncePod";

/**
 * How much a lowered claim asks for. A claim must say, and how much a bundle keeps
 * differs by environment, so its operator writes that in the manifest, which has a
 * field for it (ADR-0070 §2).
 */
export const CLAIMED = "1Gi";

/**
 * The group a pod that is given state is put in. A new disk's root directory is root's,
 * and no other user may write there, so the kubelet gives the volume to this group. It
 * is in every process of the pod, whatever user the image names, so any number does.
 */
const GROUP = 65532;

/** What a lowered pod calls the volume that holds its state. */
const VOLUME = "state";

/** What mounts claim `name` at STATE_PATH: in a pod's spec, and in its container's. */
const mounted = (name) => ({
  volumes: [{ name: VOLUME, persistentVolumeClaim: { claimName: name } }],
  volumeMounts: [{ name: VOLUME, mountPath: STATE_PATH }],
});

/**
 * What `cluster lower` writes for the state of a bundle placed on Kubernetes, or null
 * for one that declares none: the claim, and the fields of its pod and its container.
 *
 * The kubelet gives the volume to the pod's group once, where its root directory is not
 * that group's yet (`OnRootMismatch`). By its default it does so at each start, to every
 * file, and a directory that its program keeps to itself is opened to the group then.
 *
 * @param {object} bundle
 * @param {{namespace: string, labels: object}} metadata the claim's, but for its name
 */
export function loweredState(bundle, metadata) {
  const name = stateName(bundle);
  if (name === "") return null;
  return {
    name,
    claim: {
      apiVersion: "v1",
      kind: CLAIM.kind,
      metadata: { name, ...metadata },
      spec: { accessModes: [ONE_POD], resources: { requests: { storage: CLAIMED } } },
    },
    securityContext: { fsGroup: GROUP, fsGroupChangePolicy: "OnRootMismatch" },
    ...mounted(name),
  };
}
