// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A command's flags, parsed from its declaration in cli/surface.mjs
// (ADR-0077 Part 3, as amended).
//
// cli/surface.mjs is the one declaration of the command line: help, the
// reference docs, the one-file build's `standalone` set and `--help` are all
// read from it. This parses argv against a command's declared flags and
// arguments and nothing else: a flag with a `value` takes one, a flag without
// is a switch, a `repeatable` flag may be given more than once, a declared
// `short` alias (`-y`) means its flag, an absent flag takes its declared
// `default`, and a `required` one must be given (a `required` string says
// why, and the refusal says it too). Declared `arguments` are the
// positionals, in order; only the last may be `repeatable`. An undeclared
// flag, a missing value, a stray argument, a missing required argument, a flag
// given twice and a switch given a value are each refused by name, a flag by
// its declared --long name however it was given. So what a command accepts is
// exactly what its help lists: both are read from the same entry.

import { parseArgs } from "node:util";

import { COMMANDS } from "../surface.mjs";

export class FlagsError extends Error {
  /**
   * @param {string} message
   * @param {string} [flag] the flag the refusal is about, as given, or by its
   *   declared --long name when it is one: a command adds what only it knows
   *   (`cloister init` lists the recipes there are when it is --recipe)
   */
  constructor(message, flag) {
    super(message);
    this.flag = flag;
  }
}

/** The key a flag's value is returned under: `--min-strength` → `minStrength`. */
export const flagKey = (flag) => flag.replace(/^--/, "").replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());

/** The key an argument's value is returned under: `<run-id>` → `runId`. */
export const argumentKey = (name) => flagKey(`--${name.replace(/^<|>$/g, "")}`);

/**
 * Parse `argv`, the arguments after the command's words, as the flags of the
 * declared command `name`.
 *
 * @param {string} name e.g. "cluster graph"
 * @param {string[]} argv
 * @returns {Record<string, string | string[] | boolean | undefined>} each declared flag by its key
 */
export function parseFlags(name, argv) {
  const command = COMMANDS.find((c) => c.name === name);
  if (!command) throw new Error(`flags: no command ${JSON.stringify(name)} is declared in cli/surface.mjs`);
  // A declared `--` is the end of options: what follows is passed through, as
  // `passthrough`, and is not parsed (`cloister run -- <tool> <its args>`).
  const passes = (command.flags ?? []).some((f) => f.flag === "--");
  const declared = (command.flags ?? []).filter((f) => f.flag !== "--");
  const end = passes ? argv.indexOf("--") : -1;
  const passthrough = end === -1 ? [] : argv.slice(end + 1);
  if (end !== -1) argv = argv.slice(0, end);
  const options = {};
  for (const f of declared) {
    if (!f.flag.startsWith("--")) throw new Error(`flags: ${name} declares ${JSON.stringify(f.flag)}, which is not a --long flag`);
    const option = { type: f.value ? "string" : "boolean", multiple: f.repeatable === true };
    if (f.short !== undefined) {
      if (!/^-[a-zA-Z]$/.test(f.short)) throw new Error(`flags: ${name} declares ${f.flag} with short ${JSON.stringify(f.short)}, which is not -<letter>`);
      option.short = f.short.slice(1);
    }
    options[f.flag.slice(2)] = option;
  }
  const args = command.arguments ?? [];
  for (const [index, a] of args.entries()) {
    if (!/^<[a-z][a-z0-9-]*>$/.test(a.name)) throw new Error(`flags: ${name} declares argument ${JSON.stringify(a.name)}, which is not <name>`);
    if (a.repeatable && index !== args.length - 1) throw new Error(`flags: ${name} declares ${a.name} repeatable, and only its last argument can be`);
    if (declared.some((f) => flagKey(f.flag) === argumentKey(a.name))) throw new Error(`flags: ${name} declares both ${a.name} and a flag of the same key`);
  }
  // Parsed for its tokens, which do not depend on the mode: strict mode
  // checks them as `strictRefusal` does, and says why in a message that is no
  // API, so the check is made here, and a refusal is worded from the token.
  // Once none is refused, the values are the ones strict mode returns.
  const { values, positionals, tokens } = parseArgs({ args: argv, options, strict: false, allowPositionals: true, tokens: true });
  const refused = strictRefusal(tokens, options, { allowPositionals: args.length > 0 });
  if (refused !== undefined) {
    const { message, flag } = refusalWords(refused, name);
    throw new FlagsError(message, flag);
  }
  // `--` ends the options only where the command declares it (above). Taken
  // anywhere else, it would make what follows an argument without saying so.
  if (tokens.some((token) => token.kind === "option-terminator")) {
    throw new FlagsError(`unexpected argument "--" for \`cloister ${name}\``);
  }
  // parseArgs keeps the last of a repeated flag. Which one was meant is a
  // guess, so a flag given twice is refused unless it is declared repeatable.
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name) && !options[token.name].multiple) throw new FlagsError(`--${token.name} is given more than once`, `--${token.name}`);
    seen.add(token.name);
  }
  const out = {};
  for (const f of declared) {
    const given = values[f.flag.slice(2)];
    if (given === undefined && f.required) throw new FlagsError(`${f.flag} is required${typeof f.required === "string" ? `: ${f.required}` : ""}`, f.flag);
    out[flagKey(f.flag)] = given !== undefined ? given : f.default !== undefined ? f.default : f.value ? (f.repeatable ? [] : undefined) : false;
  }
  let next = 0;
  for (const a of args) {
    const key = argumentKey(a.name);
    if (a.repeatable) {
      out[key] = positionals.slice(next);
      next = positionals.length;
      if (a.required && out[key].length === 0) throw new FlagsError(`${a.name} is required`);
    } else if (next < positionals.length) {
      out[key] = positionals[next++];
    } else if (a.required) {
      throw new FlagsError(`${a.name} is required`);
    } else {
      out[key] = undefined;
    }
  }
  if (next < positionals.length) {
    throw new FlagsError(`unexpected argument ${JSON.stringify(positionals[next])} for \`cloister ${name}\``);
  }
  if (passes) out.passthrough = passthrough;
  return out;
}

