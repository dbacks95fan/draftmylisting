// Copyright (c) 2026 DPSystems, LLC.
// Asks the real eBay whether it accepts our kind of auction, before anything is deployed:
//   node src/cli/check-ebay.ts <settings file> <photo.jpg>
// It uploads one photo to eBay's picture hosting and has eBay validate a sample listing.
// It never creates a listing: validateListing is the only listing call it makes.

import { pathToFileURL } from "node:url";
import { loadEnvFile } from "../ebay/env-file.ts";
import {
  EbayError,
  EbayGateway,
  type AuctionListing,
  type CategoryRules,
} from "../ebay/gateway.ts";
import { buyItNowCents, formatUsd } from "../pricing/pricing.ts";
import { formatEastern, nextAuctionTimes } from "../schedule/schedule.ts";

const SAMPLE_QUERY = "mens nike running shoes size 10";
/** Sensible answers for the sample; any other required detail gets eBay's first value. */
const SAMPLE_DETAILS: Record<string, string> = {
  Brand: "Nike",
  "US Shoe Size": "10",
  Color: "Black",
};
const USED_CONDITION_ID = "3000";
const START_CENTS = 2000;

type EbayForCheck = Pick<
  EbayGateway,
  "suggestCategories" | "categoryRules" | "uploadPhoto" | "validateListing"
>;

function sampleSpecifics(
  rules: CategoryRules,
): AuctionListing["itemSpecifics"] {
  return rules.specifics
    .filter((s) => s.required)
    .map((s) => {
      const wanted = SAMPLE_DETAILS[s.name];
      const usable =
        wanted !== undefined && (!s.fixedValues || s.values.includes(wanted));
      return {
        name: s.name,
        values: [usable ? wanted : (s.values[0] ?? "Does not apply")],
      };
    });
}

/** Returns true when eBay accepts the sample auction. */
export async function checkEbay(
  ebay: EbayForCheck,
  postalCode: string,
  photoPath: string,
  print: (line: string) => void,
  now: Date,
): Promise<boolean> {
  let step = "Finding a category";
  try {
    const [category] = await ebay.suggestCategories(SAMPLE_QUERY);
    if (category === undefined) {
      print(`FAIL  ${step}: eBay suggested none.`);
      return false;
    }
    print(`PASS  ${step}: ${category.path} (${category.id})`);

    step = "Reading eBay's rules for it";
    const rules = await ebay.categoryRules(category.id);
    const condition =
      rules.conditions.find((c) => c.id === USED_CONDITION_ID) ??
      rules.conditions[0];
    if (condition === undefined) {
      print(`FAIL  ${step}: eBay listed no allowed conditions.`);
      return false;
    }
    print(
      `PASS  ${step}: ${rules.specifics.filter((s) => s.required).length} required details, ${rules.conditions.length} conditions`,
    );

    step = "Uploading the photo";
    const photo = await ebay.uploadPhoto(photoPath);
    print(`PASS  ${step}`);

    step = "Having eBay check a 10-day scheduled auction";
    const { startAt, endAt } = nextAuctionTimes(now);
    const outcome = await ebay.validateListing({
      sku: "dml-check",
      title: "DraftMyListing check only - Nike Shoes Men's 10",
      description: "A check of the listing format. Never published.",
      categoryId: category.id,
      itemSpecifics: sampleSpecifics(rules),
      conditionId: condition.id,
      conditionNote: "Light wear",
      imageUrls: [photo.imageUrl],
      startPriceCents: START_CENTS,
      buyItNowCents: buyItNowCents(START_CENTS),
      package: { lengthIn: 13, widthIn: 9, heightIn: 5, weightOz: 42 },
      postalCode,
      // The same terms migration 002 seeds for the household.
      shippingService: "USPSParcel",
      handlingDays: 3,
      returnDays: 30,
      startAt,
    });
    if (!outcome.accepted) {
      print(`FAIL  ${step}: eBay said no.`);
      for (const v of outcome.violations) {
        print(`      ${v.code} ${v.field}: ${v.message}`);
      }
      return false;
    }
    print(`PASS  ${step}`);
    print(
      `      It would run ${formatEastern(startAt)} to ${formatEastern(endAt)}`,
    );
    for (const fee of outcome.fees) {
      print(
        `      Fee ${fee.type}: ${formatUsd(fee.amountCents)}, less ${formatUsd(fee.discountCents)}`,
      );
    }
    for (const warning of outcome.warnings) {
      print(`      Warning: ${warning}`);
    }
    return true;
  } catch (error) {
    // Run by the admin, so it shows eBay's own reason; the detail never holds a token.
    print(
      `FAIL  ${step}: ${error instanceof EbayError ? error.detail : String(error)}`,
    );
    return false;
  }
}

async function main(args: string[]): Promise<number> {
  const [settingsFile, photoPath] = args;
  if (settingsFile === undefined || photoPath === undefined) {
    console.error("Usage: node src/cli/check-ebay.ts <settings file> <photo>");
    return 2;
  }
  const settings = loadEnvFile(settingsFile);
  const postalCode = settings.get("DRAFTMYLISTING_POSTAL_CODE") ?? "";
  if (!/^\d{5}$/.test(postalCode)) {
    console.error(
      "Set DRAFTMYLISTING_POSTAL_CODE to your 5-digit postal code in the settings file.",
    );
    return 2;
  }
  const accepted = await checkEbay(
    new EbayGateway(settings),
    postalCode,
    photoPath,
    console.log,
    new Date(),
  );
  console.log(
    accepted
      ? "DONE  eBay accepts our auctions. Nothing was created."
      : "STOP  Something needs fixing first. Nothing was created.",
  );
  return accepted ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
