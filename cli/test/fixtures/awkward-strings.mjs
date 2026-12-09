// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Strings a declaration can hold that a placement's reader would otherwise
// read as something else: compose's interpolation, kubelet's expansion, a
// YAML 1.1 or a YAML 1.2 reader, or Go's readers (yaml.v3 for compose, the
// yaml.v2 fork in sigs.k8s.io/yaml for kubectl and kind). Each writer that
// gives a placement a file is held to all of them (cli/lib/yaml-text.mjs and
// the writers that use it).

/** Each string, as a declaration holds it. */
export const AWKWARD = Object.freeze([
  // Compose interpolates `$`, and kubelet expands `$(NAME)`.
  "$HOME", "${HOME}", "${HOME:-x}", "${HOME:?gone}", "$$", "$$HOME", "$", "a$", "$(id)", "$$(id)", "$$$(id)", "$(", "${", "$}",
  // YAML 1.1 and YAML 1.2 read these as numbers, times, booleans or null.
  "0755", "0o17", "0x1F", "0b101", "1_000", "1e3", "123", "-1", ".inf", ".NaN", "2001-12-14", "1:20",
  "on", "off", "yes", "no", "y", "true", "False", "null", "Null", "~", "",
  // Indicators and structure.
  "x: y", "a #b", "#a", "- a", "-lead", "@x", "`x", "%x", "!x", "&x", "*x", "|", ">", "?x", "? x",
  "[a]", "{a: b}", "'a'", '"a"', " lead", "trail ", "two\nlines", "tab\there", "nul\u0000", "bell\u0007",
  "back\\slash", "uni — code ☃", "\u2028sep", "cr\rhere", "crlf\r\nhere",
  // Go's readers read these differently from both YAML versions: a number, a
  // line break, a merge key, or a character they refuse.
  "0X1F", "0x_1F", "1e_3", "-_1", "+_1", "0o1_7", "<<", "a\u0085b", "a \u2028 b", "\u2029", "x\u007f", "x\u0080",
  "\ufeff", "x\ufffe", "x😀",
]);
