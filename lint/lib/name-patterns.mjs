// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a pattern says of the end of the names it matches: the endings a
// regular expression, a glob or a git pathspec requires of every name it
// matches. lint/structured-parse.mjs reads them where a program selects the
// files it reads by a pattern, to say what format those files are in.
//
// Each reader answers with endings, one of which every name the pattern
// matches ends with, or null when it can read none. It reads the pattern's
// own syntax from the end back, and stops at the first part whose text it
// cannot list: a wildcard, a part that repeats without bound, a class it
// cannot enumerate, a backreference. So it may answer with fewer characters
// than the pattern says, and never with an ending a matching name lacks:
// `\.ya?ml$` is read to ".yaml" or ".yml", and a reader that stopped sooner
// would answer "ml", which every name it matches still ends with.

/** The most endings a reader lists; where reading further back would list more, it stops. */
export const LIMIT = 64;

const NOTHING_READ = new Set([""]);

/** Each string of `a` followed by each of `b`, or null past LIMIT. */
function product(a, b) {
  const out = new Set();
  for (const x of a) {
    for (const y of b) {
      out.add(x + y);
      if (out.size > LIMIT) return null;
    }
  }
  return out;
}

function union(a, b) {
  const out = new Set([...a, ...b]);
  return out.size > LIMIT ? null : out;
}

const range = (from, to) => {
  const out = new Set();
  for (let c = from.codePointAt(0); c <= to.codePointAt(0); c++) out.add(String.fromCodePoint(c));
  return out;
};
const DIGITS = range("0", "9");
const WORD = new Set([...range("a", "z"), ...range("A", "Z"), ...DIGITS, "_"]);

// ── Regular expressions ─────────────────────────────────────────────────────
//
// The syntax of ECMAScript's patterns (ECMA-262 §22.2.1, with Annex B outside
// unicode mode), read into alternatives, sequences, and terms that each match
// a known set of strings (`set`, or null when the reader cannot list it).