/**
 * A refusal of `strictRefusal`'s in this CLI's words. A flag is named by its
 * declared --long name however it was given, and one that is not declared as
 * it was given; an argument is named whole.
 *
 * @param {{kind: string, token: {name?: string, rawName?: string, value?: string}}} refused
 * @param {string} name the command
 * @returns {{message: string, flag?: string}}
 */
function refusalWords({ kind, token }, name) {
  if (kind === "positional") return { message: `unexpected argument ${JSON.stringify(token.value)} for \`cloister ${name}\`` };
  if (kind === "unknown") return { message: `unknown option ${JSON.stringify(token.rawName)} for \`cloister ${name}\``, flag: token.rawName };
  const flag = `--${token.name}`;
  if (kind === "missing") return { message: `${flag} requires a value`, flag };
  if (kind === "switch") return { message: `${flag} is a switch and takes no value`, flag };
  // "ambiguous": `--env --json`, where the next argument is a flag, so the
  // value is missing.
  return { message: `${flag} requires a value (for one that starts with "-", write ${flag}=<value>)`, flag };
}

/**
 * The first of `tokens` that Node's strict mode refuses, and why, or
 * undefined: an option `options` does not declare ("unknown"), a string
 * option given no value ("missing"), a string option given, as the next
 * argument, a value of two or more characters that starts with "-"
 * ("ambiguous"; given inline, `--env=-x`, it is taken), a switch given a value
 * ("switch"), and an argument where the command takes none ("positional").
 * Strict mode makes these checks token by token, in this order, and refuses
 * the first (`checkOptionUsage`, `checkOptionLikeValue` and the positional
 * check in Node's lib/internal/util/parse_args/parse_args.js);
 * `cli/test/flags.test.mjs` holds each verdict to strict mode's, by its error
 * code, on the Node that runs it.
 *
 * Exported for unit tests.
 *
 * @param {{kind: string, name?: string, rawName?: string, value?: string, inlineValue?: boolean}[]} tokens parseArgs' tokens
 * @param {Record<string, {type: "string" | "boolean"}>} options parseArgs' options
 * @param {{allowPositionals: boolean}} config
 * @returns {{kind: "unknown" | "missing" | "ambiguous" | "switch" | "positional", token: object} | undefined}
 */
export function strictRefusal(tokens, options, { allowPositionals }) {
  for (const token of tokens) {
    if (token.kind === "positional") {
      if (!allowPositionals) return { kind: "positional", token };
      continue;
    }
    if (token.kind !== "option") continue;
    if (!Object.hasOwn(options, token.name)) return { kind: "unknown", token };
    const { type } = options[token.name];
    if (type === "string" && typeof token.value !== "string") return { kind: "missing", token };
    if (type === "boolean" && token.value !== undefined) return { kind: "switch", token };
    if (type === "string" && !token.inlineValue && token.value.length > 1 && token.value.startsWith("-")) {
      return { kind: "ambiguous", token };
    }
  }
  return undefined;
}
