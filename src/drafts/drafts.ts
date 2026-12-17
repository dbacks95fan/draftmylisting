// Copyright (c) 2026 DPSystems, LLC.
// Drafts (FR-DRAFT, FR-PHOTO, FR-SCHED): what the household has told us about an item,
// what is still missing, and the one path from a complete draft to a scheduled auction.
// The assistant fills drafts in; every rule is checked here (architecture ADR-003).

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EbayError,
  newIdempotencyKey,
  type AuctionListing,
  type CategoryRules,
  type EbayGateway,
  type Fee,
  type ListingOutcome,
} from "../ebay/gateway.ts";
import { inspectImage, type ImageFormat } from "../photos/inspect.ts";
import {
  buyItNowCents,
  formatUsd,
  MIN_START_CENTS,
  toCents,
} from "../pricing/pricing.ts";
import { formatEastern, nextAuctionTimes } from "../schedule/schedule.ts";
import type { Store } from "../store/db.ts";

/** A refusal the member can act on; the message is written for them. */
export class DraftError extends Error {}

export const PHOTO_ROLES = [
  "main",
  "front",
  "back",
  "label",
  "other",
  "flaw",
] as const;
export type PhotoRole = (typeof PHOTO_ROLES)[number];

export const PRICE_BASES = ["sold", "asking", "member"] as const;
export type PriceBasis = (typeof PRICE_BASES)[number];

export const MAX_PHOTOS = 12;
export const MAX_TITLE = 80;
const MIN_PHOTO_SIDE = 500;
const MIN_SOLD = 3;
const SOLD_WITHIN_DAYS = 90;
const MAX_EXAMPLES = 5;
/** USPS Ground Advantage: 70 lb, and 130 inches of length plus distance around. */
const MAX_WEIGHT_OZ = 70 * 16;
const MAX_LENGTH_PLUS_GIRTH_IN = 130;
const UPLOAD_LINK_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const EXTENSIONS: Partial<Record<ImageFormat, string>> = {
  jpeg: ".jpg",
  png: ".png",
  gif: ".gif",
  webp: ".webp",
};

export interface Comparable {
  title: string;
  priceCents: number;
  /** YYYY-MM-DD; required for a sale. */
  soldOn?: string;
  source: string;
}

export interface DraftDetails {
  title?: string;
  description?: string;
  categoryId?: string;
  itemSpecifics?: { name: string; values: string[] }[];
  conditionId?: string;
  conditionNote?: string;
  flaws?: string[];
  package?: AuctionListing["package"];
}

interface PriceEvidence {
  basis: PriceBasis;
  count: number;
  range?: string;
  examples: {
    title: string;
    price: string;
    sold_on?: string;
    source: string;
  }[];
}

interface SubmitResult {
  title: string;
  starting_price: string;
  buy_it_now_price: string;
  fees: { type: string; amount: string; discount: string }[];
  fees_to_pay: string;
  goes_live_utc: string;
  goes_live_eastern: string;
  ends_utc: string;
  ends_eastern: string;
  warnings_from_ebay: string[];
  link?: string;
}

export interface Submitted {
  /** False in dry-run mode: eBay checked the listing and nothing was created. */
  created: boolean;
  result: SubmitResult;
}

type Status = "drafting" | "submitting" | "scheduled";

interface Draft {
  id: string;
  status: Status;
  title?: string;
  description?: string;
  category?: CategoryRules;
  itemSpecifics: { name: string; values: string[] }[];
  conditionId?: string;
  conditionNote?: string;
  flaws: string[];
  conditionConfirmed: boolean;
  startCents?: number;
  buyItNowCents?: number;
  evidence?: PriceEvidence;
  package?: AuctionListing["package"];
  idempotencyKey: string;
  startAt?: string;
  result?: SubmitResult;
}

export interface PhotoView {
  id: string;
  position: number;
  role: PhotoRole;
}

