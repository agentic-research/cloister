// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-tokens.mjs — where a manifest gives a bundle's pods a
// token for their cluster's API server (ADR-0078 §14).
//
// Kubernetes gives each pod its service account's token unless its manifest says
// not to, and what the account may do at the API server the pod may do. A bundle
// that calls that server declares a connection to it (`isApiServer`,
// outside.mjs), and no other bundle's pods hold one. So `cluster lower` writes in
// each pod of any other that it holds none, and `cluster k8s` holds a manifest
// that an operator wrote to the same (`holdManifests`, k8s-privileges.mjs).
//
// What each spelling gives a pod was tried on kind 0.33.0, which is release 1.37.0.

import { ownMember } from "../../../src/wire/json-object.ts";
import { addressesIn, clusterService } from "./manifest-addresses.mjs";
import { isObject } from "./manifest-objects.mjs";
import { podsIn } from "./manifest-pods.mjs";
import { isApiServer } from "./outside.mjs";

const SECRET = Object.freeze({ group: "", kind: "Secret" });
/** The type of a Secret in which the cluster writes a token of the account it names, for whoever reads the Secret. */
const ACCOUNT_TOKEN = "kubernetes.io/service-account-token";

const list = (v) => (Array.isArray(v) ? v : []);
const quoted = (value) => JSON.stringify(value);

/**
 * Whether a token for `audience` is one that the API server takes: it is where
 * none is stated, by the API's default, and where that server is named by its
 * cluster DNS name, as kind's names itself. Any other is for who goes by it.
 */
const isForApiServer = (audience) => typeof audience !== "string" || audience === "" ||
  addressesIn(audience).map(({ host }) => clusterService(host)).some((named) => named !== null && isApiServer({ name: named.service, namespace: named.namespace }));

/**
 * Each place where `objects` give their pods a token for the API server: a pod
 * that does not say that it holds none, a volume that brings one whatever the pod
 * says, and a Secret that the cluster writes one into.
 *
 * An account may opt out for its pods (`automountServiceAccountToken` of a
 * ServiceAccount). That is not read: a pod that says `true` is given one all the
 * same, and an account that comes to opt out takes none from a pod that runs.
 *
 * @param {Array<object>} objects
 * @returns {Array<{said: string, instead: string}>} `instead` is what to do where
 *   the pods are to hold none
 */
export function tokensIn(objects) {
  const pods = podsIn(objects).flatMap(({ workload, spec }) => [
    ...(ownMember(spec, "automountServiceAccountToken") === false ? [] : [{
      said: `${workload} does not opt out of its account's token (automountServiceAccountToken is not false)`,
      instead: "Write this in the spec of each such pod, beside its containers: automountServiceAccountToken: false",
    }]),
    ...list(spec.volumes).filter((volume) => list(ownMember(ownMember(volume, "projected"), "sources")).some((source) => {
      const token = ownMember(source, "serviceAccountToken");
      return token !== undefined && token !== null && isForApiServer(ownMember(token, "audience") ?? "");
    })).map((volume) => ({ said: `${workload} holds a token by volume ${quoted(volume.name)} (serviceAccountToken)`, instead: "Take each such volume out." })),
  ]);
  const secrets = objects.filter((o) => isObject(o, SECRET) && o.type === ACCOUNT_TOKEN).map((o) => ({
    said: `Secret ${quoted(o.metadata?.name ?? "<unnamed>")} holds an account's token (type ${ACCOUNT_TOKEN})`, instead: "Take each such Secret out.",
  }));
  return [...pods, ...secrets];
}
