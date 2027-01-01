// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What `cluster lower` writes for Cloud Run, read back as data: the part of
// Terraform's language that cli/lib/cluster/terraform-text.mjs writes, and no
// more. CI gives the same files to OpenTofu, which reads them as Terraform
// does (dev/lowered-cloud-run.mjs).

/** An expression as a test reads it, alone or within a text. */
export const ref = (code) => `⟨${code}⟩`;

const ESCAPES = Object.freeze({ n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" });

/**
 * A file as `{header, blocks}`: its header's lines, and each block as `{type,
 * labels, note, args, blocks}`, with `note` the lines of the comment above it,
 * `args` its arguments by name, and `blocks` the blocks in it. An expression is
 * written as `ref` writes it.
 */
export function readTerraform(text) {
  let at = 0;
  const fail = (what) => {
    throw new Error(`line ${text.slice(0, at).split("\n").length}: ${what}, at ${JSON.stringify(text.slice(at, at + 40))}`);
  };
  const next = (token) => text.startsWith(token, at);
  const take = (token) => (next(token) ? (at += token.length) : fail(`no ${JSON.stringify(token)}`));
  const match = (pattern) => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (!found) fail(`nothing that ${pattern} reads`);
    at += found[0].length;
    return found[0];
  };

  /** An expression's code, up to one of `ends` that is in no bracket and no text of its own. */
  function code(ends) {
    const start = at;
    let depth = 0;
    while (depth > 0 || !ends.includes(text[at])) {
      if (at >= text.length) fail("an expression that does not end");
      if (next('"')) { quoted(); continue; }
      if ("([{".includes(text[at])) depth += 1;
      if (")]}".includes(text[at])) depth -= 1;
      at += 1;
    }
    return text.slice(start, at);
  }

  function quoted() {
    let out = "";
    take('"');
    while (!next('"')) {
      if (next("$${") || next("%%{")) {
        out += text.slice(at + 1, at + 3);
        at += 3;
      } else if (next("${")) {
        take("${");
        const written = code("}");
        take("}");
        // A text in place of an expression is that text.
        out += /^"\$+"$/.test(written) ? written.slice(1, -1) : ref(written);
      } else if (next("%{")) {
        fail("a directive");
      } else if (next("\\u")) {
        out += String.fromCharCode(Number.parseInt(match(/\\u[0-9a-f]{4}/y).slice(2), 16));
      } else if (next("\\")) {
        take("\\");
        out += ESCAPES[text[at]] ?? fail("an escape that Terraform has not");
        at += 1;
      } else if (next("\n") || at >= text.length) {
        fail("a text that does not end");
      } else {
        out += text[at];
        at += 1;
      }
    }
    take('"');
    return out;
  }

  function value() {
    if (next('"')) return quoted();
    if (next("[")) {
      take("[");
      const items = [];
      for (match(/\s*/y); !next("]"); match(/,?\s*/y)) items.push(value());
      take("]");
      return items;
    }
    if (next("{")) return body().args;
    const word = code("\n,]");
    return word === "true" ? true : word === "false" ? false : /^\d+$/.test(word) ? Number(word) : ref(word);
  }

  const comment = () => match(/#.*/y).slice(1).replace(/^ /, "");

  /** What is between two braces. */
  function body() {
    const held = { args: {}, blocks: [] };
    let note = [];
    take("{");
    for (match(/\s*/y); !next("}"); match(/\s*/y)) {
      if (next("#")) { note.push(comment()); continue; }
      // A key that is no name is written as a text.
      const name = next('"') ? quoted() : match(/[a-z][a-z0-9_]*/y);
      match(/ */y);
      if (next("=")) {
        take("=");
        match(/ */y);
        if (Object.hasOwn(held.args, name)) fail(`${name} twice`);
        held.args[name] = value();
      } else {
        held.blocks.push(block(name, note));
        note = [];
      }
    }
    take("}");
    return held;
  }

  function block(type, note) {
    const labels = [];
    for (; next('"'); match(/ */y)) labels.push(quoted());
    return { type, labels, note, ...body() };
  }

  const header = [];
  for (; next("#"); take("\n")) header.push(comment());
  const blocks = [];
  let note = [];
  for (match(/\s*/y); at < text.length; match(/\s*/y)) {
    if (next("#")) { note.push(comment()); continue; }
    const type = match(/[a-z]+/y);
    match(/ */y);
    blocks.push(block(type, note));
    note = [];
  }
  return { header, blocks };
}

/** The one block at `types`, each in the one before, from a block. */
export function blockIn(block, ...types) {
  return types.reduce((outer, type) => {
    const found = outer.blocks.filter((b) => b.type === type);
    if (found.length !== 1) throw new Error(`${found.length} ${type} blocks, among ${outer.blocks.map((b) => b.type).join(", ")}`);
    return found[0];
  }, block);
}

/** The one resource of `type` in a file that was read, called `label` where there may be more. */
export function resourceIn({ blocks }, type, label) {
  const found = blocks.filter((b) => b.type === "resource" && b.labels[0] === type && (label === undefined || b.labels[1] === label));
  if (found.length !== 1) throw new Error(`${found.length} resources "${type}"${label === undefined ? "" : ` called "${label}"`}, among ${blocks.map((b) => b.labels.join(".")).join(", ")}`);
  return found[0];
}
