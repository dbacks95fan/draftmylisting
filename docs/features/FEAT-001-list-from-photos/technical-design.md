# Technical Design: FEAT-001 — List an item from photos (happy path)

> Feature from: docs/implementation-plan.md · Epic A: Drafting
> Implements: FR-DRAFT-001..013, 018; FR-PRICE-001..003, 005..009, 013..015, 017, 018;
> FR-PHOTO-001, 002, 004; FR-TERMS-002..008, 010; FR-SCHED-001..006; FR-ASST-004..006
> Realizes: UC-01 (main flow) · Screens: SCR-CHAT-001, 003, 004 (and SCR-WEB-003, see D-2)
> Status: Built and tested against a stand-in for eBay; D-1 to D-4 need Sobe's review · Date: 2026-12-17

## 1. Intent

A member sends photos; the assistant identifies the item, asks one message of
questions and prices it; the server checks every rule and schedules a 10-day
auction. It is the product's core value and the first real use of ADR-003 and
ADR-004.

## 2. Codebase context

- One MCP tool today (`check_photo`); tools return one text block and `isError`.
- Last migration: 001 (`photo_probes`). Migrations are append-only and forward-only.
- Reused: `src/ebay/{config,auth,graphql,media,listing-safety}.ts`, `src/photos/inspect.ts`,
  `src/pages/page.ts`, the logger and the settings loader.
- Only `src/ebay/` may call eBay (ESLint, ADR-004). No build step; no new dependency.
- **Divergence:** WS-1 to WS-6 have not run (nothing is deployed), though the plan puts
  them before this feature. See D-1 and D-2.

eBay facts, from eBay's own migration guide (github.com/eBay/public-api-migration-skills,
commit 9fefe41, read 2026-12-17), **not yet proven live**:

| Need | Field |
|---|---|
| Auction | `listingTerms.listingFormat: AUCTION`, quantity must be 1 |
| Starting price | `itemTerms.pricingTerms.auctionPrice.startingBidPrice` |
| Buy It Now | `itemTerms.pricingTerms.fixedPrice` beside `auctionPrice` |
| 10 days | `lifecycleTerms.listingDurationInDays: DAYS_10` |
| Calculated shipping | `marketplaceShippingOptions.costType: CALCULATED`, no `shippingCost`; weight required |
| USPS Ground Advantage | `shippingServiceCode: USPSParcel` (that is its code), up to 70 lb |
| 3-day handling | `handlingTimeDuration: DAYS_3` |
| Allowed conditions | Metadata `get_item_condition_policies?filter=categoryIds:{id}` |

## 3. Contracts

MCP tools on the existing `/mcp` endpoint (signed in). A success is one text block of
JSON facts with a `next_step`; a refusal is plain text with `isError: true` saying what to do.

| Tool | Input | Returns | Refuses |
|---|---|---|---|
| `suggest_category` | `query` | category ids, names, paths | empty query |
| `get_item_specifics` | `category_id` | required and recommended specifics with allowed values; allowed conditions | unknown category |
| `search_items_for_sale` | `query`, `category_id?` | up to 20 asking prices, marked as not sold prices | empty query |
| `save_draft` | `draft_id?`, `title`, `description`, `category_id`, `item_specifics`, `condition_id`, `condition_note`, `flaws`, `package` (all optional) | draft id, `still_needed` | title over 80; condition or value eBay doesn't allow; package over 70 lb; draft already submitted |
| `add_photos` | `draft_id`, `photos[{image_base64 or image_url, role}]` | photos held, in order | over 12; under 500 px; not JPEG, PNG, GIF or WebP |
| `get_photo_upload_link` | `draft_id` | one-time link, 1 hour | draft already submitted |
| `set_photo_order` | `draft_id`, `photo_ids` | new order | ids that don't match the draft |
| `confirm_condition` | `draft_id`, `condition_id`, `member_confirmed` | condition confirmed | not confirmed by the member; not allowed |
| `set_prices` | `draft_id`, `starting_price`, `basis`, `comparables` | starting price, Buy It Now, evidence | fewer than 3 sales in 90 days for `sold`; price under $0.99 |
| `get_draft` | `draft_id` | everything held, `still_needed` | unknown draft |
| `submit_draft` | `draft_id` | SCR-CHAT-004 facts | anything missing; eBay violations |

Web (SCR-WEB-003): `GET /upload/{token}` shows the picker, `POST` takes the photos. The
token is 32 random bytes, stored only as a hash, tied to one draft, used once, valid for
1 hour. Unknown, used and expired links all answer 404 with the same page. The token is
never logged.

`submit_draft` is idempotent: a scheduled draft returns its existing listing.

## 4. Schema changes (migration 002)

Within the conceptual entities DRAFT, PHOTO and HOUSEHOLD_SETTINGS:

- `drafts`: `id` PK, `status` (`drafting`, `submitting`, `scheduled`), item columns,
  `condition_confirmed`, prices in cents, `price_basis` JSON, package columns,
  `idempotency_key` unique, `start_at`, `ebay_listing_id`, `result` JSON, upload token hash
  and expiry, `created_at`, `listing_created_at`.
- `photos`: `id` PK, `draft_id` FK (cascade), `position`, `role`, `file_name`,
  `ebay_image_url`, `ebay_image_expires_at`.
