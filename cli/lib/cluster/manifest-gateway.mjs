// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-gateway.mjs — what the gateway serves, where its bundle is
// placed `kubernetes` (ADR-0090 §4).
//
// The gateway reads two files at GATEWAY_MOUNT as it starts: its declaration, and the
// workerd config that embeds it. They follow cluster.toml, so `cluster k8s` writes them,
// whole and every time, as one ConfigMap (`gatewayFiles`). The workload that has it is
// its operator's: `cluster lower` writes the mount (`loweredGateway`), and `cluster k8s`
// holds a manifest that exists to it (`heldGateway`).
//
// A cluster makes a pod anew once its workload's template has changed, and never for a
// ConfigMap. So the copy of the manifest that is applied says in that template which files
// these are, by their digest. An edit of a route changes it, and the cluster then ends the
// pod and starts one that reads the new files.

import { posix } from "node:path";

import { ownMember } from "../../../src/wire/json-object.ts";
import { TextBlock, indentedYaml } from "../yaml-text.mjs";
import { GATEWAY_FILES, GATEWAY_MOUNT } from "./gateway-host.mjs";
import { runsGateway } from "./hosts.mjs";
import { metadataOf } from "./k8s-policies.mjs";
import { annotatedPods, isObject } from "./manifest-objects.mjs";
import { WORKLOADS, mountedAt } from "./manifest-pods.mjs";
import { ownContainer } from "./manifest-starts.mjs";

const CONFIG_MAP = Object.freeze({ group: "", kind: "ConfigMap" });
const NAMESPACE = Object.freeze({ group: "", kind: "Namespace" });

/** The ConfigMap that holds the two files, and what a lowered pod calls the volume of it. */
export const GATEWAY_CONFIG_MAP = "cloister-gateway";

/** The file that it is in, which is applied right before the one that has the gateway's workload. */
export const GATEWAY_CONFIG_MAP_FILE = `${GATEWAY_CONFIG_MAP}.yaml`;

/** The annotation that says, of the gateway's pod, which files it is started with. */
export const DIGEST_ANNOTATION = "cloister.art/gateway-digest";

const list = (value) => (Array.isArray(value) ? value : []);
const quoted = (value) => JSON.stringify(value);

/**
 * The ConfigMap of what the gateway serves. Each file is written line by line, so an edit
 * of a route is a few lines of a diff.
 *
 * @param {{gateway: string, gatewayConfig: string}} served the texts of the two files
 * @param {import("./k8s-policies.mjs").WrittenFor} whose
 */
export const gatewayFiles = ({ gateway, gatewayConfig }, whose) => ({
  apiVersion: "v1",
  kind: CONFIG_MAP.kind,
  metadata: metadataOf(whose, GATEWAY_CONFIG_MAP, whose.bundle),
  data: { [GATEWAY_FILES.config]: new TextBlock(gatewayConfig), [GATEWAY_FILES.declaration]: new TextBlock(gateway) },
});

/**
 * What `cluster lower` writes for the gateway's bundle beside what it writes for any: the
 * volume, where its container has that, and what the manifest's header says of it. Nothing
 * for another bundle.
 *
 * @param {object} bundle
 */
export function loweredGateway(bundle) {
  if (!runsGateway(bundle)) return { pod: {}, container: {}, lines: [] };
  return {
    pod: { volumes: [{ name: GATEWAY_CONFIG_MAP, configMap: { name: GATEWAY_CONFIG_MAP } }] },
    container: { volumeMounts: [{ name: GATEWAY_CONFIG_MAP, mountPath: GATEWAY_MOUNT, readOnly: true }] },
    lines: [
      `It reads what it serves at ${GATEWAY_MOUNT}, once, as it starts: ConfigMap "${GATEWAY_CONFIG_MAP}",`,
      "which `cloister cluster k8s` writes from cluster.toml. The copy of this file that it writes",
      "says in the pod's annotations which that is, so the pod is made anew once it has changed.",
      "",
    ],
  };
}

/** Who can run the gateway: a workload that makes its pods anew once its template has changed. */
const RENEWED = "Have a Deployment run the gateway, or a StatefulSet.";

