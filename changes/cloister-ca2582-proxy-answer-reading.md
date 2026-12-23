### 2026-12 — The proxy reads an upstream's answer as Streamable HTTP writes it

- **An answer is read by its media type** (`cloister-ca2582`). The `mcpProxy`
  backend reads the Content-Type of each answer by the MIME grammar
  (`contentType`, `src/wire/media-type.ts`): `application/json` is one
  JSON-RPC response, `text/event-stream` an event stream, and any other media
  type, none, or a value that is no MIME type is refused by name, its body let
  go of unread. Case and parameters do not change a type, and a longer type
  that starts the same is another one.
- **An event stream is read as HTML reads one** (`streamEvents`,
  `src/manifest/backends/event-stream.ts`): a line ends at CRLF, LF or CR,
  wherever a chunk ends, and the stream's end discards an event no blank line
  ended. Each `message` event's data is one JSON-RPC message MCP's schema
  defines. The upstream's requests are answered as they come, and the
  response ends the read: the rest of the stream is cancelled. An event whose
  data is not JSON, a message MCP does not define, a response to another
  request, and a stream that ends before the response or fails, are refused;
  a stream that ends early is refused with the last event ID it set.
- **Every answer is read so.** `initialize`, and `tools/list` in both modes,
  read their answers as `tools/call` does, so a listing answered with an event
  stream is read, and `initialize` refuses an error and a result that names no
  protocol version.
- **Every Content-Type the gateway reads is read by the grammar.** The
  receipt emitter leaves an event stream to its stream wrapper by its media
  type, and the token endpoint reads a form by its own. `lint:media-type`
  refuses a read of the header by its name anywhere else in the gateway's
  code (ADR-0015, amended 2026-12-23).
