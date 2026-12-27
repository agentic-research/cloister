// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An answer as a client of node:http has it, whole.
//
// Node emits `end` for an answer that arrived whole. One whose connection
// closes first gets `aborted` and `close`, and an `error` only where something
// listens for one. So a reader that waits for `end` waits for good, and the
// test it is in runs until its time is up and says nothing of why. A server
// that is killed as it answers ends an answer so.

import { once } from "node:events";

/** What `wholeAnswer` throws of an answer that began and never ended. */
export class BrokenAnswer extends Error {
  /**
   * @param {{ status: number, text: string }} answer what arrived of it
   * @param {unknown} cause
   */
  constructor({ status, text }, cause) {
    super(`an answer of ${status} broke off after ${text === "" ? "its head" : JSON.stringify(text)}`, { cause });
    this.name = "BrokenAnswer";
  }
}

/**
 * The answer to `req`, read to its end as text. Throws the request's error
 * when no answer begins, and a BrokenAnswer when one does and breaks off.
 *
 * @param {import("node:http").ClientRequest} req
 * @returns {Promise<{ status: number, headers: import("node:http").IncomingHttpHeaders, text: string }>}
 */
export async function wholeAnswer(req) {
  // A connection that fails after the head is the request's error too, which
  // ends this process when nothing listens for it. The answer's reader says it.
  req.on("error", () => {});
  const [answer] = await once(req, "response");
  const { statusCode: status, headers } = answer;
  let text = "";
  try {
    for await (const chunk of answer.setEncoding("utf8")) text += chunk;
  } catch (error) {
    throw new BrokenAnswer({ status, text }, error);
  }
  return { status, headers, text };
}