/**
 * What the manifest of the gateway's bundle says of what that serves, held to ADR-0090 §4:
 * its container has the whole of that ConfigMap at GATEWAY_MOUNT, and its workload makes
 * the pod anew once its template has changed.
 *
 * @param {object} bundle the one that runs the gateway, placed "kubernetes" in `env`
 * @param {object} read
 * @param {string} read.env
 * @param {Parameters<typeof import("./manifest-starts.mjs").heldStart>[1]["pods"]} read.pods what its files run
 * @param {Array<{text: string, objects: Array<object>}>} read.files its files
 * @param {string} read.digest of what it serves
 * @returns {{differs: Array<{objects: Array<object>, said: string, instead: string[]}>, copies: Map<object, string>}}
 *   `differs` is what is refused, by the file it is in, with what to write. `copies` is the
 *   text to apply of the file that has the workload, by that file: its own, with the digest
 */
export function heldGateway(bundle, { env, pods, files, digest }) {
  const differs = [];
  const copies = new Map();
  const differ = (objects, said, ...instead) => differs.push({ objects, said, instead });
  for (const { objects } of files.filter((file) => file.objects.some((o) => isObject(o, CONFIG_MAP) && o.metadata?.name === GATEWAY_CONFIG_MAP))) {
    differ(objects, `it holds ConfigMap ${quoted(GATEWAY_CONFIG_MAP)} itself`, `Take ConfigMap ${quoted(GATEWAY_CONFIG_MAP)} out of the manifest: this command writes it.`);
  }
  const { pod, container, unknown, more } = ownContainer(bundle, env, pods);
  if (unknown !== undefined) differ(files[0].objects, `${unknown}, so which is the gateway is not known`, pods.length === 0 ? RENEWED : `For the gateway, ${more}.`);
  if (container === undefined) return { differs, copies };

  const { object, objects, workload, metadata } = pod;
  const file = files.find((one) => one.objects === objects);
  // A file that holds the Namespace is the first of them, and this one goes after it.
  if (file === files.find((one) => one.objects.some((o) => isObject(o, NAMESPACE)))) {
    const namespace = `Namespace ${quoted(bundle.name)}`;
    differ(
      objects, `it holds ${namespace} in the file of ${workload}, and what the gateway serves is applied between the two`,
      `Keep ${namespace} in a file of its own, and name that in its placement for env ${quoted(env)}: extraManifests = ["<its file>"].`,
    );
  }
  const its = `${workload} container ${quoted(container.name)}`;
  const found = mountedAt(pod, container, GATEWAY_MOUNT);
  const source = ownMember(found?.volume, "configMap");
  const part = list(ownMember(source, "items")).length > 0 || ["subPath", "subPathExpr"].some((field) => ownMember(found?.mount, field));
  if (ownMember(source, "name") !== GATEWAY_CONFIG_MAP || part) {
    const lowered = loweredGateway(bundle);
    differ(
      objects,
      found === undefined
        ? `${its} has nothing at ${GATEWAY_MOUNT}`
        : `${its} has volume ${quoted(found.name)} at ${GATEWAY_MOUNT}, which is not the whole of ConfigMap ${quoted(GATEWAY_CONFIG_MAP)}`,
      `In the pod of ${workload} write:\n${indentedYaml(lowered.pod)}`, `In its container ${quoted(container.name)}:\n${indentedYaml(lowered.container)}`,
    );
  }
  for (const mount of list(container.spec.volumeMounts)) {
    const path = posix.resolve("/", String(ownMember(mount, "mountPath")));
    if (!path.startsWith(`${GATEWAY_MOUNT}/`)) continue;
    differ(objects, `${its} has volume ${quoted(ownMember(mount, "name"))} at ${path}, over what it is given there`, `Take the mount at ${path} out of ${workload}.`);
  }
  if (!WORKLOADS.find((id) => isObject(object, id)).renewsPods) {
    differ(objects, `${workload} goes on with the pod that it has once its template has changed`, RENEWED);
    return { differs, copies };
  }
  if (ownMember(metadata.annotations, DIGEST_ANNOTATION) !== undefined) {
    differ(objects, `${workload} says annotation ${DIGEST_ANNOTATION} of its pods itself`, `Take annotation ${DIGEST_ANNOTATION} out of the manifest: this command writes it.`);
    return { differs, copies };
  }
  const copy = annotatedPods(file.text, objects.indexOf(object), {
    name: DIGEST_ANNOTATION, value: digest, comment: "What the gateway serves, by `cloister cluster k8s` (ADR-0090 §4).",
  });
  if (copy !== null) return { differs, copies: copies.set(file, copy) };
  differ(
    objects, `${workload} does not write the metadata of its pods out, where annotation ${DIGEST_ANNOTATION} goes`,
    `Write spec.template.metadata of ${workload} out as a mapping, and its annotations too where it has any, with no alias and no merge.`,
  );
  return { differs, copies };
}