function parseRegex(source, unicode, unicodeSets) {
  let i = 0;
  const fail = () => {
    throw new SyntaxError(`unreadable pattern /${source}/ at ${i}`);
  };
  const chars = (set) => ({ type: "chars", set });
  const one = (c) => chars(new Set([c]));

  const quantifierAt = (at) => {
    const c = source[at];
    if (c === "*") return { min: 0, max: Infinity, end: at + 1 };
    if (c === "+") return { min: 1, max: Infinity, end: at + 1 };
    if (c === "?") return { min: 0, max: 1, end: at + 1 };
    if (c !== "{") return null;
    const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(at));
    if (!m) return null;
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
    if (max < min) fail();
    return { min, max, end: at + m[0].length };
  };

  /** An escape after its backslash: a character, a set of them, or a set the reader cannot list. */
  const escape = (inClass) => {
    const e = source[i];
    if (e === undefined) fail();
    i++;
    switch (e) {
      case "d": return DIGITS;
      case "w": return WORD;
      case "D": case "W": case "s": case "S": return null;
      case "t": return new Set(["\t"]);
      case "n": return new Set(["\n"]);
      case "v": return new Set(["\v"]);
      case "f": return new Set(["\f"]);
      case "r": return new Set(["\r"]);
      case "b": if (inClass) return new Set(["\b"]); break;
      case "-": if (inClass && unicode) return new Set(["-"]); break;
      case "0": if (!/[0-9]/.test(source[i] ?? "")) return new Set(["\0"]); return null;
      case "c": {
        const letter = source[i];
        if (letter !== undefined && /[A-Za-z]/.test(letter)) {
          i++;
          return new Set([String.fromCharCode(letter.charCodeAt(0) % 32)]);
        }
        return null;
      }
      case "x": {
        const hex = source.slice(i, i + 2);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          i += 2;
          return new Set([String.fromCharCode(parseInt(hex, 16))]);
        }
        return unicode ? fail() : new Set(["x"]);
      }
      case "u": {
        if (unicode && source[i] === "{") {
          const end = source.indexOf("}", i);
          const hex = end === -1 ? "" : source.slice(i + 1, end);
          if (!/^[0-9a-fA-F]+$/.test(hex)) fail();
          i = end + 1;
          return new Set([String.fromCodePoint(parseInt(hex, 16))]);
        }
        const hex = source.slice(i, i + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          i += 4;
          // In unicode mode a lead surrogate and the escape after it are one code point: not listed.
          if (unicode && /^[dD][89abAB]/.test(hex)) return null;
          return new Set([String.fromCharCode(parseInt(hex, 16))]);
        }
        return unicode ? fail() : new Set(["u"]);
      }
      case "p": case "P":
        if (unicode) {
          if (source[i] !== "{" || source.indexOf("}", i) === -1) fail();
          i = source.indexOf("}", i) + 1;
          return null;
        }
        break;
      case "k":
        // A named backreference, or (outside unicode mode, with no named group) the letter.
        return null;
      default:
        // A backreference, or outside unicode mode an octal escape: neither is listed.
        if (/[1-9]/.test(e)) return null;
    }
    if (unicode && !"^$\\.*+?()[]{}|/".includes(e)) fail();
    return new Set([e]);
  };

  /** A class's members, or null; with `v`, set operations and nested classes are not read. */
  const charClass = () => {
    const start = i;
    i++;
    if (unicodeSets) {
      let depth = 1;
      let j = i;
      let plain = true;
      for (; j < source.length && depth > 0; j++) {
        const c = source[j];
        if (c === "\\") {
          if (source[j + 1] === "q") plain = false;
          j++;
        } else if (c === "[") {
          depth++;
          plain = false;
        } else if (c === "]") {
          depth--;
        } else if ((c === "-" && source[j + 1] === "-") || (c === "&" && source[j + 1] === "&")) {
          plain = false;
        }
      }
      if (depth > 0) fail();
      if (!plain) {
        i = j;
        return chars(null);
      }
      i = start + 1;
    }
    const negated = source[i] === "^";
    if (negated) i++;
    let set = new Set();
    let known = !negated;
    const member = () => {
      if (source[i] === "\\") {
        i++;
        const s = escape(true);
        return s !== null && s.size === 1 ? { char: [...s][0] } : { set: s };
      }
      const c = String.fromCodePoint(source.codePointAt(i));
      i += c.length;
      return { char: c };
    };
    while (source[i] !== "]") {
      if (i >= source.length) fail();
      const from = member();
      if (source[i] === "-" && source[i + 1] !== "]" && i + 1 < source.length) {
        i++;
        const to = member();
        if (from.char === undefined || to.char === undefined) {
          if (unicode) fail();
          known = false;
          continue;
        }
        if (from.char.codePointAt(0) > to.char.codePointAt(0)) fail();
        if (to.char.codePointAt(0) - from.char.codePointAt(0) >= LIMIT) known = false;
        else set = union(set, range(from.char, to.char)) ?? (known = false, set);
      } else if (from.char !== undefined) {
        set.add(from.char);
      } else if (from.set) {
        set = union(set, from.set) ?? (known = false, set);
      } else {
        known = false;
      }
    }
    i++;
    return chars(known && set.size <= LIMIT ? set : null);
  };

  const atom = () => {
    const c = source[i];
    if (c === ".") {
      i++;
      return chars(null);
    }
    if (c === "(") {
      i++;
      let capture = true;
      if (source[i] === "?") {
        const modifiers = /^\?[ims]*(-[ims]+)?:/.exec(source.slice(i));
        if (source[i + 1] === "<") {
          const end = source.indexOf(">", i);
          if (end === -1) fail();
          i = end + 1;
        } else if (modifiers) {
          i += modifiers[0].length;
          capture = false;
        } else {
          fail();
        }
      }
      const body = disjunction();
      if (source[i] !== ")") fail();
      i++;
      return { type: "group", body, capture };
    }
    if (c === "[") return charClass();
    if (c === "\\") {
      i++;
      return chars(escape(false));
    }
    if (c === "*" || c === "+" || c === "?" || c === ")" || c === "|" || c === undefined) fail();
    if (c === "{" && (unicode || quantifierAt(i))) fail();
    if ((c === "}" || c === "]") && unicode) fail();
    const char = String.fromCodePoint(source.codePointAt(i));
    i += char.length;
    return one(char);
  };

  const quantified = (inner) => {
    const q = quantifierAt(i);
    if (!q) return inner;
    if (inner.type === "assert") fail();
    i = q.end;
    if (source[i] === "?") i++;
    return { type: "repeat", min: q.min, max: q.max, term: inner };
  };

  const term = () => {
    const c = source[i];
    if (c === "^" || c === "$") {
      i++;
      return { type: "assert", kind: c };
    }
    if (c === "\\" && (source[i + 1] === "b" || source[i + 1] === "B")) {
      i += 2;
      return { type: "assert", kind: source[i - 1] };
    }
    if (c === "(" && source[i + 1] === "?" && (source[i + 2] === "=" || source[i + 2] === "!" ||
      (source[i + 2] === "<" && (source[i + 3] === "=" || source[i + 3] === "!")))) {
      i += source[i + 2] === "<" ? 4 : 3;
      disjunction();
      if (source[i] !== ")") fail();
      i++;
      // A lookaround matches no text, quantified (Annex B allows a lookahead to be) or not.
      const look = { type: "look" };
      const q = quantifierAt(i);
      if (q) {
        if (unicode) fail();
        i = q.end;
        if (source[i] === "?") i++;
      }
      return look;
    }
    return quantified(atom());
  };

  const alternative = () => {
    const terms = [];
    while (i < source.length && source[i] !== "|" && source[i] !== ")") terms.push(term());
    return { type: "seq", terms };
  };
  function disjunction() {
    const alternatives = [alternative()];
    while (source[i] === "|") {
      i++;
      alternatives.push(alternative());
    }
    return { type: "alt", alternatives };
  }

  const tree = disjunction();
  if (i !== source.length) fail();
  return tree;
}

