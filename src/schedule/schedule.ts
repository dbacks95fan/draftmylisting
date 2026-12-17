// Copyright (c) 2026 DPSystems, LLC.
// When an auction starts (FR-SCHED-003, FR-SCHED-004): the earliest start at least 24
// hours away that ends a 10-day auction at 10 p.m. US Eastern, daylight saving included.

const HOUR_MS = 60 * 60 * 1000;
export const AUCTION_DAYS = 10;
const AUCTION_MS = AUCTION_DAYS * 24 * HOUR_MS;
/** 24 hours, plus a few minutes so uploading and sending never eat into them. */
const MIN_LEAD_MS = 24 * HOUR_MS + 5 * 60 * 1000;
const END_HOUR = 22;
const EASTERN = "America/New_York";

const EASTERN_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: EASTERN,
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
});

function easternParts(time: Date): Record<string, number> {
  return Object.fromEntries(
    EASTERN_PARTS.formatToParts(time)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  );
}

/** 10 p.m. Eastern on a calendar day, as an instant. Days past a month's end roll over. */
function easternEndOfDay(year: number, month: number, day: number): Date {
  // Eastern is 4 or 5 hours behind UTC; clocks never change at 10 p.m., so one fits.
  for (const offset of [4, 5]) {
    const time = new Date(Date.UTC(year, month - 1, day, END_HOUR + offset));
    if (easternParts(time).hour === END_HOUR) {
      return time;
    }
  }
  throw new Error(`No 10 p.m. Eastern found for ${year}-${month}-${day}.`);
}

export interface AuctionTimes {
  startAt: Date;
  endAt: Date;
}

export function nextAuctionTimes(now: Date): AuctionTimes {
  const earliestEnd = now.getTime() + MIN_LEAD_MS + AUCTION_MS;
  const { year, month, day } = easternParts(new Date(earliestEnd));
  let endAt = easternEndOfDay(year!, month!, day!);
  if (endAt.getTime() < earliestEnd) {
    endAt = easternEndOfDay(year!, month!, day! + 1);
  }
  return { startAt: new Date(endAt.getTime() - AUCTION_MS), endAt };
}

const EASTERN_TEXT = new Intl.DateTimeFormat("en-US", {
  timeZone: EASTERN,
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

export function formatEastern(time: Date): string {
  return EASTERN_TEXT.format(time);
}
