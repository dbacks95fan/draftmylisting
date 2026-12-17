// Copyright (c) 2026 DPSystems, LLC.
// Tests the 30% Buy It Now rule and money conversion.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buyItNowCents, formatUsd, toCents } from "./pricing.ts";

describe("buyItNowCents", () => {
  it("adds 30% exactly when it comes out even", () => {
    assert.equal(buyItNowCents(5500), 7150);
    assert.equal(buyItNowCents(1000), 1300);
  });

  it("rounds a part cent up, never down", () => {
    assert.equal(buyItNowCents(99), 129); // 128.7
    assert.equal(buyItNowCents(1001), 1302); // 1301.3
  });

  it("is the lowest whole cent at least 30% above, for every price up to $200", () => {
    for (let start = 99; start <= 20_000; start++) {
      const price = buyItNowCents(start);
      assert.ok(price * 10 >= start * 13, `too low at ${start}`);
      assert.ok((price - 1) * 10 < start * 13, `too high at ${start}`);
    }
  });
});

describe("toCents", () => {
  it("converts dollars that floating point stores inexactly", () => {
    assert.equal(toCents(19.99), 1999);
    assert.equal(toCents(1.15), 115);
  });

  it("refuses part cents and non-numbers", () => {
    assert.equal(toCents(1.005), undefined);
    assert.equal(toCents(Number.NaN), undefined);
  });

  it("formats cents as dollars", () => {
    assert.equal(formatUsd(7150), "$71.50");
    assert.equal(formatUsd(0), "$0.00");
  });
});
