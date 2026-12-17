// Copyright (c) 2026 DPSystems, LLC.
// Tests the gateway: the exact auction request, its safety rules, and how each kind of
// eBay failure is reported.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FAKE_EBAY_SETTINGS, FakeEbay } from "../../test/fixtures/fake-ebay.ts";
import {
  EbayError,
  EbayGateway,
  newIdempotencyKey,
  type AuctionListing,
} from "./gateway.ts";

const NOW = new Date("2026-12-17T20:00:00Z");
const LISTING: AuctionListing = {
  sku: "dml-1",
  title: "Nike Pegasus 40 Men's 11",
  description: 'Worn twice.\nLight wear.\n\nSmoke-free <script>"home"</script>',
  categoryId: "15709",
  itemSpecifics: [{ name: "Brand", values: ["Nike"] }],
  conditionId: "3000",
  conditionNote: "Scuff on left toe",
  imageUrls: ["https://i.ebayimg.com/1.jpg"],
  startPriceCents: 5500,
  buyItNowCents: 7150,
  package: { lengthIn: 13, widthIn: 9, heightIn: 5, weightOz: 42 },
  postalCode: "85001",
  shippingService: "USPSParcel",
  handlingDays: 3,
  returnDays: 30,
  startAt: new Date("2026-12-19T03:00:00Z"),
};

function setup() {
  const ebay = new FakeEbay();
  return {
    ebay,
    gateway: new EbayGateway(FAKE_EBAY_SETTINGS, ebay.fetch, () => NOW),
  };
}

const kind = (expected: string, outcomeUnknown: boolean) => (error: unknown) =>
  error instanceof EbayError &&
  error.kind === expected &&
  error.outcomeUnknown === outcomeUnknown;

describe("EbayGateway listings", () => {
  it("sends a 10-day scheduled auction with the household's terms", async () => {
    const { ebay, gateway } = setup();
    const key = newIdempotencyKey();
    const outcome = await gateway.createScheduledListing(LISTING, key);
    assert.equal(outcome.listingId, "227000000001");
    assert.equal(outcome.status, "SCHEDULED");

    const { input } = ebay.listings[0]!;
    assert.equal(input.idempotencyKey, key);
    assert.match(key, /^[0-9A-F]{32}$/);
    assert.deepEqual(input.options, { operationMode: "EXECUTE" });
    assert.deepEqual(input.listingItems.items[0].itemTerms, {
      availability: { quantityAvailable: 1 },
      // No reserve price.
      pricingTerms: {
        auctionPrice: { startingBidPrice: 55 },
        fixedPrice: 71.5,
      },
    });
    assert.deepEqual(input.listingTerms, {
      listingFormat: "AUCTION",
      lifecycleTerms: {
        listingDurationInDays: "DAYS_10",
        scheduledToStartAt: "2026-12-19T03:00:00.000Z",
      },
      bestOfferTerms: { bestOfferEnabled: false },
      fulfillmentTerms: {
        packageSpecifications: {
          measurementSystem: "ENGLISH",
          packageDimensions: { length: 13, width: 9, height: 5 },
          packageWeight: { majorUnit: 2, minorUnit: 10 },
        },
        shippingTerms: {
          handlingTimeDuration: "DAYS_3",
          shippingServices: [{ rank: 1, shippingServiceCode: "USPSParcel" }],
          marketplaceShippingOptions: { costType: "CALCULATED" },
        },
      },
      returnTerms: {
        domesticReturnTerms: {
          refundMethod: "MONEY_BACK",
          returnAccepted: true,
          returnDuration: "DAYS_30",
          returnShipmentInvoicee: "BUYER",
        },
      },
      itemLocation: { postalCode: "85001", country: "US" },
    });
    assert.deepEqual(input.product.itemCondition, {
      conditionId: "3000",
      conditionDescription: "Scuff on left toe",
    });
  });

  it("escapes the description and keeps its line breaks", async () => {
    const { ebay, gateway } = setup();
    await gateway.validateListing(LISTING);
    assert.equal(
      ebay.listings[0]!.input.product.description,
      "<p>Worn twice.<br>Light wear.</p>" +
        "<p>Smoke-free &lt;script&gt;&quot;home&quot;&lt;/script&gt;</p>",
    );
  });

  it("sends no condition note for a new item, which eBay refuses", async () => {
    const { ebay, gateway } = setup();
    await gateway.validateListing({ ...LISTING, conditionId: "1000" });
    assert.deepEqual(ebay.listings[0]!.input.product.itemCondition, {
      conditionId: "1000",
    });
  });

  it("validates in VALIDATE mode with a fresh key and reports fees and warnings", async () => {
    const { ebay, gateway } = setup();
    const outcome = await gateway.validateListing(LISTING);
    await gateway.validateListing(LISTING);
    assert.deepEqual(
      ebay.listings.map((l) => l.mode),
      ["VALIDATE", "VALIDATE"],
    );
    assert.notEqual(
      ebay.listings[0]!.input.idempotencyKey,
      ebay.listings[1]!.input.idempotencyKey,
    );
    assert.equal(ebay.created.size, 0);
    assert.deepEqual(outcome.fees, [
      { type: "INSERTION", amountCents: 35, discountCents: 35 },
      { type: "SCHEDULED", amountCents: 0, discountCents: 0 },
    ]);
    assert.deepEqual(outcome.warnings, [
      "Funds from your sales may be on hold.",
    ]);
  });

  it("refuses to send a create that starts too soon", async () => {
    const { ebay, gateway } = setup();
    await assert.rejects(
      gateway.createScheduledListing(
        { ...LISTING, startAt: new Date(NOW.getTime() + 60_000) },
        newIdempotencyKey(),
      ),
      /createListing blocked/,
    );
    assert.equal(ebay.listings.length, 0);
  });

  it("returns eBay's reasons when it refuses a listing", async () => {
    const { ebay, gateway } = setup();
    ebay.overrides.set("VALIDATE", () =>
      Response.json({
        data: {
          createListing: {
            __typename: "CreateListingValidationError",
            violations: [
              {
                inputPath: ["product", "aspects"],
                violationCode: "LSTNG_ASPECT_MISSING",
                violationDescription: "Color is missing.",
              },
            ],
          },
        },
      }),
    );
    const outcome = await gateway.validateListing(LISTING);
    assert.equal(outcome.accepted, false);
    assert.deepEqual(outcome.violations, [
      {
        code: "LSTNG_ASPECT_MISSING",
        field: "product.aspects",
        message: "Color is missing.",
      },
    ]);
  });
});

