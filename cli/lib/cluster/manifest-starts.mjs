// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-starts.mjs — what a manifest starts its bundle with,
// held to cluster.toml (ADR-0074 §4).
//
// A manifest is its operator's file, and `cluster lower` never overwrites one. So
// an argument, a variable or a limit that cluster.toml gains later is in no
// manifest that exists already. `cluster k8s` holds the bundle's workload to it,
// field by field, by the comparison `inspect --env` makes of a plan's
// (bundle-start.mjs). What differs or is not there is refused (`holdManifests`,
// k8s-privileges.mjs), and what no manifest shows is a note.
//
// What a manifest adds is its operator's (ADR-0070 §2): a variable or a limit that
// the bundle does not declare is not said. A command that it does not declare is no
// addition, since it takes the place of the image's own, so that is a note. So is
// what a manifest withholds of the root its bundle's program needs (ADR-0078 §11):
// one that gives a program less loosens nothing.

import { ownMember } from "../../../src/wire/json-object.ts";
import { decidedImage } from "../oci-artifact.mjs";
import {
  PATH_DIFFERS, compareCommand, compareHostStart, compareImage, compareLimits, compareRunning, compareVariable, unboundServices, untextedForm,
} from "./bundle-start.mjs";
import { ADDRESS_FORMS, URL_SCHEMES, addressTokens, connectionToken, envSource, placementFor, placementName, urlOf } from "./connections.mjs";
import { placedEnvRows } from "./hosts.mjs";
import { securityContext, withheldFromRoot } from "./k8s-privileges.mjs";
import { LIMIT_FIELDS } from "./limits.mjs";
import { addressesIn, oneUrl } from "./manifest-addresses.mjs";
import { hostBindings } from "./worker-connections.mjs";

const list = (value) => (Array.isArray(value) ? value : []);
const quoted = (value) => JSON.stringify(value);

/** A manifest shows each of these, as a plan's mapping may not (bundle-start.mjs asks). */
const READS = Object.freeze({ image: true, command: true, args: true, limits: true });

/** What to write where a manifest does not show that it has what cluster.toml has. */
const AS_DECLARED = "write it in the manifest as cluster.toml has it, or in cluster.toml, which says it for every environment (ADR-0074 §4)";

/**
 * The workload that runs a bundle, and its container that is the bundle:
 * `{ pod, container }`. Else why its manifest does not say which (`unknown`, with
 * what to write, `more`), or how its placement names another container than the one
 * it runs (`refused`, ADR-0074 §4, decision 4).
 *
 * A manifest's only workload is its bundle's, whatever it is called. Of several it
 * is the one with the name the bundle has in `env` (`placementName`). Of its
 * containers it is the one the placement names, else the only one, or on Knative
 * the one with a port, which is the one it serves.
 */
function chosen(bundle, env, pods) {
  const uncompared = "so what it starts is not held to cluster.toml";
  const name = placementName(bundle, env);
  const own = pods.length === 1 ? pods : pods.filter(({ object }) => object.metadata?.name === name);
  if (pods.length === 0) {
    return {
      unknown: `its manifest has no workload that cloister reads, ${uncompared}`,
      more: "a program that another controller runs is a Service cloister does not place: name it where a bundle calls it (kubernetesService, ADR-0069 §1)",
    };
  }
  if (own.length !== 1) {
    return {
      unknown: `its manifest runs ${pods.map(({ workload }) => workload).join(", ")}, and ${own.length === 0 ? "none" : "more than one"} is named ${quoted(name)}, ${uncompared}`,
      more: own.length === 0
        ? `say which is the bundle in its placement for env "${env}": name = "<its name>", and container = "<its name>" where that runs several`
        : "give the one that is the bundle a name of its own",
    };
  }
  const [pod] = own;
  const { container = "", kind } = bundle.placements.find((p) => p.env === env);
  const app = pod.containers.filter(({ init }) => !init);
  const names = app.map((c) => quoted(c.name)).join(", ");
  const serving = kind === "knative" ? app.filter(({ spec }) => list(spec.ports).length > 0) : [];
  if (container !== "") {
    const says = `its placement for env "${env}" says container ${quoted(container)} is the bundle`;
    const named = app.filter((c) => c.name === container);
    if (named.length !== 1) return { pod, refused: `${says}, and its containers are ${names}` };
    if (serving.length === 1 && serving[0] !== named[0]) return { pod, refused: `${says}, and Knative serves container ${quoted(serving[0].name)}` };
    return { pod, container: named[0] };
  }
  const only = app.length === 1 ? app : serving;
  if (only.length === 1) return { pod, container: only[0] };
  return {
    unknown: `${pod.workload} runs containers ${names}, and nothing says which is the bundle, ${uncompared}`,
    more: `say which in its placement for env "${env}": container = "<its name>"`,
  };
}

