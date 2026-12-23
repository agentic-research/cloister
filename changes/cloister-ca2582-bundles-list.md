### 2026-12 — A producer's `bundles` list is specified and read as written

- `cluster resolve` reads `_meta."art.cloister/v1".bundles`, the list that
  says which bundle runs which of a producer's images, by the shape
  [ADR-0041](docs/adr/0041-image-publish-contract.md) now specifies. A row
  that is not an object, names no bundle or no image, repeats a name, or
  states a tier, kind, port or socket that is no value of its field refuses
  the input, naming the row and the field, before any registry is asked. A
  `package` is matched as written, with nothing trimmed.
- The [server.json authoring guide](docs/integration/authoring-server-json.md)
  documents the list.
