// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Markdown document as GitHub reads one (CommonMark, with GitHub's tables),
// read with marked: each passage of its prose, with the line it is on and the
// headings it is under, and each table; and what it links to, with what a link
// to it may name.
//
// A rail that holds what a document says reads it here. What is a code span, a
// table's cell or a heading is the parser's to say: a scan of the text's lines
// takes a fenced example for prose, and a `|` in a code span for a cell's end.

import { lexer, walkTokens } from "marked";

/**
 * A run of a passage's text: a code span's, its backticks taken off; text, with
 * its emphasis and its backslashes read and an entity (`&amp;`) as it is
 * written; or a tag of HTML, as it is written.
 *
 * @typedef {{ kind: "code" | "text" | "html", text: string, strong: boolean }} Piece
 */

/**
 * A paragraph, a heading, a list item's text or a table's cell: `under` is the
 * headings it is under, the outermost first, its own last when it is one.
 *
 * @typedef {{ line: number, under: string[], pieces: Piece[] }} Passage
 */

/** @typedef {{ line: number, under: string[], header: Passage[], rows: Passage[][] }} Table */

/** The runs of an inline token list, two runs of text beside each other as one. */
function piecesOf(tokens) {
  const out = [];
  const add = (kind, text, strong) => {
    const last = out.at(-1);
    if (kind === "text" && last?.kind === "text" && last.strong === strong) last.text += text;
    else out.push({ kind, text, strong });
  };
  const walk = (list, strong) => {
    for (const token of list) {
      if (token.type === "codespan") add("code", token.text, strong);
      else if (token.type === "html") add("html", token.raw, strong);
      else if (token.type === "br") add("text", "\n", strong);
      else if (token.tokens !== undefined) walk(token.tokens, strong || token.type === "strong");
      else add("text", token.text, strong);
    }
  };
  walk(tokens, false);
  return out;
}

/** A passage's text, each code span's as its text alone. */
export const textOf = (pieces) => pieces.map((piece) => piece.text).join("");

const linesIn = (text) => text.split("\n").length - 1;

/**
 * Every passage of a document, in order, its tables' cells among them, and its
 * tables. What a code block or a block of HTML holds is no passage.
 *
 * @param {string} text
 * @returns {{ passages: Passage[], tables: Table[] }}
 */
export function readMarkdown(text) {
  const passages = [];
  const tables = [];
  const headings = [];
  const passage = (line, tokens) => {
    const held = { line, under: headings.map((h) => h.text), pieces: piecesOf(tokens) };
    passages.push(held);
    return held;
  };
  const walk = (tokens, from, nested) => {
    let line = from;
    for (const token of tokens) {
      switch (token.type) {
        case "heading":
          if (!nested) {
            while (headings.length > 0 && headings.at(-1).depth >= token.depth) headings.pop();
            headings.push({ depth: token.depth, text: textOf(piecesOf(token.tokens)) });
          }
          passage(line, token.tokens);
          break;
        case "paragraph":
        case "text":
          passage(line, token.tokens);
          break;
        case "blockquote":
          walk(token.tokens, line, true);
          break;
        case "list": {
          let at = line;
          for (const item of token.items) {
            walk(item.tokens, at, true);
            at += linesIn(item.raw);
          }
          break;
        }
        case "table": {
          const header = token.header.map((cell) => passage(line, cell.tokens));
          // The line of dashes under the header is the table's second.
          const rows = token.rows.map((row, r) => row.map((cell) => passage(line + 2 + r, cell.tokens)));
          tables.push({ line, under: headings.map((h) => h.text), header, rows });
          break;
        }
        case "code":
        case "html":
        case "space":
        case "hr":
        case "def":
          break;
        default:
          throw new Error(`line ${line}: marked reads a block of kind ${token.type}, which this reader does not know`);
      }
      line += linesIn(token.raw);
    }
  };
  const tokens = lexer(text);
  // A line number is counted from the text each token takes, so the tokens
  // must take all of it.
  if (tokens.map((token) => token.raw).join("") !== text) throw new Error("marked's tokens do not hold the whole document, so its lines cannot be counted");
  walk(tokens, 1, false);
  return { passages, tables };
}

