// Copyright (c) 2026 DPSystems, LLC.
// Tests the pre-deployment eBay check: it reports each step and can only ever validate.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { FAKE_EBAY_SETTINGS, FakeEbay } from "../../test/fixtures/fake-ebay.ts";
import { EbayGateway } from "../ebay/gateway.ts";
import { checkEbay } from "./check-ebay.ts";

const NOW = new Date("2026-12-17T20:00:00Z");
const dir = mkdtempSync(join(tmpdir(), "dml-check-"));
const photo = join(dir, "photo.jpg");
writeFileSync(photo, "photo");
after(() => rmSync(dir, { recursive: true, force: true }));

async function run(ebay: FakeEbay) {
  const lines: string[] = [];
  const accepted = await checkEbay(
    new EbayGateway(FAKE_EBAY_SETTINGS, ebay.fetch, () => NOW),
    "85001",
    photo,
    (line) => lines.push(line),
    NOW,
  );
  return { accepted, text: lines.join("\n") };
}

describe("checkEbay", () => {
  it("validates one complete auction, reports the fees and creates nothing", async () => {
    const ebay = new FakeEbay();
    const { accepted, text } = await run(ebay);
    assert.equal(accepted, true);
    assert.match(text, /Fee INSERTION: \$0\.35, less \$0\.35/);
    assert.deepEqual(
      ebay.listings.map((l) => l.mode),
      ["VALIDATE"],
    );
    assert.equal(ebay.created.size, 0);
    const { product, listingTerms } = ebay.listings[0]!.input;
    assert.equal(listingTerms.listingFormat, "AUCTION");
    assert.deepEqual(product.aspects, [
      { name: "Brand", values: ["Nike"] },
      { name: "US Shoe Size", values: ["10"] },
      { name: "Color", values: ["Black"] },
      { name: "Department", values: ["Men"] },
    ]);
  });

  it("shows eBay's reasons when it refuses the auction", async () => {
    const ebay = new FakeEbay();
    ebay.overrides.set("VALIDATE", () =>
      Response.json({
        data: {
          createListing: {
            __typename: "CreateListingValidationError",
            violations: [
              {
                inputPath: ["listingTerms", "listingFormat"],
                violationCode: "LSTNG_BAD_FORMAT",
                violationDescription: "Format not allowed.",
              },
            ],
          },
        },
      }),
    );
    const { accepted, text } = await run(ebay);
    assert.equal(accepted, false);
    assert.match(
      text,
      /LSTNG_BAD_FORMAT listingTerms\.listingFormat: Format not allowed\./,
    );
  });

  it("names the step that failed and stops there", async () => {
    const ebay = new FakeEbay();
    ebay.failUpload = 1;
    const { accepted, text } = await run(ebay);
    assert.equal(accepted, false);
    assert.match(text, /FAIL {2}Uploading the photo: .*HTTP 503/);
    assert.equal(ebay.listings.length, 0);
  });
});
