// Copyright (c) 2026 DPSystems, LLC.
// Tests the draft rules: what's missing, the condition gate, prices, photos, the upload
// link, and submitting without ever creating a listing twice.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FAKE_EBAY_SETTINGS, FakeEbay } from "../../test/fixtures/fake-ebay.ts";
import { testPng } from "../../test/fixtures/photos.ts";
import { EbayError, EbayGateway } from "../ebay/gateway.ts";
import { openStore, type Store } from "../store/db.ts";
import { DraftError, Drafts, type Comparable } from "./drafts.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const PHOTO = testPng(1200, 900);
const SPECIFICS = [
  { name: "Brand", values: ["Nike"] },
  { name: "US Shoe Size", values: ["11"] },
  { name: "Color", values: ["Blue"] },
  { name: "Department", values: ["Men"] },
];
const SALES: Comparable[] = [50, 55, 60].map((dollars, i) => ({
  title: `Nike Pegasus ${i}`,
  priceCents: dollars * 100,
  soldOn: "2026-12-01",
  source: "example.com",
}));

let dir: string;
let store: Store;
let ebay: FakeEbay;
let now: Date;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dml-drafts-"));
  store = openStore(dir);
  store.exec("UPDATE household_settings SET postal_code = '85001'");
  ebay = new FakeEbay();
  now = new Date("2026-12-17T20:00:00Z");
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function open(createListings = true): Drafts {
  return new Drafts({
    store,
    ebay: new EbayGateway(FAKE_EBAY_SETTINGS, ebay.fetch, () => now),
    photosDir: join(dir, "photos"),
    createListings,
    now: () => now,
  });
}

async function complete(drafts: Drafts): Promise<string> {
  const id = await drafts.saveDetails(undefined, {
    title: "Nike Pegasus 40 Men's 11 Blue",
    description: "Comfortable running shoes.",
    categoryId: "15709",
    itemSpecifics: SPECIFICS,
    conditionId: "3000",
    conditionNote: "Worn twice.",
    flaws: ["scuff on left toe"],
    package: { lengthIn: 13, widthIn: 9, heightIn: 5, weightOz: 42 },
  });
  drafts.confirmCondition(id, "3000");
  drafts.setPrices(id, 55, "sold", SALES);
  drafts.addPhotos(id, [{ bytes: PHOTO, role: "main" }]);
  return id;
}

const refuses = (pattern: RegExp) => (error: unknown) =>
  error instanceof DraftError && pattern.test(error.message);

describe("filling in a draft", () => {
  it("starts from nothing and lists everything still needed at once", async () => {
    const drafts = open();
    const id = await drafts.saveDetails(undefined, {});
    assert.deepEqual(drafts.view(id).still_needed, [
      "eBay category (use suggest_category)",
      "title",
      "description",
      "proposed condition",
      "estimated package size and weight",
      "starting price (use set_prices)",
      "at least one photo",
    ]);
  });

  it("names each missing required item detail, and offers the other conditions", async () => {
    const drafts = open();
    const id = await drafts.saveDetails(undefined, {
      categoryId: "15709",
      itemSpecifics: SPECIFICS.slice(0, 2),
      conditionId: "3000",
    });
    const view = drafts.view(id);
    assert.deepEqual(
      view.still_needed.filter((n) => n.startsWith("item detail")),
      ["item detail: Color", "item detail: Department"],
    );
    assert.deepEqual(view.other_allowed_conditions, [
      { id: "1000", name: "New with box" },
    ]);
  });

  it("changes only what is given, across a restart", async () => {
    const id = await complete(open());
    const reopened = open();
    await reopened.saveDetails(id, { title: "Shorter title" });
    const view = reopened.view(id);
    assert.equal(view.title, "Shorter title");
    assert.equal(view.description, "Comfortable running shoes.");
    assert.deepEqual(view.still_needed, []);
  });

  it("accepts an 80-character title and refuses 81", async () => {
    const drafts = open();
    await drafts.saveDetails(undefined, { title: "x".repeat(80) });
    await assert.rejects(
      drafts.saveDetails(undefined, { title: "x".repeat(81) }),
      refuses(/this one is 81/),
    );
  });

  it("refuses values and conditions eBay doesn't take, saving nothing", async () => {
    const drafts = open();
    await assert.rejects(
      drafts.saveDetails(undefined, {
        categoryId: "15709",
        itemSpecifics: [{ name: "Department", values: ["Men's"] }],
      }),
      refuses(/It takes: Men, Boys/),
    );
    await assert.rejects(
      drafts.saveDetails(undefined, {
        categoryId: "15709",
        conditionId: "7000",
      }),
      refuses(/It allows: New with box \(1000\), Pre-owned - Good \(3000\)/),
    );
    const count = store.prepare("SELECT COUNT(*) AS n FROM drafts").get();
    assert.equal(count?.n, 0);
  });

  it("refuses a package over the shipping service's weight or size", async () => {
    const drafts = open();
    const box = { lengthIn: 20, widthIn: 10, heightIn: 10, weightOz: 1120 };
    await drafts.saveDetails(undefined, { package: box });
    for (const tooBig of [
      { ...box, weightOz: 1121 },
      { ...box, lengthIn: 91 },
    ]) {
      await assert.rejects(
        drafts.saveDetails(undefined, { package: tooBig }),
        refuses(/too big or heavy/),
      );
    }
  });
});