/** Whether a workload's pods run to completion: a Job's and a CronJob's do, and those that are not always started again. */
const runsOf = ({ object: { kind }, spec: { restartPolicy } }) =>
  (["Job", "CronJob"].includes(kind) || ["Never", "OnFailure"].includes(restartPolicy) ? "job" : "service");

/** The limits a container states, as text: Kubernetes takes a quantity as a number too. A null is one not stated. */
const limitsOf = (spec) => Object.fromEntries(LIMIT_FIELDS
  .map((field) => [field, ownMember(ownMember(ownMember(spec, "resources"), "limits"), field) ?? undefined])
  .filter(([, stated]) => stated !== undefined)
  .map(([field, stated]) => [field, typeof stated === "number" ? String(stated) : stated]));

/** Why what kubelet gives for one of `texts` is not known: it names a variable whose text is not shown. */
function unshownIn(texts, what) {
  const unshown = texts.find((one) => one.unshown !== undefined)?.unshown;
  return unshown === undefined ? undefined : `kubelet expands $(${unshown}) in its ${what}, and no manifest here shows what ${unshown} holds`;
}

/**
 * The form of an address token (ADR-0078 §5) that stands for `address`, one of
 * `text`'s (`addressesIn`), in the text a bundle declares: its URL, where `text` has
 * that and the connection's protocol does too, else its host, with the port that
 * `text` gives it, if any.
 */
function formIn(text, { host, port, scheme }, { appProtocol }) {
  const written = text.toLowerCase();
  if (Object.hasOwn(URL_SCHEMES, appProtocol) && written.includes(`${scheme}://${host}`)) return "URL";
  return written.includes(`${host}:${port}`) ? "ADDR" : "HOST";
}

/** What a form of an address gives, in words. */
const GIVES = Object.freeze({ URL: "address", ADDR: "address", HOST: "host", PORT: "port" });

/**
 * What a bundle's manifest starts it with, beside what cluster.toml declares.
 *
 * @param {object} bundle a bundle of `cluster`, placed "kubernetes" or "knative" in `env`
 * @param {object} read
 * @param {object} read.cluster the parsed cluster.toml
 * @param {object} read.lock the parsed cluster.lock.toml, or {} for none
 * @param {string} read.env
 * @param {Array<ReturnType<typeof import("./manifest-addresses.mjs").startedPods>[number] & {objects: Array<object>}>} read.pods
 *   what its own files run, each with the objects of the file it is in
 * @param {(address: object) => Array<{from: string, name: string}>} read.reaches
 *   the declared connections that an address (`addressesIn`) reaches from its pods
 * @param {(from: string, name: string) => {host: string, number: number}} read.dialled
 *   where connection `name` of bundle `from` is dialled
 * @param {{root: boolean, rights: string[]}} read.needs what its program keeps of
 *   root's rights, as `securityContext` takes it
 * @returns {{differs: Array<{objects: Array<object>, said: string, instead: string[]}>,
 *            notes: Array<{kind: "unknown" | "evidenced", text: string, more: string}>}}
 *   `differs` is what is refused, by the file it is in, with what cluster.toml has
 *   where it is an environment's own
 */
