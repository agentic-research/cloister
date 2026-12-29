// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The compatibility flags that have been read for what they reach, and what
// the workerd this repository pins turns on at a compatibility date.
//
// A cluster-tier Worker sets no compatibility flag (lint:bundle-isolation
// Inv 1), and workerd refuses a Worker with no compatibility date. A date
// turns flags on without naming them, so a date is admitted the way a flag
// would be: when every flag it turns on has been read (ADR-0013, amended
// 2026-12-06).
//
// Which flags a date turns on is asked of workerd itself. It tells a Worker
// the flags it runs under, as `Cloudflare.compatibilityFlags`: one key for
// each flag, by the name that sets it, with whether it is on for that Worker.
// That is its source at the pinned version's tag
// (src/workerd/api/global-scope.c++, Cloudflare::getCompatibilityFlags), and
// lint/test/workerd-flags.test.mjs holds the binary to it where a test can.
//
// What each flag changes was read in workerd's schema, with the annotations
// on each field, at the tag of the workerd that was pinned when the flag was
// written here. For every flag here now that is v1.20260511.1:
//
//   https://github.com/cloudflare/workerd/blob/v1.20260511.1/src/workerd/io/compatibility-date.capnp
//
// READ_FLAGS below is that reading. It holds the flags the pinned workerd
// turns on at the compatibility date its package names, each under the reason
// it leaves a cluster-tier Worker held, and the test holds the list to the
// binary both ways: no flag on at that date is missing, and none listed is
// off. So a workerd whose package names a later date, with more flags on,
// fails the gate until each has been read and written here.
//
// The binary takes later dates than its package's, up to one it names, once
// the clock has reached them. Such a date is asked like any other, and what
// more it turns on is unread until it is here.
//
// To admit a flag: read its field in the schema at the pinned tag, with its
// annotations. Find where it belongs below and say what it changes, in a
// line. If it belongs under none of the reasons, it gives a Worker something
// those do not cover: write the reason, and run workerd where the flag opens
// something (lint/test/workerd-global-outbound.test.mjs asks by every way a
// Worker has, and lint/test/workerd-network-calls.test.mjs watches workerd's
// own system calls).

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isRecord } from "../../src/wire/json-object.ts";
import { capnpString } from "../../cli/lib/cluster/workerd-no-network.mjs";
import { WORKERD_VERSION, getJson, sandbox, startWorkerd, stopWorkerd } from "./workerd-run.mjs";

/**
 * The flags that have been read, by the reason each leaves a cluster-tier
 * Worker with no way out but its bindings. `leaves` is the reason, and each
 * flag's text is what workerd's schema says it changes.
 */