/** Every string a part of a pattern matches, or null when they are not few and known. */
function strings(node) {
  switch (node.type) {
    case "chars":
      return node.set;
    case "assert":
    case "look":
      // An assertion matches no text; its condition only makes the strings fewer.
      return NOTHING_READ;
    case "group":
      return strings(node.body);
    case "alt": {
      let out = new Set();
      for (const alternative of node.alternatives) {
        const s = strings(alternative);
        out = s && union(out, s);
        if (!out) return null;
      }
      return out;
    }
    case "seq": {
      let out = NOTHING_READ;
      for (const t of node.terms) {
        const s = strings(t);
        out = s && product(out, s);
        if (!out) return null;
      }
      return out;
    }
    case "repeat": {
      const s = strings(node.term);
      if (!s || node.max === Infinity || node.max > LIMIT) return null;
      let out = node.min === 0 ? NOTHING_READ : new Set();
      let power = NOTHING_READ;
      for (let k = 1; k <= node.max; k++) {
        power = product(power, s);
        if (!power) return null;
        if (k >= node.min) out = union(out, power);
        if (!out) return null;
      }
      return out;
    }
    default:
      return null;
  }
}

/** The endings a sequence that ends in `$` requires, read back from the `$`. */
function anchoredEndings(seq) {
  const { terms } = seq;
  const last = terms[terms.length - 1];
  if (!last || last.type !== "assert" || last.kind !== "$") return null;
  return textEndings(terms.slice(0, -1));
}

/** The endings of the text a sequence of terms matches, read back from its last. */
function textEndings(terms) {
  let endings = NOTHING_READ;
  for (let k = terms.length - 1; k >= 0; k--) {
    const t = terms[k];
    if (t.type === "assert" && t.kind === "^") break;
    const s = strings(t);
    const next = s && product(s, endings);
    if (next) {
      endings = next;
      continue;
    }
    // A part whose strings are not few and known still ends as its own last
    // part does: read back into it, and stop there.
    const tail = tailEndings(t);
    const longer = tail && product(tail, endings);
    if (longer) endings = longer;
    break;
  }
  return endings;
}

