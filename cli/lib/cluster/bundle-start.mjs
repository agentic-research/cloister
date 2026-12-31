// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a workload is started with, held to what its bundle declares (ADR-0074
// §4, decision 3): whether it runs until it is stopped, its image, its command
// and arguments, its variables and its limits.
//
// `cloister inspect --env` holds a plan's workload so (facts/report.mjs): it reads
// from the plan what the workload runs, and compares that here. So this file knows
// nothing of a plan, and another reader of workloads compares here too.
//
// Each field is compared exactly. What is found is told to `say(kind, basis)`:
// `evidenced` with what matched, `contradicted` with how the two differ,
// `undeclared` for what the bundle does not declare, and `unknown` with what the
// inputs do not show. It names the field, never the value: an argument or a
// variable may hold an address or worse, and what is said is printed. A limit is
// a number, and both are given.

import { imageRefProblem, parseImageRef } from "../oci-artifact.mjs";
import { addressPieces, envSource, listenAddresses, secretIn, startOf } from "./connections.mjs";
import { LIMIT_FIELDS, limitUnit, limitValue } from "./limits.mjs";
import { addressFlags } from "./worker-connections.mjs";

/**
 * What stands in a workload's text where the bundle's names an address of a
 * connection, by the form it names (ADR-0078 §5). `more` is "" to read as much
 * as can stand there, and "?" to read as little.
 */
const hostGiven = (more) => `(?:[A-Za-z0-9._-]+${more}|\\[[0-9A-Fa-f:.]+\\])`;
const GIVEN = Object.freeze({
  URL: (more) => `[A-Za-z][A-Za-z0-9+.-]*://${hostGiven(more)}(?::[0-9]+${more})?${more}`,
  ADDR: (more) => `${hostGiven(more)}:[0-9]+${more}`,
  HOST: hostGiven,
  PORT: (more) => `[0-9]+${more}`,
});

/**
 * What a workload's `text` holds where the bundle's, `declared`, names an
 * address of a connection: each `{form, connection, text}`, and none where it
 * names none and the two are the same. Null where they differ in what stands
 * around such an address, or hold no address there. An address that could end
 * at more than one place, with another right after it, is given no text.
 *
 * @param {string | Array<string | {form: string, connection: string}>} declared
 *   text, or its pieces (`addressPieces`)
 */
