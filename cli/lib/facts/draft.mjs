// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Draft a cluster.toml from what a rendered plan or state describes
// (ADR-0074 §3, §5.2, §7).
//
// A workload becomes a bundle and an implied edge becomes a connection. The
// draft is text for the operator to read and commit: committing is what turns
// an observation into a declaration. Nothing here is adopted on its own, and
// nothing is written to disk.
//
// cluster.toml is the one description every placement is lowered from, so the
// draft carries everything a workload is started with that the inputs hold:
// its image, arguments, run mode, CPU and memory limits, and environment. An
// env value is drafted as what it IS, not as text, read once with the value
// check (report.mjs readEnv), so a draft checks clean against what it was
// drafted from:
//
//   a constant in the configuration   → a literal `value`
//   another workload's address        → a `connection` binding. The address
//                                       differs in every placement, so each
//                                       emitter writes it.
//   one in an argument, or in a       → the connection's name in its place
//   longer text, or of what no          (drafted-texts.mjs), for that reason.
//   workload here is
//   a secret reference                → a `secret` reference. Never a value.
//   anything else (a variable, or a   → not drafted, and named at the top. Where
//   value no configuration writes)      `withValues` asks for it, the text that
//                                       the inputs show, and named there too.
//
// What the inputs did not show is said, at the top of the draft. A draft that
// stayed quiet about an unresolved variable or an unread resource type would
// pass for the whole system when it is part of one.
//
// Nothing here names a provider. Which resource types are workloads, where
// their image, ports and env are, and which placement kind they satisfy all
// come from the mapping (`report.bundle`).

import { stringify as stringifyToml } from "smol-toml";

import { untextedForm } from "../cluster/bundle-start.mjs";
import { CLOUD_RUN_PORT, DEFAULT_SECRET_KEY, connectionToken, noUrlForm, urlOf } from "../cluster/connections.mjs";
import { LIMIT_FIELDS, limitValue } from "../cluster/limits.mjs";
import { clusterNameProblem, dnsLabelProblem } from "../cluster/names.mjs";
import { addressesIn } from "../cluster/manifest-addresses.mjs";
import { printedLine } from "../printed-text.mjs";
import { cloudRunCalled, cloudRunOf, cloudRunTarget, draftedCall, projectsIn, sameCloudRun, unshownOf } from "./cloud-run.mjs";
import { connectionNameOf, draftedConnection, instanceCalled, instanceOf } from "./cloud-sql.mjs";
import { draftedTexts } from "./drafted-texts.mjs";
import { AFTER_APPLY, SENSITIVE } from "./facts.mjs";
import { sectionsOf } from "./report.mjs";

const LIST = new Intl.ListFormat("en");

/** What the draft says, with the bundles it says it of. */
const noteLine = ({ of, text }) => `${of.length ? `${LIST.format(of.map((bundle) => `"${bundle}"`))}${of.length > 1 ? ", each" : ""}: ` : ""}${text}`;

/**
 * "its command is known only after apply", "its command and args are marked
 * sensitive", or each with its own reason, from `[[what, why], ...]`.
 */
function unreadPhrase(items) {
  const whys = new Set(items.map(([, why]) => why));
  if (whys.size === 1) {
    const one = items.length === 1;
    return `its ${items.map(([what]) => what).join(" and ")} ${one ? "is" : "are"} ${items[0][1]} and ${one ? "was" : "were"} not read`;
  }
  return `${items.map(([what, why]) => `its ${what} is ${why}`).join(" and ")}, and neither was read`;
}

/**
 * A workload's CPU and memory limits, as `[bundles.external.limits]`: each
 * as the workload states it, where ADR-0088 §2 reads it as one exact number,
 * so the draft checks clean against what it came from (§5). A limit that is
 * not drafted is said (`say`), with why: not read, given as a number, or
 * one the platform would round, cap or read in other units.
 */