/**
 * What every string one part matches ends with, read back into the part: a
 * group's or a choice's, the endings of each alternative, and a part that
 * repeats at least once, the endings of one repetition. Null for any other.
 */
function tailEndings(t) {
  switch (t.type) {
    case "group":
      return tailEndings(t.body);
    case "alt": {
      let out = new Set();
      for (const alternative of t.alternatives) {
        out = union(out, textEndings(alternative.terms));
        if (!out) return null;
      }
      return out;
    }
    case "repeat":
      return t.min >= 1 ? (strings(t.term) ?? tailEndings(t.term)) : null;
    default:
      return null;
  }
}

/**
 * The endings a regular expression requires of every string it matches
 * (what `test` and `exec` accept), or null when it requires none the reader
 * can read: an alternative that does not end in `$`, or the `m` flag, under
 * which `$` matches before a line terminator too.
 *
 * @param {string} source  the pattern, as a literal or `RegExp`'s `source` writes it
 * @param {string} [flags]
 * @returns {string[] | null}
 */
export function regexEndings(source, flags = "") {
  if (flags.includes("m")) return null;
  let tree;
  try {
    tree = parseRegex(source, flags.includes("u") || flags.includes("v"), flags.includes("v"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  let out = new Set();
  for (const alternative of tree.alternatives) {
    const endings = anchoredEndings(alternative);
    if (!endings || endings.has("")) return null;
    out = union(out, endings);
    if (!out) return null;
  }
  return [...out];
}

/**
 * The endings of the text a regular expression's match captures: the whole
 * match, and each capturing group, any of which a program may take as a
 * name. What a part of a match captures ends where the pattern that matched
 * it does, so each is read back from that pattern's end, anchored or not.
 * Null when one of them has none the reader can read.
 *
 * @param {string} source  the pattern, as a literal or `RegExp`'s `source` writes it
 * @param {string} [flags]
 * @returns {string[] | null}
 */
export function captureEndings(source, flags = "") {
  let tree;
  try {
    tree = parseRegex(source, flags.includes("u") || flags.includes("v"), flags.includes("v"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parts = [tree];
  const visit = (node) => {
    if (node.type === "group") {
      if (node.capture) parts.push(node.body);
      visit(node.body);
    } else if (node.type === "alt") {
      node.alternatives.forEach(visit);
    } else if (node.type === "seq") {
      node.terms.forEach(visit);
    } else if (node.type === "repeat") {
      visit(node.term);
    }
  };
  visit(tree);
  let out = new Set();
  for (const part of parts) {
    for (const alternative of part.alternatives) {
      const endings = textEndings(alternative.terms);
      if (!endings || endings.has("")) return null;
      out = union(out, endings);
      if (!out) return null;
    }
  }
  return [...out];
}

// ── Globs and git pathspecs ─────────────────────────────────────────────────

/** A glob's parts, in order: text it lists, or a part it does not (`null`). */
function globParts(pattern, braces, from = 0, inBrace = false) {
  const parts = [];
  let i = from;
  const listed = (set) => parts.push(set);
  while (i < pattern.length) {
    const c = pattern[i];
    if (inBrace && (c === "," || c === "}")) break;
    if (c === "\\") {
      listed(new Set([pattern[i + 1] ?? "\\"]));
      i += 2;
    } else if ((c === "*" || c === "?" || c === "+" || c === "@" || c === "!") && pattern[i + 1] === "(" && braces) {
      // An extended glob (node:fs's glob reads them): not listed.
      let depth = 0;
      let j = i + 1;
      for (; j < pattern.length; j++) {
        if (pattern[j] === "\\") j++;
        else if (pattern[j] === "(") depth++;
        else if (pattern[j] === ")" && --depth === 0) break;
      }
      listed(null);
      i = j + 1;
    } else if (c === "*" || c === "?") {
      listed(null);
      i++;
    } else if (c === "[") {
      const end = classEnd(pattern, i);
      if (end === -1) {
        listed(new Set(["["]));
        i++;
        continue;
      }
      listed(globClass(pattern.slice(i + 1, end)));
      i = end + 1;
    } else if (c === "{" && braces) {
      const brace = braceAt(pattern, i);
      if (brace === null) {
        listed(new Set(["{"]));
        i++;
        continue;
      }
      let set = new Set();
      for (const alternative of brace.alternatives) {
        const s = alternative.reduce((acc, part) => acc && part && product(acc, part), NOTHING_READ);
        set = s && union(set, s);
        if (!set) break;
      }
      listed(set);
      i = brace.end;
    } else {
      listed(new Set([c]));
      i++;
    }
  }
  return { parts, end: i };

  function braceAt(text, at) {
    // `{a,b}` lists alternatives; `{a}` and `{a..b}` are not read as lists.
    const alternatives = [];
    let j = at + 1;
    for (;;) {
      const { parts: alternative, end } = globParts(text, braces, j, true);
      alternatives.push(alternative);
      if (text[end] === ",") {
        j = end + 1;
        continue;
      }
      if (text[end] !== "}") return null;
      // `{a}` is the text it is; `{1..3}` and `{a..c}` list a sequence, which is not read.
      if (alternatives.length < 2) return text.slice(at + 1, end).includes("..") ? { alternatives: [[null]], end: end + 1 } : null;
      return { alternatives, end: end + 1 };
    }
  }
}

function classEnd(pattern, at) {
  let j = at + 1;
  if (pattern[j] === "!" || pattern[j] === "^") j++;
  if (pattern[j] === "]") j++;
  for (; j < pattern.length; j++) {
    if (pattern[j] === "\\") j++;
    else if (pattern[j] === "[" && pattern[j + 1] === ":") {
      const close = pattern.indexOf(":]", j + 2);
      if (close === -1) return -1;
      j = close + 1;
    } else if (pattern[j] === "]") return j;
  }
  return -1;
}

/** A glob class's members, or null for a negated class, a named one, or more than LIMIT. */
function globClass(body) {
  if (body.startsWith("!") || body.startsWith("^") || body.includes("[:")) return null;
  let set = new Set();
  for (let j = 0; j < body.length; j++) {
    let c = body[j];
    if (c === "\\") c = body[++j];
    if (body[j + 1] === "-" && j + 2 < body.length) {
      let to = body[j + 2];
      j += 2;
      if (to === "\\") to = body[++j];
      if (c > to || to.codePointAt(0) - c.codePointAt(0) >= LIMIT) return null;
      set = union(set, range(c, to));
    } else {
      set = union(set, new Set([c]));
    }
    if (!set) return null;
  }
  return set.size > 0 ? set : null;
}

function partsEndings(parts) {
  let endings = NOTHING_READ;
  for (let k = parts.length - 1; k >= 0; k--) {
    const next = parts[k] && product(parts[k], endings);
    if (!next) break;
    endings = next;
  }
  return endings.has("") ? null : [...endings];
}

/**
 * The endings a glob requires of the paths it matches (node:fs's `glob` and
 * `globSync`: `*`, `?`, classes, `{a,b}` and extended globs), or null when it
 * ends in a part the reader does not list.
 *
 * @param {string} pattern
 * @returns {string[] | null}
 */
export function globEndings(pattern) {
  // A leading `!` negates a pattern and a leading `#` comments it out, in the globs that read them.
  if (pattern.startsWith("!") || pattern.startsWith("#")) return null;
  return partsEndings(globParts(pattern, true).parts);
}

/**
 * The endings a git pathspec requires of the paths `git ls-files` lists for
 * it, or null. A pathspec with a wildcard matches the paths fnmatch(3)
 * matches it against, so they end as its text after the last wildcard does;
 * one without names a path, or a directory whose files it does not name, and
 * one with magic (`:(…)`, `:!`, `:/`) is not read.
 *
 * @param {string} spec
 * @returns {string[] | null}
 */
export function pathspecEndings(spec) {
  if (spec.startsWith(":") || spec.endsWith("/") || !/[*?[\\]/.test(spec)) return null;
  return partsEndings(globParts(spec, false).parts);
}