function givenIn(declared, text) {
  const pieces = [declared].flat();
  if (pieces.length === 1) return pieces[0] === text ? [] : null;
  if (typeof text !== "string") return null;
  const read = (more) => {
    const parts = pieces.map((p) => (typeof p === "string" ? p.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&") : `(${GIVEN[p.form](more)})`));
    return new RegExp(`^${parts.join("")}$`).exec(text)?.slice(1);
  };
  const [most, least] = [read(""), read("?")];
  if (most === undefined) return null;
  return pieces.filter((p) => typeof p !== "string").map((p, i) => ({ ...p, text: most[i] === least[i] ? most[i] : null }));
}

/**
 * Say `kind` of a text or a start that is the bundle's but for the addresses
 * `given` there (`givenIn`), unless one of those is not its connection's, or is
 * not known to be: then that. `judge` says which of an address, as
 * `{kind: "evidenced", matched}` or `{kind, reason}`.
 */
function sayWith(given, judge, kind, basis, say) {
  const found = given.map((one) => (one.text === null
    ? { kind: "unknown", reason: "it holds two addresses with nothing between them that says where one ends, so which they are is not known" }
    : judge(one)));
  const off = found.find((f) => f.kind === "contradicted") ?? found.find((f) => f.kind === "unknown");
  if (off) return say(off.kind, { reason: off.reason });
  if (kind !== "evidenced") return say(kind, basis);
  return say(kind, { matched: [...new Set([basis.matched, ...found.map((f) => f.matched)])].join(", and ") });
}

/** How a bundle or a workload runs, in words. */
const RUNS_AS = Object.freeze({ service: "a service, until stopped", job: "a job, to completion" });

/** Whether it runs until it is stopped, or to completion (`runs`). */
export function compareRunning(external, runs, say) {
  const declared = external.runs === "job" ? "job" : "service";
  if (runs === declared) say("evidenced", { matched: `both run as ${RUNS_AS[declared]}` });
  else say("contradicted", { reason: `the bundle runs as ${RUNS_AS[declared]}, and the workload as ${RUNS_AS[runs] ?? runs}` });
}

/**
 * Whether `part` is what `list` holds from `from` on, item for item: what is
 * given for the addresses the bundle's items name (`givenIn`), or null where an
 * item differs. One of the two is the bundle's, its arguments in pieces, and
 * the other the workload's.
 */
function alike(list, part, from) {
  const given = part.map((item, i) => (Array.isArray(item) ? givenIn(item, list[from + i]) : givenIn(list[from + i], item)));
  return given.includes(null) ? null : given.flat();
}
const sameList = (a, b) => (a.length === b.length ? alike(a, b, 0) : null);
const startsWith = (list, prefix) => (prefix.length <= list.length ? alike(list, prefix, 0) : null);
const endsWith = (list, suffix) => (suffix.length <= list.length ? alike(list, suffix, list.length - suffix.length) : null);

/**
 * The bundle's start, each argument in pieces (`addressPieces`): its own ports
 * are where this environment has them listen, and the address of a connection
 * is the workload's to give.
 */
function declaredStart({ bundle, env }) {
  const { external } = bundle.kind;
  const addresses = listenAddresses(bundle, env);
  return { ...startOf({ ...external, args: [] }), args: (external.args ?? []).map((arg, i) => addressPieces(arg, `args[${i}]`, addresses)) };
}

/** Why a variable bound to a connection differs, where its address is the connection's. */
export const PATH_DIFFERS = "the path after the address differs";

/**
 * A variable the bundle declares, beside what the workload sets it to: where its
 * value comes from in `env` (`envSource`), and then the secret's name and its key
 * or version, or the text. Says nothing of a row bound to a connection whose
 * variable is text, and returns false: how an address is held to a connection
 * depends on what else the inputs show, so that is the caller's.
 *
 * @param {object} row one of the bundle's env rows
 * @param {{text?: string, secret?: string, key?: string} | undefined} variable its
 *   text, or the secret it is read from and the key or version ("" where none is
 *   named). Undefined where the workload does not set it
 * @param {{bundle: object, env: string, judge: Function}} held the bundle, the
 *   environment, and what says whether an address the workload is given is its
 *   connection's (`sayWith`)
 */
export function compareVariable(row, variable, { bundle, env, judge }, say) {
  if (variable === undefined) {
    say("contradicted", { reason: "the bundle sets it, and the workload does not" });
    return true;
  }
  const source = envSource(row, bundle, env);
  const unsaid = (what) => `, and no [[bundles.placements.secrets]] row says ${what} in "${env}"`;
  if (source === "secret") {
    // The secret as this environment calls it, and the key or version read
    // there: its placement's, where a secrets row gives them, else the
    // row's (secretIn). A row that names no key reads the one every
    // placement reads for it (secretKeyOf). A workload that names none
    // reads its platform's, which Cloud Run's reference does not state.
    const want = secretIn(row, bundle, env);
    if (variable.secret === undefined) {
      say("contradicted", { reason: `${want.placed.secret ? "its placement here" : "the bundle"} reads it from a secret, and the workload sets it as text` });
    } else if (variable.secret !== want.secret) {
      say("contradicted", { reason: want.placed.secret ? "it reads another secret than its placement here names" : `it reads another secret${unsaid("its secret goes by another name")}` });
    } else if (variable.key === "") {
      say("unknown", { reason: "the workload names no key or version of its secret, and these inputs do not show which one it reads" });
    } else if (variable.key === want.key) {
      const secret = want.placed.secret ? "the secret its placement here names" : "the same secret";
      const key = want.placed.key ? "the key or version its placement here names" : (row.secretKey ?? "") === "" ? "the key or version a row that names none reads" : "the same key or version";
      say("evidenced", { matched: `${secret}, at ${key}` });
    } else {
      say("contradicted", { reason: want.placed.key ? "it reads another key or version of its secret than its placement here names" : `it reads another key or version of its secret${unsaid("another is read")}` });
    }
    return true;
  }
  if (variable.secret !== undefined) {
    const declares = source === "connection" ? `the bundle binds it to connection "${row.connection}"` : "the bundle sets it as text";
    say("contradicted", { reason: `${declares}, the workload reads it from a secret${unsaid("it is read from one")}` });
    return true;
  }
  if (source !== "value") return false;
  const given = givenIn(addressPieces(row.value ?? "", `env "${row.name}"`, listenAddresses(bundle, env)), variable.text);
  if (given === null) say("contradicted", { reason: "its text differs" });
  else sayWith(given, judge, "evidenced", { matched: "the same text" }, say);
  return true;
}

/**
 * What a limit given other than as text is: "a number" (a quantity may be
 * one, as `cpu = 1` in a manifest), or "a value that is not text".
 */
export const untextedForm = (stated) => (typeof stated === "number" ? "a number" : "a value that is not text");

/**
 * Each CPU and memory limit, held to the bundle's by number, exactly (ADR-0088
 * §5): "0.5" and "500m" are the same limit. A limit is a number, not a secret,
 * so a finding gives both values.
 *
 * A limit the workload does not state is the platform's default, which no
 * input shows, so it is not known to differ. One it states that ADR-0088 §2
 * cannot read as one exact number is not known either: the platform rounds or
 * caps it, or reads it in other units. A limit the bundle does not declare is
 * compared only to say the workload has one.
 */
export function compareLimits(external, bundle, run, say) {
  const limits = bundle.limits ?? { stated: {}, withheld: {} };
  for (const field of LIMIT_FIELDS) {
    const declared = external.limits?.[field] ?? "";
    const one = (kind, basis) => say(field, kind, basis);
    if (!run.reads.limits) {
      if (declared !== "") one("unknown", { reason: "the mapping does not read limits for this kind of workload" });
      continue;
    }
    if (limits.blocks !== undefined) {
      if (declared !== "") one("unknown", { reason: `its container has ${limits.blocks} resources blocks, so which limit it is given is not known` });
      continue;
    }
    // A limit not read, where the bundle declares none, is not reported, as
    // an env value or a port not read is not: there is nothing to hold it to.
    const why = limits.withheld[field] ?? limits.withheld[""];
    if (why !== undefined) {
      if (declared !== "") one("unknown", { reason: `the workload's ${field} limit is ${why} and was not read` });
      continue;
    }
    if (!Object.hasOwn(limits.stated, field)) {
      if (declared !== "") one("unknown", { reason: `the workload states no ${field} limit, so the platform's default applies, which these inputs do not show` });
      continue;
    }
    const stated = limits.stated[field];
    if (declared === "") {
      one("undeclared", { reason: typeof stated === "string" ? `the workload's ${field} limit is "${stated}", and the bundle declares none` : `the workload states a ${field} limit, and the bundle declares none` });
      continue;
    }
    if (typeof stated !== "string") {
      one("unknown", { reason: `the workload gives its ${field} limit as ${untextedForm(stated)}, which is not read exactly: a quantity is read from its text, so write it as a string` });
      continue;
    }
    const theirs = limitValue(field, stated);
    if (theirs.refused) {
      one("unknown", { reason: `the workload's ${field} limit "${stated}" ${theirs.refused}, so the number it is given is not known exactly` });
      continue;
    }
    const ours = limitValue(field, declared).amount;
    if (ours === theirs.amount) one("evidenced", { matched: stated === declared ? `the same limit, "${declared}"` : `the same number: "${declared}" and "${stated}" are ${ours} ${limitUnit(field)}` });
    else one("contradicted", { reason: `the bundle's ${field} limit is "${declared}" (${ours} ${limitUnit(field)}), and the workload's is "${stated}" (${theirs.amount} ${limitUnit(field)})` });
  }
}

/**
 * The image: by digest where both sides give one, since a registry path is
 * per environment and a digest is not. Otherwise only the same reference is
 * evidence, and a different one is not known to be a different image. The
 * bundle's image is the one every placement runs (`decidedImage`): the
 * operator's, else the one its inputs name.
 *
 * `locked` (`inspect --locked`) holds the workload as a locked run holds what
 * it starts (ADR-0083 §5): only the digest cluster.toml writes or
 * cluster.lock.toml pins for its bundle is evidence, and any other image is
 * contradicted, the same reference without a digest among them. An image the
 * inputs do not show stays unknown, since whether a digest pins it is not
 * known.
 */
export function compareImage({ source, linked }, bundle, run, say, locked = false) {
  if (!run.reads.image) return say("unknown", { reason: "the mapping does not read its image" });
  if (bundle.imageWithheld) return say("unknown", { reason: `its image is ${bundle.imageWithheld} and was not read` });
  if (bundle.image === "") return say("unknown", { reason: "these inputs do not show its image" });
  // An image no digest pins: not known to be another, and refused when locked.
  const unpinned = (why, unlocked = why) => (locked
    ? say("contradicted", { reason: `${why}, and --locked holds a workload only to the digest cluster.toml writes or cluster.lock.toml pins for its bundle (ADR-0083 §5)` })
    : say("unknown", { reason: unlocked }));
  if (source === null) {
    return unpinned(linked.size > 1
      ? `cluster.toml writes no image for the bundle, and the inputs that run in it name ${linked.size} images: a bundle runs one, and nothing decides which`
      : "cluster.toml writes no image for the bundle, and no input that runs in it has one in cluster.lock.toml");
  }
  // The workload's image is read as Docker reads it (ADR-0083 §2): one
  // cloister does not read names nothing to compare with. The reason names
  // no value, as no finding does.
  if (imageRefProblem(bundle.image) !== null) {
    return unpinned("the workload's image is not a reference cloister reads: Docker refuses it, or its digest is not sha256 (ADR-0083 §2)");
  }
  const ours = source.ref;
  const ourDigest = parseImageRef(ours).digest;
  const theirDigest = parseImageRef(bundle.image).digest;
  if (ourDigest && theirDigest) {
    return ourDigest === theirDigest
      ? say("evidenced", { matched: "the same digest", label: "image (by digest)" })
      : say("contradicted", { reason: "it runs another digest" });
  }
  // The same text with a digest on one side has it on both, above.
  if (ours === bundle.image) {
    return locked
      ? unpinned("neither side pins its image by digest")
      : say("evidenced", { matched: "the same reference; neither side pins it by digest", label: "image (by reference: no digest)" });
  }
  const across = "and a reference is not compared across placements: a registry path is per environment";
  if (ourDigest) return unpinned("the workload's image gives no digest", `the workload's image gives no digest, ${across}`);
  const bundleUnpinned = "the bundle's image is not pinned by digest (`cloister cluster resolve` pins one that names a registry)";
  return unpinned(bundleUnpinned, `${bundleUnpinned}, ${across}`);
}

/**
 * The command and arguments it is started with, compared as the two would
 * start on the workload's platform, from the same image. A start takes one of
 * four shapes, and only the first is written out in whole:
 *
 *   command and arguments   the command, then the arguments, and nothing of
 *                           the image's
 *   a command alone         the command, then what the platform passes a
 *                           command given no arguments: nothing, or the
 *                           image's own (Cloud Run's reference says the
 *                           image's CMD "is used if this is not provided" of
 *                           `args`, and does not say what a `command` without
 *                           them runs; Kubernetes leaves it to the runtime)
 *   arguments alone         the image's entrypoint, then the arguments
 *   neither                 the image's entrypoint, then its own arguments
 *
 * The image's entrypoint and arguments are in the image, not in these inputs.
 * Two starts are evidenced only where they are the same for any image and
 * either reading of a command alone, contradicted only where they differ for
 * every one, and unknown otherwise. So a command of two words and no
 * arguments is not known to be a command of one and an argument: the first
 * may be followed by the image's arguments, and the second is not.
 *
 * `held` is as `compareVariable` takes it.
 */
export function compareCommand(held, run, say) {
  if (!run.reads.command || !run.reads.args) return say("unknown", { reason: "the mapping does not read its command and arguments" });
  const unread = [["command", run.commandWithheld], ["arguments", run.argsWithheld]].filter(([, why]) => why);
  if (unread.length) return say("unknown", { reason: `${unreadPhrase(unread)}, so what it is started with is not known` });
  // A reference kubelet expands from what these inputs do not show.
  const expanded = run.commandUnknown ?? run.argsUnknown;
  if (expanded) return say("unknown", { reason: `${expanded}, so what it is started with is not known` });
  const SHAPES = ["whole", "command", "args", "image"];
  const start = (who, command, args) => ({ who, command, args, argv: [...command, ...args], shape: SHAPES[(command.length ? 0 : 2) + (args.length ? 0 : 1)] });
  const declared = declaredStart(held);
  const bundle = start("bundle", declared.command, declared.args);
  const workload = start("workload", run.command, run.args);
  const found = (given, kind, basis) => sayWith(given, held.judge, kind, basis, say);
  const same = [sameList(bundle.command, workload.command), sameList(bundle.args, workload.args)];
  if (!same.includes(null)) {
    if (bundle.command.length) return found(same.flat(), "evidenced", { matched: "the same command and arguments" });
    return found(same.flat(), "evidenced", { matched: bundle.args.length ? "both run the image's entrypoint, with the same arguments" : "both run the image's entrypoint, with the image's own arguments" });
  }
  // The two in the order of SHAPES, so each pair below is named once.
  const [x, y] = [bundle, workload].sort((a, b) => SHAPES.indexOf(a.shape) - SHAPES.indexOf(b.shape));
  const notShown = (what, given = []) => found(given, "unknown", { reason: `${what}, which these inputs do not show` });
  switch (`${x.shape}/${y.shape}`) {
    case "whole/whole": {
      const given = sameList(x.argv, y.argv);
      return given === null ? say("contradicted", { reason: "its command and arguments differ" }) : found(given, "evidenced", { matched: "the same command and arguments" });
    }
    case "whole/command": {
      // y's command, then nothing or the image's arguments, is x's start only
      // if x's start begins with it.
      const given = startsWith(x.argv, y.command);
      if (given === null) return say("contradicted", { reason: `the ${y.who} sets its command and no arguments, and the ${x.who}'s start does not begin with that command` });
      return found(given, "unknown", { reason: `the ${y.who} sets its command and no arguments, and these inputs do not show whether the image's own arguments follow it` });
    }
    case "whole/args": {
      // The image's entrypoint, then y's arguments, is x's start only if x's
      // start ends with them.
      const given = endsWith(x.argv, y.args);
      if (given === null) return say("contradicted", { reason: `the ${x.who} sets its command, and the ${y.who} runs the image's entrypoint with arguments the ${x.who}'s start does not end with, so no entrypoint makes them the same` });
      return notShown(`the ${x.who} sets its command, and the ${y.who} runs the image's entrypoint`, given);
    }
    case "whole/image":
    case "command/args":
    case "command/image":
      return notShown(`the ${x.who} sets its command, and the ${y.who} runs the image's entrypoint`);
    case "command/command":
      return say("contradicted", { reason: "its command differs, and neither passes arguments" });
    case "args/args":
      return say("contradicted", { reason: "its arguments differ" });
    case "args/image":
      return notShown(`the ${x.who} passes arguments to the image's entrypoint, and the ${y.who} runs it with the image's own`);
  }
  throw new Error(`no comparison of a start shaped ${x.shape} with one shaped ${y.shape}`);
}

/** "its command is marked sensitive", joined for each part not read. */
function unreadPhrase(parts) {
  return parts.map(([part, why]) => `its ${part} ${part.endsWith("s") ? "are" : "is"} ${why}`).join(", and ");
}

/**
 * The start of a bundle that runs a workerd of its own: its args, then the
 * address of each binding that leaves the workerd, which every placement
 * appends (`hostStart`, ADR-0075 §14). The command is held to the bundle's as
 * any bundle's is (`compareCommand`), over the arguments before those
 * addresses. One more argument there is a start the bundle does not declare.
 *
 * Returns `{ flags, after }`, every address its command line gives
 * (`addressFlags`) and the ones given after the bundle's args, or `{ unread }`,
 * why which arguments they are is not known.
 */
export function compareHostStart(held, run, say) {
  // The addresses are arguments, so a command not read leaves them read.
  const unread = !run.reads.args ? "the mapping does not read its arguments"
    : run.argsWithheld ? `its arguments are ${run.argsWithheld}, so the addresses they give are not known`
      : run.argsUnknown ? `${run.argsUnknown}, so the addresses they give are not known` : null;
  if (unread !== null) {
    compareCommand(held, run, say);
    return { unread };
  }
  const { args } = declaredStart(held);
  if (startsWith(run.args, args) === null) {
    compareCommand(held, run, say);
    return { unread: "its arguments do not begin with the bundle's args, so which of them give workerd the addresses is not read" };
  }
  const flags = addressFlags(run.args);
  const after = flags.filter((f) => f.at >= args.length);
  const others = run.args.length - args.length - after.reduce((n, f) => n + f.length, 0);
  if (others > 0) {
    say("contradicted", {
      reason: `after the bundle's args it passes ${others === 1 ? "an argument" : `${others} arguments`} that ${others === 1 ? "is" : "are"} no ` +
        "address workerd gives an external service, and a placement appends only those (ADR-0075 §14)",
    });
  } else {
    compareCommand(held, { ...run, args: run.args.slice(0, args.length) }, say);
  }
  return { flags, after };
}