function draftLimits(bundle, say) {
  // A mapping that does not read limits leaves none to draft.
  const limits = bundle.limits ?? { stated: {}, withheld: {} };
  if (limits.blocks !== undefined) {
    say(`its container has ${limits.blocks} resources blocks, so which limits it is given is not known; no limit is drafted`);
    return undefined;
  }
  const out = {};
  const unread = [];
  for (const field of LIMIT_FIELDS) {
    const why = limits.withheld[field] ?? limits.withheld[""];
    if (why !== undefined) { unread.push([`${field} limit`, why]); continue; }
    if (!Object.hasOwn(limits.stated, field)) continue;
    const stated = limits.stated[field];
    if (typeof stated !== "string") {
      say(`its ${field} limit is given as ${untextedForm(stated)}, which is not read exactly, and is not drafted: a quantity is read from its text, so write it as a string`);
      continue;
    }
    const value = limitValue(field, stated);
    if (value.refused) {
      say(`its ${field} limit "${stated}" ${value.refused}, and is not drafted (ADR-0088 §2)`);
      continue;
    }
    out[field] = stated;
  }
  if (unread.length) say(`${unreadPhrase(unread)}, so ${unread.length === 1 ? "it is not" : "neither is"} drafted`);
  return Object.keys(out).length ? out : undefined;
}

/**
 * The operator named something the draft cannot use: a name for the cluster
 * (`--name`) that cluster.toml may not give it, a container (`--container`) a
 * workload does not run or the inputs say it is not, a bundle name (`--bundle`)
 * that is not a DNS label or that another workload is drafted as, or a workload
 * these inputs do not draft. Refused, never ignored. The CLI exits 2: it was
 * called wrongly.
 */
export class DraftChoiceError extends Error {}

/**
 * @param {{facts: Array, skipped: Record<string, number>, kind: string|null}} imported
 * @param {{env: string, name?: string, local?: string, localKind?: string, containers?: Map<string, string>, bundles?: Map<string, string>, withValues?: boolean}} options `env` names
 *   the environment the inputs describe. `local` names a second environment:
 *   each bundle also gets a placement there (`localKind`: "kubernetes", the
 *   default, or "knative"), with a manifest path that `cloister cluster lower`
 *   writes, and each connection a target there. `containers` names, by
 *   workload, the container its bundle is drafted from, where the inputs do
 *   not say (ADR-0074, amendment of 2026-12-03). `bundles` names, by
 *   workload, the bundle it is drafted as, where that is not the workload's
 *   own name. The workload's name is then what the bundle is called in `env`,
 *   written as `name` on that placement row (amendment of 2026-12-04).
 *   `withValues` also drafts each env value that the inputs show and do not
 *   show to be the same in every environment (§7, amendment of 2027-01-02).
 * @returns {{toml: string, bundles: number, connections: number, notes: string[]}}
 */
