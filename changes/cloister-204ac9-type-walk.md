### 2026-12 — The type-duplication rail walks both `Cluster` types with TypeScript's checker

- **The types the two files name differently are compared**
  (`cloister-204ac9`). `lint/test/type-duplication.test.mjs` compared the
  field names of the types `src/manifest/cluster-types.ts` and
  `src/generated/cluster.zod.ts` name alike, read with a regular expression.
  The hand file's `McpToolSpec`, `VaultProxyServiceConfig`,
  `HarnessTargetConfig` and `SkillDeclarationConfig` are the schema's
  `McpTool`, `VaultProxyService`, `HarnessTarget` and `SkillDeclaration`, so it
  read none of them. A field the schema added to one failed nothing, since the
  drift guard holds a parsed `Cluster` to the hand types one way, and a field
  the hand side lacks passes it. The test now reads both files with
  TypeScript's checker and walks each `Cluster`: every field at every depth,
  as its path. The two sets of paths are equal. It also fails on a type the
  hand file declares that no `Cluster` holds, which nothing would compare.
- **The duplication is stated without counts.** `CLAUDE.md` and the test said
  how many comment lines and shared types each file had, and the numbers had
  drifted. They now say what holds: schema-bridge carries a field's
  `$Traits.doc` line into the generated file and none of the schema's `#`
  comments (`ley-line-open-d554a0`). The hand file's header named emitters in
  a `scripts/` directory this repository no longer has.
