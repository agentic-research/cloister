// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The comments in a parsed script that start with a rail's marker, such as
// `lint-allow-rawparse:` or `lint-allow-silent:`, each with the reason it
// gives. Comments are trivia beside tokens, so each token's leading and
// trailing comments are read, by the parser's own reckoning of where tokens
// are: the marker's text in a string is no marker, and in any comment it is.

import ts from "typescript";

/**
 * @param {import("typescript").SourceFile} source
 * @param {string} marker the text a marker's comment starts with, its colon included
 * @returns {{ pos: number, end: number, line: number, column: number, text: string, reason: string }[]}
 *   in the order they are written: where each is (`pos` to `end`, and its
 *   line and column from 1), its first line, and what follows the marker
 */
export function markersIn(source, marker) {
  const text = source.text;
  const comments = new Map();
  const gather = (node) => {
    for (const range of [...(ts.getLeadingCommentRanges(text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(text, node.end) ?? [])]) {
      comments.set(range.pos, range);
    }
    for (const child of node.getChildren(source)) gather(child);
  };
  gather(source);
  const list = [];
  for (const range of [...comments.values()].sort((a, b) => a.pos - b.pos)) {
    const raw = text.slice(range.pos, range.end);
    const body = (range.kind === ts.SyntaxKind.SingleLineCommentTrivia ? raw.slice(2) : raw.slice(2, -2)).replace(/^[\s*]+/, "");
    if (!body.startsWith(marker)) continue;
    const at = source.getLineAndCharacterOfPosition(range.pos);
    list.push({
      pos: range.pos,
      end: range.end,
      line: at.line + 1,
      column: at.character + 1,
      text: raw.split("\n")[0].trim().slice(0, 100),
      reason: body.slice(marker.length).trim(),
    });
  }
  return list;
}

/** The markers in a script that exempt what they stand by: each gives its reason, and one that gives none exempts nothing. */
export function exemptionsIn(source, marker) {
  return markersIn(source, marker).filter(({ reason }) => reason !== "");
}