describe("the condition gate", () => {
  it("won't submit until the member has confirmed the condition", async () => {
    const drafts = open();
    const id = await complete(drafts);
    await drafts.saveDetails(id, { flaws: ["scuff", "missing lace"] });
    await assert.rejects(
      drafts.submit(id),
      refuses(/the member's confirmation of the condition/),
    );
    assert.equal(ebay.listings.length, 0);
  });

  it("asks again when the condition, its note or the flaws change, not for other edits", async () => {
    const drafts = open();
    const id = await complete(drafts);
    await drafts.saveDetails(id, { title: "New words", conditionId: "3000" });
    assert.equal(drafts.view(id).condition_confirmed, true);
    for (const change of [
      { conditionId: "1000" },
      { conditionNote: "Worn often." },
      { flaws: [] },
    ]) {
      drafts.confirmCondition(id, "3000");
      await drafts.saveDetails(id, change);
      assert.equal(drafts.view(id).condition_confirmed, false);
    }
  });
});

describe("prices", () => {
  it("works out Buy It Now and keeps the evidence", async () => {
    const drafts = open();
    const id = await complete(drafts);
    drafts.setPrices(id, 55, "sold", [...SALES, ...SALES]);
    const view = drafts.view(id);
    assert.equal(view.starting_price, "$55.00");
    assert.equal(view.buy_it_now_price, "$71.50");
    assert.equal(view.price_evidence?.count, 6);
    assert.equal(view.price_evidence?.range, "$50.00 to $60.00");
    assert.equal(view.price_evidence?.examples.length, 5);
    assert.deepEqual(view.price_evidence?.examples[0], {
      title: "Nike Pegasus 0",
      price: "$50.00",
      sold_on: "2026-12-01",
      source: "example.com",
    });
  });

  it("counts only sales from the last 90 days", async () => {
    const drafts = open();
    const id = await complete(drafts);
    for (const soldOn of ["2026-09-01", "2027-06-01", "last week", undefined]) {
      assert.throws(
        () =>
          drafts.setPrices(id, 55, "sold", [
            ...SALES.slice(0, 2),
            { ...SALES[2]!, soldOn },
          ]),
        refuses(/2 of those given count/),
      );
    }
  });

  it("takes asking prices or the member's own price when there are no sales", async () => {
    const drafts = open();
    const id = await complete(drafts);
    assert.throws(
      () => drafts.setPrices(id, 40, "asking", []),
      refuses(/ask the member/),
    );
    drafts.setPrices(id, 40, "member", []);
    assert.equal(drafts.view(id).price_evidence?.basis, "member");
  });

  it("refuses a price under eBay's minimum", async () => {
    const drafts = open();
    const id = await complete(drafts);
    assert.throws(
      () => drafts.setPrices(id, 0.98, "member", []),
      refuses(/at least \$0\.99/),
    );
  });
});

describe("photos", () => {
  it("orders main, front, back, labels, others, then flaws", async () => {
    const drafts = open();
    const id = await drafts.saveDetails(undefined, {});
    drafts.addPhotos(id, [
      { bytes: PHOTO, role: "flaw" },
      { bytes: PHOTO, role: "label" },
      { bytes: PHOTO, role: "back" },
    ]);
    const photos = drafts.addPhotos(id, [
      { bytes: PHOTO, role: "front" },
      { bytes: PHOTO, role: "main" },
    ]);
    assert.deepEqual(
      photos.map((p) => p.role),
      ["main", "front", "back", "label", "flaw"],
    );
  });

  it("takes a new order, if it names every photo once", async () => {
    const drafts = open();
    const id = await drafts.saveDetails(undefined, {});
    const [a, b] = drafts
      .addPhotos(id, [
        { bytes: PHOTO, role: "other" },
        { bytes: PHOTO, role: "other" },
      ])
      .map((p) => p.id);
    assert.deepEqual(
      drafts.setPhotoOrder(id, [b!, a!]).map((p) => p.id),
      [b, a],
    );
    for (const wrong of [[a!], [a!, a!], [a!, b!, "x"]]) {
      assert.throws(
        () => drafts.setPhotoOrder(id, wrong),
        refuses(/exactly once/),
      );
    }
  });

  it("holds 12 photos and refuses a 13th", async () => {
    const drafts = open();
    const id = await drafts.saveDetails(undefined, {});
    const photo = { bytes: PHOTO, role: "other" as const };
    drafts.addPhotos(id, Array(12).fill(photo));
    assert.throws(
      () => drafts.addPhotos(id, [photo]),
      refuses(/Which ones should be left out/),
    );
  });

  it("refuses small, HEIC and non-photo files, keeping none of the batch", async () => {
    const drafts = open();
    const id = await drafts.saveDetails(undefined, {});
    const heic = Buffer.from("....ftypheic........");
    for (const [bytes, pattern] of [
      [testPng(499, 300), /Photo 2 is too small \(499 × 300\)/],
      [heic, /Photo 2 is in the iPhone HEIC format/],
      [Buffer.from("not a photo at all"), /Photo 2 isn't a photo/],
    ] as const) {
      assert.throws(
        () =>
          drafts.addPhotos(id, [
            { bytes: PHOTO, role: "main" },
            { bytes, role: "other" },
          ]),
        refuses(pattern),
      );
    }
    assert.deepEqual(drafts.photos(id), []);
    assert.equal(existsSync(join(dir, "photos", id)), false);
    drafts.addPhotos(id, [{ bytes: testPng(500, 300), role: "main" }]);
    assert.equal(readdirSync(join(dir, "photos", id)).length, 1);
  });
});

describe("the upload link", () => {
  it("works for one draft until it expires, is replaced or is ended", async () => {
    const drafts = open();
    const id = await drafts.saveDetails(undefined, { title: "Shoes" });
    const first = drafts.issueUploadToken(id);
    assert.deepEqual(drafts.draftForUpload(first), { id, title: "Shoes" });
    const second = drafts.issueUploadToken(id);
    assert.equal(drafts.draftForUpload(first), undefined);

    now = new Date(now.getTime() + 61 * 60 * 1000);
    assert.equal(drafts.draftForUpload(second), undefined);

    const third = drafts.issueUploadToken(id);
    drafts.endUploadLink(id);
    assert.equal(drafts.draftForUpload(third), undefined);
    assert.equal(drafts.draftForUpload(""), undefined);
  });

  it("is stored only as a hash", async () => {
    const drafts = open();
    const id = await drafts.saveDetails(undefined, {});
    const token = drafts.issueUploadToken(id);
    const row = JSON.stringify(store.prepare("SELECT * FROM drafts").all());
    assert.ok(!row.includes(token));
  });
});

describe("submitting", () => {
  it("only checks with eBay while creating is switched off", async () => {
    const drafts = open(false);
    const id = await complete(drafts);
    const { created, result } = await drafts.submit(id);
    assert.equal(created, false);
    assert.equal(result.fees_to_pay, "$0.00");
    assert.equal(result.link, undefined);
    assert.deepEqual(
      ebay.listings.map((l) => l.mode),
      ["VALIDATE"],
    );
    assert.equal(drafts.view(id).status, "drafting");
  });

  it("validates, then schedules, and reports everything the member needs", async () => {
    const drafts = open();
    const id = await complete(drafts);
    const { created, result } = await drafts.submit(id);
    assert.equal(created, true);
    assert.deepEqual(
      ebay.listings.map((l) => l.mode),
      ["VALIDATE", "EXECUTE"],
    );
    assert.deepEqual(result, {
      title: "Nike Pegasus 40 Men's 11 Blue",
      starting_price: "$55.00",
      buy_it_now_price: "$71.50",
      fees: [
        { type: "INSERTION", amount: "$0.35", discount: "$0.35" },
        { type: "SCHEDULED", amount: "$0.00", discount: "$0.00" },
      ],
      fees_to_pay: "$0.00",
      goes_live_utc: "2026-12-19T03:00:00.000Z",
      goes_live_eastern: result.goes_live_eastern,
      ends_utc: "2026-12-29T03:00:00.000Z",
      ends_eastern: result.ends_eastern,
      warnings_from_ebay: ["Funds from your sales may be on hold."],
      link: "https://www.ebay.com/itm/227000000001",
    });
    assert.match(result.ends_eastern, /Mon, Dec 28.*10:00 PM EST/);
  });

  it("states the condition and every flaw in the listing itself", async () => {
    const drafts = open();
    await drafts.submit(await complete(drafts));
    const { description } = ebay.listings[1]!.input.product;
    assert.match(description, /Condition: Pre-owned - Good\. Worn twice\./);
    assert.match(description, /Flaws: scuff on left toe\./);
  });

  it("never creates a second listing when submitted again, or twice at once", async () => {
    const drafts = open();
    const id = await complete(drafts);
    const both = await Promise.allSettled([
      drafts.submit(id),
      drafts.submit(id),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), [
      "fulfilled",
      "rejected",
    ]);
    const again = await drafts.submit(id);
    assert.equal(again.result.link, "https://www.ebay.com/itm/227000000001");
    assert.equal(ebay.listings.filter((l) => l.mode === "EXECUTE").length, 1);
    await assert.rejects(
      drafts.saveDetails(id, { title: "Other" }),
      refuses(/already scheduled/),
    );
  });

  it("repeats the same request after a lost answer, even after a restart", async () => {
    const drafts = open();
    const id = await complete(drafts);
    ebay.afterCreate = () => {
      throw new TypeError("connection reset");
    };
    await assert.rejects(
      drafts.submit(id),
      (error) =>
        error instanceof EbayError && /didn't confirm/.test(error.message),
    );
    assert.equal(drafts.view(id).status, "submitting");
    await assert.rejects(
      drafts.saveDetails(id, { title: "Other" }),
      refuses(/never confirmed/),
    );

    now = new Date(now.getTime() + 10 * 60 * 1000);
    const { created } = await open().submit(id);
    assert.equal(created, true);
    assert.equal(ebay.created.size, 1);
    const creates = ebay.listings.filter((l) => l.mode === "EXECUTE");
    assert.equal(creates.length, 2);
    assert.deepEqual(creates[0]!.input, creates[1]!.input);
  });

  it("won't repeat a lost create once its start is too close, or with creating off", async () => {
    const id = await complete(open());
    ebay.overrides.set("EXECUTE", () => new Response("", { status: 504 }));
    await assert.rejects(open().submit(id));
    await assert.rejects(open(false).submit(id), refuses(/switched off/));
    now = new Date(now.getTime() + 2 * DAY_MS);
    await assert.rejects(open().submit(id), refuses(/start a new draft/));
    assert.equal(ebay.created.size, 0);
  });

  it("passes on eBay's reasons, and the draft can be fixed and sent again", async () => {
    const drafts = open();
    const id = await complete(drafts);
    const rejection = () =>
      Response.json({
        data: {
          createListing: {
            __typename: "CreateListingValidationError",
            violations: [
              {
                inputPath: "product.title",
                violationCode: "BAD_TITLE",
                violationDescription: "Title not allowed.",
              },
            ],
          },
        },
      });
    for (const mode of ["VALIDATE", "EXECUTE"]) {
      ebay.overrides.set(mode, rejection);
      await assert.rejects(
        drafts.submit(id),
        refuses(/Title not allowed\. \(product\.title\) BAD_TITLE/),
      );
      assert.equal(drafts.view(id).status, "drafting");
    }
    await drafts.saveDetails(id, { title: "Better title" });
    assert.equal((await drafts.submit(id)).created, true);
  });

  it("keeps finished photo uploads when one fails, and names the photo", async () => {
    const drafts = open();
    const id = await complete(drafts);
    drafts.addPhotos(id, [{ bytes: PHOTO, role: "back" }]);
    ebay.failUpload = 2;
    await assert.rejects(drafts.submit(id), /Photo 2 couldn't be sent to eBay/);
    await drafts.submit(id);
    assert.equal(ebay.uploads, 3);
    assert.equal(ebay.listings[0]!.input.product.imageUrls.length, 2);
  });

  it("says so when eBay reports the new listing as anything but scheduled", async () => {
    const drafts = open();
    const id = await complete(drafts);
    ebay.overrides.set("EXECUTE", () =>
      Response.json({
        data: {
          createListing: {
            __typename: "CreateListingSuccess",
            listing: {
              listingId: "1",
              listingTerms: { lifecycleTerms: { listingStatus: "ACTIVE" } },
            },
          },
        },
      }),
    );
    const { result } = await drafts.submit(id);
    assert.match(result.warnings_from_ebay[0] ?? "", /as ACTIVE instead/);
  });

  it("needs the household's postal code", async () => {
    const drafts = open();
    const id = await complete(drafts);
    store.exec("UPDATE household_settings SET postal_code = NULL");
    await assert.rejects(
      drafts.submit(id),
      refuses(/DRAFTMYLISTING_POSTAL_CODE/),
    );
  });
});