export function draftCluster(imported, { env, name = "drafted", local, localKind = "kubernetes", containers: chosen = new Map(), bundles: given = new Map(), withValues = false }) {
  if (!["kubernetes", "knative"].includes(localKind)) throw new Error(`--local-kind "${localKind}" is not one of kubernetes, knative`);
  if (local !== undefined && local === env) throw new Error(`--local and --env are both "${env}"; a second placement needs a second environment`);
  const unnamed = clusterNameProblem(name);
  if (unnamed !== null) throw new DraftChoiceError(`--name ${name}: a cluster's name must be one compose takes, and ${JSON.stringify(name)} ${unnamed}`);
  // What the draft says, and the bundle it says it of, where it is of one.
  const notes = [];
  const tell = (text, ...of) => notes.push({ of, text });
  if (imported.partial) tell(`${imported.partial}. What it leaves out is not drafted`);
  const workloads = sectionsOf(imported.facts, imported.kind, { withRun: true, registry: imported.registry, containers: chosen })
    .flatMap((section) => section.resources.map((r) => ({ ...r, section: section.title })))
    .filter((r) => r.bundle);

  // The same name is the same thing (ADR-0074 §4). Two workloads with one
  // name resolve to neither, so neither is drafted.
  const byName = new Map();
  for (const w of workloads) byName.set(w.name, [...(byName.get(w.name) ?? []), w]);
  const drafted = new Map();
  // Why a workload is not drafted, for a --container or --bundle that names
  // it, and why each of those cannot be used, by the workload it names.
  const left = new Map();
  const refusedContainer = new Map();
  const refusedBundle = new Map();
  for (const [workloadName, same] of byName) {
    if (same.length > 1) {
      left.set(workloadName, `"${workloadName}" is the name of ${same.length} workloads (${same.map((w) => w.section).join(", ")}); none is drafted, because a bundle name must mean one thing`);
      tell(left.get(workloadName));
      continue;
    }
    // A name the operator gives is checked with the other --bundle refusals.
    const problem = given.has(workloadName) ? null : dnsLabelProblem(workloadName);
    if (problem) {
      left.set(workloadName, `"${workloadName}" (${same[0].section}) is not drafted: a bundle name must be a DNS label, and it ${problem}. Name its bundle with --bundle ${workloadName}=<name>`);
      tell(left.get(workloadName));
      continue;
    }
    // A bundle is one container (ADR-0074, amendment of 2026-11-26). Several,
    // with nothing in the inputs to say which is the workload, are not one
    // bundle unless the operator names one, and two are never merged into one.
    const { containers, container, containerRefused, containersWithheld } = same[0].bundle;
    if (containerRefused) {
      refusedContainer.set(workloadName, containerRefused);
      continue;
    }
    // A container the inputs do not give may be the one: which runs is not
    // known, so neither is which is the workload.
    if (container === null && (containers.length > 1 || containersWithheld)) {
      const runs = containersWithheld
        ? `a container it runs is ${containersWithheld} and was not read`
        : `it runs ${containers.length} containers (${containers.map((c) => `"${c}"`).join(", ")})`;
      left.set(
        workloadName,
        `"${workloadName}" (${same[0].section}) is not drafted: ${runs}, ` +
          `and these inputs do not say which is its main one. A bundle is one container: name it with --container ${workloadName}=<container>`,
      );
      tell(left.get(workloadName));
      continue;
    }
    drafted.set(workloadName, same[0]);
  }
  for (const workloadName of chosen.keys()) {
    if (drafted.has(workloadName) || refusedContainer.has(workloadName)) continue;
    refusedContainer.set(workloadName, left.get(workloadName) ?? `these inputs have no workload "${workloadName}"`);
  }
  // The bundle a workload is drafted as: the name the operator gave, or its own.
  const nameOf = (workloadName) => given.get(workloadName) ?? workloadName;
  const draftedAs = new Map();
  for (const workloadName of drafted.keys()) draftedAs.set(nameOf(workloadName), [...(draftedAs.get(nameOf(workloadName)) ?? []), workloadName]);
  for (const [workloadName, bundleName] of given) {
    const problem = dnsLabelProblem(bundleName);
    if (problem) {
      refusedBundle.set(workloadName, `a bundle name must be a DNS label, and "${bundleName}" ${problem}`);
      continue;
    }
    // Refused for its container, and said there.
    if (refusedContainer.has(workloadName)) continue;
    if (!drafted.has(workloadName)) {
      refusedBundle.set(workloadName, left.get(workloadName) ?? `these inputs have no workload "${workloadName}"`);
      continue;
    }
    // A bundle name means one thing (ADR-0074 §4).
    const also = draftedAs.get(bundleName).filter((other) => other !== workloadName);
    if (also.length) {
      refusedBundle.set(workloadName, `"${bundleName}" is also what ${also.map((other) => `"${other}"`).join(", ")} ${also.length === 1 ? "is" : "are"} drafted as; a bundle name must mean one thing`);
    }
  }
  // Every refusal at once, flag by flag, each in the order the operator gave them.
  const refusals = [
    ...[...chosen].filter(([workloadName]) => refusedContainer.has(workloadName)).map(([workloadName, container]) => `--container ${workloadName}=${container}: ${refusedContainer.get(workloadName)}`),
    ...[...given].filter(([workloadName]) => refusedBundle.has(workloadName)).map(([workloadName, bundleName]) => `--bundle ${workloadName}=${bundleName}: ${refusedBundle.get(workloadName)}`),
  ];
  if (refusals.length) throw new DraftChoiceError(refusals.map(printedLine).join("; "));
  // What the draft calls a workload these inputs name: its bundle's name when
  // it is drafted, and its own otherwise.
  const called = (workloadName) => (drafted.has(workloadName) ? nameOf(workloadName) : workloadName);

  const bundles = [];
  for (const w of drafted.values()) {
    const { run } = w.bundle;
    const bundleName = nameOf(w.name);
    const say = (text) => tell(text, bundleName);
    const bundle = { name: bundleName, kind: "external", tier: "cluster" };
    const beside = w.bundle.containers.filter((c) => c !== w.bundle.container);
    if (w.bundle.containers.length > 1) {
      say(
        `drafted from its container "${w.bundle.container}", ${w.bundle.containerNamed ? "named by --container, not read" : "the one that serves"}. ` +
          `${beside.map((c) => `"${c}"`).join(", ")} ${beside.length === 1 ? "runs" : "run"} beside it and ${beside.length === 1 ? "is" : "are"} not drafted: a bundle is one container`,
      );
    }
    const external = {};
    if (w.bundle.image) external.image = w.bundle.image;
    else if (w.bundle.imageWithheld) say(`its image is ${w.bundle.imageWithheld} and was not read; add [bundles.external] image by hand`);
    else say("no image was read; add [bundles.external] image by hand");
    if (w.bundle.containersWithheld && w.bundle.container !== null) {
      say(`a container it runs is ${w.bundle.containersWithheld} and was not read; it is drafted from "${w.bundle.container}", named by --container`);
    }
    // What it is started with, read in part, is not drafted at all: a command
    // or arguments that are there unread are not none (ADR-0073, amendment
    // of 2026-12-04).
    const unreadRun = [["command", run.commandWithheld], ["args", run.argsWithheld]].filter(([, why]) => why);
    // A reference kubelet expands from what these inputs do not show.
    const expanded = run.commandUnknown ?? run.argsUnknown;
    if (unreadRun.length) {
      say(`${unreadPhrase(unreadRun)}, so neither entryPoint nor args is drafted; add them by hand`);
    } else if (expanded) {
      say(`${expanded}, so neither entryPoint nor args is drafted; add them by hand`);
    } else {
      // The first word of a command is the binary; the rest are its arguments.
      if (run.command.length) external.entryPoint = run.command[0];
      const args = [...run.command.slice(1), ...run.args];
      if (args.length) external.args = args;
      // entryPoint is one word, so a longer command with no arguments is
      // written as a command and arguments, which the image's own arguments
      // do not follow. Whether they follow the workload's is not shown
      // (ADR-0074 §4), so the check says unknown, and so does this.
      if (run.command.length > 1 && run.args.length === 0) {
        say(`its command is more than one word and it passes no arguments; it is drafted as entryPoint and args, which the image's own arguments do not follow, and these inputs do not show whether they follow its command`);
      }
    }
    if (w.bundle.runs === "job") external.runs = "job";
    const limits = draftLimits(w.bundle, say);
    if (limits) external.limits = limits;
    bundle.external = external;

    const ports = [];
    // What the inputs say about reaching it from outside decides `expose`.
    const exposed = w.bundle.exposure?.expose ?? "";
    if (w.bundle.portsWithheld) {
      say(`a port it declares is ${w.bundle.portsWithheld} and was not read; no port is assumed in its place`);
    }
    for (const p of w.bundle.ports) {
      if (p.nameWithheld) {
        say(`port ${p.port}'s name, which says how it is served, is ${p.nameWithheld} and was not read; it is not drafted`);
        continue;
      }
      if (p.appProtocol === "") {
        say(`port ${p.port} is served as "${p.name}", which has no appProtocol here; it is not drafted`);
        continue;
      }
      if (ports.some((q) => q.name === p.name || q.port === p.port)) {
        say(`port ${p.port} ("${p.name}") repeats a name or number already drafted; it is not drafted`);
        continue;
      }
      if (p.byConvention) say(`port ${p.port} is named "${p.name}", and its protocol (${p.appProtocol}) is taken from that name. A port name is free text here, so check it`);
      if (p.assumed && p.knownAfterApply) {
        say(
          `the plan knows its ports only after apply. Where its configuration sets none, the provider does, and ${p.port} ("${p.name}") is this provider's default: it was assumed, not read. ` +
            "A `dynamic` ports block, which a plan's configuration does not show, leaves them unknown too: if it has one, set its ports by hand",
        );
      } else if (p.assumed) {
        say(`declares no port; ${p.port} ("${p.name}") is this provider's default and was assumed, not read`);
      }
      ports.push({ name: p.name, port: p.port, appProtocol: p.appProtocol, expose: exposed === "edge" ? "edge" : "cluster" });
    }
    if (ports.length) bundle.ports = ports;
    if (ports.length && w.bundle.exposure) {
      const { attr, setting, why } = w.bundle.exposure;
      if (exposed === "edge") {
        say(`its ${attr} is ${setting}, so it can be reached from outside and is drafted expose = "edge". If that is not intended, fix the deployment${local ? `. For "${local}" it is drafted expose = "cluster": internal there` : ""}`);
      } else if (exposed === "") {
        const unstated = w.bundle.exposure.withheld ? `its ${attr} is ${w.bundle.exposure.withheld} and was not read` : `these inputs do not state its ${attr}`;
        const said = setting === "" ? unstated : why ? `its ${attr} is ${setting}: ${why}` : `its ${attr} is ${setting}, which the mapping does not sort`;
        say(`${said}, so whether it can be reached from outside is unknown. It is drafted expose = "cluster": check it`);
      }
    }
    // Where it is called something else, the placement row says so, and the
    // join is by that name there (ADR-0074 §4). Where it runs more than one
    // container, the row says which is the bundle, so the check holds that
    // one to it (decision 4).
    bundle.placements = [{
      env, kind: w.bundle.placement,
      ...(bundleName !== w.name ? { name: w.name } : {}),
      ...(w.bundle.containers.length > 1 ? { container: w.bundle.container } : {}),
    }];
    if (local) {
      // A job is not a Knative Service: it is a Kubernetes Job wherever it runs.
      const kind = w.bundle.runs === "job" ? "kubernetes" : localKind;
      const row = { env: local, kind, manifest: `${bundleName}.yaml` };
      // What differs in the second placement, per port. A Knative Service is
      // dialled on 80 whatever its container listens on. And a service that
      // can be reached from outside where the inputs describe it is internal
      // on a second cluster unless someone says otherwise.
      const rows = ports
        .map((p) => ({
          name: p.name,
          ...(kind === "knative" && p.port !== 80 ? { port: 80 } : {}),
          ...(p.expose === "edge" ? { expose: "cluster" } : {}),
        }))
        .filter((r) => Object.keys(r).length > 1);
      if (rows.length) row.ports = rows;
      bundle.placements.push(row);
      if (kind !== localKind) say(`runs to completion, so it is placed "kubernetes" for "${local}", not "${localKind}"`);
    }
    // A configuration that cannot be paired with this container says
    // nothing about it: its rows may be another container's.
    if (run.envUnplaced) {
      say(
        `its env is read as the plan gives it, without the configuration: that writes its containers in a way that cannot be paired with them ` +
          "(a different number of them, as a `dynamic` block does, or in an order the plan does not keep), so which configured env rows are this container's is not known",
      );
    }
    // A variable it may be started with that no row read shows.
    if (run.shown?.unread) say(`a variable it is started with may be missing below: ${run.shown.unread}`);
    // Env rows are read from the configuration when there is one (a plan). A
    // state document has none, and its planned env may be withheld. Rows read
    // from the values (an object held whole) miss whatever is withheld.
    if (run.envFromValues) {
      for (const why of [SENSITIVE, AFTER_APPLY]) {
        const keys = w.dialsUnread[why];
        if (keys.length === 0) continue;
        const one = keys.length === 1;
        say(`its ${keys.join(" and ")} ${one ? "is" : "are"} ${why} and ${one ? "was" : "were"} not read; an edge that is only in ${one ? "it" : "them"} is missing below`);
      }
    }
    bundles.push(bundle);
  }
  const bundleNamed = (bundleName) => bundles.find((b) => b.name === bundleName);

  // A platform or a Service may present a port at another number than its own,
  // and what a peer dials is then the placement's to say (ADR-0074 §7). These
  // are the numbers that the texts here dial each workload at.
  const dialled = new Map();
  for (const w of drafted.values()) {
    const { run } = w.bundle;
    const texts = [...(bundleNamed(nameOf(w.name)).external.args ?? []), ...[...(run.shown?.rows.values() ?? [])].flatMap(({ text }) => text ?? [])];
    for (const { written, port } of texts.flatMap(addressesIn)) {
      const to = port === null ? null : run.reaches(`http://${written}`);
      if (to !== null) dialled.set(to, (dialled.get(to) ?? new Set()).add(port));
    }
  }
  for (const w of drafted.values()) {
    const { ports: [port, ...others] = [], placements: [here] } = bundleNamed(nameOf(w.name));
    // Of a Knative Service it is always 80. Of another's one port it is the one
    // number there is, and which of several ports a number leads to is not read.
    const numbers = here.kind === "knative" ? [80] : [...(dialled.get(w.name) ?? [])];
    if (port !== undefined && others.length === 0 && numbers.length === 1 && numbers[0] !== port.port) here.ports = [{ name: port.name, port: numbers[0] }];
  }

  const connections = [];
  for (const w of drafted.values()) {
    // A connection to a bundle has its bundle's name, whatever else has it. One
    // to a database, or to a service on Cloud Run that none of these inputs is,
    // takes its name where nothing has that.
    const unplaced = (dial) => dial.instance !== undefined || dial.section === "";
    for (const dial of w.dials.toSorted((a, b) => Number(unplaced(a)) - Number(unplaced(b)))) {
      const how = dial.by === "address" ? dial.where : `referenced by configuration in ${dial.where}`;
      if (unplaced(dial)) {
        const from = nameOf(w.name);
        const { instance, cloudRun } = dial;
        const edge = `${from} → ${instance ? instanceCalled(instance) : cloudRunCalled(cloudRun)} (${how})`;
        // Where one of these inputs may be the service, the operator knows whether it is.
        const may = cloudRun && workloads.find((one) => one.cloudRun && one.name !== "" && one.name === cloudRun.name && sameCloudRun(cloudRun, one.cloudRun) === null);
        if (may) {
          const itself = may.name === w.name;
          const then = !itself && drafted.has(may.name) ? `. If it is, declare a connection to "${called(may.name)}", and name it where the program is given the address` : "";
          tell(`${edge} is not drafted: it may be "${called(may.name)}"${itself ? " itself" : ""}, and these inputs do not give ${unshownOf(cloudRun, may.cloudRun).what}${then}`);
          continue;
        }
        const caller = { from, env, kind: w.bundle.placement, taken: connections.filter((c) => c.from === from).map((c) => c.name) };
        const { connection, not } = instance ? draftedConnection(instance, { ...caller, engine: dial.engine ?? null }) : draftedCall(cloudRun, caller);
        if (not) { tell(`${edge} is not drafted: ${not}`); continue; }
        connections.push(connection);
        // What takes its place in another environment is not in these inputs.
        if (local) {
          const [whose, what] = instance ? ["Cloud SQL runs its database", "the one that takes its place"] : ["these inputs do not make the service it reaches", "what takes its place"];
          tell(`connection "${connection.name}" has no target in "${local}", since ${whose}. Declare ${what} there as a bundle, and add a target for env = "${local}" that names it and its port`, from);
        }
        continue;
      }
      // A target is called what the draft calls it: its bundle name, when it is drafted.
      const edge = `${nameOf(w.name)} → ${called(dial.to)} (${how})`;
      const target = drafted.get(dial.to);
      if (!target || target.section !== dial.section) {
        tell(`${edge} is not drafted: "${dial.to}" (${dial.section}) is not a drafted bundle, which its target would be`);
        continue;
      }
      const [port, ...others] = bundleNamed(nameOf(target.name)).ports ?? [];
      if (!port) {
        tell(`${edge} is not drafted: "${called(dial.to)}" has no drafted port for it to reach`);
        continue;
      }
      const numbers = [...(dialled.get(target.name) ?? [])];
      if (others.length > 0 || numbers.length > 1) {
        tell(`${edge} is drafted to port "${port.name}" of "${called(dial.to)}", ${others.length > 0
          ? `the first one it declares. It declares ${others.map((p) => `"${p.name}"`).join(", ")} too, and which one is dialled was not read: check it`
          : `the one it declares. It is dialled at ${numbers.join(" and ")} here, and whether each leads to that port was not read: check it`}`);
      }
      connections.push({
        from: nameOf(w.name),
        name: nameOf(dial.to),
        appProtocol: port.appProtocol,
        targets: [{ env, bundle: nameOf(dial.to), port: port.name }, ...(local ? [{ env: local, bundle: nameOf(dial.to), port: port.name }] : [])],
      });
    }
  }

  const calls = connections.filter((c) => c.targets[0].cloudRun);
  for (const from of new Set(calls.map((c) => c.from))) {
    const names = calls.filter((c) => c.from === from).map((c) => `"${c.name}"`);
    tell(`what a service that these inputs do not make speaks was not read, so appProtocol = "art.http" is assumed for ${LIST.format(names)}: check it`, from);
  }

  // What each is started with, once the connections exist: an address is drafted by the name of one.
  const projects = projectsIn(imported.facts);
  let named = false;
  // Whether a value is drafted as it is here, and whether one is shown and left out.
  let keepsValues = false;
  let leavesValues = false;
  for (const w of drafted.values()) {
    const bundleName = nameOf(w.name);
    const say = (text) => tell(text, bundleName);
    const { external } = bundleNamed(bundleName);
    const { run } = w.bundle;
    const connectionTo = (to) => {
      // By what it reaches: one to a database or a service may have a bundle's name.
      const drawn = connections.find((c) => c.from === bundleName && c.targets[0].bundle === called(to));
      if (drawn === undefined) return undefined;
      const { ports: [port], placements: [here] } = bundleNamed(drawn.name);
      return { ...drawn, port: here.ports?.[0].port ?? port.port };
    };
    const connectionToInstance = (instance) => {
      const drawn = connections.find((c) => c.from === bundleName && c.targets[0].cloudSql?.instance === connectionNameOf(instance));
      return drawn && { ...drawn, port: drawn.targets[0].cloudSql.port };
    };
    const connectionToService = (service) => {
      const drawn = connections.find((c) => c.from === bundleName && c.targets[0].cloudRun && sameCloudRun(service, cloudRunTarget(c.targets[0], projects)));
      return drawn && { ...drawn, port: CLOUD_RUN_PORT };
    };
    const texts = draftedTexts({ run, env, called, connectionTo, connectionToInstance, connectionToService });
    if (external.args) external.args = external.args.map((arg) => texts.declared(arg, "its args"));
    const rows = [];
    // The variables whose secret is known only by the name it has here, and
    // what is assumed of the names of any.
    const namedHere = [];
    const assumed = new Set();
    // The variables drafted with the text they have here, which another
    // environment may have otherwise, and the ones left out, by why.
    const textHere = [];
    const leftOut = new Map();
    const leave = (name, why) => leftOut.set(why, [...(leftOut.get(why) ?? []), name]);
    const asItIs = (name, text) => {
      rows.push({ name, value: texts.declared(text, `env ${name}`) });
      textHere.push(name);
    };
    /** One that is drafted because `withValues` asks for it. */
    const keep = (name, text) => {
      keepsValues = true;
      asItIs(name, text);
    };
    for (const entry of run.env ?? []) {
      const where = `env ${entry.name}`;
      const text = run.shown.rows.get(entry.name)?.text;
      const { tokens, stays } = text === undefined ? { tokens: [], stays: [] } : texts.read(text);
      // The address that begins its text, where that is the only one in it.
      const alone = tokens.length === 1 && stays.length === 0 && tokens[0].at === 0 ? tokens[0] : undefined;
      if (entry.kind === "constant" && entry.given) {
        asItIs(entry.name, entry.value);
      } else if (entry.kind === "constant") {
        rows.push({ name: entry.name, value: texts.declared(entry.value, where) });
      } else if (entry.kind === "workload") {
        const drawn = connectionTo(entry.to);
        if (drawn && text !== undefined && alone?.form !== "URL") {
          // A row bound to the connection is its URL and a path, and nothing else.
          rows.push({ name: entry.name, value: texts.declared(text, where) });
        } else if (drawn && urlOf(drawn.appProtocol, "") === "") {
          // An operator's own mapping may sort a port into such a protocol.
          leave(entry.name, `it is the address of "${called(entry.to)}", and ${noUrlForm(drawn)}`);
        } else if (drawn) {
          // A literal address shows what follows it. One taken from another
          // resource does not: the configuration records the reference, and
          // anything appended to it is not in the row.
          const known = typeof entry.path === "string";
          rows.push({ name: entry.name, connection: called(entry.to), ...(known && entry.path !== "" ? { path: entry.path } : {}) });
          if (!known) say(`env ${entry.name} is the address of "${called(entry.to)}". If the inputs append a path to it, add \`path = "..."\` to that row`);
        } else if (withValues && text !== undefined) {
          keep(entry.name, text);
        } else {
          leavesValues ||= text !== undefined;
          leave(entry.name, `it is the address of "${called(entry.to)}" (${entry.section}), which has no drafted connection to bind it to`);
        }
      } else if (entry.kind === "secret") {
        rows.push({ name: entry.name, secret: run.secrets?.called(entry.secret) ?? entry.secret, ...(entry.version ? { secretKey: entry.version } : {}) });
        if (!entry.written) namedHere.push(entry.name);
        if (entry.assumed) assumed.add(entry.assumed);
        // A row that names no key reads DEFAULT_SECRET_KEY, and a workload
        // that names none reads its platform's, which is not shown (ADR-0074 §4).
        if (!entry.version) say(`env ${entry.name} names no key or version of its secret, and is drafted without one, which cloister reads as "${DEFAULT_SECRET_KEY}"; these inputs do not show which one the workload reads`);
      } else if (alone !== undefined && alone.end === text.length) {
        // Wherever it is taken from, it is an address and nothing else.
        rows.push({ name: entry.name, value: texts.declared(text, where) });
      } else if (withValues && text !== undefined) {
        keep(entry.name, text);
      } else {
        leavesValues ||= text !== undefined;
        const addresses = new Set(tokens.map(({ form, connection }) => `The address of "${connection}" in its text is ${connectionToken(form, connection)} in cluster.toml`));
        // Taken from a database or a service whose address these inputs do not show.
        for (const address of text === undefined ? entry.from : []) {
          const fact = imported.facts.find((f) => f.address === address);
          const [instance, service] = [instanceOf(fact), cloudRunOf(fact, projects)];
          const to = instance ? connectionToInstance(instance) : service && connectionToService(service);
          if (to) addresses.add(`Where it has the ${instance ? "host" : "address"} of "${to.name}", cluster.toml has ${connectionToken(instance ? "HOST" : "URL", to.name)}`);
        }
        leave(entry.name, [entry.why, ...addresses].join(". "));
      }
    }
    if (rows.length) external.env = rows;
    for (const [why, names] of leftOut) say(`env ${LIST.format(names)} ${names.length === 1 ? "is not drafted" : "are not drafted. Of each"}: ${why}`);
    if (textHere.length) say(`env ${LIST.format(textHere)} ${textHere.length === 1 ? "is" : "are each"} drafted with the text it has in "${env}". These inputs do not show that it is the same in every environment: check it`);
    if (namedHere.length) {
      say(`env ${LIST.format(namedHere)} ${namedHere.length === 1 ? "is" : "are each"} drafted with the name and key its secret has in "${env}". ` +
        "Where another environment names it otherwise, a [[bundles.placements.secrets]] row on the placement there says how");
    }
    for (const what of assumed) say(what);
    named ||= texts.named();
    for (const note of texts.notes()) say(note);
  }

  for (const [type, count] of Object.entries(imported.skipped ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    tell(`${count} ${type} ${count === 1 ? "resource was" : "resources were"} not read: no mapping describes that type`);
  }

  const body = stringifyToml({
    metadata: { name, version: "0.0.0" },
    bundles,
    ...(connections.length ? { connections } : {}),
  });
  const count = (n, word) => `${n} ${n === 1 ? word : `${word}s`}`;
  // What holds of several bundles is said once, with each of their names.
  const listed = [...Map.groupBy(notes, ({ text }) => text)].map(([text, same]) => noteLine({ of: [...new Set(same.flatMap((note) => note.of))], text }));
  const header = [
    `# DRAFT. Written by \`cloister inspect --draft\` from a rendered ${imported.kind ?? "document"}.`,
    "# Read it before you commit it. Committing it is what makes it a declaration:",
    "# until then it is only what the inputs imply.",
    "#",
    `# ${count(bundles.length, "bundle")}, ${count(connections.length, "connection")}, for env "${env}"${local ? ` and env "${local}"` : ""}.`,
    "# A connection has no minStrength: add one where an edge must be enforced.",
    "# The inputs do not say which bundles call hosts outside the cluster, so none is",
    '# drafted as one: write outside = "any" under [bundles.external] in each that does.',
    "# Nor do they say which programs need root, so none is drafted as one: write",
    "# needsRoot = true there in each that changes a file's owner, or goes on as another user.",
    ...(named ? ["# ${CLOISTER_CONNECTION_…} stands for an address, and each environment has its own (ADR-0078 §5)."] : []),
    ...(keepsValues ? [
      `# --with-values: where a note says so, an env value is as "${env}" has it. It may be`,
      "# a secret that the inputs do not mark as one: read each before you commit it.",
    ] : []),
    ...(leavesValues ? [`# --with-values also drafts each env value that the inputs show, as "${env}" has it.`] : []),
    ...(local ? [`# Next: \`cloister cluster lower --env ${local}\` writes each bundle's manifest for "${local}".`] : []),
    ...(listed.length ? ["#", "# Read these first:", ...listed.map((line) => `#   - ${line}`)] : ["#", "# Nothing in the inputs was left out."]),
    "",
  ];
  return { toml: [...header, ...body.split("\n")].map(printedLine).join("\n"), bundles: bundles.length, connections: connections.length, notes: notes.map(noteLine) };
}
