// Copyright (c) 2026 DPSystems, LLC.
// The eBay gateway (architecture ADR-004): the only entry point other modules use to
// reach eBay. Listing requests are built and safety-checked here, so no caller can
// create a live listing.

import { randomBytes } from "node:crypto";
import { getAccessToken, getApplicationToken, SCOPES } from "./auth.ts";
import { resolveEbayConfig, type EbayConfig } from "./config.ts";
import { postGraphql } from "./graphql.ts";
import { EbayError, ebayRequest } from "./http.ts";
import { buildAuctionInput, type AuctionListing } from "./listing-input.ts";
import { uploadImageFromFile, type UploadedImage } from "./media.ts";

export { EbayError } from "./http.ts";
export type { AuctionListing } from "./listing-input.ts";
export type { UploadedImage } from "./media.ts";

export interface ConnectionCheck {
  ok: boolean;
  message: string;
}

export interface CategorySuggestion {
  id: string;
  name: string;
  /** From the top of eBay's tree down to this category. */
  path: string;
}

export interface ItemSpecific {
  name: string;
  required: boolean;
  recommended: boolean;
  /** True when only eBay's listed values are accepted. */
  fixedValues: boolean;
  multiple: boolean;
  values: string[];
}

export interface CategoryRules {
  categoryId: string;
  specifics: ItemSpecific[];
  conditions: { id: string; name: string }[];
}

export interface ForSaleItem {
  title: string;
  price: string;
  condition: string;
  link: string;
}

export interface Fee {
  type: string;
  amountCents: number;
  discountCents: number;
}

export interface Violation {
  code: string;
  field: string;
  message: string;
}

export interface ListingOutcome {
  accepted: boolean;
  fees: Fee[];
  warnings: string[];
  /** Why eBay refused; empty when accepted. */
  violations: Violation[];
  /** Set once a listing exists. */
  listingId?: string;
  status?: string;
  startAt?: string;
}

/** eBay tokens last two hours; they are reused for a little less. */
const TOKEN_REUSE_MS = 110 * 60 * 1000;
const RULES_REUSE_MS = 24 * 60 * 60 * 1000;
/** eBay US. */
const CATEGORY_TREE = "0";
const SEARCH_LIMIT = 20;

const FEES_AND_WARNINGS = `
      listingFees { listingFeeType feeAmount { value currency } promotionalDiscount { value currency } }
      warnings { warningCode warningMessage }`;

const CREATE_MUTATION = `
mutation CreateListing($input: CreateListingInput!) {
  createListing(input: $input) {
    __typename
    ... on CreateListingSuccess {
      listing { listingId listingTerms { lifecycleTerms { listingStatus startAt } } }${FEES_AND_WARNINGS}
    }
    ... on CreateListingValidationSuccess {${FEES_AND_WARNINGS}
    }
    ... on CreateListingValidationError {
      errorCode
      errorMessage
      violations { inputPath violationCode violationDescription }
      warnings { warningCode warningMessage }
    }
  }
}`;

interface Money {
  value?: string | number | null;
}

interface CreateListingResult {
  __typename?: string;
  listing?: {
    listingId?: string;
    listingTerms?: {
      lifecycleTerms?: { listingStatus?: string; startAt?: string };
    };
  };
  listingFees?:
    | {
        listingFeeType?: string;
        feeAmount?: Money | null;
        promotionalDiscount?: Money | null;
      }[]
    | null;
  warnings?: { warningCode?: string; warningMessage?: string }[] | null;
  errorCode?: string;
  errorMessage?: string;
  violations?:
    | {
        inputPath?: string | string[];
        violationCode?: string;
        violationDescription?: string;
      }[]
    | null;
}

const cents = (money: Money | null | undefined): number =>
  Math.round(Number(money?.value ?? 0) * 100);

function toOutcome(result: CreateListingResult): ListingOutcome {
  const accepted =
    result.__typename === "CreateListingSuccess" ||
    result.__typename === "CreateListingValidationSuccess";
  const violations = (result.violations ?? []).map((v) => ({
    code: v.violationCode ?? "",
    field: [v.inputPath ?? ""].flat().join("."),
    message: v.violationDescription ?? "",
  }));
  if (!accepted && violations.length === 0) {
    violations.push({
      code: result.errorCode ?? "",
      field: "",
      message: result.errorMessage ?? "eBay gave no reason.",
    });
  }
  const lifecycle = result.listing?.listingTerms?.lifecycleTerms;
  return {
    accepted,
    fees: (result.listingFees ?? []).map((fee) => ({
      type: fee.listingFeeType ?? "OTHER",
      amountCents: cents(fee.feeAmount),
      discountCents: cents(fee.promotionalDiscount),
    })),
    warnings: (result.warnings ?? []).map(
      (w) => w.warningMessage ?? w.warningCode ?? "",
    ),
    violations,
    listingId: result.listing?.listingId,
    status: lifecycle?.listingStatus,
    startAt: lifecycle?.startAt,
  };
}

