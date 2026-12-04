import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeOrders } from "../src/lib/summary";

test("summarizeOrders counts valid, cancelled and unpaid orders separately, by WIB day", () => {
  const li = (sku: string) => ({ product_id: "p1", product_name: "Yukon", seller_sku: sku, sku_name: "BLACK, M", original_price: "500000", seller_discount: "50000" });
  const s = summarizeOrders([
    // 2026-12-01 23:30 WIB = 16:30 UTC
    { id: "1", status: "COMPLETED", create_time: Date.parse("2026-12-01T16:30:00Z") / 1000, user_id: "u1",
      payment: { original_total_product_price: "1000000", seller_discount: "100000", total_amount: "850000" }, line_items: [li("A"), li("A")] },
    { id: "2", status: "CANCELLED", create_time: Date.parse("2026-12-01T18:00:00Z") / 1000, cancel_reason: "Berubah pikiran",
      payment: { original_total_product_price: "500000", seller_discount: "0" }, line_items: [li("B")] },
    { id: "3", status: "UNPAID", create_time: Date.parse("2026-12-02T03:00:00Z") / 1000,
      payment: { original_total_product_price: "500000" }, line_items: [li("C")] },
  ]);
  assert.equal(s.totals.valid, 1);
  assert.equal(s.totals.gmv, 900000);
  assert.equal(s.totals.units, 2);
  assert.equal(s.totals.cancelled, 1);
  assert.equal(s.totals.unpaid, 1);
  assert.deepEqual(s.by_day[0], ["2026-12-01", 1, 1, 900000, 2, 0, 0]);
  assert.deepEqual(s.by_day[1], ["2026-12-02", 2, 0, 0, 0, 1, 500000]);
  assert.equal(s.cancel_reasons[0][0], "Berubah pikiran");
  assert.equal(s.products[0][2], 2);
  assert.equal(s.products[0][4], 1);
});
