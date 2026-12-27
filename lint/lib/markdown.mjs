// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Markdown document as GitHub reads one (CommonMark, with GitHub's tables),
// read with marked: each passage of its prose, with the line it is on and the
// headings it is under, and each table.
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

/** What each of a document's code blocks fenced as `lang` holds, in order. */
export function codeBlocks(text, lang) {
  const held = [];
  walkTokens(lexer(text), (token) => {
    if (token.type === "code" && token.lang === lang) held.push(token.text);
  });
  return held;
}