export const READ_FLAGS = {
  isolate: {
    leaves:
      "Changes what an API does inside the isolate: what it takes, returns or throws, or which globals there are. " +
      "Nothing leaves the Worker for it. lint/test/workerd-flags.test.mjs holds the globals a date adds.",
    flags: {
      formdata_parser_supports_files: "FormData parsing gives a File for a file part, where it gave a string.",
      streams_byob_reader_detaches_buffer: "A BYOB reader's read() detaches the buffer it is given, as the Streams standard says.",
      streams_enable_constructors: "new ReadableStream() and new WritableStream() take JavaScript sources and sinks.",
      workers_api_getters_setters_on_prototype: "An API's getters and setters sit on the prototype, not on each instance.",
      url_standard: "URL is the implementation that follows the WHATWG standard.",
      capture_async_api_throws: "An API that returns a promise rejects it, where it threw.",
      dont_substitute_null_on_type_error: "An argument of the wrong type is a TypeError, where it was read as null.",
      transformstream_enable_standard_constructor: "new TransformStream() follows the Streams standard.",
      export_commonjs_default: "A CommonJS module's export is its module.exports, where it was the namespace object holding that.",
      response_redirect_url_standard: "Response.redirect() parses its URL by the WHATWG standard.",
      http_headers_getsetcookie: "Headers has getSetCookie(), and its iterators give each Set-Cookie on its own.",
      urlsearchparams_delete_has_value_arg: "URLSearchParams delete() and has() take the standard's second argument.",
      strict_compression_checks: "DecompressionStream throws on trailing data and on a stream closed early.",
      strict_crypto_checks: "Web Crypto checks more of what it is given, and rejects key parameters that may be unsafe.",
      crypto_preserve_public_exponent: "An RSA key's publicExponent is a Uint8Array, as the standard says.",
      no_global_importscripts: "Removes the global importScripts(), which did nothing.",
      unwrap_custom_thenables:
        "An API that takes a promise also takes an object with a then() method. workerd's schema has no comment on this flag: " +
        "this is Cloudflare's published description of it (cloudflare-docs, src/content/compatibility-flags/unwrap-custom-thenables.md).",
      internal_stream_byob_return_view: "A BYOB read at the end of a stream returns an empty view, where it returned undefined.",
      blob_standard_mime_type: "A Blob taken from a request or response body has its type normalized as the standard says.",
      internal_writable_stream_abort_clears_queue: "abort() on a WritableStream clears its queue of writes at once.",
      handle_cross_request_promise_resolution: "A promise resolved from another request's context has its continuations run in its own.",
      set_tostring_tag: "API objects carry Symbol.toStringTag.",
      disable_top_level_await_in_require: "require() refuses a module that uses top-level await.",
      "fixup-transform-stream-backpressure": "TransformStream applies backpressure correctly.",
      unique_ctx_per_invocation: "Each call of an exported handler gets a ctx object of its own.",
      urlpattern_standard: "URLPattern is the implementation that follows the WHATWG standard.",
      enable_weak_ref: "WeakRef and FinalizationRegistry exist.",
      enable_navigator_language: "navigator.language exists.",
      allow_eval_during_startup: "eval() and new Function() work while the Worker starts.",
      bind_asynclocalstorage_snapshot_to_request: "An AsyncLocalStorage snapshot is bound to the request that made it, and throws when run outside it.",
      throw_on_unrecognized_import_assertion: "An import attribute the runtime does not know is an error.",
      set_event_target_this: "An EventTarget calls its handlers with the `this` the standard gives them.",
      expose_global_message_channel: "MessageChannel and MessagePort exist.",
      enhanced_error_serialization: "structuredClone() carries more kinds of Error, with their own properties.",
      enable_fast_jsg_struct: "API objects are built another way, in which an optional field that is absent is undefined.",
      strip_bom_in_read_all_text: "Reading a stream as text drops a leading UTF-8 byte order mark.",
      require_returns_default_export: "require() of a module returns its default export where it has one.",
      text_decoder_replace_surrogates: "The UTF-16LE TextDecoder replaces a lone surrogate with U+FFFD.",
      unhandled_rejection_after_microtask_checkpoint: "unhandledrejection is raised after the microtask checkpoint.",
      text_decoder_cjk_decoder: "TextDecoder has a decoder of its own for CJK encodings.",
      writable_stream_spec_compliant_writer: "A WritableStream's writer locks and releases as the standard says.",
      encoder_stream_spec_compliant_backpressure: "TextEncoderStream and TextDecoderStream start with backpressure, as the standard says.",
    },
  },
  request: {
    leaves:
      "Changes what is in a request, a response or an event the Worker makes or is handed: its URL, method, headers, body, " +
      "redirects, cache options or WebSocket frames. A request the Worker makes still goes where its global outbound or one " +
      "of its bindings sends it.",
    flags: {
      fetch_refuses_unknown_protocols: "fetch() rejects a URL whose scheme it does not know, where it sent it as http.",
      web_socket_compression: "A WebSocket may negotiate compression.",
      no_cf_botmanagement_default: "request.cf carries no default bot-management data.",
      brotli_content_encoding:
        "A Request or Response body may be brotli-encoded. The schema marks it `neededByFl`, and names it as the one such flag " +
        "that has an effect outside Cloudflare.",
      fetch_standard_url: "fetch() parses its URL by the WHATWG standard.",
      cache_option_enabled: 'A request\'s `cache: "no-store"` is honoured.',
      upper_case_all_http_methods: "A method's name is upper-cased before it is read.",
      cache_no_cache_enabled: 'A request\'s `cache: "no-cache"` is honoured.',
      set_forwardable_email_full_headers: "An email event carries every value of a header, where it carried one.",
      strip_authorization_on_cross_origin_redirect: "A redirect fetch() follows to another origin does not carry the Authorization header.",
      fetch_iterable_type_support: "A Request or Response body may be a sync or async iterable.",
      fetch_iterable_type_support_override_adjustment: "An iterable body that defines toString or toPrimitive is sent as its string.",
      websocket_close_reason_byte_limit: "WebSocket close() throws on a reason longer than 123 bytes.",
      websocket_standard_binary_type: "A WebSocket gives binary messages as Blob unless its binaryType says otherwise.",
      web_socket_auto_reply_to_close: "A WebSocket answers a Close frame with one of its own.",
    },
  },
  outbound: {
    leaves:
      "Gives the Worker another way to ask for a URL with no binding. The request is handed to its global outbound, as " +
      "fetch()'s is: lint/test/workerd-global-outbound.test.mjs sends one to a Worker named as the global outbound, which " +
      "receives it, and to the no-network Worker.",
    flags: {
      global_navigator:
        "Adds the global `navigator`, whose sendBeacon() asks for a URL: workerd's source has it call the Worker's global " +
        "fetch() (src/workerd/api/global-scope.c++, Navigator::sendBeacon). The schema has no comment on this flag, and " +
        "lint/test/workerd-flags.test.mjs holds the members `navigator` has on the pinned workerd.",
    },
  },
  elsewhere: {
    leaves:
      "Read by Cloudflare's own proxy, control plane or asset Worker, and not by a workerd a host runs. workerd's schema " +
      'says so of each: a flag it marks `neededByFl` has "no effect when `workerd` is used outside of Cloudflare" (with one ' +
      "exception, which is not here), and the comment on each of the others names its reader.",
    flags: {
      minimal_subrequests: "neededByFl. Cloudflare's proxy leaves its CDN features off a Worker's subrequests.",
      no_cots_on_external_fetch: "neededByFl. Cloudflare's proxy does not use the Custom Origin Trust Store for a subrequest to an external origin.",
      allow_custom_ports: "neededByFl. Cloudflare's proxy lets fetch() name a port that is not a standard one.",
      request_cf_overrides_cache_rules: "neededByFl. A request's `cf` cache settings override Cloudflare's cache rules.",
      cache_api_request_cf_overrides_cache_rules: "neededByFl. The same, for a request of the Cache API.",
      assets_navigation_prefers_asset_serving:
        'Routes a navigation to Cloudflare\'s asset Worker. "used only by @cloudflare/workers-shared (within workers-sdk) and not directly by workerd".',
      enable_validate_workflow_entrypoint: 'Checks how a Workflow is defined, "in the control plane".',
    },
  },
  binding: {
    leaves:
      "Changes what a kind of binding does, or a field of a Worker, that a cluster-tier Worker cannot have: Inv 17 refuses " +
      "the binding, and Inv 1 the field.",
    flags: {
      durable_object_fetch_requires_full_url: "A Durable Object stub's fetch() requires a full URL.",
      r2_public_beta_bindings: "An R2 binding is the public-beta kind. On at every date.",
      r2_list_honor_include: "An R2 bucket's list() honours `include`.",
      dynamic_dispatch_tunnel_exceptions: "An exception in a Worker reached through a dispatch namespace is passed back to its caller.",
      vectorize_query_metadata_optional: "A Vectorize query may leave metadata out of what it returns.",
      queues_json_messages: "A queue binding sends its messages as JSON.",
      cache_api_compat_flags:
        "A request of the Cache API carries the Worker's flags to Cloudflare's proxy. A cluster-tier Worker sets no " +
        "cacheApiOutbound, and without one the Cache API throws (lint/test/workerd-global-outbound.test.mjs).",
      queue_expose_error_codes: "A queue operation reports an error's code and cause.",
      containers_pid_namespace: "A container attached to a Durable Object gets a PID namespace of its own.",
      delete_all_deletes_alarm: "A Durable Object's storage.deleteAll() also deletes its alarm.",
    },
  },
  stub: {
    leaves:
      "Changes the stub a `service` binding gives the Worker. A call on it reaches the service that binding names, which " +
      "Inv 4 and Inv 16 read, and nothing else. With `rpc` it reaches more of that service: any method its entrypoint has, " +
      "where it reached fetch(). So a Worker another is bound to offers every method of the entrypoint bound, " +
      "and what one returns is that Worker's to decide (lint/test/workerd-flags.test.mjs).",
    flags: {
      fetcher_no_get_put_delete: "A stub no longer has get(), put() and delete() as shorthand for fetch().",
      rpc: "A stub takes RPC: any method name is a call to the bound service's entrypoint.",
      rpc_params_dup_stubs: "A stub passed as a parameter of an RPC call is duplicated, where its ownership moved.",
    },
  },
  python: {
    leaves:
      "Changes what a Python Worker does. workerd refuses a Python module on a Worker that does not set `python_workers` " +
      "(lint/test/workerd-start.test.mjs), and a cluster-tier Worker sets no flag. `python_workers` is itself a flag workerd " +
      "reports, so a date that turned it on would be refused here as unread.",
    flags: {
      python_no_global_handlers: "A Python Worker's handlers are methods of its entrypoint class, not globals.",
      python_workers_force_new_vendor_path: "A Python Worker's vendored modules are read from python_modules.",
      enable_python_external_sdk: "A Python Worker uses a vendored copy of the SDK, not the runtime's.",
      python_request_headers_preserve_commas: "A Python Worker's request headers keep their commas.",
    },
  },
  exports: {
    leaves:
      "Gives the Worker stubs for its own exports, and for nothing else. A call on one runs the Worker's own code " +
      "(lint/test/workerd-flags.test.mjs).",
    flags: {
      enable_ctx_exports: "ctx.exports: a stub for each thing the Worker's module exports.",
    },
  },
};