interface PhotoRow extends PhotoView {
  path: string;
  ebayUrl?: string;
  ebayUrlExpiresAt?: string;
}

export interface NewPhoto {
  bytes: Buffer;
  role: PhotoRole;
}

export interface DraftsDeps {
  store: Store;
  ebay: EbayGateway;
  photosDir: string;
  /** Off means submit only asks eBay to check the listing; nothing is created. */
  createListings: boolean;
  now?: () => Date;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const json = <T>(value: unknown): T | undefined =>
  typeof value === "string" ? (JSON.parse(value) as T) : undefined;
const hash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

export class Drafts {
  private readonly store: Store;
  private readonly ebay: EbayGateway;
  private readonly photosDir: string;
  private readonly createListings: boolean;
  private readonly now: () => Date;
  /** Drafts being submitted right now, so two requests can't submit one at once. */
  private readonly busy = new Set<string>();

  constructor(deps: DraftsDeps) {
    this.store = deps.store;
    this.ebay = deps.ebay;
    this.photosDir = deps.photosDir;
    this.createListings = deps.createListings;
    this.now = deps.now ?? (() => new Date());
  }

  // --- reading -------------------------------------------------------------

  private load(id: string): Draft {
    const row = this.store.prepare("SELECT * FROM drafts WHERE id = ?").get(id);
    if (row === undefined) {
      throw new DraftError(
        "There is no draft with that id. Start one with save_draft.",
      );
    }
    const num = (value: unknown): number | undefined =>
      value === null ? undefined : Number(value);
    return {
      id,
      status: row.status as Status,
      title: text(row.title),
      description: text(row.description),
      category: json(row.category_rules),
      itemSpecifics: json(row.item_specifics) ?? [],
      conditionId: text(row.condition_id),
      conditionNote: text(row.condition_note),
      flaws: json(row.flaws) ?? [],
      conditionConfirmed: row.condition_confirmed === 1,
      startCents: num(row.start_price_cents),
      buyItNowCents: num(row.buy_it_now_cents),
      evidence: json(row.price_basis),
      package: json(row.package),
      idempotencyKey: String(row.idempotency_key),
      startAt: text(row.start_at),
      result: json(row.result),
    };
  }

  /** A draft that may still be changed. */
  private editable(id: string): Draft {
    const draft = this.load(id);
    if (this.busy.has(id)) {
      throw new DraftError(
        "This draft is being sent to eBay right now. Wait a moment.",
      );
    }
    if (draft.status === "scheduled") {
      throw new DraftError(
        "This draft is already scheduled on eBay, so it can't be changed here. Change it in eBay's Seller Hub, under Scheduled listings.",
      );
    }
    if (draft.status === "submitting") {
      throw new DraftError(
        "eBay never confirmed whether this listing was created, so it can't be changed yet. Use submit_draft again; it can't create a second listing.",
      );
    }
    return draft;
  }

  private photoRows(draftId: string): PhotoRow[] {
    return this.store
      .prepare("SELECT * FROM photos WHERE draft_id = ? ORDER BY position")
      .all(draftId)
      .map((row) => ({
        id: String(row.id),
        position: Number(row.position),
        role: row.role as PhotoRole,
        path: join(this.photosDir, draftId, String(row.file_name)),
        ebayUrl: text(row.ebay_image_url),
        ebayUrlExpiresAt: text(row.ebay_image_expires_at),
      }));
  }

  photos(draftId: string): PhotoView[] {
    return this.photoRows(draftId).map(({ id, position, role }) => ({
      id,
      position,
      role,
    }));
  }

