// Copyright (c) 2026 DPSystems, LLC.
// Sends one GraphQL request to eBay and returns its data and errors unchanged.

import type { EbayConfig } from "./config.ts";
import { ebayRequest } from "./http.ts";

export interface GraphqlResponse<T> {
  data?: T | null;
  errors?: { message: string; extensions?: Record<string, unknown> }[];
}

export function postGraphql<T>(
  config: EbayConfig,
  accessToken: string,
  query: string,
  variables: Record<string, unknown> = {},
  fetchImpl?: typeof fetch,
): Promise<GraphqlResponse<T>> {
  return ebayRequest<GraphqlResponse<T>>(
    "eBay GraphQL",
    config.graphqlUrl,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    },
    fetchImpl,
  );
}