/** Every flag that has been read, in the order written. A name written under two reasons is here twice. */
export const READ_NAMES = Object.values(READ_FLAGS).flatMap((reason) => Object.keys(reason.flags));

/**
 * The flag a Worker sets to be told of the flags workerd marks experimental:
 * its source leaves those out of what it tells any other Worker. Setting it
 * takes `--experimental` on workerd's command line.
 */
export const EXPERIMENTAL = "experimental";

const PROBE_MODULE = "export default { fetch() { return Response.json(globalThis.Cloudflare.compatibilityFlags); } };";

/** A report must be what `Cloudflare.compatibilityFlags` is on the pinned workerd: an object of booleans. */
function assertReport(report, what) {
  const ok = isRecord(report) && Object.values(report).every((value) => typeof value === "boolean");
  if (!ok) throw new Error(`workerd-flags: workerd ${WORKERD_VERSION} did not report ${what} as an object of booleans: ${JSON.stringify(report)}`);
}

async function ask(date) {
  let dated;
  try {
    dated = capnpString(date);
  } catch (e) {
    // Not text this file can write into a config. workerd is not asked, and
    // no flag is said to be on or off.
    return { date, unasked: e.message };
  }
  const dir = sandbox("workerd-flags-");
  const socket = (name) => join(dir, `${name}.sock`);
  const worker = (flags) => `( compatibilityDate = ${dated},${flags} modules = [ ( name = "flags.js", esModule = ${capnpString(PROBE_MODULE)} ) ] )`;
  let workerd;
  try {
    const config = join(dir, "config.capnp");
    writeFileSync(
      config,
      `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "probe", worker = ${worker("")} ),
    ( name = "probe-experimental", worker = ${worker(` compatibilityFlags = ["${EXPERIMENTAL}"],`)} ),
  ],
  sockets = [
    ( name = "plain", address = "unix:${socket("plain")}", http = (), service = "probe" ),
    ( name = "named", address = "unix:${socket("named")}", http = (), service = "probe-experimental" ),
  ],
);
`,
    );
    try {
      workerd = await startWorkerd(["serve", "--experimental", config], [socket("plain"), socket("named")]);
    } catch (e) {
      // workerd exited on the config, of its own accord: it does not start a
      // Worker of this date. Its words say why. Anything else (it was killed,
      // or could not be run) is no answer about the date.
      if (typeof e.exited?.code === "number" && e.exited.code !== 0) return { date, refused: e.output.trim() };
      throw e;
    }
    const plain = await getJson(socket("plain"), "/");
    const named = await getJson(socket("named"), "/");
    assertReport(plain, `the flags of a Worker dated ${date}`);
    assertReport(named, `the flags of a Worker dated ${date} that sets \`${EXPERIMENTAL}\``);
    return { date, plain, named };
  } finally {
    if (workerd) await stopWorkerd(workerd);
    rmSync(dir, { recursive: true, force: true });
  }
}