  /** Everything that must be settled before the draft can go to eBay (FR-DRAFT-005). */
  private stillNeeded(draft: Draft): string[] {
    const needed: string[] = [];
    if (draft.category === undefined) {
      needed.push("eBay category (use suggest_category)");
    }
    for (const specific of draft.category?.specifics ?? []) {
      const given = draft.itemSpecifics.some((s) => s.name === specific.name);
      if (specific.required && !given) {
        needed.push(`item detail: ${specific.name}`);
      }
    }
    if (draft.title === undefined) {
      needed.push("title");
    }
    if (draft.description === undefined) {
      needed.push("description");
    }
    if (draft.conditionId === undefined) {
      needed.push("proposed condition");
    } else if (!draft.conditionConfirmed) {
      needed.push("the member's confirmation of the condition");
    }
    if (draft.package === undefined) {
      needed.push("estimated package size and weight");
    }
    if (draft.startCents === undefined) {
      needed.push("starting price (use set_prices)");
    }
    if (this.photos(draft.id).length === 0) {
      needed.push("at least one photo");
    }
    return needed;
  }

  view(id: string) {
    const draft = this.load(id);
    const conditions = draft.category?.conditions ?? [];
    return {
      draft_id: id,
      status: draft.status,
      title: draft.title,
      description: draft.description,
      category_id: draft.category?.categoryId,
      item_specifics: draft.itemSpecifics,
      condition: conditions.find((c) => c.id === draft.conditionId),
      condition_note: draft.conditionNote,
      condition_confirmed: draft.conditionConfirmed,
      other_allowed_conditions: conditions.filter(
        (c) => c.id !== draft.conditionId,
      ),
      flaws: draft.flaws,
      package: draft.package,
      starting_price: draft.startCents && formatUsd(draft.startCents),
      buy_it_now_price: draft.buyItNowCents && formatUsd(draft.buyItNowCents),
      price_evidence: draft.evidence,
      photos: this.photos(id),
      still_needed: draft.status === "drafting" ? this.stillNeeded(draft) : [],
      listing: draft.result,
    };
  }

  // --- filling in ----------------------------------------------------------

  /** Creates a draft (no id) or updates one. Only the fields given are changed. */
  async saveDetails(
    id: string | undefined,
    details: DraftDetails,
  ): Promise<string> {
    const draft: Draft =
      id === undefined
        ? {
            id: randomBytes(8).toString("hex"),
            status: "drafting",
            itemSpecifics: [],
            flaws: [],
            conditionConfirmed: false,
            idempotencyKey: newIdempotencyKey(),
          }
        : this.editable(id);

    const title = details.title?.trim();
    if (title !== undefined && (title === "" || title.length > MAX_TITLE)) {
      throw new DraftError(
        `The title must be 1 to ${MAX_TITLE} characters; this one is ${title.length}. Shorten it and try again.`,
      );
    }
    if (details.description?.trim() === "") {
      throw new DraftError("The description is empty.");
    }
    if (details.package !== undefined) {
      checkPackage(details.package);
    }

    const categoryId = details.categoryId ?? draft.category?.categoryId;
    const category =
      categoryId === undefined
        ? undefined
        : await this.ebay.categoryRules(categoryId);
    if (
      category !== undefined &&
      category.specifics.length === 0 &&
      category.conditions.length === 0
    ) {
      throw new DraftError(
        "eBay has no details for that category. Pick one from suggest_category.",
      );
    }

    const itemSpecifics = mergeSpecifics(
      draft.itemSpecifics,
      details.itemSpecifics ?? [],
    );
    checkSpecifics(itemSpecifics, category);

    const conditionId = details.conditionId ?? draft.conditionId;
    checkCondition(conditionId, category);
    const flaws = details.flaws ?? draft.flaws;
    const conditionNote = details.conditionNote ?? draft.conditionNote;
    // The member agreed to one condition and one set of flaws; a change needs a new yes.
    const conditionConfirmed =
      draft.conditionConfirmed &&
      conditionId === draft.conditionId &&
      conditionNote === draft.conditionNote &&
      categoryId === draft.category?.categoryId &&
      JSON.stringify(flaws) === JSON.stringify(draft.flaws);

    const pack = details.package ?? draft.package;
    if (id === undefined) {
      this.store
        .prepare(
          "INSERT INTO drafts (id, idempotency_key, created_at) VALUES (?, ?, ?)",
        )
        .run(draft.id, draft.idempotencyKey, this.now().toISOString());
    } else {
      // Looking up the category took time; the draft may have been submitted meanwhile.
      this.editable(id);
    }
    this.store
      .prepare(
        `UPDATE drafts SET title = ?, description = ?, category_id = ?, category_rules = ?,
           item_specifics = ?, condition_id = ?, condition_note = ?, flaws = ?,
           condition_confirmed = ?, package = ? WHERE id = ?`,
      )
      .run(
        title ?? draft.title ?? null,
        details.description ?? draft.description ?? null,
        categoryId ?? null,
        category === undefined ? null : JSON.stringify(category),
        JSON.stringify(itemSpecifics),
        conditionId ?? null,
        conditionNote ?? null,
        JSON.stringify(flaws),
        conditionConfirmed ? 1 : 0,
        pack === undefined ? null : JSON.stringify(pack),
        draft.id,
      );
    return draft.id;
  }

