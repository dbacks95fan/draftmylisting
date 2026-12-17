// Copyright (c) 2026 DPSystems, LLC.
// End-to-end test of UC-01, list an item from photos: the official MCP client plays the
// assistant, a plain web request plays the member's phone, and eBay is a stand-in.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { testPng } from "../fixtures/photos.ts";
import { connect, signIn, startApp, type RunningApp } from "./harness.ts";

const PHOTO = testPng(1600, 1200);

let app: RunningApp;
let client: Client;

async function start(settings: Record<string, string>): Promise<void> {
  app = await startApp(settings);
  client = await connect(app.base, (await signIn(app.base)).accessToken);
}

beforeEach(() =>
  start({
    DRAFTMYLISTING_POSTAL_CODE: "85001",
    DRAFTMYLISTING_CREATE_LISTINGS: "on",
  }),
);
afterEach(async () => {
  await client.close();
  await app.stop();
});

async function call(
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { text: string }[];
  return { isError: result.isError === true, text: first?.text ?? "" };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool answers are free-form JSON
async function ok(name: string, args: Record<string, unknown>): Promise<any> {
  const { isError, text } = await call(name, args);
  assert.equal(isError, false, text);
  return JSON.parse(text);
}

function photoForm(photos: Buffer[]): FormData {
  const form = new FormData();
  photos.forEach((bytes, i) =>
    form.append("photos", new Blob([new Uint8Array(bytes)]), `IMG_${i}.png`),
  );
  return form;
}

/** Everything up to the photos, as an assistant would do it. */
async function draftShoes(): Promise<string> {
  const { categories } = await ok("suggest_category", {
    query: "men's Nike running shoes",
  });
  const details = await ok("get_item_specifics", {
    category_id: categories[0].id,
  });
  assert.deepEqual(
    details.required.map((r: { name: string }) => r.name),
    ["Brand", "US Shoe Size", "Color", "Department"],
  );
  // The size isn't visible in the photos, so it is left for the member.
  const draft = await ok("save_draft", {
    title: "Nike Pegasus 40 Men's Running Shoes Blue",
    description: "Comfortable daily trainers.",
    category_id: categories[0].id,
    item_specifics: [
      { name: "Brand", values: ["Nike"] },
      { name: "Color", values: ["Blue"] },
      { name: "Department", values: ["Men"] },
    ],
    condition_id: "3000",
    flaws: ["scuff on left toe"],
    package: { length_in: 13, width_in: 9, height_in: 5, weight_oz: 41.2 },
  });
  assert.ok(draft.still_needed.includes("item detail: US Shoe Size"));
  assert.deepEqual(draft.condition, { id: "3000", name: "Pre-owned - Good" });
  assert.deepEqual(draft.other_allowed_conditions, [
    { id: "1000", name: "New with box" },
  ]);

  const { draft_id } = draft;
  await ok("save_draft", {
    draft_id,
    item_specifics: [{ name: "US Shoe Size", values: ["11"] }],
  });
  await ok("confirm_condition", {
    draft_id,
    condition_id: "3000",
    member_confirmed: true,
  });
  const today = new Date().toISOString().slice(0, 10);
  const priced = await ok("set_prices", {
    draft_id,
    starting_price: 55,
    basis: "sold",
    comparables: [52, 55, 61.5].map((price) => ({
      title: "Nike Pegasus 40",
      price,
      sold_on: today,
      source: "example.com",
    })),
  });
  assert.equal(priced.buy_it_now_price, "$71.50");
  assert.equal(priced.evidence.range, "$52.00 to $61.50");
  assert.deepEqual(priced.still_needed, ["at least one photo"]);
  return draft_id;
}

describe("UC-01: list an item from photos", () => {
  it("goes from photos sent by link to a scheduled auction", async () => {
    const draft_id = await draftShoes();
    const { link } = await ok("get_photo_upload_link", { draft_id });
    const page = await fetch(link);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /'none'/);
    const html = await page.text();
    assert.match(html, /For: Nike Pegasus 40 Men&#39;s Running Shoes Blue/);
    assert.match(html, /accept="image\/jpeg,image\/png"/);

    const sent = await fetch(link, {
      method: "POST",
      body: photoForm([PHOTO, PHOTO]),
    });
    assert.equal(sent.status, 200);
    assert.match(await sent.text(), /Photos received/);

    const draft = await ok("get_draft", { draft_id });
    assert.deepEqual(
      draft.photos.map((p: { role: string }) => p.role),
      ["main", "other"],
    );
    assert.deepEqual(draft.still_needed, []);

    const listing = await ok("submit_draft", { draft_id });
    assert.equal(listing.outcome, "scheduled");
    assert.equal(listing.link, "https://www.ebay.com/itm/227000000001");
    assert.equal(listing.fees_to_pay, "$0.00");
    assert.match(listing.ends_eastern, /10:00 PM/);
    assert.ok(
      Date.parse(listing.goes_live_utc) - Date.now() >= 24 * 60 * 60 * 1000,
    );
    assert.deepEqual(
      app.ebay.listings.map((l) => l.mode),
      ["VALIDATE", "EXECUTE"],
    );
    // 41.2 oz rounds up to 42: 2 lb 10 oz.
    assert.deepEqual(
      app.ebay.listings[1]!.input.listingTerms.fulfillmentTerms
        .packageSpecifications.packageWeight,
      { majorUnit: 2, minorUnit: 10 },
    );

    const again = await ok("submit_draft", { draft_id });
    assert.equal(again.link, listing.link);
    assert.equal(app.ebay.created.size, 1);
  });

  it("takes photos straight from the chat when the assistant can send them", async () => {
    const draft_id = await draftShoes();
    const added = await ok("add_photos", {
      draft_id,
      photos: [
        { image_base64: PHOTO.toString("base64"), role: "flaw" },
        { image_base64: PHOTO.toString("base64"), role: "main" },
      ],
    });
    assert.deepEqual(
      added.photos.map((p: { role: string }) => p.role),
      ["main", "flaw"],
    );
    assert.equal((await ok("submit_draft", { draft_id })).outcome, "scheduled");
  });

  it("creates nothing unless creating listings is switched on", async () => {
    await client.close();
    await app.stop();
    await start({ DRAFTMYLISTING_POSTAL_CODE: "85001" });
    const draft_id = await draftShoes();
    await ok("add_photos", {
      draft_id,
      photos: [{ image_base64: PHOTO.toString("base64"), role: "main" }],
    });
    const checked = await ok("submit_draft", { draft_id });
    assert.equal(checked.outcome, "checked_only");
    assert.equal(checked.link, undefined);
    assert.match(checked.next_step, /NOTHING was created/);
    assert.deepEqual(
      app.ebay.listings.map((l) => l.mode),
      ["VALIDATE"],
    );
  });

  it("says what's missing instead of failing when a draft isn't ready", async () => {
    const { draft_id } = await ok("save_draft", {});
    const early = await call("submit_draft", { draft_id });
    assert.equal(early.isError, true);
    assert.match(early.text, /Still needed: eBay category .*title/);
    const unasked = await call("confirm_condition", {
      draft_id,
      condition_id: "3000",
      member_confirmed: false,
    });
    assert.match(unasked.text, /Ask the member to confirm/);
  });

  it("explains an eBay outage in plain words and logs the detail", async () => {
    const draft_id = await draftShoes();
    await ok("add_photos", {
      draft_id,
      photos: [{ image_base64: PHOTO.toString("base64"), role: "main" }],
    });
    app.ebay.overrides.set(
      "VALIDATE",
      () => new Response("gateway down", { status: 502 }),
    );
    const { isError, text } = await call("submit_draft", { draft_id });
    assert.equal(isError, true);
    assert.match(text, /eBay isn't answering right now/);
    assert.doesNotMatch(text, /502|gateway/);
    assert.ok(app.log.some((l) => /ebay_error.*HTTP 502/.test(l)));
    assert.equal((await ok("submit_draft", { draft_id })).outcome, "scheduled");
  });
});

describe("the photo upload page", () => {
  async function newLink(): Promise<{ draft_id: string; link: string }> {
    const { draft_id } = await ok("save_draft", {});
    return {
      draft_id,
      link: (await ok("get_photo_upload_link", { draft_id })).link,
    };
  }

  it("answers used, replaced and made-up links the same way", async () => {
    const { draft_id, link } = await newLink();
    const newer = (await ok("get_photo_upload_link", { draft_id })).link;
    await fetch(newer, { method: "POST", body: photoForm([PHOTO]) });
    for (const dead of [link, newer, new URL("/upload/guess", app.base)]) {
      for (const init of [
        {},
        { method: "POST", body: photoForm([PHOTO]) },
      ] as RequestInit[]) {
        const response = await fetch(dead, init);
        assert.equal(response.status, 404);
        assert.match(await response.text(), /This link no longer works/);
      }
    }
    const draft = await ok("get_draft", { draft_id });
    assert.equal(draft.photos.length, 1);
  });

  it("explains a problem and lets the member try the same link again", async () => {
    const { draft_id, link } = await newLink();
    for (const [photos, message] of [
      [[testPng(200, 100)], /Photo 1 is too small/],
      [Array(13).fill(testPng(600, 600)), /up to 12 photos/],
      [[], /Choose at least one/],
      [[Buffer.alloc(0)], /Choose at least one/],
    ] as [Buffer[], RegExp][]) {
      const response = await fetch(link, {
        method: "POST",
        body: photoForm(photos),
      });
      assert.equal(response.status, 400);
      assert.match(await response.text(), message);
    }
    const garbled = await fetch(link, {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=x" },
      body: "not a form",
    });
    assert.match(await garbled.text(), /didn&#39;t arrive in full/);
    const good = await fetch(link, {
      method: "POST",
      body: photoForm([PHOTO]),
    });
    assert.equal(good.status, 200);
    const draft = await ok("get_draft", { draft_id });
    assert.equal(draft.photos.length, 1);
  });

  it("never writes a link to the log", async () => {
    const { link } = await newLink();
    await fetch(link);
    const token = link.split("/").at(-1)!;
    assert.ok(app.log.some((line) => line.includes("/upload/(link)")));
    assert.ok(app.log.every((line) => !line.includes(token)));
  });
});