export function heldStart(bundle, { cluster, lock, env, pods, reaches, dialled, needs }) {
  const differs = [];
  const notes = [];
  const { pod, container, refused, unknown, more } = chosen(bundle, env, pods);
  const note = (text, instead) => notes.push({ kind: "unknown", text: `${quoted(bundle.name)}: ${text}`, more: instead });
  const differ = (said, instead = []) => differs.push({ objects: pod.objects, said: `${pod.workload}${said}`, instead });
  if (unknown !== undefined) note(unknown, more);
  if (refused !== undefined) differ(`: ${refused}`);
  if (container === undefined) return { differs, notes };

  const { external } = bundle.kind;
  const its = ` container ${quoted(container.name)}`;
  /** What a comparison of `what` finds: a difference is refused, and what is not shown is a note. */
  const say = (what = "", instead = AS_DECLARED) => (kind, { reason }) => {
    if (kind === "contradicted") differ(`${its}${what}: ${reason}`);
    if (kind === "unknown") note(`${pod.workload}${its}${what}: ${reason}`, instead);
  };

  const connectionOf = (name) => cluster.connections.find((c) => c.from === bundle.name && c.name === name);
  /** Whether `text` holds an address that connection `name` of bundle `from` reaches. */
  const names = (text, from, name) => addressesIn(text).some((address) => reaches(address).some((c) => c.from === from && c.name === name));
  const where = (from, name) => {
    const { host, number } = dialled(from, name);
    return `${host}:${number}`;
  };
  /** Whether what the manifest has where the bundle's text names an address of a connection is that (ADR-0078 §5). */
  const judge = ({ connection, form, text }) => {
    const at = dialled(bundle.name, connection);
    if (form === "PORT" ? text === String(at.number) : names(text, bundle.name, connection)) return { kind: "evidenced", matched: "each address" };
    const wanted = ADDRESS_FORMS[form]({ ...at, bound: urlOf(connectionOf(connection).appProtocol, where(bundle.name, connection)) });
    return { kind: "contradicted", reason: `it is given another ${GIVES[form]} for connection "${connection}" than the one dialled in "${env}", ${wanted}` };
  };
  const held = { bundle, env, judge };
  /**
   * What cluster.toml has for each address of a connection in `texts`, which differ
   * from the bundle's, `declared`, where that does not name the connection.
   */
  const byName = (texts, declared) => {
    const named = new Set(declared.flatMap((text) => addressTokens(text).tokens.map((token) => token.connection)));
    return texts.flatMap(({ value = "" }) => addressesIn(value).flatMap((address) => reaches(address)
      .filter((c) => c.from === bundle.name && !named.has(c.name))
      .map(({ name }) => `  bundle ${quoted(bundle.name)}, connection "${name}": ${connectionToken(formIn(value, address, connectionOf(name)), name)}`)));
  };

  const holdImage = () => {
    const decided = decidedImage(lock, bundle.name, cluster);
    const image = typeof container.spec.image === "string" ? container.spec.image : "";
    const both = `it runs ${image || "none"}, and the bundle ${decided.source?.ref ?? "names none"}`;
    const write = decided.source === null
      ? "Write one in cluster.toml, for every environment (image, ADR-0083 §1)"
      : "Write the bundle's, by its digest once one is pinned (ADR-0083 §5)";
    compareImage(decided, { image }, { reads: READS }, (kind, basis) =>
      say(" image", `${both}. ${write}`)(kind, kind === "contradicted" ? { reason: `${both} (ADR-0083 §1)` } : basis));
  };

  const holdCommand = () => {
    const { command, args } = container;
    const start = { command: external.entryPoint === "" ? [] : [external.entryPoint], args: external.args };
    const unstated = [["command", start.command, command], ["arguments", start.args, args]].filter(([, ours, theirs]) => ours.length > 0 && theirs.length === 0);
    if (unstated.length > 0) return differ(`${its}: the bundle declares its ${unstated.map(([what]) => what).join(" and ")}, and the workload states none`);
    const run = {
      reads: READS, command: command.map(({ value }) => value), args: args.map(({ value }) => value),
      commandUnknown: unshownIn(command, "command"), argsUnknown: unshownIn(args, "arguments"),
    };
    const bindings = hostBindings(cluster, bundle);
    if (bindings.length === 0) {
      return compareCommand(held, run, (kind, basis) => {
        if (kind === "contradicted") differ(`${its}: ${basis.reason}`, byName([...command, ...args].filter(({ value }) => !start.args.includes(value)), start.args));
        else say()(kind, basis);
      });
    }
    // A host's workerd is given the address of each binding that leaves it after its args (ADR-0075 §14).
    const { unread, flags, after } = compareHostStart(held, run, say());
    if (unread) return;
    for (const r of bindings) {
      const what = `${its} binding ${r.bundle === r.host ? r.name : r.service}: the workload gives workerd`;
      const at = where(r.bundle, r.connection);
      // workerd takes the last one it is given.
      const flag = flags.findLast((one) => one.service === r.service);
      if (flag === undefined) differ(`${what} no address for external service "${r.service}", which is at ${at}`);
      else if (!names(flag.address, r.bundle, r.connection)) differ(`${what} another address for external service "${r.service}" than ${at}`);
    }
    for (const { reason } of unboundServices(after, bindings)) differ(`${its}: ${reason}`);
  };

  const holdVariable = (row) => {
    const what = ` env ${row.name}`;
    const given = container.env.get(row.name);
    if (given === undefined) {
      // An object read as a whole may set it. One not shown is said with the object (`addressNotes`, emit-k8s.mjs).
      if (!container.unread.some(({ variable }) => variable === undefined)) compareVariable(row, undefined, held, say(what));
      return;
    }
    const { value, unshown, untexted, from } = given;
    if (untexted !== undefined) {
      return differ(`${its}${what}: the workload gives it ${untextedForm(untexted)}, and Kubernetes takes text alone: write it in quotes`);
    }
    const source = envSource(row, bundle, env);
    const inSecret = from?.kind === "Secret";
    if (value === undefined && !inSecret && source !== "secret") {
      // So is a ConfigMap's key that is not shown.
      if (from === undefined) say(what)("unknown", { reason: "it is taken from a field of its pod, or a resource of its container, and no manifest shows what that holds" });
      return;
    }
    const expands = { reason: `kubelet expands $(${unshown}) in it, and no manifest here shows what ${unshown} holds` };
    if (source === "value" && unshown !== undefined) return say(what)("unknown", expands);
    let differing = false;
    compareVariable(row, inSecret ? { secret: from.name, key: from.key } : { text: value }, held, (kind, basis) => {
      differing = kind === "contradicted";
      if (!differing) say(what)(kind, basis);
      else if (inSecret) {
        differ(`${its}${what}: ${basis.reason}`, [
          `  bundle ${quoted(bundle.name)}, [[bundles.placements.secrets]] of its placement for env "${env}": ` +
            `variable = ${quoted(row.name)}, secret = ${quoted(from.name)}, secretKey = ${quoted(from.key)}`,
        ]);
      } else differ(`${its}${what}: ${basis.reason}`, source === "value" ? byName([given], [row.value]) : []);
    });
    // The address of a connection's target, in its text or in a Secret that a file here has.
    if (differing || value === undefined || (row.connection ?? "") === "") return;
    const { appProtocol } = connectionOf(row.connection);
    if (!names(value, bundle.name, row.connection)) {
      if (unshown !== undefined) return say(what)("unknown", expands);
      const at = where(bundle.name, row.connection);
      return differ(`${its}${what}: the bundle binds it to connection "${row.connection}", and its text has no address of that, which is ${urlOf(appProtocol, at) || at}`);
    }
    const path = row.path ?? "";
    const url = unshown === undefined ? oneUrl(value) : null;
    if (url !== null) {
      if (url.path !== path) differ(`${its}${what}: ${PATH_DIFFERS}`);
    } else if (path !== "" || Object.hasOwn(URL_SCHEMES, appProtocol)) {
      // A protocol with no URL form has its address written as its program reads it, by its operator.
      const write = `write it as one URL, the address and then ${path === "" ? "nothing" : quoted(path)}, or read it from a Secret that its placement names ([[bundles.placements.secrets]])`;
      say(what, write)("unknown", unshown === undefined ? { reason: "its text is not one URL, so what follows the address in it is not compared" } : expands);
    }
  };

  const holdLimits = () => {
    const stated = limitsOf(container.spec);
    compareLimits(external, { limits: { stated, withheld: {} } }, { reads: READS }, (field, kind, basis) => {
      if (Object.hasOwn(stated, field)) say()(kind, basis);
      else differ(`${its}: the bundle's ${field} limit is ${quoted(external.limits[field])}, and the workload states none`);
    });
  };

  compareRunning(external, runsOf(pod), (kind, { reason }) => { if (kind === "contradicted") differ(`: ${reason}`); });
  holdImage();
  holdCommand();
  placedEnvRows(bundle).forEach(holdVariable);
  holdLimits();
  const withheld = needs.root ? withheldFromRoot(pod, container) : [];
  if (withheld.length > 0) {
    notes.push({
      kind: "evidenced",
      text: `${quoted(bundle.name)}: its program needs root (needsRoot, ADR-0078 §11), and ${pod.workload}${its} ${withheld.join(", and ")}`,
      more: `to give it that: securityContext: ${JSON.stringify(securityContext(needs, placementFor(bundle, env)))}`,
    });
  }
  return { differs, notes };
}