const asked = new Map();

/**
 * What the pinned workerd turns on for a Worker dated `date`, asked of it:
 * two Workers of that date each say what `Cloudflare.compatibilityFlags`
 * holds for them. One sets no flag, as a cluster-tier Worker does. The other
 * sets `experimental`, and so is told of every flag. Asked once for a date.
 *
 * workerd refuses a date it cannot read, one later than it was built to take,
 * and one ahead of the clock. What it wrote is then the answer. A date this
 * file cannot write into a config is not asked.
 *
 * @param {string} date
 * @returns {Promise<{date: string, plain: Record<string, boolean>, named: Record<string, boolean>} | {date: string, refused: string} | {date: string, unasked: string}>}
 *   `plain` is the first Worker's report and `named` the second's; `refused`
 *   is what workerd wrote when it would not start a Worker of that date;
 *   `unasked` is why workerd was not asked
 */
export function flagsAt(date) {
  if (!asked.has(date)) asked.set(date, ask(date));
  return asked.get(date);
}

/**
 * The flags on for a Worker of a report's date that sets none.
 *
 * They are read from the second Worker's report, which names every flag, less
 * the one flag that Worker set. That is the first Worker's only where the two
 * agree on every flag the first is told of, so the flags they were told
 * differently are returned too.
 *
 * @param {{plain: Record<string, boolean>, named: Record<string, boolean>}} report
 * @returns {{on: string[], differs: string[]}} both sorted
 */