/** A 32-character hex key, the only form eBay accepts. */
export function newIdempotencyKey(): string {
  return randomBytes(16).toString("hex").toUpperCase();
}

export class EbayGateway {
  private readonly settings: Map<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly tokens = new Map<
    string,
    { value: string; fetchedAt: number }
  >();
  private readonly rules = new Map<
    string,
    { value: CategoryRules; fetchedAt: number }
  >();

  constructor(
    settings: Map<string, string>,
    fetchImpl: typeof fetch = fetch,
    now: () => Date = () => new Date(),
  ) {
    this.settings = settings;
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  // Read on use, not at start-up: the server runs without eBay keys and says what's missing.
  private config(): EbayConfig {
    try {
      return resolveEbayConfig(this.settings, "production");
    } catch (error) {
      throw new EbayError("auth", (error as Error).message);
    }
  }

  private async token(
    key: string,
    fetchToken: () => Promise<string>,
  ): Promise<string> {
    const cached = this.tokens.get(key);
    const time = this.now().getTime();
    if (cached !== undefined && time - cached.fetchedAt < TOKEN_REUSE_MS) {
      return cached.value;
    }
    const value = await fetchToken();
    this.tokens.set(key, { value, fetchedAt: time });
    return value;
  }

  private userToken(scopes: string[]): Promise<string> {
    return this.token(scopes.join(" "), () =>
      getAccessToken(this.config(), scopes, this.fetchImpl),
    );
  }

  private async read<T>(
    what: string,
    path: string,
    query: Record<string, string>,
  ): Promise<T> {
    const config = this.config();
    const token = await this.token("application", () =>
      getApplicationToken(config, this.fetchImpl),
    );
    const url = new URL(path, config.restBaseUrl);
    url.search = new URLSearchParams(query).toString();
    return ebayRequest<T>(
      what,
      url.href,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
        },
      },
      this.fetchImpl,
    );
  }

  async suggestCategories(query: string): Promise<CategorySuggestion[]> {
    const body = await this.read<{
      categorySuggestions?: {
        category: { categoryId: string; categoryName: string };
        categoryTreeNodeAncestors?: { categoryName: string }[];
      }[];
    }>(
      "eBay category suggestions",
      `/commerce/taxonomy/v1/category_tree/${CATEGORY_TREE}/get_category_suggestions`,
      { q: query },
    );
    return (body.categorySuggestions ?? []).map((s) => ({
      id: s.category.categoryId,
      name: s.category.categoryName,
      path: [
        // eBay lists ancestors from the nearest parent up.
        ...(s.categoryTreeNodeAncestors ?? [])
          .map((a) => a.categoryName)
          .reverse(),
        s.category.categoryName,
      ].join(" > "),
    }));
  }

  async categoryRules(categoryId: string): Promise<CategoryRules> {
    const cached = this.rules.get(categoryId);
    const time = this.now().getTime();
    if (cached !== undefined && time - cached.fetchedAt < RULES_REUSE_MS) {
      return cached.value;
    }
    const [aspects, policies] = await Promise.all([
      this.read<{
        aspects?: {
          localizedAspectName: string;
          aspectConstraint?: {
            aspectRequired?: boolean;
            aspectUsage?: string;
            aspectMode?: string;
            itemToAspectCardinality?: string;
          };
          aspectValues?: { localizedValue: string }[];
        }[];
      }>(
        "eBay item specifics",
        `/commerce/taxonomy/v1/category_tree/${CATEGORY_TREE}/get_item_aspects_for_category`,
        { category_id: categoryId },
      ),
      this.read<{
        itemConditionPolicies?: {
          categoryId: string;
          itemConditions?: {
            conditionId: string;
            conditionDescription: string;
          }[];
        }[];
      }>(
        "eBay item conditions",
        "/sell/metadata/v1/marketplace/EBAY_US/get_item_condition_policies",
        { filter: `categoryIds:{${categoryId}}` },
      ),
    ]);
    const policy = (policies.itemConditionPolicies ?? []).find(
      (p) => p.categoryId === categoryId,
    );
    const value: CategoryRules = {
      categoryId,
      specifics: (aspects.aspects ?? []).map((a) => ({
        name: a.localizedAspectName,
        required: a.aspectConstraint?.aspectRequired === true,
        recommended: a.aspectConstraint?.aspectUsage === "RECOMMENDED",
        fixedValues: a.aspectConstraint?.aspectMode === "SELECTION_ONLY",
        multiple: a.aspectConstraint?.itemToAspectCardinality === "MULTI",
        values: (a.aspectValues ?? []).map((v) => v.localizedValue),
      })),
      conditions: (policy?.itemConditions ?? []).map((c) => ({
        id: c.conditionId,
        name: c.conditionDescription,
      })),
    };
    this.rules.set(categoryId, { value, fetchedAt: time });
    return value;
  }

  async searchForSale(
    query: string,
    categoryId?: string,
  ): Promise<ForSaleItem[]> {
    const body = await this.read<{
      itemSummaries?: {
        title?: string;
        price?: { value?: string };
        currentBidPrice?: { value?: string };
        condition?: string;
        itemWebUrl?: string;
      }[];
    }>("eBay search", "/buy/browse/v1/item_summary/search", {
      q: query,
      limit: String(SEARCH_LIMIT),
      ...(categoryId === undefined ? {} : { category_ids: categoryId }),
    });
    return (body.itemSummaries ?? []).map((item) => ({
      title: item.title ?? "",
      price: `$${item.price?.value ?? item.currentBidPrice?.value ?? "?"}`,
      condition: item.condition ?? "not stated",
      link: item.itemWebUrl ?? "",
    }));
  }

  async uploadPhoto(path: string): Promise<UploadedImage> {
    const token = await this.userToken([SCOPES.inventory]);
    return uploadImageFromFile(this.config(), token, path, this.fetchImpl);
  }

  /** Asks eBay to check the listing and quote its fees. Never creates anything. */
  validateListing(listing: AuctionListing): Promise<ListingOutcome> {
    // A throwaway key: the draft's own key must first reach eBay on the real create.
    return this.createListing(listing, "VALIDATE", newIdempotencyKey());
  }

  /**
   * Creates the listing, scheduled for listing.startAt. Repeating the call with the same
   * key and listing can't create a second one. An EbayError with outcomeUnknown means
   * eBay may have created it.
   */
  createScheduledListing(
    listing: AuctionListing,
    idempotencyKey: string,
  ): Promise<ListingOutcome> {
    return this.createListing(listing, "EXECUTE", idempotencyKey);
  }

  private async createListing(
    listing: AuctionListing,
    mode: "VALIDATE" | "EXECUTE",
    idempotencyKey: string,
  ): Promise<ListingOutcome> {
    const input = buildAuctionInput(listing, mode, idempotencyKey, this.now());
    let token: string;
    try {
      token = await this.userToken([SCOPES.publicData, SCOPES.listing]);
    } catch (error) {
      // The listing request was never sent, whatever happened to the token request.
      throw error instanceof EbayError
        ? new EbayError(error.kind, error.detail)
        : error;
    }
    const response = await postGraphql<{
      createListing?: CreateListingResult | null;
    }>(this.config(), token, CREATE_MUTATION, { input }, this.fetchImpl);
    const result = response.data?.createListing;
    if (result === undefined || result === null) {
      const errors = (response.errors ?? []).map((e) => e.message).join("; ");
      throw new EbayError("unavailable", `createListing ${mode}: ${errors}`, {
        outcomeUnknown: mode === "EXECUTE",
      });
    }
    const outcome = toOutcome(result);
    if (
      mode === "EXECUTE" &&
      outcome.accepted &&
      outcome.listingId === undefined
    ) {
      throw new EbayError("unavailable", "createListing: no listing ID", {
        outcomeUnknown: true,
      });
    }
    return outcome;
  }
}

/**
 * Confirms the household's eBay connection works by renewing a read-only user
 * access token. Never returns or logs the token itself.
 */
export async function checkEbayConnection(
  settings: Map<string, string>,
): Promise<ConnectionCheck> {
  let config;
  try {
    config = resolveEbayConfig(settings, "production");
  } catch (error) {
    return {
      ok: false,
      message: `eBay is not set up: ${(error as Error).message}`,
    };
  }
  try {
    await getAccessToken(config, [SCOPES.listingRead]);
    return { ok: true, message: "eBay connection works." };
  } catch (error) {
    // This goes to the admin's terminal, so it carries eBay's own reason.
    return {
      ok: false,
      message: error instanceof EbayError ? error.detail : String(error),
    };
  }
}
