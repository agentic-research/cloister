// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/mermaid.mjs, held to what it claims: a diagram that would not draw is
// reported, and the tree as committed has none.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { trackedFiles } from "../lib/tracked-files.mjs";
import { lintMarkdown, mermaidBlocks } from "../mermaid.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const doc = (...lines) => ["# t", "", "```mermaid", ...lines, "```", ""].join("\n");

test("every diagram in a tracked markdown file passes", async () => {
  let diagrams = 0;
  for (const file of trackedFiles(ROOT, "*.md")) {
    const text = readFileSync(resolve(ROOT, file), "utf8");
    diagrams += mermaidBlocks(text).length;
    assert.deepEqual(await lintMarkdown(text), [], file);
  }
  // Not vacuous: the architecture document alone has more than ten.
  assert.ok(diagrams > 10, `only ${diagrams} diagrams were found`);
});

test("a diagram that does not parse is reported, at its line", async () => {
  const errors = await lintMarkdown(doc("graph TB", "    A --> --> B", "    B --> C"));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^L5: does not parse: /);
});

test("a sequence diagram is parsed too, not only a flowchart", async () => {
  assert.match((await lintMarkdown(doc("sequenceDiagram", "    A->>B no colon")))[0], /does not parse/);
  assert.deepEqual(await lintMarkdown(doc("sequenceDiagram", "    A->>B: hello")), []);
});

/** One small diagram of each kind, by the word it begins with. */
const KINDS = {
  graph: ["graph TD", "    A[<b>a</b>] --> B"],
  flowchart: ["flowchart LR", '    A["a & b"] -->|"x < y"| B{"b"}', '    click A "https://example.com" _blank'],
  sequenceDiagram: ["sequenceDiagram", "    participant A as <b>A</b>", "    A->>B: x<br/>y", "    Note over A,B: z"],
  classDiagram: ["classDiagram", "    class A {", "      +run(x) bool", "    }", "    A <|-- B : is", '    note for A "a note"'],
  "stateDiagram-v2": ["stateDiagram-v2", "    [*] --> Still", "    Still --> Moving : goes"],
  erDiagram: ["erDiagram", "    CUSTOMER ||--o{ ORDER : places"],
  gantt: ["gantt", "    dateFormat YYYY-MM-DD", "    section One", "    A task :a1, 2026-01-01, 30d"],
  pie: ["pie title Pets", '    "Dogs" : 386'],
  gitGraph: ["gitGraph", "    commit", "    branch develop", "    commit"],
  journey: ["journey", "    section Work", "      Tea: 5: Me"],
  mindmap: ["mindmap", "  root((a))", "    b"],
  timeline: ["timeline", "    2002 : a : b"],
  quadrantChart: ["quadrantChart", "    x-axis Low --> High", "    A: [0.3, 0.6]"],
  requirementDiagram: ["requirementDiagram", "    requirement r {", "      id: 1", "    }"],
  C4Context: ["C4Context", '    Person(a, "A", "a person")'],
};

test("a diagram of any of these kinds is parsed with no browser and no stand-in of one, and a label is read as it is written", async () => {
  for (const [kind, lines] of Object.entries(KINDS)) {
    assert.deepEqual((await lintMarkdown(doc(...lines))).filter((error) => error.includes("does not parse")), [], kind);
  }
  assert.deepEqual(["window", "document"].filter((name) => name in globalThis), []);
  const [error] = await lintMarkdown(doc("mindmap", "  root((a))", "  <b>two</b> </i>"));
  assert.match(error, /no parent could be found for \("<b>two<\/b> <\/i>"\)/i);
});

test("what parses and still draws wrongly on GitHub is reported", async () => {
  // mermaid invents an empty node for an edge to a name never declared.
  assert.match((await lintMarkdown(doc("graph TB", '    A["a"] --> GHOST')))[0], /undeclared node `GHOST`/);
  assert.match((await lintMarkdown(doc("graph TB", '    A["a"]', "    style GHOST fill:#fff")))[0], /style block names undeclared node `GHOST`/);
});

test("a correct diagram is not reported", async () => {
  assert.deepEqual(await lintMarkdown(doc("graph TB", '    A["a<br/>b"] -->|"calls (http)"| B["b"]')), []);
});

test("the task checks every tracked file, not a named few", () => {
  const { tasks } = parse(readFileSync(resolve(ROOT, "lint/Taskfile.yml"), "utf8"));
  assert.deepEqual(tasks["mermaid:lint"].cmds, ["node lint/mermaid.mjs"]);
});

test("a file named on its command line that is not markdown is refused, not read as markdown", () => {
  const run = spawnSync(process.execPath, [resolve(ROOT, "lint/mermaid.mjs"), "package.json"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /package\.json: is not a markdown file/);
});