  /** Records the member's own choice; the gate for submitting (FR-DRAFT-008). */
  confirmCondition(id: string, conditionId: string): void {
    const draft = this.editable(id);
    if (draft.category === undefined) {
      throw new DraftError("Save the item's category first.");
    }
    checkCondition(conditionId, draft.category);
    this.store
      .prepare(
        "UPDATE drafts SET condition_id = ?, condition_confirmed = 1 WHERE id = ?",
      )
      .run(conditionId, id);
  }

  setPrices(
    id: string,
    startingPrice: number,
    basis: PriceBasis,
    comparables: Comparable[],
  ): void {
    this.editable(id);
    const startCents = toCents(startingPrice);
    if (startCents === undefined || startCents < MIN_START_CENTS) {
      throw new DraftError(
        `The starting price must be at least ${formatUsd(MIN_START_CENTS)}, in dollars and cents.`,
      );
    }
    let used = comparables;
    if (basis === "sold") {
      used = comparables.filter((c) => this.soldRecently(c.soldOn));
      if (used.length < MIN_SOLD) {
        throw new DraftError(
          `A price from sales needs at least ${MIN_SOLD} sales from the last ${SOLD_WITHIN_DAYS} days, each with its sale date; ${used.length} of those given count. ` +
            'Search the web for more sold prices, or use search_items_for_sale and basis "asking".',
        );
      }
    } else if (basis === "asking" && used.length === 0) {
      throw new DraftError(
        "Give at least one current asking price, or ask the member for a price.",
      );
    }
    const prices = used.map((c) => c.priceCents);
    const evidence: PriceEvidence = {
      basis,
      count: used.length,
      range:
        prices.length === 0
          ? undefined
          : `${formatUsd(Math.min(...prices))} to ${formatUsd(Math.max(...prices))}`,
      examples: used.slice(0, MAX_EXAMPLES).map((c) => ({
        title: c.title,
        price: formatUsd(c.priceCents),
        sold_on: c.soldOn,
        source: c.source,
      })),
    };
    this.store
      .prepare(
        "UPDATE drafts SET start_price_cents = ?, buy_it_now_cents = ?, price_basis = ? WHERE id = ?",
      )
      .run(startCents, buyItNowCents(startCents), JSON.stringify(evidence), id);
  }

  private soldRecently(soldOn: string | undefined): boolean {
    if (soldOn === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(soldOn)) {
      return false;
    }
    const age = this.now().getTime() - Date.parse(soldOn);
    // A day of slack ahead: a sale "today" can already be tomorrow in UTC.
    return age >= -DAY_MS && age <= SOLD_WITHIN_DAYS * DAY_MS;
  }

  // --- photos --------------------------------------------------------------

