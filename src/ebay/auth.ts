// Copyright (c) 2026 DPSystems, LLC.
// Gets short-lived eBay access tokens: one for the household account (from the saved
// refresh token) and one for the application itself (public data only).

import type { EbayConfig } from "./config.ts";
import { EbayError, ebayRequest } from "./http.ts";

export const SCOPES = {
  publicData: "https://api.ebay.com/oauth/api_scope",
  listing: "https://api.ebay.com/oauth/api_scope/sell.listing",
  listingRead: "https://api.ebay.com/oauth/api_scope/sell.listing.read",
  inventory: "https://api.ebay.com/oauth/api_scope/sell.inventory",
} as const;

interface TokenResponse {
  access_token: string;
  expires_in: number;
}

async function requestToken(
  config: EbayConfig,
  what: string,
  body: Record<string, string>,
  fetchImpl?: typeof fetch,
): Promise<string> {
  const basic = Buffer.from(
    `${config.clientId}:${config.clientSecret}`,
  ).toString("base64");
  try {
    const token = await ebayRequest<TokenResponse>(
      what,
      config.tokenUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(body),
      },
      fetchImpl,
    );
    return token.access_token;
  } catch (error) {
    // A refused token request always means the keys or the saved sign-in are the problem.
    // eBay's OAuth error bodies carry an error code and description, never the token.
    if (error instanceof EbayError) {
      throw new EbayError(
        error.kind === "rejected" ? "auth" : error.kind,
        error.detail,
      );
    }
    throw error;
  }
}

/** A token for the household's eBay account. */
export function getAccessToken(
  config: EbayConfig,
  scopes: readonly string[],
  fetchImpl?: typeof fetch,
): Promise<string> {
  return requestToken(
    config,
    "eBay token refresh",
    {
      grant_type: "refresh_token",
      refresh_token: config.refreshToken,
      scope: scopes.join(" "),
    },
    fetchImpl,
  );
}

/** A token for public data (categories, search); it can't touch any account. */
export function getApplicationToken(
  config: EbayConfig,
  fetchImpl?: typeof fetch,
): Promise<string> {
  return requestToken(
    config,
    "eBay application token",
    { grant_type: "client_credentials", scope: SCOPES.publicData },
    fetchImpl,
  );
}
