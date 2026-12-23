// What a call through the vault came to (`VaultOutcome`,
// src/routes/vault-proxy.ts), read by the tests that call the vault's Durable
// Object or a credential store directly. Each names the outcome it expects
// and gets that outcome's response; any other outcome fails the test.

import type { VaultOutcome } from "../../src/routes/vault-proxy.ts";

/** The vault's own refusal: the call sent the upstream nothing. */
export function refusal(outcome: VaultOutcome): Response {
  if (outcome.kind !== "refused") {
    throw new Error(`expected the vault to refuse the call; it came to ${outcome.kind}`);
  }
  return outcome.response;
}

/**
 * A lifeline for a call a test makes to the vault's Durable Object, held for
 * as long as the test runs, as a gateway's request holds one for as long as
 * it lasts (ADR-0082, amended again 2026-12-23). A test that breaks or closes
 * one makes its own.
 */
export function heldLifeline(): ReadableStream {
  return new TransformStream().readable;
}

/** The upstream's answer, as the caller receives it. */
export function answer(outcome: VaultOutcome): Response {
  if (outcome.kind !== "answered") {
    throw new Error(`expected the upstream's answer; the call came to ${outcome.kind}`);
  }
  return outcome.response;
}
