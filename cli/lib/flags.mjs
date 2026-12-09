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
  let values;
  let positionals;
  let tokens;
  try {
    ({ values, positionals, tokens } = parseArgs({ args: argv, options, strict: true, allowPositionals: args.length > 0, tokens: true }));
  } catch (error) {
    const { message, flag } = sentence(error, name, declared);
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
 * Node's parseArgs errors, in this CLI's words.
 *
 * @param {Error & {code?: string}} error
 * @param {string} name
 * @param {{flag: string, short?: string}[]} declared
 * @returns {{message: string, flag?: string}}
 */
function sentence(error, name, declared) {
  // What Node quotes first: the flag (`'--env <value>'`, `'-r, --recipe
  // <value>'` for one with a short alias, `'-r'`, `'--bogus'`), or the stray
  // argument.
  const quoted = /'([^']+)'/.exec(error.message)?.[1] ?? "";
  const words = quoted.split(/[ ,]+/).filter((word) => word.startsWith("-"));
  const given = words.find((word) => word.startsWith("--")) ?? words[0];
  // A declared short alias is named by its flag, which is what help lists.
  const option = declared.find((f) => f.short === given)?.flag ?? given;
  switch (error.code) {
    case "ERR_PARSE_ARGS_UNKNOWN_OPTION": return { message: `unknown option ${JSON.stringify(option)} for \`cloister ${name}\``, flag: option };
    case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL": return { message: `unexpected argument ${JSON.stringify(quoted)} for \`cloister ${name}\`` };
    case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
      if (/argument missing/.test(error.message)) return { message: `${option} requires a value`, flag: option };
      if (/does not take an argument/.test(error.message)) return { message: `${option} is a switch and takes no value`, flag: option };
      // `--env --json`: the next argument is a flag, so the value is missing.
      if (/ambiguous/.test(error.message)) return { message: `${option} requires a value (for one that starts with "-", write ${option}=<value>)`, flag: option };
      return { message: error.message, flag: option };
    default: return { message: error.message };
  }
}