export function flagsOn({ plain, named }) {
  return {
    on: Object.keys(named)
      .filter((name) => named[name] && name !== EXPERIMENTAL)
      .sort(),
    differs: Object.keys(plain)
      .filter((name) => named[name] !== plain[name])
      .sort(),
  };
}

/**
 * Why a cluster-tier Worker may not be dated as `report` was asked: each the
 * rest of a violation of Inv 1 that starts with the Worker. Empty when every
 * flag the date turns on has been read.
 *
 * @param {Awaited<ReturnType<typeof flagsAt>>} report
 * @param {string[]} [read] the flags that have been read
 * @returns {string[]}
 */
export function dateProblems(report, read = READ_NAMES) {
  const said = `is dated ${JSON.stringify(report.date)}`;
  if ("unasked" in report) {
    return [`${said}, which could not be written into a config to ask workerd ${WORKERD_VERSION} what it turns on (Inv 1, ADR-0013): ${report.unasked}.`];
  }
  if ("refused" in report) {
    return [`${said}, and workerd ${WORKERD_VERSION} does not start a Worker of that date (Inv 1, ADR-0013). Asked with one, it wrote:\n${report.refused}`];
  }
  const { on, differs } = flagsOn(report);
  if (differs.length > 0) {
    return [
      `${said}. At that date workerd ${WORKERD_VERSION} tells a Worker that sets \`${EXPERIMENTAL}\` something else about ` +
        `${differs.join(", ")} than it tells one that sets no flag. Only the former is told of every flag, so this rail cannot say ` +
        `what the date turns on for the latter (Inv 1, ADR-0013).`,
    ];
  }
  const unread = on.filter((name) => !read.includes(name));
  if (unread.length === 0) return [];
  return [
    `${said}. At that date workerd ${WORKERD_VERSION} turns on ${unread.length} flag(s) that nobody has read for what they reach: ` +
      `${unread.join(", ")}. A date turns a flag on as setting it would, and a cluster-tier Worker runs under no flag that has not been read ` +
      `(Inv 1, ADR-0013). Give the Worker an earlier date, or read each flag: lint/lib/workerd-flags.mjs says how, and holds the ones that have been.`,
  ];
}
