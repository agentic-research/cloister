// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An answer as its reader has it, whole, and the two the gateway gives a
// request none of its routes takes.

import disclosure from "../../interlace-spec/0.1.0/test-vectors/disclosure.json";

export interface WholeAnswer {
  readonly status:  number;
  readonly headers: Readonly<Record<string, string>>;
  readonly content: string;
}

/** `answer`'s status, every header it carries, and its content. */
export async function wholeAnswer(answer: Response): Promise<WholeAnswer> {
  return { status: answer.status, headers: Object.fromEntries(answer.headers), content: await answer.text() };
}

const constant = disclosure.constant_time_error_response;

/**
 * The gateway's one 404 (`notFound`, src/routes/not-found.ts), read from the
 * vector interlace-spec 0.1.0 §5.3 is written by, so a test holds an answer
 * to the spec and not to the function that wrote it.
 */
export const NOT_FOUND: WholeAnswer = {
  status:  constant.status,
  headers: constant.headers,
  content: String.fromCharCode(Number.parseInt(constant.body_hex_repeat, 16)).repeat(constant.body_length_bytes),
};

/**
 * The gateway's one 405 (`methodNotAllowed`, src/routes/method-not-allowed.ts)
 * for a path it serves by `methods`: `Allow` names them (RFC 9110 §15.5.6),
 * and no cache keeps it.
 */
export const notAllowed = (...methods: string[]): WholeAnswer => ({
  status:  405,
  headers: {
    "allow":         methods.join(", "),
    "cache-control": "no-store",
    "content-type":  "text/plain;charset=UTF-8",
  },
  content: "method not allowed",
});