/** The tables of `text` whose first column is headed `heading`. */
export function tablesHeaded(text, heading) {
  return readMarkdown(text).tables.filter((table) => textOf(table.header[0].pieces) === heading);
}

/**
 * How `tables` fall short of one row for each of `names`, each of which is
 * `what`. A row's first cell is its name. `file` is where the tables are.
 *
 * @param {string} file
 * @param {Table[]} tables
 * @param {readonly string[]} names
 * @param {string} what
 * @returns {string[]}
 */
export function rowProblems(file, tables, names, what) {
  const found = [];
  const lineOf = new Map();
  for (const [cell] of tables.flatMap((table) => table.rows)) {
    const name = textOf(cell.pieces);
    const at = `${file}:${cell.line}`;
    if (!names.includes(name)) found.push(`${at}: ${name} is not ${what}`);
    else if (lineOf.has(name)) found.push(`${at}: ${name} has a row on line ${lineOf.get(name)} too`);
    else lineOf.set(name, cell.line);
  }
  for (const name of names) {
    if (!lineOf.has(name)) found.push(`${file} has no row for ${name}, ${what}`);
  }
  return found;
}

/**
 * A document's YAML frontmatter, the lines between a first line `---` and the
 * next one, or null when it opens with none, and the document after it.
 *
 * GitHub reads a document so, and shows the values as a table. Markdown knows
 * no frontmatter: the same lines are a rule and a heading to it.
 *
 * @param {string} text
 * @returns {{ frontmatter: string | null, body: string }}
 */
export function splitFrontmatter(text) {
  const found = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  return found === null ? { frontmatter: null, body: text } : { frontmatter: found[1], body: text.slice(found[0].length) };
}

/**
 * A heading's text as its id is made of it, what a reader sees with no mark-up,
 * or null when it holds what this reader does not read as GitHub does: a tag of
 * HTML, an image or an entity.
 */
function headingText(tokens) {
  const parts = tokens.map((token) => {
    if (token.type === "codespan") return token.text;
    if (token.type === "html" || token.type === "image") return null;
    if (token.tokens !== undefined) return headingText(token.tokens);
    return /&[a-z0-9#]+;/i.test(token.raw) ? null : token.text;
  });
  return parts.includes(null) ? null : parts.join("");
}

/**
 * What a document links to, and what a link to it may name: the URL of each
 * link and image, as it is written, and the id GitHub gives each heading.
 *
 * An id is the heading's text in lower case, with every character taken out but
 * letters, marks, numbers, connectors (`_`), hyphens and spaces, and each space
 * a hyphen. The second heading of one id gets `-1` after it, the third `-2`.
 * GitHub's own rendering of every Markdown file of this repository, on
 * 2026-12-27, gives the same ids.
 *
 * `unread` is what the document says that this reader does not read, as it is
 * written: a link, an anchor or a heading that is a tag of HTML, and a heading
 * that holds a tag, an image or an entity, whose id is not known here. A caller
 * that holds every link refuses a document that has one.
 *
 * @param {string} text
 * @returns {{ links: string[], ids: Set<string>, unread: string[] }}
 */
export function linksAndIds(text) {
  const links = [];
  const ids = new Set();
  const unread = [];
  const given = new Map();
  walkTokens(lexer(splitFrontmatter(text).body), (token) => {
    if (token.type === "link" || token.type === "image") links.push(token.href);
    if (token.type === "html" && /<(?:a|img|h[1-6])[\s>]/i.test(token.raw)) unread.push(token.raw.trim());
    if (token.type !== "heading") return;
    const heading = headingText(token.tokens);
    if (heading === null) {
      unread.push(token.raw.trim());
      return;
    }
    const id = heading.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replaceAll(" ", "-");
    const before = given.get(id) ?? 0;
    given.set(id, before + 1);
    ids.add(before === 0 ? id : `${id}-${before}`);
  });
  return { links, ids, unread };
}

/** What each of a document's code blocks fenced as `lang` holds, in order. */
export function codeBlocks(text, lang) {
  const held = [];
  walkTokens(lexer(text), (token) => {
    if (token.type === "code" && token.lang === lang) held.push(token.text);
  });
  return held;
}
