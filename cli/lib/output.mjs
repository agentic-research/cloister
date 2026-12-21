// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The CLI's output: where it writes, and whether it colours what it writes.
// Node styles text itself (`util.styleText`), with the escape codes chalk
// wrote, so the CLI takes no package for it.

import { inspect, styleText } from "node:util";

/** The styles `util.styleText` applies, by the names it takes: Node's own list. */
const STYLES = Object.keys(inspect.colors);

function hasEnv(env, name) {
  return Object.prototype.hasOwnProperty.call(env ?? {}, name);
}

/** What FORCE_COLOR says, when it is set: colour, unless it is 0, false or a number below 1. */
function forcedColour(env) {
  if (!hasEnv(env, "FORCE_COLOR")) return null;
  const raw = String(env.FORCE_COLOR ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "false") return false;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) ? parsed > 0 : true;
}

/**
 * Whether a terminal shows colour. Node gives a terminal's depth in bits, and
 * one bit is two colours, black and white, with none to style in: what it
 * reads `TERM=dumb` as.
 */
function terminalColour(stream, env) {
  if (!stream?.isTTY) return false;
  return typeof stream.getColorDepth !== "function" || stream.getColorDepth(env) >= 4;
}

function colourOn({ stdout, env, colorMode, json }) {
  if (json || colorMode === "never") return false;
  if (colorMode === "always") return true;
  if (hasEnv(env, "NO_COLOR")) return false;
  return forcedColour(env) ?? terminalColour(stdout, env);
}

/**
 * `text` in `formats`, each line on its own, as chalk wrote it: a viewer that
 * resets styles at a line's end keeps them, and empty text stays empty.
 */
function paint(formats, text) {
  if (text === "") return "";
  return text.split(/(\r?\n)/)
    .map((part, i) => (i % 2 === 1 ? part : styleText(formats, part, { validateStream: false })))
    .join("");
}

/**
 * A style: called on text, it applies its formats, and each property names
 * one more (`style.red.bold(text)`). With colour off it returns the text.
 */
function styler(formats, colour) {
  const apply = (text) => (colour && formats.length > 0 ? paint(formats, String(text)) : String(text));
  for (const name of STYLES) {
    Object.defineProperty(apply, name, { get: () => styler([...formats, name], colour) });
  }
  return apply;
}

/** Build one per-invocation renderer; whether it colours is decided once, here. */
export function createOutputContext({
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  colorMode = "auto",
  json = false,
} = {}) {
  const colour = colourOn({ stdout, env, colorMode, json });
  return {
    colorEnabled: colour,
    json,
    style: styler([], colour),
    log(value = "") { stdout.write(`${value}\n`); },
    warn(value = "") { stderr.write(`${value}\n`); },
    error(value = "") { stderr.write(`${value}\n`); },
  };
}
