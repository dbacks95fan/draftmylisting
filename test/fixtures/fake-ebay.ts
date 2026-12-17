// Copyright (c) 2026 DPSystems, LLC.
// Stands in for eBay in tests: answers with the shapes the PoC recorded and eBay's API
// guide documents, and remembers every request. Nothing in a test reaches the real eBay.

export interface SentListing {
  mode: string;
  input: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- free-form JSON under test
}

export class FakeEbay {
  readonly listings: SentListing[] = [];
  /** Listings eBay holds, by idempotency key. */
  readonly created = new Map<string, string>();
  uploads = 0;
  requests: string[] = [];
  /** Replaces the next createListing answer for a mode. */
  readonly overrides = new Map<string, () => Response>();
  /** Runs after a create is stored, so a test can lose the answer. */
  afterCreate: (() => void) | undefined;
  failUpload: number | undefined;

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    this.requests.push(url.pathname);
    if (url.pathname.endsWith("/oauth2/token")) {
      return Response.json({ access_token: "fake-token", expires_in: 7200 });
    }
    if (url.pathname.endsWith("/get_category_suggestions")) {
      return Response.json({
        categorySuggestions: [
          {
            category: {
              categoryId: "15709",
              categoryName: "Athletic Shoes",
            },
            categoryTreeNodeAncestors: [
              { categoryName: "Men's Shoes" },
              { categoryName: "Clothing, Shoes & Accessories" },
            ],
          },
        ],
      });
    }
    if (url.pathname.endsWith("/get_item_aspects_for_category")) {
      const aspect = (
        name: string,
        required: boolean,
        mode: string,
        values: string[],
      ) => ({
        localizedAspectName: name,
        aspectConstraint: {
          aspectRequired: required,
          aspectUsage: "RECOMMENDED",
          aspectMode: mode,
          itemToAspectCardinality: "SINGLE",
        },
        aspectValues: values.map((localizedValue) => ({ localizedValue })),
      });
      return Response.json({
        aspects: [
          aspect("Brand", true, "FREE_TEXT", ["Nike", "adidas"]),
          aspect("US Shoe Size", true, "FREE_TEXT", ["10", "11"]),
          aspect("Color", true, "FREE_TEXT", ["Blue", "Black"]),
          aspect("Department", true, "SELECTION_ONLY", ["Men", "Boys"]),
          aspect("Model", false, "FREE_TEXT", ["Nike Pegasus"]),
        ],
      });
    }
    if (url.pathname.endsWith("/get_item_condition_policies")) {
      return Response.json({
        itemConditionPolicies: [
          {
            categoryId: "15709",
            itemConditions: [
              { conditionId: "1000", conditionDescription: "New with box" },
              { conditionId: "3000", conditionDescription: "Pre-owned - Good" },
            ],
          },
        ],
      });
    }
    if (url.pathname.endsWith("/item_summary/search")) {
      return Response.json({
        itemSummaries: [
          {
            title: "Nike Pegasus 40 size 11",
            price: { value: "62.00", currency: "USD" },
            condition: "Pre-owned - Good",
            itemWebUrl: "https://www.ebay.com/itm/1",
          },
        ],
      });
    }
    if (url.pathname.endsWith("/create_image_from_file")) {
      this.uploads++;
      if (this.uploads === this.failUpload) {
        return new Response("busy", { status: 503 });
      }
      return Response.json({
        imageUrl: `https://i.ebayimg.com/images/g/${this.uploads}/s-l1600.jpg`,
        expirationDate: "2099-01-01T00:00:00.000Z",
      });
    }
    if (url.pathname === "/graphql") {
      return this.createListing(String(init?.body));
    }
    throw new Error(`The fake eBay has no answer for ${url.href}`);
  };

  private createListing(body: string): Response {
    const { input } = (
      JSON.parse(body) as { variables: { input: SentListing["input"] } }
    ).variables;
    const mode = String(input.options?.operationMode);
    this.listings.push({ mode, input });
    const override = this.overrides.get(mode);
    if (override !== undefined) {
      this.overrides.delete(mode);
      return override();
    }
    const listingFees = [
      {
        listingFeeType: "INSERTION",
        feeAmount: { value: "0.35", currency: "USD" },
        promotionalDiscount: { value: "0.35", currency: "USD" },
      },
      {
        listingFeeType: "SCHEDULED",
        feeAmount: { value: "0.0", currency: "USD" },
        promotionalDiscount: null,
      },
    ];
    const warnings = [
      {
        warningCode: "LSTNG_PAYMENTS_ON_HOLD",
        warningMessage: "Funds from your sales may be on hold.",
      },
    ];
    if (mode !== "EXECUTE") {
      return Response.json({
        data: {
          createListing: {
            __typename: "CreateListingValidationSuccess",
            listingFees,
            warnings,
          },
        },
      });
    }
    const key = String(input.idempotencyKey);
    const listingId =
      this.created.get(key) ?? String(227_000_000_001 + this.created.size);
    this.created.set(key, listingId);
    const after = this.afterCreate;
    this.afterCreate = undefined;
    after?.();
    return Response.json({
      data: {
        createListing: {
          __typename: "CreateListingSuccess",
          listing: {
            listingId,
            listingTerms: {
              lifecycleTerms: {
                listingStatus: "SCHEDULED",
                startAt: input.listingTerms.lifecycleTerms.scheduledToStartAt,
              },
            },
          },
          listingFees,
          warnings,
        },
      },
    });
  }
}

export const FAKE_EBAY_SETTINGS = new Map([
  ["EBAY_APP_ID", "id"],
  ["EBAY_CLIENT_SECRET", "secret"],
  ["EBAY_REFRESH_TOKEN", "refresh"],
]);
