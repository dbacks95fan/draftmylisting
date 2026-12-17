// Copyright (c) 2026 DPSystems, LLC.
// Tests the auction start rule, including both daylight saving changes.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatEastern, nextAuctionTimes } from "./schedule.ts";

const HOUR_MS = 60 * 60 * 1000;

describe("nextAuctionTimes", () => {
  it("starts tomorrow at 10 p.m. Eastern when asked before 10 p.m.", () => {
    // 3 p.m. Eastern on Dec 17.
    const times = nextAuctionTimes(new Date("2026-12-17T20:00:00Z"));
    assert.equal(times.startAt.toISOString(), "2026-12-19T03:00:00.000Z");
    assert.equal(times.endAt.toISOString(), "2026-12-29T03:00:00.000Z");
  });

  it("waits another day when 10 p.m. tomorrow is under 24 hours away", () => {
    // 10:30 p.m. Eastern on Dec 17.
    const times = nextAuctionTimes(new Date("2026-12-18T03:30:00Z"));
    assert.equal(times.startAt.toISOString(), "2026-12-20T03:00:00.000Z");
  });

  it("ends at 10 p.m. when clocks go forward during the auction (Mar 14, 2027)", () => {
    const times = nextAuctionTimes(new Date("2027-03-08T17:00:00Z"));
    assert.match(formatEastern(times.endAt), /10:00 PM EDT/);
    assert.match(formatEastern(times.startAt), /9:00 PM EST/);
  });

  it("ends at 10 p.m. when clocks go back during the auction (Nov 7, 2027)", () => {
    const times = nextAuctionTimes(new Date("2027-11-01T16:00:00Z"));
    assert.match(formatEastern(times.endAt), /10:00 PM EST/);
    assert.match(formatEastern(times.startAt), /11:00 PM EDT/);
  });

  it("holds for every hour of two years", () => {
    const first = Date.parse("2026-12-17T00:30:00Z");
    for (let hour = 0; hour < 2 * 366 * 24; hour++) {
      const now = new Date(first + hour * HOUR_MS);
      const { startAt, endAt } = nextAuctionTimes(now);
      const lead = startAt.getTime() - now.getTime();
      const label = now.toISOString();
      assert.ok(lead >= 24 * HOUR_MS, `too soon at ${label}`);
      // One day, plus an hour on the day the clocks change and the sending margin.
      assert.ok(lead <= 49.1 * HOUR_MS, `not the earliest at ${label}`);
      assert.equal(endAt.getTime() - startAt.getTime(), 240 * HOUR_MS);
      assert.match(formatEastern(endAt), /10:00 PM/, label);
    }
  });
});
