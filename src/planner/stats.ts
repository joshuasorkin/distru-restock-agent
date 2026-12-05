// Turns raw Distru records into the numbers the pure formula needs.
// This is the only place that parses Distru's decimal strings.
import type { DistruClient } from "../distru/client.js";
import type { PurchaseOrder, Vendor } from "../distru/types.js";
import { SPIKE_WINDOW_DAYS, VELOCITY_WINDOW_DAYS, type ProductStats, type VendorTerms } from "./reorder.js";

const DAY = 86_400_000;
const num = (s: string | null | undefined) => (s == null || s === "" ? 0 : Number(s));

/** Statuses whose unreceived quantity counts as in transit. */
const OPEN_PURCHASE: ReadonlySet<PurchaseOrder["status"]> = new Set([
  "PENDING",
  "PROCESSING",
  "DELIVERING",
  "PARTIALLY_RECEIVED",
]);

export function vendorTerms(v: Vendor): VendorTerms {
  return {
    id: v.id,
    name: v.name,
    lead_time_days: v.lead_time_days,
    minimum_order_quantity: v.minimum_order_quantity,
    active: v.active,
  };
}

export interface SalesWindow {
  units_sold: number;
  units_sold_14d: number;
  units_sold_60d: number;
}

/** Everything per product, for a vendor or for all vendors. */
export async function productStats(
  client: DistruClient,
  opts: { vendor_id?: string; window_days?: number } = {},
): Promise<(ProductStats & { vendor_id: string | null; window_days: number; units_sold_window: number })[]> {
  const windowDays = opts.window_days ?? VELOCITY_WINDOW_DAYS;
  const now = client.asOf().getTime();
  const longest = Math.max(windowDays, VELOCITY_WINDOW_DAYS, SPIKE_WINDOW_DAYS);
  const vendorFilter = opts.vendor_id === undefined ? {} : { vendor_id: opts.vendor_id };

  const [products, vendors, inventory, orders, purchases] = await Promise.all([
    client.listProducts(vendorFilter),
    client.listVendors(),
    client.listInventory(),
    client.listOrders({ since: new Date(now - longest * DAY) }),
    client.listPurchases(),
  ]);

  const soldWithin = (productId: string, days: number) => {
    const from = now - days * DAY;
    let units = 0;
    for (const o of orders) {
      if (o.status === "CANCELED") continue;
      const t = new Date(o.order_datetime).getTime();
      if (t < from || t > now) continue; // window start is inclusive
      for (const it of o.items) if (it.product.id === productId) units += num(it.quantity);
    }
    return units;
  };

  const byDateDesc = [...purchases]
    .filter((p) => p.status !== "DRAFT")
    .sort((a, b) => b.order_datetime.localeCompare(a.order_datetime));

  return products.map((p) => {
    const vendor = vendors.find((v) => v.id === p.vendor?.id);
    const onHand = inventory.filter((r) => r.product_id === p.id).reduce((t, r) => t + num(r.active), 0);
    let inTransit = 0;
    for (const po of purchases) {
      if (!OPEN_PURCHASE.has(po.status)) continue;
      for (const it of po.items) {
        if (it.product.id === p.id) inTransit += Math.max(0, num(it.quantity) - num(it.received_quantity));
      }
    }
    const lastPo = byDateDesc.find((po) => po.items.some((it) => it.product.id === p.id));
    const lastPoQty = lastPo
      ? lastPo.items.filter((it) => it.product.id === p.id).reduce((t, it) => t + num(it.quantity), 0)
      : null;
    const casePack = num(p.units_per_case) || vendor?.default_units_per_case || 1;

    return {
      product_id: p.id,
      sku: p.sku,
      name: p.name,
      vendor_id: p.vendor?.id ?? null,
      unit_cost: p.unit_cost == null ? null : Number(p.unit_cost),
      units_per_case: casePack,
      on_hand: onHand,
      in_transit: inTransit,
      units_sold_60d: soldWithin(p.id, VELOCITY_WINDOW_DAYS),
      units_sold_14d: soldWithin(p.id, SPIKE_WINDOW_DAYS),
      last_po_qty: lastPoQty,
      window_days: windowDays,
      units_sold_window: soldWithin(p.id, windowDays),
    };
  });
}
