import { describe, expect, it } from "vitest";
import { FixtureDistruClient } from "../src/distru/client.js";
import { planLine, planRestock, type ProductStats, type VendorTerms } from "../src/planner/reorder.js";
import { productStats, vendorTerms } from "../src/planner/stats.js";

async function planFor(vendorName: string, opts = {}) {
  const client = new FixtureDistruClient();
  const vendor = (await client.listVendors()).find((v) => v.name === vendorName)!;
  const stats = await productStats(client, { vendor_id: vendor.id });
  const plan = planRestock(vendorTerms(vendor), stats, opts);
  const line = (sku: string) => plan.lines.find((l) => l.sku === sku)!;
  return { plan, line };
}

describe("reorder formula on the 6 seeded fixture cases", () => {
  it("healthy product needs no reorder", async () => {
    const { line } = await planFor("Vendor A");
    const l = line("EVF-BD-35");
    // 60 sold / 60 days = 1/day; target 21 + 30 = 51 units; 120 on hand + 30 in transit
    expect(l.daily_velocity).toBe(1);
    expect(l.target_units).toBe(51);
    expect(l.raw_need).toBe(51 - 120 - 30);
    expect(l.qty).toBe(0);
    expect(l.status).toBe("no_reorder");
    expect(l.flags).toEqual([]);
  });

  it("out-of-stock product reorders up to a full case", async () => {
    const { line } = await planFor("Vendor A");
    const l = line("EVF-OG-PR1");
    // 2/day × 51 days = 102 needed, 0 on hand → round up to case of 10
    expect(l.on_hand).toBe(0);
    expect(l.raw_need).toBe(102);
    expect(l.qty).toBe(110);
    expect(l.status).toBe("ok");
  });

  it("product with no sales history is excluded for review", async () => {
    const { line } = await planFor("Vendor B");
    const l = line("CE-CBD-T30");
    expect(l.flags).toEqual(["NO_SALES_HISTORY"]);
    expect(l.status).toBe("excluded");
    expect(l.qty).toBe(0);
  });

  it("14-day spike is kept but warned", async () => {
    const { line } = await planFor("Vendor A");
    const l = line("EVF-SD-V05");
    expect(l.rate_14d).toBeGreaterThan(2 * l.daily_velocity);
    expect(l.flags).toContain("SALES_SPIKE");
    expect(l.status).toBe("warned");
    expect(l.qty).toBe(40); // 51 − 20 on hand = 31 → 40
  });

  it("missing unit cost blocks the line", async () => {
    const { line } = await planFor("Vendor A");
    const l = line("EVF-GL-LR1");
    expect(l.unit_cost).toBeNull();
    expect(l.flags).toContain("MISSING_COST");
    expect(l.status).toBe("blocked");
    expect(l.line_cost).toBeNull();
  });

  it("inactive vendor blocks the line", async () => {
    const { plan, line } = await planFor("Vendor C");
    const l = line("SC-ZK-CH");
    expect(l.flags).toContain("INACTIVE_VENDOR");
    expect(l.status).toBe("blocked");
    expect(plan.summary.orderable_lines).toBe(0);
  });
});

describe("other fixture flags", () => {
  it("raises a small need to the vendor MOQ", async () => {
    const { line } = await planFor("Vendor B");
    const l = line("CE-NL-C1");
    expect(l.case_rounded_qty).toBe(20);
    expect(l.qty).toBe(50);
    expect(l.flags).toEqual(["MOQ_APPLIED"]);
  });

  it("warns when qty is more than 3x the last PO", async () => {
    const { line } = await planFor("Vendor A");
    const l = line("EVF-JH-F7");
    expect(l.last_po_qty).toBe(40);
    expect(l.qty).toBe(150);
    expect(l.flags).toEqual(["LARGE_ORDER"]);
  });

  it("counts the open PO as in transit", async () => {
    const { line } = await planFor("Vendor A");
    const l = line("EVF-WC-G10");
    expect(l.in_transit).toBe(40);
    expect(l.qty).toBe(10); // ceil(1.5 × 51) = 77 − 30 − 40 = 7 → 10
  });
});

describe("pure formula", () => {
  const vendor: VendorTerms = { id: "v", name: "V", lead_time_days: 45, minimum_order_quantity: null, active: true };
  const p: ProductStats = {
    product_id: "p", sku: "S", name: "N", unit_cost: 2, units_per_case: 6,
    on_hand: 0, in_transit: 0, units_sold_60d: 30, units_sold_14d: 7, last_po_qty: null,
  };

  it("applies growth factor and coverage days without float drift", () => {
    // 0.5/day × 1.2 × (45 + 30) = 45 exactly (float gives 45.000000000000007)
    const l = planLine(vendor, p, { growth_factor: 1.2 });
    expect(l.target_units).toBe(45);
    expect(l.qty).toBe(48); // rounded up to case of 6
    expect(l.line_cost).toBe(96);
  });

  it("is deterministic", () => {
    expect(planLine(vendor, p, { coverage_days: 42 })).toEqual(planLine(vendor, p, { coverage_days: 42 }));
  });
});
