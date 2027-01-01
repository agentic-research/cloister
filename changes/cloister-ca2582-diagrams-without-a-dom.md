### 2027-01 — the diagram check runs without a browser's DOM, and jsdom goes (`cloister-ca2582`)

`task mermaid:lint` parses each diagram with mermaid's own parser, which has
DOMPurify take out of each label what a page must not hold. DOMPurify does
that with a browser's HTML parser, so the check ran in a jsdom window. Nothing
is drawn there. So the parser is now given a stand-in for the two functions it
calls of DOMPurify, and a label stays as it is written.

jsdom goes from the development dependencies, with the 56 packages that it
brought. parse5 7.3.0 was one of them, which an advisory names
(GHSA-wp8c-jm64-5g84). The fix is in parse5 8.1.1, which that jsdom does not
take.

2,216 diagrams were asked both ways: the 34 of this repository, one of each of
22 other kinds or settings, and most of those again with one piece taken out,
doubled or put in. The same 1,386 parse. One refusal reads otherwise: it
quotes a label as its file has it.