describe("EbayGateway failures", () => {
  const create = (gateway: EbayGateway) =>
    gateway.createScheduledListing(LISTING, newIdempotencyKey());

  it("says the outcome is unknown when a create gets no clear answer", async () => {
    for (const answer of [
      () => new Response("down", { status: 502 }),
      () => Response.json({ data: null, errors: [{ message: "internal" }] }),
      () => new Response("<html>", { status: 200 }),
      (): Response => {
        throw new TypeError("connection reset");
      },
    ]) {
      const { ebay, gateway } = setup();
      ebay.overrides.set("EXECUTE", answer);
      await assert.rejects(create(gateway), kind("unavailable", true));
    }
  });

  it("knows nothing was created when eBay refuses the request itself", async () => {
    for (const [status, expected] of [
      [400, "rejected"],
      [401, "auth"],
      [429, "limit"],
    ] as const) {
      const { ebay, gateway } = setup();
      ebay.overrides.set("EXECUTE", () => new Response("no", { status }));
      await assert.rejects(create(gateway), kind(expected, false));
    }
  });

  it("knows nothing was created when only the sign-in failed", async () => {
    for (const [answer, expected] of [
      [() => new Response("invalid_grant", { status: 400 }), "auth"],
      [() => new Response("down", { status: 503 }), "unavailable"],
    ] as const) {
      const gateway = new EbayGateway(
        FAKE_EBAY_SETTINGS,
        async () => answer(),
        () => NOW,
      );
      await assert.rejects(create(gateway), kind(expected, false));
    }
  });

  it("reports missing eBay keys as a connection problem, without the server failing", async () => {
    await assert.rejects(
      new EbayGateway(new Map()).suggestCategories("shoes"),
      kind("auth", false),
    );
  });
});

describe("EbayGateway research", () => {
  it("returns categories with their path from the top", async () => {
    const { gateway } = setup();
    assert.deepEqual(await gateway.suggestCategories("nike shoes"), [
      {
        id: "15709",
        name: "Athletic Shoes",
        path: "Clothing, Shoes & Accessories > Men's Shoes > Athletic Shoes",
      },
    ]);
  });

  it("combines item specifics and conditions, and reuses them", async () => {
    const { ebay, gateway } = setup();
    const rules = await gateway.categoryRules("15709");
    assert.deepEqual(
      rules.specifics.filter((s) => s.required).map((s) => s.name),
      ["Brand", "US Shoe Size", "Color", "Department"],
    );
    assert.deepEqual(rules.conditions[1], {
      id: "3000",
      name: "Pre-owned - Good",
    });
    const before = ebay.requests.length;
    await gateway.categoryRules("15709");
    assert.equal(ebay.requests.length, before);
  });

  it("returns asking prices", async () => {
    const { gateway } = setup();
    const items = await gateway.searchForSale("nike pegasus 40", "15709");
    assert.equal(items[0]?.price, "$62.00");
  });
});
