// Copyright (c) 2026 DPSystems, LLC.
// Builds the createListing request for a scheduled auction. Every field that costs money
// or exposes the account is fixed here: format, length, no reserve, no Best Offer.

import { assertSafeCreateListingInput } from "./listing-safety.ts";

export interface AuctionListing {
  sku: string;
  title: string;
  /** Plain text; turned into safe HTML here. */
  description: string;
  categoryId: string;
  itemSpecifics: { name: string; values: string[] }[];
  conditionId: string;
  conditionNote?: string;
  imageUrls: string[];
  startPriceCents: number;
  buyItNowCents: number;
  package: {
    lengthIn: number;
    widthIn: number;
    heightIn: number;
    weightOz: number;
  };
  postalCode: string;
  shippingService: string;
  handlingDays: number;
  returnDays: number;
  startAt: Date;
}

const NEW_CONDITION_ID = "1000";
const MAX_CONDITION_NOTE = 1000;

/** eBay shows descriptions as HTML, so text is escaped and line breaks are kept. */
export function descriptionHtml(text: string): string {
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return escaped
    .split(/\r?\n\s*\r?\n/)
    .map((block) => `<p>${block.trim().replace(/\r?\n/g, "<br>")}</p>`)
    .join("");
}

export function buildAuctionInput(
  listing: AuctionListing,
  operationMode: "VALIDATE" | "EXECUTE",
  idempotencyKey: string,
  now: Date,
) {
  const input = {
    sku: listing.sku,
    idempotencyKey,
    marketplace: "EBAY_US",
    product: {
      title: listing.title,
      description: descriptionHtml(listing.description),
      categories: { primaryCategoryId: listing.categoryId },
      aspects: listing.itemSpecifics,
      imageUrls: listing.imageUrls,
      itemCondition: {
        conditionId: listing.conditionId,
        // eBay takes a condition note only for items that aren't new.
        ...(listing.conditionId === NEW_CONDITION_ID ||
        listing.conditionNote === undefined
          ? {}
          : {
              conditionDescription: listing.conditionNote.slice(
                0,
                MAX_CONDITION_NOTE,
              ),
            }),
      },
    },
    listingItems: {
      items: [
        {
          itemTerms: {
            availability: { quantityAvailable: 1 },
            pricingTerms: {
              // No reservePrice: every listing sells at its starting price or above (FR-PRICE-017).
              auctionPrice: { startingBidPrice: listing.startPriceCents / 100 },
              // On an auction, fixedPrice is the Buy It Now price.
              fixedPrice: listing.buyItNowCents / 100,
            },
          },
        },
      ],
    },
    listingTerms: {
      listingFormat: "AUCTION",
      lifecycleTerms: {
        listingDurationInDays: "DAYS_10",
        scheduledToStartAt: listing.startAt.toISOString(),
      },
      bestOfferTerms: { bestOfferEnabled: false },
      fulfillmentTerms: {
        packageSpecifications: {
          measurementSystem: "ENGLISH",
          packageDimensions: {
            length: listing.package.lengthIn,
            width: listing.package.widthIn,
            height: listing.package.heightIn,
          },
          packageWeight: {
            majorUnit: Math.floor(listing.package.weightOz / 16),
            minorUnit: listing.package.weightOz % 16,
          },
        },
        shippingTerms: {
          handlingTimeDuration: `DAYS_${listing.handlingDays}`,
          // One domestic service and nothing international (FR-TERMS-007). Calculated
          // shipping carries no cost: eBay works it out from the package.
          shippingServices: [
            { rank: 1, shippingServiceCode: listing.shippingService },
          ],
          marketplaceShippingOptions: { costType: "CALCULATED" },
        },
      },
      returnTerms: {
        domesticReturnTerms: {
          refundMethod: "MONEY_BACK",
          returnAccepted: true,
          returnDuration: `DAYS_${listing.returnDays}`,
          returnShipmentInvoicee: "BUYER",
        },
      },
      itemLocation: { postalCode: listing.postalCode, country: "US" },
    },
    options: { operationMode },
  };
  // Nothing leaves this module without the last safety check.
  assertSafeCreateListingInput(input, now);
  return input;
}