  /** Adds photos, all or none, and puts the draft's photos in listing order (FR-PHOTO-004). */
  addPhotos(id: string, photos: NewPhoto[]): PhotoView[] {
    this.editable(id);
    const held = this.photoRows(id);
    if (photos.length === 0) {
      throw new DraftError("No photos arrived. Choose at least one.");
    }
    if (held.length + photos.length > MAX_PHOTOS) {
      throw new DraftError(
        `A listing can have up to ${MAX_PHOTOS} photos. This draft has ${held.length} and ${photos.length} more were sent. Which ones should be left out?`,
      );
    }
    const checked = photos.map((photo, index) => {
      const info = inspectImage(photo.bytes);
      const extension = EXTENSIONS[info.format];
      if (extension === undefined) {
        throw new DraftError(
          info.format === "heic"
            ? `Photo ${index + 1} is in the iPhone HEIC format, which eBay doesn't take. Send it as a JPEG.`
            : `Photo ${index + 1} isn't a photo eBay takes. Send a JPEG or PNG.`,
        );
      }
      const longest = Math.max(info.width ?? 0, info.height ?? 0);
      if (longest > 0 && longest < MIN_PHOTO_SIDE) {
        throw new DraftError(
          `Photo ${index + 1} is too small (${info.width} × ${info.height}). eBay needs at least ${MIN_PHOTO_SIDE} pixels on the longest side. Send a larger one.`,
        );
      }
      const photoId = randomBytes(6).toString("hex");
      return { ...photo, id: photoId, fileName: photoId + extension };
    });

    const dir = join(this.photosDir, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const written: string[] = [];
    this.store.exec("BEGIN");
    try {
      const insert = this.store.prepare(
        "INSERT INTO photos (id, draft_id, position, role, file_name) VALUES (?, ?, ?, ?, ?)",
      );
      checked.forEach((photo, index) => {
        const path = join(dir, photo.fileName);
        writeFileSync(path, photo.bytes, { mode: 0o600 });
        written.push(path);
        insert.run(
          photo.id,
          id,
          held.length + index + 1,
          photo.role,
          photo.fileName,
        );
      });
      const rank = (role: PhotoRole): number => PHOTO_ROLES.indexOf(role);
      this.writeOrder(
        this.photoRows(id)
          // Sorting keeps the order of arrival within a role.
          .sort((a, b) => rank(a.role) - rank(b.role))
          .map((p) => p.id),
      );
      this.store.exec("COMMIT");
    } catch (error) {
      this.store.exec("ROLLBACK");
      for (const path of written) {
        rmSync(path, { force: true });
      }
      throw error;
    }
    return this.photos(id);
  }

  setPhotoOrder(id: string, photoIds: string[]): PhotoView[] {
    this.editable(id);
    const held = this.photos(id).map((p) => p.id);
    if ([...held].sort().join() !== [...photoIds].sort().join()) {
      throw new DraftError(
        "List every photo of this draft exactly once. get_draft shows their ids.",
      );
    }
    this.writeOrder(photoIds);
    return this.photos(id);
  }

  private writeOrder(photoIds: string[]): void {
    const update = this.store.prepare(
      "UPDATE photos SET position = ? WHERE id = ?",
    );
    photoIds.forEach((photoId, index) => update.run(index + 1, photoId));
  }

  // --- the one-time upload link (architecture ADR-008) -----------------------

  /** Issues a new link token; any earlier link for the draft stops working. */
  issueUploadToken(id: string): string {
    this.editable(id);
    const token = randomBytes(32).toString("base64url");
    this.store
      .prepare(
        "UPDATE drafts SET upload_token_hash = ?, upload_expires_at = ? WHERE id = ?",
      )
      .run(
        hash(token),
        new Date(this.now().getTime() + UPLOAD_LINK_MS).toISOString(),
        id,
      );
    return token;
  }

  /** The draft a link belongs to, or undefined if it is unknown, used or expired. */
  draftForUpload(token: string): { id: string; title?: string } | undefined {
    const row = this.store
      .prepare(
        `SELECT id, title FROM drafts
         WHERE upload_token_hash = ? AND upload_expires_at > ? AND status = 'drafting'`,
      )
      .get(hash(token), this.now().toISOString());
    return row === undefined
      ? undefined
      : { id: String(row.id), title: text(row.title) };
  }

  endUploadLink(id: string): void {
    this.store
      .prepare(
        "UPDATE drafts SET upload_token_hash = NULL, upload_expires_at = NULL WHERE id = ?",
      )
      .run(id);
  }

  // --- submitting ----------------------------------------------------------

  /**
   * Checks the draft with eBay and, when creating is switched on, schedules it. Safe to
   * repeat: a scheduled draft returns its listing, and an unconfirmed one is retried with
   * the same key and start time, so a second listing can't appear (FR-SCHED-011).
   */
  async submit(id: string): Promise<Submitted> {
    const draft = this.load(id);
    if (draft.status === "scheduled" && draft.result !== undefined) {
      return { created: true, result: draft.result };
    }
    if (this.busy.has(id)) {
      throw new DraftError(
        "This draft is already being sent to eBay. Wait a moment, then use get_draft.",
      );
    }
    this.busy.add(id);
    try {
      return await this.send(draft);
    } finally {
      this.busy.delete(id);
    }
  }

  private async send(draft: Draft): Promise<Submitted> {
    const retrying = draft.status === "submitting";
    if (retrying && !this.createListings) {
      throw new DraftError(
        "Creating listings is switched off, and an earlier try may have created this one. Look in eBay's Seller Hub, under Scheduled listings.",
      );
    }
    if (!retrying) {
      const needed = this.stillNeeded(draft);
      if (needed.length > 0) {
        throw new DraftError(
          `Not ready for eBay yet. Still needed: ${needed.join("; ")}.`,
        );
      }
    }
    const terms = this.store
      .prepare("SELECT * FROM household_settings WHERE id = 1")
      .get();
    const postalCode = text(terms?.postal_code);
    if (postalCode === undefined) {
      throw new DraftError(
        "The household's postal code isn't set, so eBay can't work out postage. Ask the person who runs DraftMyListing to set DRAFTMYLISTING_POSTAL_CODE.",
      );
    }

    const imageUrls = await this.uploadPhotos(draft.id);
    const startAt =
      retrying && draft.startAt !== undefined
        ? new Date(draft.startAt)
        : nextAuctionTimes(this.now()).startAt;
    const listing: AuctionListing = {
      sku: `dml-${draft.id}`,
      title: draft.title!,
      description: fullDescription(draft),
      categoryId: draft.category!.categoryId,
      itemSpecifics: draft.itemSpecifics,
      conditionId: draft.conditionId!,
      conditionNote: conditionText(draft),
      imageUrls,
      startPriceCents: draft.startCents!,
      buyItNowCents: draft.buyItNowCents!,
      package: draft.package!,
      postalCode,
      shippingService: String(terms?.shipping_service),
      handlingDays: Number(terms?.handling_days),
      returnDays: Number(terms?.return_days),
      startAt,
    };

    if (!retrying) {
      const check = await this.ebay.validateListing(listing);
      refuseIfRejected(check);
      if (!this.createListings) {
        return { created: false, result: summarize(listing, check) };
      }
    }

    // Recorded before sending: if the answer is lost, or the server stops, the next
    // attempt knows a listing may exist and repeats exactly this request.
    this.store
      .prepare(
        "UPDATE drafts SET status = 'submitting', start_at = ? WHERE id = ?",
      )
      .run(startAt.toISOString(), draft.id);
    let outcome: ListingOutcome;
    try {
      outcome = await this.ebay.createScheduledListing(
        listing,
        draft.idempotencyKey,
      );
      refuseIfRejected(outcome);
    } catch (error) {
      if (error instanceof EbayError && error.outcomeUnknown) {
        throw new EbayError(error.kind, error.detail, {
          outcomeUnknown: true,
          message:
            "eBay didn't confirm whether the listing was created. Use submit_draft again in a few minutes; it can't create a second listing.",
        });
      }
      if (retrying) {
        // This attempt failed, but the earlier one may still have worked, so the draft
        // can't go back to being editable.
        throw error instanceof EbayError
          ? error
          : new DraftError(
              "An earlier try may have created this listing, and repeating it didn't work. " +
                "Look in eBay's Seller Hub, under Scheduled listings. If it isn't there, start a new draft.",
              { cause: error },
            );
      }
      this.store
        .prepare(
          "UPDATE drafts SET status = 'drafting', start_at = NULL WHERE id = ?",
        )
        .run(draft.id);
      throw error;
    }

    const result = summarize(listing, outcome);
    this.store
      .prepare(
        `UPDATE drafts SET status = 'scheduled', ebay_listing_id = ?, result = ?,
           listing_created_at = ?, upload_token_hash = NULL WHERE id = ?`,
      )
      .run(
        outcome.listingId!,
        JSON.stringify(result),
        this.now().toISOString(),
        draft.id,
      );
    return { created: true, result };
  }

  /** Uploads what eBay doesn't have yet; finished uploads are kept if a later one fails. */
  private async uploadPhotos(draftId: string): Promise<string[]> {
    const soon = new Date(this.now().getTime() + DAY_MS).toISOString();
    const urls: string[] = [];
    for (const photo of this.photoRows(draftId)) {
      if (
        photo.ebayUrl !== undefined &&
        (photo.ebayUrlExpiresAt ?? "") > soon
      ) {
        urls.push(photo.ebayUrl);
        continue;
      }
      let uploaded;
      try {
        uploaded = await this.ebay.uploadPhoto(photo.path);
      } catch (error) {
        if (error instanceof EbayError) {
          throw new EbayError(error.kind, error.detail, {
            message: `Photo ${photo.position} couldn't be sent to eBay. ${error.message}`,
          });
        }
        throw error;
      }
      this.store
        .prepare(
          "UPDATE photos SET ebay_image_url = ?, ebay_image_expires_at = ? WHERE id = ?",
        )
        .run(uploaded.imageUrl, uploaded.expirationDate ?? null, photo.id);
      urls.push(uploaded.imageUrl);
    }
    return urls;
  }
}

// --- rules that need no state -------------------------------------------------

function checkPackage(p: AuctionListing["package"]): void {
  const sizes = [p.lengthIn, p.widthIn, p.heightIn];
  if (!sizes.every((s) => Number.isFinite(s) && s > 0) || !(p.weightOz >= 1)) {
    throw new DraftError(
      "The package needs a length, width, height and weight above zero.",
    );
  }
  const [longest = 0, second = 0, third = 0] = sizes.sort((a, b) => b - a);
  if (
    p.weightOz > MAX_WEIGHT_OZ ||
    longest + 2 * (second + third) > MAX_LENGTH_PLUS_GIRTH_IN
  ) {
    throw new DraftError(
      "That package is too big or heavy for USPS Ground Advantage (70 lb, 130 inches of length plus distance around). Ask the member how they want to handle it.",
    );
  }
}

function mergeSpecifics(
  held: Draft["itemSpecifics"],
  given: Draft["itemSpecifics"],
): Draft["itemSpecifics"] {
  const merged = new Map(held.map((s) => [s.name, s.values]));
  for (const { name, values } of given) {
    const kept = values.map((v) => v.trim()).filter((v) => v !== "");
    // An empty value takes the detail back out.
    if (kept.length === 0) {
      merged.delete(name);
    } else {
      merged.set(name, kept);
    }
  }
  return [...merged].map(([name, values]) => ({ name, values }));
}

function checkSpecifics(
  specifics: Draft["itemSpecifics"],
  category: CategoryRules | undefined,
): void {
  for (const { name, values } of specifics) {
    const rule = category?.specifics.find((s) => s.name === name);
    if (rule === undefined) {
      continue; // eBay accepts extra details of the seller's own.
    }
    if (!rule.multiple && values.length > 1) {
      throw new DraftError(`${name} takes a single value.`);
    }
    const wrong = values.find((v) => !rule.values.includes(v));
    if (rule.fixedValues && wrong !== undefined) {
      throw new DraftError(
        `"${wrong}" isn't a value eBay takes for ${name}. It takes: ${rule.values.slice(0, 40).join(", ")}.`,
      );
    }
  }
}

function checkCondition(
  conditionId: string | undefined,
  category: CategoryRules | undefined,
): void {
  if (conditionId === undefined || category === undefined) {
    return;
  }
  if (!category.conditions.some((c) => c.id === conditionId)) {
    throw new DraftError(
      `eBay doesn't allow condition ${conditionId} in this category. It allows: ${category.conditions
        .map((c) => `${c.name} (${c.id})`)
        .join(", ")}.`,
    );
  }
}

function conditionText(draft: Draft): string | undefined {
  const parts = [
    draft.conditionNote,
    draft.flaws.length === 0 ? undefined : `Flaws: ${draft.flaws.join("; ")}.`,
  ].filter((part) => part !== undefined && part !== "");
  return parts.length === 0 ? undefined : parts.join(" ");
}

/** The member's text plus the condition and every flaw, whatever the assistant wrote (FR-DRAFT-013). */
function fullDescription(draft: Draft): string {
  const name = draft.category!.conditions.find(
    (c) => c.id === draft.conditionId,
  )?.name;
  return [
    draft.description,
    [`Condition: ${name}.`, conditionText(draft)].filter(Boolean).join(" "),
  ].join("\n\n");
}

function refuseIfRejected(outcome: ListingOutcome): void {
  if (!outcome.accepted) {
    throw new DraftError(
      "eBay didn't accept the listing, and nothing was created. Fix what you can, ask the member about the rest, then submit again. eBay said: " +
        outcome.violations
          .map((v) => [v.message, v.field && `(${v.field})`, v.code].join(" "))
          .join("; "),
    );
  }
}

function feesToPay(fees: Fee[]): number {
  return fees.reduce(
    (sum, fee) => sum + Math.max(0, fee.amountCents - fee.discountCents),
    0,
  );
}

function summarize(
  listing: AuctionListing,
  outcome: ListingOutcome,
): SubmitResult {
  const startAt = new Date(outcome.startAt ?? listing.startAt);
  const endAt = new Date(startAt.getTime() + 10 * DAY_MS);
  return {
    title: listing.title,
    starting_price: formatUsd(listing.startPriceCents),
    buy_it_now_price: formatUsd(listing.buyItNowCents),
    fees: outcome.fees.map((fee) => ({
      type: fee.type,
      amount: formatUsd(fee.amountCents),
      discount: formatUsd(fee.discountCents),
    })),
    fees_to_pay: formatUsd(feesToPay(outcome.fees)),
    goes_live_utc: startAt.toISOString(),
    goes_live_eastern: formatEastern(startAt),
    ends_utc: endAt.toISOString(),
    ends_eastern: formatEastern(endAt),
    warnings_from_ebay:
      outcome.listingId !== undefined && outcome.status !== "SCHEDULED"
        ? [
            `eBay reports this listing as ${outcome.status ?? "unknown"} instead of scheduled. Check it in Seller Hub now.`,
            ...outcome.warnings,
          ]
        : outcome.warnings,
    link:
      outcome.listingId === undefined
        ? undefined
        : `https://www.ebay.com/itm/${outcome.listingId}`,
  };
}
