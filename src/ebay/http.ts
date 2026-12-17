// Copyright (c) 2026 DPSystems, LLC.
// Sends one request to eBay with a time limit and turns every failure into an EbayError:
// plain words for the member, and detail (never a token) for the admin's log.

/**
 * unavailable: eBay is down or slow. limit: too many calls. auth: the household's eBay
 * connection needs attention. rejected: eBay understood the request and said no.
 */
export type EbayErrorKind = "unavailable" | "limit" | "auth" | "rejected";

const MESSAGES: Record<EbayErrorKind, string> = {
  unavailable:
    "eBay isn't answering right now. Nothing is lost; try again in a few minutes.",
  limit:
    "eBay says DraftMyListing has made too many requests. Nothing is lost; try again later today.",
  auth: "DraftMyListing's connection to eBay isn't working. Ask the person who runs DraftMyListing to check it.",
  rejected: "eBay didn't accept the request.",
};

export class EbayError extends Error {
  readonly kind: EbayErrorKind;
  /** For the log only: what was asked, the HTTP status and eBay's own error text. */
  readonly detail: string;
  /** True when eBay may have acted on the request although no answer arrived. */
  readonly outcomeUnknown: boolean;

  constructor(
    kind: EbayErrorKind,
    detail: string,
    options: { message?: string; outcomeUnknown?: boolean } = {},
  ) {
    super(options.message ?? MESSAGES[kind]);
    this.name = "EbayError";
    this.kind = kind;
    this.detail = detail;
    this.outcomeUnknown = options.outcomeUnknown ?? false;
  }
}

function kindOf(status: number): EbayErrorKind {
  if (status === 429) {
    return "limit";
  }
  if (status === 401 || status === 403) {
    return "auth";
  }
  return status >= 500 ? "unavailable" : "rejected";
}

const TIMEOUT_MS = 30_000;

/** Returns the parsed JSON answer, or throws an EbayError. `what` names the call in the log. */
export async function ebayRequest<T>(
  what: string,
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw new EbayError("unavailable", `${what}: ${String(error)}`, {
      outcomeUnknown: true,
    });
  }
  if (!response.ok) {
    throw new EbayError(
      kindOf(response.status),
      `${what}: HTTP ${response.status}: ${text.slice(0, 500)}`,
      { outcomeUnknown: response.status >= 500 },
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new EbayError("unavailable", `${what}: the answer wasn't JSON`, {
      outcomeUnknown: true,
    });
  }
}
