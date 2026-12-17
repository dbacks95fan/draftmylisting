// Copyright (c) 2026 DPSystems, LLC.
// Pricing rules (FR-PRICE): money is held in whole cents, and Buy It Now is always
// worked out here, never by the assistant.

/** eBay's lowest auction starting price. */
export const MIN_START_CENTS = 99;

/** Starting price plus 30%, rounded up to the next cent (FR-PRICE-015). */
export function buyItNowCents(startCents: number): number {
  // Whole-number arithmetic: 1.3 has no exact binary form and can round a cent too high.
  return Math.ceil((startCents * 13) / 10);
}

/** Dollars to cents; undefined unless it is a price with at most two decimals. */
export function toCents(dollars: number): number | undefined {
  if (!Number.isFinite(dollars)) {
    return undefined;
  }
  const cents = Math.round(dollars * 100);
  return Math.abs(dollars * 100 - cents) < 1e-6 ? cents : undefined;
}

export function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