- `household_settings`: one row seeded with the FR-TERMS-003..007 defaults; `postal_code`
  is copied from `DRAFTMYLISTING_POSTAL_CODE` at start-up until FEAT-013.

## 5. Component design

- `pricing`: Buy It Now = start × 1.3 rounded up, in whole cents.
- `schedule`: first 22:00 `America/New_York` end whose start, 240 hours earlier, is at
  least 24 hours (plus 5 minutes for sending) away.
- `photos`: receive (shared with `check_photo`), check, store under `photos/<draft id>/`.
- `ebay/gateway`: `EbayGateway` with research reads, photo upload, `validateListing` and
  `createScheduledListing`. `listing-input.ts` builds the request, sets the operation mode
  and passes every request through `assertSafeCreateListingInput`.
- `drafts`: details, gate, prices, submit. `mcp/tools.ts`: descriptions and argument checks.

Submit: upload photos not yet uploaded → `VALIDATE` → mark `submitting` with the start time →
`EXECUTE` → `scheduled`. If the answer to `EXECUTE` is lost, the draft stays `submitting`,
refuses edits, and a retry repeats the same request with the same idempotency key.

## 6. Acceptance criteria

1. Photos alone start a draft; no field is required to create one (FR-DRAFT-001, 002).
2. `still_needed` lists everything missing in one answer, and tool descriptions tell the
   assistant to ask for it in one message and not to decline (FR-DRAFT-003..005, 018, FR-ASST-005, 006).
3. The proposed condition comes back with the other allowed ones (FR-DRAFT-006, 007), and
   `submit_draft` refuses until it is confirmed; changing it or the flaws asks again (FR-DRAFT-008).
4. Categories are eBay's suggestions; missing required specifics block submission;
   recommended ones are offered (FR-DRAFT-009..011).
5. Titles over 80 characters are refused; the listing text always states condition and
   flaws (FR-DRAFT-012, 013).
6. `sold` pricing needs 3 sales from the last 90 days; evidence has count, range and up to 5
   examples; Buy It Now is +30% rounded up; no reserve; no Best Offer (FR-PRICE-001..003, 005..009, 013..015, 017).
7. Up to 12 member photos, main photo first, then front, back, labels, flaws (FR-PHOTO-001, 002, 004, FR-ASST-004).
8. Household shipping and return defaults go on every listing; payment is never asked (FR-TERMS-002..008, 010).
9. Every create is validated first, reports fees including $0, starts at least 24 hours out,
   lasts 10 days and ends 22:00 Eastern across daylight saving changes (FR-SCHED-001, 003, 004, 006, FR-PRICE-018).
10. With creation on, a valid draft is scheduled without another question and the result has
    title, prices, fees, times and link (FR-SCHED-002, 005).
11. A lost answer or a repeated submit never creates a second listing.
12. An end-to-end test runs UC-01 through the MCP client with stand-in eBay responses.

## 7. Decisions

- **D-1 Dry run unless switched on.** `DRAFTMYLISTING_CREATE_LISTINGS=on` is needed before
  `submit_draft` creates anything; otherwise it validates, reports fees and says nothing was
  created. Driver: WS-4 and WS-5 haven't run, so neither the auction request nor a safe
  cancel is proven. Rejected: creating at once as FR-SCHED-002 says; a bad first listing could
  only be removed by hand. FR-SCHED-002 is met with the switch on; on is the target state.
- **D-2 Upload page pulled forward** from FEAT-004 (ADR-008 fallback). Driver: WS-3 hasn't shown
  that an assistant can pass a chat photo to a tool. Without it nothing may work end to end.
  ADR-008 stays Proposed. The page offers JPEG and PNG only; phones may convert HEIC
  themselves when asked for JPEG, which WS-3 must check.
- **D-3 `asking` and `member` price bases pulled forward** from FEAT-006 in their simplest form,
  so an item without 3 sales isn't a dead end. Custom Buy It Now and the 30% dialogue stay there.
- **D-4 Separate keys for validate and create.** `VALIDATE` uses a throwaway idempotency key, so
  the draft's own key is first seen by eBay on the real create.

## 8. Escalations and open items

- **Needs live proof (WS-4):** everything in the table in section 2; the auction fee for 10 days (TBD-004).
- **New settings:** `DRAFTMYLISTING_POSTAL_CODE` (required to submit) and `DRAFTMYLISTING_CREATE_LISTINGS`.
- **Not here, by plan:** automatic retries, daily cap of 20, call-limit wording (FEAT-007);
  HEIC conversion and blur checks (FEAT-004); deleting drafts (FEAT-008); cancelling (FEAT-011).
  Keep creation off until FEAT-007's daily cap and FEAT-011 exist, or accept doing both by hand.
- Trading cards need condition descriptors, which eBay will reject without; not supported yet.
- **Not verified:** the upload page on a real phone, and whether the assistants follow the tool
  descriptions with real member phrasing (FR-ASST-006); both need the deployed server.
- `add_photos` and `check_photo` fetch any https link a signed-in assistant gives them, which could
  include addresses on the home network. Only image files are kept. Limit this before others use it.
- Sign-ins are still held in memory (FEAT-002), so every deploy or restart means reconnecting.
